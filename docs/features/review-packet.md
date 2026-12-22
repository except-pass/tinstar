# Review Packet (`tinstar.review-packet.v1`)

Shared read model for the Tin Star Inspector, TinSnips clips, phone feed, and
batch review workflows. Defined in [reviewPacket.ts](../../src/shared/reviewPacket.ts)
with invented sample records in [reviewPackets.v1.json](../../src/shared/fixtures/reviewPackets.v1.json).

The record is purely descriptive: nothing in it transitions a card, submits a
review, or acts on Jira. The schemas preserve unknown fields so older readers can
parse records with extra fields.

The `build` identifies any deliverable. Its `kind` says what it is, for example a document.
Build, evidence, clip and poster URLs allow up to 2,048 characters and must be
credential-free HTTP(S) URLs or same-origin relative paths.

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

Packets without a handoff plan are marked `inferred`. Cards sharing a GitHub
pull request link to one another and retain separate findings.

## Inspector reviewer CLI

Set `REVIEW_DIR` to a private directory outside the checkout. Run the examples
from the repository root. Each `--cards` directory should contain one
`get_work` JSON record per card, including comment history. Export the full queue
before running a review. Coverage reflects the supplied records, and `--only`
limits it to the selected keys. The CLI writes local reports without changing
cards or reviews, sending messages or releasing work.

```sh
npx tsx src/server/inspector/reviewer/cli.ts --mode queue --cards "$REVIEW_DIR/queue" \
  --packets "$REVIEW_DIR/packets" --out "$REVIEW_DIR/review.md" --log "$REVIEW_DIR/queue.jsonl"
```

Each fresh review uses a separate read-only `codex exec` session. The CLI uses
a matching packet from `--packets` when available and otherwise infers one from
card history. For missing proof or the first open evidence request, it makes one
bounded check. PR reads use `gh-axi` (up to 3 PRs) and GitHub Actions run reads
use `gh` (up to 8 selected runs plus up to 4 workflow discovery reads,
recording result, commit, branch, trigger and jobs).
Linked Jira card reads prioritize follow-up and moved-to cards (newest statement
first) and native Jira links before criterion-named and other cards (up to 6
cards). A return resting on an unopened follow-up card becomes a request to
gather that proof. Configure a trusted MCP executable with `--mcp-tool` or
`TINSTAR_INSPECTOR_MCP_TOOL` to fetch missing linked cards and complete partial
or missing contracts in the export or sibling `cards/` cache. When a contract is
present, the reviewer receives its full text up to 40,000 characters (with a
notice when shortened). To inspect attached PNG, JPEG, or WebP pictures (up to 24
per card, 5 MB each and 40 MB total), the reviewer prioritizes pictures named
in the latest submission or a criterion, then newest first. To enable inspection,
pass `--server <url>` or set `TINSTAR_INSPECTOR_SERVER`. Otherwise the reviewer
reports that picture inspection is off.

To ask for more proof, include an open request in the card's packet and rerun
queue mode. Check the logged verdict's `evidence_request_resolution` for new
evidence IDs or a blocker. The review stays open. Refresh the export to include
later comments that can cancel a recommendation.

For blind replay, supply historical records and identify the teaching cases.
The example excludes teaching cards from scoring, evaluates their direct
neighbors as a separate `related_to_teaching` group (without lessons or
examples from tied cards, and with separate counts never summed into the
strict unseen metrics or accuracy statement), and scores strict held-out
decisions on or after the cutoff using reconstructed as-of evidence without
live PR or Jira reads. The reviewer can mark free-text sentences (up to 40) as
background context so they do not count as criteria. Same-worker comments
that only narrow what was tested are shown to the reviewer without cancelling
a positive proposal by themselves.

```sh
npx tsx src/server/inspector/reviewer/cli.ts --mode replay --cards "$REVIEW_DIR/history" \
  --teaching-keys DEMO-1,DEMO-2 --date-cutoff 2026-01-01 --out "$REVIEW_DIR/replay.md"
```

Both modes print Markdown to stdout. Keep that output private along with the
Markdown and companion JSON written by `--out`. Use `--resume` with a separate
`--log` for each mode and snapshot to reuse completed work.

## Field guide

| Piece | Schema / Export | Key fields |
| --- | --- | --- |
| **Packet identity** | `reviewPacketSchema` | `schema` (`tinstar.review-packet.v1`), `card_key`, `card_title`, `review_cycle_id`, `contract_version` (hash or `null`), `build` (`{ kind, revision, url }`), `packet_version`, `assembled_at`, `import_kind` (`live` \| `inferred`), `related_cards[]` (`{ key, reason }`) |
| **Verification plan** | `planCriterionSchema` (`packet.plan[]`) | `criterion_id` (immutable, e.g. `AC-01`), `outcome` (`{ given, when, expect, fails_if }`), `method`, `setup` (`{ environment, role, data, equipment, steps[] }`), `proof_required`, `reviewer`, `owner_reserved` (text or `null`), `release_checks[]` |
| **Evidence items** | `evidenceItemSchema` (`packet.evidence[]`) | `evidence_id`, `criterion_ids[]`, `source` (`{ kind, id, url }`), `captured_at`, `environment`, `role`, `build_revision`, `reported_by`, `access` (`{ status: 'available' \| 'inaccessible', reason }`), `media[]` (`{ kind, url, caption }`) |
| **Criterion findings** | `reviewFindingSchema` (`packet.findings[]`) | `criterion_id`, `state` (`pass` \| `fail` \| `missing` \| `inaccessible` \| `stale` \| `blocked` \| `substitute` \| `waived` \| `unknown`), `basis` (`reported` \| `independent`), `verifier`, `checked_at`, `evidence_ids[]`, `note`, `waiver` (`{ source, scope }`, required and allowed only when `state === 'waived'`) |
| **Recommendation** | `reviewRecommendationSchema` (`packet.recommendation`) | `action` (`accept` \| `return` \| `needs_owner` \| `gathering`), `destination` (exact target status or `null`), `eligible`, `blockers[]`, `remaining_question`, `intent`, `unmet_criterion_ids[]` |
| **TinSnip clip** | `tinSnipSchema` (`packet.tin_snip`, `clips[]`) | `snip_id`, `source_packet_version`, `media_url`, `poster_url`, `duration_s`, `captions[]` (`{ start_s, end_s, text }`), `chapters[]` (`{ chapter_id, card_key, title, start_s, end_s, criterion_ids[], open_question }`) |
| **Owner staged choice** | `ownerChoiceSchema` (`packet.owner_choice`) | `kind`: `ship` (`{ destination }`), `later`, `more_evidence` (`{ request_text, prefilled_from, confirmed_at }`), `request_changes` (`{ reason, confirmed_at }`), with resume time stored only in `packet.playback_position_s` |
| **Evidence requests** | `evidenceRequestSchema` (`packet.evidence_requests[]`, `evidence_requests[]`) | `request_id`, `card_key`, `review_cycle_id`, `text`, `requested_at`, `state` (`open` \| `answered` \| `blocked`), `result` (`{ evidence_ids[], blocker }` or `null`) |
| **Batch selection** | `batchSelectionSchema` (`batch_selections[]`) | `selection_id`, `snapshot_id`, `filter` (object or `null`), `items[]` (`{ card_key, review_cycle_id, contract_version, packet_version, build_revision, verb, destination }`) where `verb` is `Accept Review` or `Accept Final` |
| **Approval record** | `approvalRecordSchema` (`approval_records[]`) | `operation_id`, `selection_id`, `approved_by`, `recommended_by` (distinct from `approved_by`), `approved_at`, `items[]` (`{ card_key, review_cycle_id, verb, destination, result, reason, receipt, read_back_at }`) with `result` in `accepted` \| `skipped` \| `failed` \| `uncertain` |
| **Queue report** | `queueReportSchema` (`queue_reports[]`) | `snapshot_id`, `taken_at`, `coverage` (`{ complete, expected, read, reason }`), `counts` (`{ found, inaccessible, incomplete, stale, failed }`), `cards[]` (one summary line per card including failures) |

## Pure helpers

A packet stays readable when a finding references missing evidence or a caption
or chapter extends past the clip duration. Use the helpers to evaluate proof before
selecting cards for a batch.

- `isEvidenceStaleForBuild(evidence, buildRevision)`: `true` when the target revision is blank or the trimmed revisions differ.
- `isCriterionProven(packet, criterionId)`: `true` only when the criterion is in the plan, its finding has `state === 'pass'`, `basis === 'independent'`, at least one linked `evidence_id`, and every linked evidence item names the criterion, is `available` and non-stale for `packet.build.revision`.
- `unmetCriteria(packet)`: planned criteria for which `isCriterionProven` is `false`.
- `isPacketEligibleForBatch(packet)`: `true` only when `recommendation.action === 'accept'`, `eligible === true`, `destination` is set, `blockers` and `unmet_criterion_ids` are empty, `unmetCriteria(packet)` is empty, no criterion sets `owner_reserved`, no evidence request is `open` or `blocked`, and `owner_choice` is either `null` or `ship` with the recommended destination.
