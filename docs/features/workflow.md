# Shared workflow operations

The optional [isolated Jira adapter pilot](jira-adapter.md) reuses these operations for explicitly configured synthetic TSSPIKE records. See [native Jira work](jira-work.md) for the MCP operations available in Jira work mode.

Tin Star owns workflow recording; each card has one authoritative provider. Notion remains authoritative for existing work. The Inspector’s
**Update work** and **Start work** forms call the same backend operations as the
authenticated MCP. `create_work` remains available through authenticated MCP;
the UI workflow endpoint does not accept creation, and Overview has no creation
control. Work tools require no open browser or `scene_id`. Explicit
window selection and acknowledgment still govern presentation focus/flash.

This slice also delivers the work-read part of MCP Slice B. `search_work` wraps
the configured work reader, scene/link projection and Smart Search predicates.
`get_work` reads an exact card, including history outside the operational result.
See [native Jira reads](jira-work.md#mcp-calls) for the provider-specific contract. IDs are the UI’s card/execution/claim IDs; links retain
current, last-known, historical, conflicting and unverified distinctions.
Unstaffed, Stalled and Blocked use the
[shared execution-health contract](overview.md#shared-execution-health-contract),
including its rules for unavailable evidence. Body/comments are on-demand; comments include
published author ID and creation time. Existing associated PR URLs are evidence;
PR and release reads follow the [MCP domain-read contract](reconciliation-mcp.md#pr-and-release-reads-slice-b), including its PR authorization prerequisite.

## Read contracts

`search_work` accepts `owner`, `statuses`, `initiative`, `epic`,
`checkpoint_before` (ISO timestamp), `query`, `patterns`, `history`, `offset`,
`limit` (1–100, default 50) and `refresh`. Owner/status/classification/checkpoint
filters run in the configured provider reader. Relation classifications use canonical related card IDs.
Absent explicit statuses, operational queries exclude Done and Archived;
`history: true` allows an explicit historical scope. The response names its scope,
coverage, warnings, card/worker totals and `next_offset`. The same offset/limit pages the records and worker evidence. Unlinked workers remain discoverable through an unfiltered or text query; owner/status/classification filters return only workers related to cards in that scope, with link verification disclosed. Total is within the observed
bounded result, not a claim about an incomplete board. Missing source evidence is
visible in coverage and per-record health. No browser filters are inherited. The UI’s explicit All/custom status choices request history through the same reader; the default operational view does not scan history.

With a configured Notion source and Jira work mode off, `get_work({card_id, details?, refresh?})`
verifies configured-board membership.
It returns current properties, worker links/evidence, external reports and
optionally bounded prose/comments. Source failures expose unavailable or visibly
stale last-known properties, never a successful empty card. External source changes
appear after refresh/cache expiry. Property reads coalesce for about 60 seconds;
schema caches for ten minutes; details for 30 seconds. Active scans omit hierarchy
expansion and body/comment reads. The existing search index’s bounded background
prose collection remains independent of these property-only scans.

Both reads recognize serialized waits and the [authored wait format](#waiting-for-writes).
They return field diagnostics in `waiting_for_issues`, the first issue in
`waiting_for_exception`, and exact Work references with their resolution state in
`waiting_for_work`. The reads
preserve source records. See [Overview](overview.md#waiting-for-dependency-groups)
for how the UI displays these issues.

All application Notion requests share a minimum 350 ms between request starts
and honor Retry-After. Foreground requests start ahead of queued background
work. Passive reads, interactive board queries, and bounded card details can
remain in flight without occupying the serial foreground slot used by exact
card reads and writes. Requests without a caller deadline can wait in the
queue for up to 30 seconds. Cancellation removes queued requests before they
are sent. Exact-card property GETs make up to three attempts for HTTP timeouts,
network failures, HTTP 408, 429 and 5xx, with 250 ms/500 ms backoff and a fresh
five-second HTTP deadline starting at each send. A queue deadline ends the
read without another attempt. Permanent HTTP failures, malformed responses
and card/source identity mismatches are not retried. Unrecovered source failures
remain visible in coverage. Counts by method/resource/query, cache hits,
429 responses and cumulative request/queue latency appear in the existing sources
and work-read diagnostics. There is no persistent mirror or offline write queue.

Worker close-out and release wait recording are described in the
[close-out and release-wait contract](worker-closeout-release-waits.md).

### Jev classification dry run

Run the server-side evaluation from the checkout with the configured board and
an isolated ledger directory:

```sh
npx tsx scripts/jev-classifier-dry-run.ts \
  --ledger-home /path/to/private-proof --output /path/to/dry-run.md
```

The CLI reads the board through the foreground Notion scheduler and uses the
existing Clavis bundle `openrouter/api-key` for OpenRouter Decisions with
`typesafe/jev-1.14`. It examines every active card missing Initiative and
replays Done or Archived cards whose Initiative and Epic are both set.
OpenRouter receives sanitized card titles, Areas, ancestor titles, Brief, and
Description along with taxonomy choices and a bounded, sanitized excerpt
from the opening body blocks.

The run requires fresh, complete Notion observations of the board and history
and select properties for Initiative and Epic. Use `--historical-limit N` to
cap the replay sample after reading history. It accepts integers from 1 to
2,000 and defaults to 2,000.

The Markdown report goes to stdout unless `--output` is supplied. It compares
candidates against historical Notion labels using separate calibration and
holdout cohorts. The holdout measures agreement with those reference labels.
An independent human audit is required before write rollout. The CLI stores
per-card results in the local `classification_jobs` table in
`card-leases.sqlite`, using the Tin Star configuration directory unless
`--ledger-home` is supplied. The dry run performs no Notion writes or dispatch.

Optional `--taxonomy-notes FILE` supplies JSON arrays named `initiatives` and
`pairs`. Entries identify the exact Initiative or Initiative/Epic names and
can add a `scope` and `aliases`. The active board assignments and select schema
determine the eligible initiatives and pairs. An initiative entry can explicitly
set `initiativeOnly: true` to allow a destination with a blank Epic for an
eligible initiative.

## Start contract and enforced rules

For native Jira requirements and readback, see [Start work in Jira](jira-work.md#start-work-in-jira).

On Notion and synthetic Jira pilot cards, `start_work` requires an existing
Owner and Area. `expected`, when supplied, contains `owner`, `status` and
`worker_links` from the prior read. Relevant fields are checked again before PATCH;
unrelated concurrent property changes do not cause conflicts or get overwritten.
A per-card lock serializes Tin Star’s own starts. Notion offers no cross-request
transaction or complete protection against a simultaneous direct Notion edit.

For First Mate, `worker` contains `kind: "firstmate"`, `fm_home`, `task_id`, and
`first_observed_spawn_gen`. The configured source must currently track this exact
worker/generation and publish fresh pane/run-step or Codex turn execution evidence,
or a qualifying declared pause. A declared pause requires a fresh, complete home
observation and an endpoint confirmed present with no dead signal. The latest
raw status line takes precedence over the status hint. If the raw line is
unavailable, the hint supplies the line only when the latest event state is
`paused`. The line starts with `paused` and ends in one standalone `until`
clause with a future UTC deadline (`until YYYY-MM-DDTHH:MMZ`, with optional
seconds and trailing punctuation).

Owner names, historical status reports alone, bare endpoint existence and
historical links do not authorize a new start. Stale, partial or missing source
evidence stays unknown. No existing card is silently flipped or repaired. Exact native identity
strings remain unchanged in `tinstar.fm-links.v1`; other linked workers survive.
A conflicting generation or unreadable existing worker property needs correction
before its provenance can be safely merged. This prevents losing existing history.

An external `worker` contains `kind: "external"`, `system`, `run_id`, HTTP(S)
`reference`, this `card_id`, `observed_at`, `state: "running"` and substantive
`evidence`. Its current observation must be within five minutes (30 seconds of
clock skew allowed). The authenticated reporter supplies the judgment and remains
responsible for its truth. Tin Star validates recording inputs and labels this
**consumer-reported**, not independently verified. The smallest durable record,
`tinstar.external-worker.v1`, is appended as a JSON line to Delegated To.
Other Delegated To content remains. External runs never become fake
First Mate tasks. Reads/UI preserve their own references, reporter and observation;
a report that ages out displays execution unknown without changing card status.

On Notion and synthetic Jira pilot cards, a start couples worker provenance,
Status = In Progress and Last touched by through the provider writer (one PATCH
in Notion). Caller attribution comes from
the existing authenticated interface: the local UI authority is `Tin Star UI`, direct install-token MCP is `Tin Star MCP`, and the
existing facade supplies its authenticated configured caller ID. Tool arguments
cannot choose their actor. The facade’s network/credential boundary and explicit
presentation permission remain. For the restricted mate catalog, see
[Tin Star work tools for mates](reconciliation-mcp.md#tin-star-work-tools-for-mates).
No shell, dispatch, merge, deployment or production permission is granted.

Readback confirms each saved property and updates exact-card/scoped-query caches,
including membership changes. When a Notion Initiative or Epic relation is
truncated and has no inline match, search can use a match returned by the scoped
Notion query for the displayed card revision. A write readback alone cannot
establish that match. The cache retains a previously present row when the
write leaves membership unknown, and invalidates queries without the row for
a fresh scoped read. Results are `saved`, `not-saved` or
`partially-saved`, with a code, explanation, confirmed `saved_fields` and available
card readback. An ambiguous network failure after submitting PATCH is partially
saved with no fields confirmed. Refresh/retry the same `operation_id` and input;
retries merge current provenance, patch only missing fields and add no notes.
Identical successful retries share a ten-minute in-memory receipt. Beyond that
window/restart, exact current properties still prevent duplicate link/report
content. A changed input needs a new operation ID. No general event ledger exists.

Start preserves Next check-in, Due Date, asks, waits, classification and unrelated
properties. Ordinary activity never advances appointments. Existing timezone,
9 AM date-only, DST, ceiling, provisional/confirmed and watchdog idempotency rules
remain with their existing helpers. `get_workflow_rules` exposes the enforced
rules and describes supported operations without needing separate Notion rules-page
access.

## Slice 1 delivery history

At slice 1 delivery, remaining operations and pickup/update integration were
reserved for slice 2 (now described below). See that section for current retained
dependencies and the [watchdog reference](check-in-watchdog.md) for its scoped
eligibility census and current-card verification.

Catalog additions: `search_work`, `get_work`, `get_workflow_rules`, `start_work`.
No existing MCP signatures changed in slice 1. Deployment and one disposable-card
live UI/MCP/Notion/First Mate acceptance run remain Firstmate-owned; local tests
and screenshots use fixtures and do not establish live acceptance.

## Slice 2: remaining operations and First Mate integration

See [native Jira work](jira-work.md#mcp-calls) for the authenticated
`create_work` contract. The Inspector's **Update work**
form collects ordinary updates on existing cards and needs no Notion window.
Card returns use the leased MCP operation and reviews use dedicated controls.
`close_worker` and `release_wait` are available through authenticated MCP.
Inspector details include bounded comments and body prose. A card leaving the
filter remains in the Inspector with its last confirmed readback so partial
saves can still be seen and retried.

`update_work({card_id,operation_id,kind,...,expected?})` accepts:

| kind | Inputs / changes |
| --- | --- |
| `submit_for_review`, `accept_review`, `request_review_changes` | See [deployed feature review](#deployed-feature-review) for evidence, response and recovery contracts. |
| `not_for_me` | Held lease and one-line `reason`; see the [card return contract](reconciliation-mcp.md#session-scoped-card-leases). |
| `close_worker`, `release_wait` | See [worker close-out and release waits](worker-closeout-release-waits.md) for inputs and safeguards. |
| `edit` | Optional ordinary `properties`, `content` (brief/acceptance), `note`. No raw Owner, Status, worker link, checkpoint or Will action bypass. |
| `assign` | Declared `owner`, optional queued/planned `status`, optional handoff `note`, optional exact `resolve_wait`. Firstmate is always Queued. Leaving Waiting For requires that exact wait; another remaining wait keeps the card Waiting For. |
| `checkpoint` | `checkpoint: {assessment,evidence,next_action,next_check_in,confirmation,request_id?,blocker?}`. Confirmation is `provisional` or `owner-confirmed`; it is caller-declared and recorded in history, never inferred from actor/owner names. |
| `wait` | See [Waiting For writes](#waiting-for-writes). |
| `request_decision` | Caller-chosen `request_id`, `question`, `requested_from`, optional action tag (default Decision). Records the request and merges its action tag. For source binding and published choices, see [First Mate decision reconciliation](#first-mate-decision-reconciliation). |
| `withdraw_decision` | Exact open card-native `request_id` and a required `reason`. |
| `supersede_decision` | Exact open card-native `request_id`, a required `reason`, and `replacement: {request_id,question,requested_from,options?}`. The replacement uses a fresh ID on the card and inherits the original action tag. |
| `answer_decision` | That `request_id`, `answer`, declared `next: {owner,status,worker?,wait?,disposition?,evidence?}`, optional exact `resolve_wait`. Returning to In Progress requires the same current tracked worker evidence as start; Waiting For requires the full wait; Done/Archived requires disposition/evidence. Resolving one wait requeues only when no other wait remains. |
| `complete` | Explicit `disposition` and `evidence`, records Done. No inference from merge/service/worker exit. |
| `park` | Explicit `disposition`, status Backlog (default) or Archived. |

<a id="decision-retractions"></a>

Existing workflow write access grants withdrawal and supersession. Both
remove the named request from active views and retire the card's prepared
Desk packet. The audit comment records the authenticated actor, timestamp,
and reason. Supersession records the replacement in the same comment.
Other requests, waits, worker links, owner, and status stay in place. A plain
withdrawal removes an action tag introduced for the request once no other open
request shares it. A separate Will action, owner assignment, or wait can still
bring the card to the Desk. These operations require the published request ID
from a structured Notion card request. An absent, answered, or already
withdrawn request cannot be withdrawn or superseded. Close a First Mate-bound
request at its authoritative source.

Tin Star recognizes these audits by the configured Notion integration's bot
ID. Changing to an integration with a different bot ID can make earlier
withdrawals and supersessions stop taking effect. If a save is uncertain or
returns `packet-retirement-unconfirmed`, retry with the same operation ID and
input.

<a id="waiting-for-writes"></a>

`update_work` with `kind: "wait"` requires `type`, `id`, `dependency`,
`unblocks_when`, `follow_up_by` and a future `next_check_in`. The `note` and
`replace_wait` fields are optional. Adding a wait sets Waiting For and
retains a different primary blocker. A date-only check-in means 9 AM
America/New_York. Notion stores the requested minute or the next minute if
the requested minute has already started.

For a wait entered directly on the card, set Waiting For Type and ID and put the
dependency on the first line of Waiting For, as plain text or with a
`Dependency:` label. Add an `Unblocks when: <condition>` line with an observable
condition. An authored wait can include an optional `Follow-up by: <owner>` line.
Labels are case-insensitive, and blank lines between the description and labels
are allowed. Keep unrelated blocker text outside the entry.

A wait is an independent blocker. Actor identifies the named person, team or service responsible for the dependency. Event identifies a condition with a stable description or non-card reference. Work identifies another unfinished card by its exact Notion or Jira ID. Tin Star looks up that ID through the configured source when it is outside the current read. A failed lookup leaves the reference unknown and a Work write requires a verified blocker. Waiting for Prod Release uses the release lifecycle.

To correct a wait, supply `replace_wait` with the exact text of one current
entry, including every line of a multiline entry, and supply the corrected
`type` and `id`. Preserve any recorded dependency, unblock condition and
follow-up owner. For free-form text, use the original line as the dependency.
Use Actor for a legacy Person while retaining the named blocker. Use Work
for a legacy Card after confirming its exact card ID. If a Work ID is an
alias, confirm the actual blocker before choosing the type. Other entries
retain their identities and their existing defects remain diagnostics.
Replacing a secondary entry preserves the primary blocker and keeps the
existing check-in when it is valid and at or before the requested appointment.
Omit `replace_wait` to add an independent wait.
If a checkpoint returns `wait-invalid`, use the error's field diagnostic to
correct the authored entry or replace it with a structured wait before retrying.

The dispatch phrase set is case-insensitive: worker assignment/start/attachment
(including “A worker is assigned to this card”), First Mate pickup, queue position
behind other work, and a bare check-in date. The unblock outcome is checked;
when it only refers back to the dependency (“when that happens”), that dependency
is checked instead. Actor names are not exemptions or grounds for rejection.
Other complete typed waits pass, including an Event whose ID and dependency are
both “Firmware source publication”. Work references still require verification.
Every active Work line is checked, including secondary blockers. A typed blocker
left on Queued, Todo, Backlog or In Progress is reported as an exception and
prevents starting work until explicitly resolved or restored to Waiting For.

Ordinary properties are Name, Area, Priority, Sub-area, Attention, Initiative,
Epic, Parent item, Link, Due Date, Start Date and Next action. The server uses the actual
Notion property type; relation classifications accept canonical page ID arrays.
An unsupported/truncated property fails only the operation that replaces it.
Owner/Area are required on new assignments and waits, while notes, ordinary
edits and corrective closure remain possible on imperfect legacy cards. No
existing unknown or stale worker state is silently repaired. External-worker
support reuses slice 1's Delegated To report and exact native First Mate links.

Answers preserve all other action tags and waits. Multiple tracked open asks
sharing one action tag keep that tag until the last resolved request; tags that
predated those requests remain unless the consumer explicitly resolves them.
An older ask can use its actual Notion paragraph/comment ID as `request_id`.
Optional `legacy_action` explicitly identifies the tag the caller judges resolved;
omitting it preserves every legacy tag. The caller remains responsible for
whether that legacy tag also represents another unresolved ask. `resolve_wait`
must uniquely match the exact current wait text; Tin Star removes just that text.
The original ask and answer remain in history. The UI offers source notes for
selection alongside request ID entry.

Brief and acceptance edits upsert two named paragraphs, preserving other body
content and history. Existing unmanaged prose remains available; older asks
retain their actual source IDs. Read/validate/recheck/write/confirm is one path
for every operation, with a common per-card lock across start and update.
`expected` compares only supplied property values. Replacement body paragraphs
also compare their read-before-write text. Set-valued properties and checkpoint
readback compare meaning, including timezone rendering, rather than ordering or
formatting. Direct Notion edits can still race a multi-request operation.

The following repair rules apply to ordinary updates; [source-bound decision answers](#first-mate-decision-reconciliation) and [review operations](#deployed-feature-review) have their own recovery contracts. Ordinary updates confirm properties and managed sections before writing the history note.
If only the note fails, the same process can repair it once, provided the card's
last-edited time and properties remain unchanged. A changed card returns the
confirmed partial result without another write; review current state and re-issue
with a new operation ID. Definite results that require a fresh attempt set
`requires_new_operation_id`; the UI offers refresh and explicit re-issue solely
from that flag, including on cached results. For source-bound decision answers,
a fresh operation ID still resumes the original immutable intent and its
preconditions; see [decision recovery](#first-mate-decision-reconciliation).
Uncertain saves retain their identity.
Other partial failures also require reconciliation by
the caller. For these other operations, there is no property replay, note-first plan receipt
or automatic restart recovery. A completed operation's note marker prevents duplicate notes.

A receipt in the initial creation body recovers lost create responses, with a tiny durable local
creation latch in `workflow-create-receipts.json` preventing an uncertain POST
from being repeated if the card was renamed or its query receipt is not visible.
That latch is not an offline queue or authoritative card. Reconcile an uncertain
creation through current reads before intentionally creating with a new ID.

Checkpoint prose normalizes line breaks to spaces in history, then validates the
serialized report against the existing [watchdog report requirements](check-in-watchdog.md#notion-closure-and-repair)
before any write. This applies to assessment, evidence, blocker and next action;
invalid reports return `invalid-checkpoint` without saving. Checkpoint timestamps
use the existing America/New_York, 9 AM date-only, DST and board ceiling helpers.
In Progress appointments must be in the future and
under the existing ceiling; Due Date remains a separate delivery deadline. Only
an explicit checkpoint moves Next check-in. Provisional/owner-confirmed status
is recorded in the checkpoint comment; neither ordinary edits nor a webhook
upgrade it. Worker and request history survives completion/parking.

`FirstmateUpdates` joins the existing source-refresh callback, shared targeted
Notion reader, and **existing Ask bearer bridge**. It does not invoke First Mate
source/scripts, dispatch workers, add a scheduler, or create another inbox.
Authenticated operation actors drive self-edit suppression for confirmed writes.
The observer excludes confirmed property, section and note effects. Body blocks
are compared by ID: changed text requires a previously observed block, additions
require a complete prior body observation, and removals require a complete current
body read. Partial reads merge observed blocks into the in-memory baseline;
previously unknown blocks are silently adopted. A changed page revision with no
identified section change carries “card body changed (details unavailable)” instead.
Complete comment reads advance their own baseline even when body content is
partial; positively identified self-comments are retained independently as well.
Matching edit times and property readbacks deduplicate scan notices. Direct
Notion edits carry unknown attribution. Last touched by never suppresses them.
In the regular scan, a Firstmate-owned Queued card gets one pickup per
observed outstanding assignment. Leaving that assignment
clears its latch, so a later requeue is actionable. Active In Progress/Waiting For
changes become contextual updates. Nearby changes by one actor coalesce for ten
seconds in batches of up to twenty cards. An offered notice retains its inbox
request ID, and failed wakes retry that same note. A pickup that is no longer
eligible is removed from a pending batch; remaining items retain that identity.

The regular safety scan queries Owner Firstmate and Queued/In Progress/Waiting For,
roughly once per minute on the existing callback. It does not require historical
coverage or body reads. Changed active cards fetch bounded shared details on
demand for available comments/authors and body section changes. Property/body
diff baselines stay in memory; persisted state contains assignment latches,
edit times, minimal deduplication and pending inbox notices, not a board mirror.
Delivered notice payloads are discarded. After restart, unavailable prior diffs
are disclosed with current context; no perfect historical replay is promised.
Comment-only edits are checked without body reads on a rotating batch of four
active Firstmate cards per minute, covering a stable set of N cards within
ceil(N/4) sweeps. Targeted `search_work`/`get_work` reads with `refresh: true`
check comments immediately for the requested active cards; a forced feed sweep
checks all active cards. Scene refreshes, including the toolbar refresh, read
source properties without waiting for per-card comment checks. These reads share the
comment cache and API limiter. New comment IDs, including author, enter the
existing coalesced update and retry path even when page revisions are unchanged. Failed or
partial source reads retain prior assignment state and never imply deletion.
The existing periodic sweep rechecks the exact card and persists ready bridge
offers; source failure retains the notice for revalidation on the next sweep.
A stale pickup is withdrawn on the next sweep. Bridge GETs read persisted
offers and receipts without waiting for an in-flight sweep. For the live check
on automatic Jira pickup offers, see [prioritized follow-ons](jira-work.md#prioritized-follow-ons).
The ten-second coalescing window is a minimum; delivery becomes available when
the next periodic sweep reserves the notice. Restarts retain reserved IDs and
bodies; older stores without reservations wait for the next sweep.
Delivery state `offered` means the sweep reserved a notice for bridge pickup;
`confirmed` requires an announced saved-note receipt.
Preview delivery follows the watchdog's existing disabled-by-default settings.

The watchdog's census, exact verification and context use the same reader/cache
and limiter. Its inbox request now directs consumer writes to `update_work` kind
checkpoint, including its original request ID. Its mechanical appointments,
bounded request/follow-up behavior and unknown-source semantics remain unchanged;
the meaning-based readback fix from https://github.com/except-pass/tinstar/pull/354
is retained. The watchdog itself still makes no autonomous Notion judgments or
writes and does not treat an ordinary reply/status change as a checkpoint.

Slice 2 catalog: added `create_work`, `update_work`; changed
`get_workflow_rules` to expose enforced remaining-operation rules. Existing
`start_work`, `search_work` and `get_work` signatures remain compatible in shared
workflow mode. See the [MCP schemas](reconciliation-mcp.md) for Jira work mode. Inspector
card context now includes comments. Both new tools traverse the existing
single authenticated tunnel with the same network/credential boundary. After
deploy, Firstmate must tell the owner to refresh the ChatGPT connector catalog.

Retained at slice 2 delivery (see Slice 3 below): the Mac Notion poller and PM Bot monitors/listeners,
consumer reporting/judgment, shared computed decision/Needs Will PR view and
staged writer/poller retirement. No paused routine is restarted. The new feed's
live deployment and poller cutover must be coordinated by Firstmate to avoid
duplicate pickup during the staged transition. This slice does not grant merge,
deploy, shell, worker-lifecycle or production authority.

## Slice 3: shared operational views and normal use

`get_work_views({})` reads the same projection as Decisions and its ready
request navigation. It requires no open UI, window ID or inherited browser
filter. Its `needsWill` list joins current explicit card asks (Will action, a recorded open question for Will, or a named wait on Will)
and exact owner-routed worker requests with the existing PR Operations inventory,
Releases associations and head/check/mergeability reader. Green PRs without a
published owner request are evidence, not an invented merge ask. To request the
owner's merge, record the ask through `request_decision` with the Merge action or
an existing owner-routed worker request and the canonical PR link. No merge,
deploy or dispatch action is exposed by this read.

For native Jira, see [Jira requests in the queue](reconciliation-queue.md#source-limits-and-prerequisites)
for the source questions, options and continuation state included in this view.

Answered tracked requests are omitted from request-history evidence. Historical
answers never resolve a current action tag: a later explicit ask remains listed
even when its relationship to an earlier request is unknown. Only the explicitly
resolved ask is cleared; unrelated action tags and waits survive.
An owner name alone is insufficient; a current action tag without a concrete next
action remains a request needing readiness verification. Unavailable/partial history
retains current explicit property asks for verification instead of inventing an
answer. The old general queue remains work context for prerequisites and source
requests; it is not a second Needs Will digest. Existing Ask threads and Decisions
selection/focus/flash retain their identities and presentation behavior.

Each projected item includes `requests`, `requestSince`, `ageBasis` and associated
`pulls` with head-bound readiness. `requestSince` is the oldest **observed open
request** timestamp from workflow history, or null. `ageBasis` is
`request-history` or `unknown`. Card Last edited and PR Updated are never request,
completion or decision age. PR creation is labelled separately. GitHub source
coverage remains explicit; unavailable inventory never erases an explicit ask.
A changed inventory head cannot inherit passing checks for another head.

`operationalExceptions` includes the [worker lifecycle exceptions](../notion-worker-links.md#spawn-card-and-backlog-closure-exceptions),
which can have a null `cardId` and identify the worker by `executionId`.
Waiting For cards carrying the [Jira tend validation label](jira-work.md#deterministic-jira-tend-filter-and-handler)
appear with their card ID, title, `missing_unblock_condition` state and a plain reason.
Desk shows **Missing Unblocks When** under **Waiting For**.

Card execution warnings cover observed In Progress cards.
Exact native declarations reuse the existing home/task/generation references;
current external reports retain their consumer provenance. Each linked source
uses its published expiry (file snapshots already allow five minutes, including
slow publication; local collection uses its existing shorter window). A linked
worker with a [qualifying declared pause](#start-contract-and-enforced-rules)
counts as staffed. Complete fresh source evidence of no staffed linked worker
produces `no-running-worker`. Stale, missing, partial, conflicting or unknown
execution evidence produces `unknown`. An unrelated stale home cannot certify absence or hide a positively
observed running worker. Blank/unreadable links stay unknown. These observations
never change status, invent worker links or prevent corrective edits. They are
not business-progress or completion judgments, and no new watchdog is introduced.

The queue endpoint retains GET and allowed-Origin checks; its bounded reconciliation
side effects follow [First Mate decision reconciliation](#first-mate-decision-reconciliation). Card asks
remain visible without owner authorization, with “PR details require owner
authorization” placeholders instead of PR inventory metadata. PR inventory and
readiness are collected only after the same check as `/api/pulls`: a loopback
proxy peer (`::1` or `127.*`, including IPv4-mapped addresses) and a trusted
`Tailscale-User-Login` matching `ask.ownerLogins`. `X-Tinstar-UI`, loopback alone,
tailnet origin, caller IDs and install tokens do not grant owner authority.
Agents use authenticated `get_work_views` under the existing tunnel boundary;
MCP work-view callers receive the same placeholders, pending a separate owner
decision on PR-read authorization. There are no new permission settings.

Views reuse the shared property reader, source caches/expiry, PR inventory and
readiness caches, and comment reader/Notion limiter. No body reads are added to
property scans. The demand-driven view inspects comments for at most twenty
candidate cards, four at once; it explicitly discloses unavailable/uninspected
history. Exact `get_work` reads provide further context. Shared cached source
reads coalesce; there is no new timer, board mirror, ledger or replay/retry queue.
Confirmed/partial human saves promptly refresh the local shared request view;
external writes appear through the existing polling/cache refresh. Failed reads
retain last-known data and visible source warnings.

Inspector checkpoints include the original watchdog request ID and optional
blocker/owner context, so human responses can close the same request without
Notion. Until the human edits the ID, its displayed default follows the current
card watchdog indicator on refresh, including newly created or replacement
requests. Explicit edits remain intact. Submission and retry intent use that
same displayed ID; ordinary changed inputs receive a new operation ID. A
source-bound proposal with a durable answer intent rejects changed answer/effects,
even under a new operation ID or actor. Answer selection
omits known answered requests while retaining legacy source IDs and explicit ID entry. Create/edit/assign,
start (native or external), checkpoint/wait, request/answer, complete and park
continue to use the shared backend operations described above. State changes,
errors, partial-save/readback and selective cleanup are shared with MCP.

`get_workflow_rules` now returns `tinstar.workflow.s4`: enforced responsibilities,
operation/decision signatures, exact worker provenance, Eastern checkpoint
ceiling/date-only semantics, confirmation, partial repair, source-unknown behavior
and retirement ownership. Clawson and any other authenticated consumer can read
these rules without permissions on separate Notion rules pages. MCP tool schemas
remain the complete input contract. No consumer-specific adapter is required;
after downtime, read current assigned cards and reconcile their current state.

### Cutover ownership and staged retirement

| Responsibility | Current Tin Star implementation | Owner action / retained dependency |
| --- | --- | --- |
| Queued Firstmate pickup and active-card updates | `FirstmateUpdates`, targeted shared reads, authenticated actor suppression, existing Ask bearer bridge/inbox | Firstmate validates live delivery, then retires its Mac poller as below. Tin Star never dispatches workers. |
| Mechanical appointments and bounded follow-up | Existing `CheckInWatchdog`, shared reader, `update_work` checkpoint contract | Keep this watchdog and its original request IDs/idempotency/unknown behavior. Do not add another appointment monitor. |
| Operational warnings and Needs Will/PR evidence | `ReconciliationSources.queue`, `needsWill`, `executionWarnings`, existing PR Operations/Releases readers and associations; `get_work_views` | Consumers read this one projection. Do not independently rebuild an authoritative digest from Notion plus GitHub. |
| Consumer reasoning, digests, agendas and roadmap writing | PM Bot / each consumer | Retain human judgment/report generation. PM Bot owner pauses only duplicate Notion polling/listening/stranded/Needs Will collection when the shared projection is verified. Never restart an already paused routine. |
| Worker creation, routing, supervision | First Mate | Retained unchanged; Tin Star reads exact published references and sends context through the existing inbox. |
| Normal workflow writes | `WorkflowOperations` via UI/MCP; authenticated actor/readback | Consumers migrate normal writes to these tools before removing their old direct Notion writer. Direct human Notion editing remains an escape hatch. |

This branch changes Tin Star only. No First Mate source/script, Mac poller,
PM Bot schedule, MCP service or deployed configuration is modified. No external
mechanism is claimed retired by this code change. The existing Mac poller
`~/.local/bin/fm-notion-poller.py` remains a cutover dependency until its owner
confirms replacement behavior on the guarded deployed release.

Firstmate's exact cutover sequence:

1. Merge and perform the existing guarded deployment under existing permissions;
   read back the deployed head and MCP catalog. Have the owner refresh the
   ChatGPT connector so `get_work_views` and the updated rules are discoverable.
2. With authorized disposable work, record a Queued Firstmate assignment; verify
   one pickup in First Mate's **existing** inbox. Re-observe it without duplicate
   dispatch, leave/requeue it, and verify a legitimate new pickup. Change an
   active card as another actor and verify a contextual coalesced update; verify
   Firstmate's confirmed self-edit produces no wake. Read a checkpoint response
   with its original watchdog request ID. Preserve unknown source behavior.
3. The parent on the Mac records the current launch mechanism and its prior
   enabled state, stops/disables only the job invoking
   `~/.local/bin/fm-notion-poller.py` through that mechanism, and records the stop
   and subsequent Tin Star pickup/update readback. Do not delete or edit First
   Mate scripts. If this mechanism is launchd, the owner uses `launchctl bootout
   gui/$(id -u) <the actual poller plist>`; obtain the actual installed plist from
   the job owner rather than guessing a service label. No Tin Star worker runs
   this operator command. Re-enable that previously enabled job only as an
   explicit rollback after disabling duplicate Tin Star delivery.
4. PM Bot's owner records the names and prior enabled/paused state of its
   duplicate monitors/listeners, pauses those exact routines through their
   existing scheduler, and switches their reads/writes to `get_work_views`,
   `search_work`/`get_work` and the shared mutation tools. Retain digest/agenda/
   roadmap judgment. The PM Bot job names/scheduler are owner-supplied deployment
   prerequisites, not guessed configuration or a reason to restart paused jobs.
5. Record the release/head, inbox evidence, disabled job identities, shared-view
   readback, connector refresh and any genuinely retained dependency on the work
   card. Remove redundant direct writers only after each consumer's replacement
   journey works. No guaranteed event replay, central completion tracking or new
   event service is part of this migration.

Reused: shared reader/cache/limiter, workflow writer, external-worker representation,
First Mate inbox notices, watchdog, PR Operations inventory/readiness and Releases
associations, compact Inspector and Decisions/Discuss. Removed from Tin Star: no
still-needed mechanism; the standalone duplicated Needs Will computation is
avoided by using one projection. Retained: consumer judgment, First Mate worker
management, security boundaries, and owner-operated poller/monitor cutover until
live validation. Deferred to those owners: production deployment, real-card/inbox
acceptance, connector refresh, disabling external jobs and consumer writer migration.

Slice 3 MCP catalog: added **`get_work_views`**; changed **`get_workflow_rules`**
(output now documents the complete enforced workflow). Existing mutation/read and
explicit-window presentation signatures remain compatible. After deployment the
owner refreshes the ChatGPT connector catalog. Queue PR details use the existing
PR Operations owner check described above; other readers retain asks with
authorization placeholders.


Needs Will uses current active Releases/PR Operations associations independently
of the open-only PR list. For an associated PR absent from a repository inventory
reported fresh and complete **within a scope covering that identity**, only its
merge ask is suppressed. `all-open` covers every PR in that repository;
`authored-or-associated` supports an absence conclusion only for an identity
explicitly included by the active associations. Unknown scope is not absence.
A Link/Evidence-only identity outside the declared scope stays listed as
**PR state unverified**, including an unknown readiness entry without a new lookup. Other decisions,
elevated actions and waits on Will remain. Partial, stale, unavailable or missing
repository coverage retains the merge ask as **PR state unverified**, not as a
verified wait for merge. Non-owner HTTP and MCP callers still receive owner
authorization placeholders; they cannot infer private inventory state.

This coverage rule infers only “not open”; it does not distinguish merged from
closed or establish delivery/completion. It adds no per-PR requests, history scans,
stores or replay. Association ambiguity, multiple linked PRs and unavailable
association coverage may require owner verification; cleanup beyond this rule is
an accepted limitation, without suppressing unrelated asks or exposing PR data.

## First Mate decision reconciliation

Publish a First Mate proposal with `update_work(kind: "request_decision")` and
`source_request: {home, taskId, kind: "hold" | "decision", id}`. The source must
be fresh and owner-actionable. An explicit source card reference is authoritative.
Without one, Tin Star searches the configured board's current cards for exactly
one validated `First Mate tasks` (`tinstar.fm-links.v1`) declaration containing
the source's exact `fm_home` + `task_id`. This lookup is read-only and needs no
First Mate code change. Zero or multiple matches refuse binding and name the
searched identity; stale/partial card or source coverage and unreadable link
records remain unknown, never evidence of no match. An invalid record is a
non-match when its fully read rich-text property is within the parsing size limit,
its raw JSON parses without duplicate object keys, and it contains a `tasks`
array whose entries all have readable `fm_home` and `task_id` strings, with none
naming the requested pair. Otherwise, including when an entry names the requested
pair, it stays unknown. A match still requires the fully valid declaration.
Blank properties retain their existing unlinked meaning. The same lookup supplies Decisions context
and is checked again before answering or delivering a recorded answer. The
published Notion request retains the exact identity, question and task generation;
a card ID, title or bare decision key never substitutes for request identity.

Answer that proposal with the existing `answer_decision` operation. UI and MCP
use the same function. Before recording a new source-bound answer or changing
properties, the shared writer verifies the exact source is still open and bound
to this card, with the published question and generation unchanged. Typed
proposals must also be current under the [shared resolver](#decisions-workbench-proposals).
This applies to MCP answers, UI choices and direct-answer recovery without an
existing recorded intent. Source approvals leave implementation queued; starting or
completing implementation is a separate workflow operation. Only the selected
request's action and caller-specified exact wait are removed. Other asks survive.
The first durable answer intent is recorded in Notion before property writes.
It fixes the proposal's answer, source binding and effects. Identical retries,
including another actor or operation ID, resume that original operation against
its original preconditions after restart; conflicting answer/effects are rejected.
A new operation ID cannot supersede the recorded intent or bypass its checks.

If concurrent edits invalidate those preconditions, recovery preserves the edits
and reports the conflict without replaying the remaining changes. Refresh the
exact card with `get_work({card_id, refresh: true})` and inspect its current
properties and Notion proposal, intent and answer history to verify which steps
saved and which fields conflict. Through the existing card/workflow paths,
reconcile those fields explicitly only after verifying the intended state; do not
remove unrelated asks or waits to force a retry. Recovery can proceed when the
checked fields match their original values or the original operation's intended
values. If that cannot be established safely, leave the answer pending for
verification. Keep the original intent and history; refresh retries the same
scoped reconciliation rather than creating a replacement answer.

The existing fleet outbox delivers the exact answer to that source. Its stable
request ID is scoped to the source and immutable proposal answer, so retries and
different consumers converge on one delivery. A saved message or acknowledged
receipt alone does not resolve Decisions: the acknowledgment and fresh, complete
source closure must both be observed, then confirmed in Notion. Until then the
shared projection reports **Decision recorded · First Mate not yet updated**.
Finalization of an already-recorded answer uses its own durable binding, even if
a newer proposal supersedes it or its source has closed. Currentness gates new
answers, not delivery, acknowledgment, closure or recovery of recorded answers.
There is no independent poller or request store.

Queue refresh inspects at most 20 linked candidate/outstanding-delivery cards, with coalesced 30-second reconciliation reads.
A fresh board census is loaded only when an answered request without an explicit
source card reference needs binding validation, and is shared within that pass;
`get_work({card_id, refresh: true})` reconciles one exact card. A direct Notion
answer can use the same published proposal and this format:

```text
Tin Star answer: "the-published-proposal-id"
Answer: R3
Next owner: Firstmate
Next status: Queued
Resolved wait: exact single wait entry
```

Start the note with `Tin Star answer:` as shown. `Answer:` may contain multiple
lines. End with consecutive `Next owner:` and `Next status:` lines, optionally
followed by `Resolved wait:` with one exact wait entry; omit that final line to
preserve waits. Control-looking lines inside the answer remain prose; only the
terminal footer supplies the transition and wait. For workflow-generated answers,
the persisted structured answer data owns the proposal identity and answer.

Refresh records the scoped effects through the same workflow operation and
retries delivery. A general approval comment, missing binding, contradictory
answers, changed source question/generation or ambiguous card linkage requires
verification; it never answers a similarly named request. Notion status edits
and navigation do not acknowledge First Mate requests.

Preparation binds to the published request and checks structured answer history
and material source dependencies separately. Ordinary card comments, including
check-ins and `OWNER DECISION` prose, leave the request and its preparation
revision intact. Use the structured answer format above or record the answer
through the Desk or `answer_decision` to close the matching request.

Run `npx tsx scripts/decision-owner-answer-sweep.ts [--config-home DIR]` to
inventory current open Notion requests followed by a comment with a recognized
`OWNER DECISION` heading. The read-only report matches headings and timestamps,
without verifying authorship or request intent. It reports card, request and
comment IDs and exits with status 1 when coverage is incomplete.

For an older approval such as the already-approved R3 request, use
`answer_decision` with `request_id` set to the exact existing proposal/approval
comment or paragraph ID, `source_request` set to the exact originating request,
`answer` set to the already-recorded answer, and the existing queued next state.
This binds and reconciles the old approval without creating another Will request
or asking the owner to choose again. Omit `legacy_action` and `resolve_wait` when
those asks were already removed; never clear an unrelated remaining action.

Published decisions may include optional `options: [{id, label}]` on `update_work` `request_decision` (one to five unique stable IDs and plain-text labels). First Mate can publish these alongside the exact `source_request`. Decisions renders those choices in its existing detail. A click calls the same `answer_decision` operation as MCP, with the proposal `request_id`, selected `option_id`, exact label as `answer`, and Firstmate / Queued. The server checks the option against the durable proposal; the one status line reflects reconciliation, and a click does not dismiss the request. MCP may include `option_id` together with the owner's verbatim free-text `answer`, including qualifications; only membership of the option ID is validated, with no label-equality requirement. Proposals without options retain their existing behavior.

### Deferred decision cards

When the source observation shows a card in Todo, Backlog, Archived or Done,
or marks it archived or trashed, the card is excluded from preparation, new
packet publication, review offers, claims and Waiting on you reminders.
Needs Will omits items whose linked cards are all known to be deferred.
Returning a card with an open request to an active status lets the request
qualify again under the usual eligibility checks.

### Decisions workbench proposals

First Mate can add `proposal` to the existing `request_decision` publication. It
uses `schema: "tinstar.decision-proposal.v1"`, a stable `proposal_id`, the exact
queue `request_key`, optional canonical `card_id`, `question`, `rationale`,
`recommended_action_id`, `actions: [{id,label,instruction,merge?}]`, HTTPS
`references: [{label,url}]`, `source: {kind:"firstmate-request",id,revision}`,
`published_at` and `supersedes` (null or the prior proposal ID). Use the existing
`source_request` binding; the source ID identifies that request. Actions use the
existing Ask action validation. Publication rejects a `request_key` that differs
from the canonical queue request bound by `source_request`. That exact key is
recorded with the publication and used for later admission, preserving history
after source closure without admitting proposals from another request on the
same card. A revision is a new publication with a new
`request_id` and proposal ID; it supersedes the prior proposal for that exact ask.
For the same open request, typed Ask and work publications are resolved together.
Any proposal named by another publication’s `supersedes` is history; the newest
remaining publication wins, even when intermediate revisions are absent or
publications are unrelated. Ties use, in order, the lexicographically greatest
proposal ID, source kind (`ask-reply` wins over `firstmate-request`), source ID
and source revision, independent of input order. Legacy rows without typed
proposals are metadata.
Legacy options and freeform text retain their existing behavior.

Ask replies may carry the same `decision_proposal` object with
`source.kind: "ask-reply"` and `source.id` equal to their existing request/answer
ID. Ask's selection input remains `{answer_id,action_id,client_key}`. Publications
in work history resolve to a durable source-derived answer ID. At selection time
the shared selection writer forces a fresh, non-cached source read and verifies
current queue membership, exact source binding/generation, proposal revision,
freshness and owner authorization before recording any new choice. It imports
the publication into the same request's Ask thread and records the ordinary
idempotent selection.
Importing a publication never invents an owner message or sends it to First Mate.
For ordinary actions, the selection is the only new outbound turn. Merge actions
use the [Clawson handoff](../pr-actions.md#send-selected-prs-to-clawson-for-admin-merge)
and retain its receipt on the selection instead. Unknown delivery retains its key;
retrying or choosing from a second device converges on the original selection.
No choice marks a card Done, changes its owner/status, or dismisses the queue.

The [Decisions workbench](reconciliation-queue.md#decisions-tab) owns presentation,
Discussion and return navigation. The queue projects the authoritative current
answer ID across configured owners while keeping other owners’ private Ask
content out of the response. Incomplete publication history retains last-known
proposals as disabled evidence until a complete refresh. Resolving a contextual
Ask scopes the existing queue projection to that request so unrelated card
histories do not delay the turn.

Refresh the MCP connector's tool catalog to discover the optional
`request_decision.proposal` field.

## One-call approved implementation handoffs

`submit_handoff` extends the same authenticated MCP facade and
`WorkflowOperations`. It records caller-authored requirements; it does not
design, summarize, dispatch workers or grant operational authority. Existing
create/update/start tools and their retry rules remain compatible.

Required input:

```json
{
  "submission_id": "caller-generated-stable-approval-id",
  "target": { "external_ref": "source-system:approved-design:123" },
  "title": "Implement the approved design",
  "owner": "Firstmate",
  "area": "Engineering",
  "objective": "A readable executive brief",
  "spec_markdown": "The ENTIRE approved implementation specification",
  "acceptance_criteria": ["Explicit measurable acceptance"],
  "decisions": ["Approved decisions, or an explicit empty array"],
  "forbidden_approaches": ["Binding constraints, or an explicit empty array"],
  "references": [{ "url": "https://durable.example/design.png", "description": "Approved design", "durable": true }]
}
```

Use `target: {card_id: "<canonical card ID>"}` for an existing card. Jira work
mode requires a Jira ID for an explicit target. Shared workflow mode also
accepts a Notion ID for a card on the configured board. See the
[pilot mapping](jira-adapter.md#field-mapping) and
[native Jira ID format](jira-work.md#mcp-calls). A fresh `target.external_ref`
creates a ticket in the configured native Jira work project. The target
deployment uses TSW. Durable receipts bind retries to the same card, including
Notion cards from pre-cutover handoffs. `target.candidate_ids` accepts Notion
and pilot Jira IDs. Even one candidate requires an explicit target. The
`needs-target` result lists candidates without overwriting or creating.
Titles never determine identity.

Optional fields include `initiative`, `epic`, `priority`, `parent_card_id`,
`source_conversation`, and `ui_prototype`. Initiative/Epic retain existing text or
relation-ID semantics on Notion and pilot Jira. On native Jira, declared
classification is retained in the contract, and title edits update the issue's
Summary. Every UI handoff must supply its approved durable
`ui_prototype`; the saved contract explicitly requires comparison of a real
first-pass implementation screenshot with it before claiming done. References
are caller-declared durable HTTP links, recorded verbatim. Linked media is not
downloaded or independently verified: the response states this limitation. Do
not label temporary/unsaved media durable; replace it with a durable reference
before submission.

Include [design context](../../src/shared/fixtures/designContext.v1.json) in the
same scope approval. Record the initiative and epic, background, broader
objective, problem, design intent, rationale and each design reference with its
version. Use an empty reference list when none apply. The optional
`design_context` section uses `tinstar.design-context.v1` and rejects unknown
fields, including those inside parents, references and amendments. The contract takes
the criteria and plan from the rest of the handoff.

For a revision, submit the complete updated handoff with `revision_id` and the
current `expected_contract_hash`. In the example, merge the remaining fields of
`revision` into `handoff.design_context`. Set `original_design_intent` to the
wording approved for that revision. Its `amendment` records the author, date,
reason, approval source, summary and affected IDs. The [review packet](review-packet.md#design-history)
keeps the first wording and each subsequent change. For paged contract reads,
retain `design_context` from the first page (`offset: 0`). Later pages omit it.

To agree on proof before work starts, include an optional `verification_plan`
alongside `acceptance_criteria`. Approve it with the scope in the same handoff.
This requires no separate owner approval and leaves final review open.
Use the [worked handoff](../../src/server/reconciliation/__tests__/verificationPlan.test.ts)
and [input schema](../../src/shared/workflow.ts) to specify what the worker
must demonstrate, where to post proof, who checks it independently, what only
the owner can judge and which release checks remain. A card can combine methods.

Keep each criterion's unique ID across revisions. Changing a criterion makes
its earlier evidence stale. Changing shared setup affects every criterion.
Contract readback includes the plan when present. IDs listed in an amendment's
`criteria_affected` also invalidate earlier proof, even without a plan.
`changed_criterion_ids` lists changes in the requested revision.
`criterion_changed_at` gives each affected ID's latest known revision completion
time across readable history, or `null` if that timestamp is unavailable.
Older handoffs need no migration.
See [review packets](review-packet.md#inspect-the-jira-review-queue) for how
Inspector matches proof to criteria.

A new handoff ticket starts in Backlog. The handoff verifies the contract
before requesting its default transition to Queued. Existing cards retain Owner,
Status, worker links, asks, waits and checkpoints by default. Handoff edits check
captured preconditions for title and, on Notion and pilot Jira, for area and
classification properties.
Reassignment/reopening requires a separate explicit `assignment` object with
`owner`, `status` (Queued/Todo/Backlog), `expected_owner`, and `expected_status`.
An In Progress amendment is a contextual bridge update, never another pickup.
Assignment outcomes report the current read-back Owner/Status, whether assignment
was requested, and how to request it explicitly when fields were preserved.
`pickup_offered` distinguishes a bridge pickup offer from a contextual notice;
null means pickup evidence is unavailable, including older delivery receipts
that did not retain the notice kind. Delivery never confirms worker acceptance.

In Notion, the executive brief is inserted at the top without deleting existing
content. Jira stores contract sections in issue attachments. See the
[pilot mapping](jira-adapter.md#field-mapping) for its storage details.
Contract sections hold immutable version manifests, ordered raw-text chunks
and a completion marker. Markdown, Unicode,
tables, code fences, acceptance, decisions, constraints and references are retained
without normalization or truncation. Each version records the input identity,
SHA-256, UTF-16 length, UTF-8 byte length, exact source-spec offset/length and
previous hash. The whole reconstructed contract is compared before the completion
marker or assignment is confirmed. Previous versions remain readable.
Ordinary progress notes remain outside the approved contract.

The contract bound is 1,500,000 UTF-8 bytes. Chunks are at most 8,000 UTF-16
code units without dividing Unicode code points. Notion rich-text elements use
at most 2,000 code units and append batches at most 20 blocks to stay below the
[Notion request limits](https://developers.notion.com/reference/request-limits).
The brief uses [Notion's insert-at-start position](https://developers.notion.com/reference/patch-block-children#controlling-insert-position).
Notion requests follow the [shared pacing policy](#read-contracts).
Both MCP transport request bounds are 2 MiB so large contracts can traverse the same
tunnel. Oversize input fails explicitly; nothing is condensed to fit.

Routine `get_work` still reads bounded/redacted context and explicitly says the
full contract was not requested. It never loads contract bodies for board sweeps.
Retrieve exact approved text on demand:

```json
{
  "card_id": "<canonical ID>",
  "details": false,
  "implementation_contract": { "revision": "<spec_version>", "offset": 0, "limit": 10 }
}
```

Follow `next_offset` until null. Concatenate `chunks[].text` by index, verify
`manifest.hash`, `length`, `bytes` and `version`, and recover the original
`spec_markdown` with `spec_offset`/`spec_length`. This explicitly requested
authenticated reader preserves exact source text, including strings the routine
prose preview redacts. `complete_response` is false for a partial response;
`verified` refers to the full stored contract, never just the page returned.
Omit revision for the latest completed version; the returned version must be
used on subsequent pages. Incomplete/malformed/unavailable content reports a
specific failure and never claims completeness.

Results separate `record` (created/updated/already-recorded, canonical ID/URL,
current verified fields, spec version/hash and full-spec readback), `assignment`
(current Owner/Status), `delivery` (unknown/offered/confirmed inbox evidence),
`execution` (Queued, fresh tracked native worker with active execution, or
unknown), and `recovery`.
An inbox receipt proves notification delivery only. It never proves acceptance,
worker dispatch or In Progress. Native Jira handoffs report delivery as unknown
and leave pickup to the Jira workflow. Missing/stale execution stays unknown.

The existing creation receipt file also holds submission hashes, target IDs,
captured preconditions, step flags and uncertain batch hashes, not authoritative
specification text or an offline task queue. A changed payload conflicts while
the submission/revision receipt exists.

If [Jira refuses creation](jira-work.md#jira-write-refusals-and-retries), check
`recovery.message`, correct the input and resubmit with the same caller,
`submission_id` and `target.external_ref`. For a confirmed refusal recorded by
an older version, use a new `submission_id` for the corrected payload and keep
the external reference. A `not-saved` result alone does not establish refusal.
If creation is uncertain, retry only the identical submission.

Once the card is known, a same-ID retry reads the authoritative provider
first, verifies saved chunks and continues with batches clear for dispatch. The
latch is written before each append or history operation to prevent duplicate
writes after a lost response or restart. An uncertain append or comment POST is never replayed.
Partial results identify the canonical card, verified/missing chunk indices and
section IDs, pending batch hashes or history operation ID. If an uncertain
batch remains incomplete, inspect the issue attachments or Notion blocks and
history, then explicitly correct the missing content before retrying the
identical submission. Keep the original IDs to preserve recovery. A definite
Notion rejection can be retried after its Retry-After. For Jira attachments, a
failed preflight or a definite upload rejection clears the batch latch. An
HTTP 408 upload response leaves the batch uncertain.

After guarded deployment, verify the deployed commit and authenticated catalog,
then ask the owner to refresh the ChatGPT connector catalog once.
Firstmate must run the authorized disposable-card proof through that connected
ChatGPT tool, inspect exact Jira attachment readback and one real pickup/canonical
worker link in Tin Star, and put the evidence on card
`41450ce6d42281028a15d04e769f3f3e`. Fixture tests prove the protocol only; they do
not complete this live acceptance. Keep the parent shared-workflow cutover
dependency explicit and do not activate another pickup mechanism or real inbox
delivery from a preview.

## Deployed feature review

`get_work_views.reviews` is a separate projection from `needsWill`/Decisions.
The MCP list and the Review Ready drawer include native Jira work cards on the
configured work board with status `Ready for Review`. Cards using the shared review
workflow appear with status `Ready for Review` or `In review`. Each card appears
once by canonical card ID, regardless of assignee, action tags, waits or worker
holds. PR reviews remain separate. Partial or stale reads can retain known cards
with a coverage warning. The Review Ready button opens the existing context
panel, including its mobile drawer and keyboard controls.

The drawer reads `GET /api/reconciliation/queue?view=reviews` and requires owner
authorization to show native Jira cards. **Open card** takes you to Jira for
their review evidence and follow-up. Cards using the shared review workflow offer
approval and change requests in the drawer, with cached comment evidence when
available and **Load current review evidence** to retrieve exact history on demand.
The drawer skips operational recovery, PR readiness, remote fleet snapshot reads
and network comment reads on its initial display path.
Local pending-write and handoff warnings remain visible. Initial or failed source
reads show unknown coverage and an unknown count, never an empty all-clear. The
full queue and normal refresh retain operational reconciliation.

Linked PR actions with unknown status are suppressed using explicit associations
from the shared Releases projection or completed local review receipts, as well
as available submission evidence. Genuine open PR review actions remain visible.
Fleet association reads refresh in the background; incomplete or stale association
coverage has its own warning and does not delay canonical card rows.

While a card remains in the drawer, feedback, remaining scope and the completion
checkbox survive evidence arrival, cache expiry and unrelated card edits. A known
change of deliverable or deployed SHA clears the draft; drafts never transfer
between canonical cards.

The shared UI/MCP `update_work` path supports:

- `submit_for_review`: canonical `card_id`, `operation_id`, and `review` containing
  `submission_key`, `deliverable_id`, `summary`, `pulls: [{url,head}]`,
  `deployment_id` (`floor:<deployed SHA>`), `deployed_sha`, `live_url`,
  `instructions`, `remaining_scope`, and `proof`. UI proof requires
  `{kind:"ui",tested_sha,passed:true,receipt,screenshots:[...]}`; non-UI proof uses
  `{kind:"non-ui",tested_sha,passed:true,receipt,alternative}`. Proof is the
  submitting operator's explicit live test evidence, never inferred from CI or
  generic Ask/MCP smoke. The server checks its SHA against a guarded deployment
  and smoke receipt and verifies each PR/head and canonical card association.
- `accept_review` and `request_review_changes`: canonical `card_id`,
  `operation_id`, `submission_key`, `feedback`, `remaining_scope`, and
  `scope_complete` (false unless explicitly attested). Acceptance records Will's
  explicit acceptance and the recorder's caller label. See
  [owner-only review acceptance](jira-work.md#owner-only-review-acceptance)
  for the MCP restriction and browser route. Only attested full scope
  with no current wait or unfinished child and complete child relations becomes Done.
  Pending acceptance rechecks current waits, child relations and child statuses
  before applying the retained transition, including after restart. Otherwise the card
  stays open with Firstmate. Request changes records feedback and queues it for
  Firstmate; worker dispatch remains Firstmate's responsibility.

Legacy review-status cards remain visible and actionable without inventing a
new deployment receipt. Their response key binds the canonical card and its
observed revision; the owner must inspect the linked card/evidence before
accepting. Child acceptance changes only the child, preserving its parent's
provisioning and other unfinished scope.

A review property transition patches Owner/Status together. Its evidence comment
is a separate confirmed step, so results explicitly report `saved`, `not-saved`
or `partially-saved` with exact saved fields. Canonical submission identity is
card + deliverable + deployed SHA. Different operation IDs, process restart and
repeated deployment cannot republish the same completed submission or reset
existing In review feedback. The submission key and review response remain in
canonical Notion history. The existing `workflow-create-receipts.json` retains
pending review recovery, and normal work-view refresh reconciles bounded pending
operations against actual page/comment state before writing again.

If a comment response is lost, its marker is looked up before retry. An absent
marker after an ambiguous request is not permission to post another comment.
The operation remains partial and visible in `reviewRecoveries`. After an
operator confirms the original comment is absent in Notion, the same operation
may include `retry_missing_note: {confirmed_absent:true, reason:"..."}`. This
recovery reason is saved in its existing receipt before retry. A definite 4xx
rejection can retry after a fresh read. Newer unrelated property edits are
preserved; the source must be reconciled explicitly rather than replaying the
original transition over them.


Source failures in `update_work` identify the stage (canonical card, comments,
publication history, planning, properties or receipt) and the actual redacted
exception/HTTP cause, also recorded with a server-side stack. A failed read is
separate from a rejected or unconfirmed write. Transient Notion GET failures can
retry within a twenty-second budget that starts at the first send when no
caller deadline is supplied. POST/PATCH operations are never retried
automatically. A transient comment-read outage can recover before a mutation.
Persistent permissions, pagination and data failures stay explicit and cannot
be mistaken for empty history.
