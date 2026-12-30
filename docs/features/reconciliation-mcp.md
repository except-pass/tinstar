# Conversational Overview

Tin Star exposes a real [MCP SDK Streamable HTTP](https://ts.sdk.modelcontextprotocol.io/server) endpoint at `POST /api/reconciliation/mcp` on the existing backend. It reads the configured reconciliation sources and steers a selected Overview or Decisions tab. The UI uses the same pure semantic reducer as clicks. It also exposes [shared work reads and policy-aware workflow operations](workflow.md), independent of any window, including [deployed feature review responses](workflow.md#deployed-feature-review). There are no shell execution, dispatch, merge or domain-priority tools.

## Start and connect

For ready request navigation and owner routing, see the [queue contract](reconciliation-queue.md).

Use Node >=22.13. Configure fleet/Notion reads as described in [reconciliation-floor.md](reconciliation-floor.md). The configured list covers only those homes; a successful connection does not certify a whole-farm census. No extra source credentials or public listener are created by MCP.

```sh
npm ci
npm run build:all
TINSTAR_CONFIG_HOME=/absolute/private/tinstar-config node bin/tinstar.js --host 127.0.0.1 --port 5281 --no-open
```

Open `http://127.0.0.1:5281/`. Each window has an ephemeral `scene_id` available through `list_ui_sessions` (also the view's `data-scene-id` attribute for browser tests). Two tabs have separate IDs, revisions and selections. A reload creates a new ID. Overview and Decisions keep the same registered scene while switching between them; other views disconnect the presentation bridge until return. One of these two views must remain open to apply commands; background browser throttling can delay acknowledgments. See the [Decisions reference](reconciliation-queue.md#decisions-tab) for its focus and flash behavior.

The first backend start creates `<TINSTAR_CONFIG_HOME>/mcp-token` (default `~/.config/tinstar/mcp-token`), a random per-install token with mode 0600. Tin Star never prints it or sends it to the browser. Config permission trouble disables MCP with a visible API error while source viewing continues. The operator can rotate the token by removing that file while the backend is stopped, restarting, and updating their client’s private secret. Do not paste it into chat, command history, screenshots or source control.

Use a conversational client with **Streamable HTTP and custom Authorization headers**. For an installation-token client, use these private connection settings. For a mate client, follow the [Tin Star work tools setup](#tin-star-work-tools-for-mates).

```json
{
  "url": "http://127.0.0.1:5281/api/reconciliation/mcp",
  "headers": { "Authorization": "Bearer <contents of your private mcp-token file>" }
}
```

This is the transport configuration, not a universal client configuration-file format. Some clients support OAuth only; those cannot use this initial private-token interface directly. The official MCP Inspector accepts a Streamable HTTP URL and custom request headers; SDK clients can use `StreamableHTTPClientTransport` with `requestInit.headers` (example below). Use the client’s secret settings, rather than putting the literal credential in a repository.

Localhost is the default. For a remote client, the operator must explicitly bind the existing backend to its Tailscale address and permit the intended tailnet client under the tailnet ACLs; set the URL to that private address. Both MCP and its UI bridge reject peers outside loopback/Tailscale IPv4/IPv6 ranges, ignore forwarded headers, and enforce the application origin policy for browser requests. Do not publish, forward or reverse-proxy this route publicly: a proxy running on localhost would itself be a trusted network peer. For an outbound ChatGPT tunnel, use the separately authenticated scoped facade below; never target this private route directly. Remote web/desktop UI origins must also be in the existing application origin allowlist. No network configuration is silently changed.

For manual resource availability, see the [operator setup and diagnostic runbook](../../event-publisher/state-publishers.md#manual-operator-state).

## Watchdog inbox tool

In the backend’s private `config.json`, set `mcp.watchdogLabel` to the watchdog’s
`X-Tinstar-Caller` value and restart the backend. Use a label distinct from every
entry in `mcp.mateLabels`. The private endpoint uses the shared installation
token and the caller label selects the catalog that exposes
`deliver_watchdog_finding`. The scoped tunnel facade exposes its own tool
catalog. See the [watchdog delivery setup](watchdog.md#recovery-deduplication--independent-heartbeat)
for routing and inbox requirements.

## Tin Star work tools for mates

Mates read and write cards through Tin Star work tools. They use the shared Tin
Star MCP installation token and send their mate label as `X-Tinstar-Caller` on
each request to `/api/reconciliation/mcp`. Only Tin Star talks to Jira.

In the backend's private `config.json`, list the exact mate labels in
`mcp.mateLabels`, then restart the backend. Tin Star registers the Jira work
tools when a work project is configured. Without a work project, the mate
catalog opens when manual state or [Eventer](eventer-service.md) is configured.
For access to the mate-only `publish` tool, see [publishing and scheduled observations](eventer-service.md#publishing-and-scheduled-observations).

```json
{
  "mcp": {
    "mateLabels": ["Mate A", "Mate B"]
  }
}
```

For a mate client, use these request headers with the existing private MCP URL.
Load the shared token from the client's secret store.

```json
{
  "Authorization": "Bearer <shared Tin Star MCP installation token>",
  "X-Tinstar-Caller": "Mate A"
}
```

When upgrading from per-mate grants, replace `mcp.mateJiraGrants` with
`mcp.mateLabels` and replace the old bearer in each mate client's secret store.
Refresh the client's tool catalog for `check_write_access`, which replaces
`check_jira_write_access`.

The shared installation token grants access to the standard MCP catalog. A
request with a missing or unlisted `X-Tinstar-Caller` label receives that catalog,
which also exposes read-only `check_write_access` whenever Jira work is
configured (reporting the effective caller after [grant verification](#pr-and-release-reads-slice-b),
or `Tin Star MCP` when unlabelled). The watchdog checks only shared access. Each mate must call
`check_write_access` through its own MCP client to verify that client's access.
Share the token only with clients trusted to use the standard catalog.

A configured mate label selects the mate policy so clients can attribute work
and avoid accidental edits outside that policy. Tin Star uses the effective
caller label for attribution and Owner matching. See [caller verification](#pr-and-release-reads-slice-b)
for the `owner-chatgpt` exception.

The mate policy exposes four Tin Star work tools:

- `get_work` reads a known card in the configured Jira project by immutable ID.
- `update_work` accepts `kind: "jira_edit"`, the card ID and an operation ID.
  Mates can leave notes on configured Jira Tasks and Epics. Tin Star
  quotes notes and records the supplied mate label in Jira. Blockers, check-ins
  and Decision Questions require the Jira Owner to match the mate's caller label.
  Notes are optional for those edits. A mate can set a typed external blocker
  when there is no primary blocker. See [Jira check-in edits](jira-work.md#jira-check-in-edits)
  for `next_check_in`. For `add_questions`, see the
  [Jira Decision workflow](jira-work.md#answer-decision).
  In **Ready for Review**, the mate named as Jira Owner can reserve one
  existing review criterion that the owner's word alone can settle. Send
  `reserve_for_owner` as the only edit, for example
  `{"criterion_id":"AC-02","question":"Did you switch on the badge?"}`.
  Never use it to request work or missing proof. The card stays in review.
  Jira records the mate, time, question and criterion wording. The reservation
  applies only to that ID and wording in the current review cycle.
  See [how TinSnips checks reserved questions](review-packet.md#private-tinsnips-review).
  Owner and assignee changes, decision answers, and other status moves retain
  their existing authority.
- `attach_work` [attaches a file to Jira](jira-work.md#attach-a-file-to-jira).
  Tin Star quotes each line of a mate's optional note in the provenance comment.
- `check_write_access` checks Tin Star's Browse Projects, Edit Issues, Add
  Comments and Transition Issues permissions in the configured project. `available` confirms
  those permissions only. The check excludes Create Attachments. A 401 from MCP
  or a `denied` result identifies access failure, and `unknown` identifies
  an unconfirmed Jira read. This check makes no writes. Separately verify a
  real write and readback on a designated disposable Jira card when enrolling
  a mate, since issue-specific rules can further restrict writes.

Use the Tin Star work tools over the existing private connection. The Jira
service credential stays on the backend.

## Scoped outbound tunnel facade

`tinstar-mcp-tunnel` is a separate loopback-only MCP facade for an existing backend.
It forwards only the approved tools below using that backend's canonical projection and command receipts; it has no source collector or UI bridge of its own.
The private `/api/reconciliation/mcp` endpoint remains private.
Build with `npm run build:all`, then run:

```sh
TINSTAR_CONFIG_HOME=/absolute/private/tinstar-config node bin/tinstar-mcp-tunnel.js \
  --upstream-port 5281 --port 5297 \
  --caller-id owner-chatgpt --caller-token-file /absolute/private/facade-caller-header
```

The facade serves `/mcp` only on `127.0.0.1`. Its default port is 5296. The examples and LIVE handoff explicitly select 5297.
By default, authenticated callers can read and make shared workflow changes even though the startup line says `(read only)`.
Add `--allow-view` explicitly to authorize `present_view` and `next_queue_item`; these change presentation only.

For a read-only gateway, start the facade with `--read-only` and check for `(restricted --read-only)` in the startup line.

```sh
TINSTAR_CONFIG_HOME=/absolute/private/tinstar-config node bin/tinstar-mcp-tunnel.js \
  --read-only --upstream-port 5281 --port 5297 \
  --caller-id gateway --caller-token-file /absolute/private/facade-caller-header
```

In this mode, the facade lists and forwards only the available tools among `search_work`, `get_work`, `get_card_context`, `get_workflow_rules`, `next_decision`, `list_prs`, `get_pr` and `get_release_status`. It rejects all other tools locally. It excludes `get_work_views` because it can complete pending decisions and handoffs. Callers cannot change a card, claim, lease, decision, review or handoff, or start a write. As with reads by any caller, the server still records board observations, clears resolved waits and removes moved issues from local tracking. `--read-only` and `--allow-view` cannot be combined.

The approved caller boundary is the private org tunnel. Generate a separate opaque random token of at least 32 non-whitespace characters. Store the full Authorization header value in a single owner-only file shared by the facade and tunnel-client: `Bearer <opaque-random-token>` on one line, with an optional trailing newline. Raw tokens, extra lines and double prefixes are rejected by the CLI. Normal ChatGPT needs no extra authentication; tunnel-client injects the header from this file.
Both credential files must be owned by the runtime user with no group/other permissions (normally 0600).
The facade reads the existing install token from `TINSTAR_CONFIG_HOME/mcp-token` without creating or rotating it.
Never use the install token as the caller token.
Missing/invalid caller configuration prevents startup; wrong, missing or duplicate Authorization and browser origins are rejected.
Forwarded identity headers grant no authority.

The facade accepts stateless `2026-07-28` requests from ChatGPT/tunnel-client as
well as the existing SDK `2025-11-25` path. Modern requests carry matching
`Mcp-Protocol-Version` and `params._meta['io.modelcontextprotocol/protocolVersion']`,
plus `Mcp-Method` and (for calls) `Mcp-Name`. `server/discover` advertises the
facade's supported versions and tools capability; `tools/list` returns only the
configured caller's tools. Discovery and tool lists use private, zero-TTL cache
hints and all responses retain `Cache-Control: no-store`.
SDK 1.x does not yet support this revision, so compatibility is confined to the
facade's discovery/list/call requests; the private backend transport is unchanged.
No version-rewriting proxy is needed in front of the facade.

Tool input schemas come from the registered Zod schemas, with shared schemas
inlined and an object root for every tool. In read-only mode, the facade omits
`refresh` from the `search_work` and `get_work` schemas and rejects `refresh=true`
locally because refresh can trigger workflow updates.

`update_work` exposes
all operation kinds and their required fields as discriminated `oneOf` branches.
For clients that inspect only root properties, the root exposes the
[wait inputs](workflow.md#waiting-for-writes) in shared workflow mode or the
`jira_edit` inputs when native Jira is configured. In both cases, the root
`card_id` accepts every ID supported by the registered branches. When native Jira
is configured, the root `next_check_in` also accepts the formats published by the
registered branches. See [native Jira work tools](jira-work.md#mcp-calls) for
configured-project operations. Shared `update_work` branches (including
`close_worker`), exact prepared claims, `not_for_me`, and `get_card_context`
use [Jira pilot IDs](jira-adapter.md#field-mapping) in Jira work mode. See the
[handoff target rules](workflow.md#one-call-approved-implementation-handoffs)
for `submit_handoff`.

The retired Notion source is disabled in deployment configuration. Removing the
legacy Notion integration is a separate follow-up.

Tools with no arguments publish a closed empty object. The SDK validates calls
against the registered Zod schemas. Tools omit optional task-execution metadata: these tools do not
support task execution, and `execution` is absent from the `2026-07-28` Tool
shape (it was optional in `2025-11-25`).

For the facade command above, the tunnel runtime must target `http://127.0.0.1:5297/mcp`, for example:

```sh
tunnel-client run \
  --control-plane.tunnel-id tunnel_YOUR_EXISTING_ID \
  --control-plane.api-key file:/home/farm/.config/tinstar-tunnel/control-plane-api-key \
  --mcp.server-url 'url=http://127.0.0.1:5297/mcp,channel=main' \
  --mcp.extra-headers 'Authorization: file:/absolute/private/facade-caller-header' \
  --health.listen-addr 127.0.0.1:0
```

The control-plane key is already placed at the path above; never read or print it. Keep credentials out of argv values, environment values, logs and source control; only file paths appear in commands.
Do not enable embedded stub mode, payload capture, raw HTTP logging or public health listeners.
The facade checks the injected bearer on every request, sends the separate install token and its configured caller credential to the fixed localhost backend, and refuses redirects. The backend verifies both credentials for configured PR-read grants; client-supplied identity and owner headers are never forwarded. It does not implement OAuth/DCR or advertise an OAuth issuer.

Firstmate owns deployment and live ChatGPT acceptance after deploy; local SDK/browser proof does not establish live acceptance. Presentation tools still require `--allow-view`; shared workflow tools use the same authenticated caller boundary. Catalog changes require connector refresh after deploy. Do not modify or restart the existing live tunnel during validation.

For the LIVE floor operator handoff, use the installed Node executable and deployed repository directory as the service's working directory. The exact facade command is:

```ini
Environment=TINSTAR_CONFIG_HOME=/home/farm/srv/tinstar-config
ExecStart=/usr/bin/env node bin/tinstar-mcp-tunnel.js --port 5297 --upstream-port 5281 --caller-id owner-chatgpt --caller-token-file /home/farm/.config/tinstar-tunnel/facade-caller-header --allow-view
```

Use that same caller file path in the tunnel's `--mcp.extra-headers 'Authorization: file:/home/farm/.config/tinstar-tunnel/facade-caller-header'`; the mapping remains `url=http://127.0.0.1:5297/mcp,channel=main`. Use the caller-file format and ownership requirements above. The backend's `mcp-token` remains a separate raw install token.
Restart the facade after rotating either credential; restart tunnel-client after caller-file rotation so both use the same value. The facade never installs a service or changes tunnel configuration automatically. These are operator handoff instructions, not validation commands against the live floor.

Whenever the facade tool catalog changes (tools added, removed or renamed), refresh tools in the ChatGPT connector settings (chatgpt.com settings -> Connectors -> Tinstar -> refresh); ChatGPT caches the tool list from connector discovery and keeps showing stale tools until refreshed.

## Tools and authority

### Conversation continuity probe (Phase 1)

`session_probe(session_token?)` is a read-only experiment available through both
the private endpoint and the scoped facade, without a browser. It never reads or
changes cards, status, owners or worker links. It implements no card leases.

Without an argument it returns `outcome: issued` and an opaque `session_token`.
Carry that token explicitly in the next call's arguments. A recognized token
returns `matches_known_token: true`; an unknown token returns false with a fresh
probe instruction. Tokens are bound to the existing authenticated caller and
credentials, kept only as hashes in backend memory, and limited to the latest
256 issued tokens. Backend restart forgets them. This is a diagnostic lifetime,
separate from the [durable card lease](#session-scoped-card-leases). Metadata does not authenticate a
caller or bind a probe token to a conversation; copying a token to another
conversation with the same caller would recognize it too.

Probe calls record only HTTP header **names** and top-level request `_meta`
**keys**, in `session-probe-facade.jsonl` and `session-probe-backend.jsonl` under
each process's `getConfigRoot()`. Each owner-only file retains at most 128 calls,
64 names per collection, and 128 characters per name. No values, caller labels,
arguments or tokens are logged. Only calls to this tool produce these logs.
Backend `log_recorded: false` or a facade warning means diagnostic coverage is
unavailable; token calls still work. The two files distinguish tunnel arrivals
from backend forwarding. Facade tool calls now preserve request `_meta`; they
still do not forward client identity headers.

Identity inventory from the implementation:

| Signal | Availability and meaning |
| --- | --- |
| Incoming `Mcp-Session-Id` | Observable at facade ingress if sent; both facade and backend use `sessionIdGenerator: undefined`, creating fresh MCP server/transport instances per request. No server session ID is issued or promised, and the facade does not forward this header. |
| Facade `Authorization` | Separate configured private-tunnel caller credential injected by tunnel-client. It identifies the configured caller boundary, not an individual ChatGPT conversation or OAuth subject. |
| Backend `Authorization` | Per-install credential supplied by facade. Direct private clients share that install authority; it is not conversation identity. |
| `X-Tinstar-Caller` / `X-Tinstar-Caller-Authorization` | Facade-configured caller label and credential proof. Incoming client copies are discarded. See [grant verification](#pr-and-release-reads-slice-b) for private PR reads and owner attribution. Multiple conversations can share this caller. |
| OAuth `authInfo` / subject | Neither endpoint implements OAuth middleware or sets SDK `authInfo`. There is no verified per-ChatGPT-user OAuth subject here. |
| Tool request `params._meta` | Available at facade handler and, with this change, forwarded to backend handler `extra._meta`. Actual connector keys must be established by the live probe; code inspection cannot establish their presence. |
| `openai/session`, `openai/subject`, `openai/organization` | Official OpenAI documentation describes anonymized conversation, user and organization identifiers respectively. These are client metadata, not this service's credential authority. No values are used by this probe. |
| `openai/locale`, `webplus/i18n`, `openai/userAgent`, `openai/userLocation` | Documented locale/legacy locale and optional user-agent/location hints; not conversation identity or authorization. |
| `openai/widgetSessionId` | Documented host-provided tool-result metadata for a mounted widget; not a browser-independent conversation identity. |
| `Mcp-Protocol-Version`, `Mcp-Method`, `Mcp-Name` and protocol `_meta` | Protocol/routing consistency signals, not user or conversation identity. |
| SDK JSON-RPC request ID and initialize `clientInfo` | Request correlation / client implementation information. Facade creates an upstream client per request with its own fixed client name. Neither is a stable conversation identifier. |
| Remote address, forwarded headers, user agent, UI `scene_id`/`session_code` | Network hints or separate browser presentation identity. No conversation identity is inferred from them. |

Code sources: [facade](../../src/server/reconciliation/tunnel.ts),
[backend](../../src/server/reconciliation/mcp.ts),
[tool catalog](../../src/server/reconciliation/toolCatalog.ts),
[probe](../../src/server/reconciliation/sessionProbe.ts), and
[PR caller grant](../../src/server/reconciliation/prReadGrant.ts).
Official source (checked 2026-11-12):
[OpenAI client metadata and tool results reference](https://developers.openai.com/plugins/reference).
The documentation describes `openai/session`; it does not prove that the deployed
Tin Star connector sends it, preserves it across turns, or separates threads.
Names-only logs also cannot prove equality or uniqueness of metadata values.

After deploying this probe and refreshing the connector catalog, run this
prompt independently in **three new ChatGPT conversations**:

> Call Tin Star session_probe without a token. Keep the returned token private
> in tool context. Call session_probe again with that exact session_token.
> Report only issued/recognized and diagnostic coverage, never the token.

Then send a later user turn in each conversation:

> Call session_probe with the token previously issued in this conversation.
> Report only recognized/unknown and diagnostic coverage. Do not mint a new
> token to conceal a failed continuation. Never show or save the token.

Record each thread's outcomes, later-turn retention and the observed key/header
names without tokens or metadata values. Independent initial calls receive
independently generated tokens; local integration tests verify their
distinctness and retry recognition. That synthetic test is not evidence of
ChatGPT retaining tokens. A successful live later-turn test proves explicit
argument continuity only; it does not certify automatic metadata identity.
If a thread loses its token, record the failure. Restart/eviction yields unknown
by design; do not restart the backend between the live continuity calls.
Durable claims use the separate [session-scoped card lease contract](#session-scoped-card-leases).

The table describes the standard catalog. See [Tin Star work tools for mates](#tin-star-work-tools-for-mates) for the catalog selected by a configured mate label.

| Tool | Result |
| --- | --- |
| `events(...)`, `subscriptions(...)` | [Event discovery and durable watches](eventer-service.md) when configured. The [outbound tunnel facade](#scoped-outbound-tunnel-facade) excludes both tools. |
| `search_work(...)` | Scoped, paginated work properties, UI search predicates, links, evidence and coverage without a browser |
| `get_work(...)` | Exact configured-board card, bounded body/comments, linked worker/PR evidence and freshness without a browser |
| `get_workflow_rules()` | Current code-enforced [workflow rules and operation contracts](workflow.md) |
| `get_work_views()` | [Deliverable reviews](workflow.md#deployed-feature-review), shared [Needs Will and advisory execution warnings](workflow.md#slice-3-shared-operational-views-and-normal-use), including [native Jira requests](reconciliation-queue.md#source-limits-and-prerequisites), and the [owner-ready request grouping](reconciliation-queue.md#owner-ready-by-repository). PR details retain the existing owner authorization boundary. |
| `start_work(...)`, `update_work(...)` | [Shared workflow operations](workflow.md): contracts, enforced rules and partial-save handling |
| `create_work(...)`, `transition_work(...)`, `link_work(...)`, `attach_work(...)` | [Native Jira work operations](jira-work.md#mcp-calls). The [outbound tunnel facade](#scoped-outbound-tunnel-facade) excludes `attach_work`. See the Jira reference for `get_work` and `update_work` inputs. |
| `next_decision()`, `answer_decision(...)`, `return_to_mate(...)` | [Jira decision-review tools](jira-work.md#jira-decision-review-tools). |
| `submit_handoff(...)` | [Approved implementation handoffs](workflow.md#one-call-approved-implementation-handoffs): recording, assignment outcomes, full-contract retrieval and rollout requirements. |
| `list_ui_sessions` | Window IDs and six-character codes, owner designation, surface/route/title, visibility/focus, selection, commit timestamp, source timestamp, last heartbeat and revision; no browser session secrets |
| `get_scene(scene_id? / session_code?)` | Last browser-applied presentation, rendered-scene timestamp/read-failure status, current server freshness/coverage, counts, semantic card/actor/claim indexes, legacy arrangements and shared organizer groups |
| `read_record(scene_id, target, evidence?)` | Actor/execution, manager, task/card, claim, group or root; optional bounded claim evidence and source freshness |
| `get_card_context(scene_id, card_id)` | Authorized board card properties plus bounded source prose, with explicit availability and omissions |
| `get_queue(scene_id)` | Ordered readiness, exact per-source identities/readiness and response anchors, or `queue-source-unavailable`; see [queue reconciliation effects](workflow.md#first-mate-decision-reconciliation) |
| `get_worker_link_report()` | Read-only [worker-link backfill report](../notion-worker-links.md#slice-b-backfill-and-deterministic-mismatch-report); no open window or `scene_id` required |
| `list_prs(offset?, limit?)` | Shared PR Operations open inventory, captured heads, card links and coverage; requires a verified owner binding |
| `list_prs(view: "owner-ready", recheck?)` | Returns the [owner-ready bundle with scoped PR evidence](reconciliation-queue.md#owner-ready-by-repository) in `ownerReady`. Pagination applies to ordinary inventory only. Requires the same verified owner binding. |
| `get_pr(url, head, include_files?, offset?, limit?)` | Shared exact-head description, checks, reviews, optional file metadata and card/worker attribution; requires a verified owner binding |
| `get_release_status(offset?, limit?)` | Shared Releases PR-first observations, links, production receipts/ancestry, dry-run eligibility and verification requirements; no owner/write authority |
| `present_view(...)` | Enqueue a semantic action for one selected tab and wait up to two seconds for its acknowledgment |
| `next_queue_item(...)` | Navigate the real S4 ordered verified-ready queue with the same acknowledgment protocol |
| `get_command(scene_id, command_id)` | Query a prior command outcome without applying it again |

### PR and release reads (Slice B)

These tools use the same `PullsApi` / `ReleasesApi` instances as the UI, including
its bounded demand caches and shared `AssociationStore`. They require no open
Overview window. They never write associations, change releases or approve PRs.

The authoritative input schemas and defaults live in
[`registerDomainReadTools` and its shared pagination schema](../../src/server/reconciliation/domainReads.ts)
and are exposed through MCP `tools/list`.

**PR reads require an explicit, revocable caller grant (owner-approved Option A).**
With no matching grant, `list_prs` and `get_pr` return
`{outcome:"unauthorized", prerequisite:"...verified owner binding..."}` before
invoking private PR readers. In the backend's private `config.json`, configure:

```json
{
  "mcp": {
    "prReadGrants": [{
      "callerId": "owner-chatgpt",
      "callerTokenFile": "/absolute/private/facade-caller-header",
      "ownerLogin": "existing-owner@example.com"
    }]
  }
}
```

Merge this key into the existing configuration. `ownerLogin` must already be in
`ask.ownerLogins` under the same valid Ask configuration used by browser PR
Operations. `callerTokenFile` is the same owner-only file supplied to the existing
facade's `--caller-token-file` (one `Bearer <separate-token>` line); no secret
values go in config or PR evidence. The facade must run the updated code to
forward its authenticated proof. The backend requires its own `mcp-token` plus
the matching caller ID **and** separate caller credential. Knowing an ID or
installation token, sending an owner header, or reaching loopback/the tunnel
alone grants no PR access. No browser session is needed and no owner header is
synthesized.

Configuration, owner membership and credential files are reread for each private
PR read and each MCP request claiming `owner-chatgpt`. Delete the entry to revoke on the next call, without restarting backend or
facade; already running reads may finish. Missing, malformed, mismatched or
unreadable configuration/credentials fail closed. Rotating the caller file
revokes the old proof immediately; restart the facade and tunnel-client to load
the new caller credential as described above. Backend installation-token
rotation still requires a backend restart under its existing token lifecycle.

Tin Star also checks this grant before honoring `X-Tinstar-Caller: owner-chatgpt`
on `/api/reconciliation/mcp`. If the matching `mcp.prReadGrants` entry is absent
or the `X-Tinstar-Caller-Authorization` proof is missing or invalid, Tin Star
treats the call as unlabelled (`Tin Star MCP`). The caller can still read and
post with the usual unlabelled permissions, but cannot [accept reviews](jira-work.md#owner-only-review-acceptance).
Answers, comments, audits and receipts carry no owner attribution.

Everyone sharing the owner's verified connection counts as the owner. Other
caller labels remain self-declared for PR attribution. [Eventer caller grants](eventer-service.md#caller-identity-option-a) are separate from PR grants.

`list_prs` and `get_pr` retain the shared PR Operations repository/owner scope
and bounded outputs. The grant gives no browser API access, merge, GitHub PR
approval, review submission, dispatch, Notion write or release authority.
`get_release_status` needs no PR grant. Firstmate adds the live entry after merge
and guarded deployment; this documentation does not establish live availability.
Then request one ChatGPT connector refresh and verify both reads through ChatGPT
against the same PRs in PR Operations before claiming live acceptance.

Once authorized, inventory preserves the authenticated reader account/scope,
canonical `repository#number` identity, captured head, multiple active/historical
association events, repository statuses and `associationsComplete`. CI/reviews
load on demand with `get_pr`; the inventory cannot decide “needs review”. Detail
rechecks the current origin before consulting head-keyed caches, retains unknown
or partial checks/reviews, and returns the shared attribution projection with its
completeness and claim verification/state fields. Files are bounded metadata,
with independent source completeness and response pagination. No patches are
returned. Observed approval/CI is never a merge permission or branch-policy claim.

`get_release_status` calls `ReleasesApi.read(false)`. Its `releases`, `pulls`,
`unassociatedCards`, `reconciliation.cards` and `reconciliation.targets` are each
paginated independently using the same `offset`/`limit`. Each collection has its
own `{total,next_offset}` under `pagination`; follow every relevant next offset.
These totals describe observed rows, not a certified production queue count.
Native releases and `releaseSource` use the [Releases source contract](releases.md#github-native-source-and-evidence-boundaries).
All collection warnings, association completeness, GitHub sync status, receipt
source status/timestamps, per-target provenance and opt-in verification decisions
remain visible. An `available` outcome means the projection was read; inspect
those fields to determine whether its sources are complete/fresh. A source outage
returns `unavailable` and unknown status rather than an empty successful queue.
Automation drafts are omitted; eligibility remains a dry run. Missing evidence
or a tag alone never proves production shipment.

Pagination is a view of the current shared projection, not a frozen snapshot;
source refreshes can change membership between pages. There is no new service,
cache or persistent graph. After deployment, follow the
[connector catalog refresh instructions](#scoped-outbound-tunnel-facade).

Targets have `{kind,id}`. Kinds are `card`, `execution`, `claim`, `manager`, `group`, `you` and `firstMate`. Use IDs returned by reads, never title matching. Executions retain First Mate home/task/attempt identity. Claims distinguish confirmed, textual, inferred and conflicting relationships.

`present_view` requires `command_id`, `expected_revision`, and `action`; use the user-confirmed `scene_id` or `session_code`, or omit both to use the owner-designated tab (a sole connected tab is also unambiguous). Multiple connected tabs with no designation return `ambiguous-session`; never select by last heartbeat. An explicit ID remains backward compatible. Optional `ttl_ms` is 500–15000 (default 8000). The authoritative action shapes and validation bounds, including Smart Search conditions, reveal, clear and view restoration, live in [`actionSchema` and `searchFilterSchema`](../../src/shared/reconciliationCommands.ts). The following lists the non-search actions:

```text
{type:"set-organizer", organizer:{outer:field|"none", inner:field|"none", order:field|"operational", direction:"asc"|"desc"}}
{type:"set-status-filter", filter:{preset:"operational"|"all"|"custom", statuses:string[]}}
{type:"set-donut-filter", filter:{cards:string[], workers:string[]}}
{type:"clear-donut-filter"}
{type:"reset-floor"}
{type:"set-sort", sort:"activity"|"priority"}
{type:"set-links", visible:boolean}
{type:"set-arrangement", arrangement:"initiative"|"secondMate"|"machine"}
{type:"set-expanded", target:{kind:"manager"|"group",id}, expanded:boolean}
{type:"navigate-card", cardId:string}
{type:"focus", target:{kind,id}}
{type:"set-exceptions", enabled:boolean}
{type:"set-roadmap", expanded:boolean}
{type:"open-queue", cardId?:string, itemId?:string}
{type:"navigate-queue", direction:"next"|"previous"}
{type:"close-queue"}
{type:"flash", targets:[{kind,id},...], durationMs?:0..4000}
{type:"clear-transient"}
{type:"clear-selection"}
```

Fields are `manager`, `machine`, `workerStatus`, `activity`, `initiative`, `epic`, `status`, `owner`,
`priority`, `checkIn`, `due`, `edited`, `area` and `subArea`. `operational` is
accepted only for Order. The [Overview reference](overview.md) owns preset,
base-scope and donut-filter semantics, including persistence and clear behavior.
`get_scene` returns
`records.groups` computed for this window's organizer and filters; group IDs and
outer IDs are valid expansion/focus targets. `read_record` accepts both. Status
options come from the source schema and observed cards. Browser persistence,
including assistant changes after React commits, follows the
[presentation preference rules](overview.md).
Legacy `set-arrangement` maps `secondMate` to Manager, `machine` to Machine and
`initiative` to one group, without inferring Initiative from parents. Legacy
`set-sort` maps activity to Last activity descending and priority to Priority
ascending. New clients should use `set-organizer`.

An accepted `focus` supersedes previous `open-queue` item or card targeting.
Focus and flash reveal relevant ancestors/roadmap and clear the exception filter. Saved filters remain unchanged for focus and flash. Assistant navigation/reveal clears masks and closes the Desk overlay so the requested target is accessible; the [Overview scope rules](overview.md) govern temporary reveal. Focus reveal lasts while selected. `navigate-card` uses the [Discuss navigation behavior](overview.md), with independent reveal/highlight state in `navigation: {cardId, revision}`; an ID missing from the current scene returns `unknown-id`. Arrangement preserves selection. Flash preserves selection, accepts at most 100 semantic targets and lasts at most four seconds, with a static outline for reduced motion. Assistant changes show a subtle cue with **Clear cue**; clearing does not undo domain work because no domain changes occurred.

Card context reads only IDs already on the configured authorized board. Context is cached for 30 seconds, coalesced, bounded to 100 cards, ten requests, four nested levels, 2 MiB and a 20-second deadline. Code, attachments, embeds and unsupported blocks are omitted; omissions and truncation are labeled. Full available prose is returned rather than a fabricated summary. Common credential literals in prose are redacted. No terminal transcript is fetched. An unconfigured or denied source returns unavailable. Source properties/relations retain the existing coverage semantics.

## Delivery and acknowledgment

The browser registers a private window key through the existing local/desktop origin boundary, then sequentially syncs once per second with a five-second deadline. Browser keys stay in memory and are never returned through MCP. A custom header prevents cross-site form registration. Desktop uses `apiFetch` and the same allowed-origin policy as the rest of Tin Star.

The small **ChatGPT · A1B2C3** connection menu in the Overview toolbar identifies this exact tab. **Use this tab with ChatGPT** designates it through its existing private browser key; choosing another tab replaces the designation. The menu copies the full UUID on request. Codes are unique among retained scenes; they identify a tab and grant no authority. Navigation stays inside that browser tab; no code activates another browser tab. Assistant card navigation opens Decisions only for the first, canonical card of a non-coordination row in its queue projection. Supporting secondary cards in merged rows, coordination records and other targets fall back to Overview. Focus, flash and reveal can stay in Decisions only when every requested target has such a canonical row; otherwise the full target set hands off to Overview in the same tab.

`outcome: applied` remains a state acknowledgment for compatibility. Read the additive `delivery.stage` separately:

- `accepted`: queued by the server; no browser application proven.
- `applied-to-state`: browser committed the reducer state; no visual delivery proven.
- `rendered`: React committed (for general view changes), or a target exists in DOM but is covered/clipped. Check `pending`, `reason`, `rendered_targets` and `visible_targets`.
- `foreground-visible`: all requested targets passed DOM, viewport/occlusion, document visibility and browser focus observations. This proves observed visibility, not that a person noticed it.
- `not-visible`: background/unfocused tab or missing target. A background target stays pending beyond flash expiry; foregrounding replays a restrained highlight before completing delivery. User input cancels replay and reports that cancellation.
- `not-supported`: requested semantic targets lack a visible representation on this surface; state acknowledgment is not a visual success. In a mixed set, undelivered card/execution targets stay pending through background expiry and replay independently of unsupported targets. Once supported targets are delivered, unsupported targets can finish the receipt with this stage rather than `foreground-visible`.

For `next_queue_item`, either direction of `navigate-queue`, and every `open-queue` form (card ID, item ID or default selection), assistant navigation closes the Discuss overlay before opening Decisions. Delivery observes the canonical card of the destination resolved from the applied queue state, using the same foreground replay and user-input cancellation rules above. Prepared review must actually display that card; committing queue state alone does not prove visual delivery. Missing, clipped or covered targets remain visually unconfirmed.

`rendered_scene.scene_generated_at` continues to mean the loaded **source** snapshot generation time. `rendered_at` and `revision` identify the browser commit, while delivery `observed_at` identifies the DOM inspection. Fresh heartbeats never rewrite old source timestamps. `visibility`, `focused`, `surface`, `route` and `pending_command` explain hidden, stale or unresolved destinations.

`get_scene`, `present_view`, and `next_queue_item` accept optional `session_code` and optional `scene_id`. For connector refresh instructions, see the [scoped facade setup](#scoped-outbound-tunnel-facade).

The registry keeps at most 64 windows and 256 command receipts per window. Windows/receipts expire after ten minutes; a heartbeat older than ten seconds is disconnected. The MCP interface is stateless at the transport level: browser window IDs, rather than transport sessions, select the view. There is no event watcher or new fleet poller.

For `present_view` and `next_queue_item`, an implicit command reserves its tab before source reads begin. Identical retries stay bound to that retained tab even if the owner designates another tab while the first request is in flight. Explicit window commands retain independent per-window command IDs and revisions.

- `queued`: accepted for delivery, **not** applied. Query `get_command` or retry the identical `present_view` input.
- `applied`: the UI dispatched the shared reducer, React committed the resulting view, and the browser returned its resulting revision/state. Server acceptance alone cannot yield this result.
- `expired`: the bounded lifetime elapsed without an applied acknowledgment; no late delivery is scheduled. If a browser committed before expiry and its acknowledgment arrives late (within ten seconds), the receipt is corrected to applied with that commit timestamp.
- `ambiguous-session`: multiple connected tabs have no owner designation and no explicit code/ID was supplied. Ask for the visible code or use the tab menu.
- `disconnected`: the known window is offline/stale. Reconnect/open it and obtain its current ID/revision.
- `unknown-id`: no recognized window, target or retained receipt. Reads never invent a missing item.
- `unauthorized`: missing or invalid MCP bearer credential (HTTP 401), wrong browser key or foreign browser origin (HTTP 403). No secret is returned.
- `queue-source-unavailable`: queue navigation or opening the ordered queue lacks a usable queue source; no navigation is applied.
- `stale-revision`: input revision differs from the browser’s current revision. Read the window again before deciding to send a new command.
- `conflict`: the same command ID was reused with different input, or the bounded receipt capacity was reached. Identical retries return the original receipt.

Direct clicks update the same revision synchronously. A queued assistant focus received after a click fails its expected-revision check instead of replacing the user’s view. Competing commands based on the same revision can therefore produce a stale result. Do not automatically override it. The read result distinguishes the browser’s rendered-scene observation from the server’s current source freshness. UI fetch failure retains last-known presentation and source coverage; it never declares an empty fleet or all-clear.

## SDK client and acceptance

The official SDK can connect without copying credentials into command arguments. This example runs on the backend host with the same private config root; install the SDK as a normal client dependency. It reads the token from that root directly into the Authorization header.

```js
import { readFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
const token = (await readFile('/absolute/private/tinstar-config/mcp-token', 'utf8')).trim()
const client = new Client({ name: 'floor-acceptance', version: '1' })
await client.connect(new StreamableHTTPClientTransport(
  new URL('http://127.0.0.1:5281/api/reconciliation/mcp'),
  { requestInit: { headers: { Authorization: `Bearer ${token}` } } },
))
const read = async (name, args) => {
  const result = await client.callTool({ name, arguments: args })
  return JSON.parse(result.content[0].text)
}
// Replace this with the code confirmed by the user in the intended tab.
const session_code = 'A1B2C3'
const sessions = await read('list_ui_sessions', {})
const selected = sessions.sessions.find(session => session.session_code === session_code)
if (!selected?.connected) throw new Error('The confirmed tab is not connected')
const scene_id = selected.scene_id
const scene = await read('get_scene', { scene_id })
const receipt = await read('present_view', {
  scene_id, command_id: randomUUID(), expected_revision: scene.state.revision,
  action: { type: 'set-arrangement', arrangement: 'machine' },
})
console.log(receipt) // queued requires get_command; only applied certifies the UI ack
await client.close()
```

In conversation: list windows, select the intended ID, read its scene/card, regroup by Machine, focus a returned actual card/execution, open that card, and flash its semantic ID. Check the browser and applied receipt after each step. Open a second Overview and verify it stays unchanged. Close one window and verify commands report disconnected. Click manually while an older command is queued and verify it reports stale-revision. Unknown IDs and unauthorized requests must fail without changing either window.

Run controlled acceptance on an isolated config, with no production source writes:

```sh
npm run typecheck
npm run build:all
npx vitest run src/reconciliation/__tests__ src/server/reconciliation/__tests__ --exclude='e2e/**'
TINSTAR_MCP_PROOF=/absolute/proof-directory npx playwright test --config playwright.cockpit.config.ts e2e/reconciliation-mcp.spec.ts --output=/absolute/proof-directory/test-results
```

The MCP Playwright test uses an official SDK client and actual browser pages; source records are explicitly controlled fixtures. The separate live development proof uses Hulk’s actual First Mate snapshot and authenticated Notion reads with the discovery helper retaining its credential. Neither is a production whole-farm deployment. Task evidence is saved outside the repository at `/home/farm/fm-home/data/tinstar-recon-s5/` (transcripts, screenshots, failed-start logs and final-head receipts).

MCP queue traversal uses the [S4 queue API](reconciliation-queue.md), which owns readiness, deduplication, PR checks, source coverage and ordering. The [Decision Desk guide](decision-desk-foundation.md#review-and-preparation-ui) owns prepared review and its separate claim/display boundary. The [Overview reference](overview.md) owns card presentation and floor navigation. Next/previous navigation traverses verified-ready requests; verification candidates can also be opened explicitly by item ID. Navigation mutates only presentation. An answered item removed by a fresh source read stays explicitly unavailable if selected; it is never silently replaced or restored. The [queue refresh contract](reconciliation-queue.md#progressive-display-and-refresh) owns progressive HTTP display, polling, save-triggered refresh and retained evidence behavior. Production Notion credentials and other farm homes’ authorized snapshot routes remain operator prerequisites from S1–S3. The live proof’s discovery bridge is development evidence, not a production credential deployment.

The `/api/reconciliation/mcp` route accepts up to 16 MiB JSON request bodies to accommodate [base64 attachments](jira-work.md#attach-a-file-to-jira) and JSON-RPC framing, while `/api/reconciliation/workflow` remains bounded at 2 MiB. UI registration and sync allow 16 MiB because a single accepted command expands into search focus, replay flash IDs, an acknowledgment state snapshot, and requested/rendered/visible delivery arrays. The browser sends one acknowledgment per poll to avoid multiplying those snapshots by a 32-item batch. Unsent updates coalesce per command in queue order, preserving the original commit timestamp and terminal delivery observations even when failed batches return to the queue. The large-reveal transport regression exercises a command below 256 KiB whose acknowledgment exceeds 256 KiB, including 4097 targets and a maximum-length semantic ID.

## Session-scoped card leases

See the [Decision Desk guide](decision-desk-foundation.md#chatgpt-claims) for
prepared claims, review contexts, answers, and skip.

`not_for_me(card_id, operation_id, lease_token, reason)` returns a leased ask with
a one-line reason. The workflow writer records that reason, clears all Will
badges, preserves worker links and independent waits, and replaces the Will wait
with a typed mate blocker and a future check-in. Declared First Mate tasks take
precedence; otherwise the last mate touch or retained workflow receipt supplies
the mate; owner and Tin Star UI/MCP identities are excluded from that fallback.
The existing Firstmate workflow bridge receives the reason and exact
route; Firstmate routes the notification to that mate. Confirmed storage of both
the card note and bridge notice precedes lease release. Unknown mate, failed note
or notice storage retains the lease and reports the failure; retry the identical
operation for an interrupted save. An unresolved provider write uses the existing
audited source-write recovery before retry. After a lost final response, read `get_work`
for the recorded return and current lease before retrying.

Never print a lease token in chat, card text, URLs or logs. Later card reads
and changes accept `lease_token`. Separate conversations start without a token.
The authenticated caller includes the installation and facade caller credentials,
exactly as for `session_probe`; a browser tab or actor label alone is not a chat.

Leases last 60 minutes by the server clock. Successful holder changes renew
that interval; passive reads, searches and UI polling do not. During a lease,
other chats, UI edits, First Mate/mate updates and Clawson card writes are refused
with `held by <holder> until <time>`. Reads stay available. A stale presented
token cannot fall through to ordinary write access after expiry or release.
Existing workflow checks, optimistic source checks and operation-id receipts
still apply. Direct edits outside Tin Star (for example in Notion) remain outside
this boundary.

`release_claim(lease_token, reason)` returns a card without changing its workflow,
owner, worker links or decisions. Lost tokens expire naturally. Card details show
the holder and expiry; a verified configured owner can release there. UI release
checks the displayed generation, so an old page cannot release a replacement
holder. The release uses the existing private UI/origin handshake and verified
`ask.ownerLogins` authority. It does not expose a conversation token.

State is in `card-leases.sqlite` and `card-lease-key` under `getConfigRoot()`
(`TINSTAR_CONFIG_HOME` is honored). Keep the key with a SQLite-consistent
backup of the database. SQLite
transactions arbitrate across processes and survive restart; monotonically
increasing per-card generations fence old holders. Source mutations use
[per-card reservations and recovery](decision-desk-foundation.md#per-card-source-write-reservations-and-recovery);
provider latency no longer holds the database writer lock. Tokens are persisted only as hashes;
a keyed derivation reconstructs the initial claim token for an operation-id
replay without storing its plaintext token. A valid replay returns the current
lease metadata, including any renewed expiry; an expired, released or replaced
claim returns `claim-lost`.

Requires Node >=22.13 for built-in `node:sqlite` without a launch flag
([Node CLI history](https://nodejs.org/api/cli.html#--no-experimental-sqlite)).
After deployment, refresh connector discovery for the updated claim, publish, and answer arguments.
Firstmate owns the guarded deploy and live proof: two separate ChatGPT chats
holding distinct cards, one refused cross-chat change and one refused mate
update. Local automated coverage does not substitute for that live proof.

Follow-ups: admin force-claim/takeover, an active-claims dashboard,
the five-conversation DEV load proof, and generic skip/cooldown semantics. The facade
scope list and deploy approved-tool catalog currently duplicate tool names;
a future simplification can derive these scope/catalog declarations from the
shared registration metadata.
