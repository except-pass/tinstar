import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import worker


class WorkerTest(unittest.TestCase):
    def test_retry_after_ten_minutes_or_restart_and_leave_results_intact(self):
        with tempfile.TemporaryDirectory() as folder:
            jobs = Path(folder)
            job = jobs / "1700000000000-example"
            job.mkdir()
            audio = job / "audio"
            audio.touch()
            failed = job / "failed"
            now = 1700000000

            def tick(_):
                nonlocal now
                if now == 1700000000:
                    self.assertTrue(failed.exists())
                    self.assertTrue(audio.exists())
                    os.utime(failed, (now, now))
                    now += 599
                elif now == 1700000599:
                    self.assertEqual(start.call_count, 1)
                    now += 1
                else:
                    raise StopIteration

            with patch.object(worker, "JOBS", jobs), patch.object(worker.time, "time", side_effect=lambda: now), \
                    patch.object(worker.time, "sleep", side_effect=tick), patch.object(worker.subprocess, "Popen") as start:
                start.return_value.returncode = 12
                with self.assertRaises(StopIteration):
                    worker.serve()
                self.assertEqual(start.call_count, 2)
                os.utime(failed, (now, now))
                now += 1
                with self.assertRaises(StopIteration):
                    worker.serve()
                self.assertEqual(start.call_count, 3)
                worker.publish(job, "Sample")
                with self.assertRaises(StopIteration):
                    worker.serve()
                self.assertEqual(start.call_count, 3)
                self.assertTrue(audio.exists())
                self.assertTrue((job / "ready").exists())
                self.assertTrue(failed.exists())

    def test_oldest_attempt_first_including_untried_jobs(self):
        with tempfile.TemporaryDirectory() as folder:
            jobs = Path(folder)
            first, second, fresh = [jobs / f"1700000000000-{i}" for i in range(3)]
            for job in (first, second, fresh):
                job.mkdir()
                (job / "audio").touch()
            for job, stamp in ((first, 200), (second, 100)):
                (job / "failed").touch()
                os.utime(job / "failed", (stamp, stamp))
            with patch.object(worker, "JOBS", jobs), patch.object(worker.time, "sleep", side_effect=StopIteration), \
                    patch.object(worker.subprocess, "Popen") as start:
                start.return_value.returncode = 12
                for expected in (fresh, second):
                    with self.assertRaises(StopIteration):
                        worker.serve()
                    self.assertEqual(start.call_args.args[0][-1], str(expected))
