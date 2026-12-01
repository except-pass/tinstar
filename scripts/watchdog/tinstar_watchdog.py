#!/usr/bin/env python3
"""Deterministic Tin Star infrastructure & reconciliation watchdog.

Runs periodically (e.g. every 5 minutes via systemd timer) with a single-run
kernel lock, no AI calls, bounded retries/recoveries, and deduplicated alerts
for failures persisting past the configured persistence threshold (default 15m).
All host-specific endpoints, commands, and actor names live in external config.
"""
from __future__ import annotations

import argparse
from contextlib import contextmanager
from datetime import datetime, timezone
import fcntl
import json
import os
from pathlib import Path
import shlex
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
import uuid


DEFAULT_PERSISTENCE_SECONDS = 900
DEFAULT_RECOVERY_COOLDOWN_SECONDS = 300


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


def read_token(spec: dict | None) -> str | None:
    if not spec:
        return None
    if spec.get("token_command"):
        res = subprocess.run(
            spec["token_command"],
            text=True,
            capture_output=True,
            timeout=float(spec.get("timeout_seconds", 10)),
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


def run_cmd(cmd: list[str], timeout: float = 20.0, stdin_text: str | None = None) -> tuple[int, str, str]:
    try:
        res = subprocess.run(
            cmd,
            input=stdin_text,
            text=True,
            capture_output=True,
            timeout=timeout,
            check=False,
        )
        return res.returncode, res.stdout, res.stderr
    except (OSError, subprocess.SubprocessError) as exc:
        return 127, "", f"{type(exc).__name__}: {exc}"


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


def send_alert(alert_cfg: dict, subject: str, body: str, *, dry_run: bool = False) -> tuple[bool, str]:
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
            rc, _out, err = run_cmd(full_cmd, timeout=float(alert_cfg.get("timeout_seconds", 30)), stdin_text=body)
            if rc == 0:
                return True, f"sent via {key}"
            errors.append(f"{key} exited {rc}: {err.strip()[:200]}")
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
) -> dict:
    return {
        "key": incident_key,
        "check": check,
        "status": status,  # "ok" | "fail" | "unknown"
        "summary": summary,
        "evidence": evidence,
        "recoverable": recoverable,
    }


def check_discuss_delivery(cfg: dict, now: float, *, http_fn=http_json, token_fn=read_token) -> list[dict]:
    if not cfg.get("enabled", True):
        return []
    check = "discuss_delivery"
    owner_base = str(cfg["owner_base"]).rstrip("/")
    bridge_base = str(cfg.get("bridge_base") or owner_base).rstrip("/")
    owner_login = str(cfg["owner_login"])
    timeout = float(cfg.get("timeout_seconds", 15))
    puller_max_age = float(cfg.get("puller_max_age_seconds", 300))
    grace_seconds = float(cfg.get("puller_grace_seconds", 180))

    try:
        token = token_fn(cfg.get("token"))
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
    try:
        st, created = http_fn(
            f"{owner_base}/api/ask/requests",
            method="POST",
            headers=owner_headers,
            body={
                "synthetic_id": synthetic_id,
                "client_key": client_key,
                "card_id": "00000000000000000000000000000000",
                "question": f"Watchdog synthetic probe {client_key}",
                "view": {"scene": "overview"},
            },
            timeout=timeout,
        )
        if st != 200 or created.get("ok") is not True:
            raise RuntimeError(f"create status={st}")
        req_id = created["data"]["request_id"]
        conv_id = created["data"]["conversation_id"]

        st, work = http_fn(bridge_url, headers=auth_headers, timeout=timeout)
        pending = (work.get("data") or {}).get("pending") or []
        if st != 200 or work.get("ok") is not True or not any(p.get("request_id") == req_id for p in pending):
            raise RuntimeError(f"bridge pull missing synthetic request (status={st})")
        item = next(p for p in pending if p.get("request_id") == req_id)

        note_id = f"watchdog-{synthetic_id}"
        reply_text = f"Watchdog synthetic reply {client_key}"
        st, note_res = http_fn(
            bridge_url,
            method="POST",
            headers=auth_headers,
            body={
                "request_id": req_id,
                "note": {
                    "schema": "fm-inbox-note.v1",
                    "outcome": "created",
                    "id": note_id,
                    "request_id": item["inbox_request_id"],
                    "saved": True,
                    "announced": True,
                    "acknowledged": False,
                },
            },
            timeout=timeout,
        )
        if st != 200 or note_res.get("ok") is not True:
            raise RuntimeError(f"bridge note post status={st}")

        st, rep_res = http_fn(
            bridge_url,
            method="POST",
            headers=auth_headers,
            body={"request_id": req_id, "reply": {"id": note_id, "at": iso_utc(max(now, time.time()) + 1.0), "cursor": "1", "body": reply_text}},
            timeout=timeout,
        )
        if st != 200 or rep_res.get("ok") is not True:
            raise RuntimeError(f"bridge reply post status={st}")

        st, conv = http_fn(
            f"{owner_base}/api/ask/conversations/{conv_id}?synthetic_id={synthetic_id}",
            headers=owner_headers,
            timeout=timeout,
        )
        turns = (conv.get("data") or {}).get("turns") or []
        if st != 200 or conv.get("ok") is not True or not any((t.get("reply") or {}).get("detail") == reply_text for t in turns):
            raise RuntimeError(f"conversation readback mismatch (status={st})")

        st, del_res = http_fn(bridge_url, method="DELETE", headers=auth_headers, timeout=timeout)
        if st != 200 or del_res.get("ok") is not True:
            raise RuntimeError(f"synthetic cleanup status={st}")
        bridge_ok = True
        results.append(finding("discuss_delivery:bridge", "ok", "Synthetic Discuss/Ask bridge round-trip passed", check=check))
    except Exception as exc:
        try:
            http_fn(bridge_url, method="DELETE", headers=auth_headers, timeout=5.0)
        except Exception:
            pass
        results.append(finding(
            "discuss_delivery:bridge",
            "fail",
            f"Discuss/Ask synthetic bridge check failed: {exc}",
            check=check,
            evidence=f"owner_base={owner_base} bridge_base={bridge_base} err={exc}",
            recoverable=True,
        ))

    if bridge_ok and cfg.get("check_puller_health", True):
        try:
            st, health = http_fn(f"{bridge_base}/api/ask/bridge/health", headers=auth_headers, timeout=timeout)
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
                    ))
                elif last_poll_ts is None:
                    if started_ts is not None and now - started_ts <= grace_seconds:
                        results.append(finding(
                            "discuss_delivery:puller_stale",
                            "ok",
                            "Bridge in startup grace window awaiting first puller poll",
                            check=check,
                        ))
                    else:
                        results.append(finding(
                            "discuss_delivery:puller_stale",
                            "fail",
                            "Ask puller has never polled /api/ask/bridge since server startup grace",
                            check=check,
                            evidence=f"started_at={data.get('started_at')} pending={data.get('pending_count')}",
                            recoverable=bool(cfg.get("puller_recovery_commands")),
                        ))
                else:
                    age = now - last_poll_ts
                    if age > puller_max_age:
                        results.append(finding(
                            "discuss_delivery:puller_stale",
                            "fail",
                            f"Ask puller poll is stale ({int(age)}s old > {int(puller_max_age)}s)",
                            check=check,
                            evidence=f"last_poll_at={data.get('last_poll_at')} version={data.get('last_puller_version')} pending={data.get('pending_count')}",
                            recoverable=bool(cfg.get("puller_recovery_commands")),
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


def check_jira_watcher(cfg: dict, now: float, *, cmd_fn=run_cmd) -> list[dict]:
    if not cfg.get("enabled", True):
        return []
    check = "jira_watcher"
    max_age = float(cfg.get("max_age_seconds", 600))
    timeout = float(cfg.get("timeout_seconds", 15))
    replay_cmd = cfg.get("replay_command")
    sources_cmd = cfg.get("sources_command")
    if not replay_cmd:
        return [finding("jira_watcher:config", "unknown", "No jira_watcher replay_command configured", check=check)]

    rc, out, err = cmd_fn(replay_cmd, timeout=timeout)
    if rc != 0:
        return [finding(
            "jira_watcher:replay",
            "fail",
            f"Jira event replay command failed (exit {rc})",
            check=check,
            evidence=err.strip()[:300],
            recoverable=True,
        )]

    newest_ts: float | None = None
    newest_state_fresh_until: float | None = None
    event_count = 0
    for line in out.splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            ev = json.loads(line)
        except ValueError:
            continue
        event_count += 1
        obs_ts = parse_iso(ev.get("observed_at"))
        if obs_ts is not None and (newest_ts is None or obs_ts > newest_ts):
            newest_ts = obs_ts
        state_obs = ev.get("stateObservation") or {}
        fu_ts = parse_iso(state_obs.get("fresh_until"))
        if fu_ts is not None and (newest_state_fresh_until is None or fu_ts > newest_state_fresh_until):
            newest_state_fresh_until = fu_ts

    results: list[dict] = []
    if newest_ts is None:
        results.append(finding(
            "jira_watcher:freshness",
            "fail",
            f"No Jira events found in journal replay (lines={event_count})",
            check=check,
            recoverable=True,
        ))
    else:
        age = now - newest_ts
        if age > max_age:
            results.append(finding(
                "jira_watcher:freshness",
                "fail",
                f"Jira watcher journal is stale ({int(age)}s since last event > {int(max_age)}s)",
                check=check,
                evidence=f"newest_observed_at={iso_utc(newest_ts)}",
                recoverable=True,
            ))
        else:
            results.append(finding(
                "jira_watcher:freshness",
                "ok",
                f"Jira watcher fresh ({int(age)}s ago)",
                check=check,
            ))

    if sources_cmd:
        src_rc, src_out, src_err = cmd_fn(sources_cmd, timeout=timeout)
        if src_rc != 0:
            results.append(finding(
                "jira_watcher:sources",
                "fail",
                f"Event publisher sources check failed (exit {src_rc})",
                check=check,
                evidence=src_err.strip()[:300],
                recoverable=True,
            ))
        else:
            prefixes = tuple(cfg.get("required_source_prefixes") or ["jira:", "jetstream:"])
            bad: list[str] = []
            matched = 0
            for line in src_out.splitlines():
                s = line.strip()
                if not s or not s.startswith(prefixes):
                    continue
                matched += 1
                tokens = s.split()
                status_words = [t for t in tokens[1:5] if t in ("ok", "partial", "stale", "error", "failed", "unconnected", "unavailable")]
                if any(w in ("stale", "error", "failed", "unconnected", "unavailable") for w in status_words):
                    bad.append(s[:160])
            if matched == 0:
                results.append(finding("jira_watcher:sources", "unknown", "No matching Jira sources in event-publisher output", check=check))
            elif bad:
                results.append(finding(
                    "jira_watcher:sources",
                    "fail",
                    f"Event publisher reports unhealthy Jira/relay source(s): {len(bad)}",
                    check=check,
                    evidence=" | ".join(bad[:3]),
                    recoverable=True,
                ))
            else:
                results.append(finding("jira_watcher:sources", "ok", f"All {matched} required Jira/relay sources healthy", check=check))

    return results


def _read_mcp_token(cfg: dict, token_fn=read_token) -> str | None:
    if cfg.get("token"):
        return token_fn(cfg["token"])
    if cfg.get("caller_header_file"):
        return Path(cfg["caller_header_file"]).read_text(encoding="utf-8").strip()
    return None


def check_clawson_pickup(cfg: dict, now: float, *, http_fn=http_json, mcp_fn=mcp_call, token_fn=read_token) -> list[dict]:
    if not cfg.get("enabled", True):
        return []
    check = "clawson_pickup"
    results: list[dict] = []
    timeout = float(cfg.get("timeout_seconds", 20))

    if cfg.get("health_url"):
        try:
            st, _body = http_fn(str(cfg["health_url"]), timeout=min(timeout, 8.0))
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
    except Exception as exc:
        return [finding("clawson_pickup:credential", "fail", f"MCP credential unavailable ({type(exc).__name__})", check=check)]

    owner = str(cfg.get("owner", "Clawson"))
    statuses = list(cfg.get("statuses") or ["Queued", "In Progress"])
    sla = float(cfg.get("pickup_sla_seconds", 1800))
    max_age = float(cfg.get("intentions_max_age_seconds", 300))

    try:
        st, data = mcp_fn(
            str(cfg["mcp_url"]),
            token,
            "search_work",
            {"owner": owner, "statuses": statuses, "limit": 50},
            caller=cfg.get("caller"),
            timeout=timeout,
        )
    except Exception as exc:
        return [finding(
            "clawson_pickup:mcp",
            "fail",
            f"MCP search_work owner={owner} unreachable: {exc}",
            check=check,
            recoverable=True,
        )]

    if st != 200 or "_rpc_error" in data or "_tool_error" in data or "_http_error" in data:
        return [finding(
            "clawson_pickup:mcp",
            "fail",
            f"MCP search_work owner={owner} failed (status={st})",
            check=check,
            evidence=json.dumps({k: v for k, v in data.items() if k.startswith("_")})[:240],
            recoverable=True,
        )]

    intentions = (data.get("coverage") or {}).get("intentions") or {}
    obs_ts = parse_iso(intentions.get("observedAt"))
    if intentions.get("status") != "fresh" or intentions.get("coverage") != "complete" or obs_ts is None or (now - obs_ts) > max_age:
        results.append(finding(
            "clawson_pickup:freshness",
            "fail",
            f"Clawson search_work coverage not fresh/complete (status={intentions.get('status')}, coverage={intentions.get('coverage')})",
            check=check,
            evidence=f"observedAt={intentions.get('observedAt')} error={intentions.get('error')}",
            recoverable=True,
        ))
        return results

    results.append(finding(
        "clawson_pickup:freshness",
        "ok",
        f"Clawson search_work fresh ({int(now - obs_ts)}s ago, total={data.get('total', 0)})",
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
                f"Clawson Queued card {key} unclaimed for {int((now - edited_ts) / 60)}m (> {int(sla / 60)}m)",
                check=check,
                evidence=f"url={card.get('url')} last_edited_time={card.get('last_edited_time')}",
            ))

    return results


def check_mate_connectivity(cfg: dict, now: float, *, http_fn=http_json, mcp_fn=mcp_call, token_fn=read_token) -> list[dict]:
    if not cfg.get("enabled", True):
        return []
    check = "mate_connectivity"
    timeout = float(cfg.get("timeout_seconds", 15))
    max_age = float(cfg.get("max_age_seconds", 600))
    expected_mates = [str(m).lower() for m in (cfg.get("expected_mates") or [])]

    results: list[dict] = []
    try:
        st, payload = http_fn(str(cfg["sources_url"]), timeout=timeout)
        if st != 200 or payload.get("ok") is not True:
            raise RuntimeError(f"HTTP {st}")
    except Exception as exc:
        return [finding(
            "mate_connectivity:sources_api",
            "fail",
            f"Tin Star /api/reconciliation/sources unreachable: {exc}",
            check=check,
            recoverable=True,
        )]

    fleet = (payload.get("data") or {}).get("fleet") or []
    by_label = {str((row.get("source") or {}).get("label", "")).lower(): row for row in fleet}

    for mate in expected_mates:
        row = by_label.get(mate)
        if not row:
            results.append(finding(
                f"mate_connectivity:mate:{mate}",
                "fail",
                f"Expected mate '{mate}' missing from Tin Star fleet sources",
                check=check,
                recoverable=True,
            ))
            continue
        obs = row.get("observation") or {}
        obs_ts = parse_iso(obs.get("observedAt"))
        status = obs.get("status")
        if status == "fresh" and obs_ts is not None and (now - obs_ts) <= max_age:
            results.append(finding(
                f"mate_connectivity:mate:{mate}",
                "ok",
                f"Mate '{mate}' snapshot fresh ({int(now - obs_ts)}s ago)",
                check=check,
            ))
        elif status == "unknown" and obs_ts is None:
            results.append(finding(
                f"mate_connectivity:mate:{mate}",
                "unknown",
                f"Mate '{mate}' snapshot status unknown (no observedAt)",
                check=check,
                evidence=f"error={obs.get('error')}",
            ))
        else:
            age_desc = f"{int(now - obs_ts)}s ago" if obs_ts is not None else "unknown age"
            results.append(finding(
                f"mate_connectivity:mate:{mate}",
                "fail",
                f"Mate '{mate}' snapshot is {status} ({age_desc})",
                check=check,
                evidence=f"observedAt={obs.get('observedAt')} coverage={obs.get('coverage')} error={obs.get('error')}",
                recoverable=True,
            ))

    # Package 3 handoff: mate Jira write access probe (supports check_write_access and check_jira_write_access).
    jira_mates = cfg.get("jira_write_check_mates") or []
    if jira_mates and cfg.get("mcp_url"):
        try:
            token = _read_mcp_token(cfg, token_fn=token_fn)
        except Exception as exc:
            return [*results, finding("jira_access:credential", "unknown", f"MCP credential unavailable ({type(exc).__name__})", check=check)]
        tool_candidates = list(cfg.get("jira_write_tools") or ["check_write_access", "check_jira_write_access"])
        for entry in jira_mates:
            mate_label = entry if isinstance(entry, str) else str(entry["caller"])
            mate_slug = mate_label.lower().replace(" ", "_")
            outcome_reported = False
            for tool_name in tool_candidates:
                try:
                    st, res = mcp_fn(str(cfg["mcp_url"]), token, tool_name, {}, caller=mate_label, timeout=timeout)
                except Exception as exc:
                    results.append(finding(f"jira_access:{mate_slug}", "unknown", f"Jira write check transport error for '{mate_label}': {type(exc).__name__}", check=check))
                    outcome_reported = True
                    break
                if st in (401, 403):
                    results.append(finding(
                        f"jira_access:{mate_slug}",
                        "fail",
                        f"Mate '{mate_label}' MCP access denied (HTTP {st})",
                        check=check,
                        evidence=f"tool={tool_name} http={st}",
                    ))
                    outcome_reported = True
                    break
                if "_rpc_error" in res or "_tool_error" in res:
                    err_txt = json.dumps(res)
                    if "-32601" in err_txt or "not found" in err_txt.lower() or "unknown tool" in err_txt.lower():
                        continue
                    results.append(finding(f"jira_access:{mate_slug}", "unknown", f"Jira write check tool error for '{mate_label}'", check=check, evidence=err_txt[:200]))
                    outcome_reported = True
                    break
                out = res.get("outcome")
                if out == "available":
                    results.append(finding(f"jira_access:{mate_slug}", "ok", f"Mate '{mate_label}' Jira write access available", check=check))
                elif out == "denied":
                    results.append(finding(
                        f"jira_access:{mate_slug}",
                        "fail",
                        f"Mate '{mate_label}' Jira write access denied ({res.get('code') or 'denied'})",
                        check=check,
                        evidence=json.dumps({k: res.get(k) for k in ("code", "missing", "caller") if res.get(k) is not None}),
                    ))
                else:
                    results.append(finding(
                        f"jira_access:{mate_slug}",
                        "unknown",
                        f"Mate '{mate_label}' Jira write access unknown ({out})",
                        check=check,
                        evidence=f"code={res.get('code')}",
                    ))
                outcome_reported = True
                break
            if not outcome_reported:
                results.append(finding(f"jira_access:{mate_slug}", "unknown", f"No Jira write-access check tool available for '{mate_label}'", check=check))

    return results


def _paginate_search_work(
    mcp_url: str,
    token: str | None,
    statuses: list[str],
    *,
    caller: str | None = None,
    timeout: float = 20.0,
    mcp_fn=mcp_call,
) -> dict:
    offset = 0
    all_records: list[dict] = []
    all_workers: list[dict] = []
    seen_workers: set[str] = set()
    first_page: dict | None = None
    for _ in range(20):
        st, page = mcp_fn(
            mcp_url,
            token,
            "search_work",
            {"statuses": statuses, "limit": 50, "offset": offset},
            caller=caller,
            timeout=timeout,
        )
        if st != 200 or "_rpc_error" in page or "_tool_error" in page or "_http_error" in page:
            raise RuntimeError(f"search_work failed (status={st})")
        if first_page is None:
            first_page = page
        all_records.extend(page.get("records") or [])
        for w in page.get("workers") or []:
            wid = str(w.get("id") or "")
            if wid and wid not in seen_workers:
                seen_workers.add(wid)
                all_workers.append(w)
        nxt = page.get("next_offset")
        if nxt is None or nxt <= offset:
            break
        offset = int(nxt)
    return {
        "coverage": (first_page or {}).get("coverage") or {},
        "records": all_records,
        "workers": all_workers,
    }


def check_card_worker_reconciliation(cfg: dict, now: float, *, mcp_fn=mcp_call, token_fn=read_token) -> list[dict]:
    if not cfg.get("enabled", True):
        return []
    check = "card_worker_reconciliation"
    timeout = float(cfg.get("timeout_seconds", 20))
    statuses = list(cfg.get("statuses") or [
        "Backlog", "To Do", "Queued", "In Progress", "Waiting For",
        "Decision", "Ready for Review", "Verify in Prod", "Waiting for Prod Release",
    ])
    hidden_actors = {str(a).strip().lower() for a in (cfg.get("hidden_request_actors") or ["owner"])}

    try:
        token = _read_mcp_token(cfg, token_fn=token_fn)
        data = _paginate_search_work(str(cfg["mcp_url"]), token, statuses, caller=cfg.get("caller"), timeout=timeout, mcp_fn=mcp_fn)
    except Exception as exc:
        return [finding(
            "card_reconciliation:search_work",
            "fail",
            f"Tin Star search_work failed: {exc}",
            check=check,
            recoverable=True,
        )]

    coverage = data.get("coverage") or {}
    intentions = coverage.get("intentions") or {}
    if intentions.get("status") != "fresh" or intentions.get("coverage") != "complete":
        return [finding(
            "card_reconciliation:unknown_coverage",
            "unknown",
            f"Work source coverage is {intentions.get('status')}/{intentions.get('coverage')}; suppressing card gap alerts",
            check=check,
            evidence=f"observedAt={intentions.get('observedAt')} error={intentions.get('error')}",
        )]

    results: list[dict] = []
    gap_count = 0
    orphan_count = 0
    hidden_count = 0
    stuck_decision_count = 0

    for rec in data.get("records") or []:
        card = (rec.get("card") or {}).get("source") or {}
        card_id = str(card.get("id") or "")
        card_key = (card.get("source") or {}).get("displayKey") or card_id
        card_url = str(card.get("url") or "")
        props = card.get("properties") or {}
        status = str((props.get("Status") or {}).get("value") or "")
        owner = str((props.get("Owner") or {}).get("value") or "")
        findings_list = rec.get("findings") or []

        # 1. Execution gap (In Progress without confirmed live worker; unknown-stale-source already separated).
        for f in findings_list:
            kind = f.get("kind")
            if kind == "task-execution-gap" and status == "In Progress":
                gap_count += 1
                results.append(finding(
                    f"card_gap:{card_id}",
                    "fail",
                    f"In Progress card {card_key} ({owner or 'unowned'}) has no confirmed live worker",
                    check=check,
                    evidence=f"url={card_url} reason={f.get('reason', '')[:200]}",
                ))
            elif kind == "untracked-worker":
                orphan_count += 1
                exec_ids = ",".join(str(x) for x in (f.get("executionIds") or [])) or card_id
                results.append(finding(
                    f"orphan_worker:{exec_ids}",
                    "fail",
                    f"Orphan worker execution ({exec_ids}) not declared on card {card_key}",
                    check=check,
                    evidence=f"url={card_url} reason={f.get('reason', '')[:200]}",
                ))

        # 2. Hidden human request: Waiting For with Actor=Will (configured hidden_request_actors).
        waiting_for = str((props.get("Waiting For") or {}).get("value") or "").strip()
        if status == "Waiting For" and waiting_for.lower() in hidden_actors:
            hidden_count += 1
            next_action = str((props.get("Next action") or {}).get("value") or "")
            results.append(finding(
                f"hidden_request_wait:{card_id}",
                "fail",
                f"Hidden human request on {card_key}: Waiting For Actor={waiting_for} instead of Decision",
                check=check,
                evidence=f"url={card_url} condition={next_action[:200]}",
            ))

        # 3. Package 3 handoff: open Decision Question while card is outside Decision (respecting Ready for Review / Done / Canceled).
        open_decisions = str((props.get("Open Decisions") or {}).get("value") or "").strip()
        answered_decisions = str((props.get("Answered Decisions") or {}).get("value") or "").strip()
        decisions_error = str((props.get("Decisions Error") or {}).get("value") or "").strip()

        if decisions_error == "unreadable" and status not in ("Done", "Canceled"):
            hidden_count += 1
            results.append(finding(
                f"decision_unreadable:{card_id}",
                "fail",
                f"Unreadable Decision Questions on {card_key} (status={status})",
                check=check,
                evidence=f"url={card_url}",
            ))
        elif open_decisions and status not in ("Decision", "Ready for Review", "Done", "Canceled"):
            hidden_count += 1
            results.append(finding(
                f"hidden_decision_question:{card_id}",
                "fail",
                f"Open Decision Question ({open_decisions}) on {card_key} while status is {status}",
                check=check,
                evidence=f"url={card_url} questions={open_decisions} status={status}",
            ))

        # 4. Answered decisions not advancing (all questions answered while still in Decision).
        if status == "Decision" and answered_decisions and not open_decisions:
            stuck_decision_count += 1
            results.append(finding(
                f"answered_decision_stuck:{card_id}",
                "fail",
                f"Answered decision ({answered_decisions}) on {card_key} still in Decision",
                check=check,
                evidence=f"url={card_url} answered={answered_decisions} owner={owner}",
            ))

    # Also catch orphan workers not attached to any record in search_work.
    seen_orphan_execs = {r["key"] for r in results if r["key"].startswith("orphan_worker:")}
    for worker in data.get("workers") or []:
        if worker.get("activity") == "unknown":
            continue
        links = worker.get("links") or []
        wid = str(worker.get("id") or "")
        if not links and worker.get("liveness") == "running" and f"orphan_worker:{wid}" not in seen_orphan_execs:
            orphan_count += 1
            results.append(finding(
                f"orphan_worker:{wid}",
                "fail",
                f"Orphan live worker {wid} ({worker.get('home')}) has no card link",
                check=check,
                evidence=f"liveness={worker.get('liveness')} activity={worker.get('activity')}",
            ))

    if not results:
        results.append(finding(
            "card_reconciliation:summary",
            "ok",
            f"Card/worker reconciliation clean ({len(data.get('records') or [])} cards checked)",
            check=check,
        ))
    return results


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


def check_ci_provider_capacity(cfg: dict, now: float, *, cmd_fn=run_cmd) -> list[dict]:
    if not cfg.get("enabled", True):
        return []
    check = "ci_provider_capacity"
    results: list[dict] = []
    timeout = float(cfg.get("timeout_seconds", 20))

    # 1. Provider quota via quota-axi.
    quota_cmd = cfg.get("quota_command")
    if quota_cmd:
        rc, out, err = cmd_fn(quota_cmd, timeout=timeout)
        if rc != 0:
            results.append(finding(
                "ci_provider:quota_read",
                "unknown",
                f"quota-axi command failed (exit {rc})",
                check=check,
                evidence=err.strip()[:200],
            ))
        else:
            try:
                qdata = json.loads(out)
                tracked_names = set(cfg.get("quota_providers") or [])
                active = []
                exhausted = []
                for p in qdata.get("providers") or []:
                    if p.get("notSetUp"):
                        continue
                    name = str(p.get("provider") or "")
                    if tracked_names and name not in tracked_names:
                        continue
                    active.append(name)
                    avail = (p.get("availability") or {}).get("state")
                    windows = ((p.get("quota") or {}).get("windows") or [])
                    rem_values = [w.get("effectivePercentRemaining") for w in windows if isinstance(w.get("effectivePercentRemaining"), (int, float))]
                    is_exhausted = avail == "exhausted" or (rem_values and min(rem_values) <= 0)
                    if is_exhausted:
                        exhausted.append(name)
                if not active:
                    results.append(finding("ci_provider:quota", "unknown", "No configured active quota providers found", check=check))
                elif len(exhausted) == len(active):
                    results.append(finding(
                        "ci_provider:all_exhausted",
                        "fail",
                        f"All configured provider quotas exhausted ({', '.join(sorted(exhausted))})",
                        check=check,
                        evidence=f"exhausted={sorted(exhausted)}",
                    ))
                else:
                    results.append(finding(
                        "ci_provider:quota",
                        "ok",
                        f"Provider capacity available ({len(active) - len(exhausted)}/{len(active)} active)",
                        check=check,
                    ))
            except ValueError as exc:
                results.append(finding("ci_provider:quota_read", "unknown", f"quota-axi output unreadable: {exc}", check=check))

    # 2. AWS CI pool queue depth & lease state.
    hosts_cmd = cfg.get("ci_pool_hosts_command")
    active_cmd = cfg.get("ci_pool_active_command")
    if hosts_cmd and active_cmd:
        host_ttl = float(cfg.get("host_ttl_seconds", 120))
        stall_seconds = float(cfg.get("ci_queue_stall_seconds", 180))
        lease_grace = float(cfg.get("lease_grace_seconds", 60))

        rc_h, out_h, err_h = cmd_fn(hosts_cmd, timeout=timeout)
        rc_a, out_a, err_a = cmd_fn(active_cmd, timeout=timeout)
        if rc_h != 0 or rc_a != 0:
            results.append(finding(
                "ci_capacity:aws_query",
                "unknown",
                f"AWS CI pool DynamoDB read failed (hosts={rc_h}, active={rc_a})",
                check=check,
                evidence=(err_h or err_a).strip()[:240],
            ))
            return results

        try:
            host_items = json.loads(out_h).get("Items") or []
            active_items = json.loads(out_a).get("Items") or []
        except ValueError as exc:
            results.append(finding("ci_capacity:aws_query", "unknown", f"AWS CI pool JSON parse failed: {exc}", check=check))
            return results

        live_hosts: list[dict] = []
        idle_sizes: set[str] = set()
        for item in host_items:
            if _ddb_val(item.get("kind")) != "host":
                continue
            seen = _ddb_val(item.get("seen"))
            if isinstance(seen, (int, float)) and (now - float(seen)) <= host_ttl:
                sizes = [str(s) for s in (_ddb_val(item.get("sizes")) or [])]
                live_hosts.append({"sk": _ddb_val(item.get("sk")), "sizes": sizes, "seen": seen})
                idle_sizes.update(sizes)

        queued_stalled_with_idle: list[str] = []
        queued_no_hosts: list[str] = []
        stuck_leases: list[str] = []

        for item in active_items:
            if _ddb_val(item.get("kind")) != "request":
                continue
            state = str(_ddb_val(item.get("state")) or "")
            size = str(_ddb_val(item.get("size")) or "")
            sk = str(_ddb_val(item.get("sk")) or "")
            repo = str(_ddb_val(item.get("repo")) or "")
            job = str(_ddb_val(item.get("job")) or "")
            created = _ddb_val(item.get("created"))
            claim_until = _ddb_val(item.get("claim_until"))
            if state == "QUEUED" and isinstance(created, (int, float)):
                age = now - float(created)
                if age >= stall_seconds:
                    desc = f"{repo}:{job}({size},{int(age)}s)"
                    if size in idle_sizes:
                        queued_stalled_with_idle.append(desc)
                    elif not live_hosts:
                        queued_no_hosts.append(desc)
            elif state in ("CLAIMED", "REGISTERING") and isinstance(claim_until, (int, float)):
                if now > float(claim_until) + lease_grace:
                    stuck_leases.append(f"{sk}:{state}")

        if queued_stalled_with_idle:
            results.append(finding(
                "ci_capacity:queued_with_idle",
                "fail",
                f"Queued CI work stalled despite idle pool capacity: {len(queued_stalled_with_idle)} job(s)",
                check=check,
                evidence="; ".join(queued_stalled_with_idle[:5]),
            ))
        elif queued_no_hosts:
            results.append(finding(
                "ci_capacity:no_live_hosts",
                "fail",
                f"Queued CI work waiting with zero live AWS CI pool hosts: {len(queued_no_hosts)} job(s)",
                check=check,
                evidence="; ".join(queued_no_hosts[:5]),
            ))
        if stuck_leases:
            results.append(finding(
                "ci_capacity:stuck_lease",
                "fail",
                f"AWS CI pool lease(s) stuck past claim_until: {', '.join(stuck_leases[:5])}",
                check=check,
                evidence=", ".join(stuck_leases[:10]),
            ))
        if not queued_stalled_with_idle and not queued_no_hosts and not stuck_leases:
            results.append(finding(
                "ci_capacity:pool",
                "ok",
                f"AWS CI pool healthy (live_hosts={len(live_hosts)}, idle_sizes={sorted(idle_sizes)})",
                check=check,
            ))

    return results


def attempt_recovery(check_name: str, cfg: dict, state: dict, now: float, *, cmd_fn=run_cmd) -> str | None:
    commands = cfg.get("recovery_commands") or []
    if not commands:
        return None
    cooldown = float(cfg.get("recovery_cooldown_seconds", DEFAULT_RECOVERY_COOLDOWN_SECONDS))
    last_at = (state.get("recovery") or {}).get(check_name)
    if isinstance(last_at, (int, float)) and (now - float(last_at)) < cooldown:
        return f"recovery skipped (cooldown {int(cooldown - (now - float(last_at)))}s remaining)"
    state.setdefault("recovery", {})[check_name] = now
    outputs: list[str] = []
    for cmd in commands:
        try:
            rc, _out, err = cmd_fn(cmd, timeout=float(cfg.get("recovery_timeout_seconds", 30)))
            outputs.append(f"{' '.join(cmd)} -> exit {rc}" + (f" ({err.strip()[:120]})" if rc and err.strip() else ""))
        except (OSError, subprocess.SubprocessError) as exc:
            outputs.append(f"{' '.join(cmd)} -> {type(exc).__name__}")
    return "; ".join(outputs)


def evaluate_once(
    config: dict,
    state: dict,
    now: float,
    *,
    http_fn=http_json,
    mcp_fn=mcp_call,
    cmd_fn=run_cmd,
    token_fn=read_token,
    dry_run_alert: bool = False,
) -> dict:
    persistence = float(config.get("persistence_seconds", DEFAULT_PERSISTENCE_SECONDS))
    checks_cfg = config.get("checks") or {}
    runners = [
        ("discuss_delivery", lambda c: check_discuss_delivery(c, now, http_fn=http_fn, token_fn=token_fn)),
        ("jira_watcher", lambda c: check_jira_watcher(c, now, cmd_fn=cmd_fn)),
        ("clawson_pickup", lambda c: check_clawson_pickup(c, now, http_fn=http_fn, mcp_fn=mcp_fn, token_fn=token_fn)),
        ("mate_connectivity", lambda c: check_mate_connectivity(c, now, http_fn=http_fn, mcp_fn=mcp_fn, token_fn=token_fn)),
        ("card_worker_reconciliation", lambda c: check_card_worker_reconciliation(c, now, mcp_fn=mcp_fn, token_fn=token_fn)),
        ("ci_provider_capacity", lambda c: check_ci_provider_capacity(c, now, cmd_fn=cmd_fn)),
    ]

    all_findings: list[dict] = []
    recoveries: dict[str, dict] = {}
    for name, fn in runners:
        if name not in checks_cfg:
            continue
        c_cfg = checks_cfg.get(name) or {}
        if not c_cfg.get("enabled", True):
            continue
        findings = fn(c_cfg)
        needs_recovery = any(f["status"] == "fail" and f.get("recoverable") for f in findings)
        if needs_recovery and c_cfg.get("recovery_commands"):
            rec_note = attempt_recovery(name, c_cfg, state, now, cmd_fn=cmd_fn)
            delay = float(c_cfg.get("post_recovery_delay_seconds", 3.0))
            if delay > 0 and cmd_fn is run_cmd:
                time.sleep(delay)
            after = fn(c_cfg)
            recovered = not any(f["status"] == "fail" for f in after)
            recoveries[name] = {"note": rec_note, "verified_recovered": recovered}
            findings = after
        all_findings.extend(findings)

    incidents = state.setdefault("incidents", {})
    active_keys = {f["key"] for f in all_findings if f["status"] == "fail"}
    unknown_keys = {f["key"] for f in all_findings if f["status"] == "unknown"}

    # Clear incidents whose check succeeded cleanly. Keep unknown incidents untouched until resolved or failing.
    for key in list(incidents):
        if key not in active_keys and key not in unknown_keys:
            del incidents[key]

    alerts_sent: list[dict] = []
    alert_cfg = config.get("alert") or {}

    for f in all_findings:
        if f["status"] != "fail":
            continue
        key = f["key"]
        rec = incidents.get(key)
        if not rec:
            rec = {"first_seen_at": now, "last_seen_at": now, "alerted_at": None, "summary": f["summary"], "evidence": f.get("evidence", "")}
            incidents[key] = rec
        else:
            rec["last_seen_at"] = now
            rec["summary"] = f["summary"]
            rec["evidence"] = f.get("evidence", "")

        age = now - float(rec["first_seen_at"])
        if age >= persistence and rec.get("alerted_at") is None:
            rec_info = recoveries.get(f["check"])
            recovery_line = f"Recovery: {rec_info['note']} (verified_recovered={rec_info['verified_recovered']})" if rec_info else "Recovery: none attempted or not supported"
            subject_prefix = str(alert_cfg.get("subject_prefix") or "")
            subject = f"{subject_prefix}Tin Star watchdog: {f['check']} ({key})"
            body = "\n".join([
                f"Failure: {f['summary']}",
                f"Key: {key}",
                f"First seen: {iso_utc(float(rec['first_seen_at']))} (persisted {int(age)}s)",
                f"Evidence: {f.get('evidence') or 'none'}",
                recovery_line,
            ])
            sent, detail = send_alert(alert_cfg, subject, body, dry_run=dry_run_alert)
            if sent:
                rec["alerted_at"] = now
            alerts_sent.append({"key": key, "sent": sent, "detail": detail, "subject": subject})

    state["last_run_at"] = now
    state["last_run_iso"] = iso_utc(now)
    return {
        "at": iso_utc(now),
        "timestamp": now,
        "findings": all_findings,
        "recoveries": recoveries,
        "alerts_sent": alerts_sent,
        "active_incident_count": len(incidents),
    }


def write_heartbeat(config: dict, result: dict, *, cmd_fn=run_cmd) -> None:
    hb = config.get("heartbeat") or {}
    payload = {
        "schema": "tinstar.watchdog-heartbeat.v1",
        "timestamp": result["timestamp"],
        "iso": result["at"],
        "active_incident_count": result["active_incident_count"],
        "alerts_sent": len(result["alerts_sent"]),
    }
    if hb.get("local_file"):
        atomic_write_json(Path(hb["local_file"]), payload)
    if hb.get("publish_command"):
        rc, _out, err = cmd_fn(
            list(hb["publish_command"]),
            timeout=float(hb.get("timeout_seconds", 15)),
            stdin_text=json.dumps(payload) + "\n",
        )
        if rc != 0:
            print(f"heartbeat publish failed (exit {rc}): {err.strip()[:200]}", file=sys.stderr)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", required=True, type=Path, help="Path to watchdog JSON config")
    parser.add_argument("--state-dir", type=Path, help="Override state directory")
    parser.add_argument("--dry-run-alert", action="store_true", help="Do not invoke external alert commands")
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
