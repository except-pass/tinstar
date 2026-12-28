# Recording and exporting Snips

Recording runs alongside the existing review service. It does not enable inspection, change the selected model or train a model. The only network submission in the command line tool is an explicit send to the installation that owns the cards.

## Data and access

Under the server configuration root (`TINSTAR_CONFIG_HOME` or the normal Tin Star configuration directory), `tinsnips/corpus.sqlite` holds the `records` table. The indexed identity is `id`. Each row has kind, stage, parent, card, version, at, schema, the canonical JSON record in payload, and its SHA-256 in hash. An identical replay succeeds. An ID conflict returns 409. Objects live in `tinsnips/corpus/objects/<sha256>`. Read them by digest and verify the bytes against it. Keep these files, backups and datasets with the service account (directories 0700 and files 0600). There is no general HTTP download API for corpus objects. The authenticated review page can stream retained clips linked to [remake history](../snip-quality.md).

See the [record and generation schemas](../../src/server/tinsnips/corpus.ts) for the accepted shapes. Schema 1 uses the following fields.

| Field | Meaning |
| --- | --- |
| id, parent | Unique call or event ID and previous attempt or related event ID. Use a new ID for every retry, regeneration or correction. |
| card, group | Card key and optional stable related-work identifier. List other keys in payload.related. |
| kind, stage | attempt for a model call, event for actions and processing. Use separate task names for inspection, writing, narration and planning. |
| at, end, outcome | ISO times and success, failure, refusal or partial, or the recorded action result. |
| version | Review actions carry the [displayed Snip version](../../src/shared/snipVersion.ts) or `unknown`. Placement and prepared media events carry the verdict’s `result_version`. |
| payload | Actual messages, system/developer instructions, tool definitions and results, context, revision, provider, model, parameters, template, outputSchema, usage, raw, parsed, edited and final values as available. Keep tool results in message order. |
| assets | Array of role, hash and restricted. Include source evidence, transcript, storyboard, captions, poster and clip as applicable. Restricted defaults to true. |
| eligible, omissions, quality | Explicit export permission, missing or redacted fields and quality label. Defaults are excluded and unrated. |

The installation checks strings and structured fields for credentials and personal information before writing to the corpus and again before export. Never submit unrelated sessions, account details, secrets, private reasoning, unapproved media or raw environment variables. Inspect binary assets before submission. Text assets must already be sanitized. If material cannot be shared, omit the affected part, name it in omissions and leave eligible false. A digest identifies bytes, it does not grant access.

## Private phrases and street addresses

Keep an optional UTF-8 file named `tinsnips/private-words.txt` under the configuration root on each installation that captures records. Keep it private and out of version control. Put one literal name or phrase per line, for example `Vexa Quibble`. Blank lines are ignored. Matching is case-sensitive and requires no adjacent letter or digit. List the full phrase when a first name is also an ordinary word. Names outside the list can remain in records. A person must explicitly authorize each record before export. Our tools generate record IDs and parent IDs independently of the text, so phrase and address matching skips these identifiers.

The service rereads the list without a restart. A missing file disables phrase matching. If the file cannot be read, pending captures stay in the private outbox and `lastFailure` reports the error. Restore access and the next sweep retries them. Store startup, placement, Accept and Skip continue while the recording worker waits for access.

Even without a list, the cleaner removes a house number followed by one to three words or ordinals in any case and a street suffix. Street, avenue, road, boulevard, highway and parkway match in any case. Way, place, court, drive, lane and all supported abbreviations must be capitalized or uppercase. Matches become `[omitted]` and the record is excluded from training exports.

After installing the cleaner or extending the list, preview and then apply it to existing records and their referenced text objects on the installation that stores them.

```sh
npx tsx scripts/snip-corpus.ts reclean --dry-run
npx tsx scripts/snip-corpus.ts reclean
```

Both commands print counts of scanned records, changed records and distinct changed objects. The service can keep running. Each record keeps its ID and receives a new digest when changed. Shared objects remain until their last reference moves. Repeat the command after an interruption. Binary media, previous exports and backups are unchanged.

## Writer workflow

Run from the repository with Node and the installed development dependencies. Use a private configuration root on the writer machine. For `send`, use the installation’s HTTPS origin (HTTP is allowed only for `localhost`, `127.0.0.1` and `[::1]`) and keep the installation token in the process environment as `TINSTAR_INSTALL_TOKEN`. Never put it in the record or arguments.

```sh
npx tsx scripts/snip-corpus.ts object clip.mp4
npx tsx scripts/snip-corpus.ts stage attempt.json
npx tsx scripts/snip-corpus.ts send "$TINSTAR_ORIGIN"
```

Use the printed object digest in `assets`. A restricted asset excludes the whole attempt from export. Set `restricted: false` only for assets approved for export. Stage prints the attempt ID. Send posts the referenced bytes to `/api/tinsnips/corpus/objects/<sha256>` and JSON to `/api/tinsnips/corpus` using the same bearer as placement. Re-run send after an interruption. Acknowledged records leave `tinsnips/agent-outbox`. The local command drains to the configured local database instead, with no network calls.

An example complete text attempt follows.

```json
{
  "schema": 1, "id": "writer-call-a", "kind": "attempt", "stage": "writing",
  "card": "sample", "group": "tile", "at": "2026-01-01T10:00:00Z",
  "end": "2026-01-01T10:00:03Z", "outcome": "success", "eligible": true,
  "payload": {
    "revision": "snapshot-a", "template": "summary/1", "outputSchema": "plain/1",
    "provider": "fixture", "model": "fixture-v1", "parameters": {},
    "messages": [{"role": "user", "content": "Describe the blue tile."}],
    "raw": "A blue tile.", "final": "A blue tile."
  }
}
```

For remakes, follow the [revision workflow](../snip-quality.md#producing-a-revision). For an ordinary card placement, hand in the attempt before placing the card. Wait for `Recorded writer-call-a` from send or local, then include `"attempt_id": "writer-call-a"` in the placement body. Stage only acknowledges the durable writer queue. If submission fails, resend the same ID and content. A placement without an attempt still works and counts as **generation missing** in manifest quality and as `generationMissing` in owner clip usage.

The review store journals placement identifiers, final review fields, facts and evidence with credentials redacted. The recording worker applies the [private phrase and street address rules](#private-phrases-and-street-addresses) when copying placements, feedback and remake events into the corpus. SQLite WAL lets review writes commit while the worker reads an earlier snapshot. The child process matches prepared clips by card and result_at. Keep the files available through the sweep or submit objects explicitly. For ordinary placements, the response’s `result_version` identifies the verdict. The page returns the server's `snip_version` for Accept, Skip, Send back and Make Snip. Supply an authentic version when available, or the exact displayedText, cycle, revision, resultVersion and clip asset for the shared hash. A correction names the original attempt in parent and its displayed version in payload.originalVersion. Only matching, changed pairs are exported. Give regenerations fresh IDs and record their known parent and payload.generation.

For authorized historical session files dedicated to a Snip, use the following commands.

```sh
npx tsx scripts/snip-corpus.ts trace writer.jsonl sample writing tile
npx tsx scripts/snip-corpus.ts local
```

Trace accepts Claude Code JSONL with request shapes, message blobs and prefix references, or Codex rollout JSONL with response items and usage boundaries. It records the available inputs and outputs as partial. Conversation-only logs lack the complete provider request. Do not assign a multi-card run to a single card. Use a shared source identifier and associate only verified per-card outputs through parent IDs. Missing historical inputs are never generated from current state.

## Operations

The child process streams media into content-addressed storage. Its sweep resumes from SQLite cursors and revisits pending operations. Accept, Skip and Send back come from durable operations including the frozen selection. Make Snip uses the action store's snip_history journal because placement can delete a request. Review decisions do not wait for the corpus. The action store records displayed versions and remake links in `snip_versions`. The worker reads ratings, categories, comments, transcript events, remakes and group snapshots from `snip_feedback_events`. See the [feedback schema](../../src/shared/snipFeedback.ts) and [remake workflow](../snip-quality.md#producing-a-revision). The worker skips blank corrections. Only confirmed transcripts may be training targets. Automatic and deleted events remain in the history.

Automatic capture remains partial. Missing instructions, tool transcripts, raw outputs and clip evidence are listed as omissions. The chapter pilot keeps deterministic render records under its output directory. Unknown generation relationships stay unknown. Automatic calls queue separately in `tinsnips/corpus-outbox`. Speech and render steps carry deterministic metadata. The owner clips/usage response includes corpus attempts, events, outbox and lastFailure. Check server warnings and free space on failure. Restore storage access and let the next sweep retry. Keep completed outbox directories until acknowledged. A missing or unwritable outbox itself requires operator attention. A crash before publication can leave a temporary directory, which is never treated as a complete attempt.

The backup command provides a consistent SQLite snapshot for the corpus store.

For a running backup choose a fresh destination on protected storage.

```sh
npx tsx scripts/snip-corpus.ts backup "$BACKUP_DIR"
```

The command snapshots SQLite with VACUUM INTO and then copies immutable objects. Use a SQLite snapshot for the action database so the backup includes committed WAL changes. Back up pending writer and server queues separately. Restore the snapshot and corpus directory together under tinsnips with the service stopped, restore pending queues, then restart. Replayed IDs deduplicate.

## Dataset

```sh
npx tsx scripts/snip-corpus.ts export "$NEW_DATASET_DIR"
```

All three schema 1 JSONL files preserve `messages` and any supplied `system`, `instructions` and `tools`, along with provenance, split, quality, asset references and eligibility. `examples.jsonl` uses the final output as the target. `corrections.jsonl` contains changed, explicitly linked corrections. `preferences.jsonl` pairs a down-rated original with an up-rated completed remake on the same card only when both attempts have the same nonempty source revision, all four input fields match and the final outputs differ. Both attempts need the corresponding displayed version IDs. Only current explicit ratings count. Clearing a rating removes it from consideration, and group ratings never apply to individual versions. Only complete eligible successes are exported. The manifest lists file hashes and exported row counts. Its stage, outcome, eligibility, quality, partial and omission counts cover all stored records, including events. Related cards and parent chains share a split determined by SHA-256 of the connected group's representative. Re-export the whole dataset when relationships change. The tool prints the manifest and copies only referenced eligible objects. Keep raw events in the protected database.

## Review measurements and known limits

The paired local HTTP Accept check measured 409.1 ms without a sweep and 470.1 ms with a concurrent sweep in a warmed child process. Both accepted the work. The worker recorded both batch items. This single pair does not establish a latency bound.

All 13 checks in the final focused review run passed with a 60-second test timeout, including writer authorization and immutable IDs, a held read during Accept, placement history migration, worker digest lookup, refused selections and content block validation.

Queue, topic and detail answers use the displayed line, prepared title or card title in that order. When a clip digest is missing or the file changes, the answer carries `unknown` immediately. The worker retains the clip bytes and computes the digest for subsequent answers. The file lookup cache is in memory. The corpus persists the ordered clip hashes and source paths in `snip_clip_sources` for remake playback and recovery.

The automatic inspector stays off. Its partial records can lack resolved instructions, tool transcripts, raw output and the link to a later edited verdict (R5). Retry parents can be unknown after a restart or quota pause (R6). A shorter plan or second judgment after a successful call can lose its parent and appear as unknown or retry (R22). Prepared and pilot clips can lack original proof, storyboards or transcripts (R10). A file removed before the sweep or lost before outbox publication cannot be recovered from metadata alone.
