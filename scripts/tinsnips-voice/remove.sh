#!/bin/bash
# Removes pending recordings and uncollected drafts as well as the local model.
set -euo pipefail
root=${TINSTAR_CONFIG_HOME:-${TINSTAR_DATA_DIR:-$HOME/.config/tinstar}}/tinsnips-voice
unit=${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/tinsnips-voice.service
rm -f "$root/installed"
if [[ -f "$unit" ]]; then
  systemctl --user disable --now tinsnips-voice.service
  rm "$unit"
  systemctl --user daemon-reload
fi
rm -rf -- "$root"
