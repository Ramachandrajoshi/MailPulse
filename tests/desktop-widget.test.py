"""Unit tests for desktop/widget.py helpers and BridgeClient."""

from __future__ import annotations

import datetime
from http.server import BaseHTTPRequestHandler, HTTPServer
import importlib
import importlib.util
import json
from pathlib import Path
import tempfile
import threading
import time
import tkinter as tk
import unittest
from unittest import mock
import urllib.parse

ROOT = Path(__file__).resolve().parent.parent
WIDGET_PATH = ROOT / "desktop" / "widget.py"

spec = importlib.util.spec_from_file_location("mailpulse_widget", WIDGET_PATH)
assert spec is not None and spec.loader is not None
widget = importlib.util.module_from_spec(spec)
spec.loader.exec_module(widget)
settings_window = importlib.import_module("desktop.settings_window")


class DesktopWidgetHelpersTest(unittest.TestCase):
    def test_format_wait(self) -> None:
        self.assertEqual(widget.format_wait(0), "now")
        self.assertEqual(widget.format_wait(-5), "now")
        self.assertEqual(widget.format_wait(12), "12m")
        self.assertEqual(widget.format_wait(59), "59m")
        self.assertEqual(widget.format_wait(60), "1h")
        self.assertEqual(widget.format_wait(150), "2h")
        self.assertEqual(widget.format_wait(60 * 24 * 2), "2d")

    def test_format_received_card_time_and_reason(self) -> None:
        email = {
            "receivedDisplay": "Today, 3:01 PM",
            "timeText": "3:01 PM",
            "waitingMinutes": 14,
            "urgencyReason": "High importance · Direct question / request",
        }
        self.assertEqual(widget.format_received_time(email), "Today, 3:01 PM")
        self.assertEqual(widget.format_card_time(email, "active"), "Today, 3:01 PM · 14m")
        self.assertEqual(widget.format_card_time({"waitingMinutes": 14}, "active"), "14m")
        self.assertEqual(widget.format_urgency_reason(email), "High importance · Direct question / request")
        self.assertEqual(widget.format_urgency_reason({"reasons": ["VIP", "Keyword: urgent"]}), "VIP · Keyword: urgent")

        # When hasExactTime is False, avoid misleading minute waits derived from noon defaults
        inexact = {
            "receivedDisplay": "Yesterday",
            "hasExactTime": False,
            "waitingMinutes": 20 * 60,
        }
        self.assertEqual(widget.format_card_time(inexact, "active"), "Yesterday")
        inexact_no_recv = {
            "receivedDisplay": "",
            "timeText": "",
            "hasExactTime": False,
            "waitingMinutes": 24 * 60,
        }
        self.assertEqual(widget.format_card_time(inexact_no_recv, "active"), "~1d")

    def test_format_snooze_remaining(self) -> None:
        now_ms = 1_700_000_000_000.0
        self.assertEqual(widget.format_snooze_remaining(now_ms + 15 * 60_000, now_ms=now_ms), "in 15m")
        later = now_ms + 180 * 60_000
        formatted = widget.format_snooze_remaining(later, now_ms=now_ms)
        self.assertTrue("AM" in formatted or "PM" in formatted)

    def test_tomorrow_morning_ms(self) -> None:
        base = datetime.datetime(2026, 12, 29, 18, 30, 0)
        ms = widget.tomorrow_morning_ms(base)
        dt = datetime.datetime.fromtimestamp(ms / 1000.0)
        self.assertEqual((dt.year, dt.month, dt.day, dt.hour, dt.minute), (2026, 12, 30, 9, 0))

    def test_filter_emails(self) -> None:
        emails = [
            {"id": "1", "profileId": "p1"},
            {"id": "2", "profileId": "p2"},
            {"id": "3", "profileId": "p1"},
        ]
        self.assertEqual(len(widget.filter_emails(emails, None)), 3)
        self.assertEqual([e["id"] for e in widget.filter_emails(emails, "p1")], ["1", "3"])
        self.assertEqual(widget.filter_emails(emails, "missing"), [])

    def test_load_bridge_config(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            cfg_path = Path(tmp) / "config.json"
            self.assertIsNone(widget.load_bridge_config(cfg_path))

            cfg_path.write_text("{not-json", encoding="utf-8")
            self.assertIsNone(widget.load_bridge_config(cfg_path))

            cfg_path.write_text(json.dumps({"host": "127.0.0.1", "port": 47821, "token": "abc123token"}), encoding="utf-8")
            loaded = widget.load_bridge_config(cfg_path)
            self.assertIsNotNone(loaded)
            self.assertEqual(loaded["baseUrl"], "http://127.0.0.1:47821")
            self.assertEqual(loaded["token"], "abc123token")


class BridgeClientTest(unittest.TestCase):
    def setUp(self) -> None:
        self.expected_token = "secret-token-xyz"
        self.received: list[dict] = []
        test_case = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, _fmt: str, *_args) -> None:
                return

            def _send(self, code: int, obj: dict) -> None:
                raw = json.dumps(obj).encode("utf-8")
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def do_GET(self) -> None:
                tok = self.headers.get("X-MailPulse-Token")
                if tok != test_case.expected_token:
                    self._send(401, {"ok": False, "error": "Unauthorized"})
                    return
                parsed = urllib.parse.urlparse(self.path)
                if parsed.path == "/api/settings":
                    self._send(200, {"ok": True, "settings": {"summarizer": {"provider": "local"}}})
                    return
                qs = urllib.parse.parse_qs(parsed.query)
                since = int(qs.get("sinceVersion", ["-1"])[0])
                if parsed.path == "/api/state":
                    if since == 5:
                        self._send(200, {"ok": True, "unchanged": True, "version": 5})
                    else:
                        self._send(200, {
                            "ok": True,
                            "unchanged": False,
                            "version": 5,
                            "emails": [{"id": "p1::c1"}],
                            "counts": {"needsReply": 1},
                        })
                    return
                self._send(404, {"ok": False})

            def do_POST(self) -> None:
                tok = self.headers.get("X-MailPulse-Token")
                if tok != test_case.expected_token:
                    self._send(401, {"ok": False, "error": "Unauthorized"})
                    return
                length = int(self.headers.get("Content-Length") or 0)
                body = json.loads(self.rfile.read(length).decode("utf-8")) if length else {}
                test_case.received.append({"path": self.path, "body": body})
                self._send(200, {"ok": True})

            def do_PUT(self) -> None:
                tok = self.headers.get("X-MailPulse-Token")
                if tok != test_case.expected_token:
                    self._send(401, {"ok": False, "error": "Unauthorized"})
                    return
                length = int(self.headers.get("Content-Length") or 0)
                body = json.loads(self.rfile.read(length).decode("utf-8")) if length else {}
                test_case.received.append({"path": self.path, "body": body, "method": "PUT"})
                self._send(200, {"ok": True, "settings": body})

        self.server = HTTPServer(("127.0.0.1", 0), Handler)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

        self.tmp = tempfile.TemporaryDirectory()
        self.cfg_path = Path(self.tmp.name) / "config.json"
        self.cfg_path.write_text(
            json.dumps({"host": "127.0.0.1", "port": self.port, "token": self.expected_token}),
            encoding="utf-8",
        )

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.tmp.cleanup()

    def test_fetch_state_and_unchanged(self) -> None:
        client = widget.BridgeClient(self.cfg_path)
        res1 = client.fetch_state(since_version=-1)
        self.assertTrue(res1["ok"])
        self.assertEqual(res1["status"], "connected")
        self.assertEqual(res1["data"]["version"], 5)
        self.assertFalse(res1["data"]["unchanged"])

        res2 = client.fetch_state(since_version=5)
        self.assertTrue(res2["ok"])
        self.assertTrue(res2["data"]["unchanged"])

    def test_unauthorized_token(self) -> None:
        bad_cfg = Path(self.tmp.name) / "bad.json"
        bad_cfg.write_text(
            json.dumps({"host": "127.0.0.1", "port": self.port, "token": "wrong"}),
            encoding="utf-8",
        )
        client = widget.BridgeClient(bad_cfg)
        res = client.fetch_state()
        self.assertFalse(res["ok"])
        self.assertEqual(res["status"], "unauthorized")

    def test_actions_focus_and_ack(self) -> None:
        client = widget.BridgeClient(self.cfg_path)

        self.assertTrue(client.send_action("p1::c1", "snooze", minutes=30)["ok"])
        self.assertTrue(client.focus_profile("p1", "p1::c1")["ok"])
        self.assertTrue(client.ack_reminders(["p1::c1"])["ok"])

        self.assertEqual(self.received[0]["path"], "/api/emails/p1%3A%3Ac1/action")
        self.assertEqual(self.received[0]["body"], {"action": "snooze", "minutes": 30})
        self.assertEqual(self.received[1]["path"], "/api/focus-profile")
        self.assertEqual(self.received[1]["body"], {"profileId": "p1", "emailId": "p1::c1"})
        self.assertEqual(self.received[2]["path"], "/api/reminders/ack")
        self.assertEqual(self.received[2]["body"], {"emailIds": ["p1::c1"]})

    def test_dismiss_filtered(self) -> None:
        client = widget.BridgeClient(self.cfg_path)
        self.assertTrue(client.dismiss_filtered()["ok"])
        self.assertEqual(self.received[0]["path"], "/api/emails/dismiss-filtered")
        self.assertEqual(self.received[0]["body"], {})

    def test_goal_methods(self) -> None:
        client = widget.BridgeClient(self.cfg_path)
        self.assertTrue(client.add_goal("Finish architecture deck", linked_email_id="p1::c1")["ok"])
        self.assertTrue(client.goal_action("goal_123", "toggle")["ok"])
        self.assertTrue(client.carry_over_goals()["ok"])
        self.assertTrue(client.send_goal_recap()["ok"])
        self.assertTrue(client.ack_goal_reminder("eod")["ok"])

        self.assertEqual(self.received[0]["path"], "/api/goals")
        self.assertEqual(self.received[0]["body"], {"text": "Finish architecture deck", "linkedEmailId": "p1::c1"})
        self.assertEqual(self.received[1]["path"], "/api/goals/goal_123/action")
        self.assertEqual(self.received[1]["body"], {"action": "toggle"})
        self.assertEqual(self.received[2]["path"], "/api/goals/carry-over")
        self.assertEqual(self.received[3]["path"], "/api/goals/send-recap")
        self.assertEqual(self.received[4]["path"], "/api/goals/ack")
        self.assertEqual(self.received[4]["body"], {"kind": "eod"})

    def test_settings_methods(self) -> None:
        client = widget.BridgeClient(self.cfg_path)
        got = client.get_settings()
        self.assertTrue(got["ok"])
        self.assertEqual(got["data"]["settings"]["summarizer"]["provider"], "local")

        self.assertTrue(client.update_settings({"vipSenders": "boss@acme.com"})["ok"])
        self.assertTrue(client.test_llm({"summarizer": {"provider": "ollama"}})["ok"])
        self.assertTrue(client.test_teams()["ok"])

        self.assertEqual(self.received[0]["path"], "/api/settings")
        self.assertEqual(self.received[0].get("method"), "PUT")
        self.assertEqual(self.received[0]["body"], {"vipSenders": "boss@acme.com"})
        self.assertEqual(self.received[1]["path"], "/api/llm/test")
        self.assertEqual(self.received[1]["body"], {"summarizer": {"provider": "ollama"}})
        self.assertEqual(self.received[2]["path"], "/api/teams/test")
        self.assertEqual(self.received[2]["body"], {})


def _sample_state(version: int = 1, waiting_minutes: int = 14, needs_reply: int = 1, goals: list | None = None) -> dict:
    goals_list = goals if goals is not None else [{"id": "g1", "text": "Review architecture", "done": False}]
    return {
        "ok": True,
        "unchanged": False,
        "version": version,
        "profiles": [
            {"profileId": "p1", "name": "Client A", "color": "#6366f1", "status": "online", "watchingInbox": True},
        ],
        "emails": [
            {
                "id": "p1::c1",
                "profileId": "p1",
                "profileName": "Client A",
                "profileColor": "#6366f1",
                "sender": "Sarah Chen",
                "subject": "Approval needed: Q1 rollout window",
                "summary": "Please approve before 5 PM.",
                "actionTag": "Approval",
                "priority": "critical",
                "waitingMinutes": waiting_minutes,
                "summarySource": "local",
            }
        ],
        "allUnread": [],
        "snoozed": [],
        "filtered": [],
        "dueReminders": [],
        "goals": goals_list,
        "goalScorecard": {
            "goalsDone": sum(1 for g in goals_list if g.get("done")),
            "goalsTotal": len(goals_list),
            "goalsPending": sum(1 for g in goals_list if not g.get("done")),
            "repliedToday": 0,
            "pendingReplies": needs_reply,
            "yesterdayPendingCount": 0,
        },
        "counts": {
            "needsReply": needs_reply,
            "critical": 1,
            "high": 0,
            "snoozed": 0,
            "unread": needs_reply,
            "filtered": 0,
            "goalsDone": sum(1 for g in goals_list if g.get("done")),
            "goalsTotal": len(goals_list),
            "goalsPending": sum(1 for g in goals_list if not g.get("done")),
        },
    }


class MultiMonitorGeometryTest(unittest.TestCase):
    def test_format_geometry_and_position(self) -> None:
        self.assertEqual(widget.format_geometry(384, 510, 2400, 300), "384x510+2400+300")
        self.assertEqual(widget.format_geometry(180, 40, -1600, 900), "180x40+-1600+900")
        self.assertEqual(widget.format_position(2400, 500), "+2400+500")
        self.assertEqual(widget.format_position(-200, 50), "+-200+50")

    def test_clamp_window_rect_multi_monitor(self) -> None:
        # Primary monitor initial placement
        primary = (0, 0, 1920, 1032)
        x, y, anchor = widget.clamp_window_rect(200, 40, None, primary)
        self.assertEqual((x, y), (1920 - 16 - 200, 1032 - 16 - 40))
        self.assertEqual(anchor, (1920 - 16, 1032 - 16))

        # Right secondary monitor
        right_mon = (1920, 222, 3840, 1254)
        x, y, anchor = widget.clamp_window_rect(200, 40, (2600, 540), right_mon)
        self.assertEqual((x, y), (2400, 500))
        self.assertEqual(anchor, (2600, 540))

        # Left secondary monitor (negative X coordinates)
        left_mon = (-1920, 0, 0, 1040)
        x, y, anchor = widget.clamp_window_rect(200, 40, (-500, 600), left_mon)
        self.assertEqual((x, y), (-700, 560))
        self.assertEqual(anchor, (-500, 600))

    def test_get_work_area_with_point(self) -> None:
        root = tk.Tk()
        try:
            root.withdraw()
            left, top, right, bottom = widget.get_work_area(root, point=(100, 100))
            self.assertGreater(right, left)
            self.assertGreater(bottom, top)
        finally:
            root.destroy()


class WidgetStabilityAndMonitorTest(unittest.TestCase):
    def _make_app(self) -> tuple[tk.Tk, widget.MailPulseDesktopWidget]:
        root = tk.Tk()
        root.withdraw()
        client = widget.BridgeClient(Path(tempfile.gettempdir()) / "nonexistent-mailpulse-cfg.json")
        app = widget.MailPulseDesktopWidget(root, client, smoke_test=False, start_poller=False)
        return root, app

    def test_pill_stability_across_polls(self) -> None:
        root, app = self._make_app()
        try:
            st1 = _sample_state(version=1, needs_reply=1)
            app._handle_poll_result({"ok": True, "status": "connected", "data": st1})
            row_id = str(app._pill_row)
            dot_id = str(app._pill_dot)
            lbl_id = str(app._pill_label)
            geom_after_first = app._last_geom

            with mock.patch.object(root, "geometry", wraps=root.geometry) as geom_spy:
                # Repeated identical poll (even with unchanged: false) should be a full no-op
                app._handle_poll_result({"ok": True, "status": "connected", "data": st1})
                self.assertEqual(geom_spy.call_count, 0)
                self.assertEqual(str(app._pill_row), row_id)
                self.assertEqual(str(app._pill_dot), dot_id)
                self.assertEqual(str(app._pill_label), lbl_id)

                # Changing count updates label in place without destroying widgets
                st2 = _sample_state(version=2, needs_reply=2)
                app._handle_poll_result({"ok": True, "status": "connected", "data": st2})
                self.assertEqual(str(app._pill_row), row_id)
                self.assertEqual(str(app._pill_dot), dot_id)
                self.assertEqual(str(app._pill_label), lbl_id)
                self.assertEqual(app._pill_label.cget("text"), "2 to reply")
                self.assertEqual(app._last_geom, geom_after_first)
        finally:
            app.quit_app()

    def test_drawer_stability_minute_tick_notice_pin_and_goals_entry(self) -> None:
        root, app = self._make_app()
        try:
            st1 = _sample_state(version=1, waiting_minutes=14)
            app._handle_poll_result({"ok": True, "status": "connected", "data": st1})
            app._toggle_expand(True)

            canvas_id = str(app._canvas)
            tab_id = str(app._tab_buttons["needsReply"])
            card_ref = app._email_card_refs["p1::c1"]
            outer_id = str(card_ref["outer"])
            time_id = str(card_ref["time_lbl"])

            # Identical poll preserves all widgets
            app._handle_poll_result({"ok": True, "status": "connected", "data": st1})
            self.assertEqual(str(app._canvas), canvas_id)
            self.assertEqual(str(app._tab_buttons["needsReply"]), tab_id)
            self.assertEqual(str(app._email_card_refs["p1::c1"]["outer"]), outer_id)

            # Minute tick updates ONLY the time label in place (including receivedDisplay prefix)
            st1_recv = _sample_state(version=1, waiting_minutes=14)
            st1_recv["emails"][0]["receivedDisplay"] = "Today, 3:01 PM"
            st1_recv["emails"][0]["urgencyReason"] = "High importance · Approval needed"
            app._handle_poll_result({"ok": True, "status": "connected", "data": st1_recv})
            outer_id = str(app._email_card_refs["p1::c1"]["outer"])
            time_id = str(app._email_card_refs["p1::c1"]["time_lbl"])

            st2 = _sample_state(version=2, waiting_minutes=15)
            st2["emails"][0]["receivedDisplay"] = "Today, 3:01 PM"
            st2["emails"][0]["urgencyReason"] = "High importance · Approval needed"
            app._handle_poll_result({"ok": True, "status": "connected", "data": st2})
            self.assertEqual(str(app._email_card_refs["p1::c1"]["outer"]), outer_id)
            self.assertEqual(str(app._email_card_refs["p1::c1"]["time_lbl"]), time_id)
            self.assertEqual(app._email_card_refs["p1::c1"]["time_lbl"].cget("text"), "Today, 3:01 PM · 15m")

            # Notice show/clear and pin toggle leave cards intact
            app._show_notice("Saved!")
            app._clear_notice()
            app._toggle_pin()
            self.assertEqual(str(app._email_card_refs["p1::c1"]["outer"]), outer_id)
            self.assertEqual(app._pin_btn.cget("text"), "Unpin")

            # Goals tab preserves Entry widget and typed text across poll updates
            app.active_tab = "goals"
            app._render_main()
            entry_id = str(app._goals_entry)
            app.goal_entry_var.set("Drafting new goal")

            st3 = _sample_state(
                version=3,
                goals=[
                    {"id": "g1", "text": "Review architecture", "done": False},
                    {"id": "g2", "text": "Send deck", "done": False},
                ],
            )
            app._handle_poll_result({"ok": True, "status": "connected", "data": st3})
            self.assertEqual(str(app._goals_entry), entry_id)
            self.assertEqual(app.goal_entry_var.get(), "Drafting new goal")
        finally:
            app.quit_app()

    def test_multi_monitor_position_preserved_across_refresh_and_expand(self) -> None:
        mon1 = (0, 0, 1920, 1032)
        mon2 = (1920, 222, 3840, 1254)

        def fake_work_area(_win: tk.Misc, point: tuple[int, int] | None = None) -> tuple[int, int, int, int]:
            if point is not None and point[0] >= 1920:
                return mon2
            return mon1

        with mock.patch.object(widget, "get_work_area", side_effect=fake_work_area):
            root, app = self._make_app()
            try:
                st1 = _sample_state(version=1, needs_reply=1)
                app._handle_poll_result({"ok": True, "status": "connected", "data": st1})
                w, h, _x, _y = app._last_geom

                # Simulate user dragging pill onto Monitor 2
                app._last_geom = (w, h, 2400, 500)
                app.anchor_pos = (2400 + w, 500 + h)

                # Unchanged poll keeps widget on Monitor 2
                app._handle_poll_result({"ok": True, "status": "connected", "data": st1})
                self.assertGreaterEqual(app._last_geom[2], 1920)
                self.assertEqual((app._last_geom[2], app._last_geom[3]), (2400, 500))

                # Width-changing poll keeps widget on Monitor 2
                st_wide = _sample_state(version=2, needs_reply=0)
                st_wide["counts"]["unread"] = 12
                app._handle_poll_result({"ok": True, "status": "connected", "data": st_wide})
                self.assertGreaterEqual(app._last_geom[2], 1920)

                # Expanding to drawer keeps widget on Monitor 2
                app._toggle_expand(True)
                self.assertGreaterEqual(app._last_geom[2], 1920)
                self.assertLessEqual(app._last_geom[2] + app._last_geom[0], mon2[2])
                self.assertGreaterEqual(app._last_geom[3], mon2[1])
                self.assertLessEqual(app._last_geom[3] + app._last_geom[1], mon2[3])

                # Collapsing back to pill keeps widget on Monitor 2
                app._toggle_expand(False)
                self.assertGreaterEqual(app._last_geom[2], 1920)
            finally:
                app.quit_app()

    def test_incremental_card_reconciliation_optimistic_and_pagination(self) -> None:
        import time

        def make_filtered_state(version: int, count: int) -> dict:
            items = [
                {
                    "id": f"p1::f{i}",
                    "profileId": "p1",
                    "profileName": "NSP Email",
                    "profileColor": "#8b5cf6",
                    "sender": f"Sender {i}",
                    "subject": f"Filtered subject {i}",
                    "summary": "Promotional email summary for testing incremental reconciliation.",
                    "noiseReason": "Promotion / newsletter / no-reply",
                    "actionTag": "Filtered",
                    "priority": "low",
                    "waitingMinutes": i * 5,
                    "receivedDisplay": "Today, 2:00 PM",
                    "summarySource": "local",
                }
                for i in range(count)
            ]
            return {
                "ok": True,
                "unchanged": False,
                "version": version,
                "profiles": [
                    {"profileId": "p1", "name": "NSP Email", "color": "#8b5cf6", "status": "online", "watchingInbox": True},
                ],
                "emails": [],
                "allUnread": [],
                "snoozed": [],
                "filtered": items,
                "dueReminders": [],
                "goals": [],
                "goalScorecard": {"goalsDone": 0, "goalsTotal": 0, "goalsPending": 0, "repliedToday": 0, "pendingReplies": 0, "yesterdayPendingCount": 0},
                "counts": {"needsReply": 0, "critical": 0, "high": 0, "snoozed": 0, "unread": 0, "filtered": count, "goalsDone": 0, "goalsTotal": 0, "goalsPending": 0},
            }

        root, app = self._make_app()
        try:
            app.active_tab = "filtered"
            st40 = make_filtered_state(version=1, count=40)
            app._handle_poll_result({"ok": True, "status": "connected", "data": st40})
            app._toggle_expand(True)
            root.update()

            # Pagination caps initial cards to PAGE_SIZE (15)
            self.assertEqual(len(app._email_card_refs), widget.PAGE_SIZE)
            self.assertIsNotNone(app._show_more_btn)
            self.assertIn("25 remaining", app._show_more_btn.cget("text"))

            surviving_ids_before = {eid: str(ref["outer"]) for eid, ref in app._email_card_refs.items()}

            # Optimistic dismiss removes card 0 immediately (< 150 ms) without rebuilding surviving cards
            with mock.patch.object(app, "_run_async"):
                t0 = time.perf_counter()
                app._perform_action("p1::f0", "dismiss")
                root.update()
                elapsed_ms = (time.perf_counter() - t0) * 1000.0

            self.assertLess(elapsed_ms, 150.0, f"Optimistic dismiss took too long: {elapsed_ms:.1f} ms")
            self.assertNotIn("p1::f0", app._email_card_refs)
            self.assertEqual(len(app._email_card_refs), widget.PAGE_SIZE)
            self.assertEqual(app.state["counts"]["filtered"], 39)

            # All 14 surviving cards kept the exact same tkinter widget instances (zero rebuilds)
            for i in range(1, widget.PAGE_SIZE):
                eid = f"p1::f{i}"
                self.assertEqual(str(app._email_card_refs[eid]["outer"]), surviving_ids_before[eid])

            # Stale poll from before the action must NOT resurrect dismissed card
            app._handle_poll_result({"ok": True, "status": "connected", "data": st40}, seq=0)
            self.assertNotIn("p1::f0", app._email_card_refs)

            # Show more appends next page without rebuilding the first 15 cards
            before_more = {eid: str(ref["outer"]) for eid, ref in app._email_card_refs.items()}
            app._visible_limit += widget.PAGE_SIZE
            app._render_main()
            self.assertEqual(len(app._email_card_refs), 30)
            for eid, widget_id in before_more.items():
                self.assertEqual(str(app._email_card_refs[eid]["outer"]), widget_id)
        finally:
            app.quit_app()

    def test_toast_header_and_passive_loop_badges(self) -> None:
        self.assertEqual(
            widget.get_toast_header_meta({"priority": "high", "needsReply": False}),
            (widget.COLOR_HIGH, "IMPORTANT FYI"),
        )
        self.assertEqual(
            widget.get_toast_header_meta({"priority": "high", "needsReply": True}),
            (widget.COLOR_HIGH, "NEEDS REPLY"),
        )
        self.assertEqual(
            widget.get_toast_header_meta({"priority": "critical", "needsReply": False}),
            (widget.COLOR_CRITICAL, "URGENT · FYI"),
        )
        self.assertEqual(
            widget.get_toast_header_meta({"priority": "critical", "flagged": True, "needsReply": False}),
            (widget.COLOR_CRITICAL, "URGENT"),
        )

        self.assertEqual(
            widget.get_loop_badge_text({"isPassiveLoop": True, "recipientRole": "cc", "involvement": "cc_fyi"}),
            "CC",
        )
        self.assertEqual(
            widget.get_loop_badge_text({"isPassiveLoop": True, "involvement": "other_addressed"}),
            "IN LOOP",
        )
        self.assertEqual(
            widget.get_loop_badge_text({"isPassiveLoop": True, "involvement": "self_sent"}),
            "SENT",
        )
        self.assertEqual(
            widget.get_loop_badge_text({"isPassiveLoop": True, "recipientRole": "cc", "boosted": True}),
            "",
        )

        root, app = self._make_app()
        try:
            app.active_tab = "allUnread"
            st = _sample_state(version=1, needs_reply=0)
            st["allUnread"] = [
                {
                    "id": "p1::cc1",
                    "profileId": "p1",
                    "profileName": "Client A",
                    "profileColor": "#6366f1",
                    "sender": "VP",
                    "subject": "Quote thread",
                    "summary": "Dear Rajesh, please send quote.",
                    "actionTag": "CC · FYI",
                    "priority": "normal",
                    "needsReply": False,
                    "recipientRole": "cc",
                    "involvement": "cc_fyi",
                    "isPassiveLoop": True,
                    "waitingMinutes": 5,
                    "summarySource": "local",
                }
            ]
            st["counts"]["unread"] = 1
            app._handle_poll_result({"ok": True, "status": "connected", "data": st})
            app._toggle_expand(True)
            root.update()
            ref_before = app._email_card_refs["p1::cc1"]
            sk_before = ref_before["struct_key"]
            self.assertIn("cc", sk_before)
            self.assertIn(True, sk_before)

            # Updating recipientRole/isPassiveLoop changes struct_key and rebuilds card cleanly
            st2 = _sample_state(version=2, needs_reply=0)
            st2["allUnread"] = [dict(st["allUnread"][0], recipientRole="to", isPassiveLoop=False, needsReply=True)]
            st2["counts"]["unread"] = 1
            app._handle_poll_result({"ok": True, "status": "connected", "data": st2})
            self.assertNotEqual(app._email_card_refs["p1::cc1"]["struct_key"], sk_before)
        finally:
            app.quit_app()

    def test_pending_actions_goal_mutations_and_version_lock(self) -> None:
        root, app = self._make_app()
        try:
            st = _sample_state(version=5, needs_reply=1)
            app._handle_poll_result({"ok": True, "status": "connected", "data": st})
            self.assertEqual(app.last_version, 5)
            self.assertEqual(app._pending_actions, 0)

            # _bump_last_version is monotonic and thread-safe
            app._bump_last_version(3)
            self.assertEqual(app.last_version, 5)
            app._bump_last_version(8)
            self.assertEqual(app.last_version, 8)

            with mock.patch.object(app, "_run_async") as run_spy:
                app._run_goal_mutation(lambda: {"ok": True}, "Added")
                self.assertEqual(app._pending_actions, 1)
                self.assertEqual(app._action_seq, 1)
                self.assertEqual(run_spy.call_args.args[1], "goal_done")

            # Drain goal_done with server payload decrements _pending_actions back to 0 cleanly
            app.ui_queue.put(("goal_done", ({"ok": True, "data": {"version": 9, "goals": [], "scorecard": {"goalsDone": 0, "goalsTotal": 0, "goalsPending": 0}}}, "Added")))
            # Simulate recap_done — must NOT touch _pending_actions
            app.ui_queue.put(("recap_done", ({"ok": True}, "Sent recap")))
            app._drain_queue()
            self.assertEqual(app._pending_actions, 0)
            self.assertEqual(app.last_version, 9)
        finally:
            app.quit_app()

    def test_dnd_mode_and_toast_suppression(self) -> None:
        base = datetime.datetime(2026, 12, 30, 14, 0, 0)
        one_h = widget.compute_dnd_expiry("1h", now_dt=base)
        self.assertIsNotNone(one_h)
        self.assertTrue(widget.is_dnd_active(one_h, now_ms=base.timestamp() * 1000))
        self.assertIn("DND", widget.format_dnd_status(one_h, now_ms=base.timestamp() * 1000))
        tmr = widget.compute_dnd_expiry("tomorrow", now_dt=base)
        tmr_dt = datetime.datetime.fromtimestamp(tmr / 1000.0)
        self.assertEqual((tmr_dt.day, tmr_dt.hour, tmr_dt.minute), (31, 9, 0))
        self.assertIsNone(widget.compute_dnd_expiry("off", now_dt=base))
        self.assertFalse(widget.is_dnd_active(None))

        root, app = self._make_app()
        try:
            st = _sample_state(version=1, needs_reply=1)
            st["dueReminders"] = [dict(st["emails"][0], isNewArrival=True)]
            app._set_dnd("1h")
            with mock.patch.object(app, "_show_toast") as toast_spy:
                app._maybe_show_toast(st)
                self.assertEqual(toast_spy.call_count, 0)
            app._set_dnd("off")
            with mock.patch.object(app, "_show_toast") as toast_spy:
                app._maybe_show_toast(st)
                self.assertEqual(toast_spy.call_count, 1)
        finally:
            app.quit_app()

    def test_position_clamping_and_ui_prefs_persistence(self) -> None:
        # Disconnected monitor coordinate far right or far left clamps back onto primary work area
        vbounds = (0, 0, 1920, 1080)
        work = (0, 0, 1920, 1032)
        x, y, _anchor = widget.clamp_saved_position_to_bounds(2800, 500, 200, 40, vbounds, work_area=work)
        self.assertGreaterEqual(x, 0)
        self.assertLessEqual(x + 200, 1920)
        self.assertGreaterEqual(y, 0)
        self.assertLessEqual(y + 40, 1032)

        x2, y2, _ = widget.clamp_saved_position_to_bounds(-3000, 200, 200, 40, vbounds, work_area=work)
        self.assertGreaterEqual(x2, 0)
        self.assertLessEqual(x2 + 200, 1920)

        with tempfile.TemporaryDirectory() as tmp:
            prefs_path = Path(tmp) / "widget-ui.json"
            future_dnd = widget.compute_dnd_expiry("1h")
            widget.save_ui_prefs(
                prefs_path,
                {"x": 2800, "y": 500, "expanded": True, "pinned": False, "dndUntilMs": future_dnd},
            )
            root = tk.Tk()
            root.withdraw()
            client = widget.BridgeClient(Path(tmp) / "no-cfg.json")
            app = widget.MailPulseDesktopWidget(root, client, smoke_test=False, start_poller=False, ui_prefs_path=prefs_path)
            try:
                self.assertTrue(app.expanded)
                self.assertFalse(app.pinned)
                self.assertTrue(widget.is_dnd_active(app.dnd_until_ms))
                self.assertIsNotNone(app._last_geom)
                # Ensure keyboard shortcuts work cleanly
                app._on_ctrl_f_key()
                app._on_escape_key()
                self.assertFalse(app.expanded)
                saved = widget.load_ui_prefs(prefs_path)
                self.assertFalse(saved["expanded"])
            finally:
                app.quit_app()

    def test_inline_search_and_draft_reply_client(self) -> None:
        emails = [
            {"id": "1", "profileId": "p1", "profileName": "Work", "sender": "Alice", "subject": "Budget approval", "summary": "Approve Q1"},
            {"id": "2", "profileId": "p2", "profileName": "Client", "sender": "Bob", "subject": "Kubernetes rollout", "summary": "Cluster upgrade"},
        ]
        self.assertEqual([e["id"] for e in widget.filter_emails(emails, None, "kubernetes")], ["2"])
        self.assertEqual([e["id"] for e in widget.filter_emails(emails, "p1", "cluster")], [])
        self.assertEqual([e["id"] for e in widget.filter_emails(emails, None, "approve q1")], ["1"])

        # BridgeClient draft_reply posts to /api/emails/:id/draft-reply on dedicated connection
        seen = []
        class DraftHandler(BaseHTTPRequestHandler):
            def log_message(self, _fmt: str, *_args) -> None:
                return
            def do_POST(self) -> None:
                seen.append(self.path)
                raw = json.dumps({"ok": True, "provider": "openai", "draft": "Hi Alice, approved!"}).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

        srv = HTTPServer(("127.0.0.1", 0), DraftHandler)
        t = threading.Thread(target=srv.serve_forever, daemon=True)
        t.start()
        try:
            with tempfile.TemporaryDirectory() as tmp:
                cfg = Path(tmp) / "config.json"
                cfg.write_text(json.dumps({"host": "127.0.0.1", "port": srv.server_address[1], "token": "tok12345"}), encoding="utf-8")
                c = widget.BridgeClient(cfg)
                res = c.draft_reply("p1::e1")
                self.assertTrue(res["ok"])
                self.assertEqual(res["data"]["draft"], "Hi Alice, approved!")
                self.assertEqual(seen, ["/api/emails/p1%3A%3Ae1/draft-reply"])
        finally:
            srv.shutdown()
            srv.server_close()

    def test_toast_rendering_reposition_open_goals_and_snooze_click(self) -> None:
        def find_labels_by_text(parent: tk.Misc, target: str) -> list[tk.Label]:
            found: list[tk.Label] = []
            for child in parent.winfo_children():
                if isinstance(child, tk.Label) and child.cget("text") == target:
                    found.append(child)
                found.extend(find_labels_by_text(child, target))
            return found

        root, app = self._make_app()
        try:
            st = _sample_state(version=1, needs_reply=1)
            app._handle_poll_result({"ok": True, "status": "connected", "data": st})

            # Email toast renders and repositions without signature mismatch on _get_work_area
            app._show_toast(st["emails"][0])
            self.assertIsNotNone(app.toast_win)
            self.assertTrue(app.toast_win.winfo_exists())
            app._reposition_toast()
            geom = app.toast_win.geometry()
            self.assertRegex(geom, r"^\d+x\d+\+-?\d+\+-?\d+$")
            app._hide_toast()
            self.assertIsNone(app.toast_win)

            # Goal toast "Open Goals" button switches tab to goals and expands drawer
            app._show_goal_toast({
                "kind": "checkin",
                "title": "Daily Goals",
                "scorecard": {"goalsDone": 0, "goalsTotal": 1, "repliedToday": 0, "pendingReplies": 1},
            })
            self.assertIsNotNone(app.toast_win)
            open_goals_btns = find_labels_by_text(app.toast_win, "Open Goals")
            self.assertEqual(len(open_goals_btns), 1)
            open_goals_btns[0].invoke()
            root.update()
            self.assertEqual(app.active_tab, "goals")
            self.assertTrue(app.expanded)

            # Email card "Snooze" button toggles inline snooze presets using app (not stray self)
            app.active_tab = "needsReply"
            app._render_main()
            root.update()
            card_outer = app._email_card_refs["p1::c1"]["outer"]
            snooze_btns = find_labels_by_text(card_outer, "Snooze")
            self.assertEqual(len(snooze_btns), 1)
            snooze_btns[0].invoke()
            root.update()
            self.assertEqual(app.open_snooze_id, "p1::c1")
            updated_outer = app._email_card_refs["p1::c1"]["outer"]
            self.assertEqual(len(find_labels_by_text(updated_outer, "15m")), 1)
            self.assertEqual(len(find_labels_by_text(updated_outer, "Tomorrow 9am")), 1)
        finally:
            app.quit_app()


class SettingsWindowTest(unittest.TestCase):
    def tearDown(self) -> None:
        inst = settings_window.SettingsWindow._instance
        if inst is not None:
            try:
                inst.close()
            except Exception:
                pass
            settings_window.SettingsWindow._instance = None

    def test_helpers(self) -> None:
        self.assertEqual(settings_window.apply_provider_defaults("gemini", "", "llama3.2")[1], "gemini-2.5-flash")
        self.assertEqual(
            settings_window.apply_provider_defaults("openai", "http://127.0.0.1:11434", "llama3.2"),
            ("https://api.openai.com/v1", "gpt-4o-mini"),
        )
        self.assertIs(settings_window.provider_field_visibility("gemini")["base_url"], False)
        self.assertIs(settings_window.provider_field_visibility("gemini")["api_key"], True)
        self.assertEqual(settings_window.normalize_eod_time("17"), "17:00")
        self.assertIsNone(settings_window.normalize_eod_time("25:00"))
        self.assertEqual(settings_window.join_list(["a", "b"]), "a, b")
        self.assertEqual(settings_window.join_list(None), "")

    def test_open_populate_and_actions(self) -> None:
        sample = {
            "summarizer": {
                "provider": "gemini",
                "baseUrl": "http://127.0.0.1:11434",
                "model": "gemini-2.5-flash",
                "minScoreForLlm": 35,
                "hasApiKey": True,
                "apiKeyMasked": "****1234",
            },
            "maxEmailAgeHours": 48,
            "filterNoise": True,
            "ignoreReadEmails": True,
            "treatCcAsFyi": True,
            "userRoleContext": "Prioritize customer escalations.",
            "userAliases": ["Alex", "AJ"],
            "userEmails": ["alex@company.com"],
            "vipSenders": ["ceo@client.com", "@vip.com"],
            "urgentKeywords": ["outage"],
            "ignoredSenders": ["spam@example.com"],
            "reminderIntervals": {"critical": 10, "high": 25},
            "pauseRemindersOutsideWorkday": True,
            "teams": {
                "enabled": True,
                "hasWebhookUrl": True,
                "webhookUrlMasked": "https://hook/…ab1234",
                "minPriority": "needs_reply",
                "payloadFormat": "adaptive_card",
                "repeatReminders": False,
            },
            "goals": {
                "enabled": True,
                "reminderIntervalMinutes": 90,
                "workdayStartHour": 8,
                "workdayEndHour": 19,
                "endOfDayTime": "18:00",
                "sendToTeams": True,
            },
        }
        profiles = [
            {"profileId": "p1", "name": "Client A", "color": "#6366f1", "accountEmail": "a@client.com", "status": "online"},
            {"profileId": "p2", "name": "Personal", "color": "#10b981", "accountEmail": "me@outlook.com", "status": "stale"},
        ]

        with tempfile.TemporaryDirectory() as tmp:
            cfg = Path(tmp) / "config.json"
            cfg.write_text(json.dumps({"host": "127.0.0.1", "port": 47821, "token": "tok-12345678"}), encoding="utf-8")

            class FakeClient:
                def __init__(self) -> None:
                    self.config_path = cfg
                    self.updates: list[dict] = []

                def get_settings(self) -> dict:
                    return {"ok": True, "data": {"ok": True, "settings": sample}}

                def update_settings(self, payload: dict) -> dict:
                    self.updates.append(payload)
                    return {"ok": True, "data": {"ok": True, "settings": sample}}

                def test_llm(self, _payload: dict | None = None) -> dict:
                    return {"ok": True, "data": {"ok": True, "provider": "ollama", "model": "llama3.2", "latencyMs": 42}}

                def test_teams(self, _payload: dict | None = None) -> dict:
                    return {"ok": True, "data": {"ok": True, "status": 202}}

            fake = FakeClient()
            root = tk.Tk()
            root.withdraw()

            def pump(pred) -> None:
                for _ in range(150):
                    root.update()
                    if pred():
                        return
                    time.sleep(0.02)
                self.fail("Timed out waiting for SettingsWindow async update")

            try:
                win = settings_window.SettingsWindow.show(root, fake, get_profiles=lambda: profiles)
                pump(lambda: win.vars["provider"].get() == "gemini")

                self.assertIn("****1234", win.api_key_status.cget("text"))
                self.assertEqual(win.vars["vip_senders"].get(), "ceo@client.com, @vip.com")
                self.assertEqual(win._rows["base_url"].winfo_manager(), "")
                self.assertEqual(win._rows["api_key"].winfo_manager(), "grid")
                self.assertEqual(len(win._profile_rows), 2)

                same = settings_window.SettingsWindow.show(root, fake, get_profiles=lambda: profiles)
                self.assertIs(same, win)

                win.vars["provider"].set("ollama")
                root.update()
                self.assertEqual(win.vars["model"].get(), "llama3.2")
                self.assertEqual(win._rows["base_url"].winfo_manager(), "grid")

                payload = win.build_payload()
                self.assertEqual(payload["summarizer"]["provider"], "ollama")
                self.assertNotIn("apiKey", payload["summarizer"])
                self.assertEqual(payload["goals"]["endOfDayTime"], "18:00")
                self.assertIs(win.vars["pause_outside_workday"].get(), True)
                self.assertIs(payload["pauseRemindersOutsideWorkday"], True)
                win.vars["pause_outside_workday"].set(False)
                self.assertIs(win.build_payload()["pauseRemindersOutsideWorkday"], False)
                win.vars["pause_outside_workday"].set(True)

                win._test_llm()
                pump(lambda: "42 ms" in win.llm_status.cget("text"))

                win._test_teams()
                pump(lambda: "202" in win.teams_status.cget("text"))

                win._save()
                pump(lambda: len(fake.updates) >= 1)

                win._clear_api_key()
                pump(lambda: len(fake.updates) >= 2 and fake.updates[-1] == {"summarizer": {"clearApiKey": True}})

                self.assertTrue(bool(win.win.bind("<Escape>")))
                win.close()
                self.assertFalse(win.is_open())
                self.assertIsNone(settings_window.SettingsWindow._instance)
            finally:
                root.destroy()

    def test_widget_opens_settings(self) -> None:
        root = tk.Tk()
        root.withdraw()
        client = widget.BridgeClient(Path(tempfile.gettempdir()) / "nonexistent-mailpulse-cfg.json")
        app = widget.MailPulseDesktopWidget(root, client, smoke_test=False, start_poller=False)
        try:
            app._open_settings()
            self.assertIsNotNone(app._settings_window)
            self.assertTrue(app._settings_window.is_open())
            first = app._settings_window
            app._open_settings()
            self.assertIs(app._settings_window, first)
        finally:
            app.quit_app()


class RelativeTimeTickTest(unittest.TestCase):
    def test_relative_time_tick_updates_waiting_minutes_and_dnd_expiry_in_place(self) -> None:
        root = tk.Tk()
        root.withdraw()
        client = widget.BridgeClient(Path(tempfile.gettempdir()) / "nonexistent-mailpulse-cfg.json")
        app = widget.MailPulseDesktopWidget(root, client, smoke_test=False, start_poller=False)
        try:
            t0 = 1_700_000_000_000.0
            st = _sample_state(version=1, waiting_minutes=5)
            st["emails"][0]["receivedAt"] = t0 - 5 * 60_000
            st["emails"][0]["receivedDisplay"] = "Today, 3:00 PM"
            st["emails"][0]["hasExactTime"] = True
            app._handle_poll_result({"ok": True, "status": "connected", "data": st})
            app._toggle_expand(True)
            app.dnd_until_ms = int(t0 + 10 * 60_000)
            app._update_dnd_button(now_ms=t0)
            self.assertEqual(app._dnd_btn.cget("text"), "DND 10m")

            outer_id = str(app._email_card_refs["p1::c1"]["outer"])
            app._refresh_relative_times(now_ms=t0 + 2 * 60_000)
            self.assertEqual(str(app._email_card_refs["p1::c1"]["outer"]), outer_id)
            self.assertEqual(app._email_card_refs["p1::c1"]["time_lbl"].cget("text"), "Today, 3:00 PM · 7m")
            self.assertEqual(app._dnd_btn.cget("text"), "DND 8m")

            # Past DND expiry clears dnd_until_ms and resets button text
            app._refresh_relative_times(now_ms=t0 + 11 * 60_000)
            self.assertIsNone(app.dnd_until_ms)
            self.assertEqual(app._dnd_btn.cget("text"), "Mute")
        finally:
            app.quit_app()


if __name__ == "__main__":
    unittest.main()
