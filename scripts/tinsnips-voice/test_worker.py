import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

import worker


class WorkerTest(unittest.TestCase):
    def test_cleanup_keeps_draft_and_optional_subject(self):
        with tempfile.TemporaryDirectory() as folder:
            jobs = Path(folder)
            created = int(time.time() * 1000)
            legacy = jobs / f"{created}-legacy"
            current = jobs / f"{created}-current"
            for job in (legacy, current):
                job.mkdir()
                (job / "audio").write_bytes(b"sample")
                if job == current:
                    (job / "subject.json").write_text('{"type":"summary"}')
                worker.publish(job, "Draft")
                (job / "partial").touch()

            # End the service loop after its first cleanup pass.
            with patch.object(worker, "JOBS", jobs), patch.object(worker.time, "sleep", side_effect=StopIteration):
                with self.assertRaises(StopIteration):
                    worker.serve()

            for job in (legacy, current):
                self.assertEqual((job / "ready").read_text(), "Draft")
                self.assertFalse((job / "audio").exists())
                self.assertFalse((job / "partial").exists())
            self.assertEqual((current / "subject.json").read_text(), '{"type":"summary"}')

    def test_failed_recording_survives_until_retry_or_delete(self):
        with tempfile.TemporaryDirectory() as folder:
            jobs = Path(folder)
            job = jobs / "1700000000000-example"
            job.mkdir()
            (job / "audio").touch()
            (job / "failed").touch()
            with patch.object(worker, "JOBS", jobs), patch.object(worker.time, "time", return_value=1700000000 + 25 * 3600), \
                    patch.object(worker.time, "sleep", side_effect=StopIteration), patch.object(worker.subprocess, "Popen") as start:
                with self.assertRaises(StopIteration):
                    worker.serve()
                start.assert_not_called()
            self.assertTrue((job / "audio").exists())
