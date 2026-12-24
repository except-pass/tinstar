#!/usr/bin/env python3
"""Deterministic Tin Star infrastructure & reconciliation watchdog.

Runs periodically (e.g. every 5 minutes via systemd timer) with a single-run
kernel lock, no AI calls, bounded run budget, safe service recoveries with
affirmative verification, and deduplicated alerts after 15m persistence.
All host-specific endpoints, commands, and actor names live in external config.
"""
from __future__ import annotations

import argparse
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
import fcntl
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import shlex
import stat
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
import uuid
from zoneinfo import ZoneInfo


DEFAULT_PERSISTENCE_SECONDS = 900
DEFAULT_CHECKIN_GRACE_SECONDS = 1800
DEFAULT_EXTERNAL_ACTOR_STALL_HOURS = 4.0
DEFAULT_UNREAD_NOTE_BUSINESS_HOURS = 2.0
DEFAULT_BUSINESS_HOURS_TZ = "America/New_York"
DEFAULT_BUSINESS_HOURS_START = "08:00"
DEFAULT_BUSINESS_HOURS_END = "20:00"
DEFAULT_BUSINESS_HOURS_DAYS = (0, 1, 2, 3, 4)
DEFAULT_RECOVERY_COOLDOWN_SECONDS = 300
DEFAULT_PASS_BUDGET_SECONDS = 190.0
PASS_PERSISTENCE_RESERVE_SECONDS = 20.0
PASS_ALERT_RESERVE_SECONDS = 30.0
SERVICE_TIMEOUT_SECONDS = 240.0
WORKER_INCIDENT_TYPES = ("worker_blocked", "worker_failed", "worker_stalled", "orphan_worker")
DEFAULT_MAX_PAGES = 50


_SECRET_PATTERNS = [
    (re.compile(r"(?i)(authorization\s*[:=]\s*bearer\s+)[^\s\"']+"), r"\1<redacted>"),
    (re.compile(r"(?i)(bearer\s+)[A-Za-z0-9._~+/=-]{12,}"), r"\1<redacted>"),
    (re.compile(r"(?i)\b(token|secret|password|passwd|api[_-]?key|webhook|sig|signature)(\s*[:=]\s*)([^\s\"'&]+)"), r"\1\2<redacted>"),
    (re.compile(r"(?i)([?&](?:token|key|secret|sig|signature|auth)=)[^&\s]+"), r"\1<redacted>"),
]


def redact_text(value: str) -> str:
    """Strip token/credential patterns before writing diagnostics to alerts or logs."""
    out = str(value or "")
    for pat, repl in _SECRET_PATTERNS:
        out = pat.sub(repl, out)
    return out


def parse_iso(value: str | None) -> float | None:
    if not value or not isinstance(value, str):
        return None
    text = value.strip()
    if text.endswith("Z"):
        text = text[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(text)
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.timestamp()


def iso_utc(ts: float) -> str:
    return datetime.fromtimestamp(ts, tz=timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def parse_relative_age(text: str) -> float | None:
    """Parse short ages from event-publisher sources output such as '16s', '1m', '2h'."""
    m = re.fullmatch(r"(\d+(?:\.\d+)?)(ms|s|m|h|d)", text.strip().lower())
    if not m:
        return None
    num = float(m.group(1))
    unit = m.group(2)
    scale = {"ms": 0.001, "s": 1.0, "m": 60.0, "h": 3600.0, "d": 86400.0}[unit]
    return num * scale


class PassBudgetExhausted(Exception):
    pass


def remaining_timeout(requested: float, deadline: float | None) -> float:
    if deadline is None:
        return requested
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise PassBudgetExhausted
    return min(requested, remaining)


@contextmanager
def single_run_lock(lock_path: Path):
    """Kernel-owned non-blocking flock. Process exit releases the lock."""
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    fd = os.open(str(lock_path), os.O_CREAT | os.O_RDWR, 0o600)
    try:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            yield False
            return
        yield True
    finally:
        try:
            fcntl.flock(fd, fcntl.LOCK_UN)
        except OSError:
            pass
        os.close(fd)


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def http_json(
    url: str,
    *,
    method: str = "GET",
    headers: dict[str, str] | None = None,
    body: object | None = None,
    timeout: float = 15.0,
) -> tuple[int, dict]:
    data = None if body is None else json.dumps(body).encode("utf-8")
    req_headers = dict(headers or {})
    if body is not None and "Content-Type" not in req_headers:
        req_headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=req_headers, method=method)
    try:
        with urllib.request.build_opener(NoRedirect).open(req, timeout=timeout) as resp:
            raw = resp.read(4 * 1024 * 1024).decode("utf-8", errors="replace")
            if not raw.strip():
                return resp.status, {}
            try:
                return resp.status, json.loads(raw)
            except ValueError:
                return resp.status, {"raw_text": raw.strip()[:1024]}
    except urllib.error.HTTPError as err:
        raw = err.read(64 * 1024).decode("utf-8", errors="replace")
        try:
            parsed = json.loads(raw) if raw.strip() else {}
        except ValueError:
            parsed = {"raw_error": f"HTTP {err.code}"}
        return err.code, parsed


def read_token(spec: dict | None, *, deadline: float | None = None) -> str | None:
    if not spec:
        return None
    if spec.get("token_command"):
        res = subprocess.run(
            spec["token_command"],
            text=True,
            capture_output=True,
            timeout=remaining_timeout(float(spec.get("timeout_seconds", 10)), deadline),
            check=False,
        )
        if res.returncode != 0 or not res.stdout.strip():
            raise RuntimeError("token_command failed")
        return res.stdout.strip()
    if spec.get("token_file"):
        text = Path(spec["token_file"]).read_text(encoding="utf-8").strip()
        if not text:
            raise RuntimeError("token_file is empty")
        return text
    if spec.get("env_var"):
        text = os.environ.get(spec["env_var"], "").strip()
        if not text:
            raise RuntimeError("token env var unset")
        return text
    return None


def run_cmd(cmd: list[str], timeout: float = 20.0, stdin_text: str | None = None, *, env: dict[str, str] | None = None) -> tuple[int, str, str]:
    try:
        res = subprocess.run(
            cmd,
            input=stdin_text,
            text=True,
            capture_output=True,
            timeout=timeout,
            env=env,
            check=False,
        )
        return res.returncode, res.stdout, res.stderr
    except (OSError, subprocess.SubprocessError) as exc:
        return 127, "", f"{type(exc).__name__}: {redact_text(str(exc))}"


def mcp_call(
    url: str,
    token: str | None,
    tool_name: str,
    arguments: dict,
    *,
    caller: str | None = None,
    timeout: float = 20.0,
) -> tuple[int, dict]:
    headers = {
        "Content-Type": "application/json",
        "Accept": "application/json, text/event-stream",
    }
    if token:
        headers["Authorization"] = token if token.startswith("Bearer ") else f"Bearer {token}"
    if caller:
        headers["X-Tinstar-Caller"] = caller
    payload = {
        "jsonrpc": "2.0",
        "id": 1,
        "method": "tools/call",
        "params": {"name": tool_name, "arguments": arguments},
    }
    req = urllib.request.Request(url, data=json.dumps(payload).encode("utf-8"), headers=headers, method="POST")
    try:
        with urllib.request.build_opener(NoRedirect).open(req, timeout=timeout) as resp:
            raw = resp.read(8 * 1024 * 1024).decode("utf-8", errors="replace")
            if raw.startswith("event:"):
                raw = next((line[6:] for line in raw.splitlines() if line.startswith("data: ")), "{}")
            envelope = json.loads(raw)
            if envelope.get("error"):
                return resp.status, {"_rpc_error": envelope["error"]}
            result = envelope.get("result") or {}
            if result.get("isError"):
                text = (result.get("content") or [{}])[0].get("text", "")
                return resp.status, {"_tool_error": text}
            text = (result.get("content") or [{}])[0].get("text", "{}")
            return resp.status, json.loads(text)
    except urllib.error.HTTPError as err:
        return err.code, {"_http_error": err.code}


def send_alert(alert_cfg: dict, subject: str, body: str, *, dry_run: bool = False, deadline: float | None = None) -> tuple[bool, str]:
    """Send an alert using the configured primary command, then fallback command."""
    if dry_run:
        return True, f"dry-run: {subject}"
    errors: list[str] = []
    for key in ("command", "fallback_command"):
        cmd = alert_cfg.get(key)
        if not cmd:
            continue
        severity = str(alert_cfg.get("severity", "page"))
        extra = ["--subject", subject, "--severity", severity]
        if alert_cfg.get("quote_remote_args"):
            extra = [shlex.quote(arg) for arg in extra]
        full_cmd = [*cmd, *extra]
        try:
            rc, _out, err = run_cmd(full_cmd, timeout=remaining_timeout(float(alert_cfg.get("timeout_seconds", 30)), deadline), stdin_text=body)
            if rc == 0:
                return True, f"sent via {key}"
            errors.append(f"{key} exited {rc}: {redact_text(err.strip())[:200]}")
        except PassBudgetExhausted:
            return False, "pass budget exhausted"
        except (OSError, subprocess.SubprocessError) as exc:
            errors.append(f"{key} failed: {type(exc).__name__}")
    if not errors:
        return False, "no alert command configured"
    return False, "; ".join(errors)


def atomic_write_json(path: Path, data: object) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=f".{path.name}.", dir=str(path.parent))
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as stream:
            json.dump(data, stream, indent=2, sort_keys=True)
            stream.write("\n")
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(tmp_name, path)
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


def finding(
    incident_key: str,
    status: str,
    summary: str,
    *,
    check: str,
    evidence: str = "",
    recoverable: bool = False,
    preserves: list[str] | None = None,
    routing_owner: str | None = None,
    routing_worker_homes: list[str] | None = None,
    routing_card: tuple[str, str] | None = None,
) -> dict:
    return {
        "key": incident_key,
        "check": check,
        "status": status,  # "ok" | "fail" | "warn" | "unknown"
        "summary": summary,
        "evidence": redact_text(evidence),
        "recoverable": recoverable,
        **({"preserves": preserves} if preserves is not None else {}),
        **({"routing_owner": routing_owner} if routing_owner else {}),
        **({"routing_worker_homes": routing_worker_homes} if routing_worker_homes else {}),
        **({"routing_card": [redact_text(part) for part in routing_card]} if routing_card else {}),
    }


def check_discuss_delivery(
    cfg: dict,
    now: float,
    *,
    http_fn=http_json,
    token_fn=read_token,
    sleep_fn=time.sleep,
    deadline: float | None = None,
) -> list[dict]:
    if not cfg.get("enabled", True):
        return []
    check = "discuss_delivery"
    owner_base = str(cfg["owner_base"]).rstrip("/")
    bridge_base = str(cfg.get("bridge_base") or owner_base).rstrip("/")
    owner_login = str(cfg["owner_login"])
    timeout = remaining_timeout(float(cfg.get("timeout_seconds", 15)), deadline)
    puller_max_age = float(cfg.get("puller_max_age_seconds", 300))
    grace_seconds = float(cfg.get("puller_grace_seconds", 180))
    delivery_wait = float(cfg.get("delivery_wait_seconds", 75))
    poll_interval = max(0.05, float(cfg.get("poll_interval_seconds", 2.0)))

    try:
        token = token_fn(cfg.get("token"))
    except PassBudgetExhausted:
        raise
    except Exception as exc:
        return [finding("discuss_delivery:credential", "fail", f"Ask bridge credential unavailable ({type(exc).__name__})", check=check)]
    if not token:
        return [finding("discuss_delivery:credential", "fail", "Ask bridge credential missing", check=check)]

    auth_headers = {"Authorization": f"Bearer {token}", "X-Tinstar-Synthetic-Check": "1"}
    owner_headers = {**auth_headers, "Tailscale-User-Login": owner_login, "X-Tinstar-UI": "1"}
    synthetic_id = str(uuid.uuid4())
    client_key = str(uuid.uuid4())
    bridge_url = f"{bridge_base}/api/ask/bridge?synthetic_id={synthetic_id}"
    results: list[dict] = []

    bridge_ok = False
    poll_deadline = deadline - min(10.0, remaining_timeout(float("inf"), deadline) * 0.25) if deadline is not None else None
    try:
        req_timeout = remaining_timeout(timeout, poll_deadline)
        st, created = http_fn(
            f"{owner_base}/api/ask/requests",
            method="POST",
            headers=owner_headers,
            body={
                "synthetic_id": synthetic_id,
                "deliver_via_bridge": True,
                "client_key": client_key,
                "card_id": "00000000000000000000000000000000",
                "question": f"DO NOT REPLY — Synthetic Ask delivery probe {client_key}",
                "view": {"scene": "overview"},
            },
            timeout=req_timeout,
        )
        if st != 200 or created.get("ok") is not True:
            raise RuntimeError(f"create status={st}")
        req_id = created["data"]["request_id"]

        wait_until = time.monotonic() + delivery_wait

        delivered_row: dict | None = None
        last_status = "sent"
        last_error: str | None = None
        while True:
            st, listed = http_fn(
                f"{owner_base}/api/ask/requests?synthetic_id={synthetic_id}",
                headers=owner_headers,
                timeout=remaining_timeout(timeout, poll_deadline),
            )
            if st == 200 and listed.get("ok") is True:
                match = next((r for r in (listed.get("data") or []) if r.get("request_id") == req_id), None)
                if match:
                    last_status = str(match.get("status") or "")
                    last_error = match.get("error")
                    if last_status == "delivered" and not last_error and match.get("puller_delivered_at"):
                        delivered_row = match
                        break
                    if last_error or last_status == "failed":
                        raise RuntimeError(f"puller inbox delivery error ({last_error or last_status})")
            if time.monotonic() >= wait_until:
                raise RuntimeError(f"puller did not deliver probe within {int(delivery_wait)}s (status={last_status})")
            sleep_fn(remaining_timeout(min(poll_interval, wait_until - time.monotonic()), poll_deadline))

        st, del_res = http_fn(bridge_url, method="DELETE", headers=auth_headers, timeout=remaining_timeout(timeout, deadline))
        if st != 200 or del_res.get("ok") is not True:
            raise RuntimeError(f"synthetic cleanup status={st}")
        bridge_ok = True
        results.append(finding(
            "discuss_delivery:bridge",
            "ok",
            f"End-to-end Ask puller delivery verified (request_id={req_id})",
            check=check,
            evidence=f"puller_delivered_at={delivered_row.get('puller_delivered_at')}",
        ))
    except Exception as exc:
        try:
            http_fn(bridge_url, method="DELETE", headers=auth_headers, timeout=remaining_timeout(5.0, deadline))
        except Exception:
            pass
        results.append(finding(
            "discuss_delivery:bridge",
            "unknown" if isinstance(exc, PassBudgetExhausted) else "fail",
            f"Discuss/Ask end-to-end delivery check failed: {exc}",
            check=check,
            evidence=f"owner_base={owner_base} bridge_base={bridge_base} err={exc}",
            recoverable=not isinstance(exc, PassBudgetExhausted),
        ))

    if cfg.get("check_puller_health", True):
        has_puller_recovery = bool(cfg.get("puller_recovery_commands") or cfg.get("recovery_commands"))
        try:
            st, health = http_fn(
                f"{bridge_base}/api/ask/bridge/health",
                headers=auth_headers,
                timeout=remaining_timeout(timeout, deadline),
            )
            if st != 200 or health.get("ok") is not True:
                results.append(finding(
                    "discuss_delivery:puller_health",
                    "unknown",
                    f"Bridge health endpoint unavailable (HTTP {st})",
                    check=check,
                    evidence=f"status={st}",
                ))
            else:
                data = health["data"]
                started_ts = parse_iso(data.get("started_at"))
                last_poll_ts = parse_iso(data.get("last_poll_at"))
                rejected_ts = parse_iso(data.get("last_upgrade_rejected_at"))
                if rejected_ts is not None and (last_poll_ts is None or rejected_ts > last_poll_ts):
                    results.append(finding(
                        "discuss_delivery:puller_upgrade",
                        "fail",
                        "Ask puller rejected with upgrade-required (426)",
                        check=check,
                        evidence=f"last_upgrade_rejected_at={data.get('last_upgrade_rejected_at')} version={data.get('last_puller_version')}",
                        recoverable=bool(cfg.get("puller_recovery_commands")),
                    ))
                elif last_poll_ts is None:
                    if started_ts is not None and now - started_ts <= grace_seconds:
                        results.append(finding(
                            "discuss_delivery:puller_stale",
                            "ok" if bridge_ok else "unknown",
                            "Bridge in startup grace window awaiting first puller poll",
                            check=check,
                        ))
                    else:
                        results.append(finding(
                            "discuss_delivery:puller_stale",
                            "fail",
                            "Ask puller has never polled /api/ask/bridge since server startup grace",
                            check=check,
                            evidence=f"started_at={data.get('started_at')}",
                            recoverable=has_puller_recovery,
                        ))
                else:
                    age = now - last_poll_ts
                    if age > puller_max_age:
                        results.append(finding(
                            "discuss_delivery:puller_stale",
                            "fail",
                            f"Ask puller poll is stale ({int(age)}s old > {int(puller_max_age)}s)",
                            check=check,
                            evidence=f"last_poll_at={data.get('last_poll_at')} version={data.get('last_puller_version')}",
                            recoverable=has_puller_recovery,
                        ))
                    else:
                        results.append(finding(
                            "discuss_delivery:puller_stale",
                            "ok",
                            f"Ask puller fresh ({int(age)}s ago, v{data.get('last_puller_version') or '?'})",
                            check=check,
                        ))
        except Exception as exc:
            results.append(finding(
                "discuss_delivery:puller_health",
                "unknown",
                f"Bridge health read failed: {type(exc).__name__}",
                check=check,
            ))

    return results


def _parse_event_publisher_sources(src_out: str, prefix: str) -> tuple[list[str], list[float]]:
    """Parse status words and transport/receiver liveness ages from `events sources`."""
    bad: list[str] = []
    liveness_ages: list[float] = []
    age_pat = re.compile(r"last (attempt|accepted observation) (\d+(?:\.\d+)?(?:ms|s|m|h|d))\b", re.I)
    for raw_line in src_out.splitlines():
        line = raw_line.strip()
        if not line.startswith(prefix):
            continue
        heading, _, details = line.partition(" · ")
        source, *status = heading.split()
        if source.startswith("jetstream:"):
            age = next((parse_relative_age(field.removeprefix("last status update "))
                        for field in details.split(" · ") if field.startswith("last status update ")), None)
            if status[:-1] != ["last", "recorded", "state"] or status[-1] not in ("connected", "ok") or age is None:
                bad.append(line[:160])
            else:
                liveness_ages.append(age)
            continue
        if not status:
            continue
        health = status[-1]
        if health in ("retrying", "stopped", "stale", "error", "failed", "unconnected", "unavailable"):
            bad.append(line[:160])
            continue
        if health != "ok" and not (source.startswith("jetstream-subscriber:") and health == "connected"):
            continue
        if source.startswith("jira:") and "last signed delivery" in details and "[live]" not in status:
            continue
        ages = [age for field in details.split(" · ")
                if (match := age_pat.fullmatch(field))
                and (match.group(1).lower() == "attempt" or "[live]" in status)
                and (age := parse_relative_age(match.group(2))) is not None]
        if ages:
            liveness_ages.append(min(ages))
    return bad, liveness_ages


def check_jira_watcher(cfg: dict, now: float, *, cmd_fn=run_cmd, deadline: float | None = None) -> list[dict]:
    if not cfg.get("enabled", True):
        return []
    check = "jira_watcher"
    max_age = float(cfg.get("max_age_seconds", 600))
    timeout = remaining_timeout(float(cfg.get("timeout_seconds", 15)), deadline)
    replay_cmd = cfg.get("replay_command")
    sources_cmd = cfg.get("sources_command")

    results: list[dict] = []
    sources_healthy = False
    sources_liveness_age: float | None = None

    if sources_cmd:
        src_rc, src_out, src_err = cmd_fn(sources_cmd, timeout=remaining_timeout(timeout, deadline))
        if src_rc != 0:
            results.append(finding(
                "jira_watcher:sources",
                "fail",
                f"Event publisher sources check failed (exit {src_rc})",
                check=check,
                evidence=redact_text(src_err.strip())[:300],
                recoverable=True,
            ))
        else:
            prefixes = tuple(cfg.get("required_source_prefixes") or ["jira:", "jetstream:"])
            sources = {prefix: _parse_event_publisher_sources(src_out, prefix) for prefix in prefixes}
            bad = [line for failures, _ in sources.values() for line in failures]
            ages = [age for _, group_ages in sources.values() for age in group_ages]
            missing = [prefix for prefix, (_, group_ages) in sources.items() if not group_ages]
            if bad:
                results.append(finding(
                    "jira_watcher:sources",
                    "fail",
                    f"Event publisher reports unhealthy watcher/relay source(s): {len(bad)}",
                    check=check,
                    evidence=" | ".join(bad[:3]),
                    recoverable=True,
                ))
            elif ages and max(ages) > max_age:
                results.append(finding(
                    "jira_watcher:sources",
                    "fail",
                    f"Watcher/relay source liveness stale ({int(max(ages))}s > {int(max_age)}s)",
                    check=check,
                    evidence=f"max_attempt_age={int(max(ages))}s required_groups={len(sources)}",
                    recoverable=True,
                ))
            elif missing:
                results.append(finding(
                    "jira_watcher:sources",
                    "unknown",
                    f"No verified liveness for required source groups: {', '.join(missing)}",
                    check=check,
                ))
            else:
                sources_healthy = True
                sources_liveness_age = max(ages)
                results.append(finding(
                    "jira_watcher:sources",
                    "ok",
                    f"All {len(sources)} required watcher/relay source groups healthy",
                    check=check,
                ))

    if replay_cmd:
        try:
            rc, out, err = cmd_fn(replay_cmd, timeout=remaining_timeout(timeout, deadline))
        except PassBudgetExhausted:
            return [*results, finding("jira_watcher:replay", "unknown", "Jira replay skipped: pass budget exhausted", check=check)]
        if rc != 0:
            results.append(finding(
                "jira_watcher:replay",
                "fail",
                f"Jira event replay command failed (exit {rc})",
                check=check,
                evidence=redact_text(err.strip())[:300],
                recoverable=True,
            ))
            return results

        newest_ts: float | None = None
        invalid_lines = 0
        event_count = 0
        for line in out.splitlines():
            line = line.strip()
            if not line:
                continue
            try:
                ev = json.loads(line)
            except ValueError:
                invalid_lines += 1
                continue
            event_count += 1
            obs_ts = parse_iso(ev.get("observed_at"))
            if obs_ts is not None and (newest_ts is None or obs_ts > newest_ts):
                newest_ts = obs_ts

        if invalid_lines and event_count == 0:
            results.append(finding(
                "jira_watcher:replay",
                "fail",
                f"Jira journal replay emitted unparseable JSON ({invalid_lines} lines)",
                check=check,
                recoverable=True,
            ))
        elif newest_ts is not None and (now - newest_ts) <= max_age:
            results.append(finding(
                "jira_watcher:freshness",
                "ok",
                f"Jira watcher fresh ({int(now - newest_ts)}s since journal event)",
                check=check,
            ))
        elif sources_healthy:
            # Quiet project with healthy signed-webhook / periodic-read receiver is idle, not broken.
            age_note = f"{int(now - newest_ts)}s since last business event" if newest_ts is not None else "no recent business events"
            health_note = f"receiver liveness {int(sources_liveness_age)}s ago"
            results.append(finding(
                "jira_watcher:freshness",
                "ok",
                f"Jira project idle ({age_note}; {health_note})",
                check=check,
            ))
        elif not sources_cmd:
            age_note = f"last event {int(now - newest_ts)}s ago" if newest_ts is not None else f"no events (lines={event_count})"
            results.append(finding(
                "jira_watcher:freshness",
                "unknown",
                f"Only business-event silence observable without sources liveness check ({age_note})",
                check=check,
            ))
    elif not results:
        results.append(finding("jira_watcher:config", "unknown", "No jira_watcher commands configured", check=check))

    return results


def _read_mcp_token(cfg: dict, token_fn=read_token) -> str | None:
    if cfg.get("token"):
        return token_fn(cfg["token"])
    return None


def _watchdog_owner_selector(cfg: dict, f: dict) -> str:
    owner = f.get("routing_owner") or ""
    return _owner_home_map(cfg).get(owner.lower()) or owner


def _watchdog_owner_home(cfg: dict, f: dict, homes: list[dict]) -> str | None:
    owner = _watchdog_owner_selector(cfg, f)
    absolute = Path(owner).is_absolute()
    matches = {row["home"] for row in homes if (
        row["home"] == owner if absolute else row["label"].lower() == owner.lower()
    )}
    owner_home = next(iter(matches)) if len(matches) == 1 else None
    linked = sorted({row["home"] for row in homes}.intersection(f.get("routing_worker_homes", [])))
    if linked:
        return owner_home if owner_home in linked else linked[0]
    return owner_home


def _watchdog_finding_body(f: dict, body: str) -> str:
    card = f.get("routing_card")
    if card and not f["key"].startswith("card_gap:"):
        key, url = card
        body = f"Card: {key} {url}\n{body}"
    return body[:32_000]


def _deliver_local_watchdog_finding(home: str, label: str, f: dict, first_seen_at: float, subject: str, body: str, *,
                                    cmd_fn, deadline: float, dry_run: bool, prefix=None) -> dict:
    if dry_run:
        return {"sent": True, "detail": f"dry-run: {subject}"}
    identity = json.dumps([f["key"], first_seen_at], separators=(",", ":")).encode()
    request_id = "tinstar-watchdog-" + sha256(identity).hexdigest()
    prefix = prefix or [str(Path(home) / "bin" / "fm-inbox.sh")]
    command = [*prefix, "note", "--request-id", request_id, "--json", "-"]
    try:
        code, stdout, stderr = cmd_fn(
            command, timeout=remaining_timeout(15, deadline),
            stdin_text=f"Owning home: {label}\n{subject}\n\n{_watchdog_finding_body(f, body)}",
            env={**os.environ, "FM_HOME": home},
        )
        if code not in (0, 3):
            return {"sent": False, "detail": redact_text(stderr.strip())[:300] or f"local inbox exited {code}"}
        note = json.loads(stdout)
        if note.get("saved") is True and note.get("request_id") == request_id and isinstance(note.get("id"), str):
            detail = "saved to local home inbox" if code == 0 else "saved to local home inbox, wake failed"
            return {"sent": True, "detail": detail, "home": home}
        return {"sent": False, "detail": "local inbox save not confirmed"}
    except PassBudgetExhausted:
        return {"sent": False, "detail": "pass budget exhausted"}
    except (OSError, subprocess.SubprocessError, ValueError, AttributeError) as exc:
        return {"sent": False, "detail": f"local inbox delivery failed ({type(exc).__name__})"}


def deliver_watchdog_finding(cfg: dict, f: dict, first_seen_at: float, subject: str, body: str, *, mcp_fn, token_fn, deadline: float, dry_run: bool) -> dict:
    if dry_run:
        return {"sent": True, "detail": f"dry-run: {subject}"}
    arguments = {"finding_key": f["key"], "first_seen_at": first_seen_at, "subject": subject[:1000],
                 "body": _watchdog_finding_body(f, body)}
    if f.get("routing_worker_homes"):
        arguments["worker_homes"] = f["routing_worker_homes"]
    owner = _watchdog_owner_selector(cfg, f)
    if owner:
        arguments["owner"] = owner
    try:
        token = _read_mcp_token(cfg, token_fn=token_fn)
        status, reply = mcp_fn(
            cfg["mcp_url"], token, "deliver_watchdog_finding", arguments, caller=cfg.get("caller"),
            timeout=remaining_timeout(float(cfg.get("timeout_seconds", 20)), deadline),
        )
        if status != 200:
            return {"sent": False, "detail": f"watchdog inbox MCP returned HTTP {status}"}
        home = reply.get("home")
        if reply.get("saved") is True and isinstance(home, str) and home:
            return {"sent": True, "detail": redact_text(str(reply.get("error") or "saved to home inbox")), "home": home}
        if reply.get("pending") is True:
            return {"sent": False, "detail": "queued for coordinator inbox confirmation", "pending": True}
        detail = redact_text(str(reply.get("error") or reply.get("_tool_error") or reply.get("_rpc_error") or "home inbox save not confirmed"))
        return {"sent": False, "detail": detail[:300]}
    except PassBudgetExhausted:
        return {"sent": False, "detail": "pass budget exhausted"}
    except Exception as exc:
        return {"sent": False, "detail": f"watchdog inbox MCP delivery failed ({type(exc).__name__})"}


def _is_observation_fresh_and_complete(obs: dict | None, now: float | None = None, max_age: float | None = None) -> bool:
    if not obs or obs.get("status") != "fresh" or obs.get("coverage") != "complete":
        return False
    obs_ts = parse_iso(obs.get("observedAt"))
    return obs_ts is not None and (now is None or max_age is None or now - obs_ts <= max_age)


def _merge_worst_observation(prev: dict | None, curr: dict | None) -> dict | None:
    if prev is None:
        return curr
    if curr is None:
        return prev
    if not _is_observation_fresh_and_complete(prev):
        return prev
    return curr


def _paginate_search_work(
    mcp_url: str,
    token: str | None,
    arguments: dict,
    *,
    caller: str | None = None,
    timeout: float = 20.0,
    max_pages: int = DEFAULT_MAX_PAGES,
    mcp_fn=mcp_call,
    deadline: float | None = None,
) -> dict:
    start_offset = offset = int(arguments.get("offset") or 0)
    limit = int(arguments.get("limit") or 50)
    all_records: list[dict] = []
    all_workers: list[dict] = []
    seen_cards: set[str] = set()
    seen_workers: set[str] = set()
    merged_intentions: dict | None = None
    merged_homes_by_key: dict[str, dict] = {}
    routing_homes: list[dict] = []
    complete = True
    totals = None

    for _ in range(max_pages):
        try:
            call_timeout = remaining_timeout(timeout, deadline)
        except PassBudgetExhausted:
            complete = False
            break
        st, page = mcp_fn(
            mcp_url,
            token,
            "search_work",
            {**arguments, "limit": limit, "offset": offset},
            caller=caller,
            timeout=call_timeout,
        )
        if st != 200 or "_rpc_error" in page or "_tool_error" in page or "_http_error" in page:
            raise RuntimeError(f"search_work failed (status={st})")
        page_totals = (page.get("total"), page.get("worker_total"))
        if any(type(count) is not int or count < 0 for count in page_totals) or (totals is not None and page_totals != totals):
            complete = False
            break
        totals = page_totals
        records, workers = page.get("records"), page.get("workers")
        if any(not isinstance(rows, list) or len(rows) != min(limit, max(0, count - offset))
               for rows, count in zip((records, workers), totals)):
            complete = False
            break
        card_ids = [((rec.get("card") or {}).get("source") or {}).get("id") for rec in records]
        worker_ids = [worker.get("id") for worker in workers]
        if any(not isinstance(key, str) or not key for key in card_ids + worker_ids):
            complete = False
            break
        seen_cards.update(card_ids)
        seen_workers.update(worker_ids)
        all_records.extend(records)
        all_workers.extend(workers)
        if len(seen_cards) != len(all_records) or len(seen_workers) != len(all_workers):
            complete = False
            break

        if offset == start_offset:
            routing_homes = page.get("routing_homes") or []
        cov = page.get("coverage") or {}
        merged_intentions = _merge_worst_observation(merged_intentions, cov.get("intentions"))
        for home_entry in cov.get("homes") or []:
            src = home_entry.get("source") or {}
            hkey = str(src.get("home") or src.get("label") or "")
            if not hkey:
                continue
            prev_entry = merged_homes_by_key.get(hkey)
            if prev_entry is None:
                merged_homes_by_key[hkey] = home_entry
            else:
                worst = _merge_worst_observation(prev_entry.get("observation"), home_entry.get("observation"))
                merged_homes_by_key[hkey] = {**home_entry, "observation": worst}
                if prev_entry.get("orphanIds"):
                    merged_homes_by_key[hkey]["orphanIds"] = sorted(set(prev_entry["orphanIds"]).union(home_entry.get("orphanIds") or ()))

        expected_next = offset + limit if offset + limit < max(totals) else None
        nxt = page.get("next_offset")
        if "next_offset" not in page or type(nxt) is not type(expected_next) or nxt != expected_next:
            complete = False
            break
        if nxt is None:
            complete = all(len(rows) == max(0, count - start_offset)
                           for rows, count in zip((all_records, all_workers), totals))
            break
        offset = nxt
    else:
        complete = False

    return {
        "complete": complete,
        "total": totals[0] if totals else 0,
        "coverage": {
            "intentions": merged_intentions or {},
            "homes": list(merged_homes_by_key.values()),
        },
        "routing_homes": routing_homes,
        "records": all_records,
        "workers": all_workers,
    }


def check_clawson_pickup(cfg: dict, now: float, *, http_fn=http_json, mcp_fn=mcp_call, token_fn=read_token, deadline: float | None = None) -> list[dict]:
    if not cfg.get("enabled", True):
        return []
    check = "clawson_pickup"
    results: list[dict] = []
    timeout = remaining_timeout(float(cfg.get("timeout_seconds", 20)), deadline)

    owner = cfg.get("owner")
    if not owner:
        return [finding("clawson_pickup:config", "fail", "Pickup owner missing from watchdog configuration", check=check)]
    owner = str(owner)

    if cfg.get("health_url"):
        try:
            st, _body = http_fn(str(cfg["health_url"]), timeout=remaining_timeout(min(timeout, 8.0), deadline))
            if st != 200:
                return [finding(
                    "clawson_pickup:tunnel_readyz",
                    "fail",
                    f"MCP tunnel health check returned HTTP {st}",
                    check=check,
                    evidence=f"url={cfg['health_url']} status={st}",
                    recoverable=True,
                )]
            results.append(finding("clawson_pickup:tunnel_readyz", "ok", "MCP tunnel readyz healthy", check=check))
        except PassBudgetExhausted:
            raise
        except Exception as exc:
            return [finding(
                "clawson_pickup:tunnel_readyz",
                "fail",
                f"MCP tunnel health check unreachable: {exc}",
                check=check,
                evidence=f"url={cfg['health_url']}",
                recoverable=True,
            )]

    try:
        token = _read_mcp_token(cfg, token_fn=token_fn)
    except PassBudgetExhausted:
        raise
    except Exception as exc:
        return [*results, finding("clawson_pickup:credential", "fail", f"MCP credential unavailable ({type(exc).__name__})", check=check)]

    statuses = list(cfg.get("statuses") or ["Queued", "In Progress"])
    sla = float(cfg.get("pickup_sla_seconds", 1800))
    max_age = float(cfg.get("intentions_max_age_seconds", 300))

    try:
        data = _paginate_search_work(
            str(cfg["mcp_url"]),
            token,
            {"owner": owner, "statuses": statuses, "limit": 50},
            caller=cfg.get("caller"),
            timeout=timeout,
            max_pages=int(cfg.get("max_pages", DEFAULT_MAX_PAGES)),
            mcp_fn=mcp_fn,
            deadline=deadline,
        )
    except Exception as exc:
        return [*results, finding(
            "clawson_pickup:mcp",
            "fail",
            f"MCP pickup search failed: {exc}",
            check=check,
            recoverable=True,
        )]

    if not data["complete"]:
        results.append(finding(
            "clawson_pickup:incomplete",
            "unknown",
            "Pickup search pagination was incomplete; queued SLA evaluation skipped",
            check=check,
        ))
        return results

    results.append(finding("clawson_pickup:mcp", "ok", "MCP pickup search completed", check=check))

    intentions = (data.get("coverage") or {}).get("intentions") or {}
    obs_ts = parse_iso(intentions.get("observedAt"))
    if not _is_observation_fresh_and_complete(intentions, now=now, max_age=max_age) or obs_ts is None:
        unknown = intentions.get("status") in (None, "unknown") or intentions.get("coverage") in (None, "unknown") or obs_ts is None
        results.append(finding(
            "clawson_pickup:freshness",
            "unknown" if unknown else "fail",
            f"Pickup search coverage not fresh/complete (status={intentions.get('status')}, coverage={intentions.get('coverage')})",
            check=check,
            evidence=f"observedAt={intentions.get('observedAt')} error={intentions.get('error')}",
            recoverable=not unknown,
        ))
        return results

    results.append(finding(
        "clawson_pickup:freshness",
        "ok",
        f"Pickup search fresh ({int(now - obs_ts)}s ago, total={data.get('total', 0)})",
        check=check,
    ))

    for rec in data.get("records") or []:
        card = (rec.get("card") or {}).get("source") or {}
        props = card.get("properties") or {}
        card_status = (props.get("Status") or {}).get("value")
        if card_status != "Queued":
            continue
        edited_ts = parse_iso(card.get("last_edited_time"))
        if edited_ts is not None and (now - edited_ts) > sla:
            key = (card.get("source") or {}).get("displayKey") or card.get("id")
            results.append(finding(
                f"clawson_pickup:queued_unclaimed:{card.get('id')}",
                "fail",
                f"Queued card {key} unclaimed for {int((now - edited_ts) / 60)}m (> {int(sla / 60)}m)",
                check=check,
                evidence=f"url={card.get('url')} owner={owner} last_edited_time={card.get('last_edited_time')}",
                routing_worker_homes=_current_link_homes(rec.get("links") or []),
                routing_owner=str((props.get("Owner") or {}).get("value") or "").strip(),
                routing_card=(str(key), str(card.get("url") or "")),
            ))

    return results


def check_mate_connectivity(
    cfg: dict,
    now: float,
    *,
    http_fn=http_json,
    mcp_fn=mcp_call,
    token_fn=read_token,
    deadline: float | None = None,
) -> list[dict]:
    if not cfg.get("enabled", True):
        return []
    check = "mate_connectivity"
    timeout = remaining_timeout(float(cfg.get("timeout_seconds", 15)), deadline)
    max_age = float(cfg.get("max_age_seconds", 600))
    expected_mates = [str(m).lower() for m in (cfg.get("expected_mates") or [])]

    results: list[dict] = []
    fleet = []
    try:
        st, payload = http_fn(str(cfg["sources_url"]), timeout=remaining_timeout(timeout, deadline))
        if st != 200 or payload.get("ok") is not True:
            raise RuntimeError(f"HTTP {st}")
        fleet = (payload.get("data") or {}).get("fleet") or []
    except PassBudgetExhausted:
        raise
    except Exception as exc:
        results.append(finding(
            "mate_connectivity:sources_api",
            "fail",
            f"Tin Star /api/reconciliation/sources unreachable: {exc}",
            check=check,
            recoverable=True,
        ))

    by_label = {str((row.get("source") or {}).get("label", "")).lower(): row for row in fleet}

    for mate in expected_mates:
        row = by_label.get(mate)
        if not row:
            results.append(finding(
                f"mate_connectivity:mate:{mate}",
                "unknown",
                f"Expected mate '{mate}' missing from Tin Star fleet sources",
                check=check,
            ))
            continue
        obs = row.get("observation") or {}
        obs_ts = parse_iso(obs.get("observedAt"))
        status = obs.get("status")
        coverage = obs.get("coverage")
        if obs_ts is not None and _is_observation_fresh_and_complete(obs, now=now, max_age=max_age):
            results.append(finding(
                f"mate_connectivity:mate:{mate}",
                "ok",
                f"Mate '{mate}' snapshot fresh and complete ({int(now - obs_ts)}s ago)",
                check=check,
            ))
        elif status in (None, "unknown") or coverage in (None, "unknown") or obs_ts is None:
            results.append(finding(
                f"mate_connectivity:mate:{mate}",
                "unknown",
                f"Mate '{mate}' snapshot status unknown (coverage={coverage})",
                check=check,
                evidence=f"error={obs.get('error')}",
            ))
        else:
            age_desc = f"{int(now - obs_ts)}s ago"
            results.append(finding(
                f"mate_connectivity:mate:{mate}",
                "fail",
                f"Mate '{mate}' snapshot degraded ({status}/{coverage}, {age_desc})",
                check=check,
                evidence=f"observedAt={obs.get('observedAt')} coverage={coverage} error={obs.get('error')}",
                recoverable=True,
            ))

    write_caller = str(cfg.get("jira_write_caller") or "").strip()
    if write_caller and cfg.get("mcp_url"):
        try:
            token = _read_mcp_token(cfg, token_fn=token_fn)
        except PassBudgetExhausted:
            return [*results, finding("jira_access:shared", "unknown", "Shared Jira write probe skipped: pass budget exhausted", check=check)]
        except Exception as exc:
            return [*results, finding("jira_access:shared", "unknown", f"MCP credential unavailable ({type(exc).__name__})", check=check)]
        try:
            st, res = mcp_fn(
                str(cfg["mcp_url"]),
                token,
                "check_write_access",
                {},
                caller=write_caller,
                timeout=remaining_timeout(timeout, deadline),
            )
            if st in (401, 403):
                results.append(finding(
                    "jira_access:shared",
                    "fail",
                    f"Shared Jira write probe denied at MCP (HTTP {st})",
                    check=check,
                    evidence=f"caller={write_caller} http={st}",
                ))
            elif st != 200 or any(key in res for key in ("_http_error", "_rpc_error", "_tool_error")):
                results.append(finding("jira_access:shared", "unknown", "Shared Jira write probe returned no permission result",
                                       check=check, evidence=f"http={st}"))
            elif res.get("caller") != write_caller:
                results.append(finding(
                    "jira_access:shared",
                    "fail",
                    "MCP check_write_access returned unexpected caller identity",
                    check=check,
                    evidence=f"expected={write_caller} actual={res.get('caller')}",
                ))
            else:
                out = res.get("outcome")
                if out == "available":
                    results.append(finding("jira_access:shared", "ok", f"Shared Jira write access available (caller={write_caller})", check=check))
                elif out == "denied":
                    results.append(finding(
                        "jira_access:shared",
                        "fail",
                        f"Shared Jira write access denied ({res.get('code') or 'denied'})",
                        check=check,
                        evidence=json.dumps({k: res.get(k) for k in ("code", "missing", "caller") if res.get(k) is not None}),
                    ))
                else:
                    results.append(finding(
                        "jira_access:shared",
                        "unknown",
                        f"Shared Jira write access unknown ({out})",
                        check=check,
                        evidence=f"code={res.get('code')}",
                    ))
        except PassBudgetExhausted:
            results.append(finding("jira_access:shared", "unknown", "Shared Jira write probe skipped: pass budget exhausted", check=check))
        except Exception as exc:
            results.append(finding("jira_access:shared", "unknown", f"Jira write probe transport error ({type(exc).__name__})", check=check))

    return results


def _current_link_homes(links: list[dict]) -> list[str]:
    homes: dict[str, None] = {}
    for link in links:
        if link.get("verification") == "confirmed" and link.get("state") == "current":
            home = (link.get("identity") or {}).get("fm_home")
            if home:
                homes[str(home)] = None
    return list(homes)


def _owner_home_map(cfg: dict) -> dict[str, str]:
    return {str(k).strip().lower(): str(v).strip() for k, v in (cfg.get("owner_home_map") or {}).items()}


def _resolve_accountable_homes(
    owner: str,
    links: list[dict],
    owner_home_map: dict[str, str],
    home_by_id: dict[str, dict],
    home_by_label: dict[str, dict],
) -> list[dict]:
    """Identify fresh/stale observation entries responsible for a card's owner or confirmed claims."""
    matched = {home: home_by_id.get(home, {}) for home in _current_link_homes(links)}
    owner_norm = owner.strip().lower()
    if owner_norm:
        mapped = owner_home_map.get(owner_norm)
        if mapped:
            mapped_l = mapped.lower()
            entry = home_by_id.get(mapped) or home_by_label.get(mapped_l)
            key = str(((entry or {}).get("source") or {}).get("home") or mapped_l)
            matched[key] = entry or {}
        if owner_norm in home_by_label:
            entry = home_by_label[owner_norm]
            key = str((entry.get("source") or {}).get("home") or owner_norm)
            matched[key] = entry
    return list(matched.values())


_WEEKDAY_NAMES = {
    "mon": 0, "monday": 0,
    "tue": 1, "tuesday": 1,
    "wed": 2, "wednesday": 2,
    "thu": 3, "thursday": 3,
    "fri": 4, "friday": 4,
    "sat": 5, "saturday": 5,
    "sun": 6, "sunday": 6,
}


def _parse_hhmm(raw: object, default: tuple[int, int]) -> tuple[int, int]:
    if not isinstance(raw, str):
        return default
    m = re.fullmatch(r"\s*(\d{1,2}):(\d{2})\s*", raw)
    if not m:
        return default
    hour, minute = int(m.group(1)), int(m.group(2))
    if (0 <= hour <= 23 and 0 <= minute <= 59) or (hour == 24 and minute == 0):
        return hour, minute
    return default


def _parse_weekdays(raw: object) -> set[int]:
    if raw is None:
        return set(DEFAULT_BUSINESS_HOURS_DAYS)
    days: set[int] = set()
    for item in raw if isinstance(raw, (list, tuple, set)) else []:
        if isinstance(item, int) and 0 <= item <= 6:
            days.add(item)
        elif isinstance(item, str):
            val = _WEEKDAY_NAMES.get(item.strip().lower())
            if val is not None:
                days.add(val)
    return days


def _business_hours_spec(cfg: dict, top_cfg: dict | None = None) -> tuple[ZoneInfo, tuple[int, int], tuple[int, int], set[int]]:
    raw = cfg.get("business_hours")
    if not isinstance(raw, dict):
        raw = (top_cfg or {}).get("business_hours")
    if not isinstance(raw, dict):
        raw = {}
    tz_name = str(raw.get("timezone") or DEFAULT_BUSINESS_HOURS_TZ).strip()
    tz = ZoneInfo(tz_name)
    start_hm = _parse_hhmm(raw.get("start"), (8, 0))
    end_hm = _parse_hhmm(raw.get("end"), (20, 0))
    days = _parse_weekdays(raw.get("days"))
    return tz, start_hm, end_hm, days


def _day_window_bounds(day_date, start_hm: tuple[int, int], end_hm: tuple[int, int], tz: ZoneInfo) -> tuple[float, float]:
    sh, sm = start_hm
    eh, em = end_hm
    win_start = datetime(day_date.year, day_date.month, day_date.day, sh, sm, tzinfo=tz).timestamp()
    if eh == 24 and em == 0:
        end_dt = datetime(day_date.year, day_date.month, day_date.day, 0, 0, tzinfo=tz) + timedelta(days=1)
    else:
        end_dt = datetime(day_date.year, day_date.month, day_date.day, eh, em, tzinfo=tz)
    return win_start, end_dt.timestamp()


def _business_seconds_between(start_ts: float, end_ts: float, spec: tuple[ZoneInfo, tuple[int, int], tuple[int, int], set[int]]) -> float:
    if start_ts >= end_ts:
        return 0.0
    tz, start_hm, end_hm, days = spec
    if start_hm >= end_hm or not days:
        return 0.0
    cur_date = datetime.fromtimestamp(start_ts, tz=tz).date()
    end_date = datetime.fromtimestamp(end_ts, tz=tz).date()
    total = 0.0
    while cur_date <= end_date:
        if cur_date.weekday() in days:
            win_start, win_end = _day_window_bounds(cur_date, start_hm, end_hm, tz)
            overlap = min(end_ts, win_end) - max(start_ts, win_start)
            if overlap > 0:
                total += overlap
        cur_date += timedelta(days=1)
    return total


def _business_delivery_date(now: float, spec: tuple[ZoneInfo, tuple[int, int], tuple[int, int], set[int]]) -> str | None:
    tz, start_hm, end_hm, days = spec
    dt = datetime.fromtimestamp(now, tz=tz)
    if dt.weekday() not in days:
        return None
    win_start, _ = _day_window_bounds(dt.date(), start_hm, end_hm, tz)
    if now < win_start:
        return None
    return dt.date().isoformat()


def _normalize_actor_token(value: str) -> str:
    return re.sub(r"[\s_-]+", "", value.strip().lower())


def _extract_waiting_actor(waiting_for: str, waiting_type: str, waiting_id: str) -> str | None:
    kind = waiting_type.strip().lower()
    if kind not in ("", "actor"):
        return None
    identity = waiting_id.strip()
    if identity:
        return identity
    raw = waiting_for.strip()
    if raw.lower().startswith("actor:"):
        target = raw[len("actor:"):].strip()
        return target or None
    if kind == "actor":
        return raw or None
    return None


def _matches_hidden_actor(waiting_for: str, waiting_type: str, waiting_id: str, hidden_actors: set[str]) -> bool:
    kind = waiting_type.strip().lower()
    identity = waiting_id.strip().lower()
    if kind not in ("", "actor"):
        return False
    if identity:
        return identity in hidden_actors
    target = waiting_for.strip().lower()
    if not kind and target.startswith("actor:"):
        target = target.removeprefix("actor:").strip()
    return target in hidden_actors


def _format_checkin_due(due: str) -> str:
    if re.fullmatch(r"\d{4}-\d{2}-\d{2}", due):
        return f"{due} 9 AM ET"
    return due


def _checkin_status(card_rec: dict, props: dict, now: float) -> tuple[str, str]:
    nxt = (props.get("Next check-in") or {}).get("value")
    raw = nxt.get("start") if isinstance(nxt, dict) else nxt
    start = str(raw or "").strip()
    checkpoint = card_rec.get("checkpoint") or {}
    cp_state = str(checkpoint.get("state") or "").lower()
    if cp_state == "upcoming":
        return "future", ""
    if cp_state == "missing":
        return "missing", ""
    if cp_state == "overdue":
        return "overdue", str(checkpoint.get("at") or "").strip() or start
    if cp_state == "unknown":
        return "unknown", ""

    if not start:
        return "missing", ""
    if re.fullmatch(r"\d{4}-\d{2}-\d{2}", start):
        try:
            ts = datetime.fromisoformat(f"{start}T09:00:00").replace(tzinfo=ZoneInfo("America/New_York")).timestamp()
        except ValueError:
            return "unknown", ""
    else:
        ts = parse_iso(start)
    if ts is None:
        return "unknown", ""
    return ("overdue", start) if ts < now else ("future", "")


def _execution_identity(worker_id: str) -> tuple[str | None, str | None]:
    try:
        parts = json.loads(worker_id)
    except ValueError:
        return None, None
    if isinstance(parts, list) and len(parts) == 3 and isinstance(parts[0], str):
        return parts[0], parts[1]
    return None, None


def _claim_home_task(link: dict) -> tuple[str | None, str | None]:
    ident = link.get("identity") or {}
    home, task = ident.get("fm_home"), ident.get("task_id")
    if isinstance(home, str) and home and isinstance(task, str) and task:
        return home, task
    return _execution_identity(str(link.get("executionId") or ""))


def _orphan_missing_claim(links: list, observed_ids: set, home_by_id: dict) -> bool:
    for link in links:
        if link.get("state") == "historical" or link.get("executionId") in observed_ids:
            continue
        home, task = _claim_home_task(link)
        if home and task and task in (home_by_id.get(home, {}).get("orphanIds") or ()):
            return True
    return False


def _is_home_entry_covered(home_entry: dict, now: float, max_age: float | None) -> bool:
    return _is_observation_fresh_and_complete(home_entry.get("observation"), now=now, max_age=max_age)


def _running_remote_cards(command, now, cmd_fn, deadline) -> set[str] | None:
    # A malformed snapshot cannot establish the absence of a job.
    if not isinstance(command, list) or not command or not all(isinstance(arg, str) for arg in command):
        return None
    try:
        code, stdout, _ = cmd_fn(command, timeout=remaining_timeout(5, deadline))
        snapshot = json.loads(stdout)
        observed = snapshot["observed_at"]
        # The command can sample after the pass start time supplied as now.
        if (code or type(observed) not in (int, float) or not now - 600 <= observed <= now + SERVICE_TIMEOUT_SECONDS
                or not isinstance(snapshot["jobs"], list)):
            return None
        running = set()
        for job in snapshot["jobs"]:
            keys = job["card_keys"]
            if (not isinstance(job["id"], str) or not job["id"].strip()
                    or not isinstance(job["running"], bool) or not isinstance(keys, list)
                    or not all(isinstance(key, str) and key.strip() for key in keys)):
                return None
            if job["running"]:
                running.update(keys)
        return running
    except (OSError, subprocess.SubprocessError, ValueError, KeyError, TypeError, PassBudgetExhausted):
        return None


def _worker_status(worker: dict) -> str:
    src = worker.get("source") or {}
    event = src.get("last_event") or {}
    raw = str(src.get("lastEventText") or event.get("raw") or "").strip()
    verb = re.match(r"^([a-z-]+)(?=\s|:|$)", raw, re.I)
    return verb.group(1).lower() if verb else str(event.get("state") or "")


_STOPPED = {"done", "failed", "paused", "needs-decision", "blocked"}


def check_card_worker_reconciliation(
    cfg: dict,
    now: float,
    *,
    mcp_fn=mcp_call,
    token_fn=read_token,
    deadline: float | None = None,
    prior_incidents=(),
    cmd_fn=run_cmd,
    routing_homes: list[dict] | None = None,
    top_cfg: dict | None = None,
) -> list[dict]:
    if routing_homes is not None:
        routing_homes.clear()
    if not cfg.get("enabled", True):
        return []
    check = "card_worker_reconciliation"
    timeout = remaining_timeout(float(cfg.get("timeout_seconds", 20)), deadline)
    home_max_age = float(cfg["home_max_age_seconds"]) if "home_max_age_seconds" in cfg else None
    stalled_worker_seconds = float(cfg.get("stalled_worker_seconds", 3600))
    hidden_actors = {str(a).strip().lower() for a in (cfg.get("hidden_request_actors") or []) if str(a).strip()}
    external_actors = {_normalize_actor_token(str(a)) for a in (cfg.get("external_actors") or []) if str(a).strip()}
    external_actors.discard("")
    external_actor_stall_hours = float(cfg.get("external_actor_stall_hours", DEFAULT_EXTERNAL_ACTOR_STALL_HOURS))
    biz_spec = _business_hours_spec(cfg, top_cfg)
    owner_home_map = _owner_home_map(cfg)

    try:
        token = _read_mcp_token(cfg, token_fn=token_fn)
        data = _paginate_search_work(
            str(cfg["mcp_url"]),
            token,
            {"limit": 50},
            caller=cfg.get("caller"),
            timeout=timeout,
            max_pages=int(cfg.get("max_pages", DEFAULT_MAX_PAGES)),
            mcp_fn=mcp_fn,
            deadline=deadline,
        )
    except PassBudgetExhausted:
        raise
    except Exception as exc:
        return [finding(
            "card_reconciliation:search_work",
            "fail",
            f"Tin Star search_work failed: {exc}",
            check=check,
            recoverable=True,
        )]

    if routing_homes is not None:
        routing_homes.extend(data["routing_homes"])
    if not data["complete"]:
        return [finding(
            "card_reconciliation:unknown_coverage",
            "unknown",
            "Tin Star search_work pagination incomplete; suppressing absence conclusions",
            check=check,
        )]

    search_ok = finding("card_reconciliation:search_work", "ok", "Tin Star search_work completed", check=check)
    coverage = data.get("coverage") or {}
    results: list[dict] = []
    home_by_id: dict[str, dict] = {}
    home_by_label: dict[str, dict] = {}
    for entry in coverage.get("homes") or []:
        src = entry.get("source") or {}
        if src.get("home"):
            home_by_id[str(src["home"])] = entry
        if src.get("label"):
            home_by_label[str(src["label"]).lower()] = entry

        observation = entry.get("observation") or {}
        observed = parse_iso(observation.get("observedAt"))
        home = src.get("home") or src.get("label")
        if home and observation.get("status") == "stale" and observed is not None and now - observed > 1200:
            results.append(finding(
                f"stale_worker_list:{home}", "warn",
                f"Worker list of {src.get('label') or home} not updated since {iso_utc(observed)}",
                check=check,
            ))

    intentions = coverage.get("intentions") or {}
    if not _is_observation_fresh_and_complete(intentions):
        return [search_ok, *results, finding(
            "card_reconciliation:unknown_coverage",
            "unknown",
            f"Work source coverage is {intentions.get('status')}/{intentions.get('coverage')}; suppressing card gap alerts",
            check=check,
            evidence=f"observedAt={intentions.get('observedAt')} error={intentions.get('error')}",
        )]

    uncovered_in_progress: list[str] = []
    unavailable_decisions: list[str] = []
    uncertain_gaps: list[str] = []
    uncertain_decisions: list[str] = []
    workers = [w for w in data.get("workers") or [] if w.get("kind") != "secondmate"]
    remote_cards = set()
    remote_unknown: list[str] = []
    if "remote_jobs_command" in cfg:
        remote_cards = _running_remote_cards(cfg["remote_jobs_command"], now, cmd_fn, deadline)
    uncertain_refs = set()
    for worker in workers:
        if worker.get("activity") == "unknown" and _worker_status(worker) not in _STOPPED:
            src = worker.get("source") or {}
            for source in (src, src.get("backlog") or {}):
                uncertain_refs.update(ref.get("pageId") for ref in source.get("cardReferences") or [])
            uncertain_refs.update(link.get("cardId") for link in worker.get("links") or [])
    covered_homes = {home for home, entry in home_by_id.items() if _is_home_entry_covered(entry, now, home_max_age)}
    observed_workers = {w["id"]: w for w in workers}
    uncertain_workers = {wid for wid, worker in observed_workers.items()
                         if worker.get("home") not in covered_homes or worker.get("activity") == "unknown"
                         or (worker.get("observation") is not None
                             and not _is_observation_fresh_and_complete(worker["observation"], now=now, max_age=home_max_age))}
    worker_incidents = []
    for key in prior_incidents:
        kind, _, wid = key.partition(":")
        if kind not in WORKER_INCIDENT_TYPES:
            continue
        home, task = _execution_identity(wid) if wid not in observed_workers else (None, None)
        if wid in uncertain_workers or home is not None and (
                home not in covered_homes or task in (home_by_id[home].get("orphanIds") or ())):
            worker_incidents.append(key)
    if worker_incidents:
        results.append(finding("card_reconciliation:worker_coverage", "unknown", "Worker evidence unavailable",
                               check=check, preserves=worker_incidents))
    scene_orphans = set()

    for rec in data.get("records") or []:
        card = (rec.get("card") or {}).get("source") or {}
        card_id = str(card.get("id") or "")
        card_source = card.get("source") or {}
        card_key = card_source.get("displayKey") or card_id
        card_url = str(card.get("url") or "")
        props = card.get("properties") or {}
        status = str((props.get("Status") or {}).get("value") or "")
        owner = str((props.get("Owner") or {}).get("value") or "")
        links = rec.get("links") or []
        routing = {"routing_worker_homes": _current_link_homes(links), "routing_owner": owner.strip(),
                   "routing_card": (str(card_key), card_url)}
        findings_list = rec.get("findings") or []

        # 1. Execution gaps and untracked-worker findings from Tin Star scene.
        kinds = {f.get("kind") for f in findings_list
                 if not (f.get("kind") == "legitimate-wait-planned" and f.get("workerWaitOnly"))}
        for f in findings_list:
            if f.get("kind") == "untracked-worker":
                for wid in f.get("executionIds") or []:
                    if wid not in observed_workers or wid in uncertain_workers or wid in scene_orphans:
                        continue
                    scene_orphans.add(wid)
                    results.append(finding(
                        f"orphan_worker:{wid}",
                        "fail",
                        f"Orphan worker execution ({wid}) not declared on card {card_key}",
                        check=check,
                        evidence=f"url={card_url} owner={owner or 'unowned'}",
                        **routing,
                    ))

        if status == "In Progress" and not kinds & {"legitimate-wait-planned", "outside-coverage"}:
            gap_key = f"card_gap:{card_id}"
            confirmed_ids = {link.get("executionId") for link in links
                             if link.get("verification") == "confirmed" and link.get("state") == "current"}
            linked = [observed_workers[link["executionId"]] for link in links
                      if link.get("executionId") in observed_workers]
            linked.extend(w for w in rec.get("workers") or [] if w.get("kind") != "secondmate")
            running = any(w["id"] in confirmed_ids and w.get("activity") == "executing" for w in linked)
            external = rec.get("external_workers") or []
            running = running or any(report.get("freshness") == "current-report" for report in external)
            if not running and card_key not in (remote_cards or ()):
                homes = _resolve_accountable_homes(owner, links, owner_home_map, home_by_id, home_by_label)
                observed_ids = {w["id"] for w in linked}
                stopped = (bool(linked)
                           and all(link.get("executionId") in observed_ids for link in links if link.get("state") != "historical")
                           and all(w.get("activity") != "executing" and _worker_status(w) in _STOPPED for w in linked))
                uncertain = (
                    bool(external) or (rec.get("card") or {}).get("orphanInFlight")
                    or _orphan_missing_claim(links, observed_ids, home_by_id)
                    or "unverified-conflicting" in kinds or ("unknown-stale-source" in kinds and not stopped)
                    or card_id in uncertain_refs or card_key in uncertain_refs
                    or any(w.get("activity") == "unknown" and _worker_status(w) not in _STOPPED for w in linked)
                    or any(w.get("home") not in covered_homes for w in linked)
                    or not all(_is_home_entry_covered(h, now, home_max_age) for h in homes)
                    or (not homes and not stopped and "task-execution-gap" not in kinds)
                    or not covered_homes
                )
                if remote_cards is None:
                    remote_unknown.append(gap_key)
                elif uncertain:
                    uncovered_in_progress.append(str(card_key))
                    uncertain_gaps.append(gap_key)
                elif card_source.get("synthetic") is False or "task-execution-gap" in kinds or linked:
                    results.append(finding(
                        gap_key, "fail", f"In Progress card {card_key} has no running worker",
                        check=check,
                        routing_owner=owner.strip(), routing_card=(str(card_key), card_url),
                    ))

        # 2. Hidden human request & missing/overdue check-in date on Waiting For cards.
        waiting_for = str((props.get("Waiting For") or {}).get("value") or "").strip()
        waiting_type = str((props.get("Waiting For Type") or {}).get("value") or "").strip()
        waiting_id = str((props.get("Waiting For ID") or {}).get("value") or "").strip()
        if status == "Waiting For":
            if _matches_hidden_actor(waiting_for, waiting_type, waiting_id, hidden_actors):
                results.append(finding(
                    f"hidden_request_wait:{card_id}",
                    "fail",
                    f"Hidden human request on {card_key}: Waiting For Actor={waiting_for or waiting_id} instead of Decision",
                    check=check,
                    evidence=f"url={card_url} owner={owner or 'unowned'}",
                    **routing,
                ))
            ci_state, due = _checkin_status(rec.get("card") or {}, props, now)
            if ci_state == "missing":
                results.append(finding(
                    f"waiting_no_checkin:{card_id}",
                    "warn",
                    f"Waiting For with no check-in date: {card_key} ({owner or 'unowned'})",
                    check=check,
                    evidence=f"url={card_url} owner={owner or 'unowned'}",
                    **routing,
                ))
            elif ci_state == "overdue":
                results.append(finding(
                    f"waiting_checkin_overdue:{card_id}",
                    "warn",
                    f"Waiting For check-in overdue: {card_key} ({owner or 'unowned'}), due {_format_checkin_due(due)}",
                    check=check,
                    evidence=f"url={card_url} owner={owner or 'unowned'}",
                    **routing,
                ))
            elif ci_state == "unknown":
                results.append(finding(
                    f"waiting_checkin_unknown:{card_id}",
                    "unknown",
                    f"Waiting For card {card_key} has unreadable check-in date",
                    check=check,
                    evidence=f"url={card_url} owner={owner or 'unowned'}",
                ))
            if external_actors and external_actor_stall_hours > 0:
                actor_display = _extract_waiting_actor(waiting_for, waiting_type, waiting_id)
                if actor_display and _normalize_actor_token(actor_display) in external_actors:
                    edited_ts = parse_iso(card.get("last_edited_time"))
                    if edited_ts is not None:
                        elapsed_bh = _business_seconds_between(edited_ts, now, biz_spec) / 3600.0
                        if elapsed_bh >= external_actor_stall_hours:
                            elapsed_str = f"{int(elapsed_bh)}" if external_actor_stall_hours >= 1 else f"{elapsed_bh:.1f}"
                            results.append(finding(
                                f"waiting_external_actor_stalled:{card_id}",
                                "warn",
                                (
                                    f"No update from {actor_display} in {elapsed_str} business hours on {card_key} "
                                    f"({owner or 'unowned'}). The usual cause is a request waiting for approval in "
                                    "the actor's own channel; ask it as a Decision on the card or re-send the request."
                                ),
                                check=check,
                                evidence=(
                                    f"url={card_url} owner={owner or 'unowned'} actor={actor_display} "
                                    f"stalled_business_hours={elapsed_bh:.2f} threshold_hours={external_actor_stall_hours} "
                                    f"last_edited_time={card.get('last_edited_time')}"
                                ),
                                **routing,
                            ))

        # 3. Decision Questions outside Decision on cards that are still in play.
        has_decision_props = any(k in props for k in ("Open Decisions", "Answered Decisions", "Decisions Error"))
        open_decisions = str((props.get("Open Decisions") or {}).get("value") or "").strip()
        answered_decisions = str((props.get("Answered Decisions") or {}).get("value") or "").strip()
        decisions_error = str((props.get("Decisions Error") or {}).get("value") or "").strip()

        if status not in ("Backlog", "Done", "Canceled"):
            if decisions_error in ("unreadable", "unavailable") or (card_source.get("synthetic") is False and not has_decision_props):
                unavailable_decisions.append(str(card_key))
                uncertain_decisions.extend(f"{kind}:{card_id}" for kind in
                                           ("decision_unreadable", "hidden_decision_question", "answered_decision_stuck"))
            elif open_decisions and status != "Decision":
                results.append(finding(
                    f"hidden_decision_question:{card_id}",
                    "fail",
                    f"Open Decision Question ({open_decisions}) on {card_key} while status is {status}",
                    check=check,
                    evidence=f"url={card_url} owner={owner or 'unowned'} questions={open_decisions} status={status}",
                    **routing,
                ))

        # 4. Answered decisions not advancing.
        if status == "Decision" and answered_decisions and not open_decisions and decisions_error not in ("unreadable", "unavailable"):
            results.append(finding(
                f"answered_decision_stuck:{card_id}",
                "fail",
                f"Answered decision ({answered_decisions}) on {card_key} still in Decision",
                check=check,
                evidence=f"url={card_url} owner={owner or 'unowned'} answered={answered_decisions}",
                **routing,
            ))

    # 5. Unlinked orphan workers & stalled/blocked workers without declared reason from unscoped workers list.
    for worker in workers:
        activity = worker.get("activity")
        home_path = str(worker.get("home") or "")
        if home_path not in covered_homes:
            continue
        wid = str(worker.get("id") or "")
        ident = worker.get("identity") or {}
        task_id = str(ident.get("task_id") or wid)
        src = worker.get("source") or {}
        links = worker.get("links") or []
        backlog = src.get("backlog") or {}
        cur = src.get("current_state") or {}
        le = src.get("last_event") or {}
        cur_state = str(cur.get("state") or "")
        le_state = str(le.get("state") or "")
        latest_status = _worker_status(worker)
        observation = worker.get("observation") or {}
        if (_is_observation_fresh_and_complete(observation, now=now, max_age=home_max_age)
                and backlog.get("state") != "superseded"
                and (latest_status == "failed" or latest_status in ("", "unknown")
                     and cur_state == "failed" and cur.get("freshness") == "fresh")):
            results.append(finding(
                f"worker_failed:{wid}",
                "fail",
                f"Worker {task_id} reported failed state",
                check=check,
                evidence=f"home={home_path} activity={activity}",
                routing_worker_homes=[home_path] if home_path else None,
            ))
            continue

        if wid in uncertain_workers or activity not in ("executing", "waiting"):
            continue
        refs = src.get("cardReferences") or backlog.get("cardReferences")
        if not links and refs and wid not in scene_orphans:
            results.append(finding(
                f"orphan_worker:{wid}",
                "fail",
                f"Orphan live worker {task_id} ({home_path}) has no card link",
                check=check,
                evidence=f"home={home_path} activity={activity}",
                routing_worker_homes=[home_path] if home_path else None,
            ))

        le_note = str(le.get("note") or "").strip()
        le_age = le.get("age_seconds")
        has_reason = bool(
            le_note or cur_state in ("waiting", "parked", "blocked") and str(cur.get("detail") or "").strip()
            or any(str(entry.get(key) or "").strip()
                   for entry in (src, backlog) for key in ("blocked_by", "hold_reason", "hold_until"))
        )

        if (cur_state == "blocked" or le_state == "blocked") and not has_reason:
            results.append(finding(
                f"worker_blocked:{wid}",
                "fail",
                f"Worker {task_id} blocked with no declared reason",
                check=check,
                evidence=f"home={home_path} activity={activity} current_state={cur_state}",
                routing_worker_homes=[home_path] if home_path else None,
            ))
        elif activity == "waiting" and le_state not in ("paused", "done", "needs-decision") and not has_reason:
            results.append(finding(
                f"worker_stalled:{wid}",
                "fail",
                f"Waiting worker {task_id} has no declared reason",
                check=check,
                evidence=f"home={home_path} last_state={le_state or 'none'}",
                routing_worker_homes=[home_path] if home_path else None,
            ))
        elif (
            activity == "executing"
            and isinstance(le_age, (int, float))
            and float(le_age) > stalled_worker_seconds
            and cur_state not in ("working", "running", "parked")
            and not has_reason
        ):
            results.append(finding(
                f"worker_stalled:{wid}",
                "fail",
                f"Worker {task_id} stalled ({int(le_age)}s since status update, no declared wait)",
                check=check,
                evidence=f"home={home_path} current_state={cur_state} last_state={le_state}",
                routing_worker_homes=[home_path] if home_path else None,
            ))

    if remote_cards is None:
        results.append(finding("card_reconciliation:remote_jobs", "unknown",
                               "Remote jobs could not be read from a fresh snapshot",
                               check=check, preserves=remote_unknown))
    if uncovered_in_progress:
        results.append(finding(
            "card_reconciliation:coverage_gap_unknown",
            "unknown",
            f"In Progress card(s) without accountable fresh/complete home coverage: {len(uncovered_in_progress)}",
            check=check,
            evidence="cards=" + ",".join(uncovered_in_progress[:10]),
            preserves=uncertain_gaps,
        ))
    if unavailable_decisions:
        results.append(finding(
            "card_reconciliation:decisions_unavailable",
            "unknown",
            f"Decision field unavailable on {len(unavailable_decisions)} card(s)",
            check=check,
            evidence="cards=" + ",".join(unavailable_decisions[:10]),
            preserves=uncertain_decisions,
        ))

    if not results:
        results.append(finding(
            "card_reconciliation:summary",
            "ok",
            f"Card/worker reconciliation clean ({len(data.get('records') or [])} cards checked)",
            check=check,
        ))
    return [search_ok, *results]


def _ddb_val(attr: dict | None):
    if not isinstance(attr, dict):
        return None
    if "S" in attr:
        return attr["S"]
    if "N" in attr:
        num = attr["N"]
        return int(num) if num.isdigit() or (num.startswith("-") and num[1:].isdigit()) else float(num)
    if "L" in attr:
        return [_ddb_val(x) for x in attr["L"]]
    return None


def _provider_effective_remaining(provider: dict) -> float | None:
    """Match src/server/quota/parse.ts effectiveAvailability / windows interpretation."""
    semantics = provider.get("quotaSemantics") or {}
    eff_list = semantics.get("effectiveAvailability")
    if isinstance(eff_list, list):
        known = [
            s for s in eff_list
            if isinstance(s, dict)
            and s.get("status") == "known"
            and isinstance(s.get("effectivePercentRemaining"), (int, float))
        ]
        all_models = next((s for s in known if s.get("scope") == "all_models"), None)
        chosen = all_models or (known[0] if known else None)
        if chosen is not None:
            return float(chosen["effectivePercentRemaining"])

    windows = provider.get("windows")
    if isinstance(windows, list):
        vals = [
            float(w["percentRemaining"])
            for w in windows
            if isinstance(w, dict) and isinstance(w.get("percentRemaining"), (int, float))
        ]
        if vals:
            return min(vals)
    return None


def check_ci_provider_capacity(cfg: dict, now: float, *, cmd_fn=run_cmd, deadline: float | None = None) -> list[dict]:
    if not cfg.get("enabled", True):
        return []
    check = "ci_provider_capacity"
    results: list[dict] = []
    timeout = remaining_timeout(float(cfg.get("timeout_seconds", 20)), deadline)

    # 1. Provider quota via quota-axi.
    quota_cmd = cfg.get("quota_command")
    if quota_cmd:
        rc, out, err = cmd_fn(quota_cmd, timeout=remaining_timeout(timeout, deadline))
        if rc != 0:
            results.append(finding(
                "ci_provider:quota",
                "unknown",
                f"quota-axi command failed (exit {rc})",
                check=check,
                evidence=redact_text(err.strip())[:200],
            ))
        else:
            try:
                qdata = json.loads(out)
                providers = qdata.get("providers")
                if not isinstance(providers, list):
                    raise ValueError("missing providers array")
                tracked_names = set(cfg.get("quota_providers") or [])
                available: list[str] = []
                exhausted: list[str] = []
                unknown_providers: set[str] = set()
                for p in providers:
                    if not isinstance(p, dict):
                        continue
                    name = str(p.get("provider") or "").strip()
                    if not name:
                        continue
                    if p.get("notSetUp") is True:
                        continue
                    if tracked_names and name not in tracked_names:
                        continue
                    state = p.get("state") or {}
                    if state.get("status") != "fresh" or state.get("stale") is True:
                        unknown_providers.add(name)
                        continue
                    rem = _provider_effective_remaining(p)
                    if rem is None:
                        unknown_providers.add(name)
                    elif rem <= 0:
                        exhausted.append(name)
                    else:
                        available.append(name)
                unknown_providers.update(tracked_names.difference(available, exhausted))
                if not available and not exhausted and not unknown_providers:
                    results.append(finding("ci_provider:quota", "unknown", "No configured quota providers reported", check=check))
                elif not available and unknown_providers:
                    results.append(finding(
                        "ci_provider:quota",
                        "unknown",
                        f"No confirmed available quota provider (exhausted={sorted(exhausted)}, unknown={sorted(unknown_providers)})",
                        check=check,
                    ))
                elif not available:
                    results.append(finding(
                        "ci_provider:quota",
                        "fail",
                        f"Provider capacity exhausted (exhausted={sorted(exhausted)})",
                        check=check,
                    ))
                else:
                    results.append(finding(
                        "ci_provider:quota",
                        "ok",
                        f"Provider capacity available (available={sorted(available)}, exhausted={sorted(exhausted)}, unknown={sorted(unknown_providers)})",
                        check=check,
                    ))
            except ValueError as exc:
                results.append(finding("ci_provider:quota", "unknown", f"quota-axi output unreadable: {exc}", check=check))

    # 2. AWS CI pool queue depth & lease state.
    hosts_cmd = cfg.get("ci_pool_hosts_command")
    active_cmd = cfg.get("ci_pool_active_command")
    if hosts_cmd and active_cmd:
        host_ttl = float(cfg.get("host_ttl_seconds", 120))
        stall_seconds = float(cfg.get("ci_queue_stall_seconds", 180))
        lease_grace = float(cfg.get("lease_grace_seconds", 60))

        rc_h, out_h, err_h = cmd_fn(hosts_cmd, timeout=remaining_timeout(timeout, deadline))
        rc_a, out_a, err_a = cmd_fn(active_cmd, timeout=remaining_timeout(timeout, deadline))
        if rc_h != 0 or rc_a != 0:
            results.append(finding(
                "ci_capacity:aws_query",
                "unknown",
                f"AWS CI pool DynamoDB read failed (hosts={rc_h}, active={rc_a})",
                check=check,
                evidence=redact_text((err_h or err_a).strip())[:240],
            ))
            return results

        try:
            host_items = json.loads(out_h).get("Items") or []
            active_items = json.loads(out_a).get("Items") or []
        except ValueError as exc:
            results.append(finding("ci_capacity:aws_query", "unknown", f"AWS CI pool JSON parse failed: {exc}", check=check))
            return results

        busy_counts: dict[str, int] = {}
        for item in active_items:
            owner_arn = str(_ddb_val(item.get("owner")) or _ddb_val(item.get("host")) or "")
            state = str(_ddb_val(item.get("state")) or "")
            if owner_arn and state in ("CLAIMED", "REGISTERING", "REGISTERED", "RUNNING"):
                busy_counts[owner_arn] = busy_counts.get(owner_arn, 0) + 1

        live_hosts: list[dict] = []
        idle_sizes: set[str] = set()
        for item in host_items:
            if _ddb_val(item.get("kind")) != "host":
                continue
            seen = _ddb_val(item.get("seen"))
            if not isinstance(seen, (int, float)) or (now - float(seen)) > host_ttl:
                continue
            sk = str(_ddb_val(item.get("sk")) or "")
            sizes = [str(s) for s in (_ddb_val(item.get("sizes")) or [])]
            explicit_free = _ddb_val(item.get("free_slots"))
            if explicit_free is None:
                explicit_free = _ddb_val(item.get("idle_slots"))
            if isinstance(explicit_free, (int, float)):
                free_slots = max(0, int(explicit_free))
            else:
                cap = _ddb_val(item.get("max_slots")) or _ddb_val(item.get("slots")) or 1
                free_slots = max(0, int(cap) - busy_counts.get(sk, 0))
            live_hosts.append({"sk": sk, "sizes": sizes, "seen": seen, "free_slots": free_slots})
            if free_slots > 0:
                idle_sizes.update(sizes)

        waiting: dict[str, list[str]] = {"queued_with_idle": [], "no_eligible_hosts": [], "stuck_lease": []}
        for item in active_items:
            if _ddb_val(item.get("kind")) != "request":
                continue
            state = str(_ddb_val(item.get("state")) or "")
            size = str(_ddb_val(item.get("size")) or "")
            sk = str(_ddb_val(item.get("sk")) or _ddb_val(item.get("pk")) or "")
            repo = str(_ddb_val(item.get("repo")) or "")
            job = str(_ddb_val(item.get("job")) or "")
            created = _ddb_val(item.get("created"))
            claim_until = _ddb_val(item.get("claim_until"))
            job_id = sk or f"{repo}:{job}:{size}"

            if state == "QUEUED" and isinstance(created, (int, float)):
                age = now - float(created)
                if age >= stall_seconds:
                    confirmed_eligible = [h for h in live_hosts if not size or size in h["sizes"]]
                    possible_eligible = [h for h in live_hosts if not size or not h["sizes"] or size in h["sizes"]]
                    idle_eligible = [h for h in confirmed_eligible if h["free_slots"] > 0]
                    if idle_eligible:
                        waiting["queued_with_idle"].append(f"{repo}:{job} ({size}) {int(age)}s")
                    elif not possible_eligible:
                        waiting["no_eligible_hosts"].append(f"{repo}:{job} ({size}) {int(age)}s")
            elif state in ("CLAIMED", "REGISTERING") and isinstance(claim_until, (int, float)):
                if now > float(claim_until) + lease_grace:
                    waiting["stuck_lease"].append(f"{job_id} {state}")

        # One finding per incident class, never one per job. Only a pool with no
        # live hosts at all while jobs wait is an outage that may page the owner.
        waiting_jobs = sum(len(v) for v in waiting.values())
        if waiting_jobs and not live_hosts:
            results.append(finding(
                "ci_capacity:pool_down",
                "fail",
                f"AWS CI pool has no live hosts while {waiting_jobs} job(s) wait",
                check=check,
                evidence="; ".join(f"{k}={len(v)}" for k, v in waiting.items() if v),
                recoverable=True,
            ))
        if waiting_jobs:
            parts = [
                f"{k}={len(v)} [" + ", ".join(v[:6]) + (" ..." if len(v) > 6 else "") + "]"
                for k, v in waiting.items() if v
            ]
            results.append(finding(
                "ci_capacity:jobs_waiting",
                "warn",
                f"{waiting_jobs} CI job(s) waiting on the AWS CI pool (live_hosts={len(live_hosts)})",
                check=check,
                evidence="; ".join(parts)[:900],
            ) | {"live_hosts": len(live_hosts)})
        else:
            results.append(finding(
                "ci_capacity:pool",
                "ok",
                f"AWS CI pool healthy (live_hosts={len(live_hosts)}, idle_sizes={sorted(idle_sizes)})",
                check=check,
            ) | {"live_hosts": len(live_hosts)})

    return results


def _parse_inbox_note_time(note_path: Path) -> tuple[float | None, str]:
    headers: dict[str, str] = {}
    with note_path.open("r", encoding="utf-8", errors="replace") as stream:
        for idx, line in enumerate(stream):
            if idx >= 64:
                break
            stripped = line.rstrip("\r\n")
            if stripped == "--":
                break
            key, sep, val = stripped.partition("=")
            if sep == "=":
                headers[key.strip()] = val.strip()
    note_id = headers.get("id") or note_path.stem
    ts = parse_iso(headers.get("at"))
    if ts is None:
        for candidate in (note_id, note_path.stem):
            m = re.match(r"^(\d+)(?:-|$)", candidate)
            if m:
                ts = float(m.group(1))
                break
    return ts, note_id


def check_home_inbox(cfg: dict, now: float, *, top_cfg: dict | None = None) -> list[dict]:
    if not cfg.get("enabled", True):
        return []
    homes = cfg.get("homes") or []
    if not homes:
        return []
    check = "home_inbox"
    threshold_hours = max(0.0, float(cfg.get("unread_note_business_hours", DEFAULT_UNREAD_NOTE_BUSINESS_HOURS)))
    biz_spec = _business_hours_spec(cfg, top_cfg)
    results: list[dict] = []

    for entry in homes:
        if not isinstance(entry, dict):
            results.append(finding("home_inbox:config", "unknown", "Home inbox entry must be an object", check=check))
            continue
        label = str(entry.get("label") or "").strip()
        inbox_raw = str(entry.get("inbox_path") or "").strip()
        if not label or not inbox_raw:
            results.append(finding("home_inbox:config", "unknown", "Home inbox entry missing label or inbox_path", check=check))
            continue
        slug = re.sub(r"[^a-zA-Z0-9._-]+", "_", label).strip("_") or "home"
        inbox_dir = Path(inbox_raw)
        try:
            note_paths = sorted(p for p in inbox_dir.iterdir() if p.name.endswith(".note"))
        except FileNotFoundError:
            continue
        except OSError as exc:
            results.append(finding(
                f"home_inbox:unreadable:{slug}",
                "unknown",
                f"Unable to read inbox for {label}: {exc}",
                check=check,
                preserves=[f"home_inbox:unread:{slug}"],
            ))
            continue

        stale_notes: list[tuple[float, str, float]] = []
        unreadable_notes = 0
        for note_path in note_paths:
            try:
                if not stat.S_ISREG(note_path.stat().st_mode):
                    continue
                note_ts, note_id = _parse_inbox_note_time(note_path)
            except FileNotFoundError:
                continue
            except OSError:
                unreadable_notes += 1
                continue
            if note_ts is None:
                continue
            elapsed_bh = _business_seconds_between(note_ts, now, biz_spec) / 3600.0
            if elapsed_bh > threshold_hours:
                stale_notes.append((elapsed_bh, note_id, note_ts))

        if stale_notes:
            stale_notes.sort(key=lambda item: item[0], reverse=True)
            oldest_bh, oldest_id, oldest_ts = stale_notes[0]
            thr_str = f"{int(threshold_hours)}" if threshold_hours.is_integer() else f"{threshold_hours}"
            results.append(finding(
                f"home_inbox:unread:{slug}",
                "warn",
                f"Home {label} has {len(stale_notes)} unhandled inbox note(s) older than {thr_str} business hours (oldest {oldest_bh:.1f}h: {oldest_id})",
                check=check,
                evidence=(
                    f"home={label} count={len(stale_notes)} oldest_note={oldest_id} "
                    f"oldest_at={iso_utc(oldest_ts)} oldest_business_hours={oldest_bh:.2f} "
                    f"threshold_hours={threshold_hours}"
                ),
            ))
        elif unreadable_notes:
            results.append(finding(
                f"home_inbox:unreadable:{slug}",
                "unknown",
                f"Unable to read {unreadable_notes} note file(s) in inbox for {label}",
                check=check,
                preserves=[f"home_inbox:unread:{slug}"],
            ))

    if not results:
        results.append(finding(
            "home_inbox:all",
            "ok",
            f"All {len(homes)} configured home inbox(es) within {threshold_hours} business hour(s)",
            check=check,
        ))
    return results


def _select_recovery_commands(c_cfg: dict, failed_findings: list[dict]) -> list:
    puller_keys = {"discuss_delivery:puller_health", "discuss_delivery:puller_stale", "discuss_delivery:puller_upgrade"}
    puller_cmds = c_cfg.get("puller_recovery_commands") or []
    base_cmds = c_cfg.get("recovery_commands") or []
    failed_keys = {f["key"] for f in failed_findings if f.get("recoverable")}
    cmds: list = []
    if (failed_keys - puller_keys or not puller_cmds) and base_cmds:
        cmds.extend(base_cmds)
    if (failed_keys & puller_keys) and puller_cmds:
        for cmd in puller_cmds:
            if cmd not in cmds:
                cmds.append(cmd)
    return cmds


def attempt_recovery(check_name: str, commands: list, c_cfg: dict, state: dict, now: float, *, cmd_fn=run_cmd, deadline: float | None = None) -> str | None:
    if not commands:
        return None
    cooldown = float(c_cfg.get("recovery_cooldown_seconds", DEFAULT_RECOVERY_COOLDOWN_SECONDS))
    last_at = (state.get("recovery") or {}).get(check_name)
    if isinstance(last_at, (int, float)) and (now - float(last_at)) < cooldown:
        return f"recovery skipped (cooldown {int(cooldown - (now - float(last_at)))}s remaining)"
    state.setdefault("recovery", {})[check_name] = now
    outputs: list[str] = []
    for cmd in commands:
        safe_cmd = redact_text(" ".join(str(x) for x in cmd))
        try:
            timeout = remaining_timeout(float(c_cfg.get("recovery_timeout_seconds", 30)), deadline)
            rc, _out, err = cmd_fn(cmd, timeout=timeout)
            err_clean = redact_text(err.strip())[:120]
            outputs.append(f"{safe_cmd} -> exit {rc}" + (f" ({err_clean})" if rc and err_clean else ""))
        except PassBudgetExhausted:
            break
        except (OSError, subprocess.SubprocessError) as exc:
            outputs.append(f"{safe_cmd} -> {type(exc).__name__}")
    return "; ".join(outputs)


def _unverified_covers_incident(result: dict, key: str, check: str) -> bool:
    if result["check"] != check:
        return False
    scope = result["key"]
    if result["status"] == "unknown":
        if scope in (key, f"{check}:budget_exhausted", "card_reconciliation:unknown_coverage"):
            return True
        if scope.startswith("waiting_checkin_unknown:"):
            card_id = scope.split(":", 1)[1]
            return key in (f"waiting_no_checkin:{card_id}", f"waiting_checkin_overdue:{card_id}")
        if "preserves" in result:
            return key in result["preserves"]
    prefixes = {
        "clawson_pickup:tunnel_readyz": ("clawson_pickup:credential", "clawson_pickup:mcp", "clawson_pickup:freshness", "clawson_pickup:queued_unclaimed:"),
        "clawson_pickup:credential": ("clawson_pickup:mcp", "clawson_pickup:freshness", "clawson_pickup:queued_unclaimed:"),
        "clawson_pickup:mcp": ("clawson_pickup:freshness", "clawson_pickup:queued_unclaimed:"),
        "clawson_pickup:incomplete": ("clawson_pickup:freshness", "clawson_pickup:queued_unclaimed:"),
        "clawson_pickup:freshness": ("clawson_pickup:queued_unclaimed:",),
        "discuss_delivery:credential": ("discuss_delivery:bridge", "discuss_delivery:puller_stale", "discuss_delivery:puller_upgrade"),
        "discuss_delivery:puller_health": ("discuss_delivery:puller_stale", "discuss_delivery:puller_upgrade"),
        "card_reconciliation:search_work": ("stale_worker_list:", "card_gap:", "orphan_worker:", "worker_", "hidden_request_wait:",
                                             "hidden_decision_", "answered_decision_", "waiting_no_checkin:",
                                             "waiting_checkin_overdue:", "waiting_external_actor_stalled:"),
        "ci_capacity:aws_query": ("ci_capacity:",),
    }
    return result["status"] in ("fail", "unknown") and key.startswith(prefixes.get(scope, ()))


def _pass_budget(config: dict) -> tuple[float, float, float]:
    requested = float(config.get("pass_budget_seconds", DEFAULT_PASS_BUDGET_SECONDS))
    budget = min(requested if requested > 0 else DEFAULT_PASS_BUDGET_SECONDS, SERVICE_TIMEOUT_SECONDS)
    return budget, min(PASS_ALERT_RESERVE_SECONDS, budget * 0.25), min(PASS_PERSISTENCE_RESERVE_SECONDS, budget * 0.15)


def evaluate_once(
    config: dict,
    state: dict,
    now: float,
    *,
    http_fn=http_json,
    mcp_fn=mcp_call,
    cmd_fn=run_cmd,
    token_fn=read_token,
    sleep_fn=time.sleep,
    dry_run_alert: bool = False,
) -> dict:
    persistence = float(config.get("persistence_seconds", DEFAULT_PERSISTENCE_SECONDS))
    budget, alert_reserve, persistence_reserve = _pass_budget(config)
    pass_started = time.monotonic()
    alert_deadline = pass_started + budget - persistence_reserve
    probe_deadline = alert_deadline - alert_reserve
    prior_incidents = state.get("incidents", {})
    def read_credential(spec, deadline=probe_deadline):
        return read_token(spec, deadline=deadline) if token_fn is read_token else token_fn(spec)

    checks_cfg = config.get("checks") or {}
    routing_homes: list[dict] = []

    runners = [
        ("discuss_delivery", lambda c: check_discuss_delivery(c, now, http_fn=http_fn, token_fn=read_credential, sleep_fn=sleep_fn, deadline=probe_deadline)),
        ("jira_watcher", lambda c: check_jira_watcher(c, now, cmd_fn=cmd_fn, deadline=probe_deadline)),
        ("clawson_pickup", lambda c: check_clawson_pickup(c, now, http_fn=http_fn, mcp_fn=mcp_fn, token_fn=read_credential, deadline=probe_deadline)),
        ("mate_connectivity", lambda c: check_mate_connectivity(c, now, http_fn=http_fn, mcp_fn=mcp_fn, token_fn=read_credential, deadline=probe_deadline)),
        ("card_worker_reconciliation", lambda c: check_card_worker_reconciliation(c, now, top_cfg=config, mcp_fn=mcp_fn, token_fn=read_credential, deadline=probe_deadline, prior_incidents=prior_incidents, cmd_fn=cmd_fn, routing_homes=routing_homes)),
        ("ci_provider_capacity", lambda c, observed_at=now: check_ci_provider_capacity(c, observed_at, cmd_fn=cmd_fn, deadline=probe_deadline)),
        ("home_inbox", lambda c: check_home_inbox(c, now, top_cfg=config)),
    ]

    all_findings: list[dict] = []
    recoveries: dict[str, dict] = {}
    for name, fn in runners:
        if name not in checks_cfg:
            continue
        c_cfg = checks_cfg.get(name) or {}
        if not c_cfg.get("enabled", True):
            continue
        try:
            remaining_timeout(1.0, probe_deadline)
            findings = fn(c_cfg)
        except PassBudgetExhausted:
            all_findings.append(finding(f"{name}:budget_exhausted", "unknown", f"Check '{name}' skipped: pass budget exhausted", check=name))
            continue

        recoverable_fails = [f for f in findings if f["status"] == "fail" and f.get("recoverable")]
        commands = _select_recovery_commands(c_cfg, recoverable_fails) if recoverable_fails and not dry_run_alert else []
        pool_down = any(f["key"] == "ci_capacity:pool_down" for f in recoverable_fails)
        if commands and time.monotonic() < probe_deadline:
            rec_note = attempt_recovery(name, commands, c_cfg, state, now, cmd_fn=cmd_fn, deadline=probe_deadline)
            delay = float(c_cfg.get("post_recovery_delay_seconds", 3.0))
            try:
                if delay > 0 and cmd_fn is run_cmd:
                    sleep_fn(remaining_timeout(delay, probe_deadline))
                remaining_timeout(1.0, probe_deadline)
                if name == "ci_provider_capacity":
                    recheck_now = now + (time.monotonic() - pass_started)
                    after = fn(c_cfg, recheck_now)
                else:
                    after = fn(c_cfg)
                if time.monotonic() >= probe_deadline:
                    raise PassBudgetExhausted
            except PassBudgetExhausted:
                after = None
            if pool_down:
                live_count = next((f["live_hosts"] for f in (after or []) if "live_hosts" in f), None)
                recovered = None if live_count is None else live_count > 0
            else:
                rechecked = after if after is not None else findings
                after_by_key = {f["key"]: f["status"] for f in rechecked}
                recovered = all(after_by_key.get(f["key"]) == "ok" for f in recoverable_fails) and not any(f["status"] == "fail" for f in rechecked)
            recoveries[name] = {"note": rec_note, "verified_recovered": recovered}
            if after is not None:
                findings = after
        elif commands and pool_down:
            recoveries[name] = {"note": "probe budget exhausted", "verified_recovered": None}
        all_findings.extend(findings)

    alert_cfg = config.get("alert") or {}
    delivery_cfg = checks_cfg.get("card_worker_reconciliation") or {}
    inbox_configured = delivery_cfg.get("enabled", True) and bool(delivery_cfg.get("mcp_url"))
    coordinator = next((row["home"] for row in routing_homes if row.get("coordinator")), None)
    incidents = state.setdefault("incidents", {})
    incident_keys: dict[str, str] = {}
    incident_scopes: dict[str, list[tuple[str, str]]] = {}
    for check, probe_key in (
        ("clawson_pickup", "clawson_pickup:mcp"),
        ("card_worker_reconciliation", "card_reconciliation:search_work"),
    ):
        settings = checks_cfg.get(check) or {}
        url = settings.get("mcp_url")
        if not url or not settings.get("enabled", True):
            continue
        key = "mcp:search_work:" + sha256(str(url).encode()).hexdigest()
        incident_keys[probe_key] = key
        incident_scopes.setdefault(key, []).append((probe_key, check))
        previous = incidents.pop(probe_key, None)
        if previous is not None:
            rec = incidents.setdefault(key, previous)
            rec["first_seen_at"] = min(rec["first_seen_at"], previous["first_seen_at"])
            if rec.get("alerted_at") is None:
                rec["alerted_at"] = previous.get("alerted_at")

    active_findings: dict[str, dict] = {}
    for f in all_findings:
        if f["status"] in ("fail", "warn"):
            active_findings.setdefault(incident_keys.get(f["key"], f["key"]), f)
    recovered_searches = {
        incident_keys[f["key"]]
        for f in all_findings
        if f["status"] == "ok" and f["key"] in incident_keys
    }
    unverified_findings = [f for f in all_findings if f["status"] in ("unknown", "fail")]
    for key, rec in list(incidents.items()):
        rec_check = rec.get("check") or key.split(":", 1)[0]
        scopes = incident_scopes.get(key, [(key, rec_check)])
        if key in active_findings or (key not in recovered_searches and any(
            _unverified_covers_incident(f, probe_key, check)
            for probe_key, check in scopes
            for f in unverified_findings
        )):
            continue
        del incidents[key]

    alerts_sent: list[dict] = []
    routed_findings: list[dict] = []
    responsible_owner = str(config.get("responsible_owner") or "configured-operator")
    checkin_grace = max(0.0, float(delivery_cfg.get(
        "checkin_grace_seconds",
        DEFAULT_CHECKIN_GRACE_SECONDS,
    )))
    ext_biz_spec = _business_hours_spec(delivery_cfg, config)
    ext_biz_date = _business_delivery_date(now, ext_biz_spec)
    ext_notified = state.setdefault("external_actor_notified_dates", {})
    cutoff_date = datetime.fromtimestamp(now - 7 * 86400, tz=timezone.utc).date().isoformat()
    for cid, d_str in list(ext_notified.items()):
        if not isinstance(d_str, str) or d_str < cutoff_date:
            del ext_notified[cid]

    # Use the shared delivery budget for eligible owner pages first.
    def should_page(f: dict) -> bool:
        return f["status"] == "fail" and (
            f["check"] in ("discuss_delivery", "jira_watcher", "mate_connectivity")
            or (f["check"] == "ci_provider_capacity"
                and f["key"] in ("ci_capacity:pool_down", "ci_provider:quota"))
            or f["key"] in (
                "clawson_pickup:config",
                "clawson_pickup:tunnel_readyz",
                "clawson_pickup:credential",
                "clawson_pickup:mcp",
                "clawson_pickup:freshness",
                "card_reconciliation:search_work",
            )
        )

    for incident_key, f in sorted(active_findings.items(), key=lambda entry: should_page(entry[1]), reverse=True):
        page_owner = should_page(f)
        key = f["key"]
        rec = incidents.get(incident_key)
        if not rec:
            rec = {
                "check": f["check"],
                "first_seen_at": now,
                "last_seen_at": now,
                "alerted_at": None,
                "summary": f["summary"],
                "evidence": f.get("evidence", ""),
            }
            incidents[incident_key] = rec
        else:
            rec["check"] = f["check"]
            rec["last_seen_at"] = now
            rec["summary"] = f["summary"]
            rec["evidence"] = f.get("evidence", "")

        include_recovery = f["check"] != "ci_provider_capacity" or key == "ci_capacity:pool_down"
        rec_info = recoveries.get(f["check"]) if include_recovery else None
        if key == "ci_capacity:pool_down" and rec_info and rec_info["verified_recovered"] is None:
            continue
        first_seen = iso_utc(float(rec["first_seen_at"]))
        age = now - float(rec["first_seen_at"])
        routed = None
        if not page_owner:
            routed = {"key": key, "first_seen": first_seen}
            if rec.get("operator_home"):
                routed["home"] = rec["operator_home"]
            routed_findings.append(routed)
            if not inbox_configured:
                continue

        sent_at = "alerted_at" if page_owner else "finding_delivered_at"
        required_age = persistence if page_owner else (
            checkin_grace if key.startswith("waiting_checkin_overdue:") else 0.0
        )
        card_gap = key.startswith("card_gap:")
        escalate = False
        if card_gap:
            required_age = float(delivery_cfg.get("card_gap_grace_seconds", 1200))
            escalation_start = rec.get("finding_delivered_at")
            if escalation_start is None:
                escalation_start = rec.get("owner_first_attempt_at")
            escalate = (escalation_start is not None and
                        now - escalation_start >= float(delivery_cfg.get("card_gap_main_after_seconds", 3600)))
            if escalate:
                sent_at = "main_delivered_at"
                # Older incidents only recorded the destination of the first confirmed save.
                if coordinator and rec.get("finding_delivered_at") is not None and rec.get("operator_home") == coordinator:
                    continue
        is_ext_stalled = key.startswith("waiting_external_actor_stalled:")
        ext_card_id = key.split(":", 1)[1] if is_ext_stalled else ""
        delivery_identity_ts = float(rec["first_seen_at"])
        eligible_to_deliver = age >= required_age and time.monotonic() < alert_deadline
        already_delivered = rec.get(sent_at) is not None
        if is_ext_stalled and eligible_to_deliver:
            if ext_biz_date is None or ext_notified.get(ext_card_id) == ext_biz_date:
                eligible_to_deliver = False
            elif already_delivered:
                delivery_identity_ts = now
                already_delivered = False
                if not dry_run_alert:
                    rec["delivery_period_at"] = now
                    rec["finding_delivered_at"] = None
                    rec.pop("coordinator_pending", None)
            else:
                delivery_identity_ts = float(rec.get("delivery_period_at") or rec["first_seen_at"])
        if eligible_to_deliver and not already_delivered:
            if rec_info:
                recovery_line = f"Recovery: {redact_text(str(rec_info['note']))} (verified_recovered={rec_info['verified_recovered']})"
            elif include_recovery:
                recovery_line = f"Recovery: not attempted; owner={responsible_owner}"
            else:
                recovery_line = None
            subject_prefix = str(alert_cfg.get("subject_prefix") or "")
            subject = f"{subject_prefix}Tin Star watchdog: {f['check']} ({key})"
            body = "\n".join([
                f"{'Warning' if f['status'] == 'warn' else 'Failure'}: {f['summary']}",
                f"Key: {key}",
                f"Owner: {responsible_owner}",
                f"First seen: {first_seen} (persisted {int(age)}s)",
                f"Evidence: {f.get('evidence') or 'none'}",
                *([recovery_line] if recovery_line is not None else []),
            ])
            if routed is not None:
                local_home = delivery_cfg.get("local_home")
                home = _watchdog_owner_home(delivery_cfg, f, routing_homes) if card_gap or local_home else None
                prefix = None
                if card_gap:
                    card, url = f["routing_card"]
                    subject = f"{subject_prefix}In Progress card {card}"
                    reference = f"{card} ({url})" if url else card
                    body = f"No running work seen for {reference} since {first_seen}"
                    prefix = (delivery_cfg.get("home_inbox_commands") or {}).get(home)
                    if not isinstance(prefix, list) or not all(isinstance(arg, str) for arg in prefix):
                        prefix = None
                direct = (home and (home == local_home or prefix) and not rec.get("coordinator_pending")
                          and not escalate and (not card_gap or home != coordinator))
                if direct:
                    label = next(row["label"] for row in reversed(routing_homes) if row["home"] == home)
                    if card_gap and not dry_run_alert:
                        rec.setdefault("owner_first_attempt_at", now)
                    delivery = _deliver_local_watchdog_finding(
                        home, label, f, delivery_identity_ts, subject, body, prefix=prefix,
                        cmd_fn=cmd_fn, deadline=alert_deadline, dry_run=dry_run_alert,
                    )
                else:
                    delivery = deliver_watchdog_finding(
                        delivery_cfg, f, delivery_identity_ts, subject, body, mcp_fn=mcp_fn,
                        token_fn=lambda spec: read_credential(spec, alert_deadline), deadline=alert_deadline, dry_run=dry_run_alert,
                    )
                if delivery.pop("pending", False) or (card_gap and not direct and not delivery["sent"]):
                    rec["coordinator_pending"] = True
                home = delivery.pop("home", None)
                if home:
                    rec["operator_home"] = routed["home"] = home
            else:
                sent, detail = send_alert(alert_cfg, subject, body, dry_run=dry_run_alert, deadline=alert_deadline)
                delivery = {"sent": sent, "detail": detail}

            if delivery["sent"] and not dry_run_alert:
                rec[sent_at] = now
                if card_gap and not direct:
                    rec["main_delivered_at"] = now
                    rec.setdefault("finding_delivered_at", now)
                if is_ext_stalled and ext_biz_date is not None:
                    ext_notified[ext_card_id] = ext_biz_date
            if routed is None:
                alerts_sent.append({"key": key, **delivery, "subject": subject})
            else:
                routed["operator_delivery"] = delivery

    state["last_run_at"] = now
    state["last_run_iso"] = iso_utc(now)
    return {
        "at": iso_utc(now),
        "timestamp": now,
        "findings": all_findings,
        "recoveries": recoveries,
        "alerts_sent": alerts_sent,
        "active_incident_count": len(incidents),
        "routed_findings": routed_findings,
    }


def write_heartbeat(config: dict, result: dict, *, cmd_fn=run_cmd) -> None:
    hb = config.get("heartbeat") or {}
    payload = {
        "schema": "tinstar.watchdog-heartbeat.v1",
        "timestamp": result["timestamp"],
        "iso": result["at"],
        "watchdog_host": str(config.get("host_name") or hb.get("watchdog_host") or "watchdog-host"),
        "active_incident_count": result["active_incident_count"],
        "alerts_sent": len(result["alerts_sent"]),
    }
    if hb.get("local_file"):
        atomic_write_json(Path(hb["local_file"]), payload)
    if hb.get("publish_command"):
        _, _, persistence_reserve = _pass_budget(config)
        rc, _out, err = cmd_fn(
            list(hb["publish_command"]),
            timeout=min(float(hb.get("timeout_seconds", 15)), persistence_reserve * 0.75),
            stdin_text=json.dumps(payload) + "\n",
        )
        if rc != 0:
            print(f"heartbeat publish failed (exit {rc}): {redact_text(err.strip())[:200]}", file=sys.stderr)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", required=True, type=Path, help="Path to watchdog JSON config")
    parser.add_argument("--state-dir", type=Path, help="Override state directory")
    parser.add_argument("--dry-run-alert", action="store_true", help="Do not invoke alert commands or mutate live state/heartbeat")
    args = parser.parse_args(argv)

    config = json.loads(args.config.read_text(encoding="utf-8"))
    state_dir = args.state_dir or Path(config.get("state_dir") or Path.home() / ".local/state/tinstar-watchdog")
    with single_run_lock(state_dir / "watchdog.lock") as acquired:
        if not acquired:
            return 0
        state_path = state_dir / "state.json"
        try:
            state = json.loads(state_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            state = {}
        now = time.time()
        result = evaluate_once(config, state, now, dry_run_alert=args.dry_run_alert)
        if not args.dry_run_alert:
            atomic_write_json(state_path, state)
            atomic_write_json(state_dir / "last-run.json", result)
            write_heartbeat(config, result)
        print(json.dumps({
            "at": result["at"],
            "active_incident_count": result["active_incident_count"],
            "alerts_sent": result["alerts_sent"],
            "recoveries": result["recoveries"],
            "summary": [
                {"key": f["key"], "status": f["status"], "summary": f["summary"]}
                for f in result["findings"] if f["status"] != "ok"
            ],
        }))
        return 0


if __name__ == "__main__":
    raise SystemExit(main())
