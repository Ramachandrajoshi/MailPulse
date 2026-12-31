"""Shared palette, layout constants, and flat dark-theme UI helpers for MailPulse."""

from __future__ import annotations

from pathlib import Path
import tkinter as tk
from typing import Any, Callable

ROOT_DIR = Path(__file__).resolve().parent.parent
DEFAULT_CONFIG_PATH = ROOT_DIR / "bridge" / "data" / "config.json"

POLL_INTERVAL_SEC = 30.0
FALLBACK_POLL_INTERVAL_SEC = 30.0
SSE_RECONNECT_BASE_SEC = 1.0
SSE_RECONNECT_MAX_SEC = 15.0
QUEUE_DRAIN_MS = 30
PAGE_SIZE = 15
TOAST_AUTO_HIDE_MS = 20000
EDGE_MARGIN_PX = 16
DRAWER_WIDTH = 384
DRAWER_HEIGHT = 510
TOAST_WIDTH = 352

# Palette matching extension UI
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


def make_button(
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
    btn._btn_command = command  # type: ignore[attr-defined]
    btn.invoke = command  # type: ignore[attr-defined]
    btn.bind("<Enter>", lambda _e, b=btn: b.configure(bg=b._btn_hover_bg))  # type: ignore[attr-defined]
    btn.bind("<Leave>", lambda _e, b=btn: b.configure(bg=b._btn_bg))  # type: ignore[attr-defined]
    btn.bind("<Button-1>", lambda _e: command())
    return btn


def update_button(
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


def priority_color(priority: str) -> str:
    if priority == "critical":
        return COLOR_CRITICAL
    if priority == "high":
        return COLOR_HIGH
    if priority == "normal":
        return BORDER_ACCENT
    return COLOR_OFFLINE
