# Snip revisions and quality

Open **Snip quality** from the review queue. Expand **Remake history** to find a request after leaving or accepting a card. You can retry from the original feedback panel only if the request fails. Once the remake is ready, choose **View new version** to rate it independently or request another remake from its feedback panel.

If [spoken feedback](../scripts/tinsnips-voice/README.md) is enabled and a transcript is pending, choose **Wait** and tap **Remake Snip** again once the text saves automatically. **Use current feedback** sends the request without the pending recording. Later edits do not change a pending request.

While a Make Snip or Remake Snip request is open, send an authenticated `POST /api/tinsnips/place` with `{"card_key":"<key>","step":"Writing and filming"}`.
For a remake, include `remake_request_id`. The step can be up to 60 characters. This updates progress only and returns a conflict if no matching request is open.

## Producing a revision

An external writer handles remake requests. The existing private placement client can answer requests without moving the card through review again. Read pending work from the action database with a read-only connection.

```sql
SELECT e.event_id AS request_id, e.card_key, e.feedback_id,
       json_extract(e.payload, '$.feedback_seq') AS cutoff, v.subject
FROM snip_feedback_events e JOIN snip_versions v ON v.id = e.subject_id
WHERE e.kind = 'remake' AND json_extract(e.payload, '$.state') = 'requested'
  AND NOT EXISTS (SELECT 1 FROM snip_feedback_events t
                  WHERE t.event_id = 'remake:' || e.event_id)
ORDER BY e.seq;
```

For that feedback ID, use only events at or before the cutoff sequence. Take the last categories and typed text. Take the last transcript event per job, discard deleted jobs and include the most recent remaining automatic or confirmed transcript only if its text is nonempty. The subject contains the displayed version, including the card, cycle, packet revision and clip identity. Use the original inputs for that revision with the approved writing instructions. Report a failure if the original inputs cannot be recovered.

Send an authenticated `POST /api/tinsnips/place` with the same `card_key`, `place` set to `individual` or `bulk`, `remake_request_id` and the complete new review text in `line`. For a video, first stage the finished MP4 as `prepared-clips/<request_id>.mp4` under the config root and include `remake_clip: true`. A written result needs no file. To report failure, supply a short reader-facing `remake_failure` instead of the result. The first completion wins. For the [writer record](features/snip-corpus.md#writer-workflow), use the successful response’s `new_subject_id` as the attempt’s `version`. If reconstructing the displayed hash, use `remake:<request_id>` as `payload.resultVersion`.

## Interpreting quality

Select clips, written summaries or groups separately. The period uses the linked writing time when valid. Otherwise it uses the first display for an original or the completion time for a remake. The instruction and model filters use linked generation records. A chart point represents the current votes on that week's versions (Monday UTC). Weeks without votes have no point. **Positive ratings** counts thumbs up among rated versions. **Rated** shows the share of generated versions matching the filters that have a current rating. A successful placement with a known result version counts once from placement onward, even without a writing record. Before the first display, an original with no valid writing time uses the placement time. Each selected complaint counts once per current thumbs-down rating. Opening a group records its displayed summaries separately. Group votes apply only to the group.

The dataset section counts eligible attempts in the optional generation store. A pair belongs to the new version's period and filters. The [dataset export rules](features/snip-corpus.md#dataset) determine which examples and pairs qualify.

## Preparing a proposal

Run `npx tsx scripts/snip-quality.ts NEW_DIRECTORY [DAYS] [MINIMUM_COUNT]` with the normal config root or set `TINSTAR_CONFIG_HOME` to a private copy. The defaults are 30 days and 1 complaint per reason, subject type, instruction version and model. Use a fresh output directory for each run. The command creates a private directory and writes `proposal.md` and `proposal.json`. Only exportable generation outputs can appear as examples. Review the evidence before deciding whether to edit any instructions. There is no automatic publishing, training or schedule.
