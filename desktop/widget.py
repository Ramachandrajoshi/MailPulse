"""MailPulse — Always-on-top Windows Desktop Corner Widget.

Zero third-party dependencies (Python 3 standard library + tkinter).
Reads bridge/data/config.json automatically and floats above ALL Windows apps
(VS Code, Excel, Teams, desktop, etc.), not just inside Edge tabs.
"""

from __future__ import annotations

import ctypes
from ctypes import wintypes
import datetime
import http.client
import json
import os
from pathlib import Path
import queue
import sys
import threading
import time
import tkinter as tk
from typing import Any, Callable
import urllib.parse

ROOT_DIR = Path(__file__).resolve().parent.parent
DEFAULT_CONFIG_PATH = ROOT_DIR / "bridge" / "data" / "config.json"

POLL_INTERVAL_SEC = 3.0
QUEUE_DRAIN_MS = 30
PAGE_SIZE = 15
TOAST_AUTO_HIDE_MS = 20000
EDGE_MARGIN_PX = 16
DRAWER_WIDTH = 384
DRAWER_HEIGHT = 510
TOAST_WIDTH = 352

# Palette matching extension/content/corner-widget.js
BG_BASE = "#0f172a"
BG_SURFACE = "#1e293b"
BG_CARD = "#1e293b"
BG_BTN = "#334155"
BG_BTN_HOVER = "#475569"
BG_PRIMARY = "#4f46e5"
BG_PRIMARY_HOVER = "#6366f1"
BG_DONE = "#065f46"
BG_DONE_HOVER = "#047857"
BORDER_SUBTLE = "#334155"
BORDER_ACCENT = "#6366f1"
FG_PRIMARY = "#f8fafc"
FG_SECONDARY = "#cbd5e1"
FG_MUTED = "#94a3b8"
FG_TAG = "#a5b4fc"
COLOR_CRITICAL = "#ef4444"
COLOR_HIGH = "#f59e0b"
COLOR_OK = "#10b981"
COLOR_OFFLINE = "#64748b"

MUTEX_NAME = "Local\\MailPulseDesktopWidgetMutex"
ERROR_ALREADY_EXISTS = 183
SPI_GETWORKAREA = 48
MONITOR_DEFAULTTONEAREST = 2
DWMWA_WINDOW_CORNER_PREFERENCE = 33
DWMWCP_ROUND = 2


if os.name == "nt":
    class MONITORINFO(ctypes.Structure):
        _fields_ = [
            ("cbSize", wintypes.DWORD),
            ("rcMonitor", wintypes.RECT),
            ("rcWork", wintypes.RECT),
            ("dwFlags", wintypes.DWORD),
        ]


# ---------------------------------------------------------------------------
# Pure helpers (unit-tested in tests/desktop-widget.test.py)
# ---------------------------------------------------------------------------

def format_wait(minutes: Any) -> str:
    try:
        m = max(0, int(minutes or 0))
    except (TypeError, ValueError):
        m = 0
    if m < 1:
        return "now"
    if m < 60:
        return f"{m}m"
    h = m // 60
    if h < 24:
        return f"{h}h"
    return f"{h // 24}d"


def format_snooze_remaining(until_ms: Any, now_ms: float | None = None) -> str:
    try:
        until = float(until_ms)
    except (TypeError, ValueError):
        return ""
    now = time.time() * 1000.0 if now_ms is None else float(now_ms)
    diff_min = max(0, round((until - now) / 60000.0))
    if diff_min < 60:
        return f"in {diff_min}m"
    dt = datetime.datetime.fromtimestamp(until / 1000.0)
    return dt.strftime("%I:%M %p").lstrip("0")


def tomorrow_morning_ms(now_dt: datetime.datetime | None = None) -> int:
    base = now_dt or datetime.datetime.now()
    nxt = (base + datetime.timedelta(days=1)).replace(
        hour=9, minute=0, second=0, microsecond=0
    )
    return int(nxt.timestamp() * 1000)


def format_geometry(width: int, height: int, x: int, y: int) -> str:
    return f"{int(width)}x{int(height)}+{int(x)}+{int(y)}"


def format_position(x: int, y: int) -> str:
    return f"+{int(x)}+{int(y)}"


def clamp_window_rect(
    width: int,
    height: int,
    anchor_pos: tuple[int, int] | None,
    work_area: tuple[int, int, int, int],
    margin: int = EDGE_MARGIN_PX,
    pad: int = 4,
) -> tuple[int, int, tuple[int, int]]:
    left, top, right, bottom = work_area
    if anchor_pos is None:
        x2 = right - margin
        y2 = bottom - margin
    else:
        x2, y2 = anchor_pos

    x = max(left + pad, min(right - width - pad, x2 - width))
    y = max(top + pad, min(bottom - height - pad, y2 - height))
    return x, y, (x + width, y + height)


def format_received_time(email: dict[str, Any]) -> str:
    return str(email.get("receivedDisplay") or email.get("timeText") or "").strip()


def format_card_time(email: dict[str, Any], mode: str) -> str:
    if mode == "snoozed" and email.get("snoozedUntil"):
        return format_snooze_remaining(email.get("snoozedUntil"))
    wait = format_wait(email.get("waitingMinutes"))
    recv = format_received_time(email)
    return f"{recv} · {wait}" if recv else wait


def format_urgency_reason(email: dict[str, Any]) -> str:
    direct = str(email.get("urgencyReason") or "").strip()
    if direct:
        return direct
    reasons = email.get("reasons")
    if isinstance(reasons, list):
        return " · ".join(str(r).strip() for r in reasons if str(r).strip())[:160]
    return ""


def filter_emails(emails: list[dict[str, Any]], profile_filter: str | None) -> list[dict[str, Any]]:
    if not profile_filter:
        return list(emails)
    return [e for e in emails if e.get("profileId") == profile_filter]


def load_bridge_config(config_path: str | Path = DEFAULT_CONFIG_PATH) -> dict[str, Any] | None:
    p = Path(config_path)
    if not p.exists():
        return None
    try:
        raw = json.loads(p.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return None
    if not isinstance(raw, dict):
        return None
    token = str(raw.get("token") or "").strip()
    if not token:
        return None
    host = str(raw.get("host") or "127.0.0.1").strip() or "127.0.0.1"
    try:
        port = int(raw.get("port") or 47821)
    except (TypeError, ValueError):
        port = 47821
    return {
        "host": host,
        "port": port,
        "token": token,
        "baseUrl": f"http://{host}:{port}",
    }


# ---------------------------------------------------------------------------
# Bridge HTTP client (stdlib http.client with keep-alive pooling)
# ---------------------------------------------------------------------------

class BridgeClient:
    def __init__(self, config_path: str | Path = DEFAULT_CONFIG_PATH, timeout_sec: float = 5.0):
        self.config_path = Path(config_path)
        self.timeout_sec = timeout_sec
        self._config: dict[str, Any] | None = None
        self._config_mtime: float | None = None
        self._conn_lock = threading.Lock()
        self._conn: http.client.HTTPConnection | None = None
        self._conn_key: tuple[str, int] | None = None

    def _close_conn_locked(self) -> None:
        if self._conn is not None:
            try:
                self._conn.close()
            except Exception:
                pass
            self._conn = None
            self._conn_key = None

    def close(self) -> None:
        with self._conn_lock:
            self._close_conn_locked()

    def _get_config(self, force_reload: bool = False) -> dict[str, Any] | None:
        try:
            mtime = self.config_path.stat().st_mtime if self.config_path.exists() else None
        except OSError:
            mtime = None

        if force_reload or self._config is None or mtime != self._config_mtime:
            self._config = load_bridge_config(self.config_path)
            self._config_mtime = mtime
        return self._config

    def _request(
        self,
        method: str,
        route: str,
        body: dict[str, Any] | None = None,
        retry_reload: bool = True,
        retry_conn: bool = True,
    ) -> dict[str, Any]:
        cfg = self._get_config(force_reload=False)
        if not cfg:
            return {
                "ok": False,
                "status": "unconfigured",
                "error": "bridge/data/config.json not found yet. Run start-bridge.bat first.",
            }

        host = str(cfg["host"])
        port = int(cfg["port"])
        key = (host, port)
        headers = {
            "X-MailPulse-Token": cfg["token"],
            "Connection": "keep-alive",
        }
        data_bytes = None
        if body is not None:
            headers["Content-Type"] = "application/json"
            data_bytes = json.dumps(body).encode("utf-8")

        try:
            with self._conn_lock:
                if self._conn is None or self._conn_key != key:
                    self._close_conn_locked()
                    self._conn = http.client.HTTPConnection(host, port, timeout=self.timeout_sec)
                    self._conn_key = key
                conn = self._conn
                try:
                    conn.request(method, route, body=data_bytes, headers=headers)
                    resp = conn.getresponse()
                    raw_bytes = resp.read()
                    status_code = resp.status
                    will_close = resp.will_close
                except (
                    http.client.RemoteDisconnected,
                    http.client.BadStatusLine,
                    BrokenPipeError,
                    ConnectionResetError,
                    ConnectionAbortedError,
                ):
                    self._close_conn_locked()
                    if retry_conn:
                        pass  # Retry outside lock below
                    else:
                        raise
                    status_code = -1
                    raw_bytes = b""
                    will_close = True
                else:
                    if will_close:
                        self._close_conn_locked()

            if status_code == -1:
                return self._request(method, route, body=body, retry_reload=retry_reload, retry_conn=False)

            if status_code == 401 and retry_reload:
                self._get_config(force_reload=True)
                return self._request(method, route, body=body, retry_reload=False, retry_conn=retry_conn)
            if status_code == 401:
                return {
                    "ok": False,
                    "status": "unauthorized",
                    "httpStatus": 401,
                    "error": "Pairing token rejected by bridge. Restart start-bridge.bat.",
                }
            if status_code >= 400:
                return {
                    "ok": False,
                    "status": "offline",
                    "httpStatus": status_code,
                    "error": f"Bridge returned HTTP {status_code}",
                }

            raw_text = raw_bytes.decode("utf-8")
            parsed = json.loads(raw_text) if raw_text else {}
            return {"ok": True, "status": "connected", "data": parsed, "httpStatus": status_code}
        except (OSError, TimeoutError, http.client.HTTPException, json.JSONDecodeError) as err:
            with self._conn_lock:
                self._close_conn_locked()
            if retry_reload:
                self._get_config(force_reload=True)
            return {
                "ok": False,
                "status": "offline",
                "error": f"Bridge offline ({err}). Start start-bridge.bat.",
            }

    def fetch_state(self, since_version: int = -1) -> dict[str, Any]:
        qs = urllib.parse.urlencode({"sinceVersion": str(int(since_version))})
        return self._request("GET", f"/api/state?{qs}")

    def send_action(
        self,
        email_id: str,
        action: str,
        minutes: int | None = None,
        until: int | None = None,
    ) -> dict[str, Any]:
        encoded = urllib.parse.quote(email_id, safe="")
        payload: dict[str, Any] = {"action": action}
        if minutes is not None:
            payload["minutes"] = int(minutes)
        if until is not None:
            payload["until"] = int(until)
        return self._request("POST", f"/api/emails/{encoded}/action", body=payload)

    def dismiss_filtered(self) -> dict[str, Any]:
        return self._request("POST", "/api/emails/dismiss-filtered", body={})

    def focus_profile(self, profile_id: str, email_id: str | None = None) -> dict[str, Any]:
        payload: dict[str, Any] = {"profileId": profile_id}
        if email_id:
            payload["emailId"] = email_id
        return self._request("POST", "/api/focus-profile", body=payload)

    def ack_reminders(self, email_ids: list[str]) -> dict[str, Any]:
        return self._request("POST", "/api/reminders/ack", body={"emailIds": list(email_ids)})

    def add_goal(self, text: str, linked_email_id: str | None = None) -> dict[str, Any]:
        payload: dict[str, Any] = {"text": str(text).strip()}
        if linked_email_id:
            payload["linkedEmailId"] = linked_email_id
        return self._request("POST", "/api/goals", body=payload)

    def goal_action(self, goal_id: str, action: str) -> dict[str, Any]:
        encoded = urllib.parse.quote(goal_id, safe="")
        return self._request("POST", f"/api/goals/{encoded}/action", body={"action": action})

    def carry_over_goals(self) -> dict[str, Any]:
        return self._request("POST", "/api/goals/carry-over", body={})

    def send_goal_recap(self) -> dict[str, Any]:
        return self._request("POST", "/api/goals/send-recap", body={})

    def ack_goal_reminder(self, kind: str = "checkin") -> dict[str, Any]:
        return self._request("POST", "/api/goals/ack", body={"kind": kind})


# ---------------------------------------------------------------------------
# Windows integration (DPI, Win11 rounded corners, work area, mutex)
# ---------------------------------------------------------------------------

_MUTEX_HANDLE: Any = None


def acquire_single_instance_mutex(name: str = MUTEX_NAME) -> bool:
    """Return True if we are the sole instance; False if another instance exists."""
    global _MUTEX_HANDLE
    if os.name != "nt":
        return True
    try:
        kernel32 = ctypes.windll.kernel32
        handle = kernel32.CreateMutexW(None, False, name)
        last_err = kernel32.GetLastError()
        _MUTEX_HANDLE = handle
        return last_err != ERROR_ALREADY_EXISTS
    except Exception:
        return True


def enable_dpi_awareness() -> None:
    if os.name != "nt":
        return
    try:
        ctypes.windll.shcore.SetProcessDpiAwareness(1)
    except Exception:
        try:
            ctypes.windll.user32.SetProcessDPIAware()
        except Exception:
            pass


def apply_win11_rounded_corners(win: tk.Misc) -> None:
    if os.name != "nt":
        return
    try:
        win.update_idletasks()
        hwnd = ctypes.windll.user32.GetParent(win.winfo_id()) or win.winfo_id()
        pref = ctypes.c_int(DWMWCP_ROUND)
        ctypes.windll.dwmapi.DwmSetWindowAttribute(
            hwnd,
            DWMWA_WINDOW_CORNER_PREFERENCE,
            ctypes.byref(pref),
            ctypes.sizeof(pref),
        )
    except Exception:
        pass


def get_work_area(
    win: tk.Misc, point: tuple[int, int] | None = None
) -> tuple[int, int, int, int]:
    """Return (left, top, right, bottom) of the monitor work area containing point (or primary)."""
    if os.name == "nt":
        user32 = ctypes.windll.user32
        if point is not None:
            try:
                user32.MonitorFromPoint.argtypes = [wintypes.POINT, wintypes.DWORD]
                user32.MonitorFromPoint.restype = wintypes.HMONITOR
                user32.GetMonitorInfoW.argtypes = [
                    wintypes.HMONITOR,
                    ctypes.POINTER(MONITORINFO),
                ]
                user32.GetMonitorInfoW.restype = wintypes.BOOL
                pt = wintypes.POINT(int(point[0]), int(point[1]))
                hmon = user32.MonitorFromPoint(pt, MONITOR_DEFAULTTONEAREST)
                if hmon:
                    mi = MONITORINFO()
                    mi.cbSize = ctypes.sizeof(MONITORINFO)
                    if user32.GetMonitorInfoW(hmon, ctypes.byref(mi)):
                        rc = mi.rcWork
                        if rc.right > rc.left and rc.bottom > rc.top:
                            return int(rc.left), int(rc.top), int(rc.right), int(rc.bottom)
            except Exception:
                pass
        try:
            rect = wintypes.RECT()
            ok = user32.SystemParametersInfoW(
                SPI_GETWORKAREA, 0, ctypes.byref(rect), 0
            )
            if ok and rect.right > rect.left and rect.bottom > rect.top:
                return int(rect.left), int(rect.top), int(rect.right), int(rect.bottom)
        except Exception:
            pass
    w = win.winfo_screenwidth()
    h = win.winfo_screenheight()
    return 0, 0, w, max(200, h - 48)


# ---------------------------------------------------------------------------
# UI helpers
# ---------------------------------------------------------------------------

def _make_button(
    parent: tk.Misc,
    text: str,
    command: Callable[[], None],
    bg: str = BG_BTN,
    hover_bg: str = BG_BTN_HOVER,
    fg: str = FG_PRIMARY,
    font: tuple[Any, ...] = ("Segoe UI", 8, "bold"),
    padx: int = 8,
    pady: int = 3,
    **kwargs: Any,
) -> tk.Label:
    """Flat, crisp dark-theme button using tk.Label (avoids ugly Win32 borders)."""
    btn = tk.Label(
        parent,
        text=text,
        bg=bg,
        fg=fg,
        font=font,
        padx=padx,
        pady=pady,
        cursor="hand2",
        **kwargs,
    )
    btn._btn_bg = bg  # type: ignore[attr-defined]
    btn._btn_hover_bg = hover_bg  # type: ignore[attr-defined]
    btn.bind("<Enter>", lambda _e, b=btn: b.configure(bg=b._btn_hover_bg))  # type: ignore[attr-defined]
    btn.bind("<Leave>", lambda _e, b=btn: b.configure(bg=b._btn_bg))  # type: ignore[attr-defined]
    btn.bind("<Button-1>", lambda _e: command())
    return btn


def _update_button(
    btn: tk.Label,
    *,
    text: str | None = None,
    bg: str | None = None,
    hover_bg: str | None = None,
    fg: str | None = None,
) -> None:
    cfg: dict[str, Any] = {}
    if text is not None:
        cfg["text"] = text
    if bg is not None:
        btn._btn_bg = bg  # type: ignore[attr-defined]
        cfg["bg"] = bg
    if hover_bg is not None:
        btn._btn_hover_bg = hover_bg  # type: ignore[attr-defined]
    if fg is not None:
        cfg["fg"] = fg
    if cfg:
        btn.configure(**cfg)


def _priority_color(priority: str) -> str:
    if priority == "critical":
        return COLOR_CRITICAL
    if priority == "high":
        return COLOR_HIGH
    if priority == "normal":
        return BORDER_ACCENT
    return COLOR_OFFLINE


def get_toast_header_meta(email: dict[str, Any]) -> tuple[str, str]:
    prio = str(email.get("priority") or "normal")
    is_new = bool(email.get("isNewArrival"))
    is_actionable = bool(email.get("needsReply") or email.get("flagged") or email.get("boosted"))
    if prio == "critical":
        return (COLOR_CRITICAL, "URGENT" if is_actionable else "URGENT · FYI")
    if prio == "high":
        return (COLOR_HIGH, "NEEDS REPLY" if is_actionable else "IMPORTANT FYI")
    if is_new:
        return (BORDER_ACCENT, "NEW EMAIL")
    return (COLOR_HIGH, "NEEDS REPLY" if is_actionable else "FYI")


def get_loop_badge_text(email: dict[str, Any]) -> str:
    if email.get("boosted") or email.get("flagged"):
        return ""
    if email.get("isPassiveLoop"):
        if email.get("recipientRole") == "cc" or email.get("involvement") == "cc_fyi":
            return "CC"
        if email.get("involvement") == "self_sent":
            return "SENT"
        return "IN LOOP"
    if email.get("recipientRole") == "cc":
        return "CC"
    return ""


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
    ):
        self.root = root
        self.client = client
        self.smoke_test = smoke_test

        self.ui_queue: queue.Queue[tuple[str, Any]] = queue.Queue()
        self.stop_event = threading.Event()
        self.refresh_event = threading.Event()

        # App state
        self.expanded = False
        self.pinned = True
        self.active_tab = "needsReply"  # needsReply | allUnread | snoozed
        self.profile_filter: str | None = None
        self.open_snooze_id: str | None = None
        self.conn_status = "offline" if not smoke_test else "connected"
        self.conn_message = "Connecting to local MailPulse bridge…"
        self.state: dict[str, Any] | None = None
        self.last_version = -1
        self.notice_text = ""
        self._notice_after_id: str | None = None
        self._pending_actions = 0
        self._action_seq = 0
        self._visible_limit = PAGE_SIZE

        # Toast tracking
        self.toast_win: tk.Toplevel | None = None
        self._toast_after_id: str | None = None
        self.seen_toast_keys: set[str] = set()
        self.toast_email: dict[str, Any] | None = None
        self.goal_entry_var = tk.StringVar(value="")

        # Drag state
        self._drag_origin: tuple[int, int, int, int] | None = None
        self._drag_moved = False
        self.anchor_pos: tuple[int, int] | None = None  # bottom-right (x2, y2) of window
        self._last_geom: tuple[int, int, int, int] | None = None  # (w, h, x, y)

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
        self._pill_profile_dots: list[tk.Label] = []
        self._pill_close_btn: tk.Label | None = None
        self._pill_sig: tuple[Any, ...] | None = None

        self._pin_btn: tk.Label | None = None
        self._pin_sig: bool | None = None
        self._chips_wrapper: tk.Frame | None = None
        self._chips_row: tk.Frame | None = None
        self._chips_sig: tuple[Any, ...] | None = None
        self._tabs_row: tk.Frame | None = None
        self._tab_buttons: dict[str, tk.Label] = {}
        self._tabs_sig: dict[str, tuple[str, bool]] = {}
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
        self._last_tab_filter: tuple[str, str | None, bool] | None = None

        self._goals_widgets: dict[str, Any] | None = None
        self._goals_sc_sig: tuple[Any, ...] | None = None
        self._goals_list_sig: tuple[Any, ...] | None = None
        self._goals_entry: tk.Entry | None = None

        # Single root-level mouse wheel handler (avoids ~800 recursive child bindings)
        self.root.bind("<MouseWheel>", self._handle_root_mousewheel)

        if self.smoke_test:
            self._seed_smoke_state()

        self._render_main()
        apply_win11_rounded_corners(self.root)
        self.root.protocol("WM_DELETE_WINDOW", self.quit_app)

        if not self.smoke_test and start_poller:
            self._poller = threading.Thread(target=self._poll_loop, daemon=True)
            self._poller.start()
            self.root.after(QUEUE_DRAIN_MS, self._drain_queue)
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

    def _poll_loop(self) -> None:
        while not self.stop_event.is_set():
            seq = self._action_seq
            res = self.client.fetch_state(since_version=self.last_version)
            self.ui_queue.put(("poll", (res, seq)))
            self.refresh_event.wait(timeout=POLL_INTERVAL_SEC)
            self.refresh_event.clear()

    def _trigger_refresh(self, force: bool = False) -> None:
        if force:
            self.last_version = -1
        self.refresh_event.set()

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
                                self.last_version = max(self.last_version, int(res["data"]["version"]))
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
                        if msg:
                            self._show_notice(msg)
                        if self._pending_actions == 0:
                            self._trigger_refresh(force=True)
                    else:
                        self._show_notice(res.get("error") or "Goal action failed")
                        self._trigger_refresh(force=True)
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

        self._action_seq += 1
        self._pending_actions += 1
        self._run_async(lambda: self.client.goal_action(goal_id, action), "goal_done", meta=msg)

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

    def _toggle_pin(self) -> None:
        self.pinned = not self.pinned
        self.root.attributes("-topmost", self.pinned)
        if self.toast_win and self.toast_win.winfo_exists():
            self.toast_win.attributes("-topmost", self.pinned)
        if self._rendered_mode == "drawer":
            self._update_pin_button()

    def quit_app(self) -> None:
        self.stop_event.set()
        self.refresh_event.set()
        self._hide_toast()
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

        work_area = get_work_area(self.root, point=self._current_reference_point())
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
            if not moved and click_callback:
                click_callback()

        widget.bind("<ButtonPress-1>", on_press)
        widget.bind("<B1-Motion>", on_motion)
        widget.bind("<ButtonRelease-1>", on_release)

    # ------------------------------------------------------------------
    # Toast notifications (floating above collapsed pill)
    # ------------------------------------------------------------------

    def _maybe_show_toast(self, state: dict[str, Any]) -> None:
        if self.expanded:
            return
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
        self._hide_toast()
        sc = reminder.get("scorecard") or {}
        win = tk.Toplevel(self.root)
        win.overrideredirect(True)
        win.attributes("-topmost", True)
        try:
            win.attributes("-alpha", 0.97)
        except tk.TclError:
            pass
        border_col = COLOR_OK if sc.get("allAchieved") else BORDER_ACCENT
        win.configure(bg=border_col)
        self.toast_win = win

        inner = tk.Frame(win, bg=BG_BASE, padx=12, pady=10)
        inner.pack(fill="both", expand=True, padx=1, pady=1)

        top_row = tk.Frame(inner, bg=BG_BASE)
        top_row.pack(fill="x")
        tk.Label(top_row, text=str(reminder.get("title") or "Daily Goals"), bg=BG_BASE, fg=FG_TAG, font=("Segoe UI", 8, "bold")).pack(side="left")
        _make_button(top_row, "×", self._hide_toast, bg=BG_BASE, hover_bg=BG_BTN, fg=FG_MUTED, font=("Segoe UI", 10, "bold"), padx=5, pady=0).pack(side="right")

        msg = f"Goals: {sc.get('goalsDone', 0)}/{sc.get('goalsTotal', 0)} achieved\nReplies today: {sc.get('repliedToday', 0)} done · {sc.get('pendingReplies', 0)} pending"
        tk.Label(inner, text=msg, bg=BG_BASE, fg=FG_PRIMARY, font=("Segoe UI", 8), justify="left", anchor="w").pack(fill="x", pady=(6, 8))

        btn_row = tk.Frame(inner, bg=BG_BASE)
        btn_row.pack(fill="x")
        _make_button(
            btn_row,
            "Open Goals",
            lambda: (setattr(self, "active_tab", "goals"), self._toggle_expand(True)),
            bg=BG_PRIMARY,
            hover_bg=BG_PRIMARY_HOVER,
        ).pack(side="left")

        win.update_idletasks()
        self._reposition_toast()
        apply_win11_rounded_corners(win)
        self._toast_after_id = self.root.after(TOAST_AUTO_HIDE_MS, self._hide_toast)

    def _show_toast(self, email: dict[str, Any]) -> None:
        self._hide_toast()
        self.toast_email = email
        prio = str(email.get("priority") or "normal")
        border_col, prio_lbl = get_toast_header_meta(email)

        win = tk.Toplevel(self.root)
        win.overrideredirect(True)
        win.attributes("-topmost", True)
        try:
            win.attributes("-alpha", 0.97)
        except tk.TclError:
            pass
        win.configure(bg=border_col)
        self.toast_win = win

        inner = tk.Frame(win, bg=BG_BASE, padx=12, pady=10)
        inner.pack(fill="both", expand=True, padx=1, pady=1)

        top_row = tk.Frame(inner, bg=BG_BASE)
        top_row.pack(fill="x")

        pcolor = email.get("profileColor") or BORDER_ACCENT
        badge = tk.Frame(top_row, bg=BG_BTN, padx=6, pady=1)
        badge.pack(side="left")
        tk.Label(badge, text="●", bg=BG_BTN, fg=pcolor, font=("Segoe UI", 8)).pack(side="left", padx=(0, 3))
        tk.Label(
            badge,
            text=str(email.get("profileName") or "Outlook"),
            bg=BG_BTN,
            fg=FG_PRIMARY,
            font=("Segoe UI", 8, "bold"),
        ).pack(side="left")

        tk.Label(
            top_row,
            text=prio_lbl,
            bg=BG_BASE,
            fg=border_col,
            font=("Segoe UI", 7, "bold"),
        ).pack(side="left", padx=(7, 0))

        _make_button(
            top_row,
            "×",
            self._hide_toast,
            bg=BG_BASE,
            hover_bg=BG_BTN,
            fg=FG_MUTED,
            font=("Segoe UI", 10, "bold"),
            padx=5,
            pady=0,
        ).pack(side="right")

        tk.Label(
            inner,
            text=str(email.get("sender") or "Unknown sender"),
            bg=BG_BASE,
            fg=FG_SECONDARY,
            font=("Segoe UI", 8, "bold"),
            anchor="w",
        ).pack(fill="x", pady=(6, 0))

        recv = format_received_time(email)
        if recv:
            tk.Label(
                inner,
                text=f"Received: {recv}",
                bg=BG_BASE,
                fg=FG_MUTED,
                font=("Segoe UI", 7),
                anchor="w",
            ).pack(fill="x", pady=(1, 0))

        tk.Label(
            inner,
            text=str(email.get("subject") or "(No subject)"),
            bg=BG_BASE,
            fg=FG_PRIMARY,
            font=("Segoe UI", 9, "bold"),
            wraplength=TOAST_WIDTH - 32,
            justify="left",
            anchor="w",
        ).pack(fill="x", pady=(1, 2))

        summary = str(email.get("summary") or "").strip()
        if summary:
            tk.Label(
                inner,
                text=summary,
                bg=BG_BASE,
                fg=FG_SECONDARY,
                font=("Segoe UI", 8),
                wraplength=TOAST_WIDTH - 32,
                justify="left",
                anchor="w",
            ).pack(fill="x", pady=(0, 3))

        why_text = format_urgency_reason(email)
        if why_text:
            why_fg = "#fca5a5" if prio == "critical" else ("#fcd34d" if prio == "high" else FG_SECONDARY)
            why_prefix = "Why urgent: " if prio == "critical" else "Why: "
            tk.Label(
                inner,
                text=f"{why_prefix}{why_text}",
                bg=BG_BASE,
                fg=why_fg,
                font=("Segoe UI", 7, "bold"),
                wraplength=TOAST_WIDTH - 32,
                justify="left",
                anchor="w",
            ).pack(fill="x", pady=(0, 6))

        btn_row = tk.Frame(inner, bg=BG_BASE)
        btn_row.pack(fill="x", pady=(2, 0))

        _make_button(
            btn_row,
            "Open",
            lambda e=email: self._open_email(e),
            bg=BG_PRIMARY,
            hover_bg=BG_PRIMARY_HOVER,
        ).pack(side="left", padx=(0, 5))
        _make_button(
            btn_row,
            "Snooze 30m",
            lambda eid=email["id"]: self._perform_action(eid, "snooze", minutes=30),
        ).pack(side="left", padx=(0, 5))
        _make_button(
            btn_row,
            "Done ✓",
            lambda eid=email["id"]: self._perform_action(eid, "done"),
            bg=BG_DONE,
            hover_bg=BG_DONE_HOVER,
        ).pack(side="left")

        win.update_idletasks()
        self._reposition_toast()
        apply_win11_rounded_corners(win)
        self._toast_after_id = self.root.after(TOAST_AUTO_HIDE_MS, self._hide_toast)

    def _reposition_toast(self) -> None:
        if not self.toast_win or not self.toast_win.winfo_exists():
            return
        self.toast_win.update_idletasks()
        tw = TOAST_WIDTH
        th = max(120, self.toast_win.winfo_reqheight())
        if self._last_geom is not None:
            rw, rh, rx, ry = self._last_geom
        else:
            self.root.update_idletasks()
            rx = self.root.winfo_x()
            ry = self.root.winfo_y()
            rw = self.root.winfo_width()
            rh = self.root.winfo_height()
        left, top, right, bottom = get_work_area(
            self.root, point=(rx + rw // 2, ry + rh // 2)
        )
        x = max(left + 4, min(right - tw - 4, rx + rw - tw))
        y = ry - th - 10
        if y < top + 4:
            y = min(bottom - th - 4, ry + rh + 10)
        y = max(top + 4, y)
        self.toast_win.geometry(format_geometry(tw, th, x, y))

    def _hide_toast(self) -> None:
        if self._toast_after_id:
            try:
                self.root.after_cancel(self._toast_after_id)
            except tk.TclError:
                pass
            self._toast_after_id = None
        if self.toast_win and self.toast_win.winfo_exists():
            try:
                self.toast_win.destroy()
            except tk.TclError:
                pass
        self.toast_win = None
        self.toast_email = None

    # ------------------------------------------------------------------
    # Main rendering (persistent pill & drawer with in-place updates)
    # ------------------------------------------------------------------

    def _clear_shell(self) -> None:
        for child in self.shell.winfo_children():
            child.destroy()
        self._rendered_mode = None

        self._pill_row = None
        self._pill_dot = None
        self._pill_label = None
        self._pill_profile_dots = []
        self._pill_close_btn = None
        self._pill_sig = None

        self._pin_btn = None
        self._pin_sig = None
        self._chips_wrapper = None
        self._chips_row = None
        self._chips_sig = None
        self._tabs_row = None
        self._tab_buttons = {}
        self._tabs_sig = {}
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
            self.quit_app,
            bg=BG_BASE,
            hover_bg=BG_BTN,
            fg=FG_MUTED,
            font=("Segoe UI", 10, "bold"),
            padx=5,
            pady=0,
        )
        close_btn.pack(side="right", padx=(6, 0))

        profile_dots: list[tk.Label] = []
        for _ in range(4):
            md = tk.Label(row, text="●", bg=BG_BASE, fg=BORDER_ACCENT, font=("Segoe UI", 7), cursor="hand2")
            self._bind_drag(md, click_callback=lambda: self._toggle_expand(True))
            profile_dots.append(md)

        for w in (row, dot, lbl):
            self._bind_drag(w, click_callback=lambda: self._toggle_expand(True))

        self._pill_row = row
        self._pill_dot = dot
        self._pill_label = lbl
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

        dot_colors = tuple(
            COLOR_OFFLINE if p.get("status") == "offline" else (p.get("color") or BORDER_ACCENT)
            for p in profiles[:4]
        )
        sig = (dot_color, label_text, dot_colors)
        if sig == self._pill_sig:
            return
        self._pill_sig = sig

        self._pill_dot.configure(fg=dot_color)
        self._pill_label.configure(text=label_text)

        for i, md in enumerate(self._pill_profile_dots):
            if i < len(dot_colors):
                md.configure(fg=dot_colors[i])
                if md.winfo_manager() != "pack":
                    md.pack(before=self._pill_close_btn, side="left", padx=(2, 0))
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
            hdr, "×", self.quit_app, bg=BG_SURFACE, hover_bg=BG_BTN, fg=FG_MUTED, font=("Segoe UI", 10, "bold"), padx=6, pady=1
        ).pack(side="right")
        _make_button(
            hdr, "−", lambda: self._toggle_expand(False), bg=BG_SURFACE, hover_bg=BG_BTN, fg=FG_SECONDARY, font=("Segoe UI", 10, "bold"), padx=6, pady=1
        ).pack(side="right", padx=(0, 2))
        pin_fg = FG_TAG if self.pinned else FG_MUTED
        self._pin_btn = _make_button(
            hdr, "Pin" if self.pinned else "Unpin", self._toggle_pin, bg=BG_SURFACE, hover_bg=BG_BTN, fg=pin_fg, font=("Segoe UI", 8, "bold"), padx=6, pady=2
        )
        self._pin_btn.pack(side="right", padx=(0, 3))
        self._pin_sig = self.pinned
        _make_button(
            hdr, "↻", lambda: (self._trigger_refresh(force=True), self._show_notice("Refreshing…")), bg=BG_SURFACE, hover_bg=BG_BTN, fg=FG_SECONDARY, font=("Segoe UI", 10, "bold"), padx=6, pady=1
        ).pack(side="right", padx=(0, 2))

        self._bind_drag(hdr)
        self._bind_drag(title)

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

        filtered_items = filter_emails(raw_list, self.profile_filter)
        is_offline = self.conn_status != "connected"
        tab_ctx = (self.active_tab, self.profile_filter, is_offline)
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
        assert self._cards_frame is not None
        if self._goals_widgets is not None:
            return self._goals_widgets

        self._clear_cards_container()
        self._last_tab_filter = ("goals", self.profile_filter, self.conn_status != "connected")

        # Scorecard card
        sc_card = tk.Frame(
            self._cards_frame,
            bg=BG_CARD,
            highlightthickness=1,
            highlightbackground=BORDER_ACCENT,
            padx=10,
            pady=8,
        )
        sc_card.pack(fill="x", pady=(0, 8))
        sc_label = tk.Label(
            sc_card,
            text="",
            bg=BG_CARD,
            fg=FG_PRIMARY,
            font=("Segoe UI", 8, "bold"),
            anchor="w",
        )
        sc_label.pack(fill="x")

        sc_btns = tk.Frame(sc_card, bg=BG_CARD)
        sc_btns.pack(fill="x", pady=(6, 0))
        _make_button(
            sc_btns,
            "Send Recap to Teams",
            lambda: self._run_async(lambda: self.client.send_goal_recap(), "goal_done", meta="Sent recap to Teams!"),
            bg=BG_PRIMARY,
            hover_bg=BG_PRIMARY_HOVER,
        ).pack(side="left", padx=(0, 5))

        carry_btn = _make_button(
            sc_btns,
            "",
            lambda: self._run_async(lambda: self.client.carry_over_goals(), "goal_done", meta="Carried over yesterday’s goals"),
        )

        # Quick-add input row (persistent so typing/focus survives polls)
        add_row = tk.Frame(self._cards_frame, bg=BG_BASE)
        add_row.pack(fill="x", pady=(0, 8))

        entry = tk.Entry(
            add_row,
            textvariable=self.goal_entry_var,
            bg=BG_CARD,
            fg=FG_PRIMARY,
            insertbackground=FG_PRIMARY,
            relief="flat",
            font=("Segoe UI", 9),
            highlightthickness=1,
            highlightbackground=BORDER_SUBTLE,
            highlightcolor=BORDER_ACCENT,
        )
        entry.pack(side="left", fill="x", expand=True, ipady=4, padx=(0, 6))
        entry.bind("<Button-1>", lambda _e: (self.root.focus_force(), entry.focus_set()))

        def submit_goal() -> None:
            text = self.goal_entry_var.get().strip()
            if not text:
                return
            self.goal_entry_var.set("")
            self._run_async(lambda t=text: self.client.add_goal(t), "goal_done", meta="Goal added!")

        entry.bind("<Return>", lambda _e: submit_goal())
        _make_button(add_row, "+ Add", submit_goal, bg=BG_PRIMARY, hover_bg=BG_PRIMARY_HOVER, pady=4).pack(side="right")

        goals_list_frame = tk.Frame(self._cards_frame, bg=BG_BASE)
        goals_list_frame.pack(fill="x")

        for w in (sc_card, sc_label, sc_btns, add_row, goals_list_frame):
            w.bind("<MouseWheel>", on_mousewheel)

        self._goals_entry = entry
        self._goals_widgets = {
            "sc_label": sc_label,
            "carry_btn": carry_btn,
            "list_frame": goals_list_frame,
        }
        self._goals_sc_sig = None
        self._goals_list_sig = None
        return self._goals_widgets

    def _update_goals_tab(
        self,
        state: dict[str, Any],
        on_mousewheel: Callable[[tk.Event[Any]], None],
    ) -> None:
        gw = self._ensure_goals_skeleton(on_mousewheel)
        sc = state.get("goalScorecard") or {
            "goalsDone": 0,
            "goalsTotal": 0,
            "goalsPending": 0,
            "repliedToday": 0,
            "pendingReplies": 0,
            "yesterdayPendingCount": 0,
        }
        goals = state.get("goals") or []

        yp = int(sc.get("yesterdayPendingCount") or 0)
        sc_text = f"Today: {sc.get('goalsDone', 0)}/{sc.get('goalsTotal', 0)} goals · {sc.get('repliedToday', 0)} replied · {sc.get('pendingReplies', 0)} pending"
        sc_sig = (sc_text, yp)
        if sc_sig != self._goals_sc_sig:
            self._goals_sc_sig = sc_sig
            gw["sc_label"].configure(text=sc_text)
            carry_btn: tk.Label = gw["carry_btn"]
            if yp > 0:
                _update_button(carry_btn, text=f"Carry over ({yp})")
                if carry_btn.winfo_manager() != "pack":
                    carry_btn.pack(side="left")
            elif carry_btn.winfo_manager() == "pack":
                carry_btn.pack_forget()

        goals_sig = tuple(
            (str(g.get("id") or ""), str(g.get("text") or ""), bool(g.get("done")), bool(g.get("linkedEmailId")))
            for g in goals
        )
        if goals_sig == self._goals_list_sig:
            return
        self._goals_list_sig = goals_sig

        list_frame: tk.Frame = gw["list_frame"]
        for child in list_frame.winfo_children():
            child.destroy()

        if not goals:
            empty = tk.Label(
                list_frame,
                text="No goals for today yet.\nAdd one above or click +Goal on any work email!",
                bg=BG_BASE,
                fg=FG_MUTED,
                font=("Segoe UI", 8),
                justify="center",
                pady=26,
            )
            empty.pack(fill="x")
            empty.bind("<MouseWheel>", on_mousewheel)
            return

        for g in goals:
            gid = str(g.get("id") or "")
            done = bool(g.get("done"))
            row = tk.Frame(list_frame, bg=BG_CARD, highlightthickness=1, highlightbackground=BORDER_SUBTLE, padx=8, pady=6)
            row.pack(fill="x", pady=(0, 6))
            _make_button(
                row,
                "✓" if done else "○",
                lambda i=gid: self._perform_goal_action(i, "toggle", "Updated goal"),
                bg=BG_DONE if done else BG_BTN,
                hover_bg=BG_DONE_HOVER if done else BG_BTN_HOVER,
                padx=6,
                pady=1,
            ).pack(side="left", padx=(0, 7))

            prefix = "✉ " if g.get("linkedEmailId") else ""
            tk.Label(
                row,
                text=f"{prefix}{g.get('text') or ''}",
                bg=BG_CARD,
                fg=FG_MUTED if done else FG_PRIMARY,
                font=("Segoe UI", 8, "overstrike" if done else "normal"),
                wraplength=DRAWER_WIDTH - 132,
                justify="left",
                anchor="w",
            ).pack(side="left", fill="x", expand=True)

            _make_button(
                row,
                "×",
                lambda i=gid: self._perform_goal_action(i, "delete", "Deleted goal"),
                bg=BG_CARD,
                hover_bg=BG_BTN,
                fg=FG_MUTED,
                padx=5,
                pady=0,
            ).pack(side="right")

            row.bind("<MouseWheel>", on_mousewheel)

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
        prio = str(email.get("priority") or "normal")
        stripe_col = _priority_color(prio)

        outer = tk.Frame(parent, bg=BG_CARD, highlightthickness=1, highlightbackground=BORDER_SUBTLE)
        if pack_before is not None:
            outer.pack(before=pack_before, fill="x", pady=(0, 8))
        else:
            outer.pack(fill="x", pady=(0, 8))

        tk.Frame(outer, bg=stripe_col, width=4).pack(side="left", fill="y")

        body = tk.Frame(outer, bg=BG_CARD, padx=9, pady=7)
        body.pack(side="left", fill="both", expand=True)

        # Top row: profile tag, priority, wait time
        top = tk.Frame(body, bg=BG_CARD)
        top.pack(fill="x")

        pcolor = email.get("profileColor") or BORDER_ACCENT
        ptag = tk.Frame(top, bg=BG_BTN, padx=6, pady=1)
        ptag.pack(side="left")
        tk.Label(ptag, text="●", bg=BG_BTN, fg=pcolor, font=("Segoe UI", 7)).pack(side="left", padx=(0, 3))
        tk.Label(ptag, text=str(email.get("profileName") or "Outlook"), bg=BG_BTN, fg=FG_PRIMARY, font=("Segoe UI", 7, "bold")).pack(side="left")

        prio_label = "PINNED" if email.get("boosted") else ("URGENT" if prio == "critical" else prio.upper())
        tk.Label(top, text=prio_label, bg=BG_CARD, fg=stripe_col, font=("Segoe UI", 7, "bold")).pack(side="left", padx=(6, 0))

        loop_badge = get_loop_badge_text(email)
        if loop_badge:
            tk.Label(top, text=loop_badge, bg="#334155", fg=FG_SECONDARY, font=("Segoe UI", 6, "bold"), padx=4, pady=0).pack(side="left", padx=(5, 0))

        if right_txt is None:
            right_txt = format_card_time(email, mode)
        time_lbl = tk.Label(top, text=right_txt, bg=BG_CARD, fg=FG_MUTED, font=("Segoe UI", 7))
        time_lbl.pack(side="right")

        # Sender, subject, summary
        tk.Label(
            body,
            text=str(email.get("sender") or "Unknown sender"),
            bg=BG_CARD,
            fg=FG_SECONDARY,
            font=("Segoe UI", 8, "bold"),
            anchor="w",
        ).pack(fill="x", pady=(4, 0))

        tk.Label(
            body,
            text=str(email.get("subject") or "(No subject)"),
            bg=BG_CARD,
            fg=FG_PRIMARY,
            font=("Segoe UI", 9, "bold"),
            wraplength=DRAWER_WIDTH - 86,
            justify="left",
            anchor="w",
        ).pack(fill="x", pady=(1, 2))

        summary = str(email.get("summary") or "").strip()
        if summary:
            tk.Label(
                body,
                text=summary,
                bg=BG_CARD,
                fg=FG_SECONDARY,
                font=("Segoe UI", 8),
                wraplength=DRAWER_WIDTH - 86,
                justify="left",
                anchor="w",
            ).pack(fill="x", pady=(0, 3))

        why_text = format_urgency_reason(email)
        if mode != "filtered" and why_text:
            why_fg = "#fca5a5" if prio == "critical" else ("#fcd34d" if prio == "high" else FG_SECONDARY)
            why_prefix = "Why urgent: " if prio == "critical" else "Why: "
            tk.Label(
                body,
                text=f"{why_prefix}{why_text}",
                bg=BG_CARD,
                fg=why_fg,
                font=("Segoe UI", 7, "bold"),
                wraplength=DRAWER_WIDTH - 86,
                justify="left",
                anchor="w",
            ).pack(fill="x", pady=(0, 3))

        # Tag row
        action_tag = str(email.get("actionTag") or "").strip()
        noise_reason = str(email.get("noiseReason") or "").strip()
        src = str(email.get("summarySource") or "local")
        if mode == "filtered" and noise_reason:
            meta = tk.Frame(body, bg=BG_CARD)
            meta.pack(fill="x", pady=(0, 4))
            tk.Label(meta, text=noise_reason, bg="#334155", fg="#e2e8f0", font=("Segoe UI", 7, "bold"), padx=6, pady=1).pack(side="left", padx=(0, 5))
            if src != "local":
                tk.Label(meta, text=f"AI ({src})", bg=BG_CARD, fg="#6ee7b7", font=("Segoe UI", 7)).pack(side="left")
        elif action_tag or src != "local":
            meta = tk.Frame(body, bg=BG_CARD)
            meta.pack(fill="x", pady=(0, 4))
            if action_tag:
                tk.Label(meta, text=action_tag, bg="#312e81", fg=FG_TAG, font=("Segoe UI", 7, "bold"), padx=6, pady=1).pack(side="left", padx=(0, 5))
            if src != "local":
                tk.Label(meta, text=f"AI ({src})", bg=BG_CARD, fg="#6ee7b7", font=("Segoe UI", 7)).pack(side="left")

        # Action buttons
        eid = str(email.get("id") or "")
        btns = tk.Frame(body, bg=BG_CARD)
        btns.pack(fill="x", pady=(2, 0))

        _make_button(btns, "Open", lambda e=email: self._open_email(e), bg=BG_PRIMARY, hover_bg=BG_PRIMARY_HOVER).pack(side="left", padx=(0, 4))

        if mode == "filtered":
            _make_button(btns, "Keep", lambda i=eid: self._perform_action(i, "boost"), bg=BG_DONE, hover_bg=BG_DONE_HOVER).pack(side="left", padx=(0, 4))
            _make_button(btns, "✕", lambda i=eid: self._perform_action(i, "dismiss"), padx=6).pack(side="left")
        else:
            if mode == "snoozed":
                _make_button(btns, "Unsnooze", lambda i=eid: self._perform_action(i, "unsnooze")).pack(side="left", padx=(0, 4))
            else:
                _make_button(
                    btns,
                    "Snooze",
                    lambda i=eid: (setattr(self, "open_snooze_id", None if self.open_snooze_id == i else i), self._render_main()),
                ).pack(side="left", padx=(0, 4))

            _make_button(btns, "Done ✓", lambda i=eid: self._perform_action(i, "done"), bg=BG_DONE, hover_bg=BG_DONE_HOVER).pack(side="left", padx=(0, 3))
            _make_button(btns, "Mute", lambda i=eid: self._perform_action(i, "mute_sender"), padx=5).pack(side="left", padx=(0, 3))
            goal_text = f"Reply: {email.get('sender') or 'Contact'} — {email.get('subject') or 'email'}"[:140]
            _make_button(
                btns,
                "+Goal",
                lambda gt=goal_text, i=eid: self._run_async(lambda: self.client.add_goal(gt, linked_email_id=i), "goal_done", meta="Added to today’s goals!"),
                padx=5,
            ).pack(side="left", padx=(0, 3))
            _make_button(btns, "✕", lambda i=eid: self._perform_action(i, "dismiss"), padx=5).pack(side="left", padx=(0, 3))

            if mode == "allUnread":
                pin_action = "unboost" if email.get("boosted") else "boost"
                pin_text = "Unpin" if email.get("boosted") else "Pin"
                _make_button(btns, pin_text, lambda i=eid, a=pin_action: self._perform_action(i, a)).pack(side="left")

        # Inline snooze presets
        if self.open_snooze_id == eid:
            srow = tk.Frame(body, bg=BG_CARD)
            srow.pack(fill="x", pady=(5, 0))
            _make_button(srow, "15m", lambda i=eid: self._perform_action(i, "snooze", minutes=15), padx=6).pack(side="left", padx=(0, 4))
            _make_button(srow, "1h", lambda i=eid: self._perform_action(i, "snooze", minutes=60), padx=6).pack(side="left", padx=(0, 4))
            _make_button(srow, "3h", lambda i=eid: self._perform_action(i, "snooze", minutes=180), padx=6).pack(side="left", padx=(0, 4))
            _make_button(srow, "Tomorrow 9am", lambda i=eid: self._perform_action(i, "snooze", until=tomorrow_morning_ms()), padx=6).pack(side="left")

        self._email_card_refs[eid] = {
            "outer": outer,
            "time_lbl": time_lbl,
            "right_txt": right_txt,
            "struct_key": struct_key,
            "mode": mode,
        }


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
