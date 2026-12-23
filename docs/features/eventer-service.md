# Eventer Service (`events`, `subscriptions`, and Read-Only Feed)

Service PR 1 implements the durable subscription, evaluation, outbox delivery, cutover guard, and read-only feed backend on top of the shared [tinstar.eventer.v1](eventer-contract.md) contract.

Self-service `publish`, scheduled observers, and the full external source catalog are deferred to a follow-up PR.

## Configuration ("no configuration, nothing to do")

The standalone backend starts Eventer only when `reconciliation.eventer` is configured in `<TINSTAR_CONFIG_HOME>/config.json`:

- Without `reconciliation.eventer`:
  - No SQLite store is opened.
  - No JetStream consumers or timers start.
  - The `events` and `subscriptions` MCP tools are not registered.
  - `GET /api/reconciliation/eventer/*` returns HTTP `404`.

Example configuration using invented stand-in targets:

```json
{
  "mcp": {
    "mateLabels": ["mate-alpha"],
    "callerGrants": [
      {
        "callerId": "mate-alpha",
        "callerTokenFile": "/absolute/private/mate-alpha.key",
        "kind": "mate",
        "mate": "mate-alpha",
        "home": "/srv/example-mates/mate-alpha"
      }
    ]
  },
  "reconciliation": {
    "eventer": {
      "dbPath": "/absolute/private/eventer.sqlite",
      "journalPath": "/absolute/private/journal.sqlite",
      "relayName": "demo-relay",
      "retention": {
        "maxEvents": 1000,
        "maxAgeMs": 604800000
      },
      "broker": {
        "server": "nats://127.0.0.1:4222",
        "factsStream": "TINSTAR_FACTS",
        "factsDurable": "eventer-facts",
        "statesStream": "TINSTAR_STATES",
        "statesDurable": "eventer-states",
        "workflowsStream": "TINSTAR_WORKFLOW_STATES",
        "workflowsDurable": "eventer-workflows"
      },
      "targets": [
        {
          "target_id": "target:mate:mate-alpha",
          "kind": "mate",
          "mate": "mate-alpha",
          "home": "/srv/example-mates/mate-alpha"
        },
        {
          "target_id": "target:endpoint:demo-hooks",
          "kind": "endpoint",
          "endpoint_id": "demo-hooks",
          "url": "https://hooks.demo.invalid/events",
          "tokenFile": "/absolute/private/demo-hooks.token"
        }
      ]
    }
  }
}
```

### Caller Identity (Option A)

- Each caller home has an owner-only (`0600`) key file containing `Bearer <token>` (at least 32 non-whitespace characters, distinct from `mcp-token`), configured in `mcp.callerGrants`.
- For a proven MCP caller, send `Authorization: Bearer <mcp-token>`, `X-Tinstar-Caller: <callerId>`, and `X-Tinstar-Caller-Authorization: Bearer <token>`.
- The backend rereads caller grants and key files on each MCP subscription call. Restart the backend after changing Eventer settings or mate labels.
- Without a configured key, `events` and read-only `subscriptions` (`list`, `inspect`) still work, but all subscription mutations require proof. Unverified registrations fail with `status: "failed_to_arm"` explaining what is missing.
- `wake_me` always derives its recipient from the proven caller identity; attempting to target a different home is refused.
- Standalone `subscriptions` refuses `resolve_wait` and caller-supplied `card_binding`. Use [Eventer card waits](jira-work.md#eventer-card-waits) to bind a listener through Jira Block.

## Tools and CLI Parity

Both the MCP tools (`events`, `subscriptions`) and the CLI (`tinstar events ...`, `tinstar subscriptions ...`) share the same service layer:

- `events`: `discover`, `sources`, `history`, `inspect`, `wait_report`
  - When `history` is called with filters (`family`, `event_type`, `kind`), a page can contain fewer entries than `limit`; `next_cursor` always advances past all scanned entries in the page.
  - `wait_report` compares currently synced waiting board cards against active registrations, manual exceptions, and pending intents without making extra card reads or changing state. Every waiting card appears once with its wait, type, condition, owner, and either registration proof or the reason it needs a person. A structured `tinstar-wait-v1` marker can yield a proposed listener. Free text is never guessed. Each entry distinguishes board freshness (`source`) from observed event freshness (`event_sources`). State waits use their topic and event waits list sources for the matching family. The CLI opens the existing Eventer database read-only and reports an error if it is missing or needs migration.
- `subscriptions`: `create`, `list`, `inspect`, `pause`, `resume`, `cancel`, `redeliver`

For `create`, supply `operation_id`, `label`, `condition`, `lifetime` and `watch_action`. The CLI accepts the same JSON object via `--input`. It runs locally as `cli` and checks ownership of the configuration directory and file on Unix. For CLI `wake_me`, configure a mate named `cli` or a fallback target with ID `target:cli`. The running backend handles ongoing evaluation and retries.

While the watch is retained, repeating the same `create` request returns the existing watch without triggering another delivery attempt. Different parameters conflict. Use a fresh operation ID for each new watch because pruning a closed watch also removes its operation record.

## Read-Only Feed Routes

Authenticated via `Authorization: Bearer <mcp-token>` or an authorized owner session (`Tailscale-User-Login`):

- `GET /api/reconciliation/eventer/snapshot`: returns `EventerSnapshot` in `{ ok: true, data }`.
- `GET /api/reconciliation/eventer/wait-report`: returns `EventerWaitComparisonReport` in `{ ok: true, data }` (supports optional `card_id`, `wait_type`, `owner`, and `registration_state` query filters).
- `GET /api/reconciliation/eventer/stream?after=<cursor>`: SSE stream (`Last-Event-ID` wins over `after`) emitting `event: delta` (`EventerDelta`, `replay_side_effects: false`) or `event: resume` (`EventerHistoryResume`) before closing, plus `: keepalive` comments every 15 seconds.
- `GET /api/reconciliation/eventer/history?after=<cursor>&limit=<1..500>`: returns `EventerHistoryResume` with entries oldest first. Omit `after` to start at the oldest retained entry.

Reading or replaying the feed never sends, retries, or acknowledges deliveries.

## Cutover Guards and Storage

Set `journalPath` to the local publisher journal and `relayName` to the matching relay to show [relay accounting](../../event-publisher/jetstream.md#facts-and-recovery) in `tinstar events sources`. Configure `broker` to consume incoming facts and states.

- **Single shared JetStream consumer per stream**: uses one pull consumer per upstream stream (`eventer-facts`, `eventer-states`, `eventer-workflows`), never per-subscription consumers.
- **Atomic SQLite reservation**: one-time match reservations and delivery rows commit in a single `BEGIN IMMEDIATE` transaction (`PRAGMA synchronous = FULL`), so deadlines cannot cancel an already-reserved delivery.
- **Independent delivery state**: failures are retried per delivery with the same `action_id` and `idempotency_key`; non-retryable HTTP `4xx` responses (e.g. `400`) park cleanly for inspection and authorized `redeliver`; receiver `acceptance` and `execution.status` stay separate.
- **No double wakes**: `WorkWaits` and `TswTendHandler` skip any `(card_id, wait_generation)` claimed by an active Eventer subscription or a watch that matched or reserved a timeout wake. A cancelled or expired listener retains its claim while a delivery is pending, retrying or accepted. The newest such binding survives delivery cleanup until a newer watch claims the same wait or binds a different generation of that card.

## NATS Subjects Required by the Eventer Broker Login

If the service connects with `TINSTAR_EVENTER_NKEY_SEED` or falls back to `TINSTAR_WAIT_NKEY_SEED`, that NATS login needs permissions on the following subjects:

- Subscribe to `_INBOX.tinstar_eventer.>` for control replies and pull deliveries. Pull inboxes use multiple tokens after the prefix.
- Publish JetStream requests for the upstream streams (`TINSTAR_FACTS` with durable `eventer-facts` on `tinstar.fact.>`, `TINSTAR_STATES` with durable `eventer-states` on `tinstar.state.>`, and `TINSTAR_WORKFLOW_STATES` with durable `eventer-workflows` on `tinstar.coordinator.workflow.>`):
  - `$JS.API.STREAM.INFO.<stream>`
  - `$JS.API.CONSUMER.INFO.<stream>.<durable>`
  - `$JS.API.CONSUMER.CREATE.<stream>.<durable>` and `$JS.API.CONSUMER.CREATE.<stream>.<durable>.>`
  - `$JS.API.CONSUMER.MSG.NEXT.<stream>.<durable>`
  - Publish acknowledgments to `$JS.ACK.<stream>.<durable>.>` for each consumer.
- Publish requests and messages for the downstream inbox stream (`TINSTAR_INBOX`):
  - `$JS.API.STREAM.INFO.TINSTAR_INBOX`, `$JS.API.CONSUMER.INFO.TINSTAR_INBOX.*`
  - Publish to `inbox.mate.>`

Check `events(action="sources")` for upstream connection failures (`eventer:broker` becomes `unavailable`). For inbox failures, inspect the affected delivery with `subscriptions(action="inspect", listener_id=...)`.
