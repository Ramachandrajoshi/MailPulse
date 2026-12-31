"""Pure helpers, config/UI-pref persistence, and HTTP/SSE BridgeClient."""

from __future__ import annotations

import datetime
import http.client
import json
import os
from pathlib import Path
import threading
import time
from typing import Any, Callable
import urllib.parse

from desktop.theme import DEFAULT_CONFIG_PATH, EDGE_MARGIN_PX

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


def format_card_time(email: dict[str, Any], mode: str, now_ms: float | None = None) -> str:
    if mode == "snoozed" and email.get("snoozedUntil"):
        return format_snooze_remaining(email.get("snoozedUntil"), now_ms=now_ms)
    recv = format_received_time(email)
    if email.get("hasExactTime") is False:
        return recv or f"~{format_wait(email.get('waitingMinutes'))}"
    wait = format_wait(email.get("waitingMinutes"))
    return f"{recv} · {wait}" if recv else wait


def format_urgency_reason(email: dict[str, Any]) -> str:
    direct = str(email.get("urgencyReason") or "").strip()
    if direct:
        return direct
    reasons = email.get("reasons")
    if isinstance(reasons, list):
        return " · ".join(str(r).strip() for r in reasons if str(r).strip())[:160]
    return ""


def is_dnd_active(dnd_until_ms: Any, now_ms: float | None = None) -> bool:
    try:
        until = float(dnd_until_ms)
    except (TypeError, ValueError):
        return False
    if until <= 0:
        return False
    now = time.time() * 1000.0 if now_ms is None else float(now_ms)
    return until > now


def compute_dnd_expiry(mode: str, now_dt: datetime.datetime | None = None) -> int | None:
    base = now_dt or datetime.datetime.now()
    m = str(mode or "").strip().lower()
    if m == "1h":
        return int((base + datetime.timedelta(hours=1)).timestamp() * 1000)
    if m == "tomorrow":
        return tomorrow_morning_ms(base)
    return None


def format_dnd_status(dnd_until_ms: Any, now_ms: float | None = None) -> str:
    if not is_dnd_active(dnd_until_ms, now_ms=now_ms):
        return ""
    until = float(dnd_until_ms)
    now = time.time() * 1000.0 if now_ms is None else float(now_ms)
    diff_min = max(1, round((until - now) / 60000.0))
    if diff_min <= 90:
        return f"DND ({diff_min}m)"
    dt = datetime.datetime.fromtimestamp(until / 1000.0)
    return f"DND until {dt.strftime('%I:%M %p').lstrip('0')}"


def clamp_saved_position_to_bounds(
    x: int,
    y: int,
    width: int,
    height: int,
    virtual_bounds: tuple[int, int, int, int],
    work_area: tuple[int, int, int, int] | None = None,
    pad: int = 4,
) -> tuple[int, int, tuple[int, int]]:
    vleft, vtop, vright, vbottom = virtual_bounds
    in_virtual = (
        x + width > vleft + pad
        and x < vright - pad
        and y + height > vtop + pad
        and y < vbottom - pad
    )
    if not in_virtual and work_area is not None:
        return clamp_window_rect(width, height, None, work_area, pad=pad)
    target_bounds = work_area if (not in_virtual and work_area is not None) else virtual_bounds
    left, top, right, bottom = target_bounds
    cx = max(left + pad, min(right - width - pad, int(x)))
    cy = max(top + pad, min(bottom - height - pad, int(y)))
    return cx, cy, (cx + width, cy + height)


def load_ui_prefs(prefs_path: str | Path) -> dict[str, Any]:
    p = Path(prefs_path)
    if not p.exists():
        return {}
    try:
        data = json.loads(p.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, json.JSONDecodeError):
        return {}


def save_ui_prefs(prefs_path: str | Path, data: dict[str, Any]) -> bool:
    p = Path(prefs_path)
    try:
        p.parent.mkdir(parents=True, exist_ok=True)
        tmp = p.with_suffix(f".{os.getpid()}.tmp")
        tmp.write_text(json.dumps(data, indent=2), encoding="utf-8")
        tmp.replace(p)
        return True
    except OSError:
        return False


def filter_emails(
    emails: list[dict[str, Any]],
    profile_filter: str | None,
    search_query: str = "",
) -> list[dict[str, Any]]:
    items = list(emails)
    if profile_filter:
        items = [e for e in items if e.get("profileId") == profile_filter]
    q = str(search_query or "").strip().lower()
    if q:
        matched = []
        for e in items:
            haystack = " ".join(
                str(e.get(k) or "")
                for k in (
                    "sender",
                    "senderEmail",
                    "subject",
                    "summary",
                    "actionTag",
                    "urgencyReason",
                    "profileName",
                )
            ).lower()
            if q in haystack:
                matched.append(e)
        return matched
    return items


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
        self._poll_lock = threading.Lock()
        self._poll_conn: http.client.HTTPConnection | None = None
        self._poll_conn_key: tuple[str, int] | None = None
        self._sse_lock = threading.Lock()
        self._sse_conn: http.client.HTTPConnection | None = None

    def _close_poll_conn_locked(self) -> None:
        if self._poll_conn is not None:
            try:
                self._poll_conn.close()
            except Exception:
                pass
            self._poll_conn = None
            self._poll_conn_key = None

    def _close_sse_conn(self) -> None:
        with self._sse_lock:
            conn = self._sse_conn
            self._sse_conn = None
        if conn is not None:
            try:
                sock = getattr(conn, "sock", None)
                if sock is not None:
                    sock.close()
            except Exception:
                pass
            try:
                conn.close()
            except Exception:
                pass

    def close(self) -> None:
        self._close_sse_conn()
        with self._poll_lock:
            self._close_poll_conn_locked()

    def _get_config(self, force_reload: bool = False) -> dict[str, Any] | None:
        try:
            mtime = self.config_path.stat().st_mtime if self.config_path.exists() else None
        except OSError:
            mtime = None

        if force_reload or self._config is None or mtime != self._config_mtime:
            self._config = load_bridge_config(self.config_path)
            self._config_mtime = mtime
        return self._config

    def _parse_http_response(
        self,
        status_code: int,
        raw_bytes: bytes,
    ) -> dict[str, Any]:
        raw_text = raw_bytes.decode("utf-8", errors="replace") if raw_bytes else ""
        parsed: dict[str, Any] = {}
        if raw_text:
            try:
                maybe = json.loads(raw_text)
                if isinstance(maybe, dict):
                    parsed = maybe
            except json.JSONDecodeError:
                if status_code < 400:
                    raise
        if status_code == 401:
            return {
                "ok": False,
                "status": "unauthorized",
                "httpStatus": 401,
                "data": parsed,
                "error": parsed.get("error") or "Pairing token rejected by bridge. Restart start-bridge.bat.",
            }
        if status_code >= 400:
            return {
                "ok": False,
                "status": "offline" if status_code >= 500 else "error",
                "httpStatus": status_code,
                "data": parsed,
                "error": parsed.get("error") or f"Bridge returned HTTP {status_code}",
            }
        return {"ok": True, "status": "connected", "data": parsed, "httpStatus": status_code}

    def _request(
        self,
        method: str,
        route: str,
        body: dict[str, Any] | None = None,
        retry_reload: bool = True,
        retry_conn: bool = True,
        dedicated: bool | None = None,
        timeout_sec: float | None = None,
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
        use_dedicated = (method.upper() != "GET") if dedicated is None else bool(dedicated)
        req_timeout = self.timeout_sec if timeout_sec is None else float(timeout_sec)

        headers = {
            "X-MailPulse-Token": cfg["token"],
            "X-MailPulse-Client": "desktop-widget",
            "Connection": "close" if use_dedicated else "keep-alive",
        }
        data_bytes = None
        if body is not None:
            headers["Content-Type"] = "application/json"
            data_bytes = json.dumps(body).encode("utf-8")

        try:
            if use_dedicated:
                conn = http.client.HTTPConnection(host, port, timeout=req_timeout)
                try:
                    conn.request(method, route, body=data_bytes, headers=headers)
                    resp = conn.getresponse()
                    raw_bytes = resp.read()
                    status_code = resp.status
                finally:
                    try:
                        conn.close()
                    except Exception:
                        pass
            else:
                with self._poll_lock:
                    if self._poll_conn is None or self._poll_conn_key != key:
                        self._close_poll_conn_locked()
                        self._poll_conn = http.client.HTTPConnection(host, port, timeout=req_timeout)
                        self._poll_conn_key = key
                    conn = self._poll_conn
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
                        self._close_poll_conn_locked()
                        if not retry_conn:
                            raise
                        status_code = -1
                        raw_bytes = b""
                        will_close = True
                    else:
                        if will_close:
                            self._close_poll_conn_locked()

                if status_code == -1:
                    return self._request(
                        method,
                        route,
                        body=body,
                        retry_reload=retry_reload,
                        retry_conn=False,
                        dedicated=dedicated,
                        timeout_sec=timeout_sec,
                    )

            if status_code == 401 and retry_reload:
                self._get_config(force_reload=True)
                return self._request(
                    method,
                    route,
                    body=body,
                    retry_reload=False,
                    retry_conn=retry_conn,
                    dedicated=dedicated,
                    timeout_sec=timeout_sec,
                )
            return self._parse_http_response(status_code, raw_bytes)
        except (OSError, TimeoutError, http.client.HTTPException, json.JSONDecodeError) as err:
            if not use_dedicated:
                with self._poll_lock:
                    self._close_poll_conn_locked()
            if retry_reload:
                self._get_config(force_reload=True)
            return {
                "ok": False,
                "status": "offline",
                "error": f"Bridge offline ({err}). Start start-bridge.bat.",
            }

    def stream_events(
        self,
        stop_event: threading.Event,
        on_event: Callable[[str, str], None],
        timeout_sec: float = 45.0,
    ) -> str:
        """Consume /api/events SSE stream until disconnect or stop_event. Returns disconnect reason."""
        cfg = self._get_config(force_reload=False)
        if not cfg:
            return "unconfigured"

        host = str(cfg["host"])
        port = int(cfg["port"])
        conn = http.client.HTTPConnection(host, port, timeout=timeout_sec)
        with self._sse_lock:
            self._sse_conn = conn
        try:
            conn.request(
                "GET",
                "/api/events?client=desktop-widget",
                headers={
                    "X-MailPulse-Token": cfg["token"],
                    "X-MailPulse-Client": "desktop-widget",
                    "Accept": "text/event-stream",
                    "Cache-Control": "no-cache",
                },
            )
            resp = conn.getresponse()
            if resp.status == 401:
                self._get_config(force_reload=True)
                return "unauthorized"
            if resp.status != 200:
                return f"http_{resp.status}"

            event_name = "message"
            data_lines: list[str] = []
            while not stop_event.is_set():
                raw_line = resp.readline()
                if not raw_line:
                    return "eof"
                line = raw_line.decode("utf-8", errors="replace").rstrip("\r\n")
                if not line:
                    if data_lines:
                        on_event(event_name, "\n".join(data_lines))
                        event_name = "message"
                        data_lines = []
                    continue
                if line.startswith(":"):
                    continue
                if line.startswith("event:"):
                    event_name = line[6:].strip() or "message"
                elif line.startswith("data:"):
                    data_lines.append(line[5:].lstrip())
            return "stopped"
        except (OSError, TimeoutError, http.client.HTTPException):
            return "disconnected"
        finally:
            self._close_sse_conn()

    def fetch_state(self, since_version: int = -1) -> dict[str, Any]:
        qs = urllib.parse.urlencode({"sinceVersion": str(int(since_version))})
        return self._request("GET", f"/api/state?{qs}", dedicated=False)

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

    def draft_reply(self, email_id: str) -> dict[str, Any]:
        encoded = urllib.parse.quote(email_id, safe="")
        return self._request("POST", f"/api/emails/{encoded}/draft-reply", body={}, timeout_sec=20.0)

    def shutdown_bridge(self) -> dict[str, Any]:
        return self._request("POST", "/api/shutdown", body={}, retry_reload=False, timeout_sec=1.5)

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

    def get_settings(self) -> dict[str, Any]:
        return self._request("GET", "/api/settings", dedicated=True)

    def update_settings(self, payload: dict[str, Any]) -> dict[str, Any]:
        return self._request("PUT", "/api/settings", body=dict(payload or {}))

    def test_teams(self, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        return self._request("POST", "/api/teams/test", body=dict(payload or {}), timeout_sec=15.0)

    def test_llm(self, payload: dict[str, Any] | None = None) -> dict[str, Any]:
        return self._request("POST", "/api/llm/test", body=dict(payload or {}), timeout_sec=20.0)


# ---------------------------------------------------------------------------
# Windows integration (DPI, Win11 rounded corners, work area, mutex)
# ---------------------------------------------------------------------------

