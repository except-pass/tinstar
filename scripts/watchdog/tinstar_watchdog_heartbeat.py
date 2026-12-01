#!/usr/bin/env python3
"""Independent dead-man heartbeat checker for the Tin Star watchdog.

Runs on a DIFFERENT host from the primary watchdog. Verifies that the watchdog's
heartbeat timestamp stays fresh; pages once per outage after 15m persistence,
with startup grace and no repair promises.
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path
import time

from tinstar_watchdog import atomic_write_json, iso_utc, send_alert, single_run_lock


DEFAULT_MAX_AGE_SECONDS = 900
DEFAULT_PERSISTENCE_SECONDS = 900
DEFAULT_STARTUP_GRACE_SECONDS = 900


def evaluate_heartbeat(config: dict, state: dict, now: float, *, dry_run_alert: bool = False) -> dict:
    hb_path = Path(config["heartbeat_file"])
    max_age = float(config.get("max_age_seconds", DEFAULT_MAX_AGE_SECONDS))
    persistence = float(config.get("persistence_seconds", DEFAULT_PERSISTENCE_SECONDS))
    startup_grace = float(config.get("startup_grace_seconds", DEFAULT_STARTUP_GRACE_SECONDS))
    watchdog_host = str(config.get("watchdog_host") or "configured-watchdog-host")
    responsible_owner = str(config.get("responsible_owner") or watchdog_host)
    alert_cfg = config.get("alert") or {}

    if state.get("started_at") is None:
        state["started_at"] = now

    problem: str | None = None
    status = "ok"
    evidence = ""
    last_hb_iso = "never"

    if not hb_path.exists():
        age_since_start = now - float(state["started_at"])
        if age_since_start < startup_grace and state.get("last_ok_at") is None:
            status = "unknown"
            evidence = f"host={watchdog_host} waiting_first_heartbeat startup_age={int(age_since_start)}s"
        else:
            status = "fail"
            problem = f"Watchdog heartbeat file missing on {watchdog_host}: {hb_path.name}"
            evidence = f"host={watchdog_host} last_heartbeat=never"
    else:
        try:
            data = json.loads(hb_path.read_text(encoding="utf-8"))
            ts = float(data["timestamp"])
            last_hb_iso = str(data.get("iso") or iso_utc(ts))
            host_label = str(data.get("watchdog_host") or watchdog_host)
            age = now - ts
            if age > max_age:
                status = "fail"
                problem = f"Watchdog heartbeat stale on {host_label} ({int(age)}s old > {int(max_age)}s)"
                evidence = f"host={host_label} last_heartbeat={last_hb_iso} age={int(age)}s"
        except (OSError, ValueError, KeyError, TypeError) as exc:
            status = "fail"
            problem = f"Watchdog heartbeat unreadable on {watchdog_host} ({type(exc).__name__})"
            evidence = f"host={watchdog_host} last_heartbeat=unreadable"

    alert_sent = None
    if status == "ok":
        state.pop("alerted_at", None)
        state.pop("first_failed_at", None)
        state["last_ok_at"] = now
    elif status == "fail":
        state.setdefault("first_failed_at", now)
        failed_for = now - float(state["first_failed_at"])
        if failed_for >= persistence and state.get("alerted_at") is None:
            subject_prefix = str(alert_cfg.get("subject_prefix") or "")
            subject = f"{subject_prefix}Tin Star watchdog DEAD-MAN: heartbeat stale/missing"
            body = "\n".join([
                f"Failure: {problem}",
                f"Watchdog host: {watchdog_host}",
                f"Last heartbeat: {last_hb_iso}",
                f"First detected: {iso_utc(float(state['first_failed_at']))} (persisted {int(failed_for)}s)",
                f"Owner: {responsible_owner}",
                f"Evidence: {evidence}",
            ])
            sent, detail = send_alert(alert_cfg, subject, body, dry_run=dry_run_alert)
            if sent and not dry_run_alert:
                state["alerted_at"] = now
            alert_sent = {"sent": sent, "detail": detail, "subject": subject}

    state["last_checked_at"] = now
    return {
        "at": iso_utc(now),
        "status": status,
        "problem": problem,
        "evidence": evidence,
        "alert_sent": alert_sent,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", required=True, type=Path, help="Path to heartbeat JSON config")
    parser.add_argument("--state-dir", type=Path, help="Override state directory")
    parser.add_argument("--dry-run-alert", action="store_true", help="Do not invoke alert commands or mutate live state")
    args = parser.parse_args(argv)

    config = json.loads(args.config.read_text(encoding="utf-8"))
    state_dir = args.state_dir or Path(config.get("state_dir") or Path.home() / ".local/state/tinstar-watchdog-heartbeat")
    with single_run_lock(state_dir / "heartbeat.lock") as acquired:
        if not acquired:
            return 0
        state_path = state_dir / "state.json"
        try:
            state = json.loads(state_path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            state = {}
        result = evaluate_heartbeat(config, state, time.time(), dry_run_alert=args.dry_run_alert)
        if not args.dry_run_alert:
            atomic_write_json(state_path, state)
        print(json.dumps(result))
        return 0


if __name__ == "__main__":
    raise SystemExit(main())
