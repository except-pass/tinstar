# Executive report

## Private views

Open **Choose initiatives** to start from a read-only preset or a saved view.
Select initiatives or expand them to pick epics. Selecting every epic saves the
whole initiative, including epics mapped later. A partial selection follows
only the chosen epics while they remain in that initiative.

Use the arrows to reorder initiatives. Epics keep their report order.
**Show through** sets the deepest visible level. **Weekly chart** leaves status
bars visible even when you turn the chart off. **Apply** previews the selection
without saving it. Closing the editor discards unsaved edits.

Select at least one available epic and enter a unique, nonblank name to save.
You can update or rename a saved view, use **Save copy** with a new name,
or confirm **Delete view**. After applying a saved view, **Copy private link**
gives you a bookmark that loads current report data for your login and Jira
project. The link grants no access to other people.

The server recalculates each initiative from the selected epics and omits
detail below the chosen level. **Ungrouped** stays available to the owner
across private views. Both presentation and print exclude it.

**Present** freezes the displayed report until you select **Refresh**.
Esc closes an open detail first. Press Esc again to leave the presentation.

Use **Print report** in the page header to save the selected initiative
summaries as a PDF. During a presentation, use **Print** to save the same
frozen snapshot. The header shows the configured logo and name (or **Tin Star**
by default), Engineering and the snapshot date, without navigation or controls.
The snapshot time appears below the title in Eastern time.

The A4 portrait layout is designed to fit four initiative cards on one page.
Longer views break between cards.

## Shared reporting map

Give active Jira epics the same label, such as `initiative-release-planning`,
to group them and roll up their child tasks on the next complete report
refresh. No manual assignment is needed. After `initiative-`, use one or more
groups of lowercase ASCII letters or digits separated by single hyphens.
Labels on tasks or on Done or Canceled epics alone never create initiatives.
Removing or changing a label updates membership but leaves explicit assignments
and the initiative itself in place.

In **Ungrouped**, assign whole epics under **Unmapped epics** or open
**Manage initiatives** to create or rename initiatives and change explicit
assignments. These changes affect the shared report across private views.
**Present** is unavailable while a change is saving or the view is reloading.
If the connection drops during either step, use **Retry** to reload the same
selection and check the mapping before submitting another change.

## Report setup and API

The owner can read `GET /api/executive-report` and request a refresh with
`?refresh=1`. Success returns `{ ok: true, data: { report } }`.
This uses the configured Jira work observation and its page
budget. Configure both Task and Epic issue type IDs in the work source.

Copy [the example](executive-report.example.json) to `executive-report.json`
in the private server config directory. Use the Jira cloud ID for `siteId`,
the numeric project ID for `projectId`, and numeric issue IDs as strings for
`epicIds`. Preserve initiative IDs across renames. Array order sets the default
initiative order. Change `revision` with each manual edit. The
`executive` and `product` fields select built-in views. Labels match exactly.
Conflicting assignments appear in Ungrouped until corrected.

On a complete, verified owner report read, the server reconciles
[initiative labels](#shared-reporting-map) once per snapshot under the registry
lock without writing back to Jira. It matches by exact label first, never by
title. It preserves custom display
names, order, icons, audience settings, and explicit mappings. A new label
joins a manual group when exactly one group explicitly maps active epics
carrying it, the group has no label rule, and none of its active mapped epics
has a competing label claim. Unmapped epics with competing claims appear in
Ungrouped without blocking that match. If no group qualifies, discovery creates
an initiative with a title derived from the suffix and creation defaults
(`executive: false`, `product: false`), making it
available in **All initiatives** and **Choose initiatives** without altering
curated audience views. No-op refreshes do not rewrite the registry or advance
`revision`. Unknown or additional registry fields are preserved. Incomplete,
stale, failed, or wrong-project reads never mutate the registry.

To show a brand on the report, add a top-level `brand` object with `name` and
`logoUrl` to the private registry. Registry edits preserve these settings.
Reports omit `brand` when the registry leaves it out.

The server retains the latest complete, verified project read in memory.
After a restart, a full board read can supply this snapshot before anyone
opens Executive. If a card changes afterward or a refresh fails or is
incomplete, the server can return the snapshot grouped by the current
registry with `stale: true`. Keep the original `observedAt` and warnings visible.

The server removes issues known to have left the project and children of
missing epics from the snapshot. Discard data on loss of access. Without
a verified snapshot or a valid registry, the report is unavailable.

Coverage counts tasks in Done or Review. Completion history compares the
seven Eastern calendar days ending on `asOf` with the preceding seven.
A Done task without a usable resolution time still counts toward coverage,
but the report flags incomplete history and skips the weekly comparison
in that initiative's sentence. Use `reportInitiative` with the selected epics
and `asOf` to recalculate metrics and supporting task IDs.

An owner may also send `PATCH /api/executive-report/registry` with the
current `revision` and a nonempty `changes` array. Supported changes are `create`
(name, purpose, icon), `rename` (initiativeId, name), `map` (epicId,
initiativeId) and `unmap` (epicId), each identified by its `op` field.
The server replaces the private file atomically after projecting the batch.
Success returns `{ ok: true, data: { report } }`. A concurrent edit returns HTTP 409 with
`{ ok: false, error: { code, message, details: { revision } } }`. Refresh before trying
again. Use the report's `registryRevision` as the next `revision`.
Unmapping removes explicit assignments only. Jira labels remain authoritative.

## Optional status sentences

Each initiative starts with a computed sentence. **Ungrouped** has no sentence.
Leave `TINSTAR_EXECUTIVE_DRAFT_COMMAND` unset to disable automatic drafting.
To enable drafting, set it to an absolute path to a trusted local executable.
The server sends the report first, then runs one command at a time with
an empty environment, the service account's OS permissions and a 60-second
limit. At initiative depth there are no visible source titles, so the server
skips drafting.

Read one JSON object from stdin with these fields.

- `initiative` is the initiative name.
- `values` contains numeric `done`, `review`, `inProgress` and `notStarted`
  counts across the selected epics in this initiative. When the weekly chart is on and history is
  complete, it also contains `doneThisWeek` and `doneLastWeek`.
- `items` contains all visible sources sorted by ID. At task depth each has `id`,
  `title` and `stage` (Done, Review, In Progress or Not Started). Tasks finished
  in the past week also have `finishedThisWeek: true`. At epic depth each
  item has `id`, `title` and `counts` with the four stage totals.
  No owner, issue key, link or comment is included.

Write a single JSON object to stdout. For example, given a finished inventory
and labels in review, the command could return
`{"sentence":"Inventory is complete and labels are in review.","ids":["inventory","labels"]}`.
Cite at least one supplied ID and use each ID at most once. For a completion
claim, cite a Done task or, at epic depth, an epic with at least one task
and all tasks Done. Keep the sentence on one line, ending in
`.`, `?` or `!`, with at most 30 words and 300 characters.

Use placeholders such as `{review}` for numbers. The server fills them from
`values`. A placeholder cannot touch a letter or another placeholder.
Omit Unicode number characters, percentages, number words and quantities
such as “a couple”, “most”, “all of” and “every”. Avoid dates, capitalized
month names, weekdays and relative days. The verb “may” is allowed.
The server refuses “released”, “shipped”, “approved”, “certified”, “went live”,
“is live”, “are live” and “now live”. The nouns “release”, “approval” and
“certification” are allowed.

Code cannot prove the meaning of a sentence; the sources are named and visible in the menu.

Errors, timeouts and refused answers leave the computed sentence in place.
Opening, applying or refreshing an unchanged view reuses the result. A crash
or timeout allows one retry on the next opening after 30 minutes. A refused
answer gets no retry. An accepted draft appears automatically in the open
report while Present keeps its frozen snapshot.

Open the card’s **•••** menu to see the current sentence and its sources.
If a draft arrives while you type, the sentence and sources update together
and your text stays in the editor. To replace the sentence, enter up to
30 words and 300 characters on one line, ending with a period, question
mark or exclamation point. Select **Save update** after editing.
Sources remain readable during refresh and on stale snapshots, with editing
disabled. Present and print keep only the displayed text.

Private records under `executive-sentences` in the configuration directory
separate owners, Jira projects, initiatives, epic selections, detail levels
and weekly chart settings.
A saved owner sentence takes precedence until the evidence changes,
including a visible title, membership, task status or finish date.
