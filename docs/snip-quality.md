# Snip revisions and quality

Open **Snip quality** from the review queue. Expand **Remake history** to find a request after leaving or accepting a card. Open the new version to rate it independently. A failed request can be retried from the original feedback panel. A pending transcript stays out of a request until confirmed. Choosing Wait leaves the panel open for confirmation and another tap.

## Producing a revision

As with Make Snip, the writing process runs outside this server. The existing private placement client can answer requests without moving the card through review again. Read pending work from the action database with a read-only connection.

```sql
SELECT e.event_id AS request_id, e.card_key, e.feedback_id,
       json_extract(e.payload, '$.feedback_seq') AS cutoff, v.subject
FROM snip_feedback_events e JOIN snip_versions v ON v.id = e.subject_id
WHERE e.kind = 'remake' AND json_extract(e.payload, '$.state') = 'requested'
  AND NOT EXISTS (SELECT 1 FROM snip_feedback_events t
                  WHERE t.event_id = 'remake:' || e.event_id)
ORDER BY e.seq;
```

For that feedback ID, take the last event of each of the kinds `categories`, `text` and `transcript` at or before the cutoff sequence. Use only confirmed transcripts. The subject contains the displayed version, including the card, cycle, packet revision and clip identity. Use the original inputs for that revision with the approved writing instructions. Report a failure if the original inputs cannot be recovered.

Send an authenticated `POST /api/tinsnips/place` with the same `card_key`, `place` set to `individual` or `bulk`, `remake_request_id` and the complete new review text in `line`. For a video, first stage the finished MP4 as `prepared-clips/<request_id>.mp4` under the config root and include `remake_clip: true`. A written result needs no file. To report failure, supply a short reader-facing `remake_failure` instead of the result. The first completion wins. The response carries the new subject ID on success. Use `remake:<request_id>` as the result version when recording the generation.

## Interpreting quality

The period selects versions by generation time, falling back to first recorded display when generation metadata is absent. A chart point represents the current votes on that week's versions (Monday UTC). Weeks without votes have no point. Coverage counts rated versions among versions shown. Opening a group records its displayed summaries separately. Group votes apply only to the group.

The dataset section counts eligible attempts in the optional generation store. A pair belongs to the new version's period and filters. Both examples must be eligible, have matching inputs and source revision, different outputs and explicit opposing votes in the intended order.

## Preparing a proposal

Run `npx tsx scripts/snip-quality.ts NEW_DIRECTORY [DAYS] [MINIMUM_COUNT]` with the normal config root or set `TINSTAR_CONFIG_HOME` to a private copy. The defaults are 30 days and 1 complaint per reason, subject type, instruction version and model. Use a fresh output directory for each run. The command creates a private directory and writes `proposal.md` and `proposal.json`. Only exportable generation outputs can appear as examples. Review the evidence before deciding whether to edit any instructions. There is no automatic publishing, training or schedule.
