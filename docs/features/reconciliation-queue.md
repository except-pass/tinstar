# Reconciliation desk queue (S4)

`GET /api/reconciliation/queue` returns `{ok:true,data:{generatedAt,scope,readOnly,coverage,warnings,items,counts,needsWill,claimCards,operationalExceptions,pullCoverage,ownerReady,reviews,reviewRecoveries,reviewExceptions,refreshing}}` through the [reconciliation source configuration](reconciliation-floor.md#run-and-configure). The [review contract](workflow.md#deployed-feature-review) and [deployment handoff contract](floor-deploy.md#tin-star-review-handoff) own the review fields and their reconciliation rules. It shares the existing source caches, local/tailnet origin policy, GET/OPTIONS restriction and `Cache-Control: no-store`. There are no new approval, dismissal, merge, reorder or presentation-defer endpoints. `ownerReady` is included after the authorized owner display refresh collects it. A read or moving to another item cannot choose a source answer. Bounded refresh can reconcile an already-recorded explicit answer through the [shared workflow](workflow.md#first-mate-decision-reconciliation); operational queue reads therefore report `readOnly: false`. The pure source projection remains read-only.

Each item has a semantic `id`, `title`, nullable concrete `action`, `kind` (`decision`, `blocked`, `merge`), `readiness`, explanatory `reasons`, canonical `cardIds`, `executionIds`, `homeIds`, `decisionKeys`, evidence URLs, checkpoint and per-source observation/expiry/coverage metadata. Every request source retains its own `request` tuple (`home`, `taskId`, `id`, `kind`). First Mate kinds are `hold` and `decision`. Notion and Jira use `notion-card` and `jira-card` respectively, with the exact card ID and null home/task. Each request source has its own `readiness`, `action`, and `reasons`. A First Mate source may carry a `responseAnchor` for that exact tuple; aggregate ID arrays and the queue item ID are never response targets. GitHub observations and the Notion feed observation used to verify request context are supporting evidence rather than request identities. Their expiry still suspends actionable presentation. `oneTouch` is true only for a concrete ready-now request; it is presentation data, not permission or a domain action. Counts are scoped to returned deduplicated decisions, not all work or the whole farm. `emptyQueueMeansAllClear` is always false; read `coverage`, including failed homes and last-known sources.

The response also includes `claimCards`, a strict-candidate property projection
for claim filtering: Owner, Status, Will action, Waiting For, Waiting For Type/ID,
Initiative and Area. It is not an admission result; the
[card lease contract](reconciliation-mcp.md#session-scoped-card-leases) owns admission.

MCP `get_work_views` refreshes the source census and bounded request histories
(up to 20 candidate cards), bypassing previously cached history. `claim_next_card`
refreshes the census, filters candidates from structured fields and cached request
ages, then reads only the selected candidate properties fresh. Missing histories
warm through the shared bounded loader without blocking the claim.
Claim admission and malformed-ask reporting follow the
[card lease contract](reconciliation-mcp.md#session-scoped-card-leases).
Foreground history waits have a ten-second budget; unfinished reads continue
warming the shared cache. The response reports how many histories were inspected
and leaves the remaining rows at verification-required readiness with unknown age.
They schedule operational review/decision recovery and uncached review submission
history through the display's shared background refresh, rather than waiting for
a board-wide recovery pass inside the connector's 60-second deadline. All request
and review rows remain present. Warnings disclose unconfirmed recovery and missing
review evidence; per-review `evidenceWarning` still requires reading the canonical
card before accepting. Pending decision deliveries remain visible. Generic claims
use a separate cached-history path; claim reads, admission and atomic allocation
follow the [session-scoped card lease contract](reconciliation-mcp.md#session-scoped-card-leases). Exact
workflow writes retain their existing fresh source, history and lease validation.
Fresh tool reads, recorded workflow changes, and lease claim/release invalidate
the display cache, including results still being computed. Pending answers use
the same binding checks without sending or confirming deliveries on the tool
path; a fresh closed source plus its exact acknowledged delivery can be observed
as resolved while durable audit confirmation finishes in the background.

The operational queue retains canonical requests and their verification and conditional states. The [Decisions surface](#decisions-tab) presents those requests and offers prepared review. Discuss contains conversations only; raw holds and queue candidates never enter its tabs. The [Ask reference](ask.md) owns the inbox layout. A worker's keyed question alone does not establish Will as next actor. It needs an owner-actionable hold whose ID exactly equals the decision key, or a canonical card with an explicit `Will action = Decision` and one open keyed decision. If multiple tasks share that key, the hold must explicitly name the matching origin task. Fleet answer routes still require the exact owner-actionable hold; classification does not add transport permission. Legacy aliases, matching text and card ownership alone never supply routing.

Source-bound answer transport, receipt reconciliation and delivery recovery follow the
[shared workflow contract](workflow.md#first-mate-decision-reconciliation).
The [Decisions controls](#decisions-tab) describe workbench review and source discussion.

Items are ordered by readiness, then checkpoint, then stable ID. A checkpoint affects ordering only; overdue is not proof of an actionable decision and an upcoming checkpoint does not hide a ready one.

| Readiness | Required interpretation |
| --- | --- |
| `ready-now` | A current published Will next action or explicitly owner-routed First Mate decision/captain-actionable hold, with no observed dependency, stale/conflicting context or unresolved readiness check. A merge also needs one exact PR link and fresh open, nondraft, mergeable, passing-check evidence for its head. |
| `needs-readiness-verification` | A candidate whose concrete owner action, context, linking, PR state or prerequisites cannot be established. Tags, a title mentioning Will, an open PR, unknown checks and an unclassified block/hold do not prove readiness. A title mention alone does not even create a candidate. |
| `future-or-conditional` | Planned/backlog/queued work or Waiting For/dependency (subject to the corroborated owner-decision exception below), a future Start Date/hold, explicit conditional action text, or a draft/blocked/failing/pending-check PR. Retain the card, named wait, checkpoint and evidence in context; do not put it among immediate decisions. |

Completed/answered/resolved/archived Notion candidates and completed source calls/holds are excluded. A completed or archived linked Notion card does not suppress an open First Mate request; source-bound answers follow the [decision reconciliation contract](workflow.md#first-mate-decision-reconciliation). Resolving a PR suppresses only its merge ask; other outstanding asks on the card survive. The [workflow view contract](workflow.md#slice-3-shared-operational-views-and-normal-use) owns current-ask history, scope-aware open-inventory coverage, authorization placeholders and accepted cleanup limitations. There is no separate persistent answered list: First Mate's current open keys/holds and Notion's current properties and decision history are authoritative. Stale closed/merged evidence cannot establish a new completion; retained candidates are labeled for verification. Partial or failed reads never imply all-clear.

Deduplication uses connected explicit identities only: exact scoped request identity, a decision's unambiguously matched hold ID, exact Notion card ID, or a canonical PR URL published by the request itself (Notion Link/Evidence, a hold's PR field, or a URL in the question). Transitive matches preserve every source once. Bare decision keys on different tasks/homes, normalized actions, identical wording, and task-level PR/card membership alone do not merge items. Task-level links remain context/evidence; canonical card context follows the [decision binding contract](workflow.md#first-mate-decision-reconciliation). An explicit Decision card with one canonical keyed request merges with that request and its exact matching hold, or the sole owner-actionable hold bound to that task through Origin in the same home. Competing holds do not select a request identity. The card Owner must be Firstmate, Will, or the matching home's published label (ignoring case and repeated whitespace). Separate keyed requests and unrelated holds stay separate. This corroborated owner decision takes precedence over the card's general queued status and free-text wait. Its hold text describes the execution plan rather than prerequisites to answering; conditional execution text after the first question mark in the keyed question also does not delay that answer. Conditions within the question itself, explicit card next actions, future start dates, structured Waiting For IDs, task blockers and stale/incomplete evidence still constrain readiness. Undecodable text and coordination containing separate requests still require verification. Item IDs prefer a canonical PR identity when present, then the existing canonical hold ID for this corroborated decision (or its keyed request anchor when no answerable hold exists), and otherwise the first sorted explicit identity; action text does not affect them. The UI retains a selected item across source-membership changes only when exactly one current item shares a retained explicit identity. Ambiguous or removed selections stay unavailable rather than switching to another request. A tag-only Notion candidate may be corroborated by an explicit current First Mate request, but its source-local readiness is retained; it cannot promote another source into an answerable request. Published dependencies and stale/conflicting context still prevent the item entering default ready navigation.

## Progressive display and refresh

The HTTP queue returns known source rows promptly while the shared operational
queue refreshes in the background. `refreshing: true` means enrichment is still
pending, not that the returned list is complete. Previously enriched requests and
proposals remain visible during refresh or failure; choices are disabled with
`oneTouch: false` and `proposalHistoryComplete: false`. Conditional requests retain
their category; other retained requests require readiness verification. Warnings
distinguish pending evidence from a failed refresh. `refreshing: false` alone does
not establish healthy coverage. Owner-authorized PR evidence and anonymous display
results use separate caches. Selection still uses fresh request-scoped validation.

The display cache lasts 20 seconds after completion; concurrent reads share its
pending refresh. `?refresh=1` invalidates that display cache, scheduling a subsequent
refresh if one is already pending. If it starts a new operational read, that read
requests fresh source observations.
Outside [Eventer’s slower background refresh](eventer-monitor.md#background-refresh),
the UI polls one second after a response with `refreshing: true` and 20 seconds
after other reads. The request deadline is always 60 seconds. A confirmed or partial
local workflow save triggers an immediate `?refresh=1` read and supersedes any
pending UI read; superseded responses cannot replace the current result. Read
failure retains labeled last-known candidates and downgrades displayed readiness.

A selected request absent from partial results remains selected and shows
**Refreshing request**, rather than falling back to another request on the same
card. Its conversation remains available in Discuss. Explicitly changing shared
card selection can replace the pending selection. MCP queue reads and action validation
continue to use the operational queue rather than this progressive HTTP display.

## Source limits and prerequisites

The owner-authorized Desk and authenticated MCP `get_work_views` include native Jira requests. A ticket in Decision contributes its current Decision Questions and recorded options regardless of the Jira Owner. The queue groups the questions by ticket and marks the item for verification in Jira. An answered question remains visible while the ticket is still in Decision and its answer belongs to the current Decision cycle. Jira history distinguishes earlier completed cycles. See [Jira MCP calls](jira-work.md#mcp-calls) for Decision verification warnings and board coverage, and the [Jira workflow](jira-work.md#answer-decision) for recording answers and continuing work.

A Jira ticket in Waiting For with an Actor blocker targeting Will contributes the blocker condition as its proposed action and requires verification in Jira. When present, `sources[].url` supplies the link for opening the native Jira issue from Desk. See the [shared workflow views](workflow.md#slice-3-shared-operational-views-and-normal-use) for Waiting For validation in `operationalExceptions`.

The queue retains only the snapshot's published open-decision keys/summaries, hold kind/completion and task-origin ID. It does not return raw backlog bodies, briefs, pane transcripts or operator command suggestions. Existing worker/message/terminal controls and receipt delivery remain unchanged; Decisions binds to them per source.

Notion's existing property reader additionally retains optional `Next action` / `Next Action` and `Evidence` properties **if already present**. It creates no properties or planning hierarchy. In the observed board these properties are absent: actions/evidence written only in page bodies remain uncollected by S4. Owner/Will-action/Waiting-For candidates therefore need verification unless corroborated by a current explicit First Mate request. That is an observed interface gap, not permission to infer readiness from a Merge tag. The response always discloses `cardBodies: not-collected`; on-demand card prose is available separately through [S5 card context](reconciliation-mcp.md#tools-and-authority) and does not feed queue readiness. PM Bot/human-owned card context cannot establish a ready First Mate request automatically.

PR inventory and readiness use the [existing owner authorization boundary](workflow.md#slice-3-shared-operational-views-and-normal-use); other callers retain card asks with authorization placeholders. PR checks use the [shared GitHub reader](pr-operations.md#sources-and-scope). Missing CLI, credentials or repository permissions produce unknown PR readiness without preventing the queue from loading. No public endpoint or new credential is created. Reads are demand-driven with a 60-second cache (including failures), concurrent coalescing, a maximum of four PR refreshes / 12 GET requests per queue read, four concurrent PR refreshes, 5-second command deadlines, 64 KiB projected responses and a 64-entry memory cache. Check runs are bounded to 100; truncation and zero observed checks remain unknown. Checks/statuses are read against the observed PR head; a conflicting published execution head requires verification. Fresh merged/closed responses need only one GET. There are no retries or background pollers; unqueried candidates explicitly lack verification. Published source waits and one-touch prerequisites still apply even when a PR is green. Passing CI/mergeability is not proof of delivered behavior.

Eligible PR refreshes rotate across the current candidate list using one cursor, so a stable list larger than the cache still receives reads across successive requests. Cache eviction does not reset the rotation; concurrent reads share pending requests. Candidates without a cached or pending read remain unverified.

## Run and verify on Hulk

Use the existing server setup and operator-provided Notion read token, then:

```sh
curl -s http://127.0.0.1:5281/api/reconciliation/queue
npx vitest run src/server/reconciliation/queue.test.ts src/server/reconciliation/__tests__ src/server/fleet/attention.test.ts --exclude='e2e/**'
npm run typecheck
npm run build:all
```

The controlled tests cover source deduplication, independent decisions, real source keys, resolved/answered/completed filtering, idempotent repeated reads, future/conditional/multistep actions, release dependencies, missing/unknown/stale sources, PR closure/draft/check failures/truncation/head conflicts, read bounds/cache/coalescing, and the origin/method/envelope boundary. Test data is explicit fixture data; it creates no production incidents.

The live discovery proof is saved outside the repository at `/home/farm/fm-home/data/tinstar-recon-s4/live-proof.json`, with its rerunnable `live-proof.ts`. It reads this Hulk home through the documented snapshot interface and authenticates Notion GET/schema plus POST/query via the authorized discovery helper, which keeps its credential. It records the exact tested git head, source coverage, current queue and relevant real card/task observations. Production Notion credentials, other homes' publication routes, floor UI and conversational MCP are separate integration prerequisites/slices; this server/API proof does not claim their delivery.

## Decisions tab

The [Decision Desk guide](decision-desk-foundation.md#review-and-preparation-ui)
owns mode selection and prepared Review / Preparation. The workbench controls
below apply to the source-request list. Queue navigation alone does not establish
a prepared packet or a review lease.

`?view=decisions` lists the shared `needsWill` projection across all three
readiness categories, including future/conditional requests. Operational coordination
bundles appear only under diagnostics rather than as one answerable decision. See the
[workflow view contract](workflow.md#slice-3-shared-operational-views-and-normal-use)
for ask inclusion, PR evidence, request age and advisory execution warnings.
Legacy encoded text is decoded before readiness checks, so “After the next prod
release” remains conditional. Source warnings and retained worker notes remain
available under the header’s **Source status** / **Some sources need verification**
disclosure and **Technical diagnostics**.
Search by title, question, card ID or readiness. Selecting a compact row opens
its action workbench beside the queue on desktop; mobile shows the queue or detail
one pane at a time, with **All decisions** returning to the list. The persistent
**Previous** and **Next decision** footer traverses the visible filtered list,
including verification and conditional requests, and shows the current position.
This differs from the ready-only MCP queue navigation.

The detail shows Jira's source questions and recorded options above any First Mate
recommendation. Jira options are reference text. The recommendation panel shows
one recommended action, its rationale and up to two alternatives.
**More options** appears only for additional published actions. The
[typed proposal contract](workflow.md#decisions-workbench-proposals) owns publication,
currentness and selection checks. Stale or unknown evidence keeps the last-known
recommendation visible with disabled choices. With no typed proposal, it shows
**Recommendation not yet published** and **Ask for a recommendation**, which seeds
an editable Ask turn. Legacy published workflow options retain their existing
controls; freeform prose never becomes executable suggestions.

**Something wrong?** opens **Already resolved**, **Not my decision** and **Need
more information**. Each seeds a verification question for the exact request;
it does not dismiss the request or mutate source status.

**Discussion** previews the latest relevant First Mate answer and embeds the
existing Ask text/voice composer. For Jira Decisions, previews and Ask proposals
are scoped to the current request revision. Refreshing the same selected row
keeps the inline draft. Context and return navigation retain the exact
request key even without a linked card. **Full conversation** opens the same
persistent Discuss thread. **Return to source** restores Decisions and its search,
closing the mobile Discuss sheet. An expanded visible Discuss conversation replaces
the inline composer so only one complete composer is shown. Switching selected
requests collapses an unrelated expanded conversation; a conversation opened in
Discuss afterwards stays open.

Small source links and owner/status remain visible. **Evidence and delivery
details** holds source-specific response controls, terminal links, card context,
receipts and technical data. Selecting an action retains the request until actual
source reconciliation; delivery and observed outcomes follow the
[Ask selection contract](ask.md#discuss-and-decisions-presentation).
Opening a row retains its canonical request identity and shares linked-card focus,
visible through `get_scene`; persistence follows the [presentation preference rules](overview.md).
Unlinked requests expose their details and evidence without offering card focus.

The [MCP delivery contract](reconciliation-mcp.md#delivery-and-acknowledgment)
governs tab selection, surface handoff and visual acknowledgment.
Within Decisions, flash temporarily reveals all requested queue rows outside
the local search without changing its text, then restores the list scroll
unless the user interacts. Assistant reveal includes both its primary target
and additional targets, including during foreground replay. Editing the local
query dismisses the transient reveal. Steady selection and a brief flash use
distinct styles; failed source reads report unavailable coverage.

### Owner-ready by repository

The owner can expand **Owner-ready by repository** in Decisions Workbench
while Main is unavailable. The same source grouping is available in
`get_work_views.ownerReady` using the ordinary 20-card history budget.
Decisions reserves up to five additional history reads for the bundle.
With the existing MCP PR-read grant,
`list_prs({ view: "owner-ready" })` adds live forge evidence. Select
**Recheck current requests** in Decisions or call
`list_prs({ view: "owner-ready", recheck: true })` when Main returns.
The browser uses `GET /api/reconciliation/owner-ready` under the existing UI
owner authorization. This endpoint always rechecks and returns the bundle in
`data`. Concurrent browser and MCP rechecks share one pass.

The bundle reads requests already published through Jira questions and merge
notes, card-native requests, and worker publications. Source records remain
in their original systems. Existing delivery rules continue to apply.
The explicit recheck only reads current state.

Jira questions use the native issue identity and D-question ID and show the same
source text as the [queue projection](#source-limits-and-prerequisites). The
bundle also includes open questions on Jira tickets outside Decision, excluding
Done and Canceled tickets. The bundle warns when it cannot verify Decision
history. See [Jira owner review merge notes](jira-work.md#owner-review-merge-notes)
for the exact-head request format. A current Jira request without a bound head is
shown as **Requested head unverified**. Decisions without an exact repository
stay under **Repository unspecified**.

Merge entries share the canonical repository and PR identity. Each Jira
ticket contributes links for the PR named by its newest eligible merge
instruction, ordered by creation time and then by numeric comment ID.
A non-coordinator note matching a coordinator note’s exact PR and head on
the same ticket is excluded from instruction selection. Across tickets
requesting the same PR, a current, unconditional exact-head request takes
precedence over an unverified request. Requests with the same verification
status are ordered by creation time and then by comment ID. Decisions shows
**Ready at requested head** when fresh evidence confirms that the matching
PR is open, out of draft, mergeable and passing its checks. The regular
Decisions queue uses its existing readiness rules.
Jira notes for a ticket’s selected PR remain linked with their heads. Those
that lose precedence are marked **Superseded**. Notion requests and eligible
worker notices retain their links and heads and are marked
**Not used for readiness**. A worker notice linked through Jira must match
the selected PR on its Ready for Review ticket. Uncertainty about earlier Jira
requests and non-Jira records appears in source coverage.
Jira questions on the same ticket have their own entries. Rechecks compare
available PR heads with their requested heads and use the existing bounded
checks reader for matches. When a current, unconditional request names a
different head, Decisions shows **Requested head changed**. In views with PR
read access, confirmed closure or merge hides the entry from rechecks and
ordinary refreshes. A newer open observation can make the entry visible again.
Source omissions, out-of-scope PRs and checks beyond the read budget remain
visible as unverified.
