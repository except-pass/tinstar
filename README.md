<p align="center">
  <img src="logo.png" alt="Tinstar" width="400" />
</p>

<h3 align="center">A cockpit for your First Mate fleet</h3>

Tinstar shows the workers First Mate is already running, the calls that need your attention, and provider quota in one view. First Mate remains responsible for dispatch, supervision, and worker lifecycle.

Overview is the primary home: independent Workers and Notion cards share groups controlled by organizer presets and Customize in the compact toolbar, with relationships between the columns. See the [Overview reference](docs/features/overview.md) for grouping, filtering and presentation behavior and the [source setup](docs/features/reconciliation-floor.md#run-and-configure) for fleet and Notion configuration. For native Jira tickets, see [Jira work through Tin Star MCP](docs/features/jira-work.md).

Overview keeps waits on First Mate off the default view. See [Waiting on First Mate](docs/features/waiting-on-main.md) for the list and optional nudges.

For Codex worker-state collection and machine-local setup, see the
[Codex activity reference](docs/features/codex-activity.md).

Open **Eventer** from the activity bar or visit `?view=eventer` to [trace events through listeners, waiting cards and recipients](docs/features/eventer-monitor.md). Selecting a log row replays the route locally without sending a delivery.

Open **Executive** from the activity bar or visit `?view=executive` to [choose, save and present private views of Jira initiatives](docs/executive-report.md#private-views).

**Discuss** keeps questions, drafts and answers available as you navigate. Collapse or resize its desktop rail, or open it from the mobile Discuss button. See the [Ask reference](docs/features/ask.md) for sizing controls and saved preferences.

Use **Update work** in a card’s Inspector to record assignments, checkpoints, waits, decisions and completion. Use **Start work** to link an executing worker. Authenticated agents create and update cards through MCP; see [shared workflow operations](docs/features/workflow.md) for requirements, readback and retained dependencies.

For worker-to-card associations, see [Notion-owned worker links](docs/notion-worker-links.md) for setup, verification and the First Mate workflow.

Use **Search** in the Overview toolbar or **Cmd/Ctrl+K** to find names, IDs and text. Use the adjacent Pattern Dial for operational patterns. See [Smart Search](docs/features/overview.md#smart-search-core) for matching, coverage and restore behavior.

Use the [Releases page](docs/features/releases.md) to inspect Changes, Acceptance and draft Release notes. The reference explains Plan and Verify, the GitHub-native source and its evidence limits.

For actions on selected PRs in PR Operations, see the [PR actions guide](docs/pr-actions.md).

The [Card Janitor reference](docs/features/card-janitor.md) covers the read-only operational-card audit, offline JSON replay and opt-in local semantic pilot.

The [Next check-in watchdog](docs/features/check-in-watchdog.md) evaluates overdue check-ins and can be configured to request updates through First Mate. The separate [infrastructure watchdog](docs/features/watchdog.md) monitors delivery, source health, work coverage, and CI capacity.

Open **Decisions** to review source requests in the **Workbench**. Select **Decision Desk** for prepared review and queue status. See the [Decision Desk guide](docs/features/decision-desk-foundation.md#review-and-preparation-ui) for submission, recovery and the preparation runner boundary.

For Jira decision review from a conversational client, use the [Jira decision-review tools](docs/features/jira-work.md#jira-decision-review-tools).

Use the [Inspector reviewer CLI](docs/features/review-packet.md#inspector-reviewer-cli) to preview recommendations for a review queue or replay past decisions. Only the owner acts on the recommendations.

Open [TinSnips](docs/features/review-packet.md#private-tinsnips-review) at `/tinsnips` on your phone or desktop. A reviewing agent [places finished cards](docs/features/review-packet.md#agent-placement) in the **Review queue**. Only you can accept them.

On a computer or Android phone, use your browser’s **Install app** option if available. The TinSnips icon opens the review queue directly, separate from Tin Star.

On systems that support numeric app badges, the icon shows how many cards are ready for your decision. While the queue is open, TinSnips updates the server’s count as you decide and clears the badge at zero. Skipped cards stay out of the count until you restore them. The badge does not update while the app is closed.

Cards appear as they become ready. The first usable list, even a saved copy, opens **Bulk** if it has cards. Otherwise, it opens **Individual** as soon as an individual review is ready. **Preparing** opens only when neither has cards, topic reading has finished and Snips are in progress. Reviewing cards and refreshing the list keep you on the same tab. TinSnips remembers your manual selection across reloads in the same browser tab.

- **Bulk** opens the first topic with its cards checked. Untick any you want to review separately. One tap on **Accept N cards** confirms just the checked cards and opens the next topic while the decision saves. Unchecked cards move to Individual when you accept.
- **Individual** shows the agent’s note even without a clip. For cards placed here, read **You asked**, **You got**, **You are looking at**, any **Doubt**, then **Accept this?** Expand **more** for evidence. **Accept card** moves on immediately. **Skip** puts the card at the end of Individual. **Send Back** requires a written reason.
- **Preparing** tracks new Snips and remakes. Tap **Make Snip** to take a card out of Bulk and request a narrated clip. The request survives a reload. Look in Individual when the automatic clip is ready or the review team places the updated note and any clip.

In both **Bulk** and **Individual**, you can accept the next card or topic as soon as it’s ready. TinSnips ignores the second tap of a double tap in the same spot so you don’t accidentally accept the next item.

After a server restart, TinSnips shows the saved queue while it refreshes the list. Deciding one card leaves the other ready cards in place with their reviews. If the board reports a newer edit, TinSnips reads that card again before showing it as ready.

The queue estimates the ready time in your time zone using the median duration of the last five successful requests (or fewer if available), counting new Snips and remakes together. Until there’s a measurement, it shows no time. If the estimate passes, you’ll see **Taking longer than usual**. For manual requests and remakes, **Waiting to start** gives way to the latest step the writer reports. Automatic clips show no step.

Use **Rate** on a Bulk summary or the thumbs on an open card. Thumbs down opens the reasons and comment box. Feedback saves automatically. Accepting a card takes a separate tap.

If **Speak feedback** is available, tap it to record. Tap **Stop recording** to save privately in the background or **Cancel** to discard the recording. You can record again immediately. If a save warning appears, keep the tab open while TinSnips retries. Reopening the page in the same browser resumes only uploads the browser could store.

Choose **Remake Snip** beside **Dismiss** to request a new version immediately using your selected reasons and typed comment. You can accept or move on while it’s pending. A remake leaves the card and your decision unchanged. Open [Snip quality](docs/snip-quality.md) from the queue to compare versions or see rating trends.

If TinSnips can’t reach the server to read the list, it shows **No connection** even if your device is online. A saved list may still be visible. New decisions and **Try again** for failed decisions stay paused until TinSnips gets a fresh list.

**Saving** means a decision is still pending, even after the last card. TinSnips keeps pending **Accept** taps in your browser if the connection drops. If you close the page, reopen it in the same browser on the same device. When online, TinSnips checks what reached the server and sends any missing Accepts. If asked, keep the page open until the decision saves.

**Accept** and **Send Back** wait their turn while other cards are being saved to Jira. The message **Not saved. Jira was busy.** means the decision wasn’t sent and the card stays in your list. If you accepted a topic, only the unsaved cards need another decision. If Jira refuses a change, TinSnips shows the reason.

For a failed decision, use **Try again** beside the card. If the card changed or is no longer available, use **Look again** to check the queue. For a failed clip request, use **Retry**.

Use the speech-bubble **Ask** icon on a task, worker, PR, deployment target or receipt to open a blank question, or right-click a supported field or relationship for an editable draft. Review the question, then send. Questions and answers appear in **Discuss**, under **Needs you**, **Waiting** or **History**; opening an item returns to its originating context. The [Ask reference](docs/features/ask.md) covers gestures, semantic targeting, answer return, and the required owner-authenticated setup and outbound puller.

Expand a Discuss conversation and use **Reply to First Mate** to continue inline with its prior questions and answers. Enter sends; Shift+Enter adds a line. The same composer is embedded in expanded Inspectors, PR details and Releases. Hold **Talk** and release to transcribe and send, or tap to start/stop; Cancel never sends. See the [local voice runbook](docs/features/voice.md) for setup, limits and text fallback.

Use **Open in ChatGPT** on an Overview work card or PR row for an external discussion. See the [Open in ChatGPT reference](docs/features/open-in-chatgpt.md) for URL prefill limits, copy-prompt recovery and metadata privacy.

The activity strip provides **Overview**, **Decisions**, **PRs**, **Releases** and **Review Ready**. Use **Review Ready** to open the existing context panel and find deliverables awaiting review. See [deployed feature review](docs/features/workflow.md#deployed-feature-review) for where to inspect evidence and respond. See [Decisions usage](docs/features/reconciliation-queue.md#decisions-tab) for request navigation and the available review modes. The [PR Operations reference](docs/features/pr-operations.md) covers the review table, repository scope and required owner access. The **Discuss** header contains its title and collapse control. From worker detail, use **Switch worker**, or **Ctrl+[** and **Ctrl+]** to cycle, including while the terminal has focus.

A worker opens a live terminal with its objective, project, worktree, branch and pull request in a detail rail (**Details** on windows 1200px wide or narrower). In the collapsible prompt composer, **Ctrl+Enter** (or **Cmd+Enter**) pastes the prompt into the worker's pane and presses Enter. It retains recent prompts, stash slots and quick menu keys. Paste a screenshot or drop a file to upload it under the config root's `screenshots/` folder and insert its `@path`. Mark a worker **Direct** in the detail rail to indicate you are working with it yourself; First Mate receives an inbox note when the mark changes. A snapshot kind of `secondmate` shows a **Second mate** badge in that rail. Each worker keeps the same face and color across reloads.

## Worker links

The open worker is part of the page URL, so a view can be opened directly or shared. Opening a worker or returning to Overview adds a browser history entry; cycling with **Ctrl+[** / **Ctrl+]** updates the current entry instead. Legacy `q` filter parameters are retained in the URL but do not filter the two-column Overview.

| URL | Opens |
| --- | --- |
| `/?view=decisions` | Decisions. |
| `/?view=pulls` | PR Operations review table. |
| `/?view=releases` | Releases page. |
| `/?card=NOTION_PAGE_ID` | Reveal that authorized card in Overview. |
| `/?q=text` | Overview; the legacy filter parameter is retained. |
| `/?worker=TASK_ID` | That worker's detail, including on a fresh load. `TASK_ID` is the First Mate task id. |
| `/?worker=TASK_ID&q=text` | That worker's detail. The legacy filter parameter is retained when you return to Overview. |
| `/?worker=TASK_ID&home=HOME` | The worker with that task id in the First Mate home whose folder name is `HOME` (for `/path/to/firstmate`, `firstmate`). The cockpit adds `home` only when the task id is in more than one configured home. If two homes share a folder name, the first configured one opens. |

An id that is not in the fleet, or that is in more than one home when no `home` is given, shows **No such worker**. If a fleet update failed, the **Fleet update delayed** notice appears above it, since the worker may be in a home that has not loaded yet.

For Decisions response delivery inspection, see the [queue reference](docs/features/reconciliation-queue.md). Worker notes and replies appear under **Tell First Mate about this** in worker detail; when the worker leaves the fleet, its retained notes remain available under Workbench → Technical diagnostics → Retained worker notes, or Decision Desk → Preparation → Source delivery details. The [integration reference](docs/features/firstmate-observer.md) covers retention and retry.

## Quick start

For automatic Ask delivery on the designated Mac First Mate host, use the
[Tin Star Ask LaunchAgent installer and runbook](docs/features/ask-puller-service.md).

Requires Node.js 22.13 or newer, a working [First Mate](https://github.com/kunchenguid/firstmate) home, `tmux`, `ttyd`, and Python 3. Start Tinstar with:

```bash
npx tinstar
```

Open `http://localhost:5273`. Provider quota in the side panel comes from a local `quota-axi` reading. `npx tinstar doctor` checks local dependencies and configured First Mate homes.

Configure the home in `~/.config/tinstar/config.json`:

```json
{
  "firstmate": {
    "homes": ["/path/to/firstmate"]
  }
}
```

The home must contain First Mate's `bin/fm-fleet-snapshot.sh` and `bin/fm-inbox.sh`. Direct dismiss also runs `bin/fm-captain-hold.sh` or `bin/fm-send.sh` from that same directory. Tinstar reads the fleet snapshot and opens private terminal views linked to worker windows. It does not create or stop workers. See [the integration reference](docs/features/firstmate-observer.md) for the current boundary.

To watch for an event and receive a wake, start with `tinstar events discover` and see the [Eventer setup and subscription guide](docs/features/eventer-service.md). To emit typed events or schedule observations, see [`tinstar publish`](docs/features/eventer-service.md#publishing-and-scheduled-observations).

For conversational control of Overview and Decisions and shared work, PR and release reads, use the [authenticated MCP connection instructions](docs/features/reconciliation-mcp.md#start-and-connect), including the [scoped outbound facade for ChatGPT](docs/features/reconciliation-mcp.md#scoped-outbound-tunnel-facade). The [PR and release read contract](docs/features/reconciliation-mcp.md#pr-and-release-reads-slice-b) describes availability and authorization requirements.

## Access and configuration

The server binds to loopback by default. For a separately authorized address, use `tinstar --host <address>`; terminal services remain on loopback behind the Tinstar proxy. [Reach](docs/release-notes-v5-4.md#if-you-were-reaching-tinstar-from-another-device) can provide tailnet access without widening the listener.

| Setting | Purpose |
|---------|---------|
| `TINSTAR_CONFIG_HOME` | Use a separate config root instead of `~/.config/tinstar`. |
| `TINSTAR_HOST` | Additional bind addresses, equivalent to `--host`. |
| `TINSTAR_TELEMETRY=0` | Disable the embedded observability stack. |
| `TINSNIPS_MODEL_COMMAND` | Fallback when [TinSnips model settings](docs/features/review-packet.md#private-tinsnips-review) omit `tinsnips.model_command`. |
| `TINSNIPS_VOICE_COMMAND` | Program that speaks TinSnips narration. It gets the text on stdin and the WAV path as its last argument. Automatic clip production requires a working voice command. |

The server and API use port 5273 by default. Worker view ttyd processes use loopback ports from `firstmate.ports` (default 8781–8830), proxied through the server.

## Provider quota

The server runs `quota-axi --json --full --no-credential-refresh` about every two minutes and caches the result. It does not ask `quota-axi` to refresh a vendor login. Each weekly quota meter shows a calendar strip of the Sunday-to-Saturday weeks its window touches (one or two rows): weekday labels, a bar for quota still left that ends at the reset, and a vertical line at now. The 5-hour window, when reported, sits beside the strip as a small readout. Cursor instead gets a bar across its own usage cycle (usually monthly) with a vertical line at now and the reset date. Grok Bot, when Cursor reports that weekly window, gets its own calendar strip and stays off the Cursor cycle. Before you sign in to Cursor, its row reads **Sign in**. Cursor and Grok Bot are not in the activity strip's quota summary. When one to four other signed-in providers are present and the viewport has room, the activity strip shows their quota summary. Providers with no weekly window appear as compact icons on the quota rail even when that summary is hidden. Hover or keyboard focus opens the remaining percent, limiting window, reset time, projected run-out, plan, and how long ago the reading refreshed. A provider that fails shows that error on its own icon. A missing reading is not drawn as zero.

## About plugins

The V5 plugin host was removed in 6.0.0. The separately published `@tinstar/plugin-api` package has no runtime host in this release.

## License

Released under the [MIT License](LICENSE).
