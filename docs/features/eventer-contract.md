# Eventer Shared Contract (`tinstar.eventer.v1`)

Shared v1 schemas, validation rules, and invented replay fixture for the Eventer subscription feed and monitor. Defined in [eventer.ts](../../src/shared/eventer.ts) with invented sample records in [eventer.fixture.json](../../src/shared/eventer.fixture.json).

This first slice publishes only the shared contract, replay examples, and accounting tests. It adds no MCP tools, sends no wakes or webhooks, and changes no existing delivery path.

## Contract overview

| Piece | Schema / Export | Purpose |
| --- | --- | --- |
| **Snapshot & watermark** | `eventerSnapshotSchema` | Point-in-time read of `listeners`, `cards`, `targets`, `current_states`, bounded `recent_history`, `deliveries`, `coverage`, `retention`, and the exact `snapshot_watermark` cursor/sequence where incremental deltas begin. |
| **Ordered deltas** | `eventerDeltaSchema` | Ordered changes (`event_evaluated`, `state_updated`, `listener_changed`, `card_wait_changed`, `delivery_updated`, `source_health_changed`, `coverage_gap_recorded`) anchored to `previous_cursor -> cursor` with `replay_side_effects: false`. |
| **Bounded history & resume** | `eventerHistoryResumeSchema` | Cursor-based catch-up returning `ok`, `expired_cursor`, `history_gap`, or `unknown`. |
| **Facts vs state** | `eventerFactSchema`, `eventerStateObservationSchema` | Separates incoming facts (`kind: 'fact'`, `occurred_at` nullable with `timing_honesty`) from state observations (`kind: 'state'`, `topic`, `fresh_until`, `freshness`, nullable `state`). |
| **Listeners, conditions & lifetimes** | `eventerListenerSchema`, `eventerConditionSchema`, `eventerLifetimeSchema` | Seven condition types (`next_occurrence`, `current_state`, `all_of`, `any_of`, `date_time`, `missing_expected_event`, `count`), four lifetimes (`once`, `once_with_deadline`, `until_date`, `until_cancelled`), separate `caller.verification` (`proven` vs `declared`, with `wake_me` and `resolve_wait` requiring `proven`), `status_reason`, action `message`, and nullable `card_binding`. |
| **Evaluation history** | `eventerHistoryEntrySchema` | One record per logical event, with all listener outcomes, including zero matches and partial multi-condition progress (`satisfied_parts`, `pending_parts`). |
| **Cards, targets & deliveries** | `eventerCardWaitSchema`, `eventerRecipientTargetSchema`, `eventerDeliverySchema` | Keeps card `owner`, `waiting_on`, and actual `recipient` (`mate`, `worker` with `home`/`task_id`/`spawn_gen`/`liveness`, `bot`, `endpoint`) distinct, tracks `cause` (`match` vs `timeout`), allows `pending` deliveries before their first attempt, and separates receiver `acceptance` from `execution` (`carried_out`). |
| **Coverage & journal accounting** | `eventerSourceHealthSchema`, `eventerCoverageGapSchema`, `reconcileJournalAccounting` | Tracks per-source `journal_accounting` (`from_position`, `journal_position`, `forwarded`, `not_selected`, `restricted`) without exposing restricted payloads, and reports source and count discrepancies as coverage gaps. |

Predicate filters may address `environment`, `subject.type`, `subject.id`, `source_id`, and the keys inside `fields` or `state`.

## Distinguishing unknown from zero

- The event summary `no_match` is valid only when `evaluation_status === 'complete'` and every recorded listener result is `no_match` or `reset`.
- `not_evaluated`, `source_stale`, `source_missing`, `partial_coverage`, and `unknown` each carry distinct status values.
- A `stale` observation may retain its last known value. For `expired`, `missing`, or `unknown` observations, `state` must be `null`.
- A matching journal total alone cannot establish complete coverage. See [`reconcileJournalAccounting`](../../src/shared/eventer.ts) for how source health and checkpoints affect the result.

## Catching up after a disconnect

1. **Initial load**: A reader fetches one `EventerSnapshot` (`eventerSnapshotSchema`), records `snapshot_watermark.cursor` (and `snapshot_watermark.sequence`), and renders the current state, listeners, cards, targets, deliveries, and bounded `recent_history`.
2. On reconnect, resume after the last processed cursor. Apply a delta only when `previous_cursor` matches that cursor. Advance to the delta’s `cursor` after applying its changes (`replay_side_effects: false`).
3. Replay history without triggering deliveries. Handle each response by status.
   - For `status: 'ok'`, apply `entries` in sequence order and save the last applied entry’s cursor. An empty page leaves the cursor unchanged. While `has_more` is true, request the next page using `next_cursor`.
   - For `status: 'history_gap'`, display the response’s `gap` and fetch a fresh snapshot when `rebuild_required` is true. The monitor reflects the gap through the snapshot’s `coverage.status === 'coverage_gap'`.
   - `status: 'expired_cursor'`: The cursor precedes `retention.oldest_cursor`. Discard incremental resume, show the retention boundary notice, and fetch a fresh `EventerSnapshot` from the server.
   - `status: 'unknown'`: Surface an explicit stale/offline banner with the last reliable server timestamp until a healthy response arrives.

## Replay fixture scenarios

[eventer.fixture.json](../../src/shared/eventer.fixture.json) uses invented `DEMO-*` cards, an invented repository, and synthetic targets to cover:

1. A pull request update that evaluates cleanly with `no_match`, followed by a merge into `main` that matches and wakes a worker (`home`, `task_id`, `spawn_gen`).
2. A device coming online (`state`) that evaluates cleanly with `no_match` against an unrelated wait.
3. One batch result that satisfies one card while leaving a composite `all_of` card partially satisfied (`satisfied_parts` and `pending_parts`).
4. One team release answer satisfying two waiting cards in a single history entry.
5. One direct webhook delivery (with no card) that fails transiently (`503`) and retries (`200`) using the same `action_id` and `idempotency_key`, showing `acceptance.accepted: true` while `execution.status` remains `not_started`.

## What is not covered yet

- **Eventer backend service & persistence**: The SQLite subscription/timer/delivery engine, single shared JetStream consumers, and cutover guards for legacy wait/tend paths are deferred to subsequent service PRs.
- **MCP tools & CLI**: The `events`, `publish`, and `subscriptions` MCP/CLI interfaces are not implemented yet.
- **Waiting For integration & monitor UI**: Binding Jira waits directly during Waiting For transitions and rendering the live four-column monitor are separate downstream tasks.
- **Authentication rollout**: `caller.verification` distinguishes `proven` from `declared` callers in the schema; enforcing per-caller credentials for direct MCP callers is deferred to the service implementation.
- **Unconnected external sources**: Unlinked PR feeds, deployment audit lifecycle events, and external partner/utility/device signals remain unconnected until dedicated observers or `publish` workflows are added.
