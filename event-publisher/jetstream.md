# JetStream journal relay

The relay publishes selected journal records to the standalone Tin Star
engineering broker and runs independently of `events serve`. Hulk keeps the
signed Jira ingress and the authoritative SQLite journal. Serena hosts the floor
and the broker. Nothing here needs access to a customer broker or credentials.
See [state publisher relay setup](state-publishers.md#relay-and-inspect) for
state observations and lifecycle inbox notices.

## Direct Jira Owner delivery

Point the signed Jira publisher and work wait coordinator at the same private
file via `TINSTAR_JIRA_OWNER_ROUTING_FILE`. Use an absolute path and deploy the
same file contents to both services if they run on different hosts. Keys in
`owners` are exact Jira Owner option values. Each value is an exact inbox token
or `null`. Include every live Owner, including each alias for the main home
and each Owner that intentionally receives no notifications. Startup validation
requires a `main` destination and an explicit `null` entry.

```json
{
  "owners": {
    "Operations": "main",
    "Operations Alias": "main",
    "Team A": "alpha",
    "Team B": "beta",
    "Individual": null
  },
  "defaultHome": "main",
  "actors": {
    "alpha": "alpha",
    "beta": "beta",
    "externalagent": "main"
  },
  "enabledHomes": []
}
```

Only homes in `enabledHomes` receive Jira notices directly. An explicit
`null` opts out of Owner delivery. Blank and unmapped Owners trigger a service
alert and increment `unrouted` in `events sources`. Monitor new increments
during and after rollout, even when fallback delivery succeeds. Optional
`defaultHome` must be an inbox token in `owners`. It receives notices for
unmapped, non-blank Owners when enabled. Blank Owners have no fallback.

Optional `selfStatusOwners` lists unique names from `owners` and defaults to
`[]`. The publisher journals every status change and skips the Owner notice
only when the Tin Star caller exactly matches a listed card Owner. If a
webhook omits `historyMetadata`, the publisher can look up the changelog
entry by ID. If it cannot confirm the caller, normal delivery continues.

Optional `actors` maps Actor blocker targets to inbox tokens in `owners`.
Matching ignores case, spaces, hyphens, and underscores. It strips a leading
`mate:` or a `firstmate` prefix separated from the target by a colon, space,
hyphen, or underscore. `First Mate` alone matches `Firstmate`. Aliases that
normalize to the same target must agree on the destination.

A ticket with a non-blank Actor target triggers an Actor notice when it enters
`Waiting For` with an Actor blocker, switches to Actor while waiting, or changes
its Actor target while waiting. The publisher journals `ticket.actor.waiting`
for the enabled Actor home independently of Owner delivery. A typical notice reads
`<card> (<Owner>) is waiting on you: <Unblocks When>`. The publisher omits
the Owner or condition when unavailable. If the webhook handler cannot fetch
missing wait details, it logs a warning and skips the Actor notice. Unmapped
targets increment `unmapped_actors` in `events sources` without degrading source
health. Omit `actors` to disable Actor notices and counting.

The shared fact relay continues to publish selected Jira facts regardless of
Owner routing and strips the internal routing field from published fact frames.
Jira work waits follow the separate [work wait routing rules](work-waits.md#set-up-the-coordinator).

Run one separate relay instance per home against the same journal. Each
`jira-owner` relay selects events solely by its recorded `jiraOwnerRoute`
destination rather than by `event_type`, so status, comment, Owner, dependency,
and Actor-waiting notices all deliver through the same per-home relay. Each notice body also carries `key`, the card's `owner`, its `status`, and a Jira browse `url`, recorded when the publisher routes the event.
For recovered events, the publisher works backward through the changelog
to reconstruct the card's routing fields at the time of the event.

```json
{
  "name": "jira-owner-notices",
  "kind": "jira-owner",
  "mate": "alpha",
  "stream": "TINSTAR_INBOX",
  "server": "nats://127.0.0.1:4222"
}
```

Give each instance a scoped publish credential for its exact inbox subject
and the reply prefix `_INBOX.tinstar_relay.<name>.<mate>.>`. Its journal cursor
and health use `<name>.<mate>`. The relay checks publish access against the
configured stream on each connection before it processes the journal. Each
home needs an exact durable and a running [Mate bridge](subscribers.md).

The publisher records the selected route at ingress so retries and restart
cannot change delivery for a recorded event. Owner changes route to the
new Owner. When a routable webhook omits Owner and its changelog supplies no
new Owner, the publisher uses the Jira read token to look up the current
value. It also looks up missing status for unrestricted comments. A failed
Owner or comment status lookup returns HTTP 503 so Jira can retry. Decision
answers use the status change's event ID.

See the [Jira webhook settings](README.md#receive-jira-ticket-changes) for
the comment and dependency switches. Unrestricted comment notices carry the
native comment ID when available. With self-comment filtering enabled, the
publisher journals the comment but skips Owner delivery if the caller in a
`via Tin Star (<caller>)` audit line matches the Owner exactly.
For attachment notes, the generated header on the first non-blank line
determines the caller. For other comments, the publisher checks the last
and then the first non-blank line before preview truncation.
For a routed comment on a `Waiting For` ticket without
a matching caller, the notice opens with
`Someone else commented on <card>, which is in Waiting For. This may be what it waits on.`
Restricted comments stay in the journal and are excluded from both outbound relays.

With dependency notices enabled, a status change triggers a search of other
`Waiting For` tickets in the same project, even when the changed ticket has no
Owner route. The trimmed blocker target matches when it starts with the changed
key (ignoring case, without a following digit so `WORK-1` does not match
`WORK-10`) or is an HTTPS URL on the configured Jira origin with the exact
path `/browse/<KEY>`. The URL key also matches regardless of case.
One trailing slash, a query, and a fragment are optional.
The publisher journals one `ticket.dependency.changed` notice per
matching ticket with an enabled Owner route. For example, the notice reads
`WORK-1, which WORK-2 waits on, moved to Done. Recheck WORK-2.`
The publisher waits for the search before committing the delivery. If the
search fails, the webhook handler logs a warning and continues with the primary
event. For routing lookup failures during recovery, see
[Optional Jira catch-up](README.md#optional-jira-catch-up).

Keep the bridge receipt journals and publisher journal through an upgrade or rollback.

### Per-home cutover

Before each step, save the previous private configuration and record the
literal rollback command on the rollout card. Substitute the actual service
names and saved file paths for the shell variables in these examples. If the
poller runs under another supervisor, record its equivalent restore command.

1. Keep polling enabled. Provision the exact durable, start the bridge and
   relay, and check their health in `events sources`. Roll back the new relay
   with `systemctl stop "$OWNER_RELAY_UNIT"`.
2. Configure `EVENTS_JIRA_READ_TOKEN` for project-scoped issue reads and
   searches. Keep it in the service credential store. The publisher refuses to start
   with direct routing enabled and no read token. Add just this home to
   `enabledHomes` and restart the signed publisher.
   Record the routing rollback as
   `sh -c 'install -m 600 "$1" "$2" && systemctl restart "$3"' sh "$PREVIOUS_ROUTES" "$ROUTES_FILE" "$PUBLISHER_UNIT"`.
   Save the previous file separately for each home so rollback preserves
   completed cutovers. Confirm the private map is identical on both services.
3. Perform a real status move, unrestricted comment from another caller,
   Owner change into the home, and Decision answer. Record the Jira key and
   native change or comment IDs, timestamps, journal event IDs, destination, and inbox receipt IDs. Verify one
   receipt per expected event and absence of those event IDs at other homes.
   Check any additional Actor or dependency notices by their own event IDs. For
   workflow delivery, complete a real deploy or release
   run with matching active waits. Record its repo, run ID and attempt,
   matching cards, and one wake receipt for each eligible card.
4. Keep existing wake-ups enabled until Jira catch-up is live and has recovered
   a deliberately dropped test webhook. Verify a single journal event with
   observation method `catch-up` for the test comment's Jira ID.
   Before switching polling off, trigger the bridge-health alert check and
   record the alert and recovery in the rollout card. Verify the relay,
   bridge and polling state for this home. Disable only that home's polling.
   If polling is a dedicated systemd timer, the rollback is
   `systemctl enable --now "$POLL_TIMER"`. Confirm polling stopped, repeat the
   delivery check, and record the result before proceeding to the next home.

If delivery fails after disabling polling, restore polling first. Restore
the prior routing file for future events and leave the direct relay and
bridge running until previously assigned notices drain. Keep the legacy
webhook subscription and its receiver in place. Record receipts and commands
without credentials.

## Install the broker on Serena

Use the Ubuntu `nats-server` package. Before the package starts its service,
place the rendered [NATS config](deploy/nats-server.conf.example) at
`/etc/tinstar-jetstream/nats.conf` and the
[systemd drop-in](deploy/nats-server.service.conf) at
`/etc/systemd/system/nats-server.service.d/tinstar.conf`. The packaged unit
uses the `nats` account and the drop-in creates a persistent, private
`/var/lib/tinstar-jetstream` state directory. Validate the rendered configuration
with `nats-server -t -c /etc/tinstar-jetstream/nats.conf` and confirm the final
listener is limited to Serena loopback. There is no monitoring HTTP listener.

Keep `sync_interval: always` in the `jetstream` block for the standalone
file-backed stream. Synchronous writes close the normal delayed-flush window.
NATS 2.10.7 can still acknowledge a fact after a disk I/O error during sync,
and the fact can be lost. Hulk's journal remains the durable recovery source.
[NATS 2.10.7 file store](https://github.com/nats-io/nats-server/blob/v2.10.7/server/filestore.go#L4919-L4924)

Provision two NATS user NKeys. Store the relay seed as
`tinstar/jetstream-hulk.seed` in Hulk's Clavis vault and the admin seed as
`tinstar/jetstream-admin.seed` in the operator's vault. Render only the public
keys into the config. The relay can publish the Jira fact subjects and receive
replies under its own prefix. Only the admin identity can access the JetStream
management API. SSH forwards the client socket over the existing private
Serena route.

Create the stream once using the admin identity. From `event-publisher/`,
with the local SSH forward active and the admin credential available through Clavis:

```sh
EVENTS_NATS_NKEY_SEED="$(clavis get tinstar/jetstream-admin.seed)" node --input-type=module <<'JS'
import { jetstreamManager } from '@nats-io/jetstream'
import { connect, nkeyAuthenticator } from '@nats-io/transport-node'

const nc = await connect({ servers: 'nats://127.0.0.1:14222', inboxPrefix: '_INBOX.tinstar_admin',
  authenticator: nkeyAuthenticator(Buffer.from(process.env.EVENTS_NATS_NKEY_SEED.trim())) })
try {
  const manager = await jetstreamManager(nc)
  await manager.streams.add({
    name: 'TINSTAR_FACTS', subjects: ['tinstar.fact.>'], storage: 'file',
    max_age: 30 * 24 * 60 * 60 * 1e9, max_bytes: 256 * 1024 * 1024,
    duplicate_window: 10 * 60 * 1e9,
  })
} finally {
  await nc.close()
}
JS
```

## Start the relay on Hulk

Run one relay process per configured name. Use a supervised SSH forward and
relay for unattended operation. The publisher and forward can run independently
of the relay.

```sh
ssh -N -o BatchMode=yes -o ExitOnForwardFailure=yes -o ServerAliveInterval=15 \
  -L 127.0.0.1:14222:127.0.0.1:4222 serena-1
```

In a second terminal, from the installed Event Publisher:

```sh
EVENTS_NATS_NKEY_SEED="$(clavis get tinstar/jetstream-hulk.seed)" \
  ./events relay --config deploy/hulk-jira-relay.json \
  --db /home/farm/srv/event-publisher/data/journal.sqlite
```

The [Hulk config](deploy/hulk-jira-relay.json) selects Jira status and Unblocks When change facts
regardless of [direct Jira Owner delivery](#direct-jira-owner-delivery) and
strips internal owner-routing metadata from published fact frames.
Unblocks When facts identify the changed field and omit both text values.
The tend consumer reads the current condition from Jira.
A fact relay that publishes `ticket.comment.created` sends a notice with the event envelope, the changed field, times, ticket subject, source, observation, and a source reference with the interface, issue id, issue key, webhook event, comment id and issue status. When present, the notice also keeps `confidence_basis`.
The notice leaves out the comment text, any previous comment value, and author ids.
The journal keeps the original comment record.
The shipped [Hulk config](deploy/hulk-jira-relay.json) leaves this type unselected.
Adding an event type to the relay selection requires an approved
publisher change that covers the event type and its audience. Fixture events
always stay local. The relay name also sets the reply prefix
`_INBOX.tinstar_relay.<name>` and must agree with the broker permission.

Pass the relay config explicitly with `--config`. Use `--db` or
`EVENTS_DB` to point the relay at the existing publisher journal. It requires
`EVENTS_NATS_NKEY_SEED` for broker authentication. The shipped `nats://`
endpoint relies on the SSH forward for encryption. A `tls://` endpoint
requires TLS with server certificate verification.

A new relay replays eligible events from sequence zero. Start that replay
with an empty stream and an empty deduplication history. An existing named
relay continues from its saved cursor and skips events excluded by the
selection. To replay earlier matching events after expanding coverage, use
the stream recreation and checkpoint reset procedure below.

### Verify the permanent cutover

After the PR merges with green checks, run the following on Hulk and record
the sequence and event ID of an existing signed Jira status fact from the live
journal.

```sh
./events replay --db /home/farm/srv/event-publisher/data/journal.sqlite --source jira --json
```

On Serena, verify that the active broker config has `sync_interval: always`
in its `jetstream` block. If it is missing, add it, validate the config with
`nats-server -t -c /etc/tinstar-jetstream/nats.conf`, restart
`nats-server.service`, and confirm the existing file-backed stream is available.
Keep the existing store directory.

Follow the [subscriber recovery steps](subscribers.md#stream-recovery) before
recreating the stream during this cutover.

Stop the named live relay if it is running and keep it stopped throughout
the isolated proof. Keep Hulk's signed Jira ingress and publisher running
throughout the cutover. Prepare an empty Serena stream with no deduplication
history, recreating it if needed after a broker disk fault or suspected
stream loss. Check replay into that stream from an isolated journal backup.

After recording the proof, stop the test relay and recreate the stream.
With the live relay still stopped, [reset only its checkpoint in the live
journal](#reset-the-relay-checkpoint). Then start the permanent Hulk relay as
a supervised service with the live journal and supervised SSH forward so it
replays eligible facts from zero.

Once the supervised relay is running, read the current live journal tip
immediately before triggering a controlled Jira status change.

```sh
./events replay --db /home/farm/srv/event-publisher/data/journal.sqlite --last 1 --json
```

Set `sequence` to that tip's `sequence` value. Trigger the change through Jira
so it sends a new signed delivery. Record the issue, the before and after
statuses, and the time of the change. Then run both checks on Hulk.

```sh
./events replay --db /home/farm/srv/event-publisher/data/journal.sqlite --source jira --after "$sequence" --json
./events sources --db /home/farm/srv/event-publisher/data/journal.sqlite
```

Identify the matching `ticket.status.changed` row by issue, transition and
time, and confirm its signed delivery evidence. Record its Jira changelog ID
and event ID, and verify the relay has processed its sequence. Use Serena's
JetStream management API to replay the issue's fact subject and locate the
same event ID, change and changelog ID. Keep stage 1 open until the before-and-after replay
and the new delivery through Hulk ingress, the live journal, the relay and
Serena are recorded. Perform this rollout after merge.

## Facts and recovery

Journal relay fact subjects have the form
`tinstar.fact.<provider>.<subject-type>.<base64url(UTF-8 subject-id)>`.
The payload carries the existing versioned event envelope and the additional
`kind: "fact"` and `topic` fields. A Jira status transition is historical
evidence. A dependency check needs a separate fresh current-state
observation. The journal sequence is local to the originating journal.

The committed journal is the durable outbox. The relay advances its SQLite
cursor past a selected event only after a publish acknowledgment from the
expected stream. Each checkpoint commits the per-source counts of forwarded, unselected and
restricted events in the same transaction. On upgrade, accounting starts at
the existing checkpoint. Eventer reports the earlier range as a coverage gap.

A crash or lost acknowledgment reuses the original
`event_id` as the NATS message ID. JetStream deduplicates inside its
configured window. Consumers must deduplicate logical effects by the stable
event ID even after that window. A broker acknowledgment confirms that the
stream accepted the publish. If sync fails and the fact is lost, ordinary
restart resumes from the saved checkpoint. Recover from the journal using
the procedure below.

`events sources --db <path>` reports the last recorded relay state, the processed
sequence, the last broker acknowledgment and the failing sequence during
retries. If the journal is busy or locked after a broker acknowledgment,
the relay retries the checkpoint write without publishing the event again.
If a non-busy checkpoint write fails, the relay exits with the attempted
sequence and state in supervisor output. The status command continues to show
the last successful write. A failure to initialize or reload the checkpoint
identifies the relay in supervisor output. Compare the saved sequence with
`events replay --db <path>` to locate pending facts.
Check the SSH forward, broker credentials and stream permissions for persistent
failures. Repair the failed dependency and restart the relay to resume from
the saved cursor. The source publisher and journal CLI remain available
through a broker outage.

Access to full Jira envelopes, including issue metadata, status transitions
and any actor account ID, is restricted to the authenticated Tin Star
engineering account's approved audience. That audience comprises Tin Star
and the owner's First Mate bridges, all owner-operated with the same TSW
visibility as Hulk journal readers. This restriction applies to management
API retrieval and replay as well as live delivery. JetStream retains facts
within the stream's 30-day and 256 MiB limits. Facts that age out or are evicted
under the size limit remain available from the journal for relayed events.
The [Jira tend handler](../docs/features/jira-work.md#deterministic-jira-tend-filter-and-handler)
publishes wakes directly to JetStream. Replaying the journal restores the
input events only. Tend reads live Jira state, so replay cannot reproduce
the original wakes reliably.

Before recreating or replacing any stream in this runbook, follow the
[subscriber recovery steps](subscribers.md#stream-recovery).

After any broker disk fault, suspected stream loss, or broker or stream
replacement, stop the named relay. Delete and recreate the file-backed stream
or provision a replacement on a broker configured with `sync_interval: always`.
Start with an empty stream and an empty deduplication history. When replay
targets a populated stream, older facts can evict recent ones under the byte
limit, and cached IDs can cause JetStream to acknowledge those recent facts
without storing them again. If the destination changed, update the relay config.

### Reset the relay checkpoint

Keep the named relay stopped until the final stream recreation or replacement
is complete and its checkpoint has been removed.
As the journal owner on Hulk, remove that relay's per-source counts and
checkpoint together from the live journal, then restart the relay to replay eligible facts from zero.
For the shipped `hulk-jira` relay, run:

```sh
sqlite3 -cmd '.timeout 5000' /home/farm/srv/event-publisher/data/journal.sqlite \
  "BEGIN IMMEDIATE;
   DELETE FROM jetstream_relay_source_accounting WHERE relay_name = 'hulk-jira';
   DELETE FROM jetstream_relays WHERE name = 'hulk-jira';
   COMMIT;"
```

Replay uses the original event IDs. JetStream suppresses duplicate IDs within
its configured window, and consumers use those IDs to deduplicate logical
effects beyond that window.
