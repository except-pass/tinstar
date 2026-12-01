#!/usr/bin/env python3
"""Independent dead-man heartbeat checker for the Tin Star watchdog.

Runs on a DIFFERENT host from the primary watchdog. Verifies that the watchdog's
heartbeat timestamp stays fresh; fires one deduplicated alert if stale or absent.
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path
import time

from tinstar_watchdog import atomic_write_json, iso_utc, send_alert, single_run_lock


DEFAULT_MAX_AGE_SECONDS = 900


def evaluate_heartbeat(config: dict, state: dict, now: float, *, dry_run_alert: bool = False) -> dict:
    hb_path = Path(config["heartbeat_file"])
    max_age = float(config.get("max_age_seconds", DEFAULT_MAX_AGE_SECONDS))
    alert_cfg = config.get("alert") or {}

    problem: str | None = None
    evidence = ""
    if not hb_path.exists():
        problem = f"Watchdog heartbeat file missing: {hb_path}"
        evidence = "file absent"
    else:
        try:
            data = json.loads(hb_path.read_text(encoding="utf-8"))
            ts = float(data["timestamp"])
            age = now - ts
            if age > max_age:
                problem = f"Watchdog heartbeat stale ({int(age)}s old > {int(max_age)}s)"
                evidence = f"last_heartbeat={data.get('iso') or iso_utc(ts)} age={int(age)}s"
        except (OSError, ValueError, KeyError, TypeError) as exc:
            problem = f"Watchdog heartbeat unreadable ({type(exc).__name__})"
            evidence = str(hb_path)

    alert_sent = None
    if problem is None:
        state.pop("alerted_at", None)
        state.pop("first_stale_at", None)
        state["last_ok_at"] = now
    else:
        state.setdefault("first_stale_at", now)
        if state.get("alerted_at") is None:
            subject_prefix = str(alert_cfg.get("subject_prefix") or "")
            subject = f"{subject_prefix}Tin Star watchdog DEAD-MAN: heartbeat stale/missing"
            body = "\n".join([
                f"Failure: {problem}",
                f"First detected: {iso_utc(float(state['first_stale_at']))}",
                f"Evidence: {evidence}",
                "Recovery: inspect watchdog host systemd timer and lock state.",
            ])
            sent, detail = send_alert(alert_cfg, subject, body, dry_run=dry_run_alert)
            if sent:
                state["alerted_at"] = now
            alert_sent = {"sent": sent, "detail": detail, "subject": subject}

    state["last_checked_at"] = now
    return {
        "at": iso_utc(now),
        "status": "ok" if problem is None else "fail",
        "problem": problem,
        "evidence": evidence,
        "alert_sent": alert_sent,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", required=True, type=Path, help="Path to heartbeat JSON config")
    parser.add_argument("--state-dir", type=Path, help="Override state directory")
    parser.add_argument("--dry-run-alert", action="store_true", help="Do not invoke external alert commands")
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
        atomic_write_json(state_path, state)
        print(json.dumps(result))
        return 0


if __name__ == "__main__":
    raise SystemExit(main())
