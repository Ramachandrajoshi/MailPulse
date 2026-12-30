"""Floating desktop toast notification helpers for MailPulse."""

from __future__ import annotations

import tkinter as tk
from typing import Any

from desktop.cards import get_toast_header_meta
from desktop.client import format_geometry, format_received_time, format_urgency_reason
from desktop.theme import (
    BG_BASE,
    BG_BTN,
    BG_DONE,
    BG_DONE_HOVER,
    BG_PRIMARY,
    BG_PRIMARY_HOVER,
    BORDER_ACCENT,
    COLOR_OK,
    FG_MUTED,
    FG_PRIMARY,
    FG_SECONDARY,
    FG_TAG,
    TOAST_AUTO_HIDE_MS,
    TOAST_WIDTH,
    make_button,
)
from desktop.win32 import apply_win11_rounded_corners

_make_button = make_button


def show_goal_toast(app: Any, reminder: dict[str, Any]) -> None:
    app._hide_toast()
    sc = reminder.get("scorecard") or {}
    win = tk.Toplevel(app.root)
    win.overrideredirect(True)
    win.attributes("-topmost", True)
    try:
        win.attributes("-alpha", 0.97)
    except tk.TclError:
        pass
    border_col = COLOR_OK if sc.get("allAchieved") else BORDER_ACCENT
    win.configure(bg=border_col)
    app.toast_win = win

    inner = tk.Frame(win, bg=BG_BASE, padx=12, pady=10)
    inner.pack(fill="both", expand=True, padx=1, pady=1)

    top_row = tk.Frame(inner, bg=BG_BASE)
    top_row.pack(fill="x")
    tk.Label(top_row, text=str(reminder.get("title") or "Daily Goals"), bg=BG_BASE, fg=FG_TAG, font=("Segoe UI", 8, "bold")).pack(side="left")
    _make_button(top_row, "×", app._hide_toast, bg=BG_BASE, hover_bg=BG_BTN, fg=FG_MUTED, font=("Segoe UI", 10, "bold"), padx=5, pady=0).pack(side="right")

    msg = f"Goals: {sc.get('goalsDone', 0)}/{sc.get('goalsTotal', 0)} achieved\nReplies today: {sc.get('repliedToday', 0)} done · {sc.get('pendingReplies', 0)} pending"
    tk.Label(inner, text=msg, bg=BG_BASE, fg=FG_PRIMARY, font=("Segoe UI", 8), justify="left", anchor="w").pack(fill="x", pady=(6, 8))

    btn_row = tk.Frame(inner, bg=BG_BASE)
    btn_row.pack(fill="x")
    _make_button(
        btn_row,
        "Open Goals",
        lambda: (setattr(self, "active_tab", "goals"), app._toggle_expand(True)),
        bg=BG_PRIMARY,
        hover_bg=BG_PRIMARY_HOVER,
    ).pack(side="left")

    win.update_idletasks()
    app._reposition_toast()
    apply_win11_rounded_corners(win)
    app._toast_after_id = app.root.after(TOAST_AUTO_HIDE_MS, app._hide_toast)


def show_email_toast(app: Any, email: dict[str, Any]) -> None:
    app._hide_toast()
    app.toast_email = email
    prio = str(email.get("priority") or "normal")
    border_col, prio_lbl = get_toast_header_meta(email)

    win = tk.Toplevel(app.root)
    win.overrideredirect(True)
    win.attributes("-topmost", True)
    try:
        win.attributes("-alpha", 0.97)
    except tk.TclError:
        pass
    win.configure(bg=border_col)
    app.toast_win = win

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
        app._hide_toast,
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
        lambda e=email: app._open_email(e),
        bg=BG_PRIMARY,
        hover_bg=BG_PRIMARY_HOVER,
    ).pack(side="left", padx=(0, 5))
    _make_button(
        btn_row,
        "Snooze 30m",
        lambda eid=email["id"]: app._perform_action(eid, "snooze", minutes=30),
    ).pack(side="left", padx=(0, 5))
    _make_button(
        btn_row,
        "Done ✓",
        lambda eid=email["id"]: app._perform_action(eid, "done"),
        bg=BG_DONE,
        hover_bg=BG_DONE_HOVER,
    ).pack(side="left")

    win.update_idletasks()
    app._reposition_toast()
    apply_win11_rounded_corners(win)
    app._toast_after_id = app.root.after(TOAST_AUTO_HIDE_MS, app._hide_toast)


def reposition_toast(app: Any) -> None:
    if not app.toast_win or not app.toast_win.winfo_exists():
        return
    app.toast_win.update_idletasks()
    tw = TOAST_WIDTH
    th = max(120, app.toast_win.winfo_reqheight())
    if app._last_geom is not None:
        rw, rh, rx, ry = app._last_geom
    else:
        app.root.update_idletasks()
        rx = app.root.winfo_x()
        ry = app.root.winfo_y()
        rw = app.root.winfo_width()
        rh = app.root.winfo_height()
    left, top, right, bottom = app._get_work_area(
        app.root, point=(rx + rw // 2, ry + rh // 2)
    )
    x = max(left + 4, min(right - tw - 4, rx + rw - tw))
    y = ry - th - 10
    if y < top + 4:
        y = min(bottom - th - 4, ry + rh + 10)
    y = max(top + 4, y)
    app.toast_win.geometry(format_geometry(tw, th, x, y))


def hide_toast(app: Any) -> None:
    if app._toast_after_id:
        try:
            app.root.after_cancel(app._toast_after_id)
        except tk.TclError:
            pass
        app._toast_after_id = None
    if app.toast_win and app.toast_win.winfo_exists():
        try:
            app.toast_win.destroy()
        except tk.TclError:
            pass
    app.toast_win = None
    app.toast_email = None

    # ------------------------------------------------------------------
    # Main rendering (persistent pill & drawer with in-place updates)
    # ------------------------------------------------------------------
