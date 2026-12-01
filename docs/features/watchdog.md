# Tin Star Deterministic Watchdog

The watchdog (`scripts/watchdog/tinstar_watchdog.py`) runs every 5 minutes under systemd (`services/watchdog/tinstar-watchdog.timer`) with a non-blocking kernel `flock` single-run lock, bounded pass execution budget, and zero AI calls.
All host-specific endpoints, credentials, expected home labels, accountable owner mappings, and alert commands live outside the repository in `~/.config/tinstar/watchdog.json`.

## Checks

1. **Discuss/Ask delivery (`discuss_delivery`):** Posts a `deliver_via_bridge` synthetic request to `/api/ask/requests` and polls `/api/ask/requests?synthetic_id=...` until the installed puller posts a synthetic saved+announced acknowledgement (`puller_delivered_at`), then cleans up via `DELETE`. The acknowledgement leaves the First Mate inbox and wake state untouched. Never self-submits puller receipts. Also inspects the read-only `/api/ask/bridge/health` poll freshness and 426 rejection status.
2. **Jira watcher freshness (`jira_watcher`):** Checks Jira receiver and JetStream relay liveness using independent freshness evidence. Traffic timestamps and cached relay connection status leave liveness unknown. Also verifies the local `events replay --source jira --json` journal DB is healthy.
3. **Work pickup (`clawson_pickup`):** Verifies MCP tunnel readiness and paginates `search_work` completely for the configured pickup assignee (`owner`), ensuring intentions coverage is fresh/complete and queued cards are not stuck unclaimed past SLA.
4. **Mate connectivity & shared Jira write check (`mate_connectivity`):** Reads `/api/reconciliation/sources` to confirm each expected home's snapshot is `fresh` and `complete` (distinguishing unconfigured/unknown homes), and issues a single `check_write_access` probe through Tin Star's shared MCP interface verifying both caller identity match and Jira permission outcome (`available`, `denied`, or `unknown`).
5. **Card/worker reconciliation (`card_worker_reconciliation`):** Paginates unscoped `search_work` across all records and workers (`limit=50`, checking pagination completeness across every page). Flags:
   - `task-execution-gap` on legacy cards and missing live linked workers on native Jira `In Progress` cards only when `intentions` and the accountable home's snapshot are `fresh` and `complete` (reporting `unknown`, never failure, when coverage is missing/stale).
   - Unlinked live workers with evidence of card assignment, stalled or blocked workers without a declared wait, and terminal failures confirmed by fresh worker observations.
   - Hidden human requests (`Waiting For` matching configured `hidden_request_actors`, and open Decision Questions on any non-terminal card outside `Decision`, including `Ready for Review`), non-paging unknown findings for unavailable or unreadable Decision fields, and answered decisions stuck in `Decision`.
   - `Waiting For` cards lacking a future `Next check-in` date are emitted as non-paging `"warn"` summary findings (`waiting_no_checkin:<card_id>`) without raising a phone alert.
6. **CI/provider capacity (`ci_provider_capacity`):** Parses `quota-axi --json` (`quotaSemantics.effectiveAvailability`, `windows`, and `state`), keeping `unknown` providers separate from exhausted capacity, and evaluates AWS CI pool hosts vs active leases (`free_slots` per host size), flagging queued jobs with idle eligible hosts, queued jobs with zero eligible live hosts, and stuck leases.

## Recovery, Deduplication & Independent Heartbeat

- Safe automatic recovery runs configured service restart commands (`recovery_commands` or `puller_recovery_commands`, cooldown-bounded) with credentials redacted from logs/alerts and requires affirmative `ok` re-verification on failed keys before clearing. It never modifies work-board business state.
- Persistent failures alert once per underlying resource after `persistence_seconds` (default 900s = 15 minutes), preserving incident age across `unknown` observations and deduplicating until confirmed resolved. Running with `--dry-run-alert` skips recovery commands and leaves live state and heartbeats untouched.
- `scripts/watchdog/tinstar_watchdog_heartbeat.py` (`services/watchdog/tinstar-watchdog-heartbeat.timer`) runs on a separate host with startup grace and 15-minute persistence before paging with observed host, last heartbeat time, and configured owner evidence.
- Generic stale-card check-in nag offers require `checkInWatchdog.deliveryEnabled: true`. Threshold and due-appointment evaluation and readback of previously offered requests stay active. `WaitingOnMain` remains opt-in because Notion is retired.
