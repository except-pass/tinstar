import json
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import tinstar_watchdog as wd
import tinstar_watchdog_heartbeat as hb


def make_card(
    card_id: str,
    key: str,
    status: str,
    *,
    owner: str = "mate-a",
    waiting_for: str | None = None,
    next_action: str | None = None,
    open_decisions: str | None = None,
    answered_decisions: str | None = None,
    decisions_error: str | None = None,
    last_edited_time: str = "2026-12-01T00:00:00Z",
    findings: list[dict] | None = None,
) -> dict:
    props = {
        "Name": {"value": f"Card {key}"},
        "Status": {"value": status},
        "Owner": {"value": owner},
        "Waiting For": {"value": waiting_for},
        "Next action": {"value": next_action},
        "Open Decisions": {"value": open_decisions},
        "Answered Decisions": {"value": answered_decisions},
        "Decisions Error": {"value": decisions_error},
    }
    return {
        "card": {
            "id": card_id,
            "source": {
                "id": card_id,
                "url": f"https://tracker.example.invalid/browse/{key}",
                "last_edited_time": last_edited_time,
                "source": {"displayKey": key},
                "properties": props,
            },
        },
        "findings": findings or [],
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
    def test_synthetic_roundtrip_and_fresh_puller(self):
        now = 1_796_084_000.0
        state_store = {}

        def fake_http(url, *, method="GET", headers=None, body=None, timeout=15.0):
            if url.endswith("/api/ask/requests") and method == "POST":
                req_id = "req-1"
                conv_id = "conv-1"
                state_store[req_id] = {"body": body, "reply": None}
                return 200, {"ok": True, "data": {"request_id": req_id, "conversation_id": conv_id}}
            if "/api/ask/bridge?" in url and method == "GET":
                return 200, {"ok": True, "data": {"pending": [{"request_id": "req-1", "inbox_request_id": "tinstar-ask-req-1"}]}}
            if "/api/ask/bridge?" in url and method == "POST":
                if "reply" in body:
                    state_store["req-1"]["reply"] = body["reply"]["body"]
                return 200, {"ok": True, "data": {"accepted": True}}
            if "/api/ask/conversations/conv-1?" in url and method == "GET":
                return 200, {"ok": True, "data": {"turns": [{"reply": {"detail": state_store["req-1"]["reply"]}}]}}
            if "/api/ask/bridge?" in url and method == "DELETE":
                state_store.pop("req-1", None)
                return 200, {"ok": True, "data": {"removed": True}}
            if url.endswith("/api/ask/bridge/health"):
                return 200, {
                    "ok": True,
                    "data": {
                        "started_at": wd.iso_utc(now - 600),
                        "last_poll_at": wd.iso_utc(now - 45),
                        "last_puller_version": "6.0.1",
                        "last_upgrade_rejected_at": None,
                        "pending_count": 0,
                    },
                }
            raise AssertionError(f"Unexpected HTTP call: {method} {url}")

        cfg = {
            "owner_base": "http://127.0.0.1:5281",
            "owner_login": "owner@example.invalid",
            "token": {"env_var": "DUMMY"},
        }
        findings = wd.check_discuss_delivery(cfg, now, http_fn=fake_http, token_fn=lambda _: "secret-token-32chars-minimum-xxxx")
        self.assertTrue(all(f["status"] == "ok" for f in findings), findings)

    def test_stale_puller_and_426_flagged(self):
        now = 1_796_084_000.0

        def make_http(last_poll, rejected=None):
            def fake_http(url, *, method="GET", headers=None, body=None, timeout=15.0):
                if url.endswith("/api/ask/requests"):
                    return 200, {"ok": True, "data": {"request_id": "r1", "conversation_id": "c1"}}
                if "/api/ask/bridge?" in url and method == "GET":
                    return 200, {"ok": True, "data": {"pending": [{"request_id": "r1", "inbox_request_id": "x"}]}}
                if "/api/ask/bridge?" in url and method == "POST":
                    self.last_reply = body.get("reply", {}).get("body") if body else None
                    return 200, {"ok": True, "data": {"accepted": True}}
                if "/api/ask/conversations/c1?" in url:
                    return 200, {"ok": True, "data": {"turns": [{"reply": {"detail": self.last_reply}}]}}
                if "/api/ask/bridge?" in url and method == "DELETE":
                    return 200, {"ok": True, "data": {"removed": True}}
                if url.endswith("/api/ask/bridge/health"):
                    return 200, {
                        "ok": True,
                        "data": {
                            "started_at": wd.iso_utc(now - 3600),
                            "last_poll_at": last_poll,
                            "last_upgrade_rejected_at": rejected,
                            "last_puller_version": "6.0.1",
                            "pending_count": 2,
                        },
                    }
                raise AssertionError(url)
            return fake_http

        cfg = {"owner_base": "http://127.0.0.1:5281", "owner_login": "owner@example.invalid", "puller_max_age_seconds": 300}
        stale = wd.check_discuss_delivery(cfg, now, http_fn=make_http(wd.iso_utc(now - 900)), token_fn=lambda _: "tok")
        self.assertTrue(any(f["key"] == "discuss_delivery:puller_stale" and f["status"] == "fail" for f in stale))

        rejected = wd.check_discuss_delivery(cfg, now, http_fn=make_http(wd.iso_utc(now - 900), wd.iso_utc(now - 60)), token_fn=lambda _: "tok")
        self.assertTrue(any(f["key"] == "discuss_delivery:puller_upgrade" and f["status"] == "fail" for f in rejected))


class JiraWatcherTests(unittest.TestCase):
    def test_fresh_vs_stale_jira_journal(self):
        now = 1_796_084_000.0
        fresh_event = json.dumps({"observed_at": wd.iso_utc(now - 30), "source": {"provider": "jira"}})
        stale_event = json.dumps({"observed_at": wd.iso_utc(now - 1200), "source": {"provider": "jira"}})
        sources_ok = "jira:cloud:123:project:1 ok · signed-project-webhooks\njetstream:relay ok · ack\n"
        sources_bad = "jira:cloud:123:project:1 stale · expired\n"

        cfg = {
            "replay_command": ["events", "replay"],
            "sources_command": ["events", "sources"],
            "max_age_seconds": 600,
        }
        ok_res = wd.check_jira_watcher(cfg, now, cmd_fn=lambda cmd, timeout=15: (0, fresh_event if "replay" in cmd else sources_ok, ""))
        self.assertTrue(all(f["status"] == "ok" for f in ok_res), ok_res)

        bad_res = wd.check_jira_watcher(cfg, now, cmd_fn=lambda cmd, timeout=15: (0, stale_event if "replay" in cmd else sources_bad, ""))
        self.assertEqual([f["status"] for f in bad_res], ["fail", "fail"])


class ClawsonPickupTests(unittest.TestCase):
    def test_plain_text_readyz_and_fresh_clawson_search(self):
        now = 1_796_084_000.0
        cfg = {
            "health_url": "http://127.0.0.1:5298/readyz",
            "mcp_url": "http://127.0.0.1:5281/api/reconciliation/mcp",
            "owner": "Clawson",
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
                    "records": [],
                },
            ),
            token_fn=lambda _: "tok",
        )
        self.assertEqual([f["status"] for f in res], ["ok", "ok"])


class MateAndJiraAccessTests(unittest.TestCase):
    def test_separates_unknown_unlisted_mates_and_jira_access_states(self):
        now = 1_796_084_000.0

        def fake_http(url, **kwargs):
            return 200, {
                "ok": True,
                "data": {
                    "fleet": [
                        {"source": {"label": "mate-a"}, "observation": {"status": "fresh", "coverage": "complete", "observedAt": wd.iso_utc(now - 40)}},
                        {"source": {"label": "mate-b"}, "observation": {"status": "stale", "coverage": "partial", "observedAt": wd.iso_utc(now - 900)}},
                        {"source": {"label": "retired-mate"}, "observation": {"status": "stale", "coverage": "unknown", "observedAt": wd.iso_utc(now - 5000)}},
                    ]
                },
            }

        def fake_mcp(url, token, tool, args, *, caller=None, timeout=20.0):
            if caller == "mate-a":
                return 200, {"outcome": "available", "caller": "mate-a"}
            if caller == "mate-b":
                return 401, {"_http_error": 401}
            return 200, {"outcome": "unknown", "code": "unconfigured"}

        cfg = {
            "sources_url": "http://127.0.0.1:5281/api/reconciliation/sources",
            "mcp_url": "http://127.0.0.1:5281/api/reconciliation/mcp",
            "expected_mates": ["mate-a", "mate-b"],
            "jira_write_check_mates": ["mate-a", "mate-b", "mate-c"],
        }
        res = wd.check_mate_connectivity(cfg, now, http_fn=fake_http, mcp_fn=fake_mcp, token_fn=lambda _: "tok")
        by_key = {f["key"]: f["status"] for f in res}
        self.assertEqual(by_key["mate_connectivity:mate:mate-a"], "ok")
        self.assertEqual(by_key["mate_connectivity:mate:mate-b"], "fail")
        self.assertNotIn("mate_connectivity:mate:retired-mate", by_key)
        self.assertEqual(by_key["jira_access:mate-a"], "ok")
        self.assertEqual(by_key["jira_access:mate-b"], "fail")
        self.assertEqual(by_key["jira_access:mate-c"], "unknown")


class ReconciliationAndNoFalseAlertsTests(unittest.TestCase):
    def test_detects_execution_gap_orphans_hidden_requests_and_stuck_decisions(self):
        now = 1_796_084_000.0
        records = [
            make_card("c1", "WORK-1", "In Progress", findings=[{"kind": "task-execution-gap", "reason": "No live worker"}]),
            make_card("c2", "WORK-2", "Waiting For", waiting_for="Will", next_action="Approve key"),
            make_card("c3", "WORK-3", "In Progress", open_decisions="D1"),  # Package 3 hidden request outside Decision
            make_card("c4", "WORK-4", "Decision", answered_decisions="D1"),  # Answered decision not advancing
            make_card("c5", "WORK-5", "In Progress", findings=[{"kind": "confirmed-link"}, {"kind": "untracked-worker", "executionIds": ["exec-9"], "reason": "Orphan"}]),
        ]

        def fake_mcp(url, token, tool, args, *, caller=None, timeout=20.0):
            return 200, {
                "coverage": {"intentions": {"status": "fresh", "coverage": "complete"}},
                "records": records,
                "workers": [{"id": "exec-9", "home": "mate-a", "liveness": "running", "activity": "busy", "links": []}],
                "next_offset": None,
            }

        cfg = {"mcp_url": "http://127.0.0.1:5297/mcp", "hidden_request_actors": ["Will"]}
        res = wd.check_card_worker_reconciliation(cfg, now, mcp_fn=fake_mcp, token_fn=lambda _: "tok")
        keys = {f["key"] for f in res if f["status"] == "fail"}
        self.assertEqual(keys, {
            "card_gap:c1",
            "hidden_request_wait:c2",
            "hidden_decision_question:c3",
            "answered_decision_stuck:c4",
            "orphan_worker:exec-9",
        })

    def test_acceptance_6_no_false_alerts_on_idle_long_running_waiting_review_or_unknown(self):
        now = 1_796_084_000.0
        records = [
            make_card("idle1", "WORK-10", "Backlog"),
            make_card("idle2", "WORK-11", "To Do"),
            make_card("idle3", "WORK-12", "Queued"),
            make_card("long1", "WORK-13", "In Progress", last_edited_time="2026-11-30T10:00:00Z", findings=[{"kind": "confirmed-link"}]),
            make_card("wait1", "WORK-14", "Waiting For", waiting_for=None, findings=[{"kind": "legitimate-wait-planned"}]),
            make_card("rev1", "WORK-15", "Ready for Review", open_decisions="D1", findings=[{"kind": "legitimate-wait-planned"}]),
            make_card("unk1", "WORK-16", "In Progress", findings=[{"kind": "unknown-stale-source"}]),
        ]

        def fresh_mcp(url, token, tool, args, *, caller=None, timeout=20.0):
            return 200, {"coverage": {"intentions": {"status": "fresh", "coverage": "complete"}}, "records": records, "workers": [], "next_offset": None}

        res = wd.check_card_worker_reconciliation({"mcp_url": "http://127.0.0.1:5297/mcp", "hidden_request_actors": ["Will"]}, now, mcp_fn=fresh_mcp, token_fn=lambda _: "tok")
        self.assertFalse(any(f["status"] == "fail" for f in res), res)

        def stale_mcp(url, token, tool, args, *, caller=None, timeout=20.0):
            return 200, {"coverage": {"intentions": {"status": "stale", "coverage": "partial"}}, "records": [make_card("c1", "WORK-1", "In Progress", findings=[{"kind": "task-execution-gap"}])], "workers": []}

        res_stale = wd.check_card_worker_reconciliation({"mcp_url": "http://127.0.0.1:5297/mcp"}, now, mcp_fn=stale_mcp, token_fn=lambda _: "tok")
        self.assertEqual([f["status"] for f in res_stale], ["unknown"])


class CiProviderCapacityTests(unittest.TestCase):
    def test_flags_queued_eligible_with_idle_capacity_not_normal_busy_or_idle(self):
        now = 1_796_084_000.0
        hosts = json.dumps({"Items": [
            {"kind": {"S": "host"}, "sk": {"S": "h1"}, "seen": {"N": str(int(now - 20))}, "sizes": {"L": [{"S": "plain"}, {"S": "heavy"}]}},
        ]})
        quota_ok = json.dumps({"providers": [{"provider": "codex", "notSetUp": None, "availability": {"state": "available"}, "quota": {"windows": [{"effectivePercentRemaining": 50}]}}]})
        quota_empty = json.dumps({"providers": [{"provider": "codex", "notSetUp": None, "availability": {"state": "exhausted"}, "quota": {"windows": [{"effectivePercentRemaining": 0}]}}]})

        queued_idle = json.dumps({"Items": [
            {"kind": {"S": "request"}, "sk": {"S": "r1"}, "state": {"S": "QUEUED"}, "size": {"S": "plain"}, "repo": {"S": "org/repo"}, "job": {"S": "unit"}, "created": {"N": str(int(now - 240))}},
        ]})
        queued_busy = json.dumps({"Items": [
            {"kind": {"S": "request"}, "sk": {"S": "r2"}, "state": {"S": "QUEUED"}, "size": {"S": "gpu"}, "repo": {"S": "org/repo"}, "job": {"S": "gpu"}, "created": {"N": str(int(now - 240))}},
        ]})
        empty_queue = json.dumps({"Items": []})

        cfg = {"quota_command": ["quota"], "ci_pool_hosts_command": ["hosts"], "ci_pool_active_command": ["active"], "ci_queue_stall_seconds": 180}

        res_idle_cap = wd.check_ci_provider_capacity(cfg, now, cmd_fn=lambda cmd, timeout=20: (0, quota_ok if cmd == ["quota"] else hosts if cmd == ["hosts"] else queued_idle, ""))
        self.assertTrue(any(f["key"] == "ci_capacity:queued_with_idle" and f["status"] == "fail" for f in res_idle_cap))

        res_busy = wd.check_ci_provider_capacity(cfg, now, cmd_fn=lambda cmd, timeout=20: (0, quota_ok if cmd == ["quota"] else hosts if cmd == ["hosts"] else queued_busy, ""))
        self.assertFalse(any(f["status"] == "fail" for f in res_busy))

        res_empty = wd.check_ci_provider_capacity(cfg, now, cmd_fn=lambda cmd, timeout=20: (0, quota_empty if cmd == ["quota"] else hosts if cmd == ["hosts"] else empty_queue, ""))
        self.assertEqual({f["key"] for f in res_empty if f["status"] == "fail"}, {"ci_provider:all_exhausted"})


class RecoveryPersistenceDedupAndHeartbeatTests(unittest.TestCase):
    def test_recovery_persistence_15m_and_deduplication(self):
        now = 1_796_084_000.0
        broken = {"bridge": True}
        restarts = []

        def fake_http(url, *, method="GET", headers=None, body=None, timeout=15.0):
            if broken["bridge"]:
                return 503, {}
            if url.endswith("/api/ask/requests"):
                return 200, {"ok": True, "data": {"request_id": "r1", "conversation_id": "c1"}}
            if "/api/ask/bridge?" in url and method == "GET":
                return 200, {"ok": True, "data": {"pending": [{"request_id": "r1", "inbox_request_id": "x"}]}}
            if "/api/ask/bridge?" in url and method == "POST":
                self.reply = body.get("reply", {}).get("body") if body else None
                return 200, {"ok": True, "data": {"accepted": True}}
            if "/api/ask/conversations/c1?" in url:
                return 200, {"ok": True, "data": {"turns": [{"reply": {"detail": self.reply}}]}}
            if "/api/ask/bridge?" in url and method == "DELETE":
                return 200, {"ok": True, "data": {"removed": True}}
            return 200, {"ok": True, "data": {}}

        def fake_cmd(cmd, timeout=20.0, stdin_text=None):
            if cmd == ["recover-bridge"]:
                restarts.append(cmd)
                broken["bridge"] = False
                return 0, "", ""
            return 0, "", ""

        cfg = {
            "persistence_seconds": 900,
            "checks": {
                "discuss_delivery": {
                    "enabled": True,
                    "owner_base": "http://127.0.0.1:5281",
                    "owner_login": "owner@example.invalid",
                    "check_puller_health": False,
                    "recovery_commands": [["recover-bridge"]],
                }
            },
        }
        state = {}
        res1 = wd.evaluate_once(cfg, state, now, http_fn=fake_http, cmd_fn=fake_cmd, token_fn=lambda _: "tok", dry_run_alert=True)
        self.assertEqual(len(restarts), 1)
        self.assertTrue(res1["recoveries"]["discuss_delivery"]["verified_recovered"])
        self.assertEqual(res1["active_incident_count"], 0)
        self.assertEqual(res1["alerts_sent"], [])

        # Unrecoverable failure: no alert before 15m, exactly one alert at >=15m, none on repeat, re-arms after clear.
        broken["bridge"] = True
        cfg["checks"]["discuss_delivery"]["recovery_commands"] = []
        r_t0 = wd.evaluate_once(cfg, state, now, http_fn=fake_http, cmd_fn=fake_cmd, token_fn=lambda _: "tok", dry_run_alert=True)
        self.assertEqual(r_t0["alerts_sent"], [])
        r_t10 = wd.evaluate_once(cfg, state, now + 600, http_fn=fake_http, cmd_fn=fake_cmd, token_fn=lambda _: "tok", dry_run_alert=True)
        self.assertEqual(r_t10["alerts_sent"], [])
        r_t15 = wd.evaluate_once(cfg, state, now + 900, http_fn=fake_http, cmd_fn=fake_cmd, token_fn=lambda _: "tok", dry_run_alert=True)
        self.assertEqual(len(r_t15["alerts_sent"]), 1)
        r_t20 = wd.evaluate_once(cfg, state, now + 1200, http_fn=fake_http, cmd_fn=fake_cmd, token_fn=lambda _: "tok", dry_run_alert=True)
        self.assertEqual(r_t20["alerts_sent"], [])

        # Clear then fail again -> new episode.
        broken["bridge"] = False
        r_ok = wd.evaluate_once(cfg, state, now + 1500, http_fn=fake_http, cmd_fn=fake_cmd, token_fn=lambda _: "tok", dry_run_alert=True)
        self.assertEqual(r_ok["active_incident_count"], 0)

    def test_alert_fallback_when_primary_fails(self):
        calls = []
        orig = wd.run_cmd

        def stub_run(cmd, timeout=20.0, stdin_text=None):
            calls.append(cmd[0])
            if cmd[0] == "primary":
                return 1, "", "primary failed"
            return 0, "", ""

        wd.run_cmd = stub_run
        try:
            sent, detail = wd.send_alert({"command": ["primary"], "fallback_command": ["fallback"]}, "sub", "body")
            self.assertTrue(sent)
            self.assertEqual(calls, ["primary", "fallback"])
            self.assertIn("fallback_command", detail)
        finally:
            wd.run_cmd = orig

    def test_heartbeat_stale_and_recovery(self):
        with tempfile.TemporaryDirectory() as tmp:
            hb_file = Path(tmp) / "hb.json"
            now = 1_796_084_000.0
            hb_file.write_text(json.dumps({"timestamp": now - 100, "iso": wd.iso_utc(now - 100)}), encoding="utf-8")
            state = {}
            ok_res = hb.evaluate_heartbeat({"heartbeat_file": str(hb_file), "max_age_seconds": 900}, state, now, dry_run_alert=True)
            self.assertEqual(ok_res["status"], "ok")
            self.assertIsNone(ok_res["alert_sent"])

            stale1 = hb.evaluate_heartbeat({"heartbeat_file": str(hb_file), "max_age_seconds": 900}, state, now + 1000, dry_run_alert=True)
            self.assertEqual(stale1["status"], "fail")
            self.assertTrue(stale1["alert_sent"]["sent"])

            stale2 = hb.evaluate_heartbeat({"heartbeat_file": str(hb_file), "max_age_seconds": 900}, state, now + 1300, dry_run_alert=True)
            self.assertIsNone(stale2["alert_sent"])

            hb_file.write_text(json.dumps({"timestamp": now + 1350, "iso": wd.iso_utc(now + 1350)}), encoding="utf-8")
            recovered = hb.evaluate_heartbeat({"heartbeat_file": str(hb_file), "max_age_seconds": 900}, state, now + 1400, dry_run_alert=True)
            self.assertEqual(recovered["status"], "ok")
            self.assertNotIn("alerted_at", state)


if __name__ == "__main__":
    unittest.main()
