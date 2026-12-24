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
to the owner's Tailscale login in a one-element array. The API checks the
`Tailscale-User-Login` header from the local proxy. Allow the page's exact HTTPS
origin in `TINSTAR_CORS_ORIGINS` if Reach hasn't registered it. The development
proxy strips Tailscale identity headers.

Keep settings, results, clips and pictures under the [private configuration
root](../../README.md#access-and-configuration), outside the checkout.
Set `tinsnips.results` to the absolute path of the folder containing
`results.jsonl` and the corresponding `cards/<card-key>.json` exports.
TinSnips treats a comment labelled `[independent check]` as reported evidence
when assembling a card. The label alone cannot establish independent proof.

After checking the [owner note](../../src/shared/ownerNote.ts), map the card
key in `released.json` at the configuration root to the verdict's exact
`logged_at` string. Without a valid note and matching release, the live result
stays under **Being prepared**. A refreshed result needs its own release.
For an individual decision with a known gap, use the [open-point release
format](../../src/server/tinsnips/openPoints.ts) instead of the timestamp alone.
Name every unproven criterion and check the gap text that approval will record.

To list finished cards by topic without an Inspector result, add `topics.json`
beside `released.json`. Map each card key to its [topic
entry](../../src/server/tinsnips/topics.ts): the topic, one sentence, the
destination, and the approved text version and comment marks. Invalid entries
are ignored, and a card in `released.json` stays out of the topics. A card whose
text or comments no longer match is not listed, and is refused by name if it
changes before acceptance. Accepting a topic needs the same live action
settings as any other decision.

For prepared media, put the [clip metadata](../../src/server/tinsnips/prepared.ts)
in `prepared-clips/<card-key>.json` alongside the video, captions and optional
JPEG poster. Its result timestamp must match the release. An optional `title`
of up to 80 characters replaces the card title in the list, on the open card and
in the group approval. The original title moves under **more**, and search finds
both. A longer title is ignored.

The server may show a card from its last complete read while it reads the card
again. **more** ends with the time of the last read. Every decision reads the
card fresh and is refused if it changed.

Live actions default to off. To enable owner decisions, set `tinsnips.liveActions`
to `true`, list permitted Jira keys in `tinsnips.live_action_cards` and list
devices that may only read in `tinsnips.no_write_hosts`. An empty host list
or a failed `tailscale whois` lookup blocks owner writes.
The live list leaves out cards whose title starts with `TEST CARD` unless their
key is in `tinsnips.live_action_cards`.

For a separate test copy, run `npm run tinsnips` with a built client and a
separate `TINSTAR_CONFIG_HOME`. The pilot listens on loopback port 8454 by
default. Only the pilot uses [`tinsnips.test_identity`](../../src/server/tinsnips/config.ts).
It makes real Jira transitions under the test name without the owner device
check. Restrict both card lists to test keys and start each title with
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

Linked Jira card reads prioritize follow-up and moved-to cards (newest statement
first) and native Jira links before criterion-named and other cards (up to 6
cards). If an opened follow-up confirms a fault is still unfixed, the
reviewer keeps the failure visible and proposes `Gather Evidence` to wait
for the repair and verify it. An unread follow-up needs to be opened.
A reported fix or unclear status needs independent proof. A tracked fault
still blocks acceptance and does not override a separate defect or owner hold.

Configure a trusted MCP executable with
`--mcp-tool` or `TINSTAR_INSPECTOR_MCP_TOOL` to fetch missing linked cards and complete
partial or missing contracts in the export or sibling `cards/` cache. When a contract is
present, the reviewer receives its full text up to 40,000 characters (with a
notice when shortened).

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
