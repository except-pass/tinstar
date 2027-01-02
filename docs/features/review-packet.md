# Review Packet (`tinstar.review-packet.v1`)

Shared read model for the Tin Star Inspector, TinSnips clips, phone feed, and
batch review workflows. Defined in [reviewPacket.ts](../../src/shared/reviewPacket.ts)
with invented sample records in [reviewPackets.v1.json](../../src/shared/fixtures/reviewPackets.v1.json).

The record is purely descriptive: nothing in it transitions a card, submits a
review, or acts on Jira. The schemas preserve unknown fields so older readers can
parse records with extra fields.

The `build` identifies any deliverable. Its `kind` says what it is, for example a document.
Build, evidence, clip, poster, hierarchy and design reference URLs must be
credential-free HTTP(S) URLs or same-origin relative paths of at most 2,048 characters.

## Design history

Open the [amended example](../../src/shared/fixtures/designPacket.v1.json)
beside its [handoff](../../src/shared/fixtures/designContext.v1.json). Read
`design_context.original` before results. Each `amendments[]` entry carries the
next full `revision` in approval order. Show `effective_design_intent` beside the
original intent. `effective_revision` identifies the current contract hash.
The last amendment supplies the effective snapshot, or use the original when
there are no amendments. The retry window changes AC-01 in the example, so
its proof expires while the same source still supports AC-02.

An older packet may omit `design_context`. If `history_incomplete` is true, label
the earliest readable revision as such because an earlier link is unavailable.
For reconstructed history,
`inferred` and `source` identify the source card or contract. Unknown prose
is null. Parents have distinct assigned, unassigned, unknown and inferred
states. A missing parent is `unassigned`. When reconstructing context from a
card, Inspector marks both relationships `unknown` if it cannot read the Jira
parent type. A handoff classification alone is `inferred`.
Related links alone never establish parentage.

Match `plan[].criterion_id` to `findings[].criterion_id`, then follow
`evidence_ids` to the original `evidence[].source`. Use `criterion_ids` on the
evidence to find earlier observations and corrections. A comment line beginning
with `Proof not generated:` records a capture failure. Include its criterion ID,
build and reason. Use `Proof missing:` for absent proof. Inspector recognizes
both prefixes after a single Markdown quote marker (`>`), even if the explanation
mentions a passing result. Both leave the check open, as do failed,
inaccessible, stale and waived findings.

## Inspect the Jira review queue

With [Jira work configured](jira-work.md#private-server-configuration), run
this once from the repository root to inspect cards in **Ready for Review**.

```sh
npm run --silent inspector:report -- --out-dir ./review-snapshot
```

The command prints a JSON summary. With `--out-dir` it also writes `report.md`,
`report.json` and `packets/<card-key>.json` for each successfully read card.
Use `--config-home DIR` to select another configuration and `--concurrency 1`
to read one card at a time (default and maximum 4).

Check `coverage.complete` and `coverage.reason` before relying on the totals.
Interrupted paging and failed reads can leave a partial snapshot. Failed reads
appear in the report without packets. The four evidence counts overlap.
For example, a card with readable proof for one criterion and stale proof for
another counts toward both `found` and `stale`. If Inspector cannot read the
attachment list, the card counts toward `incomplete` even when readable
comments count toward `found`. Its `read_status` is `incomplete` unless
`stale` or `inaccessible` takes precedence. Finding evidence does not establish
that a check passed.

Inspector matches Jira comments and attachments to the
[handoff plan](workflow.md#one-call-approved-implementation-handoffs).
Include the exact criterion ID and build in proof. For example, an independent
reviewer can write `[independent check] AC-01 PASS build: rev-2 env: staging role: editor`
with the observed result. The label identifies the check in the comment.
Worker reports remain separate. The report reads text attachments up to
64 KiB and uses metadata for larger or binary files. See
[attachment downloads](jira-work.md#read-jira-attachments) to inspect those files.

When one comment or log covers several criteria, give each result a heading
like `## AC-01` or put the ID and result on one line like `AC-02: PASS`.
Inspector reads these results separately while linking them to the same source.
A general `PASS` outside the sections leaves description-only checks undecided.
Mentioning another ID in prose does not start a new section. A separate
`## Summary` or `Summary:` ends the previous section. A summary failure
that names just one criterion applies to that criterion. A shared failure
outside the sections can affect every named criterion.

Two layouts do not say which criterion passed, so a pass that rests only on
one of them becomes `unknown`:

- a line with only an ID inside another criterion's section, followed by a
  result that names no criterion
- a general `PASS` under a heading or label that names several criteria

A clear pass for the criterion in the same text still counts. Otherwise
Inspector uses an earlier clear pass if no failure followed it, or shows the
worker's clear pass as a worker report. Explicit outcomes are unaffected.

For a regression check, keep both results on one line, for example
``FAILED (`2 !== 3`) before fix, PASSED (`11.6ms`)``. Inspector reads this
as a pass for that check. A separate failure still counts, and the finding
quotes the first failing line with recognized credentials masked.

After a criterion changes, a fresh screenshot without a build ID can clear
`stale` if there is no unresolved build mismatch. It cannot establish an
independent pass. A late comment about an older build does not displace
current-build proof or revive a verdict that a later check superseded.

Put each waiver on its own line starting with `Waiver:`. An active waiver
can describe the failure it covers. Inspector still checks denied waivers
and text outside waiver lines for failures. Explicit comment outcomes take
precedence over structured waiver, blocker or substitute details, which in
turn take precedence over wording in the comment. An explicit pass still
requires access to the attachment in a Tin Star upload comment.

Without a handoff plan, Inspector sets `import_kind` to `inferred` and uses
the effective contract's acceptance criteria when available, falling back to
the card description. Each design revision records its own `inferred` flag.
Cards sharing a GitHub pull request link to one another and retain separate
findings.

## Private TinSnips review

Use the main server with [Jira work configured](jira-work.md#private-server-configuration)
and Tailscale Serve forwarding to loopback. Set `ask.ownerLogins` in `config.json`
to the owner's Tailscale login in a one-element array. For owner requests,
the API checks the `Tailscale-User-Login` header from the local proxy. Allow the page's exact HTTPS
origin in `TINSTAR_CORS_ORIGINS` if Reach hasn't registered it. The development
proxy strips Tailscale identity headers.

Keep settings, results, clips and pictures under the [private configuration
root](../../README.md#access-and-configuration), outside the checkout.

### Agent placement

Leave `tinsnips.intake` off (the default). Only agent placements populate the
live queue in this mode. Earlier automatic reviews stay hidden.

After reading a finished card and opening its proof, follow the
[Snip writer workflow](snip-corpus.md#writer-workflow) to record the attempt
and link it to the placement. For a pending manual Snip, send
[progress updates](../snip-quality.md) separately from the final placement.
To place the card, send one JSON request
to `POST /api/tinsnips/place` from loopback or Tailscale. Use the
[private MCP installation bearer](reconciliation-mcp.md#start-and-connect).
The optional `X-Tinstar-Caller` header labels the log entry. Placing a card
does not accept it or give the caller permission to act as the owner.

Use the card’s Jira key as `card_key`, the time you read it as `read_at`
and the intended status after acceptance as `destination`. Choose `place`
according to your review. The [placement request schema](../../src/shared/tinsnipsApi.ts)
defines the accepted values and required fields. Write in full sentences.
The bulk line and card note fields have no word or character limits.
The server’s size limit applies to the whole request body.

- For `individual`, use `looking_at` to explain what the proof shows and
  where to look. Explain any `doubt` in plain language.
- For `bulk`, group easy cards under a shared `topic`. Use each card’s
  `line` to say what changed for the user. Aim for about 20 words and
  use more when needed. Use Individual if there is any doubt.

The server checks readability, review status and holds before saving a
placement. A hold blocks placement and the server returns the reason.
The owner decides on the saved version. Later comments, holds and attachments
leave that version and its clip unchanged and do not block a decision.
The placement ends when the owner decides, the agent removes it or the card
leaves Ready for Review. Returning to Ready for Review does not restore the
placement. Read the card and proof again before placing a new version.
A new placement supersedes earlier skips and clip requests. If it answers
a pending manual Snip request, even a `bulk` placement goes to Individual.
Use the new placement’s `logged_at` for any [prepared media](#prepared-media-and-owner-controls).

To remove a placement, send only `card_key` and `"place": "off"` to the same endpoint.

### Automatic review

When `tinsnips.intake` is enabled in `config.json`, the following automatic
checks apply. The main server checks the board at startup and uses
board notifications for subsequent changes. Within each priority, automatic
review takes cards with the newest recorded edit first. Cards without an
edit time come last in that priority.

Set `tinsnips.review_size_ceiling` to a positive integer to limit the material
for each card. See the [settings schema](../../src/server/tinsnips/config.ts)
for defaults. The [size calculation](../../src/server/tinsnips/intake.ts)
counts characters in the description, contract, review packet, comments
and attached text. Each picture or sampled recording frame counts as
2,000 characters. Inspector rechecks the size as it opens linked proof.

If the material exceeds the ceiling before the first model call, TinSnips
tries a short reading for both checks. It keeps the description, criteria,
attached proof files, comments from the latest hand-in for review onward
and earlier owner decisions, including relayed answers. For pull requests
it keeps the summary, changed file list and check results, but includes
diffs only for files named in the criteria. The same proof requirements
apply. Cards that reach the queue this way appear only in **Individual**,
with “checked on the short reading” in the queue and on the opened card.

If even the short reading exceeds the ceiling, the card goes to follow-up
as `too_long` with the reason “too long for the automatic check”.
If the material grows past the ceiling after a model call, TinSnips records
the same follow-up without restarting the review. Cards with an unresolved
`too_long` follow-up from before short readings became available get one
recheck even if unchanged.

For both waiting cards and new submissions, TinSnips requires acceptance
criteria recorded in the card's contract or listed in its description.
Without either, intake stops before inspection and records a `no_criteria`
follow-up asking for the list. Cards judged under the previous rule get
one recheck at the same priority as changed cards.

Inspector and a second reviewer must independently confirm each of the
card's explicit criteria against proof they open. A comment labelled
`[independent check]` counts only as reported evidence. Only the owner
can accept a card.

When exactly one explicit criterion is reserved for the owner and Inspector
asks the owner that exact question (ignoring whitespace differences), the
second reviewer can leave that criterion unconfirmed. The card appears only
in **Individual**, with the question on one line in the queue and on the
opened card.

A failed explicit criterion goes to follow-up as `fault`. If the second
reviewer misses or cannot confirm a required criterion, the follow-up is
`missing_proof` for a non-passing finding and `disagreement` for a pass.
Duplicate second-review entries for an explicit criterion count as
`disagreement`, even for the reserved criterion.

Points the checks add do not become acceptance criteria. If either check
cannot verify an added point, the second reviewer questions the summary,
or the second reviewer raises another concern, an otherwise ready card
appears in **Individual**. Look for **Additional remarks** in the queue.
Open the card to read each remark in full on its own line above **more**.
Only verified recommendations without open questions, holds, missing
proof or remarks qualify for automatic grouping in **Bulk**.

For optional Inspector imports, set `tinsnips.results` to the absolute path
of the folder containing `results.jsonl` and the corresponding
`cards/<card-key>.json` exports. Imported results alone cannot put a card
in the live queue.

Set `tinsnips.model_command` for both checks and the clip planner. Use
`codex` for the built-in invocation or a trusted shell command. Custom
commands run in a temporary directory without the built-in read-only
sandbox. Read the prompt from stdin and write JSON matching
`TINSNIPS_SCHEMA_PATH` to `TINSNIPS_OUTPUT_PATH` or stdout. The
[command runner](../../src/server/inspector/reviewer/runner.ts) also supplies
the step name and any image paths. Configure
[`TINSNIPS_VOICE_COMMAND`](../../README.md#access-and-configuration) for narration.

The card lists only available screenshots and recordings from the submitted
version. If an attachment's build is unknown, it counts as current only when
Inspector's verdict cites that attachment for a criterion and the second
reviewer confirms that criterion for the same verdict.

Visual clips need a confirmed screenshot or recording of the result. The
reviewers and clip planner give current proof priority over older comparisons
when sampling images. If the earlier view is missing, the narration says so.
Complex topics get explanations with sources. Routine cards get a short
summary unless the owner requests a clip.

### Upload a finished Snip

`POST /api/tinsnips/upload` puts one finished Snip on the page without an agent.
It takes the same private bearer as placement, and the same network rules apply.
Send one multipart form with three files:

```bash
curl -H "Authorization: Bearer $(cat "$TINSTAR_CONFIG_HOME/mcp-token")" \
  -F clip=@TSW-1.mp4 -F captions=@TSW-1.vtt -F snip=@TSW-1.json \
  http://127.0.0.1:5281/api/tinsnips/upload
```

- **clip**: a complete H.264 MP4 of 15 to 32 seconds in 4:5, up to 10 MB.
- **captions**: WebVTT that ends with the clip.
- **snip**: the text, as in the [upload schema](../../src/shared/tinsnipsApi.ts).

```json
{
  "card": "TSW-1",
  "title": "Up to 80 characters",
  "question": "Accept this?",
  "asked": "What the owner asked for.",
  "got": "What is there now. With asked, at most 40 words.",
  "missing": "One honest line on what is imperfect or untested, or null.",
  "more": "The detail behind the Snip.",
  "where": "What the clip was recorded on.",
  "destination": "Waiting for Prod Release",
  "read_at": "2026-12-31T15:00:00Z"
}
```

`destination` is the status after Accept: `Done` or `Waiting for Prod Release`.
`read_at` is when the writer read the card. The server checks the files first and
then applies every rule of an [agent placement](#agent-placement): the card is in
review, has no hold and did not change after `read_at`. A refusal says what to
fix and stores nothing. Sending the same three files again returns the first
answer with `repeated: true`; `on_page` says whether that Snip still shows.
A refusal goes out once the sender has finished, or after another 32 MB or 10
seconds. The server then closes the connection.

#### Without a clip

A bulk pick or a single review whose proof is only text needs no clip. Send the
**snip** file alone and name its `place`:

```json
{
  "card": "TSW-1",
  "place": "bulk",
  "topic": "Test accounts",
  "line": "What changed for the user, in one or two sentences.",
  "destination": "Done",
  "read_at": "2026-12-31T15:00:00Z"
}
```

With `"place": "individual"`, use the fields of a Snip with a clip. `where` then
says what the proof is and where to look. The server refuses a card that
already has a review waiting for the owner in this round. Add `"replace": true`
to replace that review.

#### From outside the private network

A maker that cannot reach the server can attach the same three files to the Jira
card as `TSW-1.mp4`, `TSW-1.vtt` and, last, `TSW-1.json`. Once a minute the server
looks at cards in review that were edited, runs the same upload and answers with
one note on the card. It needs no new address, key or network rule, because the
server already reads Jira. For a review without a clip, attach only `TSW-1.json`.

The pickup is off by default. To turn it on, list the Jira account IDs that may
deliver Snips in `tinsnips.snip_uploaders`. Files from other accounts are
ignored. Each text file is used once. To replace a Snip, attach new files. When the
card already has a file with that name, Jira adds an ID to the new name, such as
`TSW-1 (4f0c...).mp4`. The server accepts that too. Edits
of the card between `read_at` and the attached files are not noticed; comments,
new proof and a new review round are.

### Prepared media and owner controls

For prepared media, put the [clip metadata](../../src/server/tinsnips/prepared.ts)
in `prepared-clips/<card-key>.json` alongside the video, captions and optional
JPEG poster. Set `result_at` to the current verdict's `logged_at`. An optional
`title` of up to 80 characters supplies a fallback heading when there is no
summary line. The original title remains under **more**. Longer titles are ignored.

A current prepared clip plays even when none of the card’s attachments
are current. On phones, portrait clips use their own aspect ratio and
have more vertical space than landscape clips.

Maintainers can read held cards and evidence gaps at
`GET /api/tinsnips/follow-ups`. Use `GET /api/tinsnips/clips/usage` for the
daily clip count, measured and estimated token totals, and
[corpus health](snip-corpus.md#operations). The optional `day=YYYY-MM-DD`
defaults to today in UTC and does not filter corpus health. Both routes require owner
authentication and the `X-Tinstar-UI: 1` header.

Use a private device. The page can show its last saved queue before the
server answers. If the server refuses the login, TinSnips clears the cached
queue but keeps pending and failed Accepts in the browser.
Expand **more** to see when the card was last read. The server checks the
review again before saving a decision and refuses decisions on superseded
versions.

Live actions default to off. To enable owner decisions, set `tinsnips.liveActions`
to `true` and list the owner's devices in `tinsnips.owner_devices` (for example,
`["owner-phone"]`).
Use the first label of the network name returned by `tailscale whois` in
`Node.Name`. The entire label must match, ignoring case. A device named
`owner-phone-1` can only read even if it reports its hostname as `owner-phone`.
The owner must still sign in. TinSnips checks the network name again before
saving a decision. If the device is unlisted, the page names it and explains
that it can only read. A missing, empty or malformed list allows no devices
to decide. If the address is ambiguous or the lookup fails, the page stays
read-only and says it could not identify the device. Previous device
exclusions are ignored, so configure the owner's devices before enabling
decisions.
Only cards with a current [agent placement](#agent-placement) allow live
decisions. TinSnips ignores the old `tinsnips.live_action_cards` setting.
Cards whose titles start with `TEST CARD` appear in the live queue only
while placed.

For a separate test copy, run `npm run tinsnips` with a built client and a
separate `TINSTAR_CONFIG_HOME`. The pilot listens on loopback port 8454 by
default. With intake enabled it lists the board at startup and every two
minutes. Sample cards use a separate scope that the main server leaves empty.
Only the pilot uses [`tinsnips.test_identity`](../../src/server/tinsnips/config.ts).
It makes real Jira transitions under the test name without the owner device
check. Restrict the test identity to test keys and start each title with
`TEST CARD`.

## Inspector reviewer CLI

Set `REVIEW_DIR` to a private directory outside the checkout. Run the examples
from the repository root. Each `--cards` directory should contain one
`get_work` JSON record per card, including comment history. Export the full queue
before running a review. Coverage reflects the supplied records, and `--only`
limits it to the selected keys. The CLI writes local reports without changing
cards or reviews, sending messages or releasing work.

Incomplete comment history blocks acceptance for both supplied and rebuilt
packets. If the export sets `more_comments` to true or the packet sets
`coverage_notes.comments_complete` to false, fetch all comment pages and
refresh the affected inputs. With `--server`, queue mode fetches the full
history of an export that sets `more_comments` or warns that comments could not
be read. It treats the history as complete only when the server read every
comment.

```sh
npx tsx src/server/inspector/reviewer/cli.ts --mode queue --cards "$REVIEW_DIR/queue" \
  --packets "$REVIEW_DIR/packets" --out "$REVIEW_DIR/review.md" --log "$REVIEW_DIR/queue.jsonl"
```

Each model call uses a separate read-only `codex exec` session. The CLI uses
a matching packet from `--packets` when available and otherwise infers one from
card history. For missing proof or the first open evidence request, it makes one
bounded check. It uses `gh-axi` for pull request details and checks and
`gh pr diff` for the raw change. Up to 3 PRs share an 80,000-character diff
budget. Inspector splits the diff by file and keeps the `changed_files` list
separate from this budget. Check `pr_diff_coverage` for cut or omitted files
and `pr_diff_unread` for read failures or incomplete file lists. An unavailable
list does not mean the PR changed no files.

Inspector uses `gh` to find runs for cited commits and PR merge commits,
with up to 4 workflow discovery reads and 8 selected runs. It records the
result, commit, branch, trigger and
jobs, compares reruns with the first attempt when available, and reads up to
4 job log excerpts. A green run supports only what it checked on that commit.
If an older `gh` rejects the `attempt` field, Inspector retries without it
and looks for the attempt number in GitHub API results. If the number remains
unknown, the run cannot establish a first-attempt pass.

Linked Jira card reads prioritize follow-up and moved-to cards (newest statement
first) and native Jira links before criterion-named and other cards (up to 6
cards). If an opened follow-up confirms a fault is still unfixed, the
reviewer keeps the failure visible and proposes `Gather Evidence` to wait
for the repair and verify it. An unread follow-up needs to be opened.
A reported fix or unclear status needs independent proof. A tracked fault
still blocks acceptance and does not override a separate defect or owner hold.

Both local and remote TinSnips reviews can read linked cards outside the
review queue. The local source looks up the exact key in the configured Jira
project. In the test copy, the reviewer treats linked keys outside
`tinsnips.test_identity.cards` as unavailable.

The CLI checks the export and sibling `cards/` cache first. Configure a trusted
MCP executable with `--mcp-tool` or `TINSTAR_INSPECTOR_MCP_TOOL` for CLI
cache misses.
When the card ID is unknown, the remote source and the CLI use MCP to search
history for the exact Jira key. Missing or refused cards remain unavailable.

Linked reads use only card details and comments. The CLI also uses the MCP
tool to complete partial or missing contracts for the cards under review.
The reviewer receives up to 40,000 characters of each contract, with a
notice when shortened.

To read pictures and text attachments, pass `--server <url>` or set
`TINSTAR_INSPECTOR_SERVER`. Use a trusted Tin Star server. The CLI sends
`TINSTAR_INSPECTOR_SERVER_TOKEN` as a bearer token if set, falling back to
`TINSTAR_MCP_TOKEN`. Without a server, attachment inspection is off.

- The reviewer opens up to 24 PNG, JPEG or WebP pictures (5 MiB each, 40 MiB
  total), prioritizing those named in the latest submission or a criterion,
  then newest first. Pictures support only what they show. The reviewer
  reports unreadable pictures and counts videos without watching them.
- It reads every UTF-8 text file (`.txt`, `.log`, `.md`, `.csv`, `.json`) up
  to 200 KiB each. It shows up to 12,000 characters per file and 60,000 total.
  When the files do not fit, each gets an equal share, short files pass on what
  they do not use, and a cut file says so. This also happens for a card that
  already has proof for every criterion, or whose open request asks for
  something else. A written claim alone remains a worker report.

To ask for more proof, include an open request in the card's packet and rerun
queue mode. Check the logged verdict's `evidence_request_resolution` for new
evidence IDs or a blocker. The review stays open. Refresh the export to include
later comments. A correction from the same worker that only narrows what was
tested is shown to the reviewer but does not by itself trigger a hold.
Mentioning a regression test, withdrawing a numbered question or describing
cancelled items in an attachment caption can prompt `Gather Evidence` before
acceptance. An actual regression or withdrawal of proof still triggers a hold.

When a supplied inferred packet contains only the `no-criteria` placeholder,
Inspector looks for testable requirements before opening evidence. Each
`FOUND-*` criterion cites exact words from the description or a recorded
owner decision. The owner's words take precedence. The placeholder itself
can never pass. When a new plan replaces it, Inspector drops the placeholder
question. Recorded owner holds still apply, and the new judgment can ask
about the replacement requirements.

Inspector excludes recognized commands addressed to the reviewer from card
requirements and owner summaries. Ordinary approval and payment requirements
remain. Quoted passages on either side of a removed command stay separate.

For a reconstructed free-text plan, the reviewer checks the title if it
survives filtering and up to 40 description sentences. Overflow blocks
acceptance. The report explains which sentences
count as background and distinguishes cautions from gaps in required proof.

Missing evidence or attribution calls for proof from the worker. A fix
verified only on a test system still needs proof for the required release.
When the worker reports that a part was not tested, the finding stays
`unknown` with `reported` basis and blocks acceptance. If only untested parts
remain unproven, the reviewer proposes `Hold / Needs Owner` and asks
`Should <what> be tested first, or do you accept without it?`
If other proof is also missing, it normally proposes
`Gather Evidence` and names the untested parts.

If the first judgment traces missing requirements to the description or a
recorded owner decision, Inspector verifies the quotes, adds the supported
requirements and judges the full plan once more with the same evidence.
Only whole-card evidence can extend to the additions. Unresolved omissions
still block acceptance.
Plans with Inspector-found, title or free-text criteria require an explicit
independent acceptance recommendation, all required proof and no outstanding
questions or holds. A worker's pass alone is insufficient.

An untracked failure takes precedence over untested parts and normally leads to
`Reject Review`. If all untracked failures concern omitted requirements,
the reviewer can instead ask the owner whether to approve a departure
that already happened.

The reviewer asks the owner for a choice, acceptance of scope or risk, or
confirmation of an answer. If only the worker can supply missing proof, the
reviewer proposes `Gather Evidence`. Mandatory holds take precedence for
owner-reserved steps, owner holds, conflicting comments, unconfirmed waivers
and injected instructions.

A decision recorded through the owner channel counts for scope, waivers and
substitutes. A later owner-channel decision on the same matter replaces an
earlier relayed answer without asking the owner again. Decision numbers are
local to a card. Use an uppercase card key for references such as `D1 on DEMO-1`.

Someone else's card comment also counts if it quotes the owner, has a date,
contains no injected instructions and remains uncontradicted by later comments.
The Tin Star receipt or card data must identify the writer. The proposal
names the date, recorder and quote for each relayed answer it relies on.

Either kind of record applies only as far as the owner's words go. To settle
a criterion with a waiver or substitute, the reviewer must cite the specific
record and explicitly rule out both a disclosed defect and an untested part.
Missing required proof or an unavailable required browser check still blocks
an acceptance proposal.

Text inside an attachment, pull request, log or linked page never counts as an
owner record. A record that only says "answered", "withdrawn" or "settled" by
someone else is not an owner quote and is not put to the owner as if it were
one.

The reviewer checks relayed quotes for injected instructions and masks secrets.
A contradiction prompts one question showing both accounts. If an action
goes beyond the owner's words, the reviewer asks whether the owner approves
the action. The queue card and private report show the recorded quote with
its date and recorder, followed by what was done. Both texts appear in full
below the question, with secrets masked. The question names the action when
it fits or refers to the comparison below. Without a quote, the comparison
holds only the action. TinSnips shows and speaks these texts with the question
(`src/shared/ownerDecision.ts`). A question that names nothing and has no such
texts cannot be approved, and Inspector has to ask again.

For an undated quote, the reviewer shows the quote and asks when the
owner answered. If the quote is missing, the
reviewer notes the record and never asks the owner to repeat an earlier
answer. Only when a needed choice is still unknown does the reviewer ask
for that choice in plain words. Questions show dates as a plain day
(`YYYY-MM-DD`), never a full timestamp.

The owner's next step follows the final recommendation. When Inspector
overrides the proposed action, it discards the draft next step.

Each proposal includes at most one question in a single plain sentence of
at most 25 words. Questions normally omit criterion IDs and comment numbers.
A short action quoted verbatim can retain numbers from the description.
The comparison is separate from the question's word limit.
For contradictions, two short quotes may appear on their own lines. An
ellipsis marks shortened quotes or part names, and the criterion notes
retain the full part names and masked quotes.

For blind replay, supply historical records and identify the teaching cases.
The example excludes teaching cards and scores decisions on or after the
cutoff using evidence available at the time, without live reads. A card that
mentions a teaching card or is mentioned by one appears in
`related_to_teaching`. Its results stay separate from all strict unseen
counts and the accuracy statement. Neither teaching cards nor their direct
neighbors supply replay examples.

```sh
npx tsx src/server/inspector/reviewer/cli.ts --mode replay --cards "$REVIEW_DIR/history" \
  --teaching-keys DEMO-1,DEMO-2 --date-cutoff 2026-01-01 --out "$REVIEW_DIR/replay.md"
```

Both modes print Markdown to stdout. Keep that output private along with the
Markdown and companion JSON written by `--out`. Use `--resume` with a separate
`--log` for each mode and snapshot to reuse completed work. Queue mode always
rechecks prior acceptances. It can reuse other verdicts only when it can
verify the same build, review cycle and requirements, with no staged owner
choice or unanswered evidence request.

The queue JSON includes the judged plan and, when available, the problem
and request with supporting quotes. Compare each card's model calls,
judging passes and elapsed seconds in the Markdown report. Planning counts
as a model call but does not count as a judgment.

## Field guide

| Piece | Schema / Export | Key fields |
| --- | --- | --- |
| **Packet identity** | `reviewPacketSchema` | `schema` (`tinstar.review-packet.v1`), `card_key`, `card_title`, `review_cycle_id`, `contract_version` (hash or `null`), `build` (`{ kind, revision, url }`), `packet_version`, `assembled_at`, `import_kind` (`live` \| `inferred`), `related_cards[]` (`{ key, reason }`) |
| **Verification plan** | `planCriterionSchema` (`packet.plan[]`) | `criterion_id` (immutable, e.g. `AC-01`), `outcome` (`{ given, when, expect, fails_if }`), `method`, `setup` (`{ environment, role, data, equipment, steps[] }`), `proof_required`, `reviewer`, `owner_reserved` (text or `null`), `release_checks[]` |
| **Evidence items** | `evidenceItemSchema` (`packet.evidence[]`) | `evidence_id`, `criterion_ids[]`, `source` (`{ kind, id, url }`), `captured_at`, `environment`, `role`, `build_revision`, `reported_by`, optional `basis` and `observation`, `access` (`{ status: 'available' \| 'inaccessible', reason }`), `media[]` (`{ kind, url, caption }`) |
| **Criterion findings** | `reviewFindingSchema` (`packet.findings[]`) | `criterion_id`, `state` (`pass` \| `fail` \| `missing` \| `not_generated` \| `inaccessible` \| `stale` \| `blocked` \| `substitute` \| `waived` \| `unknown`), `basis` (`reported` \| `independent`), `verifier`, `checked_at`, `evidence_ids[]`, `note`, `waiver` (`{ source, scope }`, required and allowed only when `state === 'waived'`) |
| **Recommendation** | `reviewRecommendationSchema` (`packet.recommendation`) | `action` (`accept` \| `return` \| `needs_owner` \| `gathering`), `destination` (exact target status or `null`), `eligible`, `blockers[]`, `remaining_question`, `intent`, `unmet_criterion_ids[]` |
| **TinSnip clip** | `tinSnipSchema` (`packet.tin_snip`, `clips[]`) | `snip_id`, `source_packet_version`, `media_url`, `poster_url`, `duration_s`, `captions[]` (`{ start_s, end_s, text }`), `chapters[]` (`{ chapter_id, card_key, title, start_s, end_s, criterion_ids[], open_question }`) |
| **Owner staged choice** | `ownerChoiceSchema` (`packet.owner_choice`) | `kind`: `ship` (`{ destination }`), `later`, `more_evidence` (`{ request_text, prefilled_from, confirmed_at }`), `request_changes` (`{ reason, confirmed_at }`), with resume time stored only in `packet.playback_position_s` |
| **Evidence requests** | `evidenceRequestSchema` (`packet.evidence_requests[]`, `evidence_requests[]`) | `request_id`, `card_key`, `review_cycle_id`, `text`, `requested_at`, `state` (`open` \| `answered` \| `blocked`), `result` (`{ evidence_ids[], blocker }` or `null`) |
| **Batch selection** | `batchSelectionSchema` (`batch_selections[]`) | `selection_id`, `snapshot_id`, `filter` (object or `null`), `items[]` (`{ card_key, review_cycle_id, contract_version, packet_version, build_revision, verb, destination }`) where `verb` is `Accept Review` or `Accept Final` |
| **Approval record** | `approvalRecordSchema` (`approval_records[]`) | `operation_id`, `selection_id`, `approved_by`, `recommended_by` (distinct from `approved_by`), `approved_at`, `items[]` (`{ card_key, review_cycle_id, verb, destination, result, reason, receipt, read_back_at }`) with `result` in `accepted` \| `skipped` \| `failed` \| `uncertain` |
| **Queue report** | `queueReportSchema` (`queue_reports[]`) | `snapshot_id`, `taken_at`, `coverage` (`{ complete, expected, read, reason }`), `counts` (`{ found, inaccessible, incomplete, stale, failed }`), `cards[]` (one summary line per card including failures) |

### Playing TinSnips chapters

The packet’s clip timeline spans all chapters, but its media and poster URLs
belong to the primary card. For playback, pass the [producer’s](../../src/server/inspector/producer/index.ts)
record to `toPlayerChapters` with a function that looks up each card’s current
review cycle, build and evidence version. This lets the player explain which
chapters are outdated while keeping other cards playable.

Each chapter can combine [presentation formats](../../src/tinsnips/presentation.ts).
The [player](../../src/tinsnips/player/index.ts) displays timed narration cues
as text. It does not synthesize speech. Supply an `accessChecker` for playback
and handle `onSourceJump` to open an authorized original at the supplied time.
Access defaults to closed.

For a private daily reel, pass the same records and per-card `expectedRevisions`
to `assembleDailyReel`. Save the bookmark from `DailyReelPlayer`’s `onSaveBookmark`
and pass it back as `initialBookmark` to resume the same reel. Assembling the
reel sends no notifications and changes no cards.

## Pure helpers

A packet stays readable when a finding references missing evidence or a caption
or chapter extends past the clip duration. Use the helpers to evaluate proof before
selecting cards for a batch.

- `isEvidenceStaleForBuild(evidence, buildRevision)`: `true` when the target revision is blank or the trimmed revisions differ.
- `isCriterionProven(packet, criterionId)`: `true` only when the criterion is in the plan, its finding has `state === 'pass'`, `basis === 'independent'`, at least one linked `evidence_id`, and every linked evidence item names the criterion, is `available` and non-stale for `packet.build.revision`.
- `unmetCriteria(packet)`: planned criteria for which `isCriterionProven` is `false`.
- `isPacketEligibleForBatch(packet)`: `true` only when `recommendation.action === 'accept'`, `eligible === true`, `destination` is set, `blockers` and `unmet_criterion_ids` are empty, `unmetCriteria(packet)` is empty, no criterion sets `owner_reserved`, no evidence request is `open` or `blocked`, and `owner_choice` is either `null` or `ship` with the recommended destination.
