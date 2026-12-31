# Event Publisher

A standalone publisher for First Mate task and worker observations,
[Jira ticket changes](#receive-jira-ticket-changes), GitHub pull requests and cmsandbox tags, the revision
answering at the deployment endpoint, operator-recorded mate migrations, and
[manual resource availability](state-publishers.md#manual-operator-state).
All sources share one SQLite journal and terminal reader.

## Start on the farm host

Use Node 22.13 or later, GNU `timeout`, and the tools required by the configured
First Mate installation, including `jq` and `tasks-axi` on the service's PATH.

```sh
cd event-publisher
npm ci
export PATH="$PWD:$PATH"
export EVENTS_CONFIG="$HOME/srv/event-publisher/config.json"
export EVENTS_DB="$HOME/srv/event-publisher/journal.sqlite"
mkdir -p -m 700 "$HOME/srv/event-publisher"
```

Create the configuration at `$EVENTS_CONFIG`. Use one stable ID for each
independently readable home. The paths and ID below are synthetic.

```json
{
  "homes": [
    {
      "id": "example-west",
      "path": "/srv/example-west",
      "codeRoot": "/srv/firstmate-code"
    }
  ]
}
```

`codeRoot` defaults to the home path. Use the directory containing the installed
`bin/` read interfaces. A home defaults to live mode. For synthetic inputs, set
`"mode": "fixture"` and use a separate journal. Keep the database and its SQLite
sidecars in a private directory outside the checkout. The writer requires a
directory owned by the service account, with group and other write access
disabled. Use a path with no directory symlinks and with parent directories
protected from replacement by other users. This prevents another account from
replacing the checked journal or planting SQLite sidecars before SQLite opens
them. Existing journal and sidecar files must be regular files owned by the
service account with owner-only access.
The journal binds each home ID to its resolved path on first registration.
Existing journals retain that one-to-one binding. Start a new journal to
change the ID or path in a binding. The collector retries unresolved homes on subsequent
passes and checks the journal binding before reading them.

```sh
events serve --interval 20
```

The First Mate and deployment endpoint polling interval defaults to 20 seconds
and accepts whole seconds from 15 through 3600. GitHub has its own cadence.

On restart, `events serve` checks each GitHub source independently, including
linked PRs, release tags, workflow runs and each `latestOnBranch` source.
To conserve API quota while the ETag cache is empty, it waits until ten minutes
after that source's last recorded pass (`last_attempt_at`), even if the pass
was partial or deferred. New sources and those already due start without
this delay. Normal polling intervals apply after the first pass.

Leave one polling collector running per journal. In a second terminal, add the
`event-publisher` directory to `PATH` and export the same `EVENTS_DB` before
starting the tail. Ctrl-C stops either process. The collector finishes
an in-progress bounded read before exiting. When the shared SQLite journal is
temporarily busy or locked, `serve`, `relay`, and `subscribe` retry the affected
journal step with short capped backoff without repeating network reads.
If retries continue for at least a second, the process logs once and then
reports whether the lock cleared when retries end. If a poll, relay or
subscriber encounters another journal fault, such as a missing path, denied
access, a corrupt file or a full disk, the process exits and reports the cause.

```sh
events sources
events watch --source firstmate
events watch --type worker
events watch --entity 'firstmate:task:example-west:sample-a'
```

First Mate captures a baseline on first attach. The tail shows changes as later polls commit
them, with one line per changed field. It also reports health changes to
stderr. Use the sequence number as a replay cursor. Pass the `event:…` ID
shown on the same line to `events inspect`.

```sh
events replay --last 100
events replay --after 42 --json
events watch --after 42 --json
events inspect 'event:61b7b914-c227-43fe-be7a-10754f266230'
events sources
```

`--after` is exclusive. A watch without it starts at the current journal tip.
Watch and replay both accept the same filters. The text view marks replays,
fixture events, and controlled migration receipts. In JSON mode,
`source.mode` identifies live and fixture data for polling sources and routing.
Replay notices go to stderr so the JSON payloads stay identical.

The optional [JetStream journal relay](jetstream.md) publishes selected
events to Tin Star's engineering broker and reports transport progress in
`events sources`. [JetStream subscribers](subscribers.md) use the same CLI
for local Mate and webhook delivery status. The [state publishers](state-publishers.md)
provide the exact subjects used by [Jira work waits](work-waits.md).

## Observe cmsandbox production tags

On Hulk, set `"github": { "cmsandboxTags": true }` in the publisher configuration.
Keep any other keys already in `github`. This source can run on its own or
alongside other sources. The observer uses the service account's existing
authenticated `gh` CLI with read access to `fortresspower/cmsandbox`. It reads
all pages of GitHub's tag catalog and keeps refs named `vMAJOR.MINOR.PATCH`.
With tag-only observation, it waits 90 seconds after each pass,
independently of fleet reads. It uses conditional GETs and shares the
linked-PR observer's quota reserve and backoff. See
[release state setup](state-publishers.md#release-and-deployment) to also
publish the current release state.

The first complete inventory establishes a baseline without emitting
`tag.pushed`. An unchanged inventory produces no new ref events on restart.
The latest tag can still qualify for a deployment event on either pass.
Baseline tags never enter the pending list. Subsequent
`tag.pushed` events name the repository, tag, commit SHA and time the publisher
observed it. A move to a SHA with no recorded push emits a push with action
`moved` and the previous SHA in `change.before`. Returning to an already
recorded SHA or reappearing at the same SHA after an absence journals
`tag.ref.changed`. Two complete inventories must agree
that a known tag is missing before the publisher journals `tag.deleted`.
The baseline and events commit together in SQLite. Polling can observe refs
that persist through a read and can miss changes that come and go between
polls.

After recording a push, the publisher reads Hulk's existing loopback Releases
projection and journals `tag.evidence.updated` against the original event ID
when evidence changes for that exact tag and SHA. PR evidence identifies the
consecutive tag range and any separately confirmed ancestry for card-linked
PRs. Card links come from the projection's verified active associations, and
component runs include the attempt, workflow status and freshness. Incomplete
reads retain last-known entries where the source has no conclusive update.
Retained runs are marked `last_known` when fresh run evidence is unavailable.
The publisher checks at most one due push whose tag and SHA still match the
latest inventory and whose tag has no pending absence. Due enrichment continues
when an inventory read fails, and `events sources` still reports the inventory
failure. Complete evidence with finished runs is checked less often.
A tag and its Actions runs describe release activity. PROD delivery requires
separate verification. The observer only writes to the journal.

Each successful inventory poll checks every pending release and the latest
`vX.Y.Z` tag if still unannounced. Newly created tags stay pending across restarts
and newer tags until announced or expired. Moved or deleted tags are ineligible.

For each eligible tag, the observer checks three deploy workflows in
`fortresspower/cmsandbox` — `Release applications`, `Release RA applications`,
and `Release RA then Manager`. Each requires a `push` run for the exact tag
and commit SHA. The fourth workflow, `Release production`, accepts the same
`push` match or a `workflow_run` or `workflow_dispatch` with the tag as
`head_branch` or as a distinct token in `display_title` or `name` (never matching
a run whose `head_branch` names a different `vX.Y.Z` tag). These
non-push runs must have been created no earlier than one minute before
the first matching deploy run.

The observer waits for all matching runs to finish and uses the latest
attempt by start time for each workflow. The latest `Release production`
attempt must start at or after the last deploy update (`updated_at`).
An initial `push` attempt must start strictly later. The observer withholds
the event if the tag and SHA are disputed or the workflow search is incomplete.
Once a newer tag exists, observation ends seven days after the publisher
first observed the older tag's creation. The latest tag has no time limit.
Each successful inventory reports the number of expired, unannounced tags
in `counts.dropped_deployments` on `github:cmsandbox-tags`. Expiration alone
leaves health `ok` and `reason` null.

The journal records `cmsandbox.release.deployed` once per repository and tag
with a stable `event_id` derived from `repo` and `tag`. Its `change.after` payload carries
`repo`, `tag`, `sha`, `outcome`, and
`workflows` (`name`, `conclusion`, `run_attempt`, `run_url`). The outcome is
`succeeded` when all four workflows succeed, `failed` when none of the three
deploy workflows succeed, and `partial_failure` otherwise. A rerun that
changes the outcome after announcement produces no further event. See
[JetStream webhook subscribers](subscribers.md#webhook) to forward this fact to
an owner-operated release webhook.

```sh
events sources
events watch --source github --type tag
events replay --source github --type tag --after 0 --json
```

The [Main wake check](cmsandbox-tag-wake.md) reads the tag feed.

## Observe linked GitHub pull requests

Add an explicit repository allowlist to the publisher configuration, for example
`"github": { "repositories": ["example/project", "sample-org/other-project"] }`.
Entries match exact repositories, ignoring case. The adapter appears as
unconnected when the allowlist is absent or empty.
The publisher uses the service account's authenticated `gh` CLI on PATH. It
selects PRs from verified links in the latest accepted live First Mate task
inventory and filters them by the allowlist. During a fleet outage, prior links
remain in journal history and cannot authorize fresh reads.

The collector rotates through at most four linked PRs per pass and waits five
minutes after each pass. It requests one REST endpoint for the PR and one for
the check runs of its exact head SHA in the base repository. The collector keeps ETags in
memory and sends conditional requests. It pauses when the shared core quota
reaches a 1,000-request reserve, receives HTTP 429, or receives a positive
`Retry-After` delay in seconds.
`events sources` reports the linked, observed, failed and deferred PR counts.
Long lists take multiple passes. Unavailable task-link discovery or check reads
are reported in source health. Verified PR fields are journaled even when check
reads fail, and the last verified check baseline is retained for the same head.
Paginated or incomplete check inventories are reported as unavailable. Check
statuses posted only through the legacy commit-status API or another repository
are outside this coverage.
The service checks every accepted sample's exact repository and PR number.
PR identity is `owner/repo#number`, so a rename or transfer that changes the
slug starts a new identity.

```sh
events watch --source github --type pr
events replay --type pr --entity 'github:pr:example/project#12' --last 20
events inspect '<event-id-from-watch>'
```

The first verified sample reports `pr.observed`. Later samples can report
`pr.opened` (a closed PR observed open), `pr.closed`, `pr.merged`,
`pr.updated`, and check-run changes. A head change starts a new head-scoped
check observation. The envelope records the observed head SHA and includes
the merge SHA only for a merged PR. Titles, bodies and check output stay out of
the journal. Polls can miss changes between samples.

GitHub webhook ingestion is deferred. Registering a repository or organization
webhook requires repository or organization admin permission, a new shared
secret, and a new authenticated public route. None was granted for this phase.

1. Provision a dedicated public HTTPS POST route for GitHub deliveries and
   give the receiver a new shared secret through its runtime configuration.
2. Have an admin register the route and secret on the approved repositories or
   organization with JSON payloads for `pull_request`, `check_run`, and `release`.
3. Verify `X-Hub-Signature-256` over the exact request bytes before parsing.
   Enforce the approved repository allowlist and event types, including for
   organization-wide deliveries.
4. Deduplicate `X-GitHub-Delivery` in the same transaction as the normalized events.

[GitHub delivery verification](https://docs.github.com/en/webhooks/using-webhooks/validating-webhook-deliveries)

## Observe the revision answering at the deployment endpoint

Set `"deployment": true` to enable the existing loopback GET at
`http://127.0.0.1:5281/api/deployment`. It can run independently or beside First
Mate. The source and subject identify the endpoint URL on the observing host.
The first read emits `deployment.running.observed` for the build SHA answering
at that URL. Later differences
emit `deployment.revision.changed` with the previous and current SHA.

```sh
events sources
events watch --source deployment --type deployment
events replay --type deployment --last 10 --json
```

A verified read gives the running-revision source `ok` health. An unavailable
endpoint or unknown SHA leaves the last verified revision in the journal.
Deployment lifecycle (attempts, smoke, failure and rollback) stays unconnected
because the deploy audit is an owner-only file on the deployment host and
the publisher has no read-only reader there. Connecting lifecycle coverage
requires an approved read-only path to the deployment host's audit and failure
marker. See [floor deploy failure recovery](../docs/features/floor-deploy.md#failure-recovery)
for their locations. PR membership remains unknown.

### Synthetic deployment lifecycle fixture

Run from the repository root. The parser reads synthetic audit JSONL and the
separate failure marker format. It emits `deployment.started` for deployment
receipts, `deployment.smoke_passed` for passing smoke, and `deployment.gate_failed`
with the phase and revision from the failure marker. A passing smoke can come
from a check-only run, so the audit cannot establish deployment completion.
Every replayed event is labeled `fixture`.

```sh
fixture_dir=$(mktemp -d)
node --input-type=module - "$fixture_dir/journal.sqlite" <<'EOF'
import { readFileSync } from 'node:fs'
import { parseFloorAudit } from './event-publisher/deployment.js'
import { Journal } from './event-publisher/journal.js'

const journal = new Journal(process.argv[2])
const source = {
  source_id: 'deployment:lifecycle-fixture', provider: 'deployment',
  type: 'deployment', mode: 'fixture', home_path: null,
  coverage: 'synthetic deployment audit and failure marker', command: 'fixture',
}
const fixtures = './event-publisher/test/fixtures'
const observations = parseFloorAudit(readFileSync(`${fixtures}/deployment-audit.synthetic.jsonl`, 'utf8'), {
  target: 'fixture-floor',
  failureMarker: readFileSync(`${fixtures}/deployment-failure.synthetic.txt`, 'utf8'),
})
const observedAt = new Date().toISOString()
journal.registerSources([source])
for (const { event_type, ...record } of observations) {
  journal.recordProviderPoll(source, {
    startedAt: observedAt, observedAt, health: 'ok', reason: null, counts: { observed: 1 },
    entries: [{ ...record, startedAt: observedAt, observedAt, related: [] }],
  }, (_before, after) => ({ changes: [{ event_type, change: { after } }] }))
}
journal.close()
EOF
event-publisher/events replay --db "$fixture_dir/journal.sqlite" --source deployment --last 10 --json
```

## Receive Jira ticket changes

Add one `jira` source to the publisher configuration. It can run alone or beside
`homes`. The IDs below are examples. Get the cloud, project and field IDs from
the real Jira project. The five required field mappings identify Owner, Decision Questions and
the three Waiting For fields.

```json
{
  "jira": {
    "site": "https://example.atlassian.net",
    "cloudId": "11111111-2222-4333-8444-555555555555",
    "projectId": "12345",
    "fields": {
      "owner": "customfield_12001",
      "decisions": "customfield_12002",
      "blockerType": "customfield_12003",
      "blockerTarget": "customfield_12004",
      "blockerCondition": "customfield_12005"
    },
    "catchup": false,
    "catchupLookbackMinutes": 60,
    "dependencyNotices": true,
    "suppressSelfComments": true
  }
}
```

`dependencyNotices` defaults to `true` once `fields.blockerTarget` is configured,
and `suppressSelfComments` defaults to `true`. Set either flag to `false` to
disable dependency-change notices or self-comment filtering without removing
[direct Jira Owner delivery](jetstream.md#direct-jira-owner-delivery).
See the same guide for `selfStatusOwners` in the Owner routing file.

Inject the admin webhook secret into `EVENTS_JIRA_WEBHOOK_SECRET` at process
start from Clavis. Run `events serve` to open the fixed loopback listener at
`http://127.0.0.1:18573/webhooks/jira`.
Give Jira the approved public HTTPS URL
that proxies only this pathname, with the request bytes and Jira headers preserved.
The listener ignores query parameters such as Jira's `triggeredByUser`.
Use Jira JQL to restrict issue creation, issue updates, and comment creation to
one immutable project ID. Include the JSON body and also select
`issuelink_created` and `issuelink_deleted`. Either link event can arrive from
other projects, so the publisher checks project scope before writing to the
journal. [Atlassian webhook filtering](https://developer.atlassian.com/cloud/jira/platform/webhooks/#available-webhook-events)
Use a distinct secret for this registration. To retire or rotate it, disable or
update the registration before removing or replacing the Clavis value.
Inject the Tin Star Jira service account's read token into
`EVENTS_JIRA_READ_TOKEN` the same way. The publisher uses it as a Bearer
credential for read-only requests to the configured Jira site and keeps it
out of configuration files, journals, and logs. For credential requirements
when enabling additional sources, see [direct Jira Owner delivery](jetstream.md#direct-jira-owner-delivery)
and [workflow run completions](state-publishers.md#workflow-run-completions).
In the baseline webhook setup, issue and comment deliveries work without
the token. New issue-link deliveries that require lookups return HTTP 503 so
Jira can retry, and the publisher warns at startup.
[Atlassian admin webhook registration and signing](https://developer.atlassian.com/cloud/jira/platform/webhooks/#secure-admin-webhooks)

### Optional Jira catch-up

Set `jira.catchup` to `true` to add a five-minute comparison to `events serve`.
It requires the webhook listener (`jira.webhook` defaults to `true`) and
`EVENTS_JIRA_READ_TOKEN`.
The account must be able to see the issues, comments and history to recover.
Jira can only return the current body and visibility of a comment that still exists.

The first run starts `jira.catchupLookbackMinutes` minutes in the past (default
60, range 1–10080). The journal saves this starting point before the first read.
Each new scan covers the entire backlog up to two minutes before the scan
starts, allowing time for webhooks. It overlaps the previous scan by up to
five minutes for indexing lag.
A search with no matching issues costs one request. The limit is **80 Jira
requests per pass**, including search pages, comment pages, changelog counts
and pages, and any routing lookups. If a scan needs more requests, the
next pass resumes from the saved position with the same cutoff. The following
scan picks up later changes. A failed read, including a routing lookup,
leaves the comparison time unchanged and warns once until a successful
comparison. No network read holds a journal transaction.

Recovered comments and tracked changes use the webhook event types and routes.
Their observation method is `catch-up`. The publisher logs the issue key, event
type and Jira comment or changelog ID for each event it adds. Webhooks and
catch-up share the same durable native receipts. With catch-up enabled,
`events sources` shows the last accepted observation from either path.
A quiet comparison does not update that timestamp.

### Webhook verification and identity

The receiver verifies SHA-256 HMAC over the raw body before JSON decoding.
For each signed delivery it ignores or refuses, it logs one line with the
sanitized delivery ID (or a placeholder), HTTP status and reason. Each
journal operation has a two-second busy retry budget. If the journal remains
locked, the receiver returns HTTP 503 so Jira can retry.

A delivery must identify a ticket in the configured project. For issue and comment
webhooks, the payload supplies the project and any issue self URL must use the
configured site. Jira retries use the same delivery
ID. The journal commits the delivery receipt and its event group together, with
additional deduplication for native creation, changelog, comment and issue-link
identities when available. A native creation notice is the sole source for
`ticket.created`. An issue-link identity is `issuelink:created:<link id>` or
`issuelink:deleted:<link id>`.

Ticket change previews are redacted and bounded. The journal preserves the
immutable Jira issue ID, display key, source delivery ID, source timestamp when
supplied, and the available before and after values. Dedicated issue-link
webhooks are the sole source of link activity. The publisher ignores link
entries in issue update changelogs. For both link event types, the publisher skips the
`jira_subtask` and `jira_gh_epic_story` hierarchy styles without looking up
issues or writing to the journal. For a new ordinary link delivery with a
configured token, it fetches both issues over HTTPS from the configured Jira
cloud with `fields=project,key` and rejects redirects. It journals
`ticket.links.changed` for each issue whose returned ID matches the request,
whose key is usable, and whose project ID matches the configured project.
The link text is the after value for creation and the before value for removal.
The other side is
`blocks WORK-2` style text when that side is in the same project, using the
link type's outward name on the source issue and inward name on the destination
issue. When the other side belongs to another project, returns HTTP 404, or
provides unusable issue data, the text uses the literal `[redacted]` and the
journal and logs omit that issue's key, summary, and id. When neither side can
be verified in the configured project, the publisher acknowledges the delivery
without writing to the journal. If either lookup fails with HTTP 401, 403, 408, 429,
5xx, a redirect, or a network error or timeout, the publisher returns HTTP 503 without
writing to the journal. Link removals caused by deleting a TSW issue are
outside the scope of link activity coverage.
A missing changelog is reported as partial coverage. Custom field changes are identified by their configured Jira field IDs. Hulk journal readers inherit the owner's TSW visibility and may receive restricted comment IDs, times, actions and author account IDs. Restricted comment bodies are omitted. If an unrestricted comment contains unsupported rich content, its available prose is preserved and the delivery reports partial coverage. The source includes signed deliveries and any recovered observations. Runtime-specific
MCP and UI proof must be correlated with the actual ticket changes.

```sh
events watch --source jira --type ticket
events replay --source jira --last 20 --json
events replay --source jira --after 42
events inspect '<event-id-from-watch>'
events sources
```

Run `npm test -- --test-concurrency=2` from this directory. The Jira tests use synthetic deliveries and a temporary journal. They cover the loopback boundary, HMAC, redaction, transaction rollback,
restart and replay. Validate native issue, comment and link delivery coverage
against the actual project before accepting the integration.

## Record a mate migration

Use a stable `mate_id` that stays the same across machine, runtime, and provider
changes. The effective start is when the destination began handling work. Give
it a timezone and cite the operator, handoff, or source record that establishes
the change. Record each intervening move so the previous destination matches
the next receipt's old route. Backfill missing receipts to restore coverage.
Use the existing service account's journal access.

The following receipt is a controlled example. Save it as `receipt.json` and
use a separate private journal selected explicitly with `--db`. The recorder
rejects controlled receipts for the default journal, the journal configured by
`EVENTS_DB`, or a journal with registered live First Mate or Jira sources.

```json
{
  "mate_id": "controlled-hulk-worker",
  "old": { "machine": "Hulk", "runtime": "Cursor", "provider": "Grok" },
  "new": { "machine": "Hulk", "runtime": "Codex", "provider": "OpenAI" },
  "effective_start_at": "2026-11-23T19:34:00Z",
  "recorded_by": "example-operator",
  "source_reference": "controlled proof",
  "controlled": true
}
```

```sh
proof_dir=$(mktemp -d)
events record-migration receipt.json --db "$proof_dir/journal.sqlite"
events replay --db "$proof_dir/journal.sqlite" --source routing --type mate --after 0 --json
```

The command returns the durable `mate.migration.recorded` receipt. The mate ID,
old and new contexts, normalized effective instant, and source mode determine the event ID.
Repeating the command returns the original receipt with its first provenance
and observation time. For actual migrations, omit `controlled` and supply the
real operator and source reference. Use a source identifier or link without
credentials.

### Exclude replayed routing timestamps from metrics

After merge, First Mate wires the external twice-weekly report to pass rows
from `/srv/fleet-ledger/routing/routing.jsonl` through `routing-metrics-input`
and use stdout before selecting first-ready observations or calculating any
metric. For route matching, supply `observation_id`, `mate_id`,
`route.machine`, `route.runtime`, `route.provider`, and `occurred_at`
(the original timestamp for the metric, with a timezone). Rows can carry
additional report fields.

```sh
events routing-metrics-input < /srv/fleet-ledger/routing/routing.jsonl
```

For the controlled example, save these rows as `routing-observations.jsonl`.

```json
{"observation_id":"controlled-ready-replay","mate_id":"controlled-hulk-worker","route":{"machine":"Hulk","runtime":"Codex","provider":"OpenAI"},"occurred_at":"2026-11-23T19:33:59Z"}
{"observation_id":"controlled-ready-current","mate_id":"controlled-hulk-worker","route":{"machine":"Hulk","runtime":"Codex","provider":"OpenAI"},"occurred_at":"2026-11-23T19:34:00Z"}
```

```sh
events routing-metrics-input --db "$proof_dir/journal.sqlite" < routing-observations.jsonl
```

The first row yields a JSON warning on stderr with its identity, original
time, and the cutoff and receipt ID. The second row passes through to stdout.
The recorder requires a change in machine, runtime, or provider. The filter
orders each mate's migration receipts by effective start. Receipts sharing an
instant are chained from the previous destination, and ambiguous sets are
unsupported and should be recorded at distinct instants. The
first old route is active before the first cutover, and each destination is
active from its cutover until the next one when that receipt's old route
matches the destination. A mismatch after ordering leaves the span from the
earlier cutover up to the later cutover uncovered. The filter excludes every
row for that mate whose original timestamp falls in the span and names
both receipts in the stderr warning. Gap detection requires only a valid mate
ID and timestamp. The warning includes the observation ID when valid.
Outside uncovered spans, a timestamp in any visit to the exact route passes
through. A timestamp outside every visit
to a known route is warned about and excluded. Rows with unknown routes or
insufficient attribution pass through for the report's existing handling.
Blank lines are ignored. Invalid JSON produces a warning with its line number
and the running count of skipped malformed rows, and the filter continues.
The filter opens the journal read-only and leaves the activity ledger intact.

## Re-observe and troubleshoot

Stop the publisher, run `events observe`, and check `events sources` before
restarting it. This performs one pass of the configured polling sources and
updates the journal. The one-pass command requires a configured First Mate home
or `"deployment": true` and exits with status 1 if a read fails or has incomplete
coverage. It skips the restart delay but still uses the GitHub batch limit.
Each journal operation has a 30-second busy retry budget. Use `events serve` for Jira
webhooks and scheduled retries of polling sources.

- If GitHub reports unavailable, verify `gh auth status --hostname github.com`
  as the service account, then check its pull request and check read access for
  the affected repository. If the quota reserve was reached, wait for the shared
  budget to replenish.
- For deployment coverage, check the [loopback endpoint](#observe-the-revision-answering-at-the-deployment-endpoint).
  A healthy read returns the exact current build SHA.
- For an unavailable task source, check that the service account can execute
  `bin/fm-tasks-axi.sh` and read its backlog, and that `tasks-axi` is on PATH.
  With `FM_HOME` explicitly set to that home, check the wrapper's `--help` and
  `list --help`. The observer runs an unfiltered `list` and validates its
  advertised count against the decoded rows. The default list projection
  supplies the task kind used to derive readiness.
- For an unavailable worker source, check the local installation's
  `bin/fm-fleet-snapshot.sh --help` and the service account's access to its local
  worker-state reads. The collector uses the configured `FM_HOME` and its
  real data root. The fleet reader can read summaries from registered homes
  when polling a parent. Worker and PR events use the configured home's
  worker inventory and backlog projections, with identities keyed by its
  configured home ID. The collector disables the fleet snapshot's
  remote-summary cache and the crew-state forge fallback.
  Worker state comes from the reconciler embedded in the fleet snapshot.
- For First Mate sources, `events sources` reports the last attempt and the
  last accepted inventory.
  The `pr_links_unobserved` count reports missing PR coverage for accepted
  task rows even when no event is emitted. Each home uses one fleet snapshot
  per pass for worker state and PR link coverage. A fresh fleet response
  that explicitly reports an absent backlog records `fleet_backlog_absent=1`
  and advances the fleet watermark independently of either inventory verdict.
  With a healthy tasks-axi read, the display shows partial task coverage and
  task fields can still advance. If tasks-axi fails, the absence count appears
  alongside the original task failure reason.
  Accepted inventories report remote exclusions and unverifiable local
  current states. A local second mate with a valid task ID and a missing
  generation makes worker coverage partial and is counted as
  `secondmate_without_generation`. The journal preserves prior
  membership for that task ID and records verified observations for other
  workers. Other invalid or missing local execution identities and unconfirmed
  producer verdicts cause the inventory to be rejected. Rejected, timed-out,
  stale, or malformed reads keep prior snapshots. Within an accepted inventory,
  an unavailable worker state is recorded as unknown with its source and
  reason. Each incarnation keeps its last verified state and time for
  comparison with future reads.
- On a home you have verified uses the wrapper's pinned
  `<home>/data/backlog.md` Markdown backend, you can set
  `"markdownFastPath": true`. Matching file fingerprints reuse that day's last
  parsed result for up to 60 seconds, then the collector refreshes through the
  CLI. A local date rollover bypasses the cache so due holds update without
  a file write. A configuration-file change disables reuse until restart.

## Coverage and event semantics

Task coverage is the configured home's active tasks-axi inventory, including
its retained Done rows. An absent row can have been archived or moved. The
journal retains its last observation and only changes that state when the row
is observed again. A task appearing after the baseline is `task.observed`,
with its source creation date when available. This identifies first observation
in the home. State, dates, priority, structured hold fields, dependencies,
canonical PR links, and derived blocked, held and ready fields are diffed.
On a newly observed task, a verified nonempty PR link set appears as a separate
`task.pull_requests.observed` event in the fleet batch.
Ready uses the tasks-axi dispatch projection, including its public-followup
exclusion.

A worker ID includes the exact task ID and generation. A worker links to a
task when the same home has a matching row in its latest accepted active
backlog and the task inventory verdict is healthy. Worker inventory and
current-state evidence have separate coverage. After initial attach, a newly
identified incarnation in an accepted inventory appears as `worker.observed`.
It includes the observed state, or `unknown` with the reason. The first later
verified state appears as `worker.current_state.changed` from `unknown`.
An incarnation whose absence is confirmed by the next accepted inventory produces
`worker.inventory.left`, which records absence within that inventory's coverage.
The same incarnation returning produces `worker.inventory.entered`. See
[troubleshooting](#re-observe-and-troubleshoot) for how worker coverage affects
membership acceptance. Departures cite the last snapshot that identified the
incarnation. Appearances and returns omit the prior snapshot and leave the lower
time bound unknown when the previous inventory cannot establish prior absence.
The historical status verb is retained as
provenance alongside the reconciler's current-state source. Raw details,
titles, hold reasons and status messages stay out of the journal. PR links
come from the fleet snapshot's structured backlog records and require exact
GitHub pull URLs without credentials, query strings, or fragments. When the
backlog link data is unavailable, the journal keeps the last verified links.
The next verified read establishes a new PR baseline without a link-change
event. Task field-change events can carry the PR coverage in their evidence.

Each home's collection pass commits its accepted snapshots and their events
in one SQLite transaction.
An event's `sequence` is the local journal cursor. For snapshot observations,
`observation.batch_id` groups changes witnessed by the same read. Worker and PR link events from the
same fleet response share a batch ID. Task inventory events have a separate
batch ID. `occurred_at` is null for a snapshot diff. `observed_between`
gives conservative bounds from the start of the prior saved observation,
when available, to the end of the read that witnessed the change.
A replay returns the same event IDs and payloads after a restart.

First Mate coverage includes explicitly configured homes on the running host
and local second mates with a task ID and generation. Remote endpoints and
archive inventories are outside that coverage. Jira, GitHub and floor coverage
use the separate source scopes described above.

```sh
npm test
```

## Card notices every 15 minutes

The optional `cardNotices` object belongs in the private Owner routing file.
Point the Jira publisher, owner relays and Jira fact relay at the same file with
`TINSTAR_JIRA_OWNER_ROUTING_FILE`. Restart those processes after a change.
Use inbox routes only. Leave webhook destinations out of the map.

```json
{
  "cardNotices": {
    "recipients": { "fern": ["Fern", "Fern Helper"], "oak": ["Oak"] },
    "signingAccountId": "example-writer",
    "alwaysAtOnce": ["Lead*", "Reviewer"],
    "atOncePhrases": ["confirmed incident", "device test failed", "merge approved"],
    "until": "2030-01-01T12:00:00Z"
  }
}
```

Keys select recipients and values list their exact caller aliases. Only
these callers can produce ordinary notices. A comment also needs the signing
account and an audit header or footer. Unknown callers, priority callers
(trailing `*` matches any suffix), requests, decision answers, assignments,
actor waits and completed dependencies wake immediately. Request detection
ignores signatures and URLs. It checks word-ending question marks, the word
`please` ignoring case, and whole recipient names with exact capitalization.
The optional phrases ignore case. Existing self-comment and status filters
run first. Creation adds no owner notice. Assignment uses the new owner.

The Jira fact relay adds an optional `card_notice` with per-route decisions
and a display line for held notices. It omits immediate routes, comment text
and account IDs. Only a configured agent caller appears in the display line.

Each owner relay sends pending lines at the next UTC quarter hour and catches up
on startup. Removing the setting or reaching `until` releases pending lines
and restores normal routing. Eventer has a [separate setting](../docs/features/eventer-service.md#card-notices-every-15-minutes).
