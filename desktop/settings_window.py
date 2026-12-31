"""Centralized dark-themed Settings window for MailPulse Desktop Widget.

Pure Python standard library + tkinter (no ttk, no third-party dependencies).
Manages bridge-wide settings across 3 tabs: AI & Triage, Teams & Alerts, Goals & Profiles.
"""

from __future__ import annotations

import queue
import re
import threading
import tkinter as tk
from typing import Any, Callable, ClassVar

from desktop.client import BridgeClient, load_bridge_config
from desktop.theme import (
    BG_BASE,
    BG_BTN,
    BG_BTN_HOVER,
    BG_PRIMARY,
    BG_PRIMARY_HOVER,
    BG_SURFACE,
    BORDER_ACCENT,
    BORDER_SUBTLE,
    COLOR_CRITICAL,
    COLOR_HIGH,
    COLOR_OK,
    FG_MUTED,
    FG_PRIMARY,
    FG_SECONDARY,
    FG_TAG,
    make_button,
    update_button,
)

PROVIDERS = ("local", "ollama", "gemini", "openai")
TEAMS_PRIORITIES = ("needs_reply", "critical", "all_work")
TEAMS_FORMATS = ("adaptive_card", "simple_json")

_EOD_TIME_RE = re.compile(r"^([01]\d|2[0-3]):[0-5]\d$")
_EOD_HOUR_RE = re.compile(r"^\d{1,2}$")
_EOD_SHORT_RE = re.compile(r"^(\d):([0-5]\d)$")


def apply_provider_defaults(provider: str, base_url: str, model: str) -> tuple[str, str]:
    """Return smart (base_url, model) defaults when switching AI providers."""
    prov = str(provider or "local").strip().lower()
    url = str(base_url or "").strip()
    mdl = str(model or "").strip()

    if prov == "ollama":
        if not url or "api.openai.com" in url:
            url = "http://127.0.0.1:11434"
        if not mdl or mdl.startswith("gemini") or mdl.startswith("gpt"):
            mdl = "llama3.2"
        return url, mdl

    if prov == "gemini":
        if not mdl or mdl == "llama3.2" or mdl.startswith("gpt"):
            mdl = "gemini-2.5-flash"
        return url, mdl

    if prov == "openai":
        if not url or "11434" in url:
            url = "https://api.openai.com/v1"
        if not mdl or mdl == "llama3.2" or mdl.startswith("gemini"):
            mdl = "gpt-4o-mini"
        return url, mdl

    return base_url, model


def provider_field_visibility(provider: str) -> dict[str, bool]:
    """Return visibility flags for LLM configuration rows based on provider."""
    prov = str(provider or "local").strip().lower()
    if prov == "ollama":
        return {"base_url": True, "model": True, "api_key": False, "min_score": True}
    if prov == "gemini":
        return {"base_url": False, "model": True, "api_key": True, "min_score": True}
    if prov == "openai":
        return {"base_url": True, "model": True, "api_key": True, "min_score": True}
    return {"base_url": False, "model": False, "api_key": False, "min_score": False}


def normalize_eod_time(text: str) -> str | None:
    """Normalize EOD recap time input ('17' -> '17:00', '9:30' -> '09:30'), or None if invalid."""
    raw = str(text or "").strip()
    if not raw:
        return None
    if _EOD_HOUR_RE.match(raw):
        hour = int(raw)
        if 0 <= hour <= 23:
            return f"{hour:02d}:00"
        return None
    short = _EOD_SHORT_RE.match(raw)
    if short:
        return f"0{short.group(1)}:{short.group(2)}"
    if _EOD_TIME_RE.match(raw):
        return raw
    return None


def join_list(values: Any) -> str:
    """Join a list of strings with ', ', returning '' for non-lists."""
    if not isinstance(values, list):
        return ""
    return ", ".join(str(v).strip() for v in values if str(v).strip())


def _to_int(text: Any, fallback: int) -> int:
    try:
        return int(round(float(str(text).strip())))
    except (TypeError, ValueError):
        return fallback


class SettingsWindow:
    """Single-instance dark-themed settings dialog for centralized MailPulse config."""

    _instance: ClassVar["SettingsWindow | None"] = None

    @classmethod
    def show(
        cls,
        master: tk.Misc,
        client: BridgeClient,
        get_profiles: Callable[[], list[dict[str, Any]]] | None = None,
        on_saved: Callable[[], None] | None = None,
    ) -> "SettingsWindow":
        if cls._instance is not None and cls._instance.is_open():
            cls._instance.refresh_profiles()
            cls._instance.focus()
            return cls._instance
        inst = cls(master, client, get_profiles=get_profiles, on_saved=on_saved)
        cls._instance = inst
        return inst

    def __init__(
        self,
        master: tk.Misc,
        client: BridgeClient,
        get_profiles: Callable[[], list[dict[str, Any]]] | None = None,
        on_saved: Callable[[], None] | None = None,
        autoload: bool = True,
    ):
        self.master = master
        self.client = client
        self._get_profiles = get_profiles
        self._on_saved = on_saved
        self._queue: queue.Queue[tuple[Callable[[dict[str, Any]], None], dict[str, Any]]] = queue.Queue()
        self._closed = False
        self._populating = False
        self._drain_after_id: str | None = None
        self.active_tab = "ai"
        self._tab_buttons: dict[str, tk.Label] = {}
        self._pages: dict[str, tuple[tk.Frame, tk.Canvas]] = {}
        self._rows: dict[str, tk.Frame] = {}
        self._profile_rows: list[tk.Frame] = []

        self.win = tk.Toplevel(master)
        self.win.title("MailPulse Settings")
        self.win.overrideredirect(False)
        self.win.configure(bg=BG_BASE)
        self.win.minsize(520, 540)
        self.win.resizable(True, True)

        width, height = 560, 640
        try:
            sw = self.win.winfo_screenwidth()
            sh = self.win.winfo_screenheight()
            x = max(0, (sw - width) // 2)
            y = max(0, (sh - height) // 2)
            self.win.geometry(f"{width}x{height}+{x}+{y}")
        except tk.TclError:
            self.win.geometry(f"{width}x{height}")

        try:
            self.win.attributes("-topmost", True)
            self.win.lift()
            self.win.focus_force()
        except tk.TclError:
            pass

        self.win.bind("<Escape>", lambda _e: self.close())
        self.win.bind("<MouseWheel>", self._on_mousewheel)
        self.win.protocol("WM_DELETE_WINDOW", self.close)

        self.vars: dict[str, tk.Variable] = {
            "provider": tk.StringVar(master=self.win, value="local"),
            "base_url": tk.StringVar(master=self.win, value="http://127.0.0.1:11434"),
            "model": tk.StringVar(master=self.win, value="llama3.2"),
            "api_key": tk.StringVar(master=self.win, value=""),
            "min_score": tk.StringVar(master=self.win, value="30"),
            "max_age": tk.StringVar(master=self.win, value="24"),
            "user_aliases": tk.StringVar(master=self.win, value=""),
            "user_emails": tk.StringVar(master=self.win, value=""),
            "vip_senders": tk.StringVar(master=self.win, value=""),
            "urgent_keywords": tk.StringVar(master=self.win, value=""),
            "ignored_senders": tk.StringVar(master=self.win, value=""),
            "webhook_url": tk.StringVar(master=self.win, value=""),
            "teams_min_priority": tk.StringVar(master=self.win, value="needs_reply"),
            "teams_format": tk.StringVar(master=self.win, value="adaptive_card"),
            "crit_interval": tk.StringVar(master=self.win, value="15"),
            "high_interval": tk.StringVar(master=self.win, value="30"),
            "pause_outside_workday": tk.BooleanVar(master=self.win, value=False),
            "goals_interval": tk.StringVar(master=self.win, value="120"),
            "goals_start": tk.StringVar(master=self.win, value="9"),
            "goals_end": tk.StringVar(master=self.win, value="20"),
            "goals_eod": tk.StringVar(master=self.win, value="17:30"),
            "filter_noise": tk.BooleanVar(master=self.win, value=True),
            "ignore_read": tk.BooleanVar(master=self.win, value=True),
            "treat_cc": tk.BooleanVar(master=self.win, value=True),
            "teams_enabled": tk.BooleanVar(master=self.win, value=False),
            "teams_repeat": tk.BooleanVar(master=self.win, value=False),
            "goals_enabled": tk.BooleanVar(master=self.win, value=True),
            "goals_send_teams": tk.BooleanVar(master=self.win, value=True),
        }

        self._build_ui()
        self.vars["provider"].trace_add("write", lambda *_args: self._on_provider_changed())
        self._update_visibility()
        self.select_tab("ai")
        self.refresh_profiles()

        self._drain_after_id = self.win.after(50, self._drain)
        if autoload:
            self._load()

    # ------------------------------------------------------------------
    # Async queue (Tk updates strictly on main thread)
    # ------------------------------------------------------------------

    def _run_async(
        self,
        fn: Callable[[], dict[str, Any]],
        callback: Callable[[dict[str, Any]], None],
    ) -> None:
        def worker() -> None:
            try:
                res = fn()
            except Exception as exc:
                res = {"ok": False, "error": str(exc)}
            self._queue.put((callback, res))

        threading.Thread(target=worker, daemon=True).start()

    def _drain(self) -> None:
        if self._closed:
            return
        try:
            while True:
                callback, res = self._queue.get_nowait()
                if self.is_open():
                    callback(res)
        except queue.Empty:
            pass
        if not self._closed and self.is_open():
            try:
                self._drain_after_id = self.win.after(50, self._drain)
            except tk.TclError:
                pass

    # ------------------------------------------------------------------
    # Dark-themed widget builders
    # ------------------------------------------------------------------

    def _section_header(self, parent: tk.Misc, text: str, row: int) -> int:
        lbl = tk.Label(
            parent,
            text=text,
            bg=BG_BASE,
            fg=FG_TAG,
            font=("Segoe UI", 9, "bold"),
            anchor="w",
        )
        lbl.grid(row=row, column=0, sticky="ew", pady=(12, 4))
        return row + 1

    def _label(self, parent: tk.Misc, text: str, **kwargs: Any) -> tk.Label:
        return tk.Label(
            parent,
            text=text,
            bg=kwargs.pop("bg", BG_BASE),
            fg=kwargs.pop("fg", FG_SECONDARY),
            font=kwargs.pop("font", ("Segoe UI", 9)),
            anchor=kwargs.pop("anchor", "w"),
            **kwargs,
        )

    def _entry(self, parent: tk.Misc, var: tk.StringVar, show: str = "", width: int | None = None) -> tk.Entry:
        opts: dict[str, Any] = {
            "textvariable": var,
            "bg": BG_SURFACE,
            "fg": FG_PRIMARY,
            "insertbackground": FG_PRIMARY,
            "relief": "flat",
            "highlightthickness": 1,
            "highlightbackground": BORDER_SUBTLE,
            "highlightcolor": BORDER_ACCENT,
            "font": ("Segoe UI", 9),
        }
        if show:
            opts["show"] = show
        if width is not None:
            opts["width"] = width
        return tk.Entry(parent, **opts)

    def _checkbox(self, parent: tk.Misc, text: str, var: tk.BooleanVar) -> tk.Checkbutton:
        return tk.Checkbutton(
            parent,
            text=text,
            variable=var,
            bg=BG_BASE,
            fg=FG_PRIMARY,
            selectcolor=BG_SURFACE,
            activebackground=BG_BASE,
            activeforeground=FG_PRIMARY,
            highlightthickness=0,
            bd=0,
            anchor="w",
            font=("Segoe UI", 9),
            cursor="hand2",
        )

    def _option_menu(self, parent: tk.Misc, var: tk.StringVar, choices: tuple[str, ...]) -> tk.OptionMenu:
        menu_btn = tk.OptionMenu(parent, var, *choices)
        menu_btn.configure(
            bg=BG_BTN,
            fg=FG_PRIMARY,
            activebackground=BG_BTN_HOVER,
            activeforeground=FG_PRIMARY,
            relief="flat",
            highlightthickness=1,
            highlightbackground=BORDER_SUBTLE,
            font=("Segoe UI", 9),
            anchor="w",
            padx=8,
            pady=3,
            cursor="hand2",
        )
        menu = menu_btn["menu"]
        menu.configure(
            bg=BG_SURFACE,
            fg=FG_PRIMARY,
            activebackground=BG_PRIMARY,
            activeforeground="#ffffff",
            borderwidth=0,
            font=("Segoe UI", 9),
        )
        return menu_btn

    def _make_scrollable_page(self, key: str) -> tk.Frame:
        outer = tk.Frame(self.win, bg=BG_BASE)
        canvas = tk.Canvas(outer, bg=BG_BASE, highlightthickness=0, bd=0)
        scrollbar = tk.Scrollbar(outer, orient="vertical", command=canvas.yview, bg=BG_SURFACE, troughcolor=BG_BASE)
        canvas.configure(yscrollcommand=scrollbar.set)
        scrollbar.pack(side="right", fill="y")
        canvas.pack(side="left", fill="both", expand=True)

        inner = tk.Frame(canvas, bg=BG_BASE, padx=16, pady=12)
        inner.columnconfigure(0, weight=1)
        win_id = canvas.create_window((0, 0), window=inner, anchor="nw")

        inner.bind("<Configure>", lambda _e, c=canvas: c.configure(scrollregion=c.bbox("all")))
        canvas.bind("<Configure>", lambda e, c=canvas, wid=win_id: c.itemconfigure(wid, width=e.width))

        self._pages[key] = (outer, canvas)
        return inner

    def _on_mousewheel(self, event: tk.Event[Any]) -> None:
        entry = self._pages.get(self.active_tab)
        if not entry:
            return
        _outer, canvas = entry
        if canvas.winfo_exists() and canvas.winfo_ismapped():
            canvas.yview_scroll(int(-1 * (event.delta / 120)), "units")

    # ------------------------------------------------------------------
    # Layout construction
    # ------------------------------------------------------------------

    def _build_ui(self) -> None:
        # Header & tab bar
        hdr = tk.Frame(self.win, bg=BG_SURFACE, padx=16, pady=10)
        hdr.pack(fill="x")
        tk.Label(
            hdr,
            text="MailPulse Settings",
            bg=BG_SURFACE,
            fg=FG_PRIMARY,
            font=("Segoe UI", 12, "bold"),
        ).pack(side="left")
        tk.Label(
            hdr,
            text="Centralized bridge configuration (all Edge profiles)",
            bg=BG_SURFACE,
            fg=FG_MUTED,
            font=("Segoe UI", 8),
        ).pack(side="right")

        tab_bar = tk.Frame(self.win, bg=BG_BASE, padx=12, pady=6)
        tab_bar.pack(fill="x")
        for key, label in (
            ("ai", "AI & Triage"),
            ("teams", "Teams & Alerts"),
            ("goals", "Goals & Profiles"),
        ):
            btn = make_button(
                tab_bar,
                label,
                lambda k=key: self.select_tab(k),
                bg=BG_BASE,
                hover_bg=BG_SURFACE,
                fg=FG_MUTED,
                font=("Segoe UI", 9, "bold"),
                padx=12,
                pady=6,
            )
            btn.pack(side="left", padx=(0, 6))
            self._tab_buttons[key] = btn

        tk.Frame(self.win, bg=BORDER_SUBTLE, height=1).pack(fill="x")

        # Footer packed before scrollable pages so it stays pinned at bottom
        tk.Frame(self.win, bg=BORDER_SUBTLE, height=1).pack(side="bottom", fill="x")
        footer = tk.Frame(self.win, bg=BG_SURFACE, padx=16, pady=10)
        footer.pack(side="bottom", fill="x")

        self.status_label = tk.Label(
            footer,
            text="",
            bg=BG_SURFACE,
            fg=FG_MUTED,
            font=("Segoe UI", 8),
            anchor="w",
            justify="left",
            wraplength=300,
        )
        self.status_label.pack(side="left", fill="x", expand=True)

        make_button(
            footer,
            "Save Settings",
            self._save,
            bg=BG_PRIMARY,
            hover_bg=BG_PRIMARY_HOVER,
            fg="#ffffff",
            font=("Segoe UI", 9, "bold"),
            padx=14,
            pady=5,
        ).pack(side="right", padx=(8, 0))
        make_button(
            footer,
            "Close",
            self.close,
            bg=BG_BTN,
            hover_bg=BG_BTN_HOVER,
            fg=FG_PRIMARY,
            font=("Segoe UI", 9, "bold"),
            padx=12,
            pady=5,
        ).pack(side="right")

        self._build_ai_tab(self._make_scrollable_page("ai"))
        self._build_teams_tab(self._make_scrollable_page("teams"))
        self._build_goals_tab(self._make_scrollable_page("goals"))

    def _build_ai_tab(self, parent: tk.Frame) -> None:
        r = 0
        # Provider selector
        prov_row = tk.Frame(parent, bg=BG_BASE)
        prov_row.grid(row=r, column=0, sticky="ew", pady=(0, 8))
        r += 1
        self._label(prov_row, "AI Provider").pack(anchor="w", pady=(0, 3))
        self._option_menu(prov_row, self.vars["provider"], PROVIDERS).pack(fill="x")  # type: ignore[arg-type]

        # Dynamic Base URL row
        base_row = tk.Frame(parent, bg=BG_BASE)
        base_row.grid(row=r, column=0, sticky="ew", pady=(0, 8))
        r += 1
        self._label(base_row, "Base URL").pack(anchor="w", pady=(0, 3))
        self._entry(base_row, self.vars["base_url"]).pack(fill="x", ipady=4)  # type: ignore[arg-type]
        self._rows["base_url"] = base_row

        # Dynamic Model row
        model_row = tk.Frame(parent, bg=BG_BASE)
        model_row.grid(row=r, column=0, sticky="ew", pady=(0, 8))
        r += 1
        self._label(model_row, "Model Name").pack(anchor="w", pady=(0, 3))
        self._entry(model_row, self.vars["model"]).pack(fill="x", ipady=4)  # type: ignore[arg-type]
        self._rows["model"] = model_row

        # Dynamic API Key row
        key_row = tk.Frame(parent, bg=BG_BASE)
        key_row.grid(row=r, column=0, sticky="ew", pady=(0, 8))
        r += 1
        key_hdr = tk.Frame(key_row, bg=BG_BASE)
        key_hdr.pack(fill="x", pady=(0, 3))
        self._label(key_hdr, "API Key").pack(side="left")
        self.api_key_status = tk.Label(
            key_hdr,
            text="(none saved)",
            bg=BG_BASE,
            fg=FG_MUTED,
            font=("Segoe UI", 8),
        )
        self.api_key_status.pack(side="left", padx=(6, 0))
        key_input = tk.Frame(key_row, bg=BG_BASE)
        key_input.pack(fill="x")
        self._entry(key_input, self.vars["api_key"], show="•").pack(side="left", fill="x", expand=True, ipady=4)  # type: ignore[arg-type]
        make_button(
            key_input,
            "Clear",
            self._clear_api_key,
            bg=BG_BTN,
            hover_bg=BG_BTN_HOVER,
            fg=FG_PRIMARY,
            font=("Segoe UI", 8, "bold"),
            padx=10,
            pady=4,
        ).pack(side="right", padx=(6, 0))
        self._rows["api_key"] = key_row

        # Dynamic Min Score for LLM row
        min_score_row = tk.Frame(parent, bg=BG_BASE)
        min_score_row.grid(row=r, column=0, sticky="ew", pady=(0, 8))
        r += 1
        self._label(min_score_row, "Min Score for LLM (0–100)").pack(anchor="w", pady=(0, 3))
        self._entry(min_score_row, self.vars["min_score"], width=10).pack(anchor="w", ipady=4)  # type: ignore[arg-type]
        self._rows["min_score"] = min_score_row

        # Test AI button & inline status
        test_row = tk.Frame(parent, bg=BG_BASE)
        test_row.grid(row=r, column=0, sticky="ew", pady=(2, 8))
        r += 1
        make_button(
            test_row,
            "Test AI",
            self._test_llm,
            bg=BG_BTN,
            hover_bg=BG_BTN_HOVER,
            fg=FG_PRIMARY,
            font=("Segoe UI", 8, "bold"),
            padx=12,
            pady=5,
        ).pack(side="left")
        self.llm_status = tk.Label(
            test_row,
            text="",
            bg=BG_BASE,
            fg=FG_MUTED,
            font=("Segoe UI", 8),
            anchor="w",
            wraplength=390,
            justify="left",
        )
        self.llm_status.pack(side="left", padx=(10, 0), fill="x", expand=True)

        # Triage & filtering
        r = self._section_header(parent, "Triage & Noise Filtering", r)

        age_row = tk.Frame(parent, bg=BG_BASE)
        age_row.grid(row=r, column=0, sticky="ew", pady=(0, 6))
        r += 1
        self._label(age_row, "Max Email Age (hours)").pack(side="left")
        self._entry(age_row, self.vars["max_age"], width=8).pack(side="left", padx=(10, 0), ipady=3)  # type: ignore[arg-type]

        for var_key, text in (
            ("filter_noise", "Auto-filter Promotions, Teams, Ads & System Notices"),
            ("ignore_read", "Ignore already-read emails (only alert on unread)"),
            ("treat_cc", "Treat CC & other-addressed emails as FYI unless mentioned"),
        ):
            cb = self._checkbox(parent, text, self.vars[var_key])  # type: ignore[arg-type]
            cb.grid(row=r, column=0, sticky="w", pady=2)
            r += 1

        # Role context multi-line text
        r = self._section_header(parent, "Identity, VIPs & Keywords", r)
        self._label(parent, "Your Role & Triage Context").grid(row=r, column=0, sticky="w", pady=(0, 3))
        r += 1
        self.role_text = tk.Text(
            parent,
            height=4,
            wrap="word",
            bg=BG_SURFACE,
            fg=FG_PRIMARY,
            insertbackground=FG_PRIMARY,
            relief="flat",
            highlightthickness=1,
            highlightbackground=BORDER_SUBTLE,
            highlightcolor=BORDER_ACCENT,
            font=("Segoe UI", 9),
            padx=6,
            pady=4,
        )
        self.role_text.grid(row=r, column=0, sticky="ew", pady=(0, 8))
        r += 1

        for var_key, label_text in (
            ("user_aliases", "Your Names / Aliases (comma-separated)"),
            ("user_emails", "Your Email Addresses (comma-separated)"),
            ("vip_senders", "VIP Senders — always notify (comma-separated)"),
            ("urgent_keywords", "Extra Urgent Keywords (comma-separated)"),
            ("ignored_senders", "Ignored / Muted Senders (comma-separated)"),
        ):
            field = tk.Frame(parent, bg=BG_BASE)
            field.grid(row=r, column=0, sticky="ew", pady=(0, 7))
            r += 1
            self._label(field, label_text).pack(anchor="w", pady=(0, 2))
            self._entry(field, self.vars[var_key]).pack(fill="x", ipady=4)  # type: ignore[arg-type]

    def _build_teams_tab(self, parent: tk.Frame) -> None:
        r = 0
        r = self._section_header(parent, "Microsoft Teams Workflow Alerts", r)

        cb_enabled = self._checkbox(
            parent,
            "Send important alerts to Microsoft Teams chat",
            self.vars["teams_enabled"],  # type: ignore[arg-type]
        )
        cb_enabled.grid(row=r, column=0, sticky="w", pady=(0, 8))
        r += 1

        wh_row = tk.Frame(parent, bg=BG_BASE)
        wh_row.grid(row=r, column=0, sticky="ew", pady=(0, 8))
        r += 1
        wh_hdr = tk.Frame(wh_row, bg=BG_BASE)
        wh_hdr.pack(fill="x", pady=(0, 3))
        self._label(wh_hdr, "Teams Webhook URL").pack(side="left")
        self.webhook_status = tk.Label(
            wh_hdr,
            text="(none saved)",
            bg=BG_BASE,
            fg=FG_MUTED,
            font=("Segoe UI", 8),
        )
        self.webhook_status.pack(side="left", padx=(6, 0))
        wh_input = tk.Frame(wh_row, bg=BG_BASE)
        wh_input.pack(fill="x")
        self._entry(wh_input, self.vars["webhook_url"], show="•").pack(side="left", fill="x", expand=True, ipady=4)  # type: ignore[arg-type]
        make_button(
            wh_input,
            "Clear",
            self._clear_webhook,
            bg=BG_BTN,
            hover_bg=BG_BTN_HOVER,
            fg=FG_PRIMARY,
            font=("Segoe UI", 8, "bold"),
            padx=10,
            pady=4,
        ).pack(side="right", padx=(6, 0))

        prio_row = tk.Frame(parent, bg=BG_BASE)
        prio_row.grid(row=r, column=0, sticky="ew", pady=(0, 8))
        r += 1
        self._label(prio_row, "Minimum Priority for Teams").pack(anchor="w", pady=(0, 3))
        self._option_menu(prio_row, self.vars["teams_min_priority"], TEAMS_PRIORITIES).pack(fill="x")  # type: ignore[arg-type]
        tk.Label(
            prio_row,
            text="needs_reply = Urgent & High · critical = Urgent only · all_work = all non-noise",
            bg=BG_BASE,
            fg=FG_MUTED,
            font=("Segoe UI", 8),
            anchor="w",
        ).pack(anchor="w", pady=(2, 0))

        fmt_row = tk.Frame(parent, bg=BG_BASE)
        fmt_row.grid(row=r, column=0, sticky="ew", pady=(0, 8))
        r += 1
        self._label(fmt_row, "Payload Format").pack(anchor="w", pady=(0, 3))
        self._option_menu(fmt_row, self.vars["teams_format"], TEAMS_FORMATS).pack(fill="x")  # type: ignore[arg-type]

        cb_repeat = self._checkbox(
            parent,
            "Repeat in Teams on reminder cadence",
            self.vars["teams_repeat"],  # type: ignore[arg-type]
        )
        cb_repeat.grid(row=r, column=0, sticky="w", pady=(0, 8))
        r += 1

        test_row = tk.Frame(parent, bg=BG_BASE)
        test_row.grid(row=r, column=0, sticky="ew", pady=(2, 10))
        r += 1
        make_button(
            test_row,
            "Test Teams Alert",
            self._test_teams,
            bg=BG_BTN,
            hover_bg=BG_BTN_HOVER,
            fg=FG_PRIMARY,
            font=("Segoe UI", 8, "bold"),
            padx=12,
            pady=5,
        ).pack(side="left")
        self.teams_status = tk.Label(
            test_row,
            text="",
            bg=BG_BASE,
            fg=FG_MUTED,
            font=("Segoe UI", 8),
            anchor="w",
            wraplength=340,
            justify="left",
        )
        self.teams_status.pack(side="left", padx=(10, 0), fill="x", expand=True)

        # Reminder intervals
        r = self._section_header(parent, "Reminder Intervals", r)
        intervals = tk.Frame(parent, bg=BG_BASE)
        intervals.grid(row=r, column=0, sticky="ew", pady=(0, 8))
        r += 1
        intervals.columnconfigure(0, weight=1)
        intervals.columnconfigure(1, weight=1)

        crit_box = tk.Frame(intervals, bg=BG_BASE)
        crit_box.grid(row=0, column=0, sticky="ew", padx=(0, 8))
        self._label(crit_box, "Critical reminder (minutes)").pack(anchor="w", pady=(0, 3))
        self._entry(crit_box, self.vars["crit_interval"], width=10).pack(anchor="w", ipady=4)  # type: ignore[arg-type]

        high_box = tk.Frame(intervals, bg=BG_BASE)
        high_box.grid(row=0, column=1, sticky="ew", padx=(8, 0))
        self._label(high_box, "High reminder (minutes)").pack(anchor="w", pady=(0, 3))
        self._entry(high_box, self.vars["high_interval"], width=10).pack(anchor="w", ipady=4)  # type: ignore[arg-type]

        cb_quiet = self._checkbox(
            parent,
            "Pause email popups & Teams alerts outside workday hours",
            self.vars["pause_outside_workday"],  # type: ignore[arg-type]
        )
        cb_quiet.grid(row=r, column=0, sticky="w", pady=(0, 4))
        r += 1
        tk.Label(
            parent,
            text="Uses Workday Start/End hours from Goals & Profiles tab. Counts & badges stay live.",
            bg=BG_BASE,
            fg=FG_MUTED,
            font=("Segoe UI", 8),
            anchor="w",
        ).grid(row=r, column=0, sticky="w", pady=(0, 8))
        r += 1

    def _build_goals_tab(self, parent: tk.Frame) -> None:
        r = 0
        r = self._section_header(parent, "Daily Goals & Check-Ins", r)

        cb_goals = self._checkbox(
            parent,
            "Enable daily goal check-ins & EOD recap",
            self.vars["goals_enabled"],  # type: ignore[arg-type]
        )
        cb_goals.grid(row=r, column=0, sticky="w", pady=(0, 8))
        r += 1

        grid_box = tk.Frame(parent, bg=BG_BASE)
        grid_box.grid(row=r, column=0, sticky="ew", pady=(0, 8))
        r += 1
        grid_box.columnconfigure(0, weight=1)
        grid_box.columnconfigure(1, weight=1)

        int_box = tk.Frame(grid_box, bg=BG_BASE)
        int_box.grid(row=0, column=0, sticky="ew", padx=(0, 8), pady=(0, 8))
        self._label(int_box, "Check-in Interval (minutes)").pack(anchor="w", pady=(0, 3))
        self._entry(int_box, self.vars["goals_interval"], width=10).pack(anchor="w", ipady=4)  # type: ignore[arg-type]

        eod_box = tk.Frame(grid_box, bg=BG_BASE)
        eod_box.grid(row=0, column=1, sticky="ew", padx=(8, 0), pady=(0, 8))
        self._label(eod_box, "EOD Recap Time (HH:MM)").pack(anchor="w", pady=(0, 3))
        self._entry(eod_box, self.vars["goals_eod"], width=10).pack(anchor="w", ipady=4)  # type: ignore[arg-type]

        start_box = tk.Frame(grid_box, bg=BG_BASE)
        start_box.grid(row=1, column=0, sticky="ew", padx=(0, 8))
        self._label(start_box, "Workday Start Hour (0–23)").pack(anchor="w", pady=(0, 3))
        self._entry(start_box, self.vars["goals_start"], width=10).pack(anchor="w", ipady=4)  # type: ignore[arg-type]

        end_box = tk.Frame(grid_box, bg=BG_BASE)
        end_box.grid(row=1, column=1, sticky="ew", padx=(8, 0))
        self._label(end_box, "Workday End Hour (1–24)").pack(anchor="w", pady=(0, 3))
        self._entry(end_box, self.vars["goals_end"], width=10).pack(anchor="w", ipady=4)  # type: ignore[arg-type]

        cb_goals_teams = self._checkbox(
            parent,
            "Send goal check-ins & EOD recap to Teams",
            self.vars["goals_send_teams"],  # type: ignore[arg-type]
        )
        cb_goals_teams.grid(row=r, column=0, sticky="w", pady=(2, 10))
        r += 1

        # Connected profiles (read-only) + Copy Pairing Token
        prof_hdr = tk.Frame(parent, bg=BG_BASE)
        prof_hdr.grid(row=r, column=0, sticky="ew", pady=(10, 4))
        r += 1
        tk.Label(
            prof_hdr,
            text="Connected Profiles",
            bg=BG_BASE,
            fg=FG_TAG,
            font=("Segoe UI", 9, "bold"),
            anchor="w",
        ).pack(side="left")
        make_button(
            prof_hdr,
            "Copy Pairing Token",
            self._copy_token,
            bg=BG_BTN,
            hover_bg=BG_BTN_HOVER,
            fg=FG_PRIMARY,
            font=("Segoe UI", 8, "bold"),
            padx=10,
            pady=3,
        ).pack(side="right")

        self._profiles_frame = tk.Frame(parent, bg=BG_BASE)
        self._profiles_frame.grid(row=r, column=0, sticky="ew", pady=(0, 8))
        r += 1

    # ------------------------------------------------------------------
    # Tab & visibility helpers
    # ------------------------------------------------------------------

    def select_tab(self, key: str) -> None:
        if key not in self._pages:
            return
        self.active_tab = key
        for k, (outer, _canvas) in self._pages.items():
            if k == key:
                outer.pack(fill="both", expand=True)
            else:
                outer.pack_forget()
        for k, btn in self._tab_buttons.items():
            if k == key:
                update_button(btn, bg=BG_SURFACE, hover_bg=BG_SURFACE, fg=FG_TAG)
            else:
                update_button(btn, bg=BG_BASE, hover_bg=BG_SURFACE, fg=FG_MUTED)
        if key == "goals":
            self.refresh_profiles()

    def _on_provider_changed(self) -> None:
        if not self._populating:
            provider = str(self.vars["provider"].get() or "local")
            new_url, new_model = apply_provider_defaults(
                provider,
                str(self.vars["base_url"].get() or ""),
                str(self.vars["model"].get() or ""),
            )
            self.vars["base_url"].set(new_url)
            self.vars["model"].set(new_model)
        self._update_visibility()

    def _update_visibility(self) -> None:
        vis = provider_field_visibility(str(self.vars["provider"].get() or "local"))
        for key, visible in vis.items():
            row_frame = self._rows.get(key)
            if not row_frame:
                continue
            if visible:
                row_frame.grid()
            else:
                row_frame.grid_remove()

    def refresh_profiles(self) -> None:
        if not hasattr(self, "_profiles_frame"):
            return
        for child in self._profiles_frame.winfo_children():
            child.destroy()
        self._profile_rows = []

        profiles: list[dict[str, Any]] = []
        if callable(self._get_profiles):
            try:
                profiles = list(self._get_profiles() or [])
            except Exception:
                profiles = []

        if not profiles:
            tk.Label(
                self._profiles_frame,
                text="No Edge profiles connected yet.",
                bg=BG_BASE,
                fg=FG_MUTED,
                font=("Segoe UI", 8),
                anchor="w",
                pady=6,
            ).pack(fill="x")
            return

        for p in profiles:
            row = tk.Frame(
                self._profiles_frame,
                bg=BG_SURFACE,
                highlightthickness=1,
                highlightbackground=BORDER_SUBTLE,
                padx=10,
                pady=7,
            )
            row.pack(fill="x", pady=(0, 5))

            color = str(p.get("color") or BORDER_ACCENT)
            name = str(p.get("name") or p.get("profileId") or "Unnamed")
            email = str(p.get("accountEmail") or "")
            status = str(p.get("status") or "stale").lower()
            status_color = COLOR_OK if status == "online" else COLOR_HIGH

            tk.Label(row, text="●", bg=BG_SURFACE, fg=color, font=("Segoe UI", 10)).pack(side="left", padx=(0, 7))
            tk.Label(row, text=name, bg=BG_SURFACE, fg=FG_PRIMARY, font=("Segoe UI", 9, "bold")).pack(side="left")
            if email:
                tk.Label(row, text=email, bg=BG_SURFACE, fg=FG_MUTED, font=("Segoe UI", 8)).pack(side="left", padx=(8, 0))
            tk.Label(row, text=status, bg=BG_SURFACE, fg=status_color, font=("Segoe UI", 8, "bold")).pack(side="right")

            self._profile_rows.append(row)

    # ------------------------------------------------------------------
    # Populate, validate, build payload
    # ------------------------------------------------------------------

    def populate(self, settings: dict[str, Any]) -> None:
        s = settings if isinstance(settings, dict) else {}
        summ = s.get("summarizer") if isinstance(s.get("summarizer"), dict) else {}
        rem = s.get("reminderIntervals") if isinstance(s.get("reminderIntervals"), dict) else {}
        teams = s.get("teams") if isinstance(s.get("teams"), dict) else {}
        goals = s.get("goals") if isinstance(s.get("goals"), dict) else {}

        self._populating = True
        try:
            self.vars["provider"].set(str(summ.get("provider") or "local"))
            self.vars["base_url"].set(str(summ.get("baseUrl") or "http://127.0.0.1:11434"))
            self.vars["model"].set(str(summ.get("model") or "llama3.2"))
            self.vars["api_key"].set("")
            self.vars["min_score"].set(str(summ.get("minScoreForLlm") if summ.get("minScoreForLlm") is not None else 30))

            if summ.get("hasApiKey"):
                self.api_key_status.configure(text=f"(saved: {summ.get('apiKeyMasked') or '****'})")
            else:
                self.api_key_status.configure(text="(none saved)")

            self.vars["max_age"].set(str(s.get("maxEmailAgeHours") if s.get("maxEmailAgeHours") is not None else 24))
            self.vars["filter_noise"].set(s.get("filterNoise") is not False)
            self.vars["ignore_read"].set(s.get("ignoreReadEmails") is not False)
            self.vars["treat_cc"].set(s.get("treatCcAsFyi") is not False)

            self.role_text.delete("1.0", tk.END)
            self.role_text.insert("1.0", str(s.get("userRoleContext") or ""))

            self.vars["user_aliases"].set(join_list(s.get("userAliases")))
            self.vars["user_emails"].set(join_list(s.get("userEmails")))
            self.vars["vip_senders"].set(join_list(s.get("vipSenders")))
            self.vars["urgent_keywords"].set(join_list(s.get("urgentKeywords")))
            self.vars["ignored_senders"].set(join_list(s.get("ignoredSenders")))

            self.vars["teams_enabled"].set(bool(teams.get("enabled")))
            self.vars["webhook_url"].set("")
            if teams.get("hasWebhookUrl"):
                self.webhook_status.configure(text=f"(saved: {teams.get('webhookUrlMasked') or '****'})")
            else:
                self.webhook_status.configure(text="(none saved)")
            self.vars["teams_min_priority"].set(str(teams.get("minPriority") or "needs_reply"))
            self.vars["teams_format"].set(str(teams.get("payloadFormat") or "adaptive_card"))
            self.vars["teams_repeat"].set(bool(teams.get("repeatReminders")))

            self.vars["crit_interval"].set(str(rem.get("critical") if rem.get("critical") is not None else 15))
            self.vars["high_interval"].set(str(rem.get("high") if rem.get("high") is not None else 30))
            self.vars["pause_outside_workday"].set(bool(s.get("pauseRemindersOutsideWorkday")))

            self.vars["goals_enabled"].set(goals.get("enabled") is not False)
            self.vars["goals_interval"].set(
                str(goals.get("reminderIntervalMinutes") if goals.get("reminderIntervalMinutes") is not None else 120)
            )
            self.vars["goals_start"].set(
                str(goals.get("workdayStartHour") if goals.get("workdayStartHour") is not None else 9)
            )
            self.vars["goals_end"].set(
                str(goals.get("workdayEndHour") if goals.get("workdayEndHour") is not None else 20)
            )
            self.vars["goals_eod"].set(str(goals.get("endOfDayTime") or "17:30"))
            self.vars["goals_send_teams"].set(goals.get("sendToTeams") is not False)
        finally:
            self._populating = False

        self._update_visibility()
        self.refresh_profiles()

    def validate(self) -> str | None:
        eod = normalize_eod_time(str(self.vars["goals_eod"].get() or ""))
        if eod is None:
            return "EOD Recap Time must be HH:MM (e.g. 17:30) or an hour (0–23)."
        start_h = _to_int(self.vars["goals_start"].get(), 9)
        end_h = _to_int(self.vars["goals_end"].get(), 20)
        if end_h <= start_h:
            return "Workday End Hour must be greater than Start Hour."
        return None

    def build_payload(self) -> dict[str, Any]:
        summarizer: dict[str, Any] = {
            "provider": str(self.vars["provider"].get() or "local"),
            "baseUrl": str(self.vars["base_url"].get() or "").strip(),
            "model": str(self.vars["model"].get() or "").strip(),
            "minScoreForLlm": _to_int(self.vars["min_score"].get(), 30),
        }
        api_key = str(self.vars["api_key"].get() or "").strip()
        if api_key:
            summarizer["apiKey"] = api_key

        teams: dict[str, Any] = {
            "enabled": bool(self.vars["teams_enabled"].get()),
            "minPriority": str(self.vars["teams_min_priority"].get() or "needs_reply"),
            "payloadFormat": str(self.vars["teams_format"].get() or "adaptive_card"),
            "repeatReminders": bool(self.vars["teams_repeat"].get()),
        }
        webhook_url = str(self.vars["webhook_url"].get() or "").strip()
        if webhook_url:
            teams["webhookUrl"] = webhook_url

        eod = normalize_eod_time(str(self.vars["goals_eod"].get() or "")) or "17:30"

        return {
            "summarizer": summarizer,
            "userRoleContext": self.role_text.get("1.0", tk.END).strip(),
            "userAliases": str(self.vars["user_aliases"].get() or ""),
            "userEmails": str(self.vars["user_emails"].get() or ""),
            "vipSenders": str(self.vars["vip_senders"].get() or ""),
            "urgentKeywords": str(self.vars["urgent_keywords"].get() or ""),
            "ignoredSenders": str(self.vars["ignored_senders"].get() or ""),
            "filterNoise": bool(self.vars["filter_noise"].get()),
            "ignoreReadEmails": bool(self.vars["ignore_read"].get()),
            "treatCcAsFyi": bool(self.vars["treat_cc"].get()),
            "maxEmailAgeHours": _to_int(self.vars["max_age"].get(), 24),
            "reminderIntervals": {
                "critical": _to_int(self.vars["crit_interval"].get(), 15),
                "high": _to_int(self.vars["high_interval"].get(), 30),
            },
            "pauseRemindersOutsideWorkday": bool(self.vars["pause_outside_workday"].get()),
            "teams": teams,
            "goals": {
                "enabled": bool(self.vars["goals_enabled"].get()),
                "reminderIntervalMinutes": _to_int(self.vars["goals_interval"].get(), 120),
                "workdayStartHour": _to_int(self.vars["goals_start"].get(), 9),
                "workdayEndHour": _to_int(self.vars["goals_end"].get(), 20),
                "endOfDayTime": eod,
                "sendToTeams": bool(self.vars["goals_send_teams"].get()),
            },
        }

    # ------------------------------------------------------------------
    # Bridge actions
    # ------------------------------------------------------------------

    def _set_status(self, text: str, kind: str = "info") -> None:
        if not self.is_open():
            return
        color = COLOR_OK if kind == "ok" else COLOR_CRITICAL if kind == "err" else FG_TAG
        self.status_label.configure(text=text, fg=color)

    def _load(self) -> None:
        self._set_status("Loading settings…", "info")

        def on_loaded(res: dict[str, Any]) -> None:
            data = res.get("data") if isinstance(res.get("data"), dict) else {}
            if res.get("ok") and isinstance(data.get("settings"), dict):
                self.populate(data["settings"])
                self._set_status("Settings loaded", "info")
            else:
                self._set_status(str(res.get("error") or data.get("error") or "Failed to load settings"), "err")

        self._run_async(self.client.get_settings, on_loaded)

    def _save(self) -> None:
        err = self.validate()
        if err:
            self._set_status(err, "err")
            return
        payload = self.build_payload()
        self._set_status("Saving…", "info")

        def on_saved(res: dict[str, Any]) -> None:
            data = res.get("data") if isinstance(res.get("data"), dict) else {}
            if res.get("ok") and data.get("ok") is not False:
                if isinstance(data.get("settings"), dict):
                    self.populate(data["settings"])
                self._set_status("Saved ✓ Active emails re-scored.", "ok")
                if callable(self._on_saved):
                    try:
                        self._on_saved()
                    except Exception:
                        pass
            else:
                self._set_status(str(data.get("error") or res.get("error") or "Failed to save settings"), "err")

        self._run_async(lambda: self.client.update_settings(payload), on_saved)

    def _test_llm(self) -> None:
        payload = {"summarizer": self.build_payload()["summarizer"]}
        self.llm_status.configure(text="Testing…", fg=FG_TAG)

        def on_done(res: dict[str, Any]) -> None:
            d = res.get("data") if isinstance(res.get("data"), dict) else {}
            if res.get("ok") and d.get("ok"):
                prov = str(d.get("provider") or "local")
                if prov == "local":
                    msg = str(d.get("message") or "Local heuristic mode active (offline).")
                    self.llm_status.configure(text=msg, fg=COLOR_OK)
                else:
                    mdl = str(d.get("model") or "")
                    latency = d.get("latencyMs")
                    self.llm_status.configure(text=f"✓ {prov} · {mdl} · {latency} ms", fg=COLOR_OK)
            else:
                err_msg = str(d.get("error") or res.get("error") or "AI test failed")
                self.llm_status.configure(text=f"✕ {err_msg}", fg=COLOR_CRITICAL)

        self._run_async(lambda: self.client.test_llm(payload), on_done)

    def _test_teams(self) -> None:
        payload = self.build_payload()
        self.teams_status.configure(text="Sending test alert…", fg=FG_TAG)

        def on_done(res: dict[str, Any]) -> None:
            d = res.get("data") if isinstance(res.get("data"), dict) else {}
            if res.get("ok") and d.get("ok"):
                status_code = d.get("status")
                self.teams_status.configure(text=f"✓ Teams test sent (HTTP {status_code})", fg=COLOR_OK)
            else:
                err_msg = str(d.get("error") or res.get("error") or "Teams test failed")
                self.teams_status.configure(text=f"✕ {err_msg}", fg=COLOR_CRITICAL)

        self._run_async(lambda: self.client.test_teams(payload), on_done)

    def _clear_api_key(self) -> None:
        self._set_status("Clearing API key…", "info")

        def on_done(res: dict[str, Any]) -> None:
            data = res.get("data") if isinstance(res.get("data"), dict) else {}
            if res.get("ok") and data.get("ok") is not False:
                self.vars["api_key"].set("")
                self.api_key_status.configure(text="(none saved)")
                self._set_status("Saved API key cleared.", "ok")
            else:
                self._set_status(str(data.get("error") or res.get("error") or "Failed to clear API key"), "err")

        self._run_async(lambda: self.client.update_settings({"summarizer": {"clearApiKey": True}}), on_done)

    def _clear_webhook(self) -> None:
        self._set_status("Clearing Teams webhook URL…", "info")

        def on_done(res: dict[str, Any]) -> None:
            data = res.get("data") if isinstance(res.get("data"), dict) else {}
            if res.get("ok") and data.get("ok") is not False:
                self.vars["webhook_url"].set("")
                self.webhook_status.configure(text="(none saved)")
                self._set_status("Saved Teams webhook URL cleared.", "ok")
            else:
                self._set_status(str(data.get("error") or res.get("error") or "Failed to clear webhook URL"), "err")

        self._run_async(lambda: self.client.update_settings({"teams": {"clearWebhookUrl": True}}), on_done)

    def _copy_token(self) -> None:
        cfg = load_bridge_config(self.client.config_path)
        if not cfg or not cfg.get("token"):
            self._set_status("Pairing token not found in config.json", "err")
            return
        try:
            self.win.clipboard_clear()
            self.win.clipboard_append(str(cfg["token"]))
            self.win.update_idletasks()
            self._set_status("Pairing token copied!", "ok")
        except tk.TclError as exc:
            self._set_status(f"Clipboard error: {exc}", "err")

    # ------------------------------------------------------------------
    # Lifecycle
    # ------------------------------------------------------------------

    def is_open(self) -> bool:
        if self._closed:
            return False
        try:
            return bool(self.win.winfo_exists())
        except tk.TclError:
            return False

    def focus(self) -> None:
        if not self.is_open():
            return
        try:
            self.win.deiconify()
            self.win.lift()
            self.win.focus_force()
        except tk.TclError:
            pass

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        if self._drain_after_id is not None:
            try:
                self.win.after_cancel(self._drain_after_id)
            except tk.TclError:
                pass
            self._drain_after_id = None
        try:
            self.win.destroy()
        except tk.TclError:
            pass
        if SettingsWindow._instance is self:
            SettingsWindow._instance = None
