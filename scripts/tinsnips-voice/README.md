# Local spoken feedback

On the review server, run `scripts/tinsnips-voice/install.sh` as the server account with the same config directory environment. Use Linux x86-64 with a user systemd manager, Python 3.12 with venv, and curl. The installer downloads the pinned wheels and model and starts the user service. Reload the review page after installation. No new listener is needed.

Enable lingering for the server account with `loginctl enable-linger "$USER"` while signed in as that account. This lets the worker start at boot and continue after logout.

Check `systemctl --user status tinsnips-voice.service`. For maintenance, stop or restart that unit. Queued recordings survive a restart. To remove the service, weights, uncollected drafts and recordings, run `scripts/tinsnips-voice/remove.sh` as the same account. This leaves confirmed feedback in the review database.

Only the page's authenticated owner can upload or collect a job. When IndexedDB is available, the page keeps unsent audio there, drops it after upload acknowledgement, and stores a returned draft before acknowledging receipt. If storage is unavailable or full, a recording or edit may exist only in memory. You can switch between the review queue and **Snip quality** in the same tab. Keep that tab open without reloading until you confirm the transcript and the feedback saves. If you edit the same recording in two tabs, the last correction you confirm takes precedence, even when storage is full. An inactive browser cannot run cleanup code. Expired audio is discarded on resume before any retry. The server and worker independently expire recordings after one day and check again at startup. Finished audio is removed immediately. Only explicitly confirmed text enters the feedback history.

Recording uploads include the displayed feedback subject. The server publishes it as a private `subject.json` beside the audio, and the worker keeps it with the draft until acknowledgement or cancellation. Older pages can still upload audio alone. Update the installed worker with the server to retain subjects after transcription. Older workers still transcribe the audio but remove the subject during cleanup.
