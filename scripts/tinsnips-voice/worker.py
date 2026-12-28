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


def decode(job):
    import av
    import numpy as np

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
    return samples[:length]


def transcribe(samples):
    from faster_whisper import WhisperModel

    model = WhisperModel(str(MODEL), device="cpu", compute_type="int8",
                         cpu_threads=4, local_files_only=True)
    # Suppress hallucinations in pauses, including completely silent recordings.
    segments, info = model.transcribe(samples, vad_filter=True,
                                      condition_on_previous_text=False)
    return "".join(s.text for s in segments).strip() if info.duration_after_vad else ""


def publish(job, text):
    (job / "partial").write_text(text, encoding="utf8")
    (job / "partial").replace(job / "ready")


# Only fixed stage codes cross the process boundary. Decoder diagnostics and
# exception messages can contain private input and must stay out of the journal.
FAILURES = {10: "model verification", 11: "audio decoding", 12: "inference", 13: "publishing result"}


def run_job(job):
    stage = 10
    try:
        verify()
        stage = 11
        samples = decode(job)
        stage = 12
        text = transcribe(samples)
        stage = 13
        publish(job, text)
    except (Exception, SystemExit):
        sys.exit(stage)


def serve():
    startup = time.time()
    child = current = None
    while True:
        candidate = None
        for job in JOBS.iterdir():
            # A server crash can leave an unpublished upload behind.
            if job.name.startswith(".upload-"):
                stamp = job.name.removeprefix(".upload-")[:13]
                if stamp.isdigit() and time.time() * 1000 >= int(stamp) + 86400000:
                    shutil.rmtree(job, ignore_errors=True)
                continue
            if not job.name[:13].isdigit():
                continue
            if not job.is_dir():
                continue
            if child is None and (job / "audio").exists() and not (job / "ready").exists():
                # The collector may already have removed ready during cleanup.
                receipt = job.with_suffix(".closed")
                if receipt.exists() and receipt.read_bytes() == b"saved":
                    continue
                try:
                    failed = (job / "failed").stat().st_mtime
                    if failed >= startup and time.time() - failed < 600:
                        continue
                except FileNotFoundError:
                    failed = 0
                if candidate is None or (failed, job) < candidate:
                    candidate = (failed, job)
        if candidate is not None:
            current = candidate[1]
            child = subprocess.Popen([sys.executable, __file__, str(current)],
                                     stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            started = time.monotonic()
        if child:
            timed_out = time.monotonic() - started > 900
            if not (current / "audio").exists() or timed_out:
                child.kill()
            if child.poll() is not None:
                if child.returncode and (current / "audio").exists() and not (current / "ready").exists():
                    try:
                        (current / "failed").touch()
                        code = child.returncode
                        reason = FAILURES.get(code, f"signal {-code}" if code < 0 else f"exit {code}")
                        print("Transcription failed:", "timeout" if timed_out else reason, file=sys.stderr)
                    except FileNotFoundError:
                        pass  # Collected concurrently.
                child = None
        time.sleep(1)


if __name__ == "__main__":
    os.umask(0o077)
    if len(sys.argv) > 1 and sys.argv[1] != "--verify":
        run_job(Path(sys.argv[1]))
    else:
        verify()
        if len(sys.argv) == 1:
            serve()
