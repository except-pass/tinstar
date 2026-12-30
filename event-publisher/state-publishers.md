# State publishers

Merge the needed fragments into the private Event Publisher configuration.
`events serve` polls each configured source independently. Run one collector
per journal and use `events observe` for a single collection. Give the publisher
only the read access needed by those sources. Keep the configuration, journal,
source exports and service credentials outside the checkout.

| Source | Cadence | Exact subject | State fields |
| --- | --- | --- | --- |
| Jira issue | 60 seconds | `tinstar.state.jira.ticket.<encoded-id>` | `status` |
| Lab Guardian | 10 minutes | `tinstar.state.guardian.<serial>` | `online` |
| cmsandbox release (latest version tag) | 75 seconds between poll starts | `tinstar.state.release.cmsandbox.prod` | `tag`, `revision` (tag SHA), `status`, `publishedRevision` |
| cmsandbox runtime | 60 seconds | `tinstar.state.deployment.cmsandbox.prod.<component>` | `revision`, `artifactDigest` |
| Workflow scan health | Once per completed pass that checks at least one workflow for finished runs | `tinstar.coordinator.workflow.scan` | `health`, optional `reason` |
| Workflow run | 60 seconds after each pass | `tinstar.coordinator.workflow.<repository-token>.<run-id>.<attempt>` | `conclusion` |
| Workflow deployment (`latestOnBranch`) | 60 seconds after each pass | `tinstar.coordinator.workflow.<repository-token>.<path-token>.<branch-token>` | `revision` (SHA-256 of lowercase commit SHA) |
| First Mate | 20 seconds per home | `tinstar.state.firstmate.{worker,task}.<encoded-id>` | `state`, plus `jiraIssue` on linked workers |
| [Manual operator](#manual-operator-state) | On demand | Configured `tinstar.state.*` subject | One scalar field supplied at publication |

Encoded IDs use base64url. Jira identity is `jira:ticket:<cloud-id>:<immutable-issue-id>`.
The First Mate worker identity includes home, task and spawn generation. Polls
reaffirm known state with a limited lifetime. Failed, stale or conflicting reads
produce unknown state or let the last observation expire. The work-wait coordinator
uses the exact subject, revision and freshness before matching its typed condition.
State-stream subscribers must be fleet-internal principals.

## Jira

Add `stateIssues` to the existing signed Jira configuration. The list holds the
immutable issue IDs to monitor. It is independent of the waiting-card list.
For a poll-only process the configuration can omit the webhook and its field map.

```json
{
  "jira": {
    "webhook": false,
    "site": "https://example.atlassian.net",
    "cloudId": "aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa",
    "projectId": "10001",
    "stateIssues": ["10042"]
  }
}
```

Supply `EVENTS_JIRA_READ_TOKEN` from the configured Jira service account. The
publisher confirms the issue and project in the authenticated response. Each
read records the displayed status name in English and the Jira update time.

## Lab Guardian

```json
{
  "guardian": {
    "environment": "lab",
    "apiBase": "https://lab-telemetry.example.test",
    "siteId": "401",
    "serial": "LAB-EXAMPLE"
  }
}
```

Use the authorized native lab telemetry API and exact full Guardian serial.
Inject `EVENTS_GUARDIAN_READ_TOKEN` with permission to read historical time
series for that lab site. For both `is_online` and `wanWiFi`, the query sends the
Guardian serial as `gsn` and omits `psn`. Each returned series must match that
`gsn`. Its `psn` may be absent, null, empty, or equal to the Guardian serial.
A fresh explicit disconnect yields `online: false`.
A later sample from the exact device establishes it was reporting at the sample
time. After 12 minutes from the measurement, that sample expires. Missing,
ambiguous or stale data stays unknown. Confirm current equipment state before acting.

## Release and deployment

```json
{
  "github": { "cmsandboxTags": true, "cmsandboxReleaseState": true },
  "productionDeployment": {
    "snapshotFile": "/srv/release-evidence/production-readback.json",
    "components": ["api"]
  }
}
```

Enable both `cmsandboxTags` and `cmsandboxReleaseState` to extend the existing
[tag observer](README.md#observe-cmsandbox-production-tags) with release state.
The release-state option requires the shared tag observer to be enabled explicitly.
The shared release subject reports the latest observed version tag and its SHA
unless an inventory or catalog conflict makes the state unknown. A higher tag
supersedes the previous tag. A move or an unconfirmed missing tag invalidates
the preceding state as soon as the coordinator receives the observation or
the cached state expires.
A [machine catalog read](../docs/features/releases.md#github-native-source-and-evidence-boundaries)
for the latest tag disputes the inventory when it reports a higher version or
a different SHA for that tag. The publisher journals the dispute and unknown
release state before refreshing a conflicting catalog read that predates the
inventory. The dispute survives publisher restarts and
keeps the pair ineligible until a nonconflicting catalog row confirms the exact
tag and SHA with `tagFreshness: 'fresh'`.
When a writable journal first creates the dispute table, it seeds disputes for
retained tag candidates if the legacy release source was unavailable for any
reason.
The publisher uses the catalog's GitHub Release metadata and reads workflow
runs through the tag observer's GitHub credentials, which need Actions read
access. It requires a complete workflow-run response containing exactly one
`push` run of `.github/workflows/release-production.yml` for the exact tag.
That run must have completed successfully. The production Release's
`targetCommitish` and the current tag SHA must both match the run's `head_sha`.
`publishedAt` must fall between run creation and the earlier of the run's
update time and 15 minutes after creation, inclusive. This check correlates
the Release metadata with the workflow run's SHA and timestamps.
The journal disqualifies tags with a recorded move, deletion, restoration,
conflicting workflow SHA, or catalog SHA mismatch. The publisher records SHA
mismatches as `tag.workflow.conflict` or `tag.catalog.conflict`. It compares
catalog rows against all version tags in the accepted inventory, including
tags below the latest. Clearing an inventory dispute leaves any recorded
SHA conflict in effect for exact publication.
Published state expires 120 seconds after the catalog observation.
Records that pass these checks emit `status: "published"` and
`publishedRevision`. When a current tag and SHA can be reported but publication
is unverified, the publisher emits `status: "tagged"`, omits
`publishedRevision`, and reports partial coverage and its reason in
`events sources`. Runtime and verification evidence stay separate. See
[release tag observation](README.md#observe-cmsandbox-production-tags) for
the separate `cmsandbox.release.deployed` fact.

For runtime state, point `snapshotFile` at an atomically refreshed native
`cmsandbox.release.prod-snapshot` (schema version 1, `mode: "live"`). The trusted
reader needs to verify the production runtime and set `captured_at` to a
timestamp string within the last five minutes. Each configured `components`
entry must have `status: "observed"`, an exact `artifact_digest` and empty
`drift` and `drift_gaps` arrays. Set
`task_definition` to the ECS ARN or to JSON null for a static deployment.
The state reports the ARN or the static deployment digest in `revision`.
It reports the observed artifact digest for either deployment type in
`artifactDigest`. This config reads the export from disk and needs no
production write or deployment credential.

## First Mate lifecycle

Use the enrolled home's existing fleet snapshot, native record export and
terminal outcome receipts. Configure explicit read-only access to each home.
If the legacy First Mate observer is also configured, use the same home ID and
path for the same home. Include the `jira` config and read credential above.

```json
{
  "firstmateLifecycle": {
    "mainMate": "main",
    "homes": [{
      "id": "example-west",
      "mate": "example-west",
      "path": "/srv/mate-west",
      "snapshotFile": "/srv/read-only/mate-west/fleet.json",
      "recordExport": "/srv/read-only/mate-west/record-export",
      "outcomesDirectory": "/srv/read-only/mate-west/terminal-outcomes"
    }]
  }
}
```

The snapshot must identify the exact `FM_HOME` and arrive regularly. For notices
within one minute, publish the snapshot often enough to leave time for the
20-second poll and bounded Jira read. The record export includes the existing
home marker and committed generation records. Export terminal outcomes from
the home's `state/terminal-outcomes` directory. A `card: <key>` dispatch declaration
in the generation's archived or generation-checked live brief binds that
generation after an authenticated Jira read. Receipts can recover a generation
with a retained verified binding even when its archive is unavailable. A receipt
with unverified worker eligibility appears in worker-source coverage. When a
live worker’s backlog declaration is missing, conflicts with the generation
binding, or fails Jira validation, a durable inbox notice uses the exact home
and Main topics. Lifecycle worker coverage is limited to local, generation-bearing
workers and excludes records identified as Second Mate workers.

Worker facts use `worker.spawned`, `worker.waiting`, `worker.finished`,
`worker.failed`, `worker.cancelled` and `worker.link.unverified`. Native status
records establish Waiting facts. Fleet Waiting is current state. A
`worker.coverage.gap` identifies a generation whose Jira link or successful
worker's backlog closure could not be verified. A native terminal receipt or
a committed cancellation status record establishes the worker outcome.
The fleet backlog supplies current task state. A valid archive generation and
native terminal receipt remain usable while the fleet snapshot is stale or
another archive generation is unreadable. The observer preserves the retained
terminal outcome and time and can add the Jira identity after an authenticated
read of the generation's retained declaration. Bounded Jira lookups rotate
across polls. Retained bindings include the Jira cloud and project and require
revalidation when that scope changes. If the generation disappears from every
native source, the journal can reaffirm verified terminal state for up to five
minutes from the terminal occurrence. Legacy recovery requires the outcome type,
time and witness to come from the same verified fact or native evidence. The
available backlog closure record has no generation identity, so
`task.completed` coverage remains unverified. Jira status comes from Jira.

## Relay and inspect

Create a named relay per stream using the same journal. Use a scoped
`EVENTS_NATS_NKEY_SEED` and the broker setup for [state](work-waits.md#set-up-the-coordinator)
or [Mate inbox](subscribers.md#broker-and-bridge-setup) subjects.

```json
{
  "name": "state-publisher",
  "kind": "state",
  "stream": "TINSTAR_STATES",
  "subjectPrefixes": ["tinstar.state.guardian"],
  "server": "nats://127.0.0.1:4222"
}
```

A relay with `"kind": "state"` requires a nonempty `subjectPrefixes` list of literal
`tinstar.state` prefixes. A prefix selects its exact subject and descendants at
dot boundaries. Match the list to the credential's broker publish permissions,
which the broker enforces. The relay advances its journal cursor past
out-of-scope and superseded observations. It publishes only the latest live
journal observation for each selected subject. Use a new relay name if a
broader selection needs to replay current observations the old cursor skipped.
Use the separate [workflow relay](#workflow-run-completions) for workflow observations.

Use `"kind": "inbox"`, its own name, and `"stream": "TINSTAR_INBOX"` for lifecycle
notices. Grant that relay publish access only to enrolled `inbox.mate.<mate>`
subjects, including Main. Only the default `fact` relay accepts an explicit
`eventTypes` list. Select the topics and audiences before enabling each
relay, including any replay from the existing journal.

```sh
events sources
events replay --type guardian --last 10 --json
events watch --type release --json
events relay --config /srv/event-publisher/state-relay.json
```

Look for `stateObservation` in JSON journal records for the topic, source
identity, UTC observation and expiry times, and authority evidence. See
[workflow run completions](#workflow-run-completions) for the workflow broker
projection. Transport status and delivery receipts remain visible
through `events sources` on the corresponding publisher or subscriber journal.

## Workflow run completions

Set `github.workflowRepositories` to the approved private repository allowlist
and `github.workflows` to the exact workflow files used for deploys and
releases. Both default to empty. Configure the Jira work fields and
`EVENTS_JIRA_READ_TOKEN` so the publisher can enumerate active Waiting For cards.

```json
{
  "github": {
    "workflowRepositories": ["example/application"],
    "workflows": [
      { "repository": "example/application", "path": ".github/workflows/deploy.yml" },
      { "repository": "example/application", "path": ".github/workflows/service-deploy.yml", "latestOnBranch": "main" }
    ]
  }
}
```

The publisher observes only the paths listed in `github.workflows`. For a
service that calls a reusable deploy workflow, list the service's caller
file (`.github/workflows/<name>.yml` or `.yaml`). Set `latestOnBranch` to
the branch name to enable deployment tracking. Duplicate entries for
the same repository and path must agree on the branch, including omission.

Each tick starts with one Jira wait census, checks each distinct named
attempt once, and dispatches it by the verified repository and workflow
path. The exact reads renew freshness for old completions named by active
waits. Each tick reads the first page. Once the publisher has cached that
page, it follows new runs until it sees a run from the previous first page
or reaches the end. Both workflow list readers send cached page ETags when
available. An hourly sweep advances up to two pages per tick through
the first page where every run was created more than 31 days before the last
completed sweep’s watermark. Without a watermark it reads to the end. This
catches runs that finish after leaving the first page. Each tick also checks up to eight
queued historical attempts per configured workflow. The journal persists the next
page, the last completed scan watermark, and the outstanding attempt ranges
across restarts. A new sweep starts at page one and can traverse retained
history again. A failed historical attempt stays pending and holds its run's
later historical attempts while other runs and list pages can progress.

The publisher reports scan health even when no runs finish. A pass is `ok`
when checks succeed for all configured workflows, `partial` when some checks succeed and others
fail or are deferred, and `unavailable` when none succeed. Aborted passes and
passes that check only deployments produce no scan report. Each report is
fresh for three minutes. The workflow relay forwards every report so a queued
recovery cannot hide an earlier failure. Scan frames carry the source ID
`github:workflow-completion` and omit provider evidence.

With `latestOnBranch`, a separate scan reads the first page of successful
runs on that branch and continues until it finds a known run or reaches the end.
At startup and every hour it reads all pages. It detects a successful rerun
of a run no longer on the first page within an hour and all other successful
updates within a minute. The branch topic first appears once the publisher
observes a success.
Failed, cancelled, skipped and timed-out runs never advance the revision.
The repository, path and branch tokens in the [subject table](#state-publishers)
are lowercase hexadecimal SHA-256 digests of the lowercase
`owner/repository`, exact workflow path or exact branch name, respectively.
The private relay sends only `revision` in the state, as the lowercase hex
SHA-256 digest of the lowercase commit SHA. See [Jira work waits](work-waits.md)
for the card condition.

Provision a dedicated file-backed `TINSTAR_WORKFLOW_STATES` stream on
`tinstar.coordinator.workflow.>`. Run a relay configured with
`"kind": "workflow-state"` and `"stream": "TINSTAR_WORKFLOW_STATES"`
using a private publish credential scoped to that prefix and its reply
subjects. Give read and consumer access only to the work wait coordinator,
[Eventer](../docs/features/eventer-service.md#nats-subjects-required-by-the-eventer-broker-login)
and the administering identity. Keep the workflow prefix out of shared
streams, cross-account exports, and home credentials. Exact-attempt subjects carry the
repository token, run ID and attempt, with the conclusion in the state.
Exact-attempt and branch frames carry only the workflow display name and short repository
name in `evidence.source_reference`. They omit the repository owner, workflow
path, branch, plaintext commit SHA and raw provider evidence.
See the [work wait routing rules](work-waits.md#set-up-the-coordinator)
for inbox delivery.

### Find a workflow topic

Use `events replay --source github --type workflow --json` on the publisher
and copy `stateObservation.topic` from the matching workflow event. For a
branch wait, identify the repository, path and branch in the local
`evidence.source_reference`. Keep the journal and replay output private.

## Manual operator state

Authorized operators can publish one manual
resource-availability state (for example, that a bench has returned) on a
configured `tinstar.state.*` subject. Both the `events publish-state` CLI and
the Tin Star MCP `publish_state` tool share the same validated publisher path
and SQLite journal.

### Configure allowed topics and callers

In the Event Publisher configuration (`$EVENTS_CONFIG`), list the allowed topics
and CLI operator identities:

```json
{
  "manualState": {
    "operators": ["lab-operator"],
    "topics": ["tinstar.state.lab.example-bench"],
    "defaultTtlSeconds": 3600,
    "maxTtlSeconds": 604800
  }
}
```

In Tin Star's private `TINSTAR_CONFIG_HOME/config.json`, grant MCP callers under
`mcp.operatorLabels` and point `reconciliation.manualState` at the same journal
and Event Publisher configuration file:

```json
{
  "mcp": {
    "operatorLabels": ["lab-operator"]
  },
  "reconciliation": {
    "manualState": {
      "journalPath": "/srv/event-publisher/journal.sqlite",
      "configFile": "/srv/event-publisher/config.json"
    }
  }
}
```

Supply the full subject (`tinstar.state.lab.example-bench`) or its suffix
(`lab.example-bench`). The suffix must have at least two dot-separated tokens
using ASCII letters, digits, underscores, or hyphens. The normalized subject
must match an entry in `topics`.

MCP requires an explicit `X-Tinstar-Caller` label in `mcp.operatorLabels`
for both publication and receipt readback. This requirement applies to callers
in `mcp.mateLabels` as well. Any holder of the shared install token can claim
an operator label. The receipt's operator provenance is only as trustworthy
as custody of that token. If the configuration file has no `manualState`
section, Tin Star logs a warning and disables the MCP tools.

### Deployment layout and state relay

Point CLI `--db` and `--config` (or `EVENTS_DB` and `EVENTS_CONFIG`) at the same
journal and configuration file as Tin Star MCP. Run the CLI under the journal
owner's account. Both interfaces share one revision lineage and idempotency
ledger. Run a `"kind": "state"` JetStream relay against that journal so
observations reach `TINSTAR_STATES` and the work wait coordinator.

When the Tin Star MCP server runs on a different host from the main Event
Publisher journal, keep the manual-state SQLite journal on the MCP host beside
the MCP server, run CLI `events publish-state` / `events read-state` against
that same journal path, and run a dedicated `"kind": "state"` relay beside the
MCP server pointing at that journal (once the journal file exists from the first
publication or initial open):

```json
{
  "name": "manual-state-relay",
  "kind": "state",
  "stream": "TINSTAR_STATES",
  "subjectPrefixes": ["tinstar.state.lab"],
  "server": "nats://127.0.0.1:14222"
}
```

```sh
# Load the relay NKey seed from your secret store into EVENTS_NATS_NKEY_SEED
EVENTS_NATS_NKEY_SEED="$(cat /path/to/relay-nkey.seed)" \
  events relay --config /srv/event-publisher/manual-state-relay.json \
  --db /srv/event-publisher/journal.sqlite
```

The broker must grant that relay's identity publish permission on the exact
manual topic (for example `tinstar.state.lab.example-bench`) and subscribe
permission on `_INBOX.tinstar_relay.<relay-name>.>`.

### Diagnostic runbook

Choose either publication interface for this example.

- **Publish via CLI**:

  ```sh
  events publish-state lab.example-bench \
    --field returned --value true \
    --reason "Equipment returned to bench" \
    --ttl 3600 \
    --operation-id bench-return-001
  ```

  The CLI defaults to the sole configured operator. Use `--operator` to select
  an allowlisted identity when the configuration lists several. The CLI takes
  that attribution from the local configuration and command line. By default,
  `--value` recognizes `true`, `false`, and decimal numbers written without an
  exponent or leading zeroes. Use `--value-type string` for literal `null`, or
  `--value-type number` to accept a finite numeric value in exponent notation.
  Keep sensitive details out of the reason because it is relayed with the state.

- **Publish via Tin Star MCP**:

  Authenticate with the private installation bearer token and an authorized
  `X-Tinstar-Caller` label (from `mcp.operatorLabels`), then call
  `publish_state`:

  ```json
  {
    "topic": "lab.example-bench",
    "field": "returned",
    "value": true,
    "reason": "Equipment returned to bench",
    "operation_id": "bench-return-001",
    "ttl_seconds": 3600
  }
  ```

- **Read the durable receipt**:

  Save the JSON receipt's `event_id` for readback and `operation_id` for retry.
  To inspect the journal event or read the publication status:

  ```sh
  events inspect '<event-id>'
  events read-state '<event-id>'
  events read-state lab.example-bench --field returned
  ```

  Over MCP, call `get_state_receipt` with `{ "event_id": "<event-id>" }` or
  `{ "topic": "lab.example-bench" }`. A topic read shows the current snapshot.
  Requesting a field absent from that snapshot returns `unknown`. An event ID
  read preserves the original receipt and reports its current status.

- **Retry safely**:

  Choose an operation ID before publishing if you may need to retry. The CLI
  generates one when omitted. Repeat the same call through the same interface
  with the same operator and operation ID. The journal returns the original
  receipt without advancing the revision or appending a duplicate event. Reusing an
  `operation_id` with different inputs is refused as a conflict.

- **Correct a value**:

  Publish the new value for the same topic with a new `operation_id` and
  reason. Each `tinstar.state.v1` observation replaces the topic's entire prior
  snapshot, including when the field changes. The journal increments
  `revision` and records `supersedes_event_id`. The earlier receipt remains
  readable and its status becomes `superseded`.

- **Check freshness, expiry, and delivery**:

  The current snapshot expires at `fresh_until` (`observed_at + ttl`). Topic
  reads return `status: "expired"` and `state: null`. Event ID reads return
  `effective_state: null` for expired or superseded receipts. The work wait
  coordinator requires a fresh observation to match the condition. The publish
  receipt confirms the journal write. To check relay delivery, use the relay
  status in `events sources` alongside the journal replay:

  ```sh
  events replay --source manual --type resource --last 10 --json
  events sources
  ```

  To inspect work-wait coordinator matching and delivery status, follow
  [check a waiting delivery](work-waits.md#check-a-waiting-delivery).
