# Eventer Shared Contract (`tinstar.eventer.v1`)

Shared v1 schemas, validation rules, and invented replay fixture for the Eventer subscription feed and monitor. Defined in [eventer.ts](../../src/shared/eventer.ts) with invented sample records in [eventer.fixture.json](../../src/shared/eventer.fixture.json).

See the [Eventer service guide](eventer-service.md) for persistence, MCP and CLI usage, caller verification, delivery and feed access.

## Contract overview

| Piece | Schema / Export | Purpose |
| --- | --- | --- |
| **Snapshot & watermark** | `eventerSnapshotSchema` | Point-in-time read of `listeners`, `cards`, `targets`, `current_states`, bounded `recent_history`, `deliveries`, `coverage`, `retention`, and the exact `snapshot_watermark` cursor/sequence where incremental deltas begin. |
| **Ordered deltas** | `eventerDeltaSchema` | Ordered changes defined by [`eventerChangeSchema`](../../src/shared/eventer.ts) anchored to `previous_cursor -> cursor` with `replay_side_effects: false`. |
| **Bounded history & resume** | `eventerHistoryResumeSchema` | History pages and stream recovery notices returning `ok`, `expired_cursor`, `history_gap`, or `unknown`. |
| **Facts vs state** | `eventerFactSchema`, `eventerStateObservationSchema` | Separates incoming facts (`kind: 'fact'`, `occurred_at` nullable with `timing_honesty`) from state observations (`kind: 'state'`, `topic`, `fresh_until`, `freshness`, nullable `state`). |
| **Listeners, conditions & lifetimes** | `eventerListenerSchema`, `eventerConditionSchema`, `eventerLifetimeSchema` | Seven condition types (`next_occurrence`, `current_state`, `all_of`, `any_of`, `date_time`, `missing_expected_event`, `count`), four lifetimes (`once`, `once_with_deadline`, `until_date`, `until_cancelled`), separate `caller.verification` (`proven` vs `declared`, with `wake_me` and `resolve_wait` requiring `proven`), `status_reason`, action `message`, and nullable `card_binding`. |
| **Evaluation history** | `eventerHistoryEntrySchema` | One record per logical event, with all listener outcomes, including zero matches and partial multi-condition progress (`satisfied_parts`, `pending_parts`). |
| **Cards, targets & deliveries** | `eventerCardWaitSchema`, `eventerRecipientTargetSchema`, `eventerDeliverySchema` | Keeps card `owner`, `waiting_on`, and actual `recipient` (`mate`, `worker` with `home`/`task_id`/`spawn_gen`/`liveness`, `bot`, `endpoint`) distinct, tracks `cause` (`match` vs `timeout`), allows `pending` deliveries before their first attempt, and separates receiver `acceptance` from `execution` (`carried_out`). |
| **Coverage & journal accounting** | `eventerSourceHealthSchema`, `eventerCoverageGapSchema`, `reconcileJournalAccounting` | Tracks event stream `journal_accounting` (`from_position`, `journal_position`, `forwarded`, `not_selected`, `restricted`) without exposing restricted payloads, and reports source and count discrepancies as coverage gaps. |

Predicate filters may address `environment`, `subject.type`, `subject.id`, `source_id`, and the keys inside `fields` or `state`.

## Reminders and deadlines in history

When Eventer reserves a delivery for a reminder, a missing expected event or a deadline timeout, it records one fact from `eventer:timer` in the same transaction. Reminders use `timer.fired`. Both deadline cases use `timer.deadline_missed`. These history entries do not trigger other listeners.

Use `delivery_ids` or the outcome’s `delivery_id` to find the delivery. A timeout preserves the evaluator’s result and has no `match_event_id`.

## State observations in history

Eventer records the first observation for a topic and each change to its state values. A newer observation with unchanged values refreshes the current state and still goes through listener evaluation. It produces no history row or `event_evaluated` change unless it matches a listener. If registration, resume or deferred evaluation later matches an unrecorded observation, Eventer records it then so the delivery’s `match_event_id` points to its history entry.

On `source_removed`, use the supplied source list and discard current state for the removed `source_id`. Clear health gaps for the removed source and recovered sources, then merge the supplied gaps with retained gaps. Keep historical observations and history gaps. Coverage remains `coverage_gap` while any gap remains. A listener that requires the removed source treats it as unavailable. Removal cannot prove that an expected event failed to occur.

## Board waits

The snapshot includes last known `Waiting For` cards even when no listener is bound. A `card_wait_changed` delta adds or updates a wait by `card_id`. A status other than `Waiting For` ends the wait and subsequent snapshots omit it. Absence alone ends a wait only after a fresh, complete read of its source. Treat omitted card `freshness` as unknown.

When Jira denies project access or Tin Star evicts a Jira issue, Eventer replaces affected wait payloads in retained deltas with `card_removed` and sends the removal live. Discard the card by ID even if its wait already ended.

`board:*` entries in `coverage.sources` describe board reads. Before the first read, health is `unknown` and `last_observed_at` is null. At the read’s `fresh_until` deadline, the source and its waits become `stale`. A fresh, complete read restores freshness even if the wait text is unchanged. Board sources have no journal accounting and play no part in evaluating `missing_expected_event`.

## Distinguishing unknown from zero

- The event summary `no_match` is valid only when `evaluation_status === 'complete'` and every recorded listener result is `no_match` or `reset`.
- `not_evaluated`, `source_stale`, `source_missing`, `partial_coverage`, and `unknown` each carry distinct status values.
- A `stale` observation may retain its last known value. For `expired`, `missing`, or `unknown` observations, `state` must be `null`.
- A non-board source with health `ok` becomes `stale` once its `fresh_until` deadline has passed. For `github:workflow-completion`, only a successful scan within its freshness window covers missing-event listeners. A finished run cannot renew scan health or clear a failure. With older senders that report only finished runs, health becomes `unknown` after the deadline without raising an alarm. Sources without a deadline do not age automatically. A fresh report can restore health and emit `source_health_changed` even when the state value is unchanged.
- When `source_health_changed` or a recovery snapshot reports a source as `ok` with journal accounting, clear only the gap identified by `sourceHealthGapId(source_id)`. Board sources need only `ok` health. Keep other gaps, including count discrepancies for the same source.
- If a relevant source loses coverage while a `missing_expected_event` listener is armed, an event still missing at the deadline yields `unknown` even if the source recovered before then.
- When journal accounting is enabled, Eventer reconciles local `publish:` sources separately so their observations never change the counts in an upstream journal mismatch. A matching journal total alone cannot establish complete coverage. See [`reconcileJournalAccounting`](../../src/shared/eventer.ts) for how source health and checkpoints affect the result.

## Catching up after a disconnect

1. **Initial load**: A reader fetches one `EventerSnapshot` (`eventerSnapshotSchema`), records `snapshot_watermark.cursor` (and `snapshot_watermark.sequence`), and renders the current state, listeners, cards, targets, deliveries, and bounded `recent_history`.
2. Open the stream after that watermark. On reconnect use the last applied cursor for both `after` and `Last-Event-ID`. Apply each delta only when its `previous_cursor` matches, then advance to its `cursor`. On a mismatch, reopen the stream from the last good cursor. Reading changes never dispatches actions (`replay_side_effects: false`).
3. Handle stream resume notices. For `history_gap`, [show the gap](eventer-monitor.md#feed-health-reconnect--bounded-memory) and always clear the cursor and rebuild. For `expired_cursor`, show the retention notice and rebuild. For `unknown`, show the stale state and last reliable time while fetching a new snapshot.
4. On the same timeline, merge recent rows into the bounded log. Keep deliveries and recipients for retained rows, replacing them with snapshot records when present. After an unknown cursor or a lower snapshot sequence, discard the previous timeline. Refresh listeners, cards and source health from the snapshot and reopen the stream at its watermark.

The history endpoint pages through event rows only. Its `next_cursor` is for reading more history. Advancing the stream to that cursor would skip changes between rows, including delivery results for earlier events.

## Replay fixture scenarios

[eventer.fixture.json](../../src/shared/eventer.fixture.json) uses invented `DEMO-*` cards, an invented repository, and synthetic targets to cover:

1. A pull request update that evaluates cleanly with `no_match`, followed by a merge into `main` that matches and wakes a worker (`home`, `task_id`, `spawn_gen`).
2. A device coming online (`state`) that evaluates cleanly with `no_match` against an unrelated wait.
3. One batch result that satisfies one card while leaving a composite `all_of` card partially satisfied (`satisfied_parts` and `pending_parts`).
4. One team release answer satisfying two waiting cards in a single history entry.
5. One direct webhook delivery (with no card) that fails transiently (`503`) and retries (`200`) using the same `action_id` and `idempotency_key`, showing `acceptance.accepted: true` while `execution.status` remains `not_started`.

## What is not covered yet

- **Unconnected external sources**: Unlinked PR feeds, deployment audit lifecycle events, and external partner/utility/device signals remain unconnected until dedicated observers or `publish` workflows are added.
