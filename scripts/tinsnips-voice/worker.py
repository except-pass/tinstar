"""One disposable CPU process per recording. The service needs no network."""
import hashlib
import os
from pathlib import Path
import shutil
import subprocess
import sys
import time

ROOT = Path(__file__).resolve().parent
MODEL = ROOT / "model"
JOBS = ROOT / "jobs"
CHECKSUM = "e76620f83d5f5b69efd3d87e3dc180c1bd21df9fbebacfd4335e5e1efcc018da"


def verify():
    # A partial download must never be used for feedback.
    with (MODEL / "model.bin").open("rb") as source:
        if hashlib.file_digest(source, "sha256").hexdigest() != CHECKSUM:
            raise SystemExit("Unexpected speech model checksum")


def transcribe(job):
    import av
    import numpy as np
    from faster_whisper import WhisperModel

    # WebM often has no duration header. Bound decoded samples before inference.
    samples = np.empty(300 * 16000, dtype=np.float32)
    length = 0
    resampler = av.AudioResampler(format="fltp", layout="mono", rate=16000)
    with av.open(str(job / "audio"), options={"protocol_whitelist": "file"}) as audio:
        for frame in audio.decode(audio=0):
            frame.pts = None
            for chunk in resampler.resample(frame):
                count = min(chunk.samples, len(samples) - length)
                samples[length:length + count] = chunk.to_ndarray()[0, :count]
                length += count
            if length == len(samples):
                break
    model = WhisperModel(str(MODEL), device="cpu", compute_type="int8",
                         cpu_threads=4, local_files_only=True)
    # Suppress hallucinations in pauses, including completely silent recordings.
    segments, info = model.transcribe(samples[:length], vad_filter=True,
                                      condition_on_previous_text=False)
    text = "".join(s.text for s in segments).strip() if info.duration_after_vad else ""
    (job / "partial").write_text(text, encoding="utf8")
    (job / "partial").replace(job / "ready")
    (job / "audio").unlink(missing_ok=True)


def serve():
    child = current = None
    while True:
        for job in sorted(JOBS.iterdir()):
            if not job.name[:13].isdigit():
                continue
            expired = time.time() * 1000 >= int(job.name[:13]) + 86400000
            if job.suffix == ".closed" and expired:
                job.unlink(missing_ok=True)
            if not job.is_dir():
                continue
            if (job / "ready").exists():
                # Also remove incomplete duplicate uploads left by a server crash.
                for path in job.glob("*"):
                    if path.name != "ready":
                        path.unlink(missing_ok=True)
            elif expired:
                shutil.rmtree(job, ignore_errors=True)
            elif child is None and (job / "audio").exists() and not (job / "failed").exists():
                current = job
                child = subprocess.Popen([sys.executable, __file__, str(job)],
                                         stderr=subprocess.DEVNULL)
                started = time.monotonic()
        if child:
            if not (current / "audio").exists() or time.monotonic() - started > 900:
                child.kill()
            if child.poll() is not None:
                if child.returncode and (current / "audio").exists():
                    try:
                        (current / "failed").touch()
                    except FileNotFoundError:
                        pass  # Cancelled concurrently.
                child = None
        time.sleep(1)


if __name__ == "__main__":
    os.umask(0o077)
    verify()
    if len(sys.argv) == 1:
        serve()
    elif sys.argv[1] != "--verify":
        transcribe(Path(sys.argv[1]))
