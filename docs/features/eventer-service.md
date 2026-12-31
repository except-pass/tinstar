# Eventer Service (`events`, `publish`, `subscriptions`, and Read-Only Feed)

Eventer provides the durable subscription, evaluation, outbox delivery, cutover guard, and read-only feed backend on top of the shared [tinstar.eventer.v1](eventer-contract.md) contract.

## Configuration ("no configuration, nothing to do")

The standalone backend starts Eventer only when `reconciliation.eventer` is configured in `<TINSTAR_CONFIG_HOME>/config.json`:

- Without `reconciliation.eventer`:
  - No SQLite store is opened.
  - No JetStream consumers or timers start.
  - The `events`, `publish` and `subscriptions` MCP tools are not registered.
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

The MCP tools and CLI share the same service layer. Run `tinstar <tool> --help` for CLI options.

- `events`: `discover`, `sources`, `history`, `inspect`, `wait_report`
  - `discover` returns each family's `event_types` with a `last_seen_at` map. A type that has not arrived has `null`. Eventer keeps these times across restarts.
  - When `history` is called with filters (`family`, `event_type`, `kind`), a page can contain fewer entries than `limit`; `next_cursor` always advances past all scanned entries in the page.
  - Run `tinstar events wait_report` or call the MCP tool `events` with `{"action":"wait_report"}` to compare every synced waiting card with its registrations and manual exceptions. The report reads one stored snapshot without fetching cards or changing state. Check `board_coverage` before treating the list as complete. The CLI opens the existing Eventer database read-only and reports an error if it is missing or needs migration.
    - Each card appears once with its wait, type, condition, owner, and either proof of a single matching armed listener or a reason it needs a person. For a pending registration, repeat the original operation to finish or repair it. A paused registration is a separate state. If the sole matching armed listener fails the [revision filter checks](#revision-filters), the report returns `failed_registration` with a reason in `needs_person_reason` and no proof of registration. The report leaves the listener unchanged.
    - `source` describes board freshness. `event_sources` shows observations by topic for state conditions and by family for event conditions. An unobserved topic is marked missing.
    - A structured `tinstar-wait-v1` marker can yield a listener proposal for review. The report never arms it or guesses from free text. It omits proposals when a simple equality check cannot express the required workflow revision or release publication checks.
- [`publish`](#publishing-and-scheduled-observations) for verified mates when enabled
- `subscriptions`: `create`, `list`, `inspect`, `pause`, `resume`, `cancel`, `redeliver`

For `subscriptions create`, supply `operation_id`, `label`, `condition`, `lifetime` and `watch_action`. The CLI accepts the same JSON object via `--input`. It runs locally as `cli` and checks ownership of the configuration directory and file on Unix. For CLI `wake_me`, configure a mate named `cli` or a fallback target with ID `target:cli`. The running backend handles ongoing evaluation and retries.

While the watch is retained, repeating the same `create` request returns the existing watch without triggering another delivery attempt. Different parameters conflict. Use a fresh operation ID for each new watch because pruning a closed watch also removes its operation record.

### Unseen event types

When a new `subscriptions create` or [Jira Block](jira-work.md#eventer-card-waits) listener names an event type or state topic that has never arrived and is not a registered publishing type, Eventer still arms the wake-up and includes a `warning` that it may never fire. This warning applies to `next_occurrence`, `count`, `current_state`, `all_of` and `any_of` conditions.

### Revision filters

For new `subscriptions create` and [Jira Block](jira-work.md#eventer-card-waits) requests, Eventer checks `current_state` filters and every `current_truth` part of `all_of` and `any_of`. A refusal explains how to correct the filters before anything is saved or armed. Retrying a recorded `operation_id` with its original inputs follows the recorded operation without rechecking these filters.

- On a [workflow branch topic](../../event-publisher/state-publishers.md#find-a-workflow-topic), compare `revision` with the published token, the 64-character lowercase hexadecimal SHA-256 digest of the lowercase commit SHA text. A refusal for a 40-character SHA gives the exact token to use. Use `eq`, `neq`, `in` or `exists`. All filters must allow at least one common token.
- On `tinstar.state.release.cmsandbox.prod`, use `eq` for `status`, `revision` and `publishedRevision`. To wait for publication of a specific commit, set `status` to `published` and both revision fields to the same SHA (40–64 lowercase hexadecimal characters). A refusal lists missing filters and their values. For a tag, use `status` equal to `tagged` and omit `publishedRevision`.
- On other `tinstar.state.release.*` topics, any filter on either revision field requires a `status` equality that satisfies every other status filter.

### Publishing and scheduled observations

Check `events sources` for existing feeds first. `inventory` distinguishes supported families from waits without an integration. `publishing` lists registered versions, each type's `last_seen_at`, and permitted source names, fields, environments and minimum intervals. The three example waits for CSIP admission, target snapshots and utility cancellation have no built-in connector.

Publishing defaults to off. To allow manual fixture events, set `reconciliation.eventer.publish` to `{"enabled":true,"environments":["fixture"]}` and restart the service. Only a mate with an existing [caller grant](#caller-identity-option-a) can publish. Both direct MCP catalogs verify the key on each request. A mate can publish without an entry in `mcp.mateLabels`. For local CLI commands supply `--caller-id` and `--caller-token-file` using the same grant. The ChatGPT connection does not expose this tool.

Run `publish list` to get your namespace and observers. For a namespace of `mate.demo.`, use these inputs via MCP or pass each JSON object to `tinstar publish <action> --input` along with the caller options.

```jsonl
{"action":"register","name":"mate.demo.sample","version":1,"family":"team","fields":{"ready":"boolean"},"operation_id":"schema"}
{"action":"fact","name":"mate.demo.sample","version":1,"environment":"fixture","values":{"ready":true},"operation_id":"sample"}
{"action":"state","name":"mate.demo.sample","version":1,"environment":"fixture","values":{"ready":true},"ttl_ms":60000,"operation_id":"status"}
```

Registration returns the versioned event type `mate.demo.sample.v1`. Facts return an event ID and source ID. States also return a topic for `current_state` watches. Use a new version for schema changes and a new operation ID for each mutation. A retry returns the recorded result with `duplicate_operation`. Custom families are `team` and `partner`. Declare 1–32 public string, boolean or number fields. Every observation must supply all declared fields. Keep secrets out of names, IDs and values.

Each mate can post up to 20 facts or states in a rolling 10 minutes and 100 in a rolling 24 hours. The next post over either limit is refused and stops that mate’s publishing for 24 hours. The refusal gives the limit and end time. The counts and stop survive restarts. Retries with a stored result and scheduled observations do not count.

During a stop, `list`, `pause` and `cancel` remain available. Eventer refuses new `register`, `fact`, `state`, `create` and `resume` operations until the stop expires. Listeners and wake-ups continue.

The optional `publish.sources` array defaults to empty. Each entry needs a unique `name`, a unique credential-free HTTPS `url` without a query or fragment (loopback HTTP is allowed for tests), `fields` and `environments` arrays, and `minIntervalMs`. The source’s own `environments` list controls scheduled reads. The top-level `publish.environments` controls manual facts and states. Invalid publish settings disable publishing while leaving otherwise valid Eventer settings in effect.

Only configure public JSON fields suitable for the shared feed. The service reads a flat JSON object and projects the declared fields. It sends no caller headers and follows no redirects.

For an approved source named `sample`, this request returns an `observer_id` and a state `topic` inside `observer`.

```json
{"action":"create","name":"mate.demo.sample","version":1,"environment":"fixture","source":"sample","interval_ms":60000,"operation_id":"schedule"}
```

When any observer is due, the backend reads the source once for all active, authorized observers of that source. Each observer can receive an early update and starts its next interval from that read. The backend limits concurrency to four reads and caps each read at five seconds and 64 KiB.

Intervals and manual state lifetimes range from one second to one day. Manual states use `ttl_ms`. A scheduled observation becomes stale after two intervals without a refresh. A failed read marks the source unavailable or stale immediately. Three consecutive failures pause the observer until resumed. Check `events sources` or hover over the monitor status badge for the last successful observation.

Use `pause`, `resume` or `cancel` with the observer ID and a new operation ID. Pausing keeps the source visible as stale with a reason. Resuming schedules a read subject to the source’s minimum interval. Cancelling permanently stops the observer and [removes its source and current state](eventer-contract.md#state-observations-in-history). The cancelled record remains in `publish list`.

## Read-Only Feed Routes

Authenticated via `Authorization: Bearer <mcp-token>` or an authorized owner session (`Tailscale-User-Login`):

- `GET /api/reconciliation/eventer/snapshot`: returns `EventerSnapshot` in `{ ok: true, data }`.
- `GET /api/reconciliation/eventer/wait-report`: returns `EventerWaitComparisonReport` in `{ ok: true, data }`.
- `GET /api/reconciliation/eventer/stream?after=<cursor>`: SSE stream (`Last-Event-ID` wins over `after`) emitting `event: delta` (`EventerDelta`, `replay_side_effects: false`) or `event: resume` (`EventerHistoryResume`) before closing, plus `: keepalive` comments every 15 seconds.
- `GET /api/reconciliation/eventer/history?after=<cursor>&limit=<1..500>`: returns `EventerHistoryResume` with entries oldest first. Omit `after` to start at the oldest retained entry.

Reading or replaying the feed never sends, retries, or acknowledges deliveries.

## Cutover Guards and Storage

Set `journalPath` to the local publisher journal and `relayName` to the matching relay to show [relay accounting](../../event-publisher/jetstream.md#facts-and-recovery) in `tinstar events sources`. Configure `broker` to consume incoming facts and states. A received `ticket.comment.created` fact keeps `comment_id` in its fields so a subscriber can match one comment; the comment text and author stay out, and a restricted comment still has no fields.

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

## Card notices every 15 minutes

Configure the [publisher's Jira fact relay](../../event-publisher/README.md#card-notices-every-15-minutes)
and set `reconciliation.eventer.cardNotices` in the backend settings. For example,
use `{"routes":["fern","oak"],"until":"2030-01-01T12:00:00Z"}`. Restart the
backend as for other Eventer settings. The feature defaults to off.

Only repeating inbox watches use the optional `card_notice` on a Jira fact.
Missing or invalid decisions and one-time watches always deliver immediately.
Eventer removes this metadata before recording history or sending updates.
It needs no publisher journal access for this feature.

Eventer sends one note per inbox every 15 minutes (at :00, :15, :30 and :45 UTC), splitting long notes.
Pending lines survive restart and flush when the setting expires or is
removed. Each matched delivery retains its own history and shares the
inbox receipt. Webhooks, reminders, timeouts and wait resolution use their
usual delivery paths.
