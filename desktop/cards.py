"""Email card rendering and badge/header helpers for MailPulse desktop drawer."""

from __future__ import annotations

import tkinter as tk
from typing import Any, Callable

from desktop.client import format_card_time, format_urgency_reason, tomorrow_morning_ms
from desktop.theme import (
    BG_CARD,
    BG_BTN,
    BG_BTN_HOVER,
    BG_DONE,
    BG_DONE_HOVER,
    BG_PRIMARY,
    BG_PRIMARY_HOVER,
    BORDER_ACCENT,
    BORDER_SUBTLE,
    COLOR_CRITICAL,
    COLOR_HIGH,
    DRAWER_WIDTH,
    FG_MUTED,
    FG_PRIMARY,
    FG_SECONDARY,
    FG_TAG,
    make_button,
    priority_color,
)

_make_button = make_button
_priority_color = priority_color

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




def build_email_card(
    app: Any,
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

    _make_button(btns, "Open", lambda e=email: app._open_email(e), bg=BG_PRIMARY, hover_bg=BG_PRIMARY_HOVER).pack(side="left", padx=(0, 4))

    if mode == "filtered":
        _make_button(btns, "Keep", lambda i=eid: app._perform_action(i, "boost"), bg=BG_DONE, hover_bg=BG_DONE_HOVER).pack(side="left", padx=(0, 4))
        _make_button(btns, "✕", lambda i=eid: app._perform_action(i, "dismiss"), padx=6).pack(side="left")
    else:
        if mode == "snoozed":
            _make_button(btns, "Unsnooze", lambda i=eid: app._perform_action(i, "unsnooze")).pack(side="left", padx=(0, 4))
        else:
            _make_button(
                btns,
                "Snooze",
                lambda i=eid: (setattr(self, "open_snooze_id", None if app.open_snooze_id == i else i), app._render_main()),
            ).pack(side="left", padx=(0, 4))

        _make_button(btns, "Done ✓", lambda i=eid: app._perform_action(i, "done"), bg=BG_DONE, hover_bg=BG_DONE_HOVER).pack(side="left", padx=(0, 3))
        _make_button(btns, "Draft", lambda i=eid: app._draft_reply_for_email(i), padx=5).pack(side="left", padx=(0, 3))
        _make_button(btns, "Mute", lambda i=eid: app._perform_action(i, "mute_sender"), padx=5).pack(side="left", padx=(0, 3))
        goal_text = f"Reply: {email.get('sender') or 'Contact'} — {email.get('subject') or 'email'}"[:140]
        _make_button(
            btns,
            "+Goal",
            lambda gt=goal_text, i=eid: app._run_goal_mutation(lambda: app.client.add_goal(gt, linked_email_id=i), "Added to today’s goals!"),
            padx=5,
        ).pack(side="left", padx=(0, 3))
        _make_button(btns, "✕", lambda i=eid: app._perform_action(i, "dismiss"), padx=5).pack(side="left", padx=(0, 3))

        if mode == "allUnread":
            pin_action = "unboost" if email.get("boosted") else "boost"
            pin_text = "Unpin" if email.get("boosted") else "Pin"
            _make_button(btns, pin_text, lambda i=eid, a=pin_action: app._perform_action(i, a)).pack(side="left")

    # Inline snooze presets
    if app.open_snooze_id == eid:
        srow = tk.Frame(body, bg=BG_CARD)
        srow.pack(fill="x", pady=(5, 0))
        _make_button(srow, "15m", lambda i=eid: app._perform_action(i, "snooze", minutes=15), padx=6).pack(side="left", padx=(0, 4))
        _make_button(srow, "1h", lambda i=eid: app._perform_action(i, "snooze", minutes=60), padx=6).pack(side="left", padx=(0, 4))
        _make_button(srow, "3h", lambda i=eid: app._perform_action(i, "snooze", minutes=180), padx=6).pack(side="left", padx=(0, 4))
        _make_button(srow, "Tomorrow 9am", lambda i=eid: app._perform_action(i, "snooze", until=tomorrow_morning_ms()), padx=6).pack(side="left")

    app._email_card_refs[eid] = {
        "outer": outer,
        "time_lbl": time_lbl,
        "right_txt": right_txt,
        "struct_key": struct_key,
        "mode": mode,
    }
