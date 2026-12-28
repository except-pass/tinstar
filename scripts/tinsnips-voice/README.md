# Local spoken feedback

On the review server, run `scripts/tinsnips-voice/install.sh` as the server account with the same config directory environment. Use Linux x86-64 with a user systemd manager, Python 3.12 with venv, and curl. The installer downloads the pinned wheels and model and starts the user service. Reload the review page after installation. No new listener is needed.

Enable lingering for the server account with `loginctl enable-linger "$USER"` while signed in as that account. This lets the worker start at boot and continue after logout.

Check `systemctl --user status tinsnips-voice.service`. For maintenance, stop or restart that unit. Queued recordings survive a restart. To remove the service, weights, uncollected transcripts and recordings, run `scripts/tinsnips-voice/remove.sh` as the same account. This leaves saved feedback in the review database.

Update the worker and server together. The browser retries unsent uploads from IndexedDB. If storage is unavailable, keep the tab open. Once uploaded, processing continues after the page closes.

The worker keeps audio alongside the result and retries failures at startup and after ten minutes. Every two seconds the server retries saving finished text against the original card version. It checks the full text by event ID before writing a receipt and removing the job. Recordings without words follow the same process with empty text. The page warns when browser storage, upload, transcription or saving fails, or when an uploaded recording waits longer than five minutes. The corpus sweep skips all transcripts, and spoken feedback is excluded from training.
