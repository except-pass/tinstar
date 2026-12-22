# Eventer Wall Monitor

Read-only continuous wall monitor for the `tinstar.eventer.v1` event subscription feed. Implemented in [EventerMonitor.tsx](../../src/eventer/EventerMonitor.tsx), backed by a pure state store in [store.ts](../../src/eventer/store.ts) and a GET-only SSE/history reader in [client.ts](../../src/eventer/client.ts).

## Layout & Stages

From left to right, the monitor renders four fixed stages above a chronological event log:

1. **Events** — Incoming facts and state observations grouped into five topic lanes (`Jira & reviews`, `Code & CI`, `Lab & operations`, `Partner & team`, `Time & evidence`).
2. **Listeners** — Real registered subscriptions (`EventerListener`) grouped by topic family, showing registration status (`armed`, `paused`, `matched`, `timed_out`, `expired`, `cancelled`, `failed_to_arm`), partial gate progress (`satisfied_parts` / `pending_parts` or `count`), lifetime, and direct-route badges when `card_binding` is `null`. A card's written wait condition never creates a listener.
3. **Cards** — Waiting cards (`EventerCardWait`) grouped by project/workstream, keeping unwired/manual/exception waits visible and clearly marked (`Not wired`, `Manual`, `Exception`, `Wiring ?`) without inventing listener wires.
4. **Workers & Recipients** — Target destinations (`EventerRecipientTarget`) grouped into `First Mates`, `Linked workers` (with `link_status` and `liveness`), `Bots`, and `External destinations` (shown when webhook endpoints are present, allowing direct deliveries without an invented card).

Unmatched events (`outcome_summary: 'no_match'` with `evaluation_status: 'complete'`) terminate and fade at the **Listeners** stage with no downstream path. Events with incomplete evaluation (`not_evaluated`, `source_stale`, `source_missing`, `partial_coverage`, `unknown`) remain distinct from zero-match misses.

## Distinct Delivery Facts

When inspecting a card, listener, target, or replaying an event row, the detail view separates five independent facts:

- **Owner** (`card.owner` / `delivery.owner`)
- **Waiting on** (`waiting_on.label`, `kind`, `id`)
- **Actual recipient** (`delivery.recipient` — Mate, worker with `home`/`task_id`/`spawn_gen`/`liveness`/`link_status`, bot, or endpoint)
- **Accepted by receiver** (`delivery.acceptance.accepted`, `accepted_at`, `receipt_id`, `via`, and per-attempt history)
- **Carried out** (`delivery.execution.status`, `observed_at`, `evidence_pointer`, `summary`)

Selecting a card also exposes Tin Star's existing Overview detail route (`Open card details in Overview`) and its credential-free external card link.

## Event Log, Scroll Follow & Local Replay

- **Show older retained** pages through local rows without requesting older history. Coverage gaps occupy rows but do not count as events.
- Displays one row per logical event (oldest first), updating in place as `delivery_updated` evidence arrives, alongside retained total, unmatched, and not-evaluated counts.
- Auto-follows the newest event until the reader scrolls up; while paused, holds scroll position, counts incoming events (`Latest ↓ · N new`), and offers a one-click jump back to live.
- Selecting any log row replays its original path locally with a `Replay` badge using the wiring and listener revision captured at the time of that event (`historicalListeners` + `EventerHistoryEntry.outcomes` + `EventerDelivery`), issuing zero writes or side effects.

## Feed Health, Reconnect & Bounded Memory

- Consumes only the three read-only GET endpoints (`/api/reconciliation/eventer/snapshot`, `/api/reconciliation/eventer/stream?after=...`, `/api/reconciliation/eventer/history?after=...`).
- Shows `"Event feed not available"` and an empty frame when the service returns 404 (never ships example data or live simulations).
- Marks the feed `Stale` after 45 seconds without bytes/heartbeats, stops live animations, keeps the last reliable timestamp visible, and reconnects automatically via cursor catch-up (`history?after=...`) or fresh snapshot rebuild on `expired_cursor` / `history_gap`.
- Malformed snapshot/delta/history records are rejected at the schema boundary while keeping the last good state visible with a warning.
- Ended listeners and cards stay dimmed in place until the next snapshot. The monitor keeps up to 100 ended listeners and 100 ended cards, without evicting active registrations or waits.
- Enforces explicit memory and DOM bounds (`MAX_RETAINED_EVENTS = 1000`, `LOG_PAGE_SIZE = 100`, `MAX_ACTIVE_ANIMATIONS = 8`, `MAX_GROUP_VISIBLE_ITEMS = 12`) with visible retention boundary and `+N more` overflow controls so nothing is dropped silently.
- Supports light/dark (`color-scheme: light dark` with `light-dark()` tokens), responsive container layouts down to narrow/mobile widths, keyboard navigation with visible focus rings, and `prefers-reduced-motion: reduce`.
