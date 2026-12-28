# Eventer Wall Monitor

Read-only continuous wall monitor for the `tinstar.eventer.v1` event subscription feed. Implemented in [EventerMonitor.tsx](../../src/eventer/EventerMonitor.tsx), backed by a pure state store in [store.ts](../../src/eventer/store.ts) and a GET-only SSE/history reader in [client.ts](../../src/eventer/client.ts).

## Background refresh

While Eventer is open and **Review Ready** is closed, the browser polls the fleet, fleet messages, quota meters, desk and review queues, and releases every five minutes. This interval applies even when a queue or release response reports `refreshing: true`. The event feed stays live.

With **Review Ready** closed on Eventer, the browser fetches Discuss requests every five minutes while Discuss is closed and every five seconds while it is open. Whenever that interval changes, the browser fetches the list immediately and restarts the timer.

Opening **Review Ready** or leaving Eventer immediately resumes normal polling. Reads already in progress finish on their own. [Workflow saves](reconciliation-queue.md#progressive-display-and-refresh) still refresh both queues immediately.

While Eventer is open, it checks for a new deployment every minute if the page has a build SHA and the API shares its origin. The page reloads automatically only after two consecutive checks report the same SHA that differs from the open page’s SHA and the browser successfully downloads the HTML and main script.

Opening Eventer starts a five-minute wait before a reload. Each pointer press, wheel event or key press restarts that wait. To prevent loops, the tab records the target build in session storage before reloading. It skips the last attempted build, waits at least ten minutes between automatic reloads and leaves the page open if it cannot verify the record.

## Layout & Stages

The monitor shows four stages in a fixed order from left to right above the event log.

1. **Events** — Facts and [state observations recorded in history](eventer-contract.md#state-observations-in-history) grouped into five topic lanes (`Jira & reviews`, `Code & CI`, `Lab & operations`, `Partner & team`, `Time & evidence`).
2. **Listeners** — Registered subscriptions grouped by topic family show their status, lifetime and partial progress. A missing count appears as `?` when a target count is known. Direct routes have no card binding. Wait text alone creates no listener. See [Eventer card waits](jira-work.md#eventer-card-waits) for registration.
3. **Cards** — Waiting cards (`EventerCardWait`) grouped by project/workstream, keeping unwired/manual/exception waits visible and clearly marked (`Not wired`, `Manual`, `Exception`, `Wiring ?`) without inventing listener wires.
4. **Workers & Recipients** — Target destinations (`EventerRecipientTarget`) grouped into `First Mates`, `Linked workers` (with `link_status` and `liveness`), `Bots`, and `External destinations` (shown when webhook endpoints are present, allowing direct deliveries without an invented card).

In containers wider than 650 px, the heading, headline and log stay visible. Stage rows, headings and gaps shrink only when space is tight. If the rows still don’t fit, all four stages and their wires scroll together. The hidden-row button shows how many rows are above or below the visible area. Activate it to scroll down or, when only rows above are hidden, return to the top.

At 650 px wide or less, the stages keep their natural height and the page scrolls vertically.

When a reminder comes due or a listener sends a notification because an expected event didn’t arrive by its deadline, the diagram and log show the route to the recipient. The log uses the listener’s label and the scheduled time or deadline, even if the notification was sent later.

An unmatched event with complete evaluation fades at **Listeners** unless it has a linked timeout delivery. For that delivery, the diagram and log show **time ran out** and the recipient even when the recorded outcome is `no_match` or `unknown`. Incomplete evaluation still carries a coverage label.

## Distinct Delivery Facts

When inspecting a card, listener, target, or replaying an event row, the detail view separates five independent facts:

- **Owner** (`card.owner` / `delivery.owner`)
- **Waiting on** (`waiting_on.label`, `kind`, `id`)
- **Actual recipient** (`delivery.recipient` — Mate, worker with `home`/`task_id`/`spawn_gen`/`liveness`/`link_status`, bot, or endpoint)
- **Accepted by receiver** (`delivery.acceptance.accepted`, `accepted_at`, `receipt_id`, `via`, and per-attempt history)
- **Carried out** (`delivery.execution.status`, `observed_at`, `evidence_pointer`, `summary`)

Select a card, then choose **Open card details in Overview**. **Open source card** appears only for HTTP or HTTPS links without embedded credentials.

## Event Log, Scroll Follow & Local Replay

- **Show older retained** pages through local rows without requesting older history. Coverage gaps occupy rows but do not count as events.
- Rows stay in arrival order, oldest first. The log and replay show when a fact happened (or when it was observed if that time is unknown), when a state was observed, or when a gap was detected. Times outside today include the month and day, so a late event can show an earlier time than the row above it.
- Each event has a short summary. For an event published by a sender, the list, headline and log show a readable name such as `Some Sender: work milestone`; the raw type stays in the details. The headline shows up to two lines, and event boxes and log rows show one line of summary text. Listener labels and card titles show up to two lines with full text in the title and detail panel. Select the event to read the full summary in **Replay**.
- CI summaries name the workflow and repository when available. Without those labels, a run can read “A CI run passed”. Deployment summaries name the target environment when supplied and otherwise use the workflow name when available.
- Delivery updates change the existing row in place. The log shows retained total, unmatched and not-evaluated counts.
- Auto-follows the newest event until the reader scrolls up; while paused, holds scroll position, counts incoming events (`Latest ↓ · N new`), and offers a one-click jump back to live.
- Select an event to see its recorded outcomes under **Replay**. The monitor uses the recorded listener revision when available. If the card or registration has left the live view, the details still show the recorded route and available delivery evidence. **Exit replay** returns to the live view.

## Feed Health, Reconnect & Bounded Memory

- For gaps reported by the feed, the live badge and **Missing events** use individual gap records. The monitor treats a source health gap with no missing count as a source health report only. **Missing events** shows the earliest gap detection time and the missing count when known. “At least” means some gaps have unknown counts. If no count is known, the banner says some events may be missing. Open **Technical details** for the sources and reasons, or select a gap row to inspect it in **Replay**.
- The monitor uses only the snapshot and stream [read-only feed routes](eventer-service.md#read-only-feed-routes).
- A 404 or 501 response displays **Event feed not available**. Before the first snapshot the frame stays empty. If the feed disappears later, the last snapshot and subsequent updates remain visible.
- The **Cards** stage updates live from Tin Star’s shared board reads. In Jira work mode, Eventer checks the board at startup and every 30 seconds while running, even when nobody requests cards. It reuses cached reads and skips a check if the previous one is still running. Opening the monitor makes no extra ticket requests. If a Jira read fails, the banner shows the problem until a fresh, complete read succeeds.
- **CI runs** shows whether the [check for finished runs](../../event-publisher/state-publishers.md#workflow-run-completions) is working, even when no run finishes. Scan reports update source health without adding a run to the history.
- The header quietly counts non-board sources with unknown health and no previous success. It also counts **CI runs** quietly whenever its health is unknown, even after a previous success. Healthy sources and these quiet sources keep the live badge green unless there is a separate event gap. The banner names every other source in plain words, including boards that never loaded and unconnected sources. Hover for the reported reason. Last known waits on degraded boards carry an **Old** badge. If the board has degraded coverage, an empty **Cards** stage may still mean some waits are missing. Select a card to check **Board freshness**. See [board waits](eventer-contract.md#board-waits) for how the feed handles ended waits and lost access.
- A source can stop reporting while the feed stays live. The banner flags sources marked stale under the [freshness rules](eventer-contract.md#distinguishing-unknown-from-zero).
- After 45 seconds of silence, the monitor marks the feed stale, stops live animations and shows the last reliable time. It [reconnects](eventer-contract.md#catching-up-after-a-disconnect) from the last applied change. Delivery updates received during the break update the original row, including its recipient and result. Recovery never sends an action again.
- If there are no missed changes, an immediate heartbeat marks the feed live. If the connection keeps dropping right away, the monitor waits progressively longer between retries.
- If an interruption outlasts the stored history, **Missing events** shows the interval from the last reliable update to the recovery snapshot. If the start is unknown, the notice says events may be missing before the end time. The notice clears once the log has dropped older rows and its oldest remaining event was recorded after that interval.
- For an unknown cursor, the monitor shows the stale state and last reliable time while rebuilding. When the log continues on the same timeline, the monitor preserves your position and selection while those items remain available.
- Malformed snapshot, delta and resume records are rejected at the schema boundary while keeping the last good state visible with a warning.
- Each group shows active listeners (`armed`, `paused`, and `failed_to_arm`) or waiting cards first. Finished listeners (`matched`, `timed_out`, `expired`, `cancelled`) and cards that are no longer waiting stay visible while selected or on a lit path. **N finished** counts and reveals the remaining finished rows. **Hide finished** collapses them again. Hidden rows still count toward column totals but have no wires.
- The monitor retains up to 100 ended listeners and 100 ended cards, plus up to 100 unreferenced workers and 100 recent timeout deliveries. Listeners that failed to arm count toward the ended listener limit even though they appear with active listeners.
- The log retains up to 1,000 rows, including gaps, and shows 100 at a time by default. When older entries are trimmed, a plain-language notice above the log notes that older entries were removed. Use **+N more** to expand a group beyond five events or twelve active listeners, cards, or recipients. Bursts coalesce into at most eight animation pulses without limiting the wires shown for a selected route.
- Supports light/dark (`color-scheme: light dark` with `light-dark()` tokens), responsive container layouts down to narrow/mobile widths, keyboard navigation with visible focus rings, and `prefers-reduced-motion: reduce`.
