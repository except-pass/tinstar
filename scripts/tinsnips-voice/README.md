# Local spoken feedback

On the review server, run `scripts/tinsnips-voice/install.sh` as the server account with the same config directory environment. Use Linux x86-64 with a user systemd manager, Python 3.12 with venv, and curl. The installer downloads the pinned wheels and model and starts the user service. Reload the review page after installation. No new listener is needed.

Enable lingering for the server account with `loginctl enable-linger "$USER"` while signed in as that account. This lets the worker start at boot and continue after logout.

Check `systemctl --user status tinsnips-voice.service`. For maintenance, stop or restart that unit. Queued recordings survive a restart. To remove the service, weights, uncollected transcripts and recordings, run `scripts/tinsnips-voice/remove.sh` as the same account. This leaves saved feedback in the review database.

Only the authenticated owner can upload or collect recordings. The browser keeps unsent recordings in IndexedDB when available. If storage is unavailable or full, keep the tab open until upload finishes.

The server stores the displayed card and version in a private `subject.json` beside the recording. Once uploaded, the recording can finish processing after the page closes. The worker removes the audio when it publishes the transcript. The server checks for completed jobs on startup and every two seconds, saves the text as automatic feedback and removes the job. A receipt containing no audio or transcript prevents delayed uploads from recreating it. Silence creates no feedback. A failed recording stays until a retry succeeds or the owner deletes it.

Update the installed worker along with the server. Older workers may discard the subject or expire failed recordings. Reopen the original browser to collect recordings without a subject or explicit scope and migrate old drafts.

The server lists the latest nondeleted transcript per feedback record from the last seven days across devices. It omits the record if that transcript is blank. Corrections save as confirmed feedback. Restoring the original text restores its automatic status. Explicit deletion appends a deleted event with empty text and blocks further edits to that recording. See [corpus operations](../../docs/features/snip-corpus.md#operations) for training eligibility.
