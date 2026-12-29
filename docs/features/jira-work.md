# Jira work through Tin Star MCP

Jira owns the ticket, its current status, and its history. Configure the same Tin Star MCP endpoint in ChatGPT and First Mate. The Jira credential stays in Tin Star. Humans can edit tickets in Jira. Keep GitHub PR URLs and First Mate execution references in the native description or comments.

## Jira provisioning

Start with an empty private team-managed project. Set its access in Jira and verify the intended membership before creating tickets. Confirm which default statuses belong to this project before preparing workflow payloads. [Jira space access](https://support.atlassian.com/jira-software-cloud/docs/manage-how-people-access-your-team-managed-project/) · [Team-managed REST privacy limitation](https://jira.atlassian.com/browse/JRACLOUD-83174)

Create missing project-owned statuses with `POST /rest/api/3/statuses` and explicit `PROJECT` scope. Confirm each status by ID and scope. Build a workflow from those project-owned definitions and validate it with `POST /rest/api/3/workflows/create/validation` before creating it. An update of a mixed-scope workflow can require shared status definitions in the mutable payload. Use a separate project-owned workflow in that case. [Jira Status API](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-status/) · [Jira Workflows API](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-workflows/)

Use `POST /rest/api/3/workflowscheme/read` to find the existing scheme, confirm its project scope and exclusive usage, then use `POST /rest/api/3/workflowscheme/update/mappings` to get required issue-status migrations. Apply the new Task mapping through `POST /rest/api/3/workflowscheme/update`. Preserve the unrelated issue type mappings and use the scheme version from the read. A 303 response starts an asynchronous migration. Confirm the active mapping and the ticket's resulting native status before testing transitions. [Jira Workflow Schemes API](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-workflow-schemes/)

First Mate Main owns the TSW workflow change for native Waiting For entries.

1. Open the active TSW workflow for editing and identify every transition into Waiting For, including Block (ID 14).
2. Make Waiting For Type (`customfield_10646`), Waiting For Target ID (`customfield_10647`), Unblocks When (`customfield_10648`), and Due date (`duedate`) editable on the applicable work types so callers can fill them before transitioning. Keep Block screenless for Tin Star's staged write.
3. Add field-required validators for all four fields to each inbound transition and publish the workflow. On the selected proof ticket, confirm that Jira rejects the move with any field missing and accepts it once all four are populated.

## Private server configuration

Set `reconciliation.jira` in the server's private `TINSTAR_CONFIG_HOME/config.json`. Work mode replaces the [synthetic pilot](jira-adapter.md) for this server. Point the work-mode configuration at TSW. This example uses illustrative IDs. Copy IDs from the configured Jira project and confirm them against Task create and edit metadata, and Epic metadata if Epic is configured.

```json
{
  "reconciliation": {
    "jira": {
      "mode": "work",
      "url": "https://example.atlassian.net",
      "cloudId": "5bac40b8-c168-4931-90d1-2c8dfe15c6ea",
      "projectId": "10001",
      "issueTypes": { "Task": "10100", "Epic": "10101" },
      "fields": {
        "owner": "customfield_11001",
        "decisions": "customfield_11002",
        "blockerType": "customfield_11003",
        "blockerTarget": "customfield_11004",
        "blockerCondition": "customfield_11005",
        "nextCheckInAt": "customfield_11006"
      },
      "blocksLinkTypeId": "10000"
    }
  }
}
```

Inject the scoped Jira service-account token as `TINSTAR_JIRA_TOKEN` through the service's secret mechanism. The adapter uses the Atlassian API gateway and a separate browser site URL. For the selected project, grant the service account Browse Projects, Create Issues, Edit Issues, Transition Issues, Link Issues, Create Attachments, and Add Comments. Setting Assignee also requires Assign Issues and access to Jira’s assignable-user search. Cross-project linking requires the corresponding permissions for the intended partners. Use the setup credential only for provisioning and revoke it after confirming access with the service credential. [Atlassian service-account tokens](https://support.atlassian.com/user-management/docs/manage-api-tokens-for-service-accounts/)

Owner is one Jira single select with approved names and no default. Decision Questions and Waiting For Condition are multiline fields. Waiting For Type is a single select with Actor and Event. Waiting For ID is a single-line field. For a Jira blocker, use one inward Blocks link from the blocked ticket. Jira's own project permissions and workflow rules apply to native UI edits.

See [Eventer card waits](#eventer-card-waits) to register a listener during Block, [Jira work waits](../../event-publisher/work-waits.md) for legacy publisher markers, and [direct Jira Owner delivery](../../event-publisher/jetstream.md#direct-jira-owner-delivery) for Owner, dependency-change, and Actor-wait inbox notices.

For [timed check-ins](#jira-check-in-edits), set `fields.nextCheckInAt` to the distinct ID of the optional **Next check-in at** date-time field. Verify that the service account can read and edit it on the applicable work types. Omit the mapping to keep the integration date-only. Without it, Tin Star rejects timestamp writes.

Block moves and admin-merge handoffs set Due date. Enable that field on the applicable work types and grant the service account permission to schedule work items. [Jira due-date configuration](https://support.atlassian.com/jira-software-cloud/docs/add-the-due-date-field-to-your-issues) · [Jira scheduling permission](https://support.atlassian.com/jira-software-cloud/docs/schedule-an-issue/)

## MCP calls

For the restricted mate tool catalog, see [Tin Star work tools for mates](reconciliation-mcp.md#tin-star-work-tools-for-mates).

Tin Star requests English status names from Jira Cloud for transition matching and readback, regardless of the service account's language preference.

For native Jira calls that take `card_id`, use the immutable `card.id` returned
by Tin Star, in the form `jira:<site hostname>:<project ID>:<issue ID>`.
If `jira_edit` reports “Ticket is outside the configured Jira site and project”,
check that the ID’s site and project match the work configuration and use the ID
from a fresh `search_work` result.

| Tool | Arguments and result |
| --- | --- |
| `search_work` | Clawson pickup requests `owner: "Clawson"`, `statuses: ["Queued", "In Progress"]` and `limit: 100`. See the Jira pickup response contract below. |
| `create_work` | Creates a ticket in the configured work project. Supply `name` and `operation_id`. If supplied, `provider` must be `"jira"`. Task is the default. Optionally include `issue_type: "Epic"`, `description`, or `owner`. Jira must confirm Backlog on create readback. |
| `get_work` | Returns the display key, native fields and links. The default detailed read includes up to 50 recent comments. Request `implementation_contract` to read verified chunks of an approved handoff. Set `details: false` to skip comments. In Jira work mode, the MCP schema omits `refresh`. |
| `start_work` | See [Start work in Jira](#start-work-in-jira). |
| `submit_handoff` | See [approved implementation handoffs](workflow.md#one-call-approved-implementation-handoffs). |
| `update_work` | Use `kind: "jira_edit"` and the ticket ID. Edit `name`, `description`, `owner`, or `assignee`. Assignee must match the exact display name of one active, assignable Jira account. MCP readback exposes the display name and omits the account ID. Use `null` to clear description or Owner where allowed. Send `add_questions` with `id`, `question` and optional `options` and `recommendation`, `answers` with `id` and `answer`, or [`repair_open_marker`](#answer-decision) to restore a missing `[Open]` marker. Set `blocker` with `type`, `target` and `unblocks_when`, clear it with `null`, or add a Jira comment with `note`. For `accept_review`, see [Owner-only review acceptance](#owner-only-review-acceptance). |
| `transition_work` | Supply `verb` and give `to` for verbs with several destinations. Block requires `blocker: {type, target, unblocks_when}` with type Actor or Event and `next_check_in` (`YYYY-MM-DD`, or an ISO 8601 date-time with offset when `fields.nextCheckInAt` is configured). Supply `evidence` and `reason` where relevant. Use `disposition` only for Park, Cancel, and Stop and Requeue. Entry into Verify in Prod requires identical `required_revision` and `live_revision`. For `Accept Review` and `Accept Final`, see [Owner-only review acceptance](#owner-only-review-acceptance). The [transition rules](../../src/server/reconciliation/jiraWorkRules.ts) define allowed routes and required evidence, reasons and dispositions. |
| `link_work` | Set `action: "add"` with `target_key`, native link type `type`, and `direction` as displayed on this ticket. Set `action: "remove"` with the native `link_id`. |
| `attach_work` | [Attach a file to a Jira Task or Epic](#attach-a-file-to-jira) and record a provenance comment. |

In each Jira search record, `records[].card.source` contains the qualified Jira
`id`, browser `url` and Jira update timestamp in `last_edited_time`. The
`archived` flag is true for Canceled tickets, and `in_trash` is false.
Read Owner, Status, Name, Waiting For, Next check-in and Last touched by from
`properties[<name>].value`. On a ticket in Waiting For, a valid Actor or Event
blocker is rendered as shared wait text with the Jira target as both Dependency
and ID, along with the unblock condition and type. Waiting For is null outside
that status and when the external blocker is absent or malformed. An absent
blocker leaves search coverage intact. A malformed blocker keeps the readable
card in the results and makes search coverage partial. After a confirmed repair,
affected partial search observations can re-read Jira to determine coverage.
Next check-in exposes the [effective Jira check-in](#jira-check-in-edits)
in `start`, preserving the source date or timestamp. Last touched by shows the caller attribution saved by
Start work, or null when no attribution is stored. In Decision, search can also
return `Decision Questions` with the
[current request text](reconciliation-queue.md#source-limits-and-prerequisites).
If Jira history cannot verify the current Decision cycle, the card remains
visible and this property includes known open questions and a verification
warning. A missing or unreadable Decision Questions field is reported in
`Decisions Error`. If a direct issue check during history enrichment confirms
the ticket is missing or has moved out of the configured project, Tin Star
removes it from the results.
Use exact `get_work` for the ticket's Decision field, including recorded
answers, in `decision_text` and, when parsing succeeds, `decision_questions`.
Readback can show Jira link destinations alongside their labels. Tin Star
redacts credentials from those destinations, including credentials in nested
HTTP(S) redirect URLs, and uses the canonical field text when link expansion
would invalidate the Decision structure.

Require fresh, complete `coverage.intentions` before pickup. The verdict
includes the configured work sources. An unread Jira result page or incomplete
issue record can prevent complete coverage. Card-level Decision verification
warnings leave complete, fresh Jira census coverage intact.

### Owner-only review acceptance

In the standard MCP catalog, only a [verified `owner-chatgpt` caller](reconciliation-mcp.md#pr-and-release-reads-slice-b)
can use `transition_work` with `Accept Review` or `Accept Final`, or `update_work`
with `kind: "accept_review"`. All other callers, including unlabelled requests,
receive `not-saved` with `code: "owner-only"` before any write or receipt.
Agents can still submit for review and reject a review. The cockpit review
button saves through the separate `/api/reconciliation/workflow` route.
For the private review page, see [TinSnips access and write controls](review-packet.md#private-tinsnips-review).

### Attach a file to Jira

Call `attach_work` with `card_id`, `operation_id`, a plain `filename` without a
path, and the nonempty file bytes encoded as standard base64 in `content`
(up to 10 MiB decoded). Tin Star reserves filenames beginning with
`tinstar-contract-` in any letter case for approved implementation handoffs.

Tin Star returns the Jira attachment ID, filename and byte size in `attachment`.
It posts those details and the caller label in a Jira comment, followed by
the optional `note`.

If the result is `partially-saved`, the file may already be on the ticket.
Check Jira and retry with the same caller, operation ID and inputs. Tin Star
checks for the dispatched upload without sending the file again and can
finish posting the comment. A new operation ID can create a second copy.

### Read Jira attachments

Use `GET /api/reconciliation/attachments` with the canonical Jira `card_id`
query parameter and either the server bearer token or an authorized owner
session. The response lists attachment metadata. Add the numeric
`attachment_id` to download a file belonging to that card. An optional positive
integer `max_bytes` can lower the server limit. Oversized downloads return
HTTP 413 without a partial file.

For each request that passes sign-in, Tin Star writes one
`[INFO] [reconciliation.attachments] attachment_read` line to standard output
and to `server.log` under the Tin Star config root. The line includes a UTC
timestamp, the Jira `card` ID, the numeric `attachment` ID, the caller’s
`address`, the `auth` method (`server-token` or `owner-session`), and the
`result` (`served`, `not found`, `too large`, `refused`, or `failed`).
Missing or empty IDs appear as `none` for the card and `list` for the
attachment. Malformed IDs appear as `invalid`.

Tin Star uses the socket address or `unknown` if unavailable. It accepts a
single valid IP address from `X-Forwarded-For` only on loopback connections.
A local process can supply that header just as the private network proxy can.

The line excludes file content, filenames, tokens, authorization headers, and
source error text. Log write failures never alter the HTTP response.

### Read all Jira comments

`get_work` returns the newest 50 comments. Use
`GET /api/reconciliation/comments` with the canonical Jira `card_id` for the
full history. Sign-in rules match the attachments address. The response holds
`comments` (same text as `get_work`), `total`, `complete` and `reason`. If
`complete` is false, some comments may be missing and `reason` says why.
Each signed-in request writes one
`[INFO] [reconciliation.comments] comments_read` line with the same fields as
an attachment read, without `attachment`.

### Start work in Jira

Use `start_work` on a card of a configured work issue type. Supply the
immutable card ID, an `operation_id`, and [current worker
evidence](workflow.md#start-contract-and-enforced-rules). Jira requires Owner.
An external report's nested `worker.card_id` must match the target. For a
First Mate worker, contradictory coordinator dispatch evidence blocks Start.
When a dispatch target is present, Tin Star also checks explicit references to
other cards and refuses Start if a reference is current or cannot be verified.

Tin Star saves the worker declaration and caller attribution in Jira issue
properties, each limited to 32 KiB, then uses Jira's Start transition when
needed. A worker can attach to a card already in `In Progress` or `Decision`
without changing its status. Once readback confirms the worker, attribution,
and expected status, the outcome is `saved`. For a `Decision` attachment, the
response message states that the status remained `Decision`.
If readback confirms only part of the request, `saved_fields` lists the
confirmed fields and the message identifies the unconfirmed fields and any
available failure reason. If readback confirms the properties while the
transition is still pending, retry with the same operation ID and input.

<a id="jira-check-in-edits"></a>

To set or move the check-in while the ticket is in Waiting For, send
`next_check_in` with `kind: "jira_edit"`. Use `YYYY-MM-DD` for today or later
in the work board's check-in time zone (America/New_York), or—when optional
`fields.nextCheckInAt` is configured—a future ISO 8601 date-time with an offset
(such as `2026-12-18T14:30:00-05:00` or `2026-12-18T19:30:00Z`).

When given `next_check_in`, both Block and `jira_edit` set Jira `duedate` to the supplied date or the
timestamp's calendar date in America/New_York. A timed write also saves the
timestamp in **Next check-in at**. A date-only write clears that field when
configured.

When mapped and populated, **Next check-in at** takes precedence over `duedate`.
Otherwise the [date-only rule](check-in-watchdog.md) applies to `duedate`.
With neither value, Next check-in is null. Confirmed edits and `get_work`
return `due_date`. With the mapping they also return the raw Jira timestamp
(`next_check_in_at`) and the effective UTC instant (`next_check_in`), each
null when unavailable.

On Waiting For tickets, `Waiting For Type` and `Waiting For ID` expose the
kind and target of a valid Jira blocker. When a card's external blocker fields
are partial or malformed, `Waiting For` stays unset, `waiting_for_exception`
records the per-card reason, and board coverage is unaffected. The `Next action` property carries
the blocker condition for an Actor wait targeting Will.
`Open Decisions` lists unanswered question IDs, and
`Answered Decisions` lists question IDs once all questions are answered.
`Decisions Error` distinguishes a missing field (`unavailable`) from a
parse failure (`unreadable`).

### Jira write refusals and retries

When Jira refuses a write, the `not-saved` message includes the HTTP status and a short plain-text summary of any usable field errors and general messages. If the response body is missing, unreadable or too large, only the status is available.

If Jira refuses the `create_work` request (HTTP 4xx except 408), correct the input and retry with the same `operation_id` and authenticated caller. This also works for refusals recorded by older versions. If the reply was lost or Jira returned 408 or a server error, keep the original inputs and ID. Tin Star checks the operation property in the configured project without sending another create request.

For other retries, keep the same arguments and authenticated caller. For `start_work`, see [Start work in Jira](#start-work-in-jira). The native Jira edit, create, link and transition tools record the operation ID, kind and dispatch state. An identical retry returns a recorded non-create rejection or initial create readback contradiction unchanged. An undispatched retry re-evaluates preconditions and can send a write once they pass. A dispatched retry without a recorded outcome only checks Jira. Most operations verify the requested fields, destination status, link, or comment as they exist now, even if a different writer or an earlier comment accounts for the match. [Answer Decision](#answer-decision) verifies the recorded transition path. If the requested state cannot be confirmed, the result is `unconfirmed`. Check Jira before using a new operation ID. Keep Tin Star's private config directory across restarts so it retains caller-scoped receipts. Authenticated Tin Star tunnel callers share read and write access to the configured Jira project. Cross-project issues remain link targets identified by the key Jira returns. For a readable native prerequisite, Tin Star also checks its current status and uses the latest status-change ID to distinguish Done episodes. The card and promotion audit can show the prerequisite key and status. TSW is the owner's private project. Authenticated MCP callers inherit the service account's TSW visibility. They may receive restricted comment IDs, creation times and author account IDs. Restricted comment bodies are omitted.

For transitions with an audit note, the initial call verifies the move after the transition request, including when the response is lost. See [Answer Decision](#answer-decision) for its confirmation rules. Other transitions check the current destination status. Once Tin Star verifies the move and checks that the ticket still belongs to the configured project, the call posts the note once through the Jira comment endpoint. If Jira returns a usable comment ID, Tin Star reads that comment directly and verifies the ID, unrestricted visibility, text, and service-account author. If the response supplies no usable ID, including when it is lost, Tin Star compares up to 50 recent comments against the pre-POST snapshot and requires exactly one newly created, unedited match. If the snapshot is unavailable, the call can still post and confirm by returned ID. The initial call verifies the move again after confirming the note before reporting `saved`. A definitive audit comment rejection is recorded as `partially-saved` with code `unconfirmed`.

On a dispatched transition retry, if Jira readback confirms the move but finds no matching audit note, Tin Star reports `saved` with a warning that the note may be missing. For an [Eventer card wait](#eventer-card-waits), Tin Star verifies the same wait in Jira history and retries the missing audit note.

Block requires removal of any inward Jira Blocks link before setting an external blocker. Tin Star verifies the blocker and check-in fields (`duedate`, plus `nextCheckInAt` when configured) before invoking Jira's screenless transition and rereads them after the move. After a successful Block, `get_work` returns the typed `blocker` and [check-in fields](#jira-check-in-edits). If staging may have changed the fields without confirming the move, the response reports partial progress. An undispatched retry with the same operation ID continues a matching staged wait and preserves conflicting Jira fields. A definite transition rejection includes the Jira error so the coordinator can replan within its existing attempt limit. Inspect the ticket and correct Jira's rejection before using a new operation ID. See [Jira provisioning](#jira-provisioning) for enforcement on native Jira transitions.

A human can move a ticket between Tin Star’s pre-write project check and Jira applying the request. Restrict the service account’s write permissions to TSW to enforce the boundary at write time, while Tin Star reports an error if post-write readback finds the ticket in another project.

The main path is Backlog → To Do → Queued → In Progress. Review and release paths use Ready for Review, Waiting for Prod Release and Verify in Prod before Done. Fast-track goes directly to Queued. Complete Directly goes from In Progress to Done for verified work without remaining review or release. Decision and Waiting For pause active work. Resolve Wait takes an explicit destination. See [Answer Decision](#answer-decision) for how Tin Star selects and confirms the continuation status. Recovery verbs return work to To Do or Queued. Cancel records the reason and disposition for live work, Park returns work to Backlog, and Reopen returns a terminal ticket to To Do or Queued.

See the [Desk queue](reconciliation-queue.md#source-limits-and-prerequisites) for Jira owner requests and the [admin-merge handoff](../pr-actions.md#send-selected-prs-to-clawson-for-admin-merge) for Pulls and Ask. Clawson can use `jira_edit` to comment and return Owner to Firstmate or the requesting mate.

Before entering Queued, provide an owner, instructions and a clear success condition, with any primary blocker resolved. For manual Queue and Start through Tin Star, keep the native Blocks link in place when Jira confirms the prerequisite is Done. Start rechecks instructions and blockers, including blockers staged before Block. Return a Queued ticket to To Do before clearing its instructions. Tin Star checks the declared evidence and Jira readback. Jira remains the place to inspect the underlying work and its history.

### Eventer card waits

With [Eventer configured](eventer-service.md#configuration-no-configuration-nothing-to-do), use `transition_work` with `verb: "Block"` to register a listener as you enter Waiting For. Give the dependency in `blocker.target`, describe success in `blocker.unblocks_when`, and supply a future [check-in](#jira-check-in-edits). A date alone means 9 AM in New York. Keep credentials, broker subjects and hand-written wait markers out of the blocker. Both listener actions require a [proven caller](eventer-service.md#caller-identity-option-a).

- To receive a notification, supply a [typed condition](eventer-contract.md) in `listener.condition`. For workflow and release waits, see [revision filters](eventer-service.md#revision-filters). The defaults are `action: "wake_me"` and `lifetime: {kind: "once"}`. The wake goes to the caller. Tin Star refuses a wake for a card owned by another home.
- To let a match resolve the wait, explicitly set `listener.action` to `resolve_wait`. Tin Star checks holds, flags, never-queue rules, open decisions, other blockers and Jira permissions before moving to Queued. Another outstanding wait keeps the card in Waiting For. A repeating resolution listener ends after an accepted resolution, including when the card stays waiting. No work starts automatically.
- For an unobservable Event, replace `listener` with `manual_exception` naming the `condition`, `reason` and accountable `owner`. The same future check-in is required. This records a human follow-up without a listener. Temporary registration failures never create an exception.

By default, a bare Event blocker is allowed with a warning that no listener is registered. Set `reconciliation.eventer.requireWaitRegistration` to `true` to require a listener or manual exception for new Event waits. With enforcement enabled, setting or changing an Event blocker via `update_work` (`jira_edit`) requires a manual exception and future check-in. Only Block can register a listener.

For a registered wait, check the returned `wait`, `listener_id`, `target`, `lifetime`, `start` and `status`. A listener that names a type Eventer has not seen may also return a `warning`; see [unseen event types](eventer-service.md#unseen-event-types). Eventer confirms the Jira wait before arming, checks current state and replays events received during the write. A match can already have a `delivery`. For a pending or failed operation, follow the returned repair instructions. Retry interrupted writes with the same `operation_id` and inputs so Tin Star can resume the existing registration and write.

Before delivery, Eventer rechecks the card, owner and exact wait generation. Clearing or replacing the wait, leaving and re-entering Waiting For, cancelling the card or changing its owner invalidates the old binding.

### Answer Decision

For owner review, use the [Jira decision-review tools](#jira-decision-review-tools).

A pending acceptance review stays in Ready for Review. Tin Star disallows
`Request Decision` from that status and rejects a mate's attempt to add a
Decision Question there. Put a separate blocking decision on its own ticket.

To submit a request to Will as a mate, use `add_questions`.
Tin Star saves the questions, prioritizes Backlog tickets, and uses Jira's
native Request Decision transition. It rechecks the ticket's status and the
submitted open questions and options before moving it. A saved result confirms
both the submitted requests and Decision status. Once the question edit has
been dispatched, retrying with the same operation ID and arguments checks Jira
readback. If a retry confirms the submitted open requests and finds the ticket
outside Decision, Tin Star reports `decision-unconfirmed` with the current status.

In `add_questions.options`, pass each option as a string, such as `"A: Use the primary option"`. Tin Star adds the `Option:` field label when writing Jira. The stored Decision Questions field uses headings such as `D1 [Open]: Which option should we adopt?` and labels `Option:`, `Recommendation:`, and `Answer:` at column zero or indented two spaces. Use four spaces for continuation lines and `[Answered]` for an answered heading. A bare `A: …` line in the stored field needs the `Option:` label.

Tin Star ignores zero-width characters (U+200B, U+200C, U+200D, U+2060, and U+FEFF) at the very start of each line, before any indentation. Within a question, option, recommendation, or answer, a blank line before a four-space continuation starts a new paragraph. The line can be empty or contain any mix of whitespace and those zero-width characters. Blank lines between questions remain separators.

When Tin Star adds or answers questions, it preserves the text, removes leading zero-width characters, and writes paragraph breaks as empty four-space continuation lines. In answers, it preserves extra spaces on continuation lines made entirely of spaces. MCP edits reread the field, preserve untouched ADF content, and leave field history in Jira. Jira has no conditional field write, so a native edit between the reread and the write can still race with the MCP edit.

To change `D5: ...` to `D5 [Open]: ...`, call the direct Jira `update_work` tool with `kind: "jira_edit"`, `card_id`, `operation_id`, and `repair_open_marker: "D5"`. This repair is unavailable to mates. Omit all other edit fields, including `note`.

The ID must occur exactly once, with no marker or `Answer:` line. Before writing, Tin Star checks that the entire repaired field parses and that inserting ` [Open]` leaves every other character, link, and formatting attribute intact. It refuses the repair if the backup, including its heading, exceeds 32,767 characters.

Tin Star posts the exact prior field text in a Jira comment. Credential masking applies only to MCP readback. If Tin Star cannot confirm the comment or finds that the field changed on reread, it leaves the field alone. The backup may remain on the ticket. After writing, Tin Star checks the saved text and parsed entries. On retry, it looks for a matching backup before reposting an interrupted comment. Once the field write has been dispatched, retries verify the result without repeating the write.

For direct Jira work operations, `update_work` can record answers by ID, and native Jira edits can update the field directly. Answer every question before calling `transition_work` with `verb: "Answer Decision"` and a destination allowed by the [transition rules](../../src/server/reconciliation/jiraWorkRules.ts). When the requested destination is In Progress, Tin Star uses Queued unless it can confirm a single live First Mate worker actively executing for the ticket from fresh fleet evidence and a matching Jira declaration or coordinator dispatch. Jira must offer the named transition to the effective destination, and the destination's normal prerequisites apply.

Tin Star captures the Jira history position before dispatch. It verifies that the first subsequent status change was the service account's move from Decision to the effective destination. A dispatched retry with the same operation ID checks Jira history and the audit note without repeating either write. A dispatched receipt without a saved history position or outcome cannot confirm the move. A saved receipt returns `already-saved` even after later status changes, with current card data when Jira can supply it.

### Jira decision-review tools

These tools are available in the standard Tin Star MCP catalog when Jira work
is configured. A card in Decision is in scope regardless of its Owner, action
tags, waits, or question content. Review works without a browser window or a
prepared packet.

| Tool | Usage |
| --- | --- |
| `next_decision` | Call with no arguments. Returns the first current Decision card in Jira issue ID order, its link and immutable `card.card_id`, and its `open_questions` with IDs, options, and recommendations when available. An available card with no open questions carries a `flag` of `no-questions`, `already-satisfied`, or `unreadable-questions`. `empty` means no matching card was found. `unavailable` means Tin Star could not complete the lookup. |
| `answer_decision` | Send `card_id`, `question_id`, the owner's verbatim `answer`, an optional `chosen_option`, and an `operation_id`. Tin Star marks that question answered and records the caller, time, and answer in its audit. The response lists `remaining_open_questions`. When the last open question is answered, Tin Star moves the card to Queued with its original Owner. The chosen option is recorded for the agent to act on and has no effect on routing. |
| `return_to_mate` | Send `card_id`, a one-line `reason` of up to 1,000 characters, and an `operation_id`. Use this for a misfiled card, including a card flagged by `next_decision`. Tin Star audits the return and moves the card to Queued with its original Owner, leaving the Decision Questions field intact. |

Both writes add a Jira comment with the recorded answer or return reason.
Moves use Jira's native Answer Decision transition to Queued. After a
confirmed move, Tin Star sends a notice through the coordinator inbox bridge
with the card's Owner in the message. The `notification` result distinguishes
delivered, queued, and unavailable delivery.

Retry an uncertain write with the same tool, inputs, operation ID, and
authenticated caller. Tin Star checks Jira for writes that may already have
landed and uses its saved receipt to report a completed operation as
`already-saved`, with current card data when Jira can supply it.

### Prioritized follow-ons

The TSW status sync also looks for To Do tickets with an inward Blocks
link. It queues a prepared successor when fresh Jira evidence confirms the
single prerequisite is Done, subject to the cross-project access policy above.
It rechecks the successor's status, owner, instructions, decision questions
and blockers before calling Jira's source-status-specific Queue transition.
Report-only runs audit eligible Queue plans without moving tickets. Apply runs
share the card limit with worker status sync. A later pass can discover a link
added after completion or recover from a missed observation. An owner who
returns an automatically queued ticket to To Do can queue it again manually.
For the same link, automatic Queue can run again when Jira identifies a new
Done episode and the successor is in To Do.

`get_work` shows `prerequisite` with the links, current status and evidence
reason, and `follow_on_hold` with any hold identified from the card and
prerequisite readback or from the successor's retry history. The native link
still appears in `blocker` when the prerequisite state is `satisfied`.
A missing, unreadable or conflicting target remains unresolved. Before
automatic Queue, Tin Star writes and reads back the receipt through Jira's
issue-property API using `tinstar.work.follow-on`. The Queue transition
records the same operation ID in Jira's change history. If a request is
interrupted before Queue, reconciliation can reuse the prepared receipt
after rechecking Jira. During retry, recorded status or Owner changes hold
automatic Queue for that Done episode. Assignee-only history permits retry
when the live checks pass. Apply also holds a prepared receipt if the Jira
service account has changed.

On a Queued card, `get_work` includes `follow_on` only when the current Queue
cycle matches the receipt. Outside Queued, it can show a historical automatic
Queue matching the receipt. The readback includes the operation ID, predecessor
key, link ID and Jira's Queue timestamp when usable. If that timestamp is
unavailable, `queued_at` uses the receipt preparation time. The coordinator audit
records the operation ID and the prerequisite evidence used to Queue.

The First Mate inbox bridge discovers automatic Queue receipts regardless of
which approved Owner is on the card. It matches the receipt to Jira's
current Queue cycle and rechecks the live prerequisite before offering pickup
and when the bridge polls pending offers.
Unreadable pickup evidence holds the affected card while preserving board
coverage. Failed reads and unavailable prerequisite evidence are logged.
First Mate reads the current card, Owner and prerequisite through `get_work`
before routing. The status coordinator can Start an automatically queued
follow-on with its link intact when it verifies the pickup cycle and observes
current execution for the linked worker attempt.

### Owner review merge notes

On a Ready for Review ticket assigned to Will, use an unrestricted Jira comment
with `Will: merge <GitHub PR URL> head <full SHA>` on its own line to bind the
request to an exact revision. A line with only the URL leaves the requested
head unverified. Other suffixes leave the request conditional. Only comments
created after the ticket's last exit from Ready for Review count toward the
current request. Tin Star also reads eligible comments on In Progress tickets
assigned to the configured reviewer, so a merge note can surface if the
coordinator recorded it before Submit for Review completed. If the reviewer
lookup fails, Jira owner-request coverage is partial and retained recovery
notes require verification. See
[Owner-ready by repository](reconciliation-queue.md#owner-ready-by-repository)
for how Tin Star groups notes and verifies heads.

## First Mate status sync

The worker-link coordinator accepts fresh, complete snapshots from the configured files and uses fleet labels for Jira attribution. The [canonical Jira dispatch line](../notion-worker-links.md#coordinator-adapter) binds the task to the issue. If the task and backlog copies name different TSW issues, both keys are excluded from event-driven writes. In Progress requires affirmative current activity for the exact worker attempt. With that evidence, the coordinator can use Fast-track from Backlog or Queue from To Do before Start. When an open Codex turn supplies Start evidence, the write preflight uses the earlier of the turn and fleet snapshot deadlines. Ready for Review starts from In Progress and uses the existing exact-head review gate. Submit for Review requires `yolo` off, the exact Jira assignee William Gathright and a current coordinator merge note for the verified PR and full head SHA. The coordinator appends one note per ticket, canonical PR and exact head in the current review cycle, crediting the publishing mates known at the time in the standard attribution footer. Later equivalent publications remain in their own work records. On a ticket already in Ready for Review, a verified replacement head can append a note without a transition or assignment change. This also applies when the current-cycle coordinator note contains only the PR URL. See [owner-ready request precedence](reconciliation-queue.md#owner-ready-by-repository) for how the bundle selects a note. If a previously recorded note is missing at submit, the coordinator leaves the ticket in place and audits that the note needs attention. An unavailable reviewer also blocks review. The coordinator skips both In Progress and Ready for Review events for workers without a spawn generation.

Review requires a fresh worker review disposition and an exact-head publication.
Exact-head worker publications must agree with the snapshot PR and full head
SHA. Legacy checks-green publications can use the full snapshot SHA when the
worker reports a fresh held-for-merge or ready-for-review state. A publication
that reports only an open PR does not verify the head.

When worker attempts compete for the same ticket, agreeing exact-head
review publications take precedence over other status candidates.
Conflicting exact-head publications hold status sync. Before appending a
review note or submitting the ticket, the coordinator checks the current
Jira instruction and holds the write if it encounters an intervening
instruction.

Configure Jira work mode for project 10639 on the coordinator's existing config root. In addition to the [Jira work permissions](#private-server-configuration), the coordinator’s service account needs access to TSW issue history. The adapter uses the shared Jira workflow and audits missing snapshots, skipped issues, and mutation readback. It preserves terminal statuses and respects the blocker rules above. The coordinator preserves a different Jira Assignee and holds review after an intervening Assignee change unless the issue is already assigned to the configured reviewer. It also preserves a move back to preparation for the observed worker attempt. If Jira history records that the Owner set by a confirmed Start was cleared, the coordinator holds further writes for that attempt while Owner stays empty.

Use one report-only and one apply invocation for an exact Jira card during a pilot. Confirm the report's source status, target and named transitions, then check the Jira and audit readback after apply.

```sh
npm run --silent worker-links:adapter -- --config-home DIR --audit-file FILE --card "$JIRA_CARD"
npm run --silent worker-links:adapter -- --config-home DIR --audit-file FILE --card "$JIRA_CARD" --apply --max-cards 1
```

For the existing scheduled adapter, use `--tsw --apply --max-cards N` after pilot readback and replay. Apply accepts an integer limit from 1 to 5. Keep the audit and its adjacent `.tsw-state.json` checkpoint across invocations and preserve the coordinator's Jira receipts in its config root. Each confirmed step records the Jira history position and includes its audit evidence in the private audit file. The coordinator moves forward from the current Jira status. The operation ID includes the current Jira status and its recorded history version. The checkpoint suppresses replay of recently applied events after an intervening owner move, including reopening a completed card. The coordinator reads back an uncertain dispatch and can retry an unapplied step once with a derived attempt ID. After a definitive rejection, a later pass can replan the step with a derived attempt ID. The coordinator audits each attempt and records `rejected-cap-reached` at the three-attempt step limit. When readback confirms a transition landed with a missing note, the coordinator can continue the workflow and queues the note for repair under the persisted operation ID. Each apply pass selects up to `--max-cards` eligible repair records, oldest first, using an allowance separate from forward writes. Repair checks for the original note before posting. Each dispatched repair POST counts toward the three-attempt cap, including an unconfirmed POST. A failure before dispatch leaves the attempt count unchanged. The audit records successful repair or abandonment. If the issue identity has changed, or the pre-POST check finds the issue Canceled, the repair is abandoned. The adapter is Jira-only. An unfiltered apply requires `--tsw` so an ordinary invocation stays report-only.

The coordinator moves work to In Progress or Ready for Review. Decision,
Waiting For, acceptance and release transitions remain part of the Jira
workflow described above. When the adapter encounters those steps in older
checkpoints, it retires undispatched steps and uses readback for dispatched
steps. A merge by itself does not move the card.

The card owner runs acceptance and release through the existing Jira workflow.
For ordinary work, the owner uses Accept Final after review. For release-bound
work, the owner verifies DEV acceptance and the merged revision, moves the card
to Waiting for Prod Release, and confirms the required revision is live before
moving it to Verify in Prod. The owner records the passing production check
before moving the card to Done.

## Deterministic Jira tend filter and handler

The optional `reconciliation.tswTend.assembleReviewPacket` setting defaults to false. When enabled, a Ready for Review event assembles a read-only packet, logs only a summary, and stores nothing.

With [Jira work mode](#private-server-configuration) enabled, add `reconciliation.tswTend` alongside `reconciliation.jira` on the standalone server. Replace the example project key, field and transition IDs, names and exclusions with the board's values. Populate `neverQueue` with issue keys or numeric issue IDs, `holdOwners` with owner names whose cards should not auto-queue, and `holdPhrases` with case-insensitive word-boundary hold phrases before enabling live writes. All three default to empty lists.

```json
{
  "reconciliation": {
    "tswTend": {
      "enabled": true,
      "dryRun": true,
      "server": "nats://127.0.0.1:4222",
      "stream": "TINSTAR_FACTS",
      "durable": "tsw-tend",
      "filterSubject": "tinstar.fact.jira.ticket.>",
      "projectKeys": ["PROJ"],
      "debounceMs": 20000,
      "missingUnblockLabel": "missing-unblock-condition",
      "fields": {
        "flagged": "customfield_11007"
      },
      "transitions": {
        "epicClose": { "name": "Close", "id": "99", "to": "Done" },
        "resolveWait": { "name": "Resolve Wait", "id": "22" }
      },
      "teammates": ["teammate-a", "teammate-b"],
      "ownerReviewers": ["Owner Name"],
      "reviewListHourUtc": 13,
      "neverQueue": ["PROJ-999"],
      "holdOwners": ["Hold Owner"],
      "holdPhrases": ["park", "not today"]
    }
  }
}
```

Provision an explicit-ack pull consumer matching the configured stream, durable and filter for the [Jira relay](../../event-publisher/jetstream.md#start-the-relay-on-hulk). Set `TINSTAR_TEND_NKEY_SEED` or reuse `TINSTAR_WAIT_NKEY_SEED` if it has the required permissions. The consumer needs consumer info, pull and acknowledgment access, subscriptions to `_INBOX.tinstar_tsw_tend.>` and publish access to `tinstar.fact.jira.tend.>`.

Tend groups `ticket.status.changed` events by issue until the debounce window passes without another status change. It takes the starting status from the first event and reads the current status from Jira. If a late burst reports a move that tend already evaluated from Jira’s live status, tend logs `already_evaluated` and skips the rules and PM wake. This per-issue history survives broker reconnects but resets when the handler restarts.

Tend evaluates a return to a previous status if it observed the intervening status. For example, if a burst shows a card leaving Ready for Review and Jira already shows it back in Ready for Review, tend checks again whether it needs a reviewer. Separate Unblocks When edits (`ticket.blockerCondition.changed`) always trigger label validation without resetting the timer.

- **Waiting For** with blank Unblocks When causes tend to add the label named by `missingUnblockLabel` (default `missing-unblock-condition`). Reserve this label for validation. It sets the label at once and hands the event back to the broker until five minutes after the change. Then it reads the card again and wakes the PM agent with `missing_unblock_condition` only if the card is still in Waiting For with a blank Unblocks When. The second look runs no other rule, and new events for an already labelled card do not repeat the wake. Filling in Unblocks When or leaving Waiting For removes only this label without a validation wake.
- **Done or Canceled** closes an open parent Epic with a summary comment when all its children are Done or Canceled.
- **Done, Canceled, Ready for Review, Verify in Prod and Waiting for Prod Release** trigger a search for Waiting For cards referencing the issue or its pull requests. Tend skips [waits claimed by Eventer](eventer-service.md#cutover-guards-and-storage) and leaves marker-based waits to WorkWaits. A native blocker must reach Done.

Reserve the yellow Jira Flag for intentional holds. Set `fields.flagged` to the board’s Flag field ID so tend can detect them. Omitting it disables the Flag check while label validation continues. Tend never sets or clears the Flag and treats existing flags as holds regardless of why they were set.

In the following cases, tend wakes the PM agent with the reason and leaves the waiting card unchanged.

- `held_dependent` takes precedence for a `neverQueue` card when the match is satisfied or ambiguous.
- `ambiguous_dependent` covers cancellation, additional blocking links, other cards or pull requests named in the wait, a blank Owner, open or unreadable Decision Questions, and unclear instructions or success criteria.
- For an otherwise satisfied wait, `held_dependent` covers cards with the yellow Jira Flag set (`fields.flagged`), Epics, owners in `holdOwners`, Event waits with neither `duedate` nor `fields.nextCheckInAt`, and `Relates` links in either direction unless the linked card is known to be Done or Canceled. A match for `holdPhrases` in the description, Unblocks When or comments also triggers this wake. If Jira omits the configured Flag field, returns an unreadable value or restricts a comment needed for the phrase check, tend sends `ambiguous_dependent`.

Write the instructions before a distinct success condition in the description, for example `Run the import. Success means all ten rows appear.` Context alone and placeholders such as `Pending`, `TBD` or `To be determined` are insufficient. A new section heading, including a Jira heading or an underlined Markdown heading, ends the preceding section.

For an unheld satisfied wait, tend checks that Resolve Wait to Queued is available before clearing fields. If the transition is unavailable, clearing is unconfirmed or the transition fails after clearing, a `resolve_failed` wake carries the original wait fields, flag when known, triggering key and error.

Ready for Review cards with no assignee or an assignee in `ownerReviewers` go out as one list a day instead of one wake per card. Tend records the arrival in `tsw-tend-review-list.json` in the config directory. At `reviewListHourUtc` (0 to 23, default 13) it reads the cards that are in Ready for Review at that moment and sends one wake with reason `review_list` and `cards`, a list of `key`, `url`, `owner` and `assignee`. It sends nothing if no such review arrived since the last list or if no card is left. A review that arrives after the hour waits for the next day. A server that was down at the hour sends the list when it is back, and that list counts as the one for that day. If sending fails, tend tries again every minute.

Tend requests teammate messaging when a configured teammate owns a Queued card or is the target on entry to Waiting For. Routine In Progress, Decision and To Do changes produce no wake.

By default, `dryRun` logs intended actions and acknowledges processed events without writing to Jira or publishing wakes. Switching to `false` applies to subsequent deliveries. Live writes use JiraWork provenance and operation receipts. Configure the [webhook subscriber](../../event-publisher/subscribers.md#webhook) separately to deliver `ticket.tend.wake` facts to the PM agent.

## Local smoke check

```sh
npx vitest run src/server/reconciliation/__tests__/jiraWork.test.ts --exclude='e2e/**' --minWorkers=1 --maxWorkers=2
```

This exercises the MCP catalog and Jira request/readback contract with a synthetic source. For live acceptance, start `events watch --source jira` in the standalone Event Publisher, write a proof ticket through Tin Star MCP, and edit that ticket directly in Jira. Inspect the resulting source deliveries, restart on the same journal, and replay from the previous sequence. The isolated API proof confirmed a native required-description validator on Queue. Confirm the actual Owner field validator and native UI behavior on the target project, then verify live webhook coverage there. [Atlassian workflow capabilities](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-workflows/#api-rest-api-3-workflows-capabilities-get)

[Event Publisher setup and replay](../../event-publisher/README.md#receive-jira-ticket-changes)
