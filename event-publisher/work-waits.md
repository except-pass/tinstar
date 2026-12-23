# Jira work waits

For [Eventer card waits](../docs/features/jira-work.md#eventer-card-waits), register through Block. The marker instructions below apply only to the legacy WorkWaits coordinator.

Use Jira's existing **Waiting For** status and **Event** blocker type. Put one exact
publisher topic in the blocker target. In the blocker condition, put the typed
equality on the first line and give the worker any context below it.

```text
tinstar-wait-v1 {"field":"online","equals":true}
Continue the lab check after checking the current device state.
```

The target is the actual subject reported by the publisher. The following examples
show the expected shape for common dependencies. Use an exact `tinstar.state`
subject with at least two tokens after that prefix, or the exact private
workflow subject described below. Topic tokens and field names
accept ASCII letters, digits, underscores, and hyphens. Equality compares a
boolean, finite number, or string without type coercion.

| Dependency | Example target | Equality after `tinstar-wait-v1` |
| --- | --- | --- |
| Guardian online | `tinstar.state.guardian.<canonical-device-id>` | `{"field":"online","equals":true}` |
| Another Jira card Done | `tinstar.state.jira.ticket.<encoded-id>` | `{"field":"status","equals":"Done"}` |
| A component deployed in PROD | `tinstar.state.deployment.cmsandbox.prod.<component>` | `{"field":"revision","equals":"<exact-runtime-revision>"}` |
| Latest successful workflow run on a branch (e.g. `main`) | `tinstar.coordinator.workflow.<repository-token>.<path-token>.<branch-token>` | `{"field":"revision","equals":"<commit-sha>"}` |
| The latest published release at an exact SHA | `tinstar.state.release.cmsandbox.prod` | `{"field":"publishedRevision","equals":"<published-commit-sha>"}` |

See [state publishers](state-publishers.md) for canonical topic identities,
runtime revision and artifact digest fields, and
[current exact publication coverage](state-publishers.md#release-and-deployment).
For an exact-release wait, the coordinator requires fresh state with
`status: "published"` and a lowercase hexadecimal `publishedRevision` of
40 to 64 characters that equals both the requested SHA and the state's
`revision`.

For either workflow wait, [find the exact topic in the publisher's private replay](state-publishers.md#find-a-workflow-topic).
For a branch deployment, enter the full commit SHA in the card. The coordinator
lowercases and hashes it with SHA-256 before comparing it with the latest
successful revision. You can set this wait before you know the new run ID.

For a specific deploy or release attempt, use the exact topic on the published
workflow state and a condition such as `{"field":"conclusion","equals":"success"}`.
The topic identifies one repository, run ID, and attempt. This wait compares
the native Actions result. Actual runtime deployment and exact release
publication use their own state topics.

The coordinator keeps the latest observation for each subject. Publishers send
periodic `tinstar.state.v1` messages with `kind: "state"`, exact `topic`, stable
`event_id` and `source_id`, `observed_at`, `fresh_until`, and a `state` object of
named scalar values. A source with a numeric monotonic revision can include it as
`revision`. A revisionless observation preserves the highest comparable revision
from the same source so a delayed lower revision cannot replace current state.
Publish `state: null` for a current observation whose state is unknown.
The wake includes the source and exact event ID so the Mate can check the evidence.
Wait on the real condition whenever a topic exists for it. If you use a stand-in
such as a resource coming back online, recheck the actual blocker before proceeding.
WorkWaits skips Actor blockers, Event blockers without the condition marker,
and [waits claimed by Eventer](../docs/features/eventer-service.md#cutover-guards-and-storage). The publisher can separately send
[Actor notices](jetstream.md#direct-jira-owner-delivery).

The coordinator catches up with state before evaluating Jira waits, then checks
Jira and the configured route before queueing a wake. Before its first inbox write,
the Mate bridge asks the coordinator to verify the wait and then to reserve the
inbox attempt. Both requests recheck the current wait, route, and matching state.
A successful note is recorded by the existing `fm-inbox.sh` and acknowledged
on the broker. Changes to the blocker, ownership,
and leaving and re-entering Waiting For can start a new wait generation. The Mate
or worker rechecks volatile state before acting and owns subsequent work and card
changes. Each wait generation fires once. If the card stays in Waiting For on
the same generation past the [configured delay](#set-up-the-coordinator), the
coordinator sends one `work_wait_renudge` reminder telling the Owner when the
wait fired and that it cannot fire again. Clear the blocker or write the next wait.

## Set up the coordinator

Enable a controlled route after verifying the publisher subject, scoped broker
credentials and exact Mate bridge. The coordinator uses the same state protocol
for each dependency.

For a controlled setup, add `workWaits` under `reconciliation` in the coordinator's
private `TINSTAR_CONFIG_HOME/config.json` alongside the
[Jira work reader](../docs/features/jira-work.md). Configure each Mate token and
absolute home path once. Each destination needs a working [Mate bridge](subscribers.md)
with a durable named for its `mate` token.

To deliver workflow waits and unlinked `tinstar.state.*` waits
directly to the card's Owner, set `TINSTAR_JIRA_OWNER_ROUTING_FILE` to the
private configuration shared by the
[signed Jira publisher](jetstream.md#direct-jira-owner-delivery).
Every mapped inbox token needs an entry in `workWaits.routes`. Owner-routed
wakes use the current card Owner regardless of `enabledHomes`. A `null`
mapping opts out of direct Owner delivery.

For the initial wake on ordinary state waits, the coordinator checks for a linked worker first.
It uses the routed fleet home matching the Owner through the
[TSW owner convention](../src/coordinator/tswStatusEvents.ts), or the mapped
Owner home when there is no routed label match. If both routes exist, they
must point to the same home. A fleet home needs a fresh, complete snapshot.
A single canonically linked in-flight task keeps the wake on that worker,
with its task and any available spawn generation. If no linked task is
found, direct delivery requires a configured Owner map.

```json
{
  "reconciliation": {
    "workWaits": {
      "server": "nats://127.0.0.1:4222",
      "routes": [{ "mate": "alpha", "home": "/srv/mates/alpha" }],
      "respentNudgeHours": 2
    }
  }
}
```

`respentNudgeHours` defaults to 2 hours from when the coordinator records the
wake's acknowledgment. Set it to `0` to disable reminders. Wakes retired before
the upgrade have no `delivered_at` timestamp and receive no reminder.

Reminders go directly to the mapped Owner inbox without checking the fleet.
Only when no Owner map is configured does the coordinator use the linked
worker's home for an ordinary state wait. The reminder always addresses the
Mate inbox without targeting a task or spawn.

Set `TINSTAR_WAIT_NKEY_SEED` from the engineering Clavis bundle in the coordinator's
service environment. See the [watchdog delivery setup](../docs/features/watchdog.md#recovery-deduplication--independent-heartbeat)
for watchdog findings.

Use the [Mate inbox setup](subscribers.md#broker-and-bridge-setup) with no
message age limit and unlimited delivery attempts.

For Jira work waits, set the inbox acknowledgment wait to allow up to two
30-second verification requests, the inbox call, and the local receipt write.
Provision `TINSTAR_STATES` with file storage, limits retention, the
`tinstar.state.>` subject, and a pull durable `work-waits` on that subject with
explicit acknowledgment. Leave deliveries unlimited and size retention to cover
the replay interval.

For Owner-routed workflow wakes, provision the separate
[TINSTAR_WORKFLOW_STATES stream](state-publishers.md#workflow-run-completions)
before enabling the shared Owner map on the coordinator. Give it an
explicit-ack pull durable named `workflow-waits`, filtered to
`tinstar.coordinator.workflow.>`, with unlimited delivery attempts. Add
`$JS.API.CONSUMER.INFO.TINSTAR_WORKFLOW_STATES.workflow-waits`,
`$JS.API.CONSUMER.MSG.NEXT.TINSTAR_WORKFLOW_STATES.workflow-waits` and
`$JS.ACK.TINSTAR_WORKFLOW_STATES.workflow-waits.>` to the coordinator's
publish permissions. Keep these permissions out of Mate bridge credentials.
With the Owner map enabled, both durables must be available and caught up
before the coordinator can reconcile or verify any wait.

Scope the coordinator's NKey to these subjects. Repeat each `<mate>` entry for each
approved destination.

| Permission | Subjects |
| --- | --- |
| Publish | `$JS.API.CONSUMER.INFO.TINSTAR_STATES.work-waits`, `$JS.API.CONSUMER.MSG.NEXT.TINSTAR_STATES.work-waits`, `$JS.ACK.TINSTAR_STATES.work-waits.>` |
| Publish | `$JS.API.STREAM.INFO.TINSTAR_INBOX`, `$JS.API.CONSUMER.INFO.TINSTAR_INBOX.<mate>`, `inbox.mate.<mate>` |
| Subscribe | `_INBOX.tinstar_work_waits.>`, `tinstar.wait.verify.*` |
| Respond | `allow_responses: true` enables scoped request replies. |

Upgrade the coordinator and Mate bridge together while work-wait delivery is
disabled. Add `tinstar.wait.verify.<mate>` to the bridge's existing publish
permissions before enabling that route. The verification uses the
bridge's existing response inbox. [NATS authorization documentation](https://docs.nats.io/learn/security/authorization)

## Check a waiting delivery

On a Mate host, `events sources --db <bridge.sqlite>` reports the subscriber's
latest error and receipt. On the coordinator, inspect the existing reconciliation
database read-only, using the service's configuration directory.

```sh
sqlite3 -readonly "$TINSTAR_CONFIG_HOME/card-leases.sqlite" \
  'SELECT card,generation,topic,status,reason FROM work_wait_index;' \
  'SELECT id,card,generation,status,approved,delivered_at,renudge_status FROM work_wait_deliveries;'
```

Check the card's current condition, Owner, and target Mate inbox durable.
Use the status and reason from `work_wait_index` to narrow down the cause.

- `waiting` with `Waiting for a fresh matching state`: no fresh, non-null
  observation satisfies the condition. Check `observed_at`, `fresh_until`,
  and `state` in `work_wait_states`, including the publication fields for
  an exact-release wait.
- `waiting` with `Owner opts out of work wakes`: the card's current Owner is
  mapped to `null` in the shared Owner map.
- `pending` with `The work wait Owner has no configured route` or
  `The work wait Owner route has no configured inbox`: the card's Owner is
  blank or unmapped, or its mapped token is missing from `workWaits.routes`.
- `pending` with `An approved work wake home has no fresh routing evidence`:
  the Owner's home is configured in `fleet`, so a fresh complete snapshot is
  required to confirm whether a task is linked before falling back to Owner
  routing.
- `pending` with `No current inbox route matches this card`:
  check whether a direct wake has an Owner map. For ordinary state waits,
  also check for ambiguous fleet labels, conflicting route homes, or more
  than one in-flight task linked to the card.

If the Owner changes before the bridge reserves a queued wake's inbox
attempt, the coordinator answers verification of the old wake with `obsolete`.
The coordinator evaluates the new generation against the current Owner and
state. Repeated matching observations keep one logical wake per generation.

The `approved` column records the handoff: 0 means unverified, 2 means verified,
and 1 means reserved for inbox delivery. The bridge saves its own attempt
before calling the inbox. If the reservation reply was lost, a newer attempt
in that same bridge journal can replace the unstarted reservation. The
coordinator can then move the wake. The replacement binding has a fresh
broker message ID, even when it returns to a previous route. The logical wake
ID stays the same. The old bridge acknowledges the obsolete message without
writing to the inbox.

The reservation reply supplies the note with the evidence verified just before
delivery, including the worker generation for task-linked waits. A confirmed
durable broker ack can retire an attempted wake while the fleet read is stale.
If an inbox call may have started or the reservation predates bridge attempt
records, recover the original home's journal and inbox first. Preserve the durable and receipt
database so a retry on that binding uses the same request ID. If the route
moved and the receipt is unavailable, the coordinator reports the unresolved
delivery while the worker can still act through the normal card workflow.
