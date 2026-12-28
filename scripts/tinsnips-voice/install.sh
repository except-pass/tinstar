#!/bin/bash
# Run as the review server account. The lock covers tested Linux x86-64 CPython
# 3.12 wheels, including PyAV for both browser codecs. Avoid untested decoder updates.
set -euo pipefail
umask 077
src=$(dirname "$(realpath "$0")")
root=${TINSTAR_CONFIG_HOME:-${TINSTAR_DATA_DIR:-$HOME/.config/tinstar}}/tinsnips-voice
units=${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user
install -d -m 700 "$root" "$root/jobs"
mkdir -p "$units" "$root/model"
python3.12 -m venv "$root/env"
"$root/env/bin/python" -m pip install --only-binary=:all: --require-hashes -r "$src/requirements.txt"
# Keep the tokenizer, weights and preprocessing settings from the same release.
revision=0a363e9161cbc7ed1431c9597a8ceaf0c4f78fcf
for file in config.json tokenizer.json vocabulary.json preprocessor_config.json model.bin; do
  curl -fsSL --retry 3 "https://huggingface.co/mobiuslabsgmbh/faster-whisper-large-v3-turbo/resolve/$revision/$file" -o "$root/model/$file.new"
  mv "$root/model/$file.new" "$root/model/$file"
done
install -m 600 "$src/worker.py" "$root/worker.py"
"$root/env/bin/python" "$root/worker.py" --verify
cat > "$units/tinsnips-voice.service" <<UNIT
[Unit]
Description=Local review feedback transcription

[Service]
WorkingDirectory=$root
ExecStart="$root/env/bin/python" "$root/worker.py"
Restart=always
RestartSec=5
Nice=19
CPUWeight=10
IOWeight=10
CPUQuota=400%
MemoryMax=3G
MemorySwapMax=0
UMask=0077
LimitCORE=0
NoNewPrivileges=yes
RestrictAddressFamilies=AF_UNIX
Environment=HF_HUB_OFFLINE=1 OMP_NUM_THREADS=4 OPENBLAS_NUM_THREADS=1

[Install]
WantedBy=default.target
UNIT
systemctl --user daemon-reload
systemctl --user enable tinsnips-voice.service
systemctl --user restart tinsnips-voice.service
touch "$root/installed"
