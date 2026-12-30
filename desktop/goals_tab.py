"""Daily Goals tab skeleton and incremental updater for MailPulse desktop drawer."""

from __future__ import annotations

import tkinter as tk
from typing import Any, Callable

from desktop.theme import (
    BG_BASE,
    BG_BTN,
    BG_BTN_HOVER,
    BG_CARD,
    BG_DONE,
    BG_DONE_HOVER,
    BG_PRIMARY,
    BG_PRIMARY_HOVER,
    BORDER_ACCENT,
    BORDER_SUBTLE,
    DRAWER_WIDTH,
    FG_MUTED,
    FG_PRIMARY,
    make_button,
    update_button,
)

_make_button = make_button
_update_button = update_button


def ensure_goals_skeleton(app: Any, on_mousewheel: Callable[[tk.Event[Any]], None]) -> dict[str, Any]:
    assert app._cards_frame is not None
    if app._goals_widgets is not None:
        return app._goals_widgets

    app._clear_cards_container()
    app._last_tab_filter = ("goals", app.profile_filter, app.conn_status != "connected")

    # Scorecard card
    sc_card = tk.Frame(
        app._cards_frame,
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
        lambda: app._run_async(lambda: app.client.send_goal_recap(), "recap_done", meta="Sent recap to Teams!"),
        bg=BG_PRIMARY,
        hover_bg=BG_PRIMARY_HOVER,
    ).pack(side="left", padx=(0, 5))

    carry_btn = _make_button(
        sc_btns,
        "",
        lambda: app._run_goal_mutation(lambda: app.client.carry_over_goals(), "Carried over yesterday’s goals"),
    )

    # Quick-add input row (persistent so typing/focus survives polls)
    add_row = tk.Frame(app._cards_frame, bg=BG_BASE)
    add_row.pack(fill="x", pady=(0, 8))

    entry = tk.Entry(
        add_row,
        textvariable=app.goal_entry_var,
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
    entry.bind("<Button-1>", lambda _e: (app.root.focus_force(), entry.focus_set()))

    def submit_goal() -> str:
        text = app.goal_entry_var.get().strip()
        if not text:
            return "break"
        app.goal_entry_var.set("")
        app._run_goal_mutation(lambda t=text: app.client.add_goal(t), "Goal added!")
        return "break"

    entry.bind("<Return>", lambda _e: submit_goal())
    _make_button(add_row, "+ Add", submit_goal, bg=BG_PRIMARY, hover_bg=BG_PRIMARY_HOVER, pady=4).pack(side="right")

    goals_list_frame = tk.Frame(app._cards_frame, bg=BG_BASE)
    goals_list_frame.pack(fill="x")

    for w in (sc_card, sc_label, sc_btns, add_row, goals_list_frame):
        w.bind("<MouseWheel>", on_mousewheel)

    app._goals_entry = entry
    app._goals_widgets = {
        "sc_label": sc_label,
        "carry_btn": carry_btn,
        "list_frame": goals_list_frame,
    }
    app._goals_sc_sig = None
    app._goals_list_sig = None
    return app._goals_widgets


def update_goals_tab(
    app: Any,
    state: dict[str, Any],
    on_mousewheel: Callable[[tk.Event[Any]], None],
) -> None:
    gw = app._ensure_goals_skeleton(on_mousewheel)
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
    if sc_sig != app._goals_sc_sig:
        app._goals_sc_sig = sc_sig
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
    if goals_sig == app._goals_list_sig:
        return
    app._goals_list_sig = goals_sig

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
            lambda i=gid: app._perform_goal_action(i, "toggle", "Updated goal"),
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
            lambda i=gid: app._perform_goal_action(i, "delete", "Deleted goal"),
            bg=BG_CARD,
            hover_bg=BG_BTN,
            fg=FG_MUTED,
            padx=5,
            pady=0,
        ).pack(side="right")

        row.bind("<MouseWheel>", on_mousewheel)
