# Executive report

The owner can read `GET /api/executive-report` and request a refresh with
`?refresh=1`. Success returns `{ ok: true, data: { report } }`.
This uses the configured Jira work observation and its page
budget. Configure both Task and Epic issue type IDs in the work source.

Copy [the example](executive-report.example.json) to `executive-report.json`
in the private server config directory. Use the Jira cloud ID for `siteId`,
the numeric project ID for `projectId`, and numeric issue IDs as strings for
`epicIds`. Preserve initiative IDs across renames. Edit the file to change
membership or display order and change `revision` with each edit. The
`executive` and `product` fields select built-in views. Labels match exactly.
Conflicting assignments appear in Ungrouped until corrected.

To show a brand on the report, add a top-level `brand` object with `name` and
`logoUrl` to the private registry. Registry edits preserve these settings.
Reports omit `brand` when the registry leaves it out.

GET returns the report in `data`. If a refresh fails, the server may return
retained issues grouped by the current registry with `stale: true`. A missing
or invalid registry makes the report unavailable. Keep `observedAt` and warnings visible.
Each complete project read removes missing issues and children of missing
epics from the dated fallback. Discard data on loss of access.

Coverage counts tasks in Done or Review. Completion history compares the
seven Eastern calendar days ending on `asOf` with the preceding seven.
A Done task without a usable resolution time still counts toward coverage,
but the report flags incomplete history and skips the weekly comparison
in that initiative's sentence. Use `reportInitiative` with the selected epics
and `asOf` to recalculate metrics and supporting task IDs. Ungrouped is
owner-only and independent of those selections.

An owner may also send `PATCH /api/executive-report/registry` with the
current `revision` and a nonempty `changes` array. Supported changes are `create`
(name, purpose, icon), `rename` (initiativeId, name), `map` (epicId,
initiativeId) and `unmap` (epicId), each identified by its `op` field.
The server replaces the private file atomically after projecting the batch.
Success returns `{ ok: true, data: { report } }`. A concurrent edit returns HTTP 409 with
`{ ok: false, error: { code, message, details: { revision } } }`. Refresh before trying
again. Use the report's `registryRevision` as the next `revision`.
Unmapping removes explicit assignments only. Jira labels remain authoritative.
