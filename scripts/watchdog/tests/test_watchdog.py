import json
import subprocess
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import tinstar_watchdog as wd
import tinstar_watchdog_heartbeat as hb


def make_card(
    card_id: str,
    key: str,
    status: str,
    *,
    owner: str = "mate-a",
    synthetic: bool | None = None,
    waiting_for: str | None = None,
    waiting_type: str | None = None,
    waiting_id: str | None = None,
    next_action: str | None = None,
    next_check_in: str | None = "2026-12-05",
    checkpoint: dict | None = None,
    open_decisions: str | None = None,
    answered_decisions: str | None = None,
    decisions_error: str | None = None,
    include_decision_props: bool = True,
    last_edited_time: str = "2026-12-01T00:00:00Z",
    findings: list[dict] | None = None,
    workers: list[dict] | None = None,
    links: list[dict] | None = None,
) -> dict:
    props = {
        "Name": {"value": f"Card {key}"},
        "Status": {"value": status},
        "Owner": {"value": owner},
        "Waiting For": {"value": waiting_for},
        "Waiting For Type": {"value": waiting_type},
        "Waiting For ID": {"value": waiting_id},
        "Next action": {"value": next_action},
        "Next check-in": {"value": {"start": next_check_in} if next_check_in else None},
    }
    if include_decision_props:
        props["Open Decisions"] = {"value": open_decisions}
        props["Answered Decisions"] = {"value": answered_decisions}
        props["Decisions Error"] = {"value": decisions_error}
    src_meta = {"displayKey": key}
    if synthetic is not None:
        src_meta["synthetic"] = synthetic
    card_payload = {
        "id": card_id,
        "source": {
            "id": card_id,
            "url": f"https://tracker.example.invalid/browse/{key}",
            "last_edited_time": last_edited_time,
            "source": src_meta,
            "properties": props,
        },
    }
    if checkpoint is not None:
        card_payload["checkpoint"] = checkpoint
    return {
        "card": card_payload,
        "findings": findings or [],
        "workers": workers or [],
        "links": links or [],
    }


def make_worker(
    wid: str,
    task_id: str,
    *,
    home: str = "/srv/home-a",
    activity: str = "executing",
    links: list[dict] | None = None,
    refs: list[dict] | None = None,
    cur_state: str = "working",
    last_state: str = "working",
    last_note: str = "active work",
    age_seconds: float = 30.0,
) -> dict:
    return {
        "id": wid,
        "home": home,
        "activity": activity,
        "identity": {"task_id": task_id, "fm_home": home},
        "links": links if links is not None else [],
        "source": {
            "cardReferences": refs if refs is not None else [],
            "current_state": {"state": cur_state, "freshness": "fresh"},
            "last_event": {"state": last_state, "note": last_note, "age_seconds": age_seconds},
        },
    }


def make_coverage(now: float, *, status: str = "fresh", coverage: str = "complete", homes: list[dict] | None = None) -> dict:
    return {
        "intentions": {"status": status, "coverage": coverage, "observedAt": wd.iso_utc(now - 10)},
        "homes": homes if homes is not None else [
            {"source": {"home": "/srv/home-a", "label": "mate-a"}, "observation": {"status": "fresh", "coverage": "complete", "observedAt": wd.iso_utc(now - 20)}},
        ],
    }


class SingleRunLockTests(unittest.TestCase):
    def test_second_lock_exits_quietly(self):
        with tempfile.TemporaryDirectory() as tmp:
            lock_path = Path(tmp) / "watchdog.lock"
            with wd.single_run_lock(lock_path) as first:
                self.assertTrue(first)
                with wd.single_run_lock(lock_path) as second:
                    self.assertFalse(second)
            with wd.single_run_lock(lock_path) as third:
                self.assertTrue(third)


class DiscussDeliveryTests(unittest.TestCase):
    def test_puller_receipt_delivery_and_health_check(self):
        now = 1_796_084_000.0
        state_store = {"created_payload": None}

        def fake_http(url, *, method="GET", headers=None, body=None, timeout=15.0):
            if url.endswith("/api/ask/requests") and method == "POST":
                state_store["created_payload"] = body
                return 200, {"ok": True, "data": {"request_id": "req-1", "conversation_id": "conv-1"}}
            if "/api/ask/requests?synthetic_id=" in url and method == "GET":
                return 200, {"ok": True, "data": [{"request_id": "req-1", "status": "delivered", "error": None, "puller_delivered_at": wd.iso_utc(now)}]}
            if "/api/ask/bridge?" in url and method == "DELETE":
                return 200, {"ok": True, "data": {"removed": True}}
            if url.endswith("/api/ask/bridge/health"):
                return 200, {
                    "ok": True,
                    "data": {
                        "started_at": wd.iso_utc(now - 600),
                        "last_poll_at": wd.iso_utc(now - 45),
                        "last_puller_version": "6.0.1",
                        "last_upgrade_rejected_at": None,
                    },
                }
            raise AssertionError(f"Unexpected HTTP call: {method} {url}")

        cfg = {
            "owner_base": "http://127.0.0.1:5281",
            "owner_login": "owner@example.invalid",
            "poll_interval_seconds": 0.05,
        }
        findings = wd.check_discuss_delivery(cfg, now, http_fn=fake_http, token_fn=lambda _: "tok", sleep_fn=lambda _: None)
        self.assertTrue(state_store["created_payload"].get("deliver_via_bridge"))
        self.assertTrue(all(f["status"] == "ok" for f in findings), findings)

    def test_fails_when_puller_never_picks_up_or_is_stale(self):
        now = 1_796_084_000.0

        def fake_http(url, *, method="GET", headers=None, body=None, timeout=15.0):
            if url.endswith("/api/ask/requests") and method == "POST":
                return 200, {"ok": True, "data": {"request_id": "req-1", "conversation_id": "conv-1"}}
            if "/api/ask/requests?synthetic_id=" in url and method == "GET":
                return 200, {"ok": True, "data": [{"request_id": "req-1", "status": "sent", "error": None}]}
            if "/api/ask/bridge?" in url and method == "DELETE":
                return 200, {"ok": True, "data": {"removed": True}}
            if url.endswith("/api/ask/bridge/health"):
                return 200, {
                    "ok": True,
                    "data": {
                        "started_at": wd.iso_utc(now - 3600),
                        "last_poll_at": wd.iso_utc(now - 900),
                        "last_upgrade_rejected_at": wd.iso_utc(now - 60),
                        "last_puller_version": "5.9.9",
                    },
                }
            raise AssertionError(url)

        cfg = {
            "owner_base": "http://127.0.0.1:5281",
            "owner_login": "owner@example.invalid",
            "delivery_wait_seconds": 0.05,
            "poll_interval_seconds": 0.01,
            "puller_max_age_seconds": 300,
            "puller_recovery_commands": [["restart-puller"]],
        }
        res = wd.check_discuss_delivery(cfg, now, http_fn=fake_http, token_fn=lambda _: "tok", sleep_fn=lambda _: None)
        by_key = {f["key"]: f for f in res}
        self.assertEqual(by_key["discuss_delivery:bridge"]["status"], "fail")
        self.assertEqual(by_key["discuss_delivery:puller_upgrade"]["status"], "fail")
        self.assertTrue(by_key["discuss_delivery:puller_upgrade"]["recoverable"])


class JiraWatcherTests(unittest.TestCase):
    def test_quiet_project_passes_on_source_liveness_and_fails_on_unhealthy_source(self):
        now = 1_796_084_000.0
        old_event = json.dumps({"observed_at": wd.iso_utc(now - 7200), "source": {"provider": "jira"}})
        live = "jira:cloud:123:project:1:state [live] ok · REST · last accepted observation 1m"
        webhook = "jira:cloud:123:project:1 ok · signed-project-webhooks · last attempt 3h · last signed delivery 3h"
        relay = "jetstream:relay last recorded state ok · TINSTAR_INBOX · processed through #1 · last broker ack 3h · last status update 1m"
        cfg = {"replay_command": ["events", "replay"], "sources_command": ["events", "sources"], "max_age_seconds": 600}

        def check(sources, **overrides):
            return wd.check_jira_watcher({**cfg, **overrides}, now,
                                        cmd_fn=lambda cmd, timeout=15: (0, old_event if "replay" in cmd else sources, ""))

        for output in (relay, webhook + "\n" + relay, live):
            self.assertEqual([f["status"] for f in check(output)], ["unknown"])
        connected = relay.replace("state ok", "state connected")
        for healthy_relay in (relay, connected, relay.replace("3h", "never"), relay.replace(" · last broker ack 3h", "")):
            self.assertEqual([f["status"] for f in check(live + "\n" + webhook + "\n" + healthy_relay)], ["ok", "ok"])

        fresh_ack = relay.replace("3h", "1m")
        for unhealthy in (
            fresh_ack.replace("status update 1m", "status update 3h"),
            fresh_ack.replace("status update 1m", "status update never"),
            fresh_ack.split(" · last status update")[0],
            fresh_ack.replace("state ok", "state retrying"),
            fresh_ack.replace("state ok", "state stopped"),
            connected.replace("status update 1m", "status update 3h"),
            connected.split(" · last status update")[0],
            "jetstream:relay ok · last attempt 1m",
        ):
            with self.subTest(unhealthy=unhealthy):
                output = "\n".join((live, relay.replace(":relay", ":other"), unhealthy))
                self.assertEqual([f["status"] for f in check(output)], ["fail"])
        self.assertEqual([f["status"] for f in check(live.replace("1m", "30m") + "\n" + relay)], ["fail"])

        silence_only = wd.check_jira_watcher({"replay_command": ["events", "replay"], "max_age_seconds": 600}, now, cmd_fn=lambda cmd, timeout=15: (0, old_event, ""))
        self.assertEqual([f["status"] for f in silence_only], ["unknown"])


class PickupTests(unittest.TestCase):
    def test_plain_text_readyz_and_paginated_pickup_search(self):
        now = 1_796_084_000.0
        cfg = {
            "health_url": "http://127.0.0.1:5298/readyz",
            "mcp_url": "http://127.0.0.1:5281/api/reconciliation/mcp",
            "owner": "Agent-A",
            "pickup_sla_seconds": 1800,
        }
        res = wd.check_clawson_pickup(
            cfg,
            now,
            http_fn=lambda url, **kw: (200, {"raw_text": "ready"}),
            mcp_fn=lambda url, tok, tool, args, **kw: (
                200,
                {
                    "coverage": {"intentions": {"status": "fresh", "coverage": "complete", "observedAt": wd.iso_utc(now - 10)}},
                    "total": 0,
                    "worker_total": 0,
                    "records": [],
                    "workers": [],
                    "next_offset": None,
                },
            ),
            token_fn=lambda _: "tok",
        )
        self.assertEqual([f["status"] for f in res], ["ok", "ok", "ok"])


class MateAndSharedWriteAccessTests(unittest.TestCase):
    def test_snapshot_completeness_and_shared_write_check(self):
        now = 1_796_084_000.0

        def fake_http(url, **kwargs):
            return 200, {
                "ok": True,
                "data": {
                    "fleet": [
                        {"source": {"label": "mate-a"}, "observation": {"status": "fresh", "coverage": "complete", "observedAt": wd.iso_utc(now - 40)}},
                        {"source": {"label": "mate-b"}, "observation": {"status": "fresh", "coverage": "partial", "observedAt": wd.iso_utc(now - 20)}},
                        {"source": {"label": "retired"}, "observation": {"status": "stale", "coverage": "unknown", "observedAt": wd.iso_utc(now - 5000)}},
                        {"source": {"label": "unknown"}, "observation": {"status": "unknown", "coverage": "complete", "observedAt": wd.iso_utc(now - 20)}},
                        {"source": {"label": "no-time"}, "observation": {"status": "fresh", "coverage": "complete"}},
                    ]
                },
            }

        def fake_mcp(url, token, tool, args, *, caller=None, timeout=20.0):
            self.assertEqual(tool, "check_write_access")
            return 200, {"outcome": "available", "caller": caller}

        cfg = {
            "sources_url": "http://127.0.0.1:5281/api/reconciliation/sources",
            "mcp_url": "http://127.0.0.1:5281/api/reconciliation/mcp",
            "expected_mates": ["mate-a", "mate-b", "unknown", "no-time", "missing"],
            "jira_write_caller": "mate-a",
        }
        res = wd.check_mate_connectivity(cfg, now, http_fn=fake_http, mcp_fn=fake_mcp, token_fn=lambda _: "tok")
        by_key = {f["key"]: f["status"] for f in res}
        self.assertEqual(by_key["mate_connectivity:mate:mate-a"], "ok")
        self.assertEqual(by_key["mate_connectivity:mate:mate-b"], "fail")
        self.assertNotIn("mate_connectivity:mate:retired", by_key)
        for mate in ("unknown", "no-time", "missing"):
            self.assertEqual(by_key[f"mate_connectivity:mate:{mate}"], "unknown")
        self.assertEqual(by_key["jira_access:shared"], "ok")

        # Caller mismatch must fail rather than accepting spoofed permissions.
        res_mismatch = wd.check_mate_connectivity(
            cfg,
            now,
            http_fn=fake_http,
            mcp_fn=lambda *a, **k: (200, {"outcome": "available", "caller": "wrong-mate"}),
            token_fn=lambda _: "tok",
        )
        self.assertEqual(next(f["status"] for f in res_mismatch if f["key"] == "jira_access:shared"), "fail")
        for status, body, expected in ((502, {"_http_error": "proxy"}, "unknown"),
                                       (200, {"_tool_error": "unavailable"}, "unknown"),
                                       (403, {"_http_error": "denied"}, "fail")):
            with self.subTest(status=status, body=body):
                result = wd.check_mate_connectivity(cfg, now, http_fn=fake_http,
                                                    mcp_fn=lambda *a, **k: (status, body), token_fn=lambda _: "tok")
                self.assertEqual(next(f["status"] for f in result if f["key"] == "jira_access:shared"), expected)



    def test_sources_outage_preserves_mate_incident_and_runs_write_probe(self):
        now = 1_796_084_000.0
        check = "mate_connectivity"
        mate_key = check + ":mate:clawson"
        cfg = {"checks": {check: {"sources_url": "fixture", "expected_mates": ["Clawson"],
                                  "mcp_url": "fixture", "jira_write_caller": "clawson"}}}
        state = {"incidents": {key: {"check": check, "first_seen_at": now, "alerted_at": now}
                               for key in (mate_key, "jira_access:shared")}}
        calls = []

        def mcp(url, token, method, arguments, **kwargs):
            calls.append(method)
            return 200, {"caller": "clawson", "outcome": "available"}

        result = wd.evaluate_once(cfg, state, now, http_fn=lambda *a, **k: (503, {}), mcp_fn=mcp, dry_run_alert=True)
        self.assertEqual(calls, ["check_write_access"])
        self.assertEqual(set(state["incidents"]), {mate_key, check + ":sources_api"})
        self.assertIn(("jira_access:shared", "ok"), {(f["key"], f["status"]) for f in result["findings"]})

    def test_blank_write_caller_skips_shared_probe(self):
        cfg = {"sources_url": "fixture", "mcp_url": "fixture", "jira_write_caller": "   "}
        with patch.object(wd, "_read_mcp_token") as token:
            results = wd.check_mate_connectivity(
                cfg, 1_796_084_000.0, http_fn=lambda *a, **k: (200, {"ok": True, "data": {"fleet": []}}),
            )
        token.assert_not_called()
        self.assertNotIn("jira_access:shared", [f["key"] for f in results])

    def test_default_shared_write_access_recovers_and_closes_incident(self):
        now = 1_796_084_000.0
        check = "mate_connectivity"
        cfg = {
            "persistence_seconds": 0,
            "alert": {"command": ["page"], "fallback_command": ["fallback"]},
            "checks": {
                check: {
                    "sources_url": "fixture",
                    "expected_mates": [],
                    "mcp_url": "fixture",
                    "jira_write_caller": "  mate-a  ",
                }
            },
        }
        state: dict = {}
        outcome = {"outcome": "denied", "code": "jira-project-permissions", "missing": ["EDIT_ISSUES"], "caller": "mate-a"}

        def fake_http(url, **kwargs):
            return 200, {"ok": True, "data": {"fleet": []}}

        def fake_mcp(url, token, method, arguments, *, caller=None, timeout=20.0):
            self.assertEqual((method, caller), ("check_write_access", "mate-a"))
            return 200, dict(outcome)

        with patch.object(wd, "run_cmd", return_value=(0, "", "")) as command:
            first = wd.evaluate_once(cfg, state, now, http_fn=fake_http, mcp_fn=fake_mcp, token_fn=lambda _: "tok")
            self.assertIn(("jira_access:shared", "fail"), {(f["key"], f["status"]) for f in first["findings"]})
            self.assertEqual(set(state["incidents"]), {"jira_access:shared"})
            self.assertEqual([a["key"] for a in first["alerts_sent"]], ["jira_access:shared"])
            command.assert_called_once()

            outcome = {"outcome": "available", "caller": "mate-a"}
            second = wd.evaluate_once(cfg, state, now + 300, http_fn=fake_http, mcp_fn=fake_mcp, token_fn=lambda _: "tok")
            self.assertIn(("jira_access:shared", "ok"), {(f["key"], f["status"]) for f in second["findings"]})
            self.assertEqual(state["incidents"], {})


class CardGapTests(unittest.TestCase):
    def setUp(self):
        self.start = 1_796_084_000.0
        self.state = {}
        self.home = "/srv/home-a"
        self.settings = {"mcp_url": "fixture", "home_inbox_commands": {self.home: ["remote", "inbox"]}}
        self.card = make_card("gap", "Example", "In Progress", synthetic=False)
        self.coverage = make_coverage(self.start)
        self.workers = []
        self.notes = []
        self.bridge = []
        self.coordinator = "/srv/main"
        self.bridge_saved = True
        self.saved = True
        self.jobs = []

    def run_at(self, minute):
        now = self.start + minute * 60

        def mcp(url, token, tool, args, **kwargs):
            if tool == "deliver_watchdog_finding":
                self.bridge.append(args)
                if not self.bridge_saved:
                    raise TimeoutError()
                return 200, {"saved": True, "home": self.coordinator}
            return 200, {"coverage": self.coverage, "records": [self.card], "total": 1,
                         "workers": self.workers, "worker_total": len(self.workers), "next_offset": None,
                         "routing_homes": [{**h["source"], "coordinator": h["source"]["home"] == self.coordinator}
                                           for h in self.coverage["homes"]]}

        def command(argv, timeout, **kwargs):
            if argv == ["jobs"]:
                self.assertLessEqual(timeout, 5)
                if isinstance(self.jobs, Exception):
                    raise self.jobs
                if isinstance(self.jobs, tuple):
                    return self.jobs
                return 0, json.dumps({"observed_at": now, "jobs": self.jobs}), ""
            request = argv[argv.index("--request-id") + 1]
            self.notes.append((request, kwargs["stdin_text"], argv))
            return 0, json.dumps({"saved": self.saved, "id": "receipt", "request_id": request}), ""

        self.state = json.loads(json.dumps(self.state))
        return wd.evaluate_once({"checks": {"card_worker_reconciliation": self.settings}}, self.state,
                                now, cmd_fn=command, mcp_fn=mcp)

    def gap_body(self, minute):
        return f"No running work seen for Example ({self.card['card']['source']['url']}) since {wd.iso_utc(self.start + minute * 60)}"

    def link(self, activity, word, state="current"):
        link = {"executionId": "worker", "verification": "confirmed", "state": state, "cardId": "gap"}
        worker = make_worker("worker", "step", activity=activity, links=[link], last_state=word)
        self.card.update(links=[link], workers=[worker])
        self.workers = [worker]
        return worker

    def test_external_reports_override_stopped_workers_and_empty_job_snapshots(self):
        self.card["external_workers"] = [{"freshness": "current-report"}]
        self.run_at(0)
        self.assertFalse(self.state["incidents"])
        self.card["external_workers"] = []
        self.run_at(1)
        self.link("inactive", "done")
        self.card["findings"] = [{"kind": "unknown-stale-source"}]
        self.card["external_workers"] = [{"freshness": "unknown"}]
        self.run_at(21)
        self.settings["remote_jobs_command"] = ["jobs"]
        self.run_at(22)
        self.assertIn("card_gap:gap", self.state["incidents"])
        self.assertFalse(self.notes or self.bridge)
        self.card["external_workers"].append({"freshness": "current-report"})
        self.run_at(23)
        self.assertNotIn("card_gap:gap", self.state["incidents"])

    def test_orphan_metadata_blocks_gap_even_with_stopped_sibling(self):
        self.link("inactive", "done")
        self.card["card"]["orphanInFlight"] = True
        self.run_at(0)
        self.assertNotIn("card_gap:gap", self.state["incidents"])
        del self.card["card"]["orphanInFlight"]
        self.run_at(1)
        self.assertIn("card_gap:gap", self.state["incidents"])

    def test_remembered_orphan_claim_is_uncertain_not_a_gap(self):
        execution = '["/srv/home-a","orphan-task","attempt-1"]'
        self.card["links"] = [{
            "executionId": execution, "state": "last-known", "verification": "unverified",
            "identity": {"fm_home": "/srv/home-a", "task_id": "orphan-task", "spawn_gen": "attempt-1"},
        }]
        self.coverage["homes"][0]["orphanIds"] = ["orphan-task"]
        result = self.run_at(0)
        self.assertNotIn("card_gap:gap", self.state["incidents"])
        self.assertIn("card_reconciliation:coverage_gap_unknown", [f["key"] for f in result["findings"]])
        self.card["links"][0]["state"] = "historical"
        self.run_at(1)
        self.assertIn("card_gap:gap", self.state["incidents"])

    def test_orphan_identity_outweighs_a_previously_observed_stopped_worker(self):
        worker = self.link("inactive", "done", state="last-known")
        self.card["links"][0]["identity"] = worker["identity"]
        self.coverage["homes"][0]["orphanIds"] = ["step"]
        self.run_at(0)
        self.assertNotIn("card_gap:gap", self.state["incidents"])
        self.coverage["homes"][0]["orphanIds"] = []
        self.run_at(1)
        self.assertIn("card_gap:gap", self.state["incidents"])

    def test_remote_running_then_finished(self):
        self.settings["remote_jobs_command"] = ["jobs"]
        self.jobs = [{"id": "job", "card_keys": ["Example"], "running": True}]
        self.run_at(0)
        self.assertNotIn("card_gap:gap", self.state["incidents"])
        self.jobs[0]["running"] = False
        self.run_at(5)
        self.run_at(25)
        self.assertEqual(len(self.notes), 1)

    def test_unknown_remote_snapshot_preserves_without_sending(self):
        self.settings["remote_jobs_command"] = ["jobs"]
        for bad in [(1, "", ""), (0, "invalid", ""), (0, "{}", ""), subprocess.TimeoutExpired("jobs", 5),
                    (0, json.dumps({"jobs": [], "observed_at": self.start - 601}), ""),
                    [{"id": "job", "card_keys": [], "running": "false"}]]:
            self.jobs = bad
            result = self.run_at(0)
            self.assertEqual([f["key"] for f in result["findings"] if f["status"] == "unknown"],
                             ["card_reconciliation:remote_jobs"])
            self.assertFalse(self.state["incidents"])
        self.jobs = []
        self.run_at(1)
        self.jobs = (1, "", "")
        self.run_at(21)
        self.assertIn("card_gap:gap", self.state["incidents"])
        self.assertFalse(self.notes)
        self.jobs = []
        self.run_at(22)
        self.assertEqual(len(self.notes), 1)

    def test_stopped_worker_cannot_cover_a_missing_declaration(self):
        self.link("inactive", "done")
        missing = {"executionId": "missing", "state": "last-known", "verification": "unverified",
                   "identity": {"fm_home": "/fixture/unavailable"}}
        self.card["links"].append(missing)
        self.card["findings"] = [{"kind": "unknown-stale-source"}]
        self.run_at(0)
        self.assertNotIn("card_gap:gap", self.state["incidents"])
        missing["state"] = "historical"
        self.run_at(1)
        self.assertIn("card_gap:gap", self.state["incidents"])

    def test_running_copy_on_either_search_page_prevents_gap(self):
        for embedded, listed in (("waiting", "executing"), ("executing", "waiting"), ("waiting", "waiting")):
            with self.subTest(embedded=embedded, listed=listed):
                worker = self.link(embedded, "paused")
                workers = [make_worker(str(i), str(i)) for i in range(50)] + [{**worker, "activity": listed}]

                def page(url, token, tool, args, **kwargs):
                    offset = args["offset"]
                    return 200, {"coverage": self.coverage, "records": [] if offset else [self.card], "total": 1,
                                 "workers": workers[offset:offset + 50], "worker_total": len(workers),
                                 "next_offset": None if offset else 50}

                results = wd.check_card_worker_reconciliation(self.settings, self.start, mcp_fn=page)
                self.assertEqual(any(f["key"] == "card_gap:gap" for f in results), embedded == listed)

    def test_finished_last_known_worker_and_stale_scene(self):
        worker = self.link("unknown", "working", "last-known")
        self.card["findings"] = [{"kind": "unknown-stale-source"}]
        self.run_at(0)
        self.assertFalse(self.state["incidents"])
        worker["source"]["lastEventText"] = "done [at=100]: complete"
        self.run_at(1)
        self.run_at(21)
        self.assertEqual(self.notes[0][1].split("\n\n")[-1], self.gap_body(1))

    def test_stale_home_warns_coordinator_once_until_fresh(self):
        observation = self.coverage["homes"][0]["observation"]
        observation.update(status="stale", observedAt=wd.iso_utc(self.start))
        self.run_at(20)
        self.assertFalse(self.bridge)
        self.run_at(21)
        self.run_at(30)
        self.assertEqual(len(self.bridge), 1)
        self.assertIn("Worker list of mate-a not updated since " + wd.iso_utc(self.start), self.bridge[0]["body"])
        self.assertFalse(self.notes)
        self.assertEqual(list(self.state["incidents"]), ["stale_worker_list:" + self.home])
        self.coverage = make_coverage(self.start + 31 * 60)
        self.link("executing", "working")
        self.run_at(31)
        self.assertFalse(self.state["incidents"])

    def test_stopped_worker_needs_readable_home_and_board(self):
        self.link("unknown", "paused", "last-known")
        self.card["findings"] = [{"kind": "unknown-stale-source"}]
        self.settings.update(card_gap_grace_seconds=0, card_gap_main_after_seconds=60)
        self.coverage["homes"][0]["observation"]["status"] = "stale"
        self.run_at(0)
        self.coverage = make_coverage(self.start, coverage="partial")
        self.run_at(1)
        self.assertFalse(self.state["incidents"])
        self.coverage = make_coverage(self.start)
        self.run_at(2)
        self.run_at(3)
        self.assertEqual((len(self.notes), len(self.bridge)), (1, 1))

    def test_paused_worker_still_executing_then_waiting(self):
        worker = self.link("executing", "paused")
        self.run_at(0)
        self.assertFalse(self.state["incidents"])
        worker["activity"] = "waiting"
        self.card["findings"] = [{"kind": "legitimate-wait-planned", "workerWaitOnly": True}]
        self.run_at(1)
        self.run_at(21)
        self.assertEqual(self.notes[0][1].split("\n\n")[-1], self.gap_body(1))
        self.card["findings"] = [{"kind": "legitimate-wait-planned"}]
        self.run_at(60)
        self.assertFalse(self.state["incidents"])

    def test_unknown_worker_only_suppresses_its_own_card(self):
        refs = [{"pageId": "gap"}]
        self.workers = [make_worker("worker", "step", activity="unknown", refs=refs)]
        self.run_at(0)
        self.assertFalse(self.state["incidents"])
        refs[0]["pageId"] = "other"
        self.run_at(1)
        self.assertIn("card_gap:gap", self.state["incidents"])

    def test_once_per_destination_from_owner_save(self):
        self.link("waiting", "paused")
        self.card["links"][0]["identity"] = {"fm_home": "/srv/other"}
        self.coverage["homes"].append({**self.coverage["homes"][0], "source": {"home": "/srv/other", "label": "other"}})
        self.run_at(0)
        self.run_at(19)
        self.assertFalse(self.notes or self.bridge)
        self.run_at(20)
        self.assertIn("Example", self.notes[0][1])
        self.assertEqual(self.notes[0][1].split("\n\n")[-1], self.gap_body(0))
        self.assertEqual(self.notes[0][2][:3], ["remote", "inbox", "note"])
        self.card.update(links=[], workers=[])
        self.workers = []
        for minute in (21, 40, 60, 79):
            self.run_at(minute)
        self.assertFalse(self.bridge)
        self.run_at(80)
        self.assertEqual(self.bridge[0]["body"], self.gap_body(0))
        self.assertNotIn("worker_homes", self.bridge[0])
        self.run_at(90)
        self.assertEqual((len(self.notes), len(self.bridge)), (1, 1))

    def test_gap_closes_before_grace_or_escalation(self):
        self.run_at(0)
        self.link("executing", "working")
        self.run_at(19)
        self.workers[0]["activity"] = "waiting"
        self.run_at(20)
        self.assertFalse(self.notes)
        self.run_at(40)
        self.workers[0]["activity"] = "executing"
        self.run_at(79)
        self.run_at(80)
        self.assertEqual((len(self.notes), len(self.bridge)), (1, 0))

    def test_late_first_attempt_then_confirmed_retry_resets_escalation_clock(self):
        self.run_at(0)
        self.saved = False
        self.run_at(90)
        self.assertEqual((len(self.notes), len(self.bridge)), (1, 0))
        self.saved = True
        self.run_at(100)
        self.run_at(159)
        self.assertEqual((len(self.notes), len(self.bridge)), (2, 0))
        self.run_at(160)
        self.assertEqual((len(self.notes), len(self.bridge)), (2, 1))

    def test_unconfirmed_owner_retries_then_falls_back(self):
        self.saved = False
        for minute in (0, 20, 79):
            self.run_at(minute)
        self.assertEqual(len(self.notes), 2)
        self.assertEqual(self.notes[0][0], self.notes[1][0])
        self.assertFalse(self.bridge)
        self.run_at(80)
        self.run_at(90)
        self.assertEqual((len(self.notes), len(self.bridge)), (2, 1))

    def test_missing_command_uses_bridge_once(self):
        del self.settings["home_inbox_commands"]
        for minute in (0, 20, 80):
            self.run_at(minute)
        self.assertEqual((len(self.notes), len(self.bridge)), (0, 1))

    def test_coordinator_owner_retries_only_through_bridge_after_lost_receipt(self):
        self.settings["local_home"] = self.home
        self.coordinator = self.home
        self.bridge_saved = False
        self.run_at(0)
        self.run_at(20)
        self.coordinator = "/srv/main"
        self.run_at(79)
        self.bridge_saved = True
        for minute in (80, 140):
            self.run_at(minute)
        self.assertFalse(self.notes)
        self.assertEqual(len(self.bridge), 3)
        self.assertEqual(self.bridge, [self.bridge[0]] * 3)
        self.assertEqual(self.bridge[0]["body"], self.gap_body(0))

    def test_inferred_main_owner_still_escalates_to_explicit_coordinator(self):
        self.coverage["homes"][0]["source"]["label"] = "main"
        self.coverage["homes"].append({**self.coverage["homes"][0],
                                       "source": {"home": self.coordinator, "label": "Main"}})
        self.settings["owner_home_map"] = {"mate-a": self.home}
        for minute in (0, 20, 79):
            self.run_at(minute)
        self.assertEqual((len(self.notes), len(self.bridge)), (1, 0))
        self.run_at(80)
        self.assertEqual((len(self.notes), len(self.bridge)), (1, 1))

    def test_existing_save_is_not_repeated(self):
        self.state = {"incidents": {"card_gap:gap": {"first_seen_at": self.start,
                      "finding_delivered_at": self.start, "operator_home": self.home}}}
        self.run_at(20)
        self.run_at(60)
        self.assertEqual((len(self.notes), len(self.bridge)), (0, 1))


class ReconciliationAndNoFalseAlertsTests(unittest.TestCase):
    def test_home_routes_use_worker_then_owner_and_retry_only_unsaved_findings(self):
        now = 1_796_084_000.0
        linked_home = "/srv/home-linked"
        worker_link = {"verification": "confirmed", "state": "current", "identity": {"fm_home": linked_home}}
        historic_link = {**worker_link, "state": "historical"}
        second_link = {**worker_link, "identity": {"fm_home": "/srv/second-link"}}
        records = [
            make_card("linked", "Linked", "Waiting For", owner="Team A", next_check_in=None, links=[worker_link, second_link]),
            make_card("owned", "Owned", "Waiting For", owner="Team A", next_check_in=None, links=[historic_link]),
            make_card("unknown", "Unknown", "Waiting For", owner="External", next_check_in=None),
            make_card("unowned", "Unowned", "Waiting For", owner="", next_check_in=None),
        ]
        reconciliation = {"mcp_url": "fixture", "token": {"file": "fixture"}, "caller": "watchdog",
                          "owner_home_map": {"team a": "/srv/home-a"}}
        cfg = {
            "persistence_seconds": 0,
            "alert": {"command": ["page"], "fallback_command": ["fallback"]},
            "checks": {"card_worker_reconciliation": reconciliation, "jira_watcher": {"sources_command": ["probe"]}},
        }
        state = {}
        deliveries = []

        def mcp(url, token, method, arguments, *, caller, timeout):
            self.assertEqual((url, token, caller), ("fixture", "bearer", "watchdog"))
            if method == "search_work":
                return 200, {"coverage": make_coverage(now), "records": records, "total": len(records),
                             "workers": [], "worker_total": 0, "next_offset": None}
            self.assertEqual(method, "deliver_watchdog_finding")
            deliveries.append(arguments)
            if len(deliveries) == 1:
                return 200, {"saved": False, "error": "inbox unavailable", "home": None}
            return 200, {"saved": True, "home": "/srv/main"}

        def evaluate(at, **kwargs):
            return wd.evaluate_once(cfg, state, at, mcp_fn=mcp, token_fn=lambda _: "bearer",
                                    cmd_fn=lambda *a, **k: (1, "", "unavailable"), **kwargs)

        with patch.object(wd, "run_cmd", return_value=(0, "", "")) as command:
            evaluate(now, dry_run_alert=True)
            self.assertEqual(deliveries, [])
            command.assert_not_called()
            state.clear()
            first = evaluate(now)
            self.assertEqual([d.get("owner") for d in deliveries], ["/srv/home-a", "/srv/home-a", "External", None])
            self.assertEqual([d.get("worker_homes") for d in deliveries], [[linked_home, "/srv/second-link"], None, None, None])
            self.assertNotIn("finding_delivered_at", state["incidents"]["waiting_no_checkin:linked"])
            self.assertEqual(first["routed_findings"][0]["operator_delivery"], {"sent": False, "detail": "inbox unavailable"})
            self.assertEqual([a["key"] for a in first["alerts_sent"]], ["jira_watcher:sources"])
            command.assert_called_once()
            self.assertEqual(command.call_args.args[0][0], "page")

            second = evaluate(now + 300)
            self.assertEqual(len(deliveries), 5)
            self.assertEqual(deliveries[0]["finding_key"], deliveries[-1]["finding_key"])
            self.assertEqual(deliveries[0]["first_seen_at"], deliveries[-1]["first_seen_at"])
            third = evaluate(now + 600)
            self.assertEqual(len(deliveries), 5)
            for result in (second, third):
                self.assertEqual(result["alerts_sent"], [])
                self.assertEqual({row["key"]: row["home"] for row in result["routed_findings"]}, {
                    "waiting_no_checkin:linked": "/srv/main",
                    "waiting_no_checkin:owned": "/srv/main",
                    "waiting_no_checkin:unknown": "/srv/main",
                    "waiting_no_checkin:unowned": "/srv/main",
                })
            command.assert_called_once()

    def test_local_inbox_retries_without_mcp_delivery_and_pending_remote_stays_on_bridge(self):
        now = 1_796_084_000.0
        with tempfile.TemporaryDirectory() as directory:
            home = Path(directory) / "fm-local"
            (home / "bin").mkdir(parents=True)
            inbox = home / "bin" / "fm-inbox.sh"
            inbox.write_text("""#!/usr/bin/env python3
import json, os, pathlib, sys
home = pathlib.Path(os.environ['FM_HOME'])
assert home == pathlib.Path(sys.argv[0]).parent.parent
assert sys.argv[1:] == ['note', '--request-id', sys.argv[3], '--json', '-']
request = sys.argv[3]
with (home / 'attempts').open('a') as stream:
    print(request, file=stream)
if not (home / 'ready').exists():
    sys.exit(1)
with (home / request).open('x') as stream:
    stream.write(sys.stdin.read())
print(json.dumps({'request_id': request, 'id': 'local-note', 'saved': True}))
""")
            inbox.chmod(0o700)
            link = {"verification": "confirmed", "state": "current", "identity": {"fm_home": str(home)}}
            local = make_card("local", "Local", "Waiting For", owner="Remote", next_check_in=None, links=[link])
            remote = make_card("remote", "Remote", "Waiting For", owner="Remote", next_check_in=None)
            coverage = make_coverage(now, homes=[])
            cfg = {"checks": {"card_worker_reconciliation": {"mcp_url": "fixture", "local_home": str(home)}}}
            state = {}
            deliveries = []

            def mcp(_url, _token, method, args, **kwargs):
                if method == "search_work":
                    return 200, {"coverage": coverage, "routing_homes": [{"home": str(home), "label": "local"}],
                                 "records": [local, remote], "total": 2,
                                 "workers": [], "worker_total": 0, "next_offset": None}
                self.assertEqual(method, "deliver_watchdog_finding")
                self.assertEqual(args["finding_key"], "waiting_no_checkin:remote")
                deliveries.append(args)
                if len(deliveries) == 1:
                    return 200, {"saved": False, "pending": True}
                return 200, {"saved": True, "home": "/srv/main"}

            first = wd.evaluate_once(cfg, state, now, mcp_fn=mcp)
            self.assertFalse(first["routed_findings"][0]["operator_delivery"]["sent"])
            (home / "ready").touch()
            remote["links"].append(link)
            second = wd.evaluate_once(cfg, state, now + 300, mcp_fn=mcp)
            third = wd.evaluate_once(cfg, state, now + 600, mcp_fn=mcp)
            attempts = (home / "attempts").read_text().splitlines()
            self.assertEqual(attempts, [attempts[0]] * 2)
            self.assertEqual(len(deliveries), 2)
            self.assertEqual(first["alerts_sent"] + second["alerts_sent"] + third["alerts_sent"], [])
            self.assertEqual({r["key"]: r["home"] for r in third["routed_findings"]}, {
                "waiting_no_checkin:local": str(home),
                "waiting_no_checkin:remote": "/srv/main",
            })
            self.assertTrue(all("receipt" not in r for r in third["routed_findings"]))
            self.assertIn("Owning home: local", (home / attempts[0]).read_text())
            self.assertIn("Card: Local https://tracker.example.invalid/browse/Local", (home / attempts[0]).read_text())

    def test_detects_native_gap_orphans_stalled_workers_hidden_requests_and_decisions(self):
        now = 1_796_084_000.0
        records = [
            make_card("c-native-gap", "WORK-1", "In Progress", owner="mate-a", synthetic=False,
                      workers=[make_worker("w-old", "t-old")],
                      links=[{"executionId": "w-old", "verification": "confirmed", "state": "historical"}]),
            make_card("c-owner-lookalike", "WORK-20", "In Progress", owner="Mate-A Backup", synthetic=False),
            make_card("c-uncovered-gap", "WORK-2", "In Progress", owner="mate-stale", synthetic=False),
            make_card("c-wait", "WORK-3", "Waiting For", waiting_for="Reviewer-1", next_action="Approve key"),
            make_card("c-review-dec", "WORK-4", "Ready for Review", open_decisions="D1"),
            make_card("c-ans-dec", "WORK-5", "Decision", answered_decisions="D1"),
            make_card("c-unavail-dec", "WORK-6", "In Progress", owner="mate-a", synthetic=False,
                      include_decision_props=False, workers=[make_worker("w-ok", "t-ok")],
                      links=[{"executionId": "w-ok", "verification": "confirmed", "state": "current"}]),
            make_card("c-unreadable", "WORK-7", "Decision", answered_decisions="D2", decisions_error="unreadable"),
            make_card("c-native-wait", "WORK-8", "In Progress", owner="mate-a", synthetic=False,
                      findings=[{"kind": "legitimate-wait-planned"}]),
        ]
        held = make_worker("w-held", "t-held", links=[{"cardId": "c-native-wait"}], activity="waiting",
                           last_state="blocked", cur_state="blocked", last_note="")
        held["source"]["current_state"]["detail"] = "Awaiting review"
        stalled = make_worker("w-paused", "t-paused", links=[{"cardId": "c-native-wait"}], last_state="started",
                              cur_state="unknown", last_note="", age_seconds=7200)
        stalled["source"]["backlog"] = {"hold_reason": "Waiting for CI"}
        workers = [
            make_worker("w-ok", "t-ok", links=[{"cardId": "c-unavail-dec"}]),
            make_worker("w-orphan", "t-orphan", refs=[{"pageId": "c-wait"}]),
            make_worker("w-independent", "t-independent"),
            {**make_worker("w-mate", "t-mate", cur_state="failed"), "kind": "secondmate"},
            {**make_worker("w-unknown", "t-unknown", home="/srv/home-b", activity="unknown")},
            held,
            stalled,
            make_worker("w-blocked", "t-blocked", links=[{"cardId": "c-wait"}], last_state="blocked", cur_state="blocked", last_note=""),
        ]
        fresh_worker = {"status": "fresh", "coverage": "complete", "observedAt": wd.iso_utc(now - 20)}
        for wid, last, current, observation in (
            ("w-exited", "failed", "unknown", fresh_worker),
            ("w-recovered", "done", "failed", fresh_worker),
            ("w-stale", "failed", "failed", {**fresh_worker, "status": "stale"}),
        ):
            workers.append({**make_worker(wid, wid, activity="inactive", last_state=last, cur_state=current),
                            "observation": observation})
        records.append(make_card("c-unknown-runtime", "WORK-9", "In Progress", owner="mate-b", synthetic=False))
        cov = make_coverage(now, homes=[
            {"source": {"home": "/srv/home-b", "label": "mate-b"}, "observation": {"status": "fresh", "coverage": "complete", "observedAt": wd.iso_utc(now - 20)}},
            {"source": {"home": "/srv/home-a", "label": "mate-a"}, "observation": {"status": "fresh", "coverage": "complete", "observedAt": wd.iso_utc(now - 20)}},
            {"source": {"home": "/srv/home-stale", "label": "mate-stale"}, "observation": {"status": "stale", "coverage": "unknown", "observedAt": wd.iso_utc(now - 900)}},
        ])

        cfg = {
            "mcp_url": "http://127.0.0.1:5297/mcp",
            "hidden_request_actors": ["Reviewer-1"],
            "owner_home_map": {"mate-a": "/srv/home-a", "mate-stale": "/srv/home-stale"},
        }
        res = wd.check_card_worker_reconciliation(cfg, now, mcp_fn=lambda *a, **k: (200, {"coverage": cov, "records": records, "total": len(records), "workers": workers, "worker_total": len(workers), "next_offset": None}), token_fn=lambda _: "tok")
        fail_keys = {f["key"] for f in res if f["status"] == "fail"}
        unknown_keys = {f["key"] for f in res if f["status"] == "unknown"}
        self.assertEqual(fail_keys, {
            "card_gap:c-native-gap",
            "card_gap:c-unknown-runtime",
            "hidden_request_wait:c-wait",
            "hidden_decision_question:c-review-dec",
            "answered_decision_stuck:c-ans-dec",
            "orphan_worker:w-orphan",
            "worker_blocked:w-blocked",
            "worker_failed:w-exited",
        })
        self.assertIn("card_reconciliation:coverage_gap_unknown", unknown_keys)
        self.assertIn("card_reconciliation:decisions_unavailable", unknown_keys)
        self.assertNotIn("card_gap:c-uncovered-gap", fail_keys)
        self.assertNotIn("card_gap:c-owner-lookalike", fail_keys)

    def test_hidden_actor_requires_an_exact_identity(self):
        actors = {"reviewer-1"}
        for value in ("Reviewer-1", "Actor: Reviewer-1"):
            self.assertTrue(wd._matches_hidden_actor(value, "", "", actors))
        for value in ("Reviewer-1 (backup)", "Actor: Reviewer-1: approve", "Event: Reviewer-1"):
            self.assertFalse(wd._matches_hidden_actor(value, "", "", actors))
        self.assertTrue(wd._matches_hidden_actor("display label", "Actor", "Reviewer-1", actors))
        self.assertFalse(wd._matches_hidden_actor("Reviewer-1", "Actor", "Someone else", actors))

    def test_incidents_resolve_independently_of_unavailable_evidence(self):
        now = 1_796_084_000.0
        records = [
            make_card("gap", "WORK-1", "In Progress", owner="unknown", synthetic=False),
            make_card("decision", "WORK-2", "Decision", decisions_error="unreadable"),
        ]
        cfg = {"checks": {"card_worker_reconciliation": {"mcp_url": "fixture"}}}
        check = "card_worker_reconciliation"
        keep = {"card_gap:gap", "answered_decision_stuck:decision"}
        clear = {"card_gap:other", "answered_decision_stuck:other", "orphan_worker:resolved"}
        state = {"incidents": {key: {"check": check} for key in keep | clear}}
        wd.evaluate_once(cfg, state, now, mcp_fn=lambda *a, **k: (200, {
            "coverage": make_coverage(now), "records": records, "total": len(records),
            "workers": [], "worker_total": 0, "next_offset": None,
        }))
        self.assertEqual(set(state["incidents"]), keep)

    def test_worker_incidents_survive_only_affected_coverage_loss(self):
        now = 1_796_084_000.0
        check = "card_worker_reconciliation"
        healthy = {"status": "fresh", "coverage": "complete", "observedAt": wd.iso_utc(now)}
        stale_id = '["/stale","task","1"]'
        unknown_id = '["/healthy","unknown","1"]'
        missing_id = '["/stale","missing","1"]'
        clean_id = '["/healthy","clean","1"]'
        orphan_id = '["/healthy","orphan","1"]'
        workers = [
            make_worker(stale_id, "task", home="/stale"),
            make_worker(unknown_id, "unknown", home="/healthy", activity="unknown"),
            make_worker(clean_id, "clean", home="/healthy"),
        ]
        cov = make_coverage(now, homes=[
            {"source": {"home": "/healthy"}, "observation": healthy, "orphanIds": ["orphan"]},
            {"source": {"home": "/other"}, "observation": healthy},
            {"source": {"home": "/stale"}, "observation": {**healthy, "status": "stale"}},
        ])
        cfg = {"checks": {check: {"mcp_url": "fixture"}}}
        kinds = ("worker_blocked", "worker_failed", "worker_stalled", "orphan_worker")
        keep = {f"{kind}:{wid}" for kind in kinds for wid in (stale_id, unknown_id, missing_id, orphan_id)}
        clear = {f"{kind}:{wid}" for kind in kinds for wid in (
            clean_id, '["/healthy","missing","1"]', '["/other","orphan","1"]')}
        state = {"incidents": {key: {"check": check} for key in keep | clear}}
        wd.evaluate_once(cfg, state, now, mcp_fn=lambda *a, **k: (200, {
            "coverage": cov, "records": [], "total": 0, "workers": workers,
            "worker_total": len(workers), "next_offset": None,
        }))
        self.assertEqual(set(state["incidents"]), keep)

    def test_card_findings_route_without_paging_even_after_persistence(self):
        now = 1_796_084_000.0
        cov = make_coverage(now)
        records = [
            make_card("c-noci", "WORK-20", "Waiting For", next_check_in=None, waiting_for="Event: CI"),
            make_card("c-okci", "WORK-21", "Waiting For", next_check_in="2026-12-05", waiting_for="Actor: Reviewer-1"),
        ]
        cfg = {
            "persistence_seconds": 900,
            "alert": {"command": ["page"], "fallback_command": ["fallback"]},
            "checks": {
                "card_worker_reconciliation": {
                    "enabled": True,
                    "mcp_url": "http://127.0.0.1:5297/mcp",
                    "hidden_request_actors": ["Reviewer-1"],
                }
            },
        }
        state = {}

        deliveries = []

        def evaluate(at, **kwargs):
            def mcp(url, token, method, arguments, **options):
                if method == "deliver_watchdog_finding":
                    deliveries.append(arguments)
                    return 200, {"saved": True, "home": "/srv/main"}
                return 200, {"coverage": cov, "records": records, "total": len(records),
                             "workers": [], "worker_total": 0, "next_offset": None}

            return wd.evaluate_once(cfg, state, at, mcp_fn=mcp, token_fn=lambda _: "tok", **kwargs)

        cfg["alert"]["operator_command"] = ["operator"]
        with patch.object(wd, "run_cmd", return_value=(0, "", "")) as command:
            evaluate(now - 1, dry_run_alert=True)
            self.assertEqual(deliveries, [])
            result = evaluate(now)
            self.assertEqual(result["alerts_sent"], [])
            self.assertEqual(
                {entry["key"]: entry["first_seen"] for entry in result["routed_findings"]},
                {key: wd.iso_utc(now - 1) for key in ("waiting_no_checkin:c-noci", "hidden_request_wait:c-okci")},
            )
            self.assertTrue(all(entry["operator_delivery"]["sent"] for entry in result["routed_findings"]))
            evaluate(now + 1200)
            self.assertEqual(len(deliveries), 2)
            resolved = records.copy()
            records.clear()
            evaluate(now + 1201)
            records.extend(resolved)
            evaluate(now + 1202)
            self.assertEqual(len(deliveries), 4)
            self.assertEqual(
                {d["finding_key"]: d["first_seen_at"] for d in deliveries[2:]},
                {d["finding_key"]: now + 1202 for d in deliveries[:2]},
            )
            command.assert_not_called()

    def test_waiting_for_checkin_distinguishes_missing_overdue_and_future(self):
        after_nine_et = wd.parse_iso("2026-12-10T14:30:00Z")
        before_nine_et = wd.parse_iso("2026-12-10T14:00:00Z")
        records = [
            make_card("c-missing", "WORK-30", "Waiting For", owner="mate-a", next_check_in=None),
            make_card("c-overdue-date", "WORK-31", "Waiting For", owner="mate-a", next_check_in="2026-12-10"),
            make_card("c-overdue-ts", "WORK-32", "Waiting For", owner="mate-a", next_check_in="2026-12-10T12:00:00Z"),
            make_card("c-future-date", "WORK-33", "Waiting For", owner="mate-a", next_check_in="2026-12-11"),
            make_card("c-future-ts", "WORK-34", "Waiting For", owner="mate-a", next_check_in="2026-12-10T16:00:00Z"),
            make_card("c-cp-missing", "WORK-35", "Waiting For", owner="", next_check_in=None,
                      checkpoint={"state": "missing", "at": None}),
            make_card("c-cp-overdue-date", "WORK-36", "Waiting For", owner="mate-a", next_check_in="2026-12-10",
                      checkpoint={"state": "overdue", "at": "2026-12-10"}),
            make_card("c-cp-overdue-ts", "WORK-37", "Waiting For", owner="mate-a", next_check_in="2026-12-10T11:30:00Z",
                      checkpoint={"state": "overdue", "at": "2026-12-10T11:30:00Z"}),
            make_card("c-cp-upcoming", "WORK-38", "Waiting For", owner="mate-a", next_check_in="2026-12-11",
                      checkpoint={"state": "upcoming", "at": "2026-12-11"}),
        ]
        cfg = {"mcp_url": "http://127.0.0.1:5297/mcp"}

        def run_at(at: float, card_records: list[dict]) -> dict[str, dict]:
            cov = make_coverage(at)
            res = wd.check_card_worker_reconciliation(
                cfg,
                at,
                mcp_fn=lambda *a, **k: (200, {
                    "coverage": cov, "records": card_records, "total": len(card_records),
                    "workers": [], "worker_total": 0, "next_offset": None,
                }),
                token_fn=lambda _: "tok",
            )
            return {f["key"]: f for f in res if f["status"] != "ok"}

        findings = run_at(after_nine_et, records)
        self.assertEqual(set(findings), {
            "waiting_no_checkin:c-missing",
            "waiting_checkin_overdue:c-overdue-date",
            "waiting_checkin_overdue:c-overdue-ts",
            "waiting_no_checkin:c-cp-missing",
            "waiting_checkin_overdue:c-cp-overdue-date",
            "waiting_checkin_overdue:c-cp-overdue-ts",
        })
        self.assertEqual(findings["waiting_no_checkin:c-missing"]["status"], "warn")
        self.assertEqual(
            findings["waiting_no_checkin:c-missing"]["summary"],
            "Waiting For with no check-in date: WORK-30 (mate-a)",
        )
        self.assertEqual(
            findings["waiting_no_checkin:c-cp-missing"]["summary"],
            "Waiting For with no check-in date: WORK-35 (unowned)",
        )
        self.assertEqual(findings["waiting_checkin_overdue:c-overdue-date"]["status"], "warn")
        self.assertEqual(
            findings["waiting_checkin_overdue:c-overdue-date"]["summary"],
            "Waiting For check-in overdue: WORK-31 (mate-a), due 2026-12-10 9 AM ET",
        )
        self.assertEqual(
            findings["waiting_checkin_overdue:c-overdue-ts"]["summary"],
            "Waiting For check-in overdue: WORK-32 (mate-a), due 2026-12-10T12:00:00Z",
        )
        self.assertEqual(
            findings["waiting_checkin_overdue:c-cp-overdue-date"]["summary"],
            "Waiting For check-in overdue: WORK-36 (mate-a), due 2026-12-10 9 AM ET",
        )
        self.assertEqual(
            findings["waiting_checkin_overdue:c-cp-overdue-ts"]["summary"],
            "Waiting For check-in overdue: WORK-37 (mate-a), due 2026-12-10T11:30:00Z",
        )

        morning_findings = run_at(
            before_nine_et,
            [make_card("c-today", "WORK-39", "Waiting For", owner="mate-a", next_check_in="2026-12-10")],
        )
        self.assertEqual(morning_findings, {})

        summer_findings = run_at(
            wd.parse_iso("2026-07-10T13:30:00Z"),
            [make_card("c-today", "WORK-39", "Waiting For", owner="mate-a", next_check_in="2026-07-10")],
        )
        self.assertEqual(
            summer_findings["waiting_checkin_overdue:c-today"]["summary"],
            "Waiting For check-in overdue: WORK-39 (mate-a), due 2026-07-10 9 AM ET",
        )

    def test_overdue_checkin_routes_and_preserves_like_missing_checkin(self):
        now = wd.parse_iso("2026-12-10T15:00:00Z")
        worker_link = {"verification": "confirmed", "state": "current", "identity": {"fm_home": "/srv/home-linked"}}
        overdue_card = make_card(
            "c-over", "WORK-40", "Waiting For", owner="Team A", next_check_in="2026-12-10", links=[worker_link],
            checkpoint={"state": "overdue", "at": "2026-12-10"},
        )
        missing_card = make_card("c-miss", "WORK-41", "Waiting For", owner="Team A", next_check_in=None)
        cfg = {
            "persistence_seconds": 900,
            "alert": {"command": ["page"]},
            "checks": {
                "card_worker_reconciliation": {
                    "enabled": True,
                    "mcp_url": "http://127.0.0.1:5297/mcp",
                    "owner_home_map": {"team a": "/srv/home-a"},
                }
            },
        }
        state: dict = {}
        deliveries: list[dict] = []
        current_records = [overdue_card, missing_card]
        search_status = {"code": 200}

        def mcp(_url, _token, method, arguments, **_kwargs):
            if method == "deliver_watchdog_finding":
                deliveries.append(arguments)
                return 200, {"saved": True, "home": "/srv/main"}
            if search_status["code"] != 200:
                return search_status["code"], {}
            return 200, {
                "coverage": make_coverage(now),
                "records": current_records,
                "total": len(current_records),
                "workers": [],
                "worker_total": 0,
                "next_offset": None,
            }

        with patch.object(wd, "run_cmd", return_value=(0, "", "")) as page_cmd:
            # Default checkin_grace_seconds (1800s): missing check-in delivers immediately; overdue waits for grace.
            res = wd.evaluate_once(cfg, state, now, mcp_fn=mcp, token_fn=lambda _: "tok")
            self.assertEqual(res["alerts_sent"], [])
            page_cmd.assert_not_called()
            self.assertEqual(
                {entry["key"]: entry.get("home") for entry in res["routed_findings"]},
                {"waiting_checkin_overdue:c-over": None, "waiting_no_checkin:c-miss": "/srv/main"},
            )
            self.assertEqual([d["finding_key"] for d in deliveries], ["waiting_no_checkin:c-miss"])

            # Still inside grace at +1799s: no overdue delivery yet.
            wd.evaluate_once(cfg, state, now + 1799, mcp_fn=mcp, token_fn=lambda _: "tok")
            self.assertEqual([d["finding_key"] for d in deliveries], ["waiting_no_checkin:c-miss"])

            # Grace expires at +1800s: overdue check-in delivers with original first_seen_at.
            res_after_grace = wd.evaluate_once(cfg, state, now + 1800, mcp_fn=mcp, token_fn=lambda _: "tok")
            self.assertEqual(
                {entry["key"]: entry["home"] for entry in res_after_grace["routed_findings"]},
                {"waiting_checkin_overdue:c-over": "/srv/main", "waiting_no_checkin:c-miss": "/srv/main"},
            )
            by_key = {d["finding_key"]: d for d in deliveries}
            self.assertEqual(by_key["waiting_checkin_overdue:c-over"]["first_seen_at"], now)
            self.assertEqual(by_key["waiting_checkin_overdue:c-over"]["owner"], "/srv/home-a")
            self.assertEqual(by_key["waiting_checkin_overdue:c-over"]["worker_homes"], ["/srv/home-linked"])
            body = by_key["waiting_checkin_overdue:c-over"]["body"]
            self.assertIn("due 2026-12-10 9 AM ET", body)
            self.assertIn("Evidence: url=https://tracker.example.invalid/browse/WORK-40 owner=Team A", body.splitlines())

            # Unreadable check-in preserves both overdue and missing incidents for the matching card, not others.
            state["incidents"]["waiting_checkin_overdue:c-other"] = {
                "check": "card_worker_reconciliation", "first_seen_at": now - 60, "alerted_at": None,
            }
            current_records = [
                make_card("c-over", "WORK-40", "Waiting For", owner="Team A", next_check_in="not-a-date"),
                make_card("c-miss", "WORK-41", "Waiting For", owner="Team A", next_check_in="not-a-date"),
            ]
            wd.evaluate_once(cfg, state, now + 1860, mcp_fn=mcp, token_fn=lambda _: "tok")
            self.assertEqual(
                set(state["incidents"]),
                {"waiting_checkin_overdue:c-over", "waiting_no_checkin:c-miss"},
            )

            # Search failure preserves waiting_checkin_overdue just like waiting_no_checkin.
            search_status["code"] = 503
            wd.evaluate_once(cfg, state, now + 1920, mcp_fn=mcp, token_fn=lambda _: "tok")
            self.assertIn("waiting_checkin_overdue:c-over", state["incidents"])
            self.assertIn("waiting_no_checkin:c-miss", state["incidents"])

    def test_datetime_checkin_due_at_moment_uses_grace_and_emits_single_incident(self):
        before_moment = wd.parse_iso("2026-12-10T14:30:00Z")  # 9:30 AM ET (past date-only 9 AM ET)
        at_moment = wd.parse_iso("2026-12-10T18:00:00Z")      # 1:00 PM ET
        after_moment = wd.parse_iso("2026-12-10T18:01:00Z")
        jira_time = "2026-12-10T13:00:00.000-0500"
        card_from_next_prop = make_card("c-dt-1", "WORK-50", "Waiting For", owner="Team A", next_check_in=jira_time)
        card_with_checkpoint = make_card("c-dt-2", "WORK-51", "Waiting For", owner="Team A", next_check_in=jira_time,
                                         checkpoint={"state": "upcoming", "at": jira_time})
        cfg = {
            "checks": {
                "card_worker_reconciliation": {
                    "enabled": True,
                    "mcp_url": "http://127.0.0.1:5297/mcp",
                    "checkin_grace_seconds": 1800,
                    "owner_home_map": {"team a": "/srv/home-a"},
                }
            },
        }
        deliveries: list[dict] = []
        records = [card_from_next_prop, card_with_checkpoint]

        def mcp(_url, _token, method, arguments, **_kwargs):
            if method == "deliver_watchdog_finding":
                deliveries.append(arguments)
                return 200, {"saved": True, "home": "/srv/main"}
            return 200, {
                "coverage": make_coverage(after_moment),
                "records": records,
                "total": len(records),
                "workers": [],
                "worker_total": 0,
                "next_offset": None,
            }

        state: dict = {}
        # Past 9 AM ET on 2026-12-10, but before 18:00Z: neither card is overdue.
        res_before = wd.evaluate_once(cfg, state, before_moment, mcp_fn=mcp, token_fn=lambda _: "tok")
        self.assertEqual(res_before["routed_findings"], [])
        self.assertEqual(deliveries, [])

        # Exactly at 18:00Z: not yet overdue (< now).
        res_at = wd.evaluate_once(cfg, state, at_moment, mcp_fn=mcp, token_fn=lambda _: "tok")
        self.assertEqual(res_at["routed_findings"], [])
        self.assertEqual(deliveries, [])

        # After 18:00Z: one overdue finding per card; still inside 1800s grace.
        card_with_checkpoint["card"]["checkpoint"]["state"] = "overdue"
        res_after = wd.evaluate_once(cfg, state, after_moment, mcp_fn=mcp, token_fn=lambda _: "tok")
        self.assertEqual(
            [entry["key"] for entry in res_after["routed_findings"]],
            ["waiting_checkin_overdue:c-dt-1", "waiting_checkin_overdue:c-dt-2"],
        )
        self.assertEqual(deliveries, [])

        # Still inside grace at +1799s.
        wd.evaluate_once(cfg, state, after_moment + 1799, mcp_fn=mcp, token_fn=lambda _: "tok")
        self.assertEqual(deliveries, [])

        # After grace (+1800s): exactly one delivery per card (no duplicate date/time note).
        wd.evaluate_once(cfg, state, after_moment + 1800, mcp_fn=mcp, token_fn=lambda _: "tok")
        self.assertEqual(
            [d["finding_key"] for d in deliveries],
            ["waiting_checkin_overdue:c-dt-1", "waiting_checkin_overdue:c-dt-2"],
        )
        for delivery in deliveries:
            self.assertIn(f"due {jira_time}", delivery["body"])

    def test_acceptance_6_no_false_alerts_on_idle_long_running_waiting_or_unknown(self):
        now = 1_796_084_000.0
        claim = {"cardId": "long1", "executionId": "w-long", "verification": "confirmed", "state": "current"}
        worker = make_worker("w-long", "t-long", links=[claim], activity="waiting", last_state="paused",
                             cur_state="unknown", last_note="waiting for build until 01:00Z", age_seconds=1800)
        records = [
            make_card("idle1", "WORK-10", "Backlog", open_decisions="D1"),
            make_card("idle2", "WORK-11", "To Do"),
            make_card("idle3", "WORK-12", "Queued"),
            make_card("long1", "WORK-13", "In Progress", synthetic=False, workers=[worker], links=[claim],
                      findings=[{"kind": "legitimate-wait-planned"}]),
            make_card("wait1", "WORK-14", "Waiting For", waiting_for=None, findings=[{"kind": "legitimate-wait-planned"}]),
            make_card("unk1", "WORK-15", "In Progress", findings=[{"kind": "unknown-stale-source"}]),
        ]
        workers = [worker]
        cov = make_coverage(now)
        res = wd.check_card_worker_reconciliation(
            {"mcp_url": "http://127.0.0.1:5297/mcp", "hidden_request_actors": ["Reviewer-1"]},
            now,
            mcp_fn=lambda *a, **k: (200, {"coverage": cov, "records": records, "total": len(records), "workers": workers, "worker_total": len(workers), "next_offset": None}),
            token_fn=lambda _: "tok",
        )
        self.assertFalse(any(f["status"] == "fail" for f in res), res)

    def test_pagination_reconciles_both_streams_across_offsets(self):
        card = make_card("c1", "WORK-1", "Queued")
        workers = [make_worker("w1", "t1"), make_worker("w2", "t2")]
        first = {"total": 1, "worker_total": 2, "records": [card], "workers": workers[:1], "next_offset": 1}
        last = {**first, "records": [], "workers": workers[1:], "next_offset": None}

        def paginate(*pages):
            return wd._paginate_search_work(
                "mcp", None, {"limit": 1}, mcp_fn=lambda url, token, tool, args, **kw: (200, pages[args["offset"]]),
            )

        first["coverage"] = make_coverage(100)
        last["coverage"] = make_coverage(101)
        first["coverage"]["homes"][0]["orphanIds"] = ["first"]
        last["coverage"]["homes"][0]["orphanIds"] = ["second"]
        result = paginate(first, last)
        self.assertEqual(result["coverage"]["homes"][0]["orphanIds"], ["first", "second"])
        self.assertTrue(result["complete"])
        self.assertEqual(result["records"], [card])
        self.assertEqual(result["workers"], workers)
        for bad in ({**last, "workers": workers[:1]}, {**last, "worker_total": 1}, {**last, "records": [card]}):
            with self.subTest(bad=bad):
                self.assertFalse(paginate(first, bad)["complete"])

    def test_incomplete_pagination_returns_unknown(self):
        now = 1_796_084_000.0
        cov = make_coverage(now)
        res = wd.check_card_worker_reconciliation(
            {"mcp_url": "http://127.0.0.1:5297/mcp", "max_pages": 1},
            now,
            mcp_fn=lambda *a, **k: (200, {"coverage": cov, "records": [], "total": 0, "workers": [], "worker_total": 0, "next_offset": 50}),
            token_fn=lambda _: "tok",
        )
        self.assertEqual([f["status"] for f in res], ["unknown"])


class CiProviderCapacityTests(unittest.TestCase):
    def test_quota_semantics_and_slot_aware_ci_pool(self):
        now = 1_796_084_000.0
        hosts_single = json.dumps({"Items": [
            {"kind": {"S": "host"}, "sk": {"S": "h1"}, "seen": {"N": str(int(now - 20))}, "sizes": {"L": [{"S": "plain"}, {"S": "heavy"}]}},
        ]})
        quota_ok = json.dumps({"providers": [
            {"provider": "claude", "state": {"status": "unavailable"}, "quotaSemantics": {"status": "unknown", "effectiveAvailability": []}},
            {"provider": "codex", "state": {"status": "fresh", "stale": False}, "quotaSemantics": {"effectiveAvailability": [{"scope": "all_models", "status": "known", "effectivePercentRemaining": 77}]}},
        ]})
        quota_empty = json.dumps({"providers": [
            {"provider": "cursor", "notSetUp": True, "state": {"status": "fresh"}, "windows": []},
            {"provider": "codex", "state": {"status": "fresh", "stale": False}, "quotaSemantics": {"effectiveAvailability": [{"scope": "all_models", "status": "known", "effectivePercentRemaining": 0}]}},
        ]})

        queued_with_idle = json.dumps({"Items": [
            {"kind": {"S": "request"}, "sk": {"S": "req-1"}, "state": {"S": "QUEUED"}, "size": {"S": "plain"}, "repo": {"S": "org/repo"}, "job": {"S": "unit"}, "created": {"N": str(int(now - 240))}},
        ]})
        queued_while_host_busy = json.dumps({"Items": [
            {"kind": {"S": "router"}, "owner": {"S": "h1"}, "state": {"S": "REGISTERED"}},
            {"kind": {"S": "request"}, "sk": {"S": "req-2"}, "state": {"S": "QUEUED"}, "size": {"S": "plain"}, "repo": {"S": "org/repo"}, "job": {"S": "unit"}, "created": {"N": str(int(now - 240))}},
        ]})
        queued_incompatible = json.dumps({"Items": [
            {"kind": {"S": "request"}, "sk": {"S": "req-3"}, "state": {"S": "QUEUED"}, "size": {"S": "gpu"}, "repo": {"S": "org/repo"}, "job": {"S": "gpu"}, "created": {"N": str(int(now - 240))}},
        ]})

        cfg = {"quota_command": ["quota"], "ci_pool_hosts_command": ["hosts"], "ci_pool_active_command": ["active"], "ci_queue_stall_seconds": 180}

        res_idle = wd.check_ci_provider_capacity(cfg, now, cmd_fn=lambda cmd, timeout=20: (0, quota_ok if cmd == ["quota"] else hosts_single if cmd == ["hosts"] else queued_with_idle, ""))
        self.assertTrue(any(f["key"] == "ci_capacity:jobs_waiting" and f["status"] == "warn" and "queued_with_idle=1" in f["evidence"] for f in res_idle))

        res_busy = wd.check_ci_provider_capacity(cfg, now, cmd_fn=lambda cmd, timeout=20: (0, quota_ok if cmd == ["quota"] else hosts_single if cmd == ["hosts"] else queued_while_host_busy, ""))
        self.assertFalse(any(f["status"] in ("fail", "warn") for f in res_busy))

        res_incompat = wd.check_ci_provider_capacity(cfg, now, cmd_fn=lambda cmd, timeout=20: (0, quota_ok if cmd == ["quota"] else hosts_single if cmd == ["hosts"] else queued_incompatible, ""))
        self.assertTrue(any(f["key"] == "ci_capacity:jobs_waiting" and f["status"] == "warn" and "no_eligible_hosts=1" in f["evidence"] for f in res_incompat))

        res_empty = wd.check_ci_provider_capacity(cfg, now, cmd_fn=lambda cmd, timeout=20: (0, quota_empty if cmd == ["quota"] else hosts_single if cmd == ["hosts"] else json.dumps({"Items": []}), ""))
        self.assertEqual([(f["key"], f["status"]) for f in res_empty if f["key"] == "ci_provider:quota"],
                         [("ci_provider:quota", "fail")])
        quota_stale = quota_empty.replace('"fresh"', '"stale"')
        result = wd.check_ci_provider_capacity(
            {"quota_command": ["quota"], "quota_providers": ["claude", "codex"]}, now,
            cmd_fn=lambda cmd, timeout=20: (0, quota_stale, ""),
        )
        self.assertEqual(result[0]["status"], "unknown")
        self.assertIn("exhausted=[], unknown=['claude', 'codex']", result[0]["summary"])
        result = wd.check_ci_provider_capacity(
            {"quota_command": ["quota"], "quota_providers": ["cursor", "codex"]}, now,
            cmd_fn=lambda cmd, timeout=20: (0, quota_empty, ""),
        )
        self.assertEqual((result[0]["key"], result[0]["status"]), ("ci_provider:quota", "unknown"))

    def test_empty_sizes_host_counts_as_possibly_eligible(self):
        now = 1_796_084_000.0
        cfg = {"ci_pool_hosts_command": ["hosts"], "ci_pool_active_command": ["active"], "ci_queue_stall_seconds": 180}
        hosts_empty_sizes = json.dumps({"Items": [
            {"kind": {"S": "host"}, "sk": {"S": "h1"}, "seen": {"N": str(int(now - 20))}, "sizes": {"L": []}},
        ]})
        hosts_no_sizes_attr = json.dumps({"Items": [
            {"kind": {"S": "host"}, "sk": {"S": "h1"}, "seen": {"N": str(int(now - 20))}},
        ]})
        busy_active = json.dumps({"Items": [
            {"kind": {"S": "router"}, "owner": {"S": "h1"}, "state": {"S": "REGISTERED"}},
            {"kind": {"S": "request"}, "sk": {"S": "req-1"}, "state": {"S": "QUEUED"}, "size": {"S": "large"}, "repo": {"S": "org/repo"}, "job": {"S": "build"}, "created": {"N": str(int(now - 1200))}},
        ]})
        idle_active = json.dumps({"Items": [
            {"kind": {"S": "request"}, "sk": {"S": "req-2"}, "state": {"S": "QUEUED"}, "size": {"S": "large"}, "repo": {"S": "org/repo"}, "job": {"S": "build"}, "created": {"N": str(int(now - 1200))}},
        ]})

        for hosts_payload in (hosts_empty_sizes, hosts_no_sizes_attr):
            res_busy = wd.check_ci_provider_capacity(cfg, now, cmd_fn=lambda cmd, timeout=20, h=hosts_payload: (0, h if cmd == ["hosts"] else busy_active, ""))
            self.assertEqual([(f["key"], f["status"]) for f in res_busy], [("ci_capacity:pool", "ok")])

            res_idle = wd.check_ci_provider_capacity(cfg, now, cmd_fn=lambda cmd, timeout=20, h=hosts_payload: (0, h if cmd == ["hosts"] else idle_active, ""))
            self.assertEqual([(f["key"], f["status"]) for f in res_idle], [("ci_capacity:pool", "ok")])

    def test_many_waiting_jobs_route_as_single_finding_with_zero_pages(self):
        now = 1_796_084_000.0
        current = {"at": now, "live": True}
        items = []
        for i in range(8):
            items.append({
                "kind": {"S": "request"}, "sk": {"S": f"req-idle-{i}"}, "state": {"S": "QUEUED"},
                "size": {"S": "plain"}, "repo": {"S": "org/repo"}, "job": {"S": f"j{i}"}, "created": {"N": str(int(now - 600))},
            })
        for i in range(2):
            items.append({
                "kind": {"S": "request"}, "sk": {"S": f"req-gpu-{i}"}, "state": {"S": "QUEUED"},
                "size": {"S": "gpu"}, "repo": {"S": "org/repo"}, "job": {"S": f"g{i}"}, "created": {"N": str(int(now - 600))},
            })
        items.append({
            "kind": {"S": "request"}, "sk": {"S": "req-lease"}, "state": {"S": "CLAIMED"},
            "size": {"S": "plain"}, "repo": {"S": "org/repo"}, "job": {"S": "lease"}, "claim_until": {"N": str(int(now - 300))},
        })
        active_payload = json.dumps({"Items": items})

        cfg = {
            "persistence_seconds": 900,
            "alert": {"command": ["page"]},
            "checks": {
                "ci_provider_capacity": {
                    "ci_pool_hosts_command": ["hosts"],
                    "ci_pool_active_command": ["active"],
                    "ci_queue_stall_seconds": 180,
                },
                "card_worker_reconciliation": {"mcp_url": "http://reconciliation/mcp"},
            },
        }
        deliveries = []

        def fake_cmd(cmd, timeout=20, stdin_text=None):
            if cmd == ["hosts"]:
                if not current["live"]:
                    return 0, json.dumps({"Items": []}), ""
                return 0, json.dumps({"Items": [
                    {"kind": {"S": "host"}, "sk": {"S": "h1"}, "seen": {"N": str(int(current["at"] - 10))}, "sizes": {"L": [{"S": "plain"}]}},
                ]}), ""
            if cmd == ["active"]:
                return 0, active_payload, ""
            raise AssertionError(cmd)

        def fake_mcp(url, token, method, arguments, *, caller=None, timeout=20):
            if method == "deliver_watchdog_finding":
                deliveries.append(arguments)
                return 200, {"saved": True, "home": "/srv/coordinator"}
            return 200, {"coverage": make_coverage(current["at"]), "records": [], "total": 0, "workers": [], "worker_total": 0, "next_offset": None}

        state = {}
        with patch.object(wd, "run_cmd", return_value=(0, "", "")) as page_cmd:
            first = wd.evaluate_once(cfg, state, now, cmd_fn=fake_cmd, mcp_fn=fake_mcp, token_fn=lambda _: "tok")
            current["at"] = now + 1200
            current["live"] = False
            second = wd.evaluate_once(cfg, state, current["at"], cmd_fn=fake_cmd, mcp_fn=fake_mcp, token_fn=lambda _: "tok")
            current["at"] = now + 1201
            current["live"] = True
            third = wd.evaluate_once(cfg, state, current["at"], cmd_fn=fake_cmd, mcp_fn=fake_mcp, token_fn=lambda _: "tok")

        self.assertEqual(page_cmd.call_count, 0)
        self.assertEqual(first["alerts_sent"], [])
        self.assertEqual(second["alerts_sent"], [])
        self.assertEqual([f["key"] for f in first["routed_findings"]], ["ci_capacity:jobs_waiting"])
        self.assertEqual([f["key"] for f in second["routed_findings"]], ["ci_capacity:jobs_waiting"])
        self.assertEqual(first["routed_findings"][0]["first_seen"], second["routed_findings"][0]["first_seen"])
        self.assertEqual(second["routed_findings"], third["routed_findings"])
        self.assertEqual(len(deliveries), 1)
        self.assertEqual(deliveries[0]["finding_key"], "ci_capacity:jobs_waiting")
        self.assertNotIn("owner", deliveries[0])
        self.assertIn("queued_with_idle=8", deliveries[0]["body"])
        self.assertIn("no_eligible_hosts=2", deliveries[0]["body"])
        self.assertIn("stuck_lease=1", deliveries[0]["body"])
        self.assertIn("...", deliveries[0]["body"])

    def test_pool_down_pages_only_after_persistence_and_failed_recovery(self):
        now = 1_796_084_000.0
        waiting_active = json.dumps({"Items": [
            {"kind": {"S": "request"}, "sk": {"S": "req-1"}, "state": {"S": "QUEUED"}, "size": {"S": "plain"}, "repo": {"S": "org/repo"}, "job": {"S": "unit"}, "created": {"N": str(int(now - 300))}},
        ]})
        empty_hosts = json.dumps({"Items": []})

        def run_case(*, recovery_succeeds: bool, queue_clears=False, budget_exhausted=False, quota_empty=False, recovery_elapsed=0):
            pool = {"live": False, "at": now}
            recoveries_run = []
            elapsed = 0
            inbox_bodies = []

            def fake_cmd(cmd, timeout=20, stdin_text=None):
                nonlocal elapsed
                if cmd == ["hosts"]:
                    live_hosts = json.dumps({"Items": [
                        {"kind": {"S": "host"}, "sk": {"S": "h1"}, "seen": {"N": str(int(pool["at"] - 10))}, "sizes": {"L": [{"S": "plain"}]}},
                    ]})
                    return 0, (live_hosts if pool["live"] else empty_hosts), ""
                if cmd == ["active"]:
                    if recoveries_run and queue_clears:
                        return 0, json.dumps({"Items": []}), ""
                    if budget_exhausted and len(recoveries_run) == 2 and pool["at"] == now + 900:
                        raise wd.PassBudgetExhausted
                    return 0, waiting_active, ""
                if cmd == ["quota"]:
                    return 0, json.dumps({"providers": [{
                        "provider": "codex", "state": {"status": "fresh", "stale": False},
                        "quotaSemantics": {"effectiveAvailability": [
                            {"scope": "all_models", "status": "known", "effectivePercentRemaining": 0},
                        ]},
                    }]}), ""
                if cmd == ["recover-pool"]:
                    recoveries_run.append(cmd)
                    if recovery_succeeds:
                        pool["live"] = True
                    elapsed += recovery_elapsed
                    return 0, "", ""
                raise AssertionError(cmd)

            def fake_mcp(url, token, method, arguments, *, caller=None, timeout=20):
                if method == "deliver_watchdog_finding":
                    inbox_bodies.append(arguments["body"])
                    return 200, {"saved": True, "home": "/srv/coordinator"}
                return 200, {"coverage": make_coverage(pool["at"]), "records": [], "total": 0, "workers": [], "worker_total": 0, "next_offset": None}

            cfg = {
                "persistence_seconds": 900,
                "alert": {"command": ["page"]},
                "checks": {
                    "ci_provider_capacity": {
                        "ci_pool_hosts_command": ["hosts"],
                        "ci_pool_active_command": ["active"],
                        "ci_queue_stall_seconds": 180,
                        "recovery_commands": [["recover-pool"]],
                        "recovery_cooldown_seconds": 300,
                    },
                },
            }
            if quota_empty:
                cfg["checks"]["ci_provider_capacity"]["quota_command"] = ["quota"]
                cfg["checks"]["card_worker_reconciliation"] = {"mcp_url": "http://reconciliation/mcp"}
            state = {}
            probe_args = {"cmd_fn": fake_cmd, "mcp_fn": fake_mcp, "token_fn": lambda _: "tok"}
            with patch.object(wd, "run_cmd", return_value=(0, "", "")) as page_cmd, patch.object(wd.time, "monotonic", side_effect=lambda: elapsed):
                res0 = wd.evaluate_once(cfg, state, now, **probe_args)
                pool["at"] = now + 900
                res900 = wd.evaluate_once(cfg, state, pool["at"], **probe_args)
                pool["at"] = now + 901
                res901 = wd.evaluate_once(cfg, state, pool["at"], **probe_args)
            if quota_empty:
                self.assertEqual(len(inbox_bodies), 1)
                self.assertNotIn("Recovery:", inbox_bodies[0])
                page_bodies = [call.kwargs["stdin_text"] for call in page_cmd.call_args_list]
                quota_body = next(body for body in page_bodies if "Key: ci_provider:quota" in body)
                self.assertNotIn("Recovery:", quota_body)
                if not recovery_succeeds:
                    pool_body = next(body for body in page_bodies if "Key: ci_capacity:pool_down" in body)
                    self.assertIn("recover-pool -> exit 0 (verified_recovered=False)", pool_body)
            return res0, res900, res901, page_cmd.call_count, recoveries_run

        rec_res0, rec_res900, _, rec_pages, rec_runs = run_case(recovery_succeeds=True)
        self.assertEqual(rec_runs, [["recover-pool"]])
        self.assertTrue(rec_res0["recoveries"]["ci_provider_capacity"]["verified_recovered"])
        self.assertEqual(rec_res0["alerts_sent"], [])
        self.assertEqual(rec_res900["alerts_sent"], [])
        self.assertEqual(rec_pages, 0)
        self.assertEqual([f["key"] for f in rec_res0["routed_findings"]], ["ci_capacity:jobs_waiting"])

        fail_res0, fail_res900, fail_res901, fail_pages, fail_runs = run_case(recovery_succeeds=False)
        self.assertGreaterEqual(len(fail_runs), 1)
        self.assertFalse(fail_res0["recoveries"]["ci_provider_capacity"]["verified_recovered"])
        self.assertEqual(fail_res0["alerts_sent"], [])
        self.assertEqual([a["key"] for a in fail_res900["alerts_sent"]], ["ci_capacity:pool_down"])
        self.assertEqual(fail_res901["alerts_sent"], [])
        self.assertEqual(fail_pages, 1)

        cleared, _, _, cleared_pages, _ = run_case(recovery_succeeds=False, queue_clears=True)
        self.assertFalse(cleared["recoveries"]["ci_provider_capacity"]["verified_recovered"])
        self.assertEqual(cleared_pages, 0)

        _, inconclusive, confirmed, _, _ = run_case(recovery_succeeds=False, budget_exhausted=True)
        self.assertIsNone(inconclusive["recoveries"]["ci_provider_capacity"]["verified_recovered"])
        self.assertEqual(inconclusive["alerts_sent"], [])
        self.assertEqual([a["key"] for a in confirmed["alerts_sent"]], ["ci_capacity:pool_down"])

        restored, _, _, quota_pages, _ = run_case(recovery_succeeds=True, quota_empty=True)
        self.assertTrue(restored["recoveries"]["ci_provider_capacity"]["verified_recovered"])
        self.assertEqual(quota_pages, 1)
        run_case(recovery_succeeds=False, quota_empty=True)

        stale, _, _, _, _ = run_case(recovery_succeeds=True, recovery_elapsed=121)
        self.assertFalse(stale["recoveries"]["ci_provider_capacity"]["verified_recovered"])
        self.assertIn("ci_capacity:pool_down", [f["key"] for f in stale["findings"]])

    def test_quota_exhaustion_paging_unchanged(self):
        now = 1_796_084_000.0
        quota_empty = json.dumps({"providers": [
            {"provider": "codex", "state": {"status": "fresh", "stale": False}, "quotaSemantics": {"effectiveAvailability": [{"scope": "all_models", "status": "known", "effectivePercentRemaining": 0}]}},
        ]})

        def fake_cmd(cmd, timeout=20, stdin_text=None):
            if cmd == ["quota"]:
                return 0, quota_empty, ""
            raise AssertionError(cmd)

        cfg = {
            "persistence_seconds": 900,
            "alert": {"command": ["page"]},
            "checks": {"ci_provider_capacity": {"quota_command": ["quota"]}},
        }
        state = {}
        with patch.object(wd, "run_cmd", return_value=(0, "", "")) as page_cmd:
            res0 = wd.evaluate_once(cfg, state, now, cmd_fn=fake_cmd)
            res900 = wd.evaluate_once(cfg, state, now + 900, cmd_fn=fake_cmd)
            res901 = wd.evaluate_once(cfg, state, now + 901, cmd_fn=fake_cmd)

        self.assertEqual(res0["alerts_sent"], [])
        self.assertEqual([a["key"] for a in res900["alerts_sent"]], ["ci_provider:quota"])
        self.assertEqual(res901["alerts_sent"], [])
        self.assertEqual(page_cmd.call_count, 1)


class RecoveryPersistenceDedupAndHeartbeatTests(unittest.TestCase):
    def test_recovery_requires_affirmative_ok_and_dry_run_preserves_state(self):
        now = 1_796_084_000.0
        mode = {"bridge": "broken"}
        restarts = []

        def fake_http(url, *, method="GET", headers=None, body=None, timeout=15.0):
            if mode["bridge"] == "broken":
                return 503, {}
            if url.endswith("/api/ask/requests") and method == "POST":
                return 200, {"ok": True, "data": {"request_id": "r1", "conversation_id": "c1"}}
            if "/api/ask/requests?synthetic_id=" in url and method == "GET":
                return 200, {"ok": True, "data": [{"request_id": "r1", "status": "delivered", "error": None, "puller_delivered_at": wd.iso_utc(now)}]}
            if "/api/ask/bridge?" in url and method == "DELETE":
                return 200, {"ok": True, "data": {"removed": True}}
            if url.endswith("/api/ask/bridge/health"):
                if mode["bridge"] == "unknown_health":
                    return 503, {}
                return 200, {"ok": True, "data": {"started_at": wd.iso_utc(now - 600), "last_poll_at": wd.iso_utc(now - 10), "last_puller_version": "6.0.1"}}
            raise AssertionError(url)

        def fake_cmd(cmd, timeout=20.0, stdin_text=None):
            restarts.append(cmd)
            if cmd == ["recover-puller"]:
                mode["bridge"] = "unknown_health"
            elif cmd == ["recover-bridge"]:
                mode["bridge"] = "ok"
            return 0, "", "token=secret_value_should_redact"

        cfg = {
            "persistence_seconds": 900,
            "responsible_owner": "ops-host",
            "checks": {
                "discuss_delivery": {
                    "enabled": True,
                    "owner_base": "http://127.0.0.1:5281",
                    "owner_login": "owner@example.invalid",
                    "poll_interval_seconds": 0.01,
                    "recovery_commands": [["recover-bridge"]],
                    "puller_recovery_commands": [["recover-puller"]],
                }
            },
        }
        dry_result = wd.evaluate_once(cfg, {}, now, http_fn=fake_http,
                                      cmd_fn=lambda *a, **kw: self.fail("dry run attempted recovery"),
                                      token_fn=lambda _: "tok", dry_run_alert=True)
        self.assertEqual(dry_result["recoveries"], {})
        state = {}
        res = wd.evaluate_once(cfg, state, now, http_fn=fake_http, cmd_fn=fake_cmd, token_fn=lambda _: "tok", sleep_fn=lambda _: None, dry_run_alert=False)
        self.assertTrue(res["recoveries"]["discuss_delivery"]["verified_recovered"])
        self.assertNotIn("secret_value_should_redact", json.dumps(res))

        # Dry-run main must not mutate live state or write heartbeat file.
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            cfg_path = tmp_path / "cfg.json"
            state_dir = tmp_path / "state"
            hb_path = tmp_path / "hb.json"
            cfg_copy = {**cfg, "checks": {}, "heartbeat": {"local_file": str(hb_path)}}
            cfg_path.write_text(json.dumps(cfg_copy), encoding="utf-8")
            (state_dir / "state.json").parent.mkdir(parents=True, exist_ok=True)
            initial_state = {"incidents": {"k": {"check": "c", "first_seen_at": now - 1000, "last_seen_at": now - 1000, "alerted_at": None}}}
            (state_dir / "state.json").write_text(json.dumps(initial_state), encoding="utf-8")
            wd.main(["--config", str(cfg_path), "--state-dir", str(state_dir), "--dry-run-alert"])
            self.assertFalse(hb_path.exists())
            self.assertEqual(json.loads((state_dir / "state.json").read_text(encoding="utf-8"))["incidents"]["k"]["alerted_at"], None)

    def test_dependency_failures_preserve_unobserved_incidents(self):
        now = 1_796_084_000.0
        for check, settings, dependency, downstream, http_status in (
            ("discuss_delivery", {"owner_base": "http://fixture", "owner_login": "will"},
             "discuss_delivery:credential", "discuss_delivery:puller_upgrade", 503),
            ("clawson_pickup", {"health_url": "fixture", "owner": "clawson"},
             "clawson_pickup:tunnel_readyz", "clawson_pickup:queued_unclaimed:card", 503),
            ("clawson_pickup", {"mcp_url": "fixture", "owner": "clawson", "token": {"env_var": "fixture"}},
             "clawson_pickup:credential", "clawson_pickup:queued_unclaimed:card", 200),
            ("clawson_pickup", {"mcp_url": "fixture", "owner": "clawson"},
             "clawson_pickup:mcp", "clawson_pickup:queued_unclaimed:card", 200),
            ("card_worker_reconciliation", {"mcp_url": "fixture"},
             "card_reconciliation:search_work", "worker_stalled:worker", 503),
        ):
            with self.subTest(dependency=dependency):
                prior = {"check": check, "first_seen_at": now - 100, "alerted_at": now - 50}
                state = {"incidents": {downstream: prior.copy(), "unrelated": prior.copy()}}

                def no_credential(spec):
                    raise RuntimeError("unavailable")

                wd.evaluate_once({"checks": {check: settings}}, state, now, http_fn=lambda *a, **k: (http_status, {}),
                                 mcp_fn=lambda *a, **k: (503, {}), token_fn=no_credential, dry_run_alert=True)
                self.assertEqual(len(state["incidents"]), 2)
                self.assertNotIn("unrelated", state["incidents"])
                self.assertEqual(state["incidents"][downstream], prior)

    def test_pass_budget_defers_additional_pages_and_alerts(self):
        ticks = [0]
        pages = []

        def page(url, token, method, args, **kw):
            pages.append(args["offset"])
            ticks[0] = 10
            return 200, {"coverage": {}, "records": [make_card("c", "WORK-1", "Queued")],
                         "workers": [], "total": 2, "worker_total": 0, "next_offset": 1}

        with patch.object(wd.time, "monotonic", side_effect=lambda: ticks[0]):
            result = wd._paginate_search_work("fixture", None, {"limit": 1}, mcp_fn=page, deadline=10)
        self.assertFalse(result["complete"])
        self.assertEqual(pages, [0])

        ticks[0] = 0
        sent = []

        def send(cmd, *, timeout, stdin_text):
            sent.append((cmd[0], timeout))
            ticks[0] = 38.25
            return 0, "", ""

        cfg = {"pass_budget_seconds": 45, "persistence_seconds": 0, "alert": {"command": ["page"]},
               "checks": {"jira_watcher": {"sources_command": ["sources"], "replay_command": ["replay"]},
                          "card_worker_reconciliation": {"mcp_url": "fixture", "timeout_seconds": 40}}}
        state = {}

        def slow_page(*args, timeout, **kwargs):
            self.assertEqual(timeout, 27)
            _, payload = page(*args, **kwargs)
            ticks[0] = 27
            records = [make_card(str(i), f"WORK-{i}", "Queued") for i in range(50)]
            return 200, {**payload, "records": records, "total": 51, "next_offset": 50}

        with patch.object(wd.time, "monotonic", side_effect=lambda: ticks[0]), patch.object(wd, "run_cmd", side_effect=send):
            wd.evaluate_once(cfg, state, 100, cmd_fn=lambda *a, **k: (1, "", "unavailable"), mcp_fn=slow_page)
        self.assertEqual(sent, [("page", 11.25)])
        self.assertEqual(pages, [0, 0])
        self.assertEqual(state["incidents"]["jira_watcher:sources"]["alerted_at"], 100)
        self.assertIsNone(state["incidents"]["jira_watcher:replay"]["alerted_at"])

        ticks[0] = 0
        with patch.object(wd.time, "monotonic", side_effect=lambda: ticks[0]), patch.object(wd, "run_cmd") as command:
            def fail_primary(cmd, **kwargs):
                ticks[0] = 10
                return 1, "", "failed"
            command.side_effect = fail_primary
            wd.send_alert({"command": ["primary"], "fallback_command": ["fallback"]}, "sub", "body", deadline=10)
        self.assertEqual(command.call_count, 1)

    def test_pickup_delivers_only_through_reconciliation_and_outage_pages_once(self):
        now = 1_796_084_000.0
        cfg = {
            "alert": {"command": ["page"], "fallback_command": ["fallback"],
                      "operator_command": ["operator"], "quote_remote_args": True},
            "checks": {
                "clawson_pickup": {"mcp_url": "http://pickup/mcp", "owner": "mate-a",
                                  "caller": "watchdog", "token": {"file": "fixture"}},
                "card_worker_reconciliation": {"mcp_url": "http://reconciliation/mcp"},
            },
        }
        state = {}
        card = make_card("queued", "WORK-1", "Queued", last_edited_time=wd.iso_utc(now - 3600))

        deliveries = []
        inbox_available = False

        def evaluate(at):
            def mcp(url, token, method, arguments, *, caller, timeout):
                if method == "deliver_watchdog_finding":
                    deliveries.append((url, token, caller, arguments.get("owner")))
                    if url == "http://pickup/mcp":
                        return 200, {"_tool_error": "Tool outside configured caller scope"}
                    if inbox_available:
                        return 200, {"saved": True, "home": "/srv/team-a"}
                if url == "http://reconciliation/mcp":
                    return 503, {}
                return 200, {"coverage": make_coverage(at), "records": [card], "total": 1,
                             "workers": [], "worker_total": 0, "next_offset": None}

            return wd.evaluate_once(cfg, state, at, mcp_fn=mcp, token_fn=lambda _: "tok")

        card_key = "clawson_pickup:queued_unclaimed:queued"
        outage_key = "card_reconciliation:search_work"
        with patch.object(wd, "run_cmd", return_value=(0, "", "")) as command:
            for at in (now, now + 1200, now + 1201):
                result = evaluate(at)
                self.assertEqual([f["key"] for f in result["routed_findings"]], [card_key])
                self.assertEqual([f["key"] for f in result["alerts_sent"]],
                                 [outage_key] if at == now + 1200 else [])
            self.assertEqual([call.args[0] for call in command.call_args_list], [
                ["page", "--subject", f"'Tin Star watchdog: card_worker_reconciliation ({outage_key})'",
                 "--severity", "page"],
            ])
            reconciliation = cfg["checks"].pop("card_worker_reconciliation")
            result = evaluate(now + 1202)
            self.assertEqual(result["routed_findings"], [{"key": card_key, "first_seen": wd.iso_utc(now)}])
            cfg["checks"]["card_worker_reconciliation"] = {**reconciliation, "enabled": False}
            self.assertEqual(evaluate(now + 1203)["routed_findings"], result["routed_findings"])
            self.assertEqual(deliveries, [("http://reconciliation/mcp", None, None, "mate-a")] * 3)

            cfg["checks"]["card_worker_reconciliation"] = reconciliation
            inbox_available = True
            result = evaluate(now + 1204)
            self.assertEqual(result["routed_findings"][0]["home"], "/srv/team-a")
            evaluate(now + 1205)
            self.assertEqual(deliveries, [("http://reconciliation/mcp", None, None, "mate-a")] * 4)

    def test_search_outages_deduplicate_by_endpoint_across_checks(self):
        now = 1_796_084_000.0
        for shared in (True, False):
            with self.subTest(shared=shared):
                pickup_url = "http://pickup/mcp"
                reconciliation_url = pickup_url if shared else "http://reconciliation/mcp"
                pickup = {"owner": "mate-a", "mcp_url": pickup_url}
                checks = {"clawson_pickup": pickup,
                          "card_worker_reconciliation": {"mcp_url": reconciliation_url}}
                cfg = {"checks": checks, "alert": {"command": ["page"]}}
                state = {}

                def evaluate(at, mcp_fn=lambda *a, **k: (503, {})):
                    return wd.evaluate_once(cfg, state, at, mcp_fn=mcp_fn, token_fn=lambda _: "tok")

                with patch.object(wd, "run_cmd", return_value=(0, "", "")) as command:
                    self.assertEqual(evaluate(now)["alerts_sent"], [])
                    result = evaluate(now + 900)
                    expected = 1 if shared else 2
                    self.assertEqual(result["active_incident_count"], expected)
                    self.assertEqual(len(result["alerts_sent"]), expected)

                    pickup["enabled"] = False
                    self.assertEqual(evaluate(now + 901)["alerts_sent"], [])
                    self.assertEqual(command.call_count, expected)

                    def search_with_unknown_coverage(*args, **kwargs):
                        coverage = make_coverage(now + 902, status="unknown", coverage="unknown")
                        return 200, {"coverage": coverage, "records": [], "total": 0,
                                     "workers": [], "worker_total": 0, "next_offset": None}

                    pickup["enabled"] = shared
                    result = evaluate(now + 902, search_with_unknown_coverage)
                    self.assertEqual(result["active_incident_count"], 0)
                    self.assertIn(("card_reconciliation:unknown_coverage", "unknown"),
                                  [(f["key"], f["status"]) for f in result["findings"]])
                    pickup["enabled"] = False
                    self.assertEqual(evaluate(now + 903)["alerts_sent"], [])
                    self.assertEqual(len(evaluate(now + 1803)["alerts_sent"]), 1)
                    self.assertEqual(command.call_count, expected + 1)

    def test_alert_fallback_when_primary_fails(self):
        calls = []
        orig = wd.run_cmd

        def stub_run(cmd, timeout=20.0, stdin_text=None):
            calls.append(cmd[0])
            if cmd[0] == "primary":
                return 1, "", "primary failed token=abc"
            return 0, "", ""

        wd.run_cmd = stub_run
        try:
            sent, detail = wd.send_alert({"command": ["primary"], "fallback_command": ["fallback"]}, "sub", "body")
            self.assertTrue(sent)
            self.assertEqual(calls, ["primary", "fallback"])
            self.assertIn("fallback_command", detail)
        finally:
            wd.run_cmd = orig

    def test_heartbeat_startup_grace_and_15m_persistence(self):
        with tempfile.TemporaryDirectory() as tmp:
            hb_file = Path(tmp) / "hb.json"
            now = 1_796_084_000.0
            state = {}
            cfg = {"heartbeat_file": str(hb_file), "max_age_seconds": 900, "persistence_seconds": 900, "startup_grace_seconds": 900, "watchdog_host": "host-a", "responsible_owner": "host-a"}

            grace = hb.evaluate_heartbeat(cfg, state, now, dry_run_alert=True)
            self.assertEqual(grace["status"], "unknown")
            self.assertIsNone(grace["alert_sent"])

            hb_file.write_text(json.dumps({"timestamp": now - 100, "iso": wd.iso_utc(now - 100)}), encoding="utf-8")
            ok_res = hb.evaluate_heartbeat(cfg, state, now + 100, dry_run_alert=True)
            self.assertEqual(ok_res["status"], "ok")

            stale0 = hb.evaluate_heartbeat(cfg, state, now + 1000, dry_run_alert=True)
            self.assertEqual(stale0["status"], "fail")
            self.assertIsNone(stale0["alert_sent"])

            stale15 = hb.evaluate_heartbeat(cfg, state, now + 1900, dry_run_alert=False)
            # Without configured alert command it marks sent=False, but verifies 15m gate attempted alert once.
            self.assertIsNotNone(stale15["alert_sent"])
            self.assertEqual(stale15["status"], "fail")

            hb_file.write_text(json.dumps({"timestamp": now + 1950, "iso": wd.iso_utc(now + 1950)}), encoding="utf-8")
            recovered = hb.evaluate_heartbeat(cfg, state, now + 2000, dry_run_alert=True)
            self.assertEqual(recovered["status"], "ok")
            self.assertNotIn("first_failed_at", state)


class WatchdogNudgesTests(unittest.TestCase):
    def test_checkin_grace_zero_and_early_clear_suppression(self):
        now = wd.parse_iso("2026-12-10T15:00:00Z")
        records = [
            make_card("c-over", "WORK-50", "Waiting For", owner="Team A", next_check_in="2026-12-10"),
            make_card("c-miss", "WORK-51", "Waiting For", owner="Team A", next_check_in=None),
            make_card("c-hid", "WORK-52", "Waiting For", owner="Team A", next_check_in="2026-12-15",
                      waiting_type="Actor", waiting_id="Reviewer-1"),
        ]
        deliveries: list[dict] = []

        def mcp(_url, _token, method, arguments, **_kwargs):
            if method == "deliver_watchdog_finding":
                deliveries.append(arguments)
                return 200, {"saved": True, "home": "/srv/coordinator"}
            return 200, {
                "coverage": make_coverage(now),
                "records": records,
                "total": len(records),
                "workers": [],
                "worker_total": 0,
                "next_offset": None,
            }

        # Clearing overdue check-in during default 1800s grace suppresses the overdue note completely.
        state: dict = {}
        cfg_default = {
            "checkin_grace_seconds": 0,
            "checks": {
                "card_worker_reconciliation": {
                    "mcp_url": "http://127.0.0.1:5297/mcp",
                    "hidden_request_actors": ["Reviewer-1"],
                }
            }
        }
        wd.evaluate_once(cfg_default, state, now, mcp_fn=mcp, token_fn=lambda _: "tok")
        self.assertEqual({d["finding_key"] for d in deliveries}, {"waiting_no_checkin:c-miss", "hidden_request_wait:c-hid"})
        self.assertIn("waiting_checkin_overdue:c-over", state["incidents"])

        records[0] = make_card("c-over", "WORK-50", "Waiting For", owner="Team A", next_check_in="2026-12-12")
        wd.evaluate_once(cfg_default, state, now + 900, mcp_fn=mcp, token_fn=lambda _: "tok")
        self.assertNotIn("waiting_checkin_overdue:c-over", state["incidents"])
        self.assertEqual({d["finding_key"] for d in deliveries}, {"waiting_no_checkin:c-miss", "hidden_request_wait:c-hid"})

        # checkin_grace_seconds=0 restores immediate delivery.
        deliveries.clear()
        records[0] = make_card("c-over", "WORK-50", "Waiting For", owner="Team A", next_check_in="2026-12-10")
        cfg_zero = {
            "checks": {
                "card_worker_reconciliation": {
                    "mcp_url": "http://127.0.0.1:5297/mcp",
                    "hidden_request_actors": ["Reviewer-1"],
                    "checkin_grace_seconds": 0,
                }
            }
        }
        wd.evaluate_once(cfg_zero, {}, now, mcp_fn=mcp, token_fn=lambda _: "tok")
        self.assertEqual(
            {d["finding_key"] for d in deliveries},
            {"waiting_checkin_overdue:c-over", "waiting_no_checkin:c-miss", "hidden_request_wait:c-hid"},
        )

    def test_external_actor_stalled_normalisation_and_business_hours(self):
        # Friday 2026-12-11 17:00 ET = 22:00Z -> 3h left on Friday (17:00-20:00),
        # 0h on Sat/Sun, 1h on Monday 08:00-09:00 ET (13:00-14:00Z) => 4h at Mon 09:00 ET (14:00Z).
        fri_1700_et = "2026-12-11T22:00:00Z"
        records = [
            make_card("c-norm-1", "WORK-60", "Waiting For", owner="Team A", next_check_in="2026-12-30",
                      waiting_type="Actor", waiting_id="Agent-Alpha", last_edited_time=fri_1700_et),
            make_card("c-norm-2", "WORK-61", "Waiting For", owner="Team A", next_check_in="2026-12-30",
                      waiting_for="Actor: agent_beta", last_edited_time=fri_1700_et),
            make_card("c-event", "WORK-62", "Waiting For", owner="Team A", next_check_in="2026-12-30",
                      waiting_type="Event", waiting_id="Agent Alpha", last_edited_time=fri_1700_et),
            make_card("c-other", "WORK-63", "Waiting For", owner="Team A", next_check_in="2026-12-30",
                      waiting_type="Actor", waiting_id="Internal Mate", last_edited_time=fri_1700_et),
            make_card("c-prog", "WORK-64", "In Progress", owner="Team A", next_check_in="2026-12-30",
                      waiting_type="Actor", waiting_id="Agent Alpha", last_edited_time=fri_1700_et),
        ]

        def run_at(iso_at: str, extra_cfg: dict | None = None) -> dict[str, dict]:
            at = wd.parse_iso(iso_at)
            cfg = {"mcp_url": "http://127.0.0.1:5297/mcp", **(extra_cfg or {})}
            res = wd.check_card_worker_reconciliation(
                cfg, at,
                mcp_fn=lambda *a, **k: (200, {
                    "coverage": make_coverage(at), "records": records, "total": len(records),
                    "workers": [], "worker_total": 0, "next_offset": None,
                }),
                token_fn=lambda _: "tok",
            )
            return {f["key"]: f for f in res if f["key"].startswith("waiting_external_actor_stalled:")}

        # Default config (external_actors omitted/empty) must emit nothing.
        self.assertEqual(run_at("2026-12-14T15:00:00Z"), {})

        ext_cfg = {"external_actors": ["agent alpha", "Agent-Beta"]}
        # Friday 20:00 ET (3h), Sunday 15:00 ET (3h), Monday 08:59 ET (3h59m) -> none yet.
        self.assertEqual(run_at("2026-12-12T01:00:00Z", ext_cfg), {})
        self.assertEqual(run_at("2026-12-13T20:00:00Z", ext_cfg), {})
        self.assertEqual(run_at("2026-12-14T13:59:00Z", ext_cfg), {})

        # Monday 09:00 ET (14:00Z) -> exactly 4 business hours elapsed: fires for c-norm-1 & c-norm-2 only.
        mon_0900 = run_at("2026-12-14T14:00:00Z", ext_cfg)
        self.assertEqual(set(mon_0900), {
            "waiting_external_actor_stalled:c-norm-1",
            "waiting_external_actor_stalled:c-norm-2",
        })
        summary = mon_0900["waiting_external_actor_stalled:c-norm-1"]["summary"]
        self.assertEqual(mon_0900["waiting_external_actor_stalled:c-norm-1"]["status"], "warn")
        self.assertIn("No update from Agent-Alpha in 4 business hours", summary)
        self.assertIn("waiting for approval in the actor's own channel", summary)
        self.assertIn("Decision on the card or re-send the request", summary)

        # DST spring-forward check: 2026-03-08 is DST start (02:00 ET -> 03:00 ET, outside 08:00-20:00).
        # Friday 2026-03-06 18:00 EST (23:00Z) -> 2h Fri + 2h Mon 08:00-10:00 EDT (12:00-14:00Z).
        dst_records = [
            make_card("c-dst", "WORK-65", "Waiting For", owner="Team A",
                      waiting_type="Actor", waiting_id="AgentAlpha", last_edited_time="2026-03-06T23:00:00Z"),
        ]
        at_before = wd.parse_iso("2026-03-09T13:59:00Z")
        at_exact = wd.parse_iso("2026-03-09T14:00:00Z")
        for ts, expected in ((at_before, set()), (at_exact, {"waiting_external_actor_stalled:c-dst"})):
            res = wd.check_card_worker_reconciliation(
                {"mcp_url": "fixture", "external_actors": ["agent-alpha"]}, ts,
                mcp_fn=lambda *a, **k: (200, {
                    "coverage": make_coverage(ts), "records": dst_records, "total": 1,
                    "workers": [], "worker_total": 0, "next_offset": None,
                }),
                token_fn=lambda _: "tok",
            )
            self.assertEqual({f["key"] for f in res if f["key"].startswith("waiting_external_actor_stalled:")}, expected)

    def test_external_actor_stalled_daily_cadence_and_recovery(self):
        # Updated Mon 2026-12-14 08:00 ET (13:00Z) -> hits 4h at Mon 12:00 ET (17:00Z).
        last_edit = "2026-12-14T13:00:00Z"
        current = {
            "records": [
                make_card("c-ext", "WORK-70", "Waiting For", owner="Team A", next_check_in="2026-12-30",
                          waiting_type="Actor", waiting_id="Agent-Alpha", last_edited_time=last_edit),
            ],
            "search_ok": True,
            "deliver_ok": True,
        }
        deliveries: list[dict] = []
        state: dict = {}
        recon = {"mcp_url": "http://127.0.0.1:5297/mcp"}
        cfg = {
            "external_actors": ["agent alpha"],
            "checks": {"card_worker_reconciliation": recon},
        }

        def mcp(_url, _token, method, arguments, **_kwargs):
            if method == "deliver_watchdog_finding":
                if not current["deliver_ok"]:
                    return 503, {}
                deliveries.append(arguments)
                if current.get("pending"):
                    return 200, {"saved": False, "pending": True}
                return 200, {"saved": True, "home": "/srv/coordinator"}
            if not current["search_ok"]:
                return 503, {}
            return 200, {
                "coverage": make_coverage(current["now"]),
                "routing_homes": [{"home": "/srv/local", "label": "Team A"}],
                "records": current["records"],
                "total": len(current["records"]),
                "workers": [],
                "worker_total": 0,
                "next_offset": None,
            }

        def run(iso_at: str, *, dry_run: bool = False):
            current["now"] = wd.parse_iso(iso_at)
            return wd.evaluate_once(cfg, state, current["now"], mcp_fn=mcp, token_fn=lambda _: "tok", dry_run_alert=dry_run)

        run("2026-12-14T17:00:00Z")
        self.assertEqual(deliveries, [])
        recon["external_actors"] = ["agent alpha"]
        cfg["external_actor_stall_hours"] = 99

        # Dry run on Monday 12:00 ET must not suppress real delivery right after.
        run("2026-12-14T17:00:00Z", dry_run=True)
        self.assertEqual(len(deliveries), 0)

        # Monday 12:00 ET: sends first note.
        run("2026-12-14T17:00:00Z")
        self.assertEqual(len(deliveries), 1)
        day1_id = (deliveries[0]["finding_key"], deliveries[0]["first_seen_at"])

        # Monday 15:00 ET and 21:00 ET: same business day -> no second note.
        run("2026-12-14T20:00:00Z")
        run("2026-12-15T02:00:00Z")
        self.assertEqual(len(deliveries), 1)

        # Tuesday 07:30 ET (12:30Z, before 08:00 ET): no delivery before business hours open.
        run("2026-12-15T12:30:00Z")
        self.assertEqual(len(deliveries), 1)

        # Tuesday 08:05 ET (13:05Z): delivery fails once, then retries at 08:10 ET with same identity!
        current["deliver_ok"] = False
        run("2026-12-15T13:05:00Z")
        self.assertEqual(len(deliveries), 1)
        current["deliver_ok"] = True
        run("2026-12-15T13:10:00Z")
        self.assertEqual(len(deliveries), 2)
        day2_id = (deliveries[1]["finding_key"], deliveries[1]["first_seen_at"])
        self.assertEqual(day2_id[0], "waiting_external_actor_stalled:c-ext")
        self.assertEqual(day2_id[1], wd.parse_iso("2026-12-15T13:05:00Z"))
        self.assertNotEqual(day1_id, day2_id)

        # Search outage preserves incident across passes.
        current["search_ok"] = False
        run("2026-12-15T14:00:00Z")
        self.assertIn("waiting_external_actor_stalled:c-ext", state["incidents"])
        current["search_ok"] = True

        # Friday 10:00 ET -> sends Friday note, then Saturday 10:00 ET -> no weekend delivery, incident stays open.
        run("2026-12-18T15:00:00Z")
        self.assertEqual(len(deliveries), 3)
        run("2026-12-19T15:00:00Z")
        self.assertEqual(len(deliveries), 3)
        self.assertIn("waiting_external_actor_stalled:c-ext", state["incidents"])

        # Same-day clear + re-stall (with 1h threshold) still sends at most one note on that business day.
        recon["external_actor_stall_hours"] = 1
        run("2026-12-21T14:00:00Z")  # Mon 09:00 ET -> sends 1 note for Mon 2026-12-21
        self.assertEqual(len(deliveries), 4)
        current["records"] = [
            make_card("c-ext", "WORK-70", "Waiting For", owner="Team A", next_check_in="2026-12-30",
                      waiting_type="Actor", waiting_id="Agent-Alpha", last_edited_time="2026-12-21T14:05:00Z"),
        ]
        run("2026-12-21T14:10:00Z")  # Cleared by card update
        self.assertNotIn("waiting_external_actor_stalled:c-ext", state["incidents"])
        run("2026-12-21T16:00:00Z")  # Stalled again (>1h) same Monday -> blocked by daily cap
        self.assertIn("waiting_external_actor_stalled:c-ext", state["incidents"])
        self.assertEqual(len(deliveries), 4)

        current["pending"] = True
        run("2026-12-22T14:00:00Z")
        self.assertEqual(len(deliveries), 5)
        current["pending"] = False
        recon["local_home"] = "/srv/local"
        run("2026-12-23T14:00:00Z")
        run("2026-12-23T15:00:00Z")
        self.assertEqual(len(deliveries), 6)
        self.assertEqual(deliveries[4]["first_seen_at"], deliveries[5]["first_seen_at"])
        self.assertEqual(state["external_actor_notified_dates"]["c-ext"], "2026-12-23")

    def test_home_inbox_requires_canonical_keys(self):
        for entry in (
            {"home": "a", "inbox_path": "missing"},
            {"label": "a", "path": "missing"},
            {"label": "a", "inbox": "missing"},
        ):
            with self.subTest(entry=entry):
                result = wd.check_home_inbox({"homes": [entry]}, 0)
                self.assertEqual([(f["key"], f["status"]) for f in result], [("home_inbox:config", "unknown")])

    def test_home_inbox_unread_notes_and_coordinator_routing(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            inbox_a = root / "home-a" / "state" / "inbox"
            handled_a = inbox_a / "handled"
            inbox_b = root / "home-b" / "state" / "inbox"
            inbox_missing = root / "home-c" / "state" / "inbox"
            inbox_a.mkdir(parents=True)
            handled_a.mkdir(parents=True)
            inbox_b.mkdir(parents=True)

            # Note in home-a delivered Monday 2026-12-14 08:00 ET (13:00Z) via at= header.
            note_a = inbox_a / "1797253200-abc123.note"
            note_a.write_text(
                "id=1797253200-abc123\n"
                "at=2026-12-14T13:00:00Z\n"
                "source=tinstar\n"
                "request_id=req-1\n"
                "--\n"
                "Check card\n",
                encoding="utf-8",
            )
            # Handled note in handled/ and non-.note file must be ignored.
            (handled_a / "1700000000-old111.note").write_text("at=2026-12-01T00:00:00Z\n--\nold\n", encoding="utf-8")
            (inbox_a / "scratch.tmp").write_text("at=2026-12-01T00:00:00Z\n--\ntmp\n", encoding="utf-8")

            # Note in home-b missing at= header -> falls back to epoch prefix of filename (Sun 2026-12-13 22:00 ET = 2026-12-14T03:00:00Z).
            sun_2200_et_epoch = int(wd.parse_iso("2026-12-14T03:00:00Z"))
            note_b = inbox_b / f"{sun_2200_et_epoch}-xyz789.note"
            note_b.write_text(f"id={sun_2200_et_epoch}-xyz789\n--\nFallback timestamp\n", encoding="utf-8")

            # Default config with no home_inbox configured runs nothing.
            self.assertEqual(wd.check_home_inbox({}, wd.parse_iso("2026-12-14T15:30:00Z")), [])

            cfg_inbox = {
                "homes": [
                    {"label": "home-a", "inbox_path": str(inbox_a)},
                    {"label": "home-b", "inbox_path": str(inbox_b)},
                    {"label": "home-c", "inbox_path": str(inbox_missing)},
                ],
            }

            # At Monday 10:00 ET (15:00Z): exactly 2.0 business hours -> NOT > 2 hours.
            res_exact = wd.check_home_inbox(cfg_inbox, wd.parse_iso("2026-12-14T15:00:00Z"))
            self.assertEqual([(f["key"], f["status"]) for f in res_exact], [("home_inbox:all", "ok")])

            # At Monday 10:05 ET (15:05Z): 2.08 business hours > 2 -> flags BOTH home-a and home-b!
            res_stale = wd.check_home_inbox(cfg_inbox, wd.parse_iso("2026-12-14T15:05:00Z"))
            by_key = {f["key"]: f for f in res_stale}
            self.assertEqual(set(by_key), {"home_inbox:unread:home-a", "home_inbox:unread:home-b"})
            self.assertEqual(by_key["home_inbox:unread:home-a"]["status"], "warn")
            self.assertIn("home-a has 1 unhandled inbox note(s) older than 2 business hours", by_key["home_inbox:unread:home-a"]["summary"])
            self.assertTrue(note_a.exists() and note_b.exists())  # Read-only check never moves notes.

            # Full evaluate_once routes home_inbox findings to coordinator even if local_home is configured.
            deliveries: list[dict] = []
            now = wd.parse_iso("2026-12-14T15:05:00Z")
            full_cfg = {
                "checks": {
                    "card_worker_reconciliation": {
                        "mcp_url": "http://127.0.0.1:5297/mcp",
                        "local_home": "/srv/local-only",
                    },
                    "home_inbox": cfg_inbox,
                }
            }

            def mcp(_url, _token, method, arguments, **_kwargs):
                if method == "deliver_watchdog_finding":
                    deliveries.append(arguments)
                    return 200, {"saved": True, "home": "/srv/coordinator"}
                return 200, {
                    "coverage": make_coverage(now),
                    "routing_homes": [{"home": "/srv/local-only", "label": "local-only"}],
                    "records": [],
                    "total": 0,
                    "workers": [],
                    "worker_total": 0,
                    "next_offset": None,
                }

            state: dict = {}
            res_eval = wd.evaluate_once(full_cfg, state, now, mcp_fn=mcp, token_fn=lambda _: "tok")
            self.assertEqual(
                {f["key"] for f in res_eval["routed_findings"]},
                {"home_inbox:unread:home-a", "home_inbox:unread:home-b"},
            )
            self.assertEqual(len(deliveries), 2)
            for d in deliveries:
                self.assertNotIn("owner", d)
                self.assertNotIn("worker_homes", d)

            for operation in ("stat", "iterdir"):
                original = getattr(Path, operation)

                def deny_home_a(path, *args, **kwargs):
                    if path == (note_a if operation == "stat" else inbox_a):
                        raise PermissionError("access denied")
                    return original(path, *args, **kwargs)

                with self.subTest(operation=operation), patch.object(Path, operation, deny_home_a):
                    result = wd.evaluate_once(full_cfg, state, now + 60, mcp_fn=mcp, token_fn=lambda _: "tok")
                    statuses = {f["key"]: f["status"] for f in result["findings"]}
                    self.assertEqual(statuses["home_inbox:unreadable:home-a"], "unknown")
                    self.assertEqual(statuses["home_inbox:unread:home-b"], "warn")
                    self.assertIn("home_inbox:unread:home-a", state["incidents"])

            # Unreadable inbox directory preserves existing unread incident via unknown finding.
            unreadable_file = root / "not-a-dir"
            unreadable_file.write_text("x", encoding="utf-8")
            full_cfg["checks"]["home_inbox"]["homes"][0]["inbox_path"] = str(unreadable_file)
            res_unk = wd.evaluate_once(full_cfg, state, now + 300, mcp_fn=mcp, token_fn=lambda _: "tok")
            self.assertIn("home_inbox:unread:home-a", state["incidents"])
            self.assertIn(("home_inbox:unreadable:home-a", "unknown"), [(f["key"], f["status"]) for f in res_unk["findings"]])

            # Moving notes to handled/ clears incidents.
            full_cfg["checks"]["home_inbox"]["homes"][0]["inbox_path"] = str(inbox_a)
            note_a.rename(handled_a / note_a.name)
            note_b.unlink()
            wd.evaluate_once(full_cfg, state, now + 600, mcp_fn=mcp, token_fn=lambda _: "tok")
            self.assertEqual(state["incidents"], {})
