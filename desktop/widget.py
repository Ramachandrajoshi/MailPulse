"""MailPulse — Always-on-top Windows Desktop Corner Widget.

Zero third-party dependencies (Python 3 standard library + tkinter + Win32 ctypes).
Reads bridge/data/config.json automatically and floats above ALL Windows apps
(VS Code, Excel, Teams, desktop, etc.), not just inside Edge tabs.
"""

from __future__ import annotations

import os
from pathlib import Path
import queue
import shutil
import subprocess
import sys
import threading
import time
import tkinter as tk
from typing import Any, Callable

# Ensure repo root is importable when run directly (`python desktop/widget.py`)
# or loaded via importlib.util.spec_from_file_location (where __package__ is empty).
_ROOT_DIR = str(Path(__file__).resolve().parent.parent)
if _ROOT_DIR not in sys.path:
    sys.path.insert(0, _ROOT_DIR)

from desktop.cards import (
    build_email_card,
    get_loop_badge_text,
    get_toast_header_meta,
)
from desktop.client import (
    BridgeClient,
    clamp_saved_position_to_bounds,
    clamp_window_rect,
    compute_dnd_expiry,
    filter_emails,
    format_card_time,
    format_dnd_status,
    format_geometry,
    format_position,
    format_received_time,
    format_snooze_remaining,
    format_urgency_reason,
    format_wait,
    is_dnd_active,
    load_bridge_config,
    load_ui_prefs,
    save_ui_prefs,
    tomorrow_morning_ms,
)
from desktop.goals_tab import ensure_goals_skeleton, update_goals_tab
from desktop.settings_window import SettingsWindow
from desktop.theme import (
    BG_BASE,
    BG_BTN,
    BG_BTN_HOVER,
    BG_CARD,
    BG_DONE,
    BG_DONE_HOVER,
    BG_PRIMARY,
    BG_PRIMARY_HOVER,
    BG_SURFACE,
    BORDER_ACCENT,
    BORDER_SUBTLE,
    COLOR_CRITICAL,
    COLOR_HIGH,
    COLOR_OFFLINE,
    COLOR_OK,
    DEFAULT_CONFIG_PATH,
    DRAWER_HEIGHT,
    DRAWER_WIDTH,
    EDGE_MARGIN_PX,
    FALLBACK_POLL_INTERVAL_SEC,
    FG_MUTED,
    FG_PRIMARY,
    FG_SECONDARY,
    FG_TAG,
    PAGE_SIZE,
    POLL_INTERVAL_SEC,
    QUEUE_DRAIN_MS,
    ROOT_DIR,
    SSE_RECONNECT_BASE_SEC,
    SSE_RECONNECT_MAX_SEC,
    TOAST_AUTO_HIDE_MS,
    TOAST_WIDTH,
    make_button as _make_button,
    priority_color as _priority_color,
    update_button as _update_button,
)
from desktop.toasts import (
    hide_toast,
    reposition_toast,
    show_email_toast,
    show_goal_toast,
)
from desktop.win32 import (
    CREATE_NO_WINDOW,
    DWMWA_WINDOW_CORNER_PREFERENCE,
    DWMWCP_ROUND,
    ERROR_ALREADY_EXISTS,
    IDI_APPLICATION,
    MONITOR_DEFAULTTONEAREST,
    MUTEX_NAME,
    NIF_ICON,
    NIF_MESSAGE,
    NIF_TIP,
    NIM_ADD,
    NIM_DELETE,
    SM_CXVIRTUALSCREEN,
    SM_CYVIRTUALSCREEN,
    SM_XVIRTUALSCREEN,
    SM_YVIRTUALSCREEN,
    SPI_GETWORKAREA,
    SystemTrayIcon,
    WM_CLOSE,
    WM_DESTROY,
    WM_LBUTTONDBLCLK,
    WM_LBUTTONUP,
    WM_RBUTTONUP,
    WM_TRAYICON,
    WM_USER,
    acquire_single_instance_mutex,
    apply_win11_rounded_corners,
    enable_dpi_awareness,
    get_virtual_screen_bounds,
    get_work_area,
)

# ---------------------------------------------------------------------------
# Desktop Assistant Application
# ---------------------------------------------------------------------------

class MailPulseDesktopWidget:
    def __init__(
        self,
        root: tk.Tk,
        client: BridgeClient,
        smoke_test: bool = False,
        start_poller: bool = True,
        ui_prefs_path: str | Path | None = None,
    ):
        self.root = root
        self.client = client
        self.smoke_test = smoke_test
        self._interactive = start_poller and not smoke_test

        self.ui_queue: queue.Queue[tuple[str, Any]] = queue.Queue()
        self.stop_event = threading.Event()
        self.refresh_event = threading.Event()

        # App state
        self.expanded = False
        self.pinned = True
        self.hidden = False
        self.dnd_until_ms: int | None = None
        self.active_tab = "needsReply"  # needsReply | goals | allUnread | snoozed | filtered
        self.profile_filter: str | None = None
        self.open_snooze_id: str | None = None
        self.conn_status = "offline" if not smoke_test else "connected"
        self.conn_message = "Connecting to local MailPulse bridge…"
        self.state: dict[str, Any] | None = None
        self._version_lock = threading.Lock()
        self._last_version = -1
        self.notice_text = ""
        self._notice_after_id: str | None = None
        self._pending_actions = 0
        self._action_seq = 0
        self._visible_limit = PAGE_SIZE
        self._current_visible_emails: list[dict[str, Any]] = []

        # Toast tracking
        self.toast_win: tk.Toplevel | None = None
        self._toast_after_id: str | None = None
        self.seen_toast_keys: set[str] = set()
        self.toast_email: dict[str, Any] | None = None
        self.goal_entry_var = tk.StringVar(value="")
        self.search_query_var = tk.StringVar(value="")

        # UI preferences persistence (isolated from nonexistent temp test config paths)
        if ui_prefs_path is not None:
            self._ui_prefs_path: Path | None = Path(ui_prefs_path)
        elif not smoke_test and (
            client.config_path == DEFAULT_CONFIG_PATH or client.config_path.exists()
        ):
            self._ui_prefs_path = client.config_path.parent / "widget-ui.json"
        else:
            self._ui_prefs_path = None

        # Drag state
        self._drag_origin: tuple[int, int, int, int] | None = None
        self._drag_moved = False
        self.anchor_pos: tuple[int, int] | None = None  # bottom-right (x2, y2) of window
        self._last_geom: tuple[int, int, int, int] | None = None  # (w, h, x, y)
        self._saved_pos: tuple[int, int] | None = None
        self._tray: SystemTrayIcon | None = None
        self._settings_window: SettingsWindow | None = None
        self._relative_tick_after_id: str | None = None

        # Restore persisted UI preferences before initial window placement
        self._load_ui_prefs()

        # Main window setup
        self.root.title("MailPulse")
        self.root.overrideredirect(True)
        self.root.attributes("-topmost", self.pinned)
        try:
            self.root.attributes("-alpha", 0.96)
        except tk.TclError:
            pass
        self.root.configure(bg=BORDER_SUBTLE)

        # Inner container gives a crisp 1px border
        self.shell = tk.Frame(self.root, bg=BG_BASE)
        self.shell.pack(fill="both", expand=True, padx=1, pady=1)

        # Persistent UI references and diff signatures
        self._rendered_mode: str | None = None
        self._pill_row: tk.Frame | None = None
        self._pill_dot: tk.Label | None = None
        self._pill_label: tk.Label | None = None
        self._pill_dnd_btn: tk.Label | None = None
        self._pill_profile_dots: list[tk.Label] = []
        self._pill_close_btn: tk.Label | None = None
        self._pill_sig: tuple[Any, ...] | None = None

        self._pin_btn: tk.Label | None = None
        self._pin_sig: bool | None = None
        self._dnd_btn: tk.Label | None = None
        self._dnd_sig: str | None = None
        self._chips_wrapper: tk.Frame | None = None
        self._chips_row: tk.Frame | None = None
        self._chips_sig: tuple[Any, ...] | None = None
        self._tabs_row: tk.Frame | None = None
        self._tab_buttons: dict[str, tk.Label] = {}
        self._tabs_sig: dict[str, tuple[str, bool]] = {}
        self._search_row: tk.Frame | None = None
        self._search_entry: tk.Entry | None = None
        self._search_clear_btn: tk.Label | None = None
        self._offline_banner: tk.Frame | None = None
        self._offline_label: tk.Label | None = None
        self._offline_sig: tuple[bool, str] | None = None
        self._notice_footer: tk.Frame | None = None
        self._notice_label: tk.Label | None = None
        self._notice_sig: str | None = None
        self._list_container: tk.Frame | None = None
        self._on_mousewheel: Callable[[tk.Event[Any]], None] | None = None

        # Scroll references for drawer
        self._canvas: tk.Canvas | None = None
        self._canvas_window: int | None = None
        self._cards_frame: tk.Frame | None = None

        self._content_sig: tuple[Any, ...] | None = None
        self._email_struct_sig: tuple[Any, ...] | None = None
        self._email_card_refs: dict[str, dict[str, Any]] = {}
        self._rendered_card_order: list[str] = []
        self._empty_label: tk.Label | None = None
        self._filtered_bar: tk.Frame | None = None
        self._filtered_bar_label: tk.Label | None = None
        self._filtered_bar_sig: int | None = None
        self._show_more_btn: tk.Label | None = None
        self._show_more_sig: int | None = None
        self._last_tab_filter: tuple[Any, ...] | None = None

        self._goals_widgets: dict[str, Any] | None = None
        self._goals_sc_sig: tuple[Any, ...] | None = None
        self._goals_list_sig: tuple[Any, ...] | None = None
        self._goals_entry: tk.Entry | None = None

        # Global bindings (single root-level mouse wheel + keyboard shortcuts)
        self.root.bind("<MouseWheel>", self._handle_root_mousewheel)
        self.root.bind("<Escape>", self._on_escape_key)
        self.root.bind("<Control-f>", self._on_ctrl_f_key)
        self.root.bind("<Control-F>", self._on_ctrl_f_key)
        self.root.bind("<Return>", self._on_return_key)

        if self.smoke_test:
            self._seed_smoke_state()

        self._render_main()
        apply_win11_rounded_corners(self.root)
        self.root.protocol("WM_DELETE_WINDOW", self._on_close_requested)

        if not self.smoke_test and start_poller:
            self._poller = threading.Thread(target=self._poll_loop, daemon=True)
            self._poller.start()
            self._sse_thread = threading.Thread(target=self._sse_loop, daemon=True)
            self._sse_thread.start()
            self._start_tray_icon()
            self.root.after(QUEUE_DRAIN_MS, self._drain_queue)
            self._relative_tick_after_id = self.root.after(60_000, self._relative_time_tick)
        elif self.smoke_test:
            # Render both pill and expanded drawer to verify layout, then exit 0
            self.root.after(120, self._smoke_step_expand)

    def _seed_smoke_state(self) -> None:
        self.state = {
            "version": 1,
            "profiles": [
                {"profileId": "p1", "name": "Client A", "color": "#6366f1", "status": "online", "watchingInbox": True, "accountEmail": "a@client.com"},
                {"profileId": "p2", "name": "Personal", "color": "#10b981", "status": "stale", "watchingInbox": True, "accountEmail": "me@outlook.com"},
            ],
            "emails": [
                {
                    "id": "p1::c1",
                    "profileId": "p1",
                    "profileName": "Client A",
                    "profileColor": "#6366f1",
                    "sender": "Sarah Chen",
                    "subject": "Approval needed: Q1 rollout window by EOD",
                    "summary": "Could you please approve the production rollout window before 5 PM today?",
                    "actionTag": "Approval needed",
                    "priority": "critical",
                    "waitingMinutes": 14,
                    "summarySource": "local",
                }
            ],
            "allUnread": [],
            "snoozed": [],
            "dueReminders": [],
            "counts": {"needsReply": 1, "critical": 1, "high": 0, "snoozed": 0, "unread": 1},
        }

    def _smoke_step_expand(self) -> None:
        self.expanded = True
        self._render_main()
        apply_win11_rounded_corners(self.root)
        self.root.update_idletasks()
        self.root.after(200, self.quit_app)

    # ------------------------------------------------------------------
    # Background networking
    # ------------------------------------------------------------------

    def _handle_root_mousewheel(self, event: tk.Event[Any]) -> None:
        if self.expanded and self._canvas and self._canvas.winfo_exists() and self._canvas.winfo_ismapped():
            self._canvas.yview_scroll(int(-1 * (event.delta / 120)), "units")

    def _load_ui_prefs(self) -> None:
        if not self._ui_prefs_path:
            return
        prefs = load_ui_prefs(self._ui_prefs_path)
        if not prefs:
            return
        if isinstance(prefs.get("pinned"), bool):
            self.pinned = prefs["pinned"]
        if isinstance(prefs.get("expanded"), bool) and not self.smoke_test:
            self.expanded = prefs["expanded"]
        dnd = prefs.get("dndUntilMs")
        if is_dnd_active(dnd):
            self.dnd_until_ms = int(float(dnd))
        else:
            self.dnd_until_ms = None
        sx = prefs.get("x")
        sy = prefs.get("y")
        if isinstance(sx, (int, float)) and isinstance(sy, (int, float)):
            self._saved_pos = (int(sx), int(sy))
        ax = prefs.get("anchorX")
        ay = prefs.get("anchorY")
        if isinstance(ax, (int, float)) and isinstance(ay, (int, float)):
            self.anchor_pos = (int(ax), int(ay))

    def _save_ui_prefs(self) -> None:
        if not self._ui_prefs_path or self.smoke_test:
            return
        data: dict[str, Any] = {
            "expanded": bool(self.expanded),
            "pinned": bool(self.pinned),
            "dndUntilMs": self.dnd_until_ms if is_dnd_active(self.dnd_until_ms) else None,
        }
        if self._last_geom is not None:
            _w, _h, gx, gy = self._last_geom
            data["x"] = int(gx)
            data["y"] = int(gy)
        if self.anchor_pos is not None:
            data["anchorX"] = int(self.anchor_pos[0])
            data["anchorY"] = int(self.anchor_pos[1])
        save_ui_prefs(self._ui_prefs_path, data)

    def _start_tray_icon(self) -> None:
        if os.name != "nt":
            return
        try:
            tray = SystemTrayIcon(
                tooltip="MailPulse — Outlook Assistant",
                on_left_click=lambda: self.ui_queue.put(("tray_toggle", None)),
                on_right_click=lambda x, y: self.ui_queue.put(("tray_menu", (x, y))),
            )
            if tray.start():
                self._tray = tray
        except Exception:
            self._tray = None

    def _poll_loop(self) -> None:
        while not self.stop_event.is_set():
            seq = self._action_seq
            res = self.client.fetch_state(since_version=self.last_version)
            self.ui_queue.put(("poll", (res, seq)))
            self.refresh_event.wait(timeout=FALLBACK_POLL_INTERVAL_SEC)
            self.refresh_event.clear()

    def _sse_loop(self) -> None:
        backoff = SSE_RECONNECT_BASE_SEC
        while not self.stop_event.is_set():
            def on_sse_event(ev_name: str, _data: str) -> None:
                if ev_name in ("hello", "update", "focus"):
                    self.refresh_event.set()

            reason = self.client.stream_events(self.stop_event, on_sse_event, timeout_sec=45.0)
            if self.stop_event.is_set() or reason == "stopped":
                break
            if reason == "eof":
                backoff = SSE_RECONNECT_BASE_SEC
            self.stop_event.wait(timeout=backoff)
            backoff = min(SSE_RECONNECT_MAX_SEC, backoff * 2.0)

    def _trigger_refresh(self, force: bool = False) -> None:
        if force:
            self.last_version = -1
        self.refresh_event.set()

    @property
    def last_version(self) -> int:
        with self._version_lock:
            return self._last_version

    @last_version.setter
    def last_version(self, value: int) -> None:
        with self._version_lock:
            self._last_version = int(value)

    def _bump_last_version(self, candidate: int) -> None:
        with self._version_lock:
            self._last_version = max(self._last_version, int(candidate))

    def _run_goal_mutation(self, fn: Callable[[], dict[str, Any]], msg: str) -> None:
        self._action_seq += 1
        self._pending_actions += 1
        self._run_async(fn, "goal_done", meta=msg)

    def _run_async(self, fn: Callable[[], dict[str, Any]], tag: str, meta: Any = None) -> None:
        def worker() -> None:
            try:
                res = fn()
            except Exception as exc:
                res = {"ok": False, "error": str(exc)}
            self.ui_queue.put((tag, (res, meta)))

        threading.Thread(target=worker, daemon=True).start()

    def _drain_queue(self) -> None:
        if self.stop_event.is_set():
            return
        try:
            while True:
                kind, payload = self.ui_queue.get_nowait()
                if kind == "poll":
                    if isinstance(payload, tuple) and len(payload) == 2:
                        res, seq = payload
                        self._handle_poll_result(res, seq=seq)
                    else:
                        self._handle_poll_result(payload)
                elif kind == "action_done":
                    res, action = payload
                    self._pending_actions = max(0, self._pending_actions - 1)
                    if res.get("ok"):
                        if isinstance(res.get("data"), dict) and res["data"].get("version") is not None:
                            try:
                                self._bump_last_version(int(res["data"]["version"]))
                            except (TypeError, ValueError):
                                pass
                        if self._pending_actions == 0:
                            self._trigger_refresh(force=False)
                    else:
                        self._show_notice(res.get("error") or "Action failed — syncing")
                        self._trigger_refresh(force=True)
                elif kind == "open_done":
                    res, profile_name = payload
                    if res.get("ok"):
                        self._show_notice(f"Opening in {profile_name}…")
                    else:
                        self._show_notice(res.get("error") or "Could not notify Edge profile")
                elif kind == "goal_done":
                    res, msg = payload
                    self._pending_actions = max(0, self._pending_actions - 1)
                    if res.get("ok"):
                        data = res.get("data")
                        applied_inline = False
                        if isinstance(data, dict):
                            if data.get("version") is not None:
                                try:
                                    self._bump_last_version(int(data["version"]))
                                except (TypeError, ValueError):
                                    pass
                            if isinstance(self.state, dict) and isinstance(data.get("goals"), list) and isinstance(data.get("scorecard"), dict):
                                self.state["goals"] = data["goals"]
                                self.state["goalScorecard"] = data["scorecard"]
                                counts = self.state.setdefault("counts", {})
                                counts["goalsDone"] = data["scorecard"].get("goalsDone", 0)
                                counts["goalsTotal"] = data["scorecard"].get("goalsTotal", 0)
                                counts["goalsPending"] = data["scorecard"].get("goalsPending", 0)
                                self._render_main()
                                applied_inline = True
                        if msg:
                            self._show_notice(msg)
                        if self._pending_actions == 0:
                            self._trigger_refresh(force=not applied_inline)
                    else:
                        self._show_notice(res.get("error") or "Goal action failed")
                        self._trigger_refresh(force=True)
                elif kind == "recap_done":
                    res, msg = payload
                    if res.get("ok"):
                        if msg:
                            self._show_notice(msg)
                    else:
                        self._show_notice(res.get("error") or "Could not send recap")
                elif kind == "draft_done":
                    res, _eid = payload
                    if res.get("ok") and isinstance(res.get("data"), dict) and res["data"].get("draft"):
                        draft_text = str(res["data"]["draft"])
                        self._copy_to_clipboard(draft_text)
                        self._show_notice("Reply copied to clipboard!")
                    else:
                        self._show_notice(res.get("error") or "Could not draft reply")
                elif kind == "tray_toggle":
                    self._toggle_visibility()
                elif kind == "tray_menu":
                    tx, ty = payload
                    self._popup_context_menu(tx, ty)
        except queue.Empty:
            pass
        if not self.stop_event.is_set():
            self.root.after(QUEUE_DRAIN_MS, self._drain_queue)

    def _handle_poll_result(self, res: dict[str, Any], seq: int | None = None) -> None:
        if seq is not None and (seq < self._action_seq or self._pending_actions > 0):
            return
        status = res.get("status") or ("connected" if res.get("ok") else "offline")
        prev_status = self.conn_status
        self.conn_status = status

        if not res.get("ok"):
            self.conn_message = res.get("error") or "Bridge offline. Run start-bridge.bat."
            if prev_status != status:
                self._render_main()
            return

        data = res.get("data") or {}
        if data.get("unchanged"):
            if prev_status != status:
                self._render_main()
            return

        self.last_version = int(data.get("version") or self.last_version)
        self.state = data
        self.conn_message = ""
        self._render_main()
        self._maybe_show_toast(data)

    # ------------------------------------------------------------------
    # Actions
    # ------------------------------------------------------------------

    def _show_notice(self, text: str) -> None:
        self.notice_text = text
        if self._notice_after_id:
            try:
                self.root.after_cancel(self._notice_after_id)
            except tk.TclError:
                pass
        if self.expanded and self._rendered_mode == "drawer":
            self._update_notice_footer()
        self._notice_after_id = self.root.after(3000, self._clear_notice)

    def _clear_notice(self) -> None:
        self._notice_after_id = None
        self.notice_text = ""
        if self.expanded and self._rendered_mode == "drawer":
            self._update_notice_footer()

    def _apply_optimistic_email_action(self, email_id: str, action: str) -> None:
        if not isinstance(self.state, dict):
            return
        counts = self.state.setdefault("counts", {})
        target_item: dict[str, Any] | None = None
        removed_from: list[str] = []

        for key in ("emails", "allUnread", "snoozed", "filtered", "dueReminders"):
            lst = self.state.get(key)
            if not isinstance(lst, list):
                continue
            new_lst = []
            removed = False
            for item in lst:
                if isinstance(item, dict) and str(item.get("id") or "") == email_id:
                    target_item = target_item or item
                    removed = True
                    continue
                new_lst.append(item)
            if removed:
                self.state[key] = new_lst
                removed_from.append(key)

        if target_item is None:
            return

        prio = str(target_item.get("priority") or "normal")
        if "emails" in removed_from:
            counts["needsReply"] = max(0, int(counts.get("needsReply") or 0) - 1)
            if prio == "critical":
                counts["critical"] = max(0, int(counts.get("critical") or 0) - 1)
            elif prio == "high":
                counts["high"] = max(0, int(counts.get("high") or 0) - 1)
        if "allUnread" in removed_from:
            counts["unread"] = max(0, int(counts.get("unread") or 0) - 1)
        if "snoozed" in removed_from:
            counts["snoozed"] = max(0, int(counts.get("snoozed") or 0) - 1)
        if "filtered" in removed_from:
            counts["filtered"] = max(0, int(counts.get("filtered") or 0) - 1)

        if action == "snooze":
            snoozed = self.state.setdefault("snoozed", [])
            snoozed.append(dict(target_item))
            counts["snoozed"] = int(counts.get("snoozed") or 0) + 1
        elif action == "mute_sender":
            flt = self.state.setdefault("filtered", [])
            muted = dict(target_item, isNoise=True, needsReply=False, actionTag="Filtered")
            flt.insert(0, muted)
            counts["filtered"] = int(counts.get("filtered") or 0) + 1
        elif action == "boost":
            emails = self.state.setdefault("emails", [])
            rescued = dict(target_item, boosted=True, isNoise=False, needsReply=True)
            emails.insert(0, rescued)
            counts["needsReply"] = int(counts.get("needsReply") or 0) + 1
            if prio == "critical":
                counts["critical"] = int(counts.get("critical") or 0) + 1
            elif prio == "high":
                counts["high"] = int(counts.get("high") or 0) + 1

    def _perform_action(
        self,
        email_id: str,
        action: str,
        minutes: int | None = None,
        until: int | None = None,
    ) -> None:
        self.open_snooze_id = None
        if self.toast_email and self.toast_email.get("id") == email_id:
            self._hide_toast()

        # Optimistic UI update: card vanishes immediately (< 15 ms) without waiting on HTTP
        self._apply_optimistic_email_action(email_id, action)
        notice_map = {
            "done": "Marked done",
            "snooze": "Snoozed",
            "unsnooze": "Unsnoozed",
            "dismiss": "Dismissed",
            "mute_sender": "Muted sender",
            "boost": "Kept in Needs Reply",
            "unboost": "Unpinned",
        }
        if action in notice_map:
            self._show_notice(notice_map[action])
        self._render_main()

        self._action_seq += 1
        self._pending_actions += 1
        self._run_async(
            lambda: self.client.send_action(email_id, action, minutes=minutes, until=until),
            "action_done",
            meta=action,
        )

    def _dismiss_all_filtered(self) -> None:
        if isinstance(self.state, dict):
            self.state["filtered"] = []
            counts = self.state.setdefault("counts", {})
            counts["filtered"] = 0
        self._visible_limit = PAGE_SIZE
        self._show_notice("Cleared all filtered")
        self._render_main()

        self._action_seq += 1
        self._pending_actions += 1
        self._run_async(lambda: self.client.dismiss_filtered(), "action_done", meta="dismiss_filtered")

    def _perform_goal_action(self, goal_id: str, action: str, msg: str) -> None:
        if isinstance(self.state, dict) and isinstance(self.state.get("goals"), list):
            goals = self.state["goals"]
            if action == "toggle":
                for g in goals:
                    if str(g.get("id") or "") == goal_id:
                        g["done"] = not bool(g.get("done"))
                        break
            elif action == "delete":
                self.state["goals"] = [g for g in goals if str(g.get("id") or "") != goal_id]
            goals_after = self.state["goals"]
            done_cnt = sum(1 for g in goals_after if g.get("done"))
            total_cnt = len(goals_after)
            sc = self.state.setdefault("goalScorecard", {})
            sc["goalsDone"] = done_cnt
            sc["goalsTotal"] = total_cnt
            sc["goalsPending"] = max(0, total_cnt - done_cnt)
            counts = self.state.setdefault("counts", {})
            counts["goalsDone"] = done_cnt
            counts["goalsTotal"] = total_cnt
            counts["goalsPending"] = max(0, total_cnt - done_cnt)
            self._render_main()

        self._run_goal_mutation(lambda: self.client.goal_action(goal_id, action), msg)

    def _open_email(self, email: dict[str, Any]) -> None:
        if self.toast_email and self.toast_email.get("id") == email.get("id"):
            self._hide_toast()
        profile_id = str(email.get("profileId") or "")
        email_id = email.get("id")
        profile_name = str(email.get("profileName") or "Edge")
        if not profile_id:
            self._show_notice("Missing profile ID for this email")
            return
        self._show_notice(f"Switching to {profile_name}…")
        self._run_async(
            lambda: self.client.focus_profile(profile_id, email_id=email_id),
            "open_done",
            meta=profile_name,
        )

    def _toggle_expand(self, expand: bool | None = None) -> None:
        target = (not self.expanded) if expand is None else expand
        if target == self.expanded:
            return
        self.expanded = target
        self.open_snooze_id = None
        if self.expanded:
            self._hide_toast()
            self._trigger_refresh(force=False)
        self._render_main()
        apply_win11_rounded_corners(self.root)
        self._save_ui_prefs()

    def _toggle_pin(self) -> None:
        self.pinned = not self.pinned
        self.root.attributes("-topmost", self.pinned)
        if self.toast_win and self.toast_win.winfo_exists():
            self.toast_win.attributes("-topmost", self.pinned)
        if self._rendered_mode == "drawer":
            self._update_pin_button()
        self._save_ui_prefs()

    def _set_dnd(self, mode: str) -> None:
        self.dnd_until_ms = compute_dnd_expiry(mode)
        if is_dnd_active(self.dnd_until_ms):
            self._hide_toast()
            status_lbl = format_dnd_status(self.dnd_until_ms)
            self._show_notice(f"Notifications muted: {status_lbl}")
        else:
            self._show_notice("DND turned off")
        self._update_dnd_button()
        if self._rendered_mode == "pill":
            self._update_pill_ui()
        self._save_ui_prefs()

    def _update_dnd_button(self, now_ms: float | None = None) -> None:
        now = time.time() * 1000.0 if now_ms is None else float(now_ms)
        active = is_dnd_active(self.dnd_until_ms, now_ms=now)
        if not active and self.dnd_until_ms is not None:
            self.dnd_until_ms = None
        if active and self.dnd_until_ms is not None:
            diff_min = max(1, round((float(self.dnd_until_ms) - now) / 60000.0))
            label = f"DND {diff_min}m" if diff_min <= 90 else "DND"
        else:
            label = "Mute"
        if not self._dnd_btn or self._dnd_sig == label:
            return
        self._dnd_sig = label
        _update_button(
            self._dnd_btn,
            text=label,
            fg="#fcd34d" if active else FG_MUTED,
        )

    def _popup_dnd_menu(self, event: tk.Event[Any] | None = None) -> None:
        menu = tk.Menu(self.root, tearoff=0, bg=BG_SURFACE, fg=FG_PRIMARY, activebackground=BG_PRIMARY, activeforeground="#ffffff")
        menu.add_command(label="DND 1h", command=lambda: self._set_dnd("1h"))
        menu.add_command(label="DND until tomorrow (9 AM)", command=lambda: self._set_dnd("tomorrow"))
        menu.add_separator()
        menu.add_command(label="Off", command=lambda: self._set_dnd("off"))
        x = event.x_root if event is not None else self.root.winfo_rootx() + 20
        y = event.y_root if event is not None else self.root.winfo_rooty() + 28
        try:
            menu.tk_popup(x, y)
        finally:
            menu.grab_release()

    def _copy_to_clipboard(self, text: str) -> None:
        try:
            self.root.clipboard_clear()
            self.root.clipboard_append(text)
            self.root.update_idletasks()
        except tk.TclError:
            pass

    def _copy_pairing_token(self) -> None:
        cfg = load_bridge_config(self.client.config_path)
        if not cfg or not cfg.get("token"):
            self._show_notice("Pairing token not found in config.json")
            return
        self._copy_to_clipboard(str(cfg["token"]))
        self._show_notice("Pairing token copied!")

    def _open_log_file(self, filename: str) -> None:
        log_path = self.client.config_path.parent / filename
        if not log_path.exists():
            self._show_notice(f"{filename} not created yet")
            return
        try:
            if os.name == "nt":
                os.startfile(str(log_path))  # type: ignore[attr-defined]
            else:
                subprocess.Popen(["xdg-open", str(log_path)])
        except Exception as exc:
            self._show_notice(f"Could not open log: {exc}")

    def _restart_bridge(self) -> None:
        data_dir = self.client.config_path.parent
        daemon_json = data_dir / "daemon.json"
        if daemon_json.exists():
            try:
                sig = data_dir / "restart-bridge.signal"
                sig.write_text("restart", encoding="utf-8")
                self._show_notice("Restarting bridge via daemon…")
                return
            except OSError:
                pass
        def do_restart() -> dict[str, Any]:
            self.client.shutdown_bridge()
            time.sleep(0.4)
            node_exe = shutil.which("node")
            if not node_exe:
                return {"ok": False, "error": "node not found in PATH"}
            try:
                subprocess.Popen(
                    [node_exe, str(ROOT_DIR / "bridge" / "server.js")],
                    cwd=str(ROOT_DIR),
                    stdin=subprocess.DEVNULL,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    creationflags=CREATE_NO_WINDOW,
                )
                return {"ok": True}
            except Exception as exc:
                return {"ok": False, "error": str(exc)}
        self._run_async(do_restart, "recap_done", meta="Bridge restarted")

    def _toggle_visibility(self, show: bool | None = None) -> None:
        target_hidden = (not self.hidden) if show is None else (not show)
        self.hidden = target_hidden
        try:
            if self.hidden:
                self._hide_toast()
                self.root.withdraw()
            else:
                self.root.deiconify()
                self.root.attributes("-topmost", self.pinned)
                self.root.lift()
        except tk.TclError:
            pass

    def _open_settings(self) -> None:
        self._settings_window = SettingsWindow.show(
            self.root,
            self.client,
            get_profiles=lambda: list((self.state or {}).get("profiles") or []),
            on_saved=self._on_settings_saved,
        )

    def _on_settings_saved(self) -> None:
        self._show_notice("Settings saved")
        self._trigger_refresh(force=True)

    def _popup_context_menu(self, x: int, y: int) -> None:
        menu = tk.Menu(self.root, tearoff=0, bg=BG_SURFACE, fg=FG_PRIMARY, activebackground=BG_PRIMARY, activeforeground="#ffffff")
        menu.add_command(
            label="Show Widget" if self.hidden else "Hide Widget",
            command=self._toggle_visibility,
        )
        menu.add_command(label="Settings…", command=self._open_settings)
        menu.add_separator()
        dnd_sub = tk.Menu(menu, tearoff=0, bg=BG_SURFACE, fg=FG_PRIMARY, activebackground=BG_PRIMARY, activeforeground="#ffffff")
        dnd_sub.add_command(label="DND 1h", command=lambda: self._set_dnd("1h"))
        dnd_sub.add_command(label="DND until tomorrow (9 AM)", command=lambda: self._set_dnd("tomorrow"))
        dnd_sub.add_command(label="Off", command=lambda: self._set_dnd("off"))
        menu.add_cascade(label="Do Not Disturb", menu=dnd_sub)
        menu.add_separator()
        menu.add_command(label="Copy Pairing Token", command=self._copy_pairing_token)
        menu.add_command(label="Open Bridge Log", command=lambda: self._open_log_file("bridge.log"))
        menu.add_command(label="Open Widget Log", command=lambda: self._open_log_file("widget.log"))
        menu.add_command(label="Restart Bridge", command=self._restart_bridge)
        menu.add_separator()
        menu.add_command(label="Quit MailPulse (Stop Bridge & Widget)", command=self.quit_mailpulse)
        try:
            menu.tk_popup(int(x), int(y))
        finally:
            menu.grab_release()

    def _draft_reply_for_email(self, email_id: str) -> None:
        self._show_notice("Drafting reply…")
        self._run_async(lambda i=email_id: self.client.draft_reply(i), "draft_done", meta=email_id)

    def _on_escape_key(self, _event: tk.Event[Any] | None = None) -> str | None:
        if self.expanded:
            self._toggle_expand(False)
            return "break"
        return None

    def _on_ctrl_f_key(self, _event: tk.Event[Any] | None = None) -> str:
        if not self.expanded:
            self._toggle_expand(True)
        if self.active_tab == "goals":
            self.active_tab = "needsReply"
            self._render_main()
        if self._search_entry and self._search_entry.winfo_exists():
            try:
                self.root.focus_force()
                self._search_entry.focus_set()
                self._search_entry.selection_range(0, tk.END)
            except tk.TclError:
                pass
        return "break"

    def _on_return_key(self, _event: tk.Event[Any] | None = None) -> str | None:
        focused = self.root.focus_get()
        if self.active_tab == "goals" and focused is self._goals_entry:
            return None
        if self.expanded and self._current_visible_emails:
            self._open_email(self._current_visible_emails[0])
            return "break"
        return None

    def _on_close_requested(self) -> None:
        if self._interactive:
            self.quit_mailpulse()
        else:
            self.quit_app()

    def quit_mailpulse(self) -> None:
        """Cleanly stop both the bridge/daemon and the desktop widget."""
        data_dir = self.client.config_path.parent
        try:
            if (data_dir / "daemon.json").exists():
                (data_dir / "stop.signal").write_text("stop", encoding="utf-8")
        except OSError:
            pass
        try:
            self.client.shutdown_bridge()
        except Exception:
            pass
        self.quit_app()

    def _relative_time_tick(self) -> None:
        self._relative_tick_after_id = None
        if self.stop_event.is_set():
            return
        self._refresh_relative_times()
        try:
            self._relative_tick_after_id = self.root.after(60_000, self._relative_time_tick)
        except tk.TclError:
            pass

    def _refresh_relative_times(self, now_ms: float | None = None) -> None:
        now = time.time() * 1000.0 if now_ms is None else float(now_ms)

        if self.dnd_until_ms is not None:
            if not is_dnd_active(self.dnd_until_ms, now_ms=now):
                self.dnd_until_ms = None
                if self._rendered_mode == "drawer":
                    self._update_dnd_button(now_ms=now)
                elif self._rendered_mode == "pill":
                    self._update_pill_ui()
                self._save_ui_prefs()
            elif self._rendered_mode == "drawer":
                self._update_dnd_button(now_ms=now)

        if isinstance(self.state, dict):
            seen_ids: set[int] = set()
            for key in ("emails", "allUnread", "snoozed", "filtered"):
                items = self.state.get(key)
                if not isinstance(items, list):
                    continue
                for email in items:
                    if not isinstance(email, dict) or id(email) in seen_ids:
                        continue
                    seen_ids.add(id(email))
                    effective_ts = email.get("receivedAt")
                    if not isinstance(effective_ts, (int, float)):
                        effective_ts = email.get("firstSeenAt")
                    if isinstance(effective_ts, (int, float)):
                        email["waitingMinutes"] = max(0, int((now - float(effective_ts)) // 60000))

        if self.expanded and self._rendered_mode == "drawer" and self._email_card_refs and self.active_tab != "goals":
            mode = (
                "active"
                if self.active_tab == "needsReply"
                else "allUnread"
                if self.active_tab == "allUnread"
                else "filtered"
                if self.active_tab == "filtered"
                else "snoozed"
            )
            any_updated = False
            for email in self._current_visible_emails:
                eid = str(email.get("id") or "")
                ref = self._email_card_refs.get(eid)
                if not ref:
                    continue
                right_txt = format_card_time(email, mode, now_ms=now)
                if ref["right_txt"] != right_txt:
                    try:
                        ref["time_lbl"].configure(text=right_txt)
                    except tk.TclError:
                        continue
                    ref["right_txt"] = right_txt
                    any_updated = True
            if any_updated:
                self._content_sig = None

    def quit_app(self) -> None:
        self.stop_event.set()
        self.refresh_event.set()
        if self._relative_tick_after_id is not None:
            try:
                self.root.after_cancel(self._relative_tick_after_id)
            except tk.TclError:
                pass
            self._relative_tick_after_id = None
        self._hide_toast()
        if self._settings_window is not None:
            try:
                self._settings_window.close()
            except Exception:
                pass
            self._settings_window = None
        if self._tray is not None:
            try:
                self._tray.stop()
            except Exception:
                pass
            self._tray = None
        try:
            self.client.close()
        except Exception:
            pass
        try:
            self.root.destroy()
        except tk.TclError:
            pass

    # ------------------------------------------------------------------
    # Positioning & dragging
    # ------------------------------------------------------------------

    def _get_work_area(self, point: tuple[int, int] | None = None) -> tuple[int, int, int, int]:
        return get_work_area(self.root, point=point)

    def _current_reference_point(self) -> tuple[int, int] | None:
        if self._last_geom is not None:
            w, h, x, y = self._last_geom
            return (x + w // 2, y + h // 2)
        if self.anchor_pos is not None:
            return self.anchor_pos
        return None

    def _place_window(self, width: int, height: int, force: bool = False) -> None:
        if self._drag_origin is not None:
            return
        if (
            not force
            and self._last_geom is not None
            and self._last_geom[0] == width
            and self._last_geom[1] == height
        ):
            return

        work_area = self._get_work_area(point=self._current_reference_point())
        if self._last_geom is None and self._saved_pos is not None:
            vbounds = get_virtual_screen_bounds(self.root)
            x, y, new_anchor = clamp_saved_position_to_bounds(
                self._saved_pos[0],
                self._saved_pos[1],
                width,
                height,
                vbounds,
                work_area=work_area,
            )
            self._saved_pos = None
        else:
            x, y, new_anchor = clamp_window_rect(width, height, self.anchor_pos, work_area)
        next_geom = (width, height, x, y)
        if force or self._last_geom != next_geom:
            self.root.geometry(format_geometry(width, height, x, y))
        self._last_geom = next_geom
        self.anchor_pos = new_anchor

    def _bind_drag(self, widget: tk.Misc, click_callback: Callable[[], None] | None = None) -> None:
        def on_press(event: tk.Event[Any]) -> None:
            self._drag_origin = (event.x_root, event.y_root, self.root.winfo_x(), self.root.winfo_y())
            self._drag_moved = False

        def on_motion(event: tk.Event[Any]) -> None:
            if not self._drag_origin:
                return
            sx, sy, wx, wy = self._drag_origin
            dx = event.x_root - sx
            dy = event.y_root - sy
            if abs(dx) > 4 or abs(dy) > 4:
                self._drag_moved = True
            if self._drag_moved:
                nx = wx + dx
                ny = wy + dy
                w = self.root.winfo_width()
                h = self.root.winfo_height()
                if w <= 1 and self._last_geom is not None:
                    w = self._last_geom[0]
                if h <= 1 and self._last_geom is not None:
                    h = self._last_geom[1]
                self.root.geometry(format_position(nx, ny))
                self._last_geom = (w, h, nx, ny)
                self.anchor_pos = (nx + w, ny + h)
                self._reposition_toast()

        def on_release(_event: tk.Event[Any]) -> None:
            moved = self._drag_moved
            self._drag_origin = None
            self._drag_moved = False
            if moved:
                self._save_ui_prefs()
            elif click_callback:
                click_callback()

        widget.bind("<ButtonPress-1>", on_press)
        widget.bind("<B1-Motion>", on_motion)
        widget.bind("<ButtonRelease-1>", on_release)

    # ------------------------------------------------------------------
    # Toast notifications (floating above collapsed pill)
    # ------------------------------------------------------------------

    def _maybe_show_toast(self, state: dict[str, Any]) -> None:
        if self.expanded or self.hidden:
            return
        if is_dnd_active(self.dnd_until_ms):
            return
        if self.dnd_until_ms is not None:
            self.dnd_until_ms = None
            self._update_dnd_button()
        due = state.get("dueReminders") or []
        candidate = next(
            (
                e
                for e in due
                if not (e.get("isPassiveLoop") and not e.get("flagged") and not e.get("boosted"))
                and (e.get("isNewArrival") or e.get("priority") in ("critical", "high") or e.get("boosted"))
            ),
            None,
        )
        if candidate:
            key = f"{candidate.get('id')}:{candidate.get('lastRemindedAt') or 'first'}:{candidate.get('contentFingerprint') or ''}"
            if key not in self.seen_toast_keys:
                self.seen_toast_keys.add(key)
                if len(self.seen_toast_keys) > 120:
                    self.seen_toast_keys.pop()
                self._show_toast(candidate)
                email_id = candidate.get("id")
                if email_id:
                    self._run_async(lambda: self.client.ack_reminders([email_id]), "ack_done")
            return

        # Otherwise show daily goal check-in / EOD recap toast if due
        gr = state.get("dueGoalReminder")
        if isinstance(gr, dict):
            gkey = f"goal:{gr.get('kind')}:{gr.get('date')}:{int(time.time() // 600)}"
            if gkey not in self.seen_toast_keys:
                self.seen_toast_keys.add(gkey)
                self._show_goal_toast(gr)
                self._run_async(lambda k=str(gr.get("kind") or "checkin"): self.client.ack_goal_reminder(k), "ack_done")

    def _show_goal_toast(self, reminder: dict[str, Any]) -> None:
        show_goal_toast(self, reminder)

    def _show_toast(self, email: dict[str, Any]) -> None:
        show_email_toast(self, email)

    def _reposition_toast(self) -> None:
        reposition_toast(self)

    def _hide_toast(self) -> None:
        hide_toast(self)

    def _clear_shell(self) -> None:
        for child in self.shell.winfo_children():
            child.destroy()
        self._rendered_mode = None

        self._pill_row = None
        self._pill_dot = None
        self._pill_label = None
        self._pill_dnd_btn = None
        self._pill_profile_dots = []
        self._pill_close_btn = None
        self._pill_sig = None

        self._pin_btn = None
        self._pin_sig = None
        self._dnd_btn = None
        self._dnd_sig = None
        self._chips_wrapper = None
        self._chips_row = None
        self._chips_sig = None
        self._tabs_row = None
        self._tab_buttons = {}
        self._tabs_sig = {}
        self._search_row = None
        self._search_entry = None
        self._search_clear_btn = None
        self._offline_banner = None
        self._offline_label = None
        self._offline_sig = None
        self._notice_footer = None
        self._notice_label = None
        self._notice_sig = None
        self._list_container = None
        self._on_mousewheel = None

        self._canvas = None
        self._canvas_window = None
        self._cards_frame = None

        self._content_sig = None
        self._email_struct_sig = None
        self._email_card_refs = {}
        self._rendered_card_order = []
        self._empty_label = None
        self._filtered_bar = None
        self._filtered_bar_label = None
        self._filtered_bar_sig = None
        self._show_more_btn = None
        self._show_more_sig = None
        self._last_tab_filter = None
        self._visible_limit = PAGE_SIZE

        self._goals_widgets = None
        self._goals_sc_sig = None
        self._goals_list_sig = None
        self._goals_entry = None

    def _render_main(self) -> None:
        target_mode = "drawer" if self.expanded else "pill"
        if target_mode != self._rendered_mode:
            self._clear_shell()
            if target_mode == "drawer":
                self._build_drawer_ui()
            else:
                self._build_pill_ui()
            self._rendered_mode = target_mode

        if target_mode == "drawer":
            self._update_drawer_ui()
        else:
            self._update_pill_ui()

    def _build_pill_ui(self) -> None:
        row = tk.Frame(self.shell, bg=BG_BASE, padx=10, pady=7, cursor="hand2")
        row.pack(fill="both", expand=True)

        dot = tk.Label(row, text="●", bg=BG_BASE, fg=COLOR_OFFLINE, font=("Segoe UI", 10), cursor="hand2")
        dot.pack(side="left", padx=(0, 6))

        lbl = tk.Label(
            row,
            text="Connecting…",
            bg=BG_BASE,
            fg=FG_PRIMARY,
            font=("Segoe UI", 9, "bold"),
            cursor="hand2",
        )
        lbl.pack(side="left")

        close_btn = _make_button(
            row,
            "×",
            self._on_close_requested,
            bg=BG_BASE,
            hover_bg=BG_BTN,
            fg=FG_MUTED,
            font=("Segoe UI", 10, "bold"),
            padx=5,
            pady=0,
        )
        close_btn.pack(side="right", padx=(4, 0))

        dnd_pill_btn = _make_button(
            row,
            "🔕" if is_dnd_active(self.dnd_until_ms) else "🔔",
            lambda: None,
            bg=BG_BASE,
            hover_bg=BG_BTN,
            fg="#fcd34d" if is_dnd_active(self.dnd_until_ms) else FG_MUTED,
            font=("Segoe UI", 8),
            padx=3,
            pady=0,
        )
        dnd_pill_btn.bind("<Button-1>", self._popup_dnd_menu)
        dnd_pill_btn.pack(side="right", padx=(4, 0))

        profile_dots: list[tk.Label] = []
        for _ in range(4):
            md = tk.Label(row, text="●", bg=BG_BASE, fg=BORDER_ACCENT, font=("Segoe UI", 7), cursor="hand2")
            self._bind_drag(md, click_callback=lambda: self._toggle_expand(True))
            profile_dots.append(md)

        for w in (row, dot, lbl):
            self._bind_drag(w, click_callback=lambda: self._toggle_expand(True))
            w.bind("<Button-3>", lambda e: self._popup_context_menu(e.x_root, e.y_root))

        self._pill_row = row
        self._pill_dot = dot
        self._pill_label = lbl
        self._pill_dnd_btn = dnd_pill_btn
        self._pill_profile_dots = profile_dots
        self._pill_close_btn = close_btn
        self._pill_sig = None

    def _update_pill_ui(self) -> None:
        if not self._pill_row or not self._pill_dot or not self._pill_label or not self._pill_close_btn:
            return
        counts = (self.state or {}).get("counts") or {}
        needs = int(counts.get("needsReply") or 0)
        crit = int(counts.get("critical") or 0)
        unread = int(counts.get("unread") or 0)
        goals_pending = int(counts.get("goalsPending") or 0)
        profiles = (self.state or {}).get("profiles") or []

        if self.conn_status != "connected":
            dot_color = COLOR_OFFLINE
            label_text = "Setup MailPulse" if self.conn_status == "unconfigured" else "Bridge offline"
        elif crit > 0:
            dot_color = COLOR_CRITICAL
            label_text = f"{needs} to reply"
        elif needs > 0:
            dot_color = COLOR_HIGH
            label_text = f"{needs} to reply"
        elif unread > 0:
            dot_color = BORDER_ACCENT
            label_text = f"{unread} work unread"
        elif goals_pending > 0:
            dot_color = BORDER_ACCENT
            label_text = f"{goals_pending} goal{'s' if goals_pending != 1 else ''} left"
        else:
            dot_color = COLOR_OK
            label_text = "All clear"

        dnd_active = is_dnd_active(self.dnd_until_ms)
        if not dnd_active and self.dnd_until_ms is not None:
            self.dnd_until_ms = None
        dot_colors = tuple(
            COLOR_OFFLINE if p.get("status") == "offline" else (p.get("color") or BORDER_ACCENT)
            for p in profiles[:4]
        )
        sig = (dot_color, label_text, dot_colors, dnd_active)
        if sig == self._pill_sig:
            return
        self._pill_sig = sig

        self._pill_dot.configure(fg=dot_color)
        self._pill_label.configure(text=label_text)
        if self._pill_dnd_btn is not None:
            _update_button(
                self._pill_dnd_btn,
                text="🔕" if dnd_active else "🔔",
                fg="#fcd34d" if dnd_active else FG_MUTED,
            )

        for i, md in enumerate(self._pill_profile_dots):
            if i < len(dot_colors):
                md.configure(fg=dot_colors[i])
                if md.winfo_manager() != "pack":
                    before_w = self._pill_dnd_btn if self._pill_dnd_btn is not None else self._pill_close_btn
                    md.pack(before=before_w, side="left", padx=(2, 0))
            elif md.winfo_manager() == "pack":
                md.pack_forget()

        self.root.update_idletasks()
        pw = max(148, self._pill_row.winfo_reqwidth() + 6)
        ph = max(36, self._pill_row.winfo_reqheight() + 4)
        self._place_window(pw, ph)

    def _build_drawer_ui(self) -> None:
        # Header
        hdr = tk.Frame(self.shell, bg=BG_SURFACE, padx=11, pady=8)
        hdr.pack(fill="x")

        logo = tk.Label(
            hdr,
            text="M",
            bg=BG_PRIMARY,
            fg="#ffffff",
            font=("Segoe UI", 9, "bold"),
            width=2,
            pady=1,
        )
        logo.pack(side="left", padx=(0, 7))

        title = tk.Label(
            hdr,
            text="MailPulse",
            bg=BG_SURFACE,
            fg=FG_PRIMARY,
            font=("Segoe UI", 10, "bold"),
            cursor="fleur",
        )
        title.pack(side="left")

        _make_button(
            hdr, "×", self._on_close_requested, bg=BG_SURFACE, hover_bg=BG_BTN, fg=FG_MUTED, font=("Segoe UI", 10, "bold"), padx=6, pady=1
        ).pack(side="right")
        _make_button(
            hdr, "−", lambda: self._toggle_expand(False), bg=BG_SURFACE, hover_bg=BG_BTN, fg=FG_SECONDARY, font=("Segoe UI", 10, "bold"), padx=6, pady=1
        ).pack(side="right", padx=(0, 2))
        pin_fg = FG_TAG if self.pinned else FG_MUTED
        self._pin_btn = _make_button(
            hdr, "Pin" if self.pinned else "Unpin", self._toggle_pin, bg=BG_SURFACE, hover_bg=BG_BTN, fg=pin_fg, font=("Segoe UI", 8, "bold"), padx=5, pady=2
        )
        self._pin_btn.pack(side="right", padx=(0, 2))
        self._pin_sig = self.pinned
        dnd_active = is_dnd_active(self.dnd_until_ms)
        self._dnd_btn = _make_button(
            hdr,
            "DND" if dnd_active else "Mute",
            lambda: None,
            bg=BG_SURFACE,
            hover_bg=BG_BTN,
            fg="#fcd34d" if dnd_active else FG_MUTED,
            font=("Segoe UI", 8, "bold"),
            padx=5,
            pady=2,
        )
        self._dnd_btn.bind("<Button-1>", self._popup_dnd_menu)
        self._dnd_btn.pack(side="right", padx=(0, 2))
        self._dnd_sig = "DND" if dnd_active else "Mute"
        _make_button(
            hdr, "↻", lambda: (self._trigger_refresh(force=True), self._show_notice("Refreshing…")), bg=BG_SURFACE, hover_bg=BG_BTN, fg=FG_SECONDARY, font=("Segoe UI", 10, "bold"), padx=6, pady=1
        ).pack(side="right", padx=(0, 2))
        _make_button(
            hdr, "⚙", self._open_settings, bg=BG_SURFACE, hover_bg=BG_BTN, fg=FG_SECONDARY, font=("Segoe UI", 10, "bold"), padx=6, pady=1
        ).pack(side="right", padx=(0, 2))

        self._bind_drag(hdr)
        self._bind_drag(title)
        hdr.bind("<Button-3>", lambda e: self._popup_context_menu(e.x_root, e.y_root))
        title.bind("<Button-3>", lambda e: self._popup_context_menu(e.x_root, e.y_root))

        tk.Frame(self.shell, bg=BORDER_SUBTLE, height=1).pack(fill="x")

        # Optional profile chips wrapper (packed before tabs_row when non-empty)
        self._chips_wrapper = tk.Frame(self.shell, bg=BG_BASE)
        self._chips_row = tk.Frame(self._chips_wrapper, bg=BG_BASE, padx=10, pady=6)
        self._chips_row.pack(fill="x")
        tk.Frame(self._chips_wrapper, bg=BORDER_SUBTLE, height=1).pack(fill="x")
        self._chips_sig = None

        # Tabs
        tabs = tk.Frame(self.shell, bg=BG_BASE, padx=10, pady=6)
        tabs.pack(fill="x")
        self._tabs_row = tabs
        self._tab_buttons = {}
        self._tabs_sig = {}

        for tid in ("needsReply", "goals", "allUnread", "snoozed", "filtered"):
            btn = _make_button(
                tabs,
                "",
                lambda key=tid: (setattr(self, "active_tab", key), setattr(self, "open_snooze_id", None), self._render_main()),
                bg=BG_BASE,
                hover_bg=BG_SURFACE,
                fg=FG_MUTED,
                font=("Segoe UI", 8, "bold"),
                padx=5,
                pady=4,
            )
            btn.pack(side="left", expand=True, fill="x", padx=1)
            self._tab_buttons[tid] = btn

        tk.Frame(self.shell, bg=BORDER_SUBTLE, height=1).pack(fill="x")

        # Compact inline search row (Ctrl+F focuses, filters across all profiles)
        search_row = tk.Frame(self.shell, bg=BG_BASE, padx=10, pady=5)
        search_row.pack(fill="x")
        search_entry = tk.Entry(
            search_row,
            textvariable=self.search_query_var,
            bg=BG_CARD,
            fg=FG_PRIMARY,
            insertbackground=FG_PRIMARY,
            relief="flat",
            font=("Segoe UI", 8),
            highlightthickness=1,
            highlightbackground=BORDER_SUBTLE,
            highlightcolor=BORDER_ACCENT,
        )
        search_entry.pack(side="left", fill="x", expand=True, ipady=2)
        search_entry.bind("<Button-1>", lambda _e: (self.root.focus_force(), search_entry.focus_set()))
        search_entry.bind("<KeyRelease>", lambda _e: self._render_main())

        def clear_search() -> None:
            self.search_query_var.set("")
            self._render_main()

        clear_btn = _make_button(
            search_row,
            "×",
            clear_search,
            bg=BG_BASE,
            hover_bg=BG_BTN,
            fg=FG_MUTED,
            font=("Segoe UI", 9, "bold"),
            padx=5,
            pady=0,
        )
        clear_btn.pack(side="right", padx=(4, 0))
        self._search_row = search_row
        self._search_entry = search_entry
        self._search_clear_btn = clear_btn

        tk.Frame(self.shell, bg=BORDER_SUBTLE, height=1).pack(fill="x")

        # Optional offline/unconfigured banner (packed before list_container when offline)
        self._offline_banner = tk.Frame(
            self.shell,
            bg="#451a03",
            padx=10,
            pady=8,
            highlightthickness=1,
            highlightbackground="#b45309",
        )
        self._offline_label = tk.Label(
            self._offline_banner,
            text="",
            bg="#451a03",
            fg="#fde68a",
            font=("Segoe UI", 8),
            wraplength=DRAWER_WIDTH - 46,
            justify="left",
            anchor="w",
        )
        self._offline_label.pack(fill="x")
        self._offline_sig = None

        # Optional notice footer (packed before list_container with side="bottom")
        self._notice_footer = tk.Frame(self.shell, bg=BG_SURFACE, padx=10, pady=5)
        self._notice_label = tk.Label(self._notice_footer, text="", bg=BG_SURFACE, fg=FG_TAG, font=("Segoe UI", 8))
        self._notice_label.pack()
        self._notice_sig = ""

        # Scrollable cards area
        list_container = tk.Frame(self.shell, bg=BG_BASE)
        list_container.pack(fill="both", expand=True)
        self._list_container = list_container

        canvas = tk.Canvas(list_container, bg=BG_BASE, highlightthickness=0, bd=0)
        scrollbar = tk.Scrollbar(list_container, orient="vertical", command=canvas.yview)
        cards_frame = tk.Frame(canvas, bg=BG_BASE, padx=10, pady=8)

        canvas.configure(yscrollcommand=scrollbar.set)
        scrollbar.pack(side="right", fill="y")
        canvas.pack(side="left", fill="both", expand=True)
        win_id = canvas.create_window((0, 0), window=cards_frame, anchor="nw")

        self._canvas = canvas
        self._canvas_window = win_id
        self._cards_frame = cards_frame

        def on_frame_configure(_event: tk.Event[Any]) -> None:
            canvas.configure(scrollregion=canvas.bbox("all"))

        def on_canvas_configure(event: tk.Event[Any]) -> None:
            canvas.itemconfigure(win_id, width=event.width)

        self._on_mousewheel = self._handle_root_mousewheel
        cards_frame.bind("<Configure>", on_frame_configure)
        canvas.bind("<Configure>", on_canvas_configure)

        self._place_window(DRAWER_WIDTH, DRAWER_HEIGHT, force=True)

    def _update_pin_button(self) -> None:
        if not self._pin_btn or self._pin_sig == self.pinned:
            return
        self._pin_sig = self.pinned
        _update_button(
            self._pin_btn,
            text="Pin" if self.pinned else "Unpin",
            fg=FG_TAG if self.pinned else FG_MUTED,
        )

    def _update_notice_footer(self) -> None:
        if not self._notice_footer or not self._notice_label or not self._list_container:
            return
        text = self.notice_text
        if text == self._notice_sig:
            return
        self._notice_sig = text
        if text:
            self._notice_label.configure(text=text)
            if self._notice_footer.winfo_manager() != "pack":
                self._notice_footer.pack(before=self._list_container, side="bottom", fill="x")
        elif self._notice_footer.winfo_manager() == "pack":
            self._notice_footer.pack_forget()

    def _update_offline_banner(self) -> None:
        if not self._offline_banner or not self._offline_label or not self._list_container:
            return
        is_offline = self.conn_status != "connected"
        msg = self.conn_message or "Local bridge is offline. Run start-bridge.bat to resume syncing."
        sig = (is_offline, msg if is_offline else "")
        if sig == self._offline_sig:
            return
        self._offline_sig = sig
        if is_offline:
            self._offline_label.configure(text=msg)
            if self._offline_banner.winfo_manager() != "pack":
                self._offline_banner.pack(
                    before=self._list_container, side="top", fill="x", padx=10, pady=(8, 0)
                )
        elif self._offline_banner.winfo_manager() == "pack":
            self._offline_banner.pack_forget()

    def _update_profile_chips(self, profiles: list[dict[str, Any]]) -> None:
        if not self._chips_wrapper or not self._chips_row or not self._tabs_row:
            return
        chips_sig = (
            self.profile_filter,
            tuple(
                (
                    p.get("profileId"),
                    p.get("name"),
                    p.get("status"),
                    p.get("color"),
                    p.get("watchingInbox"),
                    p.get("folder"),
                )
                for p in profiles[:5]
            ),
        )
        if chips_sig == self._chips_sig:
            return
        self._chips_sig = chips_sig

        for child in self._chips_row.winfo_children():
            child.destroy()

        if not profiles:
            if self._chips_wrapper.winfo_manager() == "pack":
                self._chips_wrapper.pack_forget()
            return

        def select_profile(pid: str | None) -> None:
            self.profile_filter = None if self.profile_filter == pid else pid
            self._render_main()

        all_bg = BG_PRIMARY if self.profile_filter is None else BG_BTN
        _make_button(
            self._chips_row,
            "All",
            lambda: (setattr(self, "profile_filter", None), self._render_main()),
            bg=all_bg,
            hover_bg=BG_PRIMARY_HOVER if self.profile_filter is None else BG_BTN_HOVER,
            font=("Segoe UI", 8, "bold"),
            padx=7,
            pady=2,
        ).pack(side="left", padx=(0, 4))

        for p in profiles[:5]:
            pid = p.get("profileId")
            is_sel = self.profile_filter == pid
            cbg = BG_PRIMARY if is_sel else BG_BTN
            status = p.get("status")
            suffix = ""
            if status == "stale":
                suffix = " · sleep?"
            elif status == "offline":
                suffix = " · off"
            elif p.get("watchingInbox") is False:
                suffix = f" · {p.get('folder') or 'Other'}"
            dot_c = COLOR_OFFLINE if status == "offline" else (p.get("color") or BORDER_ACCENT)
            chip = tk.Frame(self._chips_row, bg=cbg, padx=6, pady=2, cursor="hand2")
            chip.pack(side="left", padx=(0, 4))
            d_lbl = tk.Label(chip, text="●", bg=cbg, fg=dot_c, font=("Segoe UI", 7), cursor="hand2")
            d_lbl.pack(side="left", padx=(0, 3))
            n_lbl = tk.Label(
                chip,
                text=f"{p.get('name') or 'Profile'}{suffix}",
                bg=cbg,
                fg=FG_PRIMARY,
                font=("Segoe UI", 8),
                cursor="hand2",
            )
            n_lbl.pack(side="left")
            for w in (chip, d_lbl, n_lbl):
                w.bind("<Button-1>", lambda _e, target=pid: select_profile(target))

        if self._chips_wrapper.winfo_manager() != "pack":
            self._chips_wrapper.pack(before=self._tabs_row, side="top", fill="x")

    def _update_tab_buttons(self, counts: dict[str, Any]) -> None:
        tab_defs = [
            ("needsReply", f"Reply ({counts.get('needsReply', 0)})"),
            ("goals", f"Goals ({counts.get('goalsDone', 0)}/{counts.get('goalsTotal', 0)})"),
            ("allUnread", f"Work ({counts.get('unread', 0)})"),
            ("snoozed", f"Snz ({counts.get('snoozed', 0)})"),
            ("filtered", f"Flt ({counts.get('filtered', 0)})"),
        ]
        for tid, tlabel in tab_defs:
            active = self.active_tab == tid
            tsig = (tlabel, active)
            if self._tabs_sig.get(tid) == tsig:
                continue
            self._tabs_sig[tid] = tsig
            btn = self._tab_buttons.get(tid)
            if btn:
                _update_button(
                    btn,
                    text=tlabel,
                    bg=BG_PRIMARY if active else BG_BASE,
                    hover_bg=BG_PRIMARY_HOVER if active else BG_SURFACE,
                    fg=FG_PRIMARY if active else FG_MUTED,
                )

    def _clear_cards_container(self) -> None:
        if not self._cards_frame:
            return
        for child in self._cards_frame.winfo_children():
            child.destroy()
        self._email_card_refs = {}
        self._rendered_card_order = []
        self._empty_label = None
        self._filtered_bar = None
        self._filtered_bar_label = None
        self._filtered_bar_sig = None
        self._show_more_btn = None
        self._show_more_sig = None
        self._email_struct_sig = None
        self._content_sig = None

    def _ensure_filtered_bar(self) -> None:
        if self._filtered_bar is not None or not self._cards_frame:
            return
        bar = tk.Frame(self._cards_frame, bg=BG_BASE)
        lbl = tk.Label(bar, text="", bg=BG_BASE, fg=FG_MUTED, font=("Segoe UI", 8))
        lbl.pack(side="left")
        _make_button(
            bar,
            "Clear all",
            self._dismiss_all_filtered,
            bg=BG_BTN,
            hover_bg=BG_BTN_HOVER,
            fg=FG_PRIMARY,
            padx=8,
            pady=2,
        ).pack(side="right")
        self._filtered_bar = bar
        self._filtered_bar_label = lbl
        self._filtered_bar_sig = None

    def _ensure_show_more_btn(self) -> None:
        if self._show_more_btn is not None or not self._cards_frame:
            return

        def load_more() -> None:
            self._visible_limit += PAGE_SIZE
            self._render_main()

        btn = _make_button(
            self._cards_frame,
            "",
            load_more,
            bg=BG_SURFACE,
            hover_bg=BG_BTN,
            fg=FG_TAG,
            font=("Segoe UI", 8, "bold"),
            padx=10,
            pady=6,
        )
        self._show_more_btn = btn
        self._show_more_sig = None

    def _ensure_empty_label(self) -> None:
        if self._empty_label is not None or not self._cards_frame:
            return
        self._empty_label = tk.Label(
            self._cards_frame,
            text="",
            bg=BG_BASE,
            fg=FG_MUTED,
            font=("Segoe UI", 9),
            wraplength=DRAWER_WIDTH - 70,
            justify="center",
            pady=36,
        )

    def _update_drawer_ui(self) -> None:
        if not self._cards_frame or not self._canvas or not self._on_mousewheel:
            return
        state = self.state or {}
        counts = state.get("counts") or {}
        profiles = state.get("profiles") or []

        self._update_pin_button()
        self._update_dnd_button()
        self._update_profile_chips(profiles)
        self._update_tab_buttons(counts)
        self._update_offline_banner()
        self._update_notice_footer()

        on_mousewheel = self._on_mousewheel

        if self.active_tab == "goals":
            self._update_goals_tab(state, on_mousewheel)
            return

        # Switching away from goals tab clears persistent goals widgets
        if self._goals_widgets is not None:
            self._clear_cards_container()
            self._goals_widgets = None
            self._goals_sc_sig = None
            self._goals_list_sig = None
            self._goals_entry = None
            self._last_tab_filter = None

        if self.active_tab == "needsReply":
            raw_list = state.get("emails") or []
            mode = "active"
            total_count = len(raw_list)
        elif self.active_tab == "allUnread":
            raw_list = state.get("allUnread") or []
            mode = "allUnread"
            total_count = len(raw_list)
        elif self.active_tab == "filtered":
            raw_list = state.get("filtered") or []
            mode = "filtered"
            total_count = int(counts.get("filtered") or len(raw_list)) if not self.profile_filter else len(raw_list)
        else:
            raw_list = state.get("snoozed") or []
            mode = "snoozed"
            total_count = len(raw_list)

        search_query = self.search_query_var.get().strip()
        effective_profile_filter = None if search_query else self.profile_filter
        filtered_items = filter_emails(raw_list, effective_profile_filter, search_query=search_query)
        self._current_visible_emails = list(filtered_items)
        is_offline = self.conn_status != "connected"
        tab_ctx = (self.active_tab, effective_profile_filter, is_offline, search_query.lower())
        switching_ctx = tab_ctx != self._last_tab_filter
        if switching_ctx:
            self._visible_limit = PAGE_SIZE

        visible_items = filtered_items[:self._visible_limit]
        remaining_count = max(0, len(filtered_items) - len(visible_items))

        item_entries: list[tuple[dict[str, Any], tuple[Any, ...], str]] = []
        for email in visible_items:
            eid = str(email.get("id") or "")
            right_txt = format_card_time(email, mode)
            struct_key = (
                eid,
                mode,
                str(email.get("priority") or "normal"),
                bool(email.get("boosted")),
                str(email.get("profileColor") or BORDER_ACCENT),
                str(email.get("profileName") or "Outlook"),
                str(email.get("sender") or "Unknown sender"),
                str(email.get("subject") or "(No subject)"),
                str(email.get("summary") or "").strip(),
                format_urgency_reason(email),
                str(email.get("actionTag") or "").strip(),
                str(email.get("noiseReason") or "").strip(),
                str(email.get("summarySource") or "local"),
                str(email.get("recipientRole") or "unknown"),
                bool(email.get("isPassiveLoop")),
                bool(email.get("needsReply")),
                self.open_snooze_id == eid,
            )
            item_entries.append((email, struct_key, right_txt))

        content_sig = (tab_ctx, total_count, remaining_count, tuple((sk, rt) for _e, sk, rt in item_entries))
        if content_sig == self._content_sig:
            return

        struct_sig = (tab_ctx, total_count, remaining_count, tuple(sk for _e, sk, _rt in item_entries))
        # Fast path: only waitingMinutes / snooze remaining text changed
        if item_entries and struct_sig == self._email_struct_sig:
            for email, _sk, right_txt in item_entries:
                eid = str(email.get("id") or "")
                ref = self._email_card_refs.get(eid)
                if ref and ref["right_txt"] != right_txt:
                    ref["time_lbl"].configure(text=right_txt)
                    ref["right_txt"] = right_txt
            self._content_sig = content_sig
            return

        saved_y = 0.0 if switching_ctx else self._canvas.yview()[0]
        widgets_mutated = False

        # Manage top "Clear all (N)" bar on Filtered tab
        show_filtered_bar = mode == "filtered" and len(filtered_items) > 0
        if show_filtered_bar:
            self._ensure_filtered_bar()
            assert self._filtered_bar is not None and self._filtered_bar_label is not None
            if self._filtered_bar_sig != total_count:
                self._filtered_bar_sig = total_count
                self._filtered_bar_label.configure(text=f"{total_count} filtered noise email{'s' if total_count != 1 else ''}")
            if self._filtered_bar.winfo_manager() != "pack":
                self._filtered_bar.pack(side="top", fill="x", pady=(0, 6))
                widgets_mutated = True
        elif self._filtered_bar is not None and self._filtered_bar.winfo_manager() == "pack":
            self._filtered_bar.pack_forget()
            widgets_mutated = True

        # Incremental reconciliation: destroy ONLY removed or changed cards
        desired_by_id = {str(e.get("id") or ""): (e, sk, rt) for e, sk, rt in item_entries}
        desired_order = [str(e.get("id") or "") for e, _sk, _rt in item_entries]

        for old_eid in list(self._email_card_refs.keys()):
            ref = self._email_card_refs[old_eid]
            desired = desired_by_id.get(old_eid)
            if desired is None or ref.get("struct_key") != desired[1]:
                ref["outer"].destroy()
                del self._email_card_refs[old_eid]
                widgets_mutated = True

        # Check whether surviving cards remain in relative desired order
        surviving_old = [eid for eid in self._rendered_card_order if eid in self._email_card_refs]
        surviving_new = [eid for eid in desired_order if eid in self._email_card_refs]
        order_changed = surviving_old != surviving_new

        # Manage bottom Show More button
        if remaining_count > 0:
            self._ensure_show_more_btn()
            assert self._show_more_btn is not None
            if self._show_more_sig != remaining_count:
                self._show_more_sig = remaining_count
                _update_button(self._show_more_btn, text=f"Show more ({remaining_count} remaining)")
        elif self._show_more_btn is not None and self._show_more_btn.winfo_manager() == "pack":
            self._show_more_btn.pack_forget()
            widgets_mutated = True

        # Ensure empty label is hidden when cards exist
        if item_entries and self._empty_label is not None and self._empty_label.winfo_manager() == "pack":
            self._empty_label.pack_forget()
            widgets_mutated = True

        # If order changed, repack surviving cards cleanly (without destroying them)
        if order_changed:
            for eid in surviving_new:
                self._email_card_refs[eid]["outer"].pack_forget()
            widgets_mutated = True

        # Update surviving cards in place & create ONLY missing cards in exact slot order
        for idx, (email, sk, right_txt) in enumerate(item_entries):
            eid = str(email.get("id") or "")
            existing_ref = self._email_card_refs.get(eid)
            if existing_ref is not None and not order_changed:
                if existing_ref["right_txt"] != right_txt:
                    existing_ref["time_lbl"].configure(text=right_txt)
                    existing_ref["right_txt"] = right_txt
                continue

            # Find next already-packed card widget to insert before
            pack_before: tk.Misc | None = None
            for j in range(idx + 1, len(desired_order)):
                nxt_ref = self._email_card_refs.get(desired_order[j])
                if nxt_ref is not None and nxt_ref["outer"].winfo_manager() == "pack":
                    pack_before = nxt_ref["outer"]
                    break
            if pack_before is None and self._show_more_btn is not None and self._show_more_btn.winfo_manager() == "pack":
                pack_before = self._show_more_btn

            if existing_ref is not None:
                # Repack surviving widget (order_changed path)
                if pack_before is not None:
                    existing_ref["outer"].pack(before=pack_before, fill="x", pady=(0, 8))
                else:
                    existing_ref["outer"].pack(fill="x", pady=(0, 8))
                if existing_ref["right_txt"] != right_txt:
                    existing_ref["time_lbl"].configure(text=right_txt)
                    existing_ref["right_txt"] = right_txt
            else:
                self._build_card(
                    self._cards_frame,
                    email,
                    mode,
                    on_mousewheel,
                    right_txt,
                    struct_key=sk,
                    pack_before=pack_before,
                )
                widgets_mutated = True

        # Keep filtered_bar pinned at very top if visible
        if show_filtered_bar and self._filtered_bar is not None and desired_order:
            first_outer = self._email_card_refs[desired_order[0]]["outer"]
            self._filtered_bar.pack(before=first_outer, side="top", fill="x", pady=(0, 6))

        # Keep Show More button pinned at bottom if needed
        if remaining_count > 0 and self._show_more_btn is not None:
            if self._show_more_btn.winfo_manager() != "pack":
                self._show_more_btn.pack(fill="x", pady=(2, 6))
                widgets_mutated = True
            elif desired_order:
                self._show_more_btn.pack(after=self._email_card_refs[desired_order[-1]]["outer"], fill="x", pady=(2, 6))

        # Show empty message when list is empty
        if not item_entries:
            self._ensure_empty_label()
            assert self._empty_label is not None
            empty_msg = (
                "Waiting for bridge connection…"
                if is_offline
                else "All clear! No important work emails waiting on a reply."
                if self.active_tab == "needsReply"
                else "No unread work emails right now."
                if self.active_tab == "allUnread"
                else "No filtered noise emails yet."
                if self.active_tab == "filtered"
                else "No snoozed reminders."
            )
            self._empty_label.configure(text=empty_msg)
            if self._empty_label.winfo_manager() != "pack":
                self._empty_label.pack(fill="x")
                widgets_mutated = True

        self._rendered_card_order = desired_order
        self._content_sig = content_sig
        self._email_struct_sig = struct_sig
        self._last_tab_filter = tab_ctx

        if widgets_mutated:
            self._canvas.update_idletasks()
            self._canvas.configure(scrollregion=self._canvas.bbox("all"))
        if switching_ctx:
            self._canvas.yview_moveto(0.0)
        elif widgets_mutated:
            self._canvas.yview_moveto(saved_y)

    def _ensure_goals_skeleton(self, on_mousewheel: Callable[[tk.Event[Any]], None]) -> dict[str, Any]:
        return ensure_goals_skeleton(self, on_mousewheel)

    def _update_goals_tab(
        self,
        state: dict[str, Any],
        on_mousewheel: Callable[[tk.Event[Any]], None],
    ) -> None:
        update_goals_tab(self, state, on_mousewheel)

    def _build_card(
        self,
        parent: tk.Misc,
        email: dict[str, Any],
        mode: str,
        on_mousewheel: Callable[[tk.Event[Any]], None],
        right_txt: str | None = None,
        struct_key: tuple[Any, ...] | None = None,
        pack_before: tk.Misc | None = None,
    ) -> None:
        build_email_card(
            self,
            parent,
            email,
            mode,
            on_mousewheel,
            right_txt=right_txt,
            struct_key=struct_key,
            pack_before=pack_before,
        )


def main(argv: list[str] | None = None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    smoke_test = "--smoke-test" in args

    if not smoke_test and not acquire_single_instance_mutex():
        # Already running on the desktop
        return 0

    enable_dpi_awareness()

    config_path = DEFAULT_CONFIG_PATH
    for i, arg in enumerate(args):
        if arg == "--config" and i + 1 < len(args):
            config_path = Path(args[i + 1])

    client = BridgeClient(config_path=config_path)
    root = tk.Tk()
    MailPulseDesktopWidget(root, client, smoke_test=smoke_test)
    root.mainloop()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
