# Jira work waits

Use Jira's existing **Waiting For** status and **Event** blocker type. Put one exact
publisher topic in the blocker target. In the blocker condition, put the typed
equality on the first line and give the worker any context below it.

```text
tinstar-wait-v1 {"field":"online","equals":true}
Continue the lab check after checking the current device state.
```

The target is the actual subject reported by the publisher. The following examples
show how to represent three common dependencies.

| Dependency | Example target | Equality after `tinstar-wait-v1` |
| --- | --- | --- |
| Guardian online | `tinstar.state.guardian.<canonical-device-id>` | `{"field":"online","equals":true}` |
| Another Jira card Done | `tinstar.state.jira.ticket.<encoded-issue-id>` | `{"field":"status","equals":"Done"}` |
| A component deployed in PROD | `tinstar.state.deployment.cmsandbox.prod.<component>` | `{"field":"revision","equals":"<commit-sha>"}` |

Use the existing canonical Jira ticket identity `jira:ticket:<cloud-id>:<immutable-issue-id>`
for the Jira subject token, encoded as base64url. A deployment wait uses deployment
observations for the named component. A release or tag has its own state topic.

The coordinator keeps the latest observation for each subject. Publishers send
periodic `tinstar.state.v1` messages with `kind: "state"`, exact `topic`, stable
`event_id` and `source_id`, `observed_at`, `fresh_until`, and a `state` object of
named scalar values. A source with a numeric monotonic revision can include it as
`revision`. Publish `state: null` for a current observation whose state is unknown.
The wake includes the source and exact event ID so the Mate can check the evidence.
Actor blockers and Event blockers without the condition marker keep their usual
human-owned workflow.

The coordinator catches up with state before evaluating Jira waits, then checks
Jira and the linked task before queueing a wake. The Mate bridge checks them again
before writing the inbox note. A successful note is recorded by the existing
`fm-inbox.sh` and acknowledged on the broker. Changes to the blocker, ownership,
and leaving and re-entering Waiting For can start a new wait generation. The Mate
or worker rechecks volatile state before acting and owns subsequent work and card
changes.

## Set up the coordinator

Add `workWaits` to the existing `reconciliation` settings on the hosted Tin Star
coordinator. Each destination must already have a fresh configured fleet snapshot
for that exact home and a working [Mate bridge](subscribers.md) with a durable named
for its `mate` token.

```json
{
  "reconciliation": {
    "workWaits": {
      "server": "nats://127.0.0.1:4222",
      "routes": [{ "mate": "hilda", "home": "/home/farm/fm-hilda" }]
    }
  }
}
```

Set `TINSTAR_WAIT_NKEY_SEED` from the engineering Clavis bundle in the coordinator's
service environment. Provision `TINSTAR_STATES` with file storage, limits retention,
the `tinstar.state.>` subject, and a pull durable `work-waits` on that subject with
explicit acknowledgment. Leave deliveries unlimited and size retention to cover
the replay interval. Keep the existing `TINSTAR_INBOX` file-backed work queue and
one exact durable per home. Retain inbox messages up to receipt and reject new
publishes at capacity, so the coordinator can retry from its local delivery record.

Scope the coordinator's NKey to these subjects. Repeat each `<mate>` entry for each
approved destination.

| Permission | Subjects |
| --- | --- |
| Publish | `$JS.API.CONSUMER.INFO.TINSTAR_STATES.work-waits`, `$JS.API.CONSUMER.MSG.NEXT.TINSTAR_STATES.work-waits`, `$JS.ACK.TINSTAR_STATES.work-waits.>` |
| Publish | `$JS.API.STREAM.INFO.TINSTAR_INBOX`, `$JS.API.CONSUMER.INFO.TINSTAR_INBOX.<mate>`, `inbox.mate.<mate>` |
| Subscribe | `_INBOX.tinstar_work_waits.>`, `tinstar.wait.verify.*` |
| Respond | `allow_responses: true` enables scoped request replies. |

Upgrade the coordinator and Mate bridge together while work-wait delivery is disabled. Add `tinstar.wait.verify.<mate>` to its existing
publish permissions before enabling that route. The verification uses the
bridge's existing response inbox. [NATS authorization documentation](https://docs.nats.io/learn/security/authorization)

## Check a waiting delivery

On a Mate host, `events sources --db <bridge.sqlite>` reports the subscriber's
latest error and receipt. On the coordinator, inspect the existing reconciliation
database read-only, using the service's configuration directory.

```sh
sqlite3 -readonly "$TINSTAR_CONFIG_HOME/card-leases.sqlite" \
  'SELECT card,generation,topic,status,reason FROM work_wait_index;' \
  'SELECT id,card,generation,status,approved FROM work_wait_deliveries;'
```

If delivery is pending, check the card's current condition, the publisher's
freshness, and the exact task and home in the fleet snapshot. The card owner must
resolve uniquely through the configured fleet labels using the TSW owner convention.

The `approved` column records the handoff: 0 means unverified, 2 means verified
without an inbox attempt reserved, and 1 means an inbox attempt may have happened
(including approvals from the original protocol). A route can move before an
attempt is reserved, including after a lost verification reply. The replacement
binding has a fresh broker message ID and the same logical wake ID. The old
binding acknowledges its obsolete message without writing to the inbox.

After an attempt is reserved, a lost reply or interrupted inbox call leaves the
outcome uncertain. Recover that home's journal and inbox first. Preserve the
durable and receipt database so a retry on that binding uses the same request ID.
If the route moved and the receipt is unavailable, the coordinator reports the
unresolved delivery. A worker can still act on the card through the normal workflow.
