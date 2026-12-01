# Tin Star Deterministic Watchdog

The watchdog (`scripts/watchdog/tinstar_watchdog.py`) runs every 5 minutes under systemd (`services/watchdog/tinstar-watchdog.timer`) with a non-blocking kernel `flock` single-run lock and zero AI calls.
All host-specific endpoints, credentials, expected mate labels, and alert commands are configured outside the repository in `~/.config/tinstar/watchdog.json`.

## Checks

1. **Discuss/Ask delivery (`discuss_delivery`):** Runs a synthetic round-trip against `/api/ask/requests` and `/api/ask/bridge?synthetic_id=...` (cleaning up via `DELETE`) and reads `/api/ask/bridge/health` to verify real puller polls stay fresh without spoofing `last_poll_at`.
2. **Jira watcher freshness (`jira_watcher`):** Reads the local event-publisher journal (`events replay --source jira --json` and `events sources`) and checks event freshness and source health.
3. **Work pickup (`clawson_pickup`):** Verifies MCP tunnel readiness and calls `search_work` for the configured assignee, ensuring intentions coverage is fresh and queued cards are not stuck unclaimed past SLA.
4. **Mate connectivity & write access (`mate_connectivity`):** Reads `/api/reconciliation/sources` for configured expected mates (separating unconfigured/unknown mates from stale active mates) and optionally probes `check_write_access` / `check_jira_write_access`.
5. **Card/worker reconciliation (`card_worker_reconciliation`):** Paginates `search_work` when intentions coverage is fresh/complete, flagging `task-execution-gap`, `untracked-worker`, `Waiting For` requests targeting configured owner actors, open Decision Questions outside `Decision`, and answered decisions still stuck in `Decision`. Unknown/stale coverage, idle `Backlog`/`To Do`/`Queued`, legitimate waits, long-running active workers, and `Ready for Review` never trigger false alerts.
6. **CI/provider capacity (`ci_provider_capacity`):** Checks `quota-axi --json` availability and AWS CI pool DynamoDB host heartbeats/active leases, flagging queued eligible work with idle capacity or stuck claims.

## Recovery, Deduplication & Independent Heartbeat

- Safe automatic recovery runs configured service restart commands (cooldown-bounded) and immediately re-verifies the check before returning. It never modifies work-board business state.
- Persistent failures alert once after `persistence_seconds` (default 900s = 15 minutes) via the configured alert command (with optional fallback command), deduplicated until cleared.
- `scripts/watchdog/tinstar_watchdog_heartbeat.py` (`services/watchdog/tinstar-watchdog-heartbeat.timer`) runs on a separate host to alert if the watchdog's published heartbeat goes stale or disappears.
- Generic 2h/4h stale-card check-in and wait nags (`CheckInWatchdog` and `WaitingOnMain`) are disabled by default unless explicitly opted in via `config.json`.
