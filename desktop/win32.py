"""Windows integration (DPI, Win11 rounded corners, mutex, monitors, tray icon)."""

from __future__ import annotations

import ctypes
from ctypes import wintypes
import os
import subprocess
import threading
import tkinter as tk
from typing import Any, Callable

MUTEX_NAME = "Local\\MailPulseDesktopWidgetMutex"
ERROR_ALREADY_EXISTS = 183
SPI_GETWORKAREA = 48
MONITOR_DEFAULTTONEAREST = 2
DWMWA_WINDOW_CORNER_PREFERENCE = 33
DWMWCP_ROUND = 2
SM_XVIRTUALSCREEN = 76
SM_YVIRTUALSCREEN = 77
SM_CXVIRTUALSCREEN = 78
SM_CYVIRTUALSCREEN = 79
CREATE_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000) if os.name == "nt" else 0

# System tray constants
WM_DESTROY = 0x0002
WM_CLOSE = 0x0010
WM_USER = 0x0400
WM_TRAYICON = WM_USER + 20
WM_LBUTTONUP = 0x0202
WM_LBUTTONDBLCLK = 0x0203
WM_RBUTTONUP = 0x0205
NIM_ADD = 0x00000000
NIM_DELETE = 0x00000002
NIF_MESSAGE = 0x00000001
NIF_ICON = 0x00000002
NIF_TIP = 0x00000004
IDI_APPLICATION = 32512


if os.name == "nt":
    class MONITORINFO(ctypes.Structure):
        _fields_ = [
            ("cbSize", wintypes.DWORD),
            ("rcMonitor", wintypes.RECT),
            ("rcWork", wintypes.RECT),
            ("dwFlags", wintypes.DWORD),
        ]



_MUTEX_HANDLE: Any = None


def acquire_single_instance_mutex(name: str = MUTEX_NAME) -> bool:
    """Return True if we are the sole instance; False if another instance exists."""
    global _MUTEX_HANDLE
    if os.name != "nt":
        return True
    try:
        kernel32 = ctypes.windll.kernel32
        kernel32.CreateMutexW.argtypes = [wintypes.LPVOID, wintypes.BOOL, wintypes.LPCWSTR]
        kernel32.CreateMutexW.restype = wintypes.HANDLE
        kernel32.GetLastError.argtypes = []
        kernel32.GetLastError.restype = wintypes.DWORD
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
        user32 = ctypes.windll.user32
        dwmapi = ctypes.windll.dwmapi
        user32.GetParent.argtypes = [wintypes.HWND]
        user32.GetParent.restype = wintypes.HWND
        dwmapi.DwmSetWindowAttribute.argtypes = [
            wintypes.HWND,
            wintypes.DWORD,
            wintypes.LPCVOID,
            wintypes.DWORD,
        ]
        dwmapi.DwmSetWindowAttribute.restype = ctypes.c_long
        hwnd = user32.GetParent(win.winfo_id()) or win.winfo_id()
        pref = ctypes.c_int(DWMWCP_ROUND)
        dwmapi.DwmSetWindowAttribute(
            hwnd,
            DWMWA_WINDOW_CORNER_PREFERENCE,
            ctypes.byref(pref),
            ctypes.sizeof(pref),
        )
    except Exception:
        pass


def get_virtual_screen_bounds(win: tk.Misc) -> tuple[int, int, int, int]:
    """Return (left, top, right, bottom) covering all connected monitors."""
    if os.name == "nt":
        try:
            user32 = ctypes.windll.user32
            vx = int(user32.GetSystemMetrics(SM_XVIRTUALSCREEN))
            vy = int(user32.GetSystemMetrics(SM_YVIRTUALSCREEN))
            vw = int(user32.GetSystemMetrics(SM_CXVIRTUALSCREEN))
            vh = int(user32.GetSystemMetrics(SM_CYVIRTUALSCREEN))
            if vw > 0 and vh > 0:
                return vx, vy, vx + vw, vy + vh
        except Exception:
            pass
    w = max(200, int(win.winfo_screenwidth()))
    h = max(200, int(win.winfo_screenheight()))
    return 0, 0, w, h


class SystemTrayIcon:
    """Lightweight Win32 Shell_NotifyIconW system tray icon (stdlib ctypes only)."""

    def __init__(
        self,
        tooltip: str,
        on_left_click: Callable[[], None],
        on_right_click: Callable[[int, int], None],
    ):
        self.tooltip = tooltip[:120]
        self.on_left_click = on_left_click
        self.on_right_click = on_right_click
        self._hwnd = 0
        self._thread: threading.Thread | None = None
        self._stop = threading.Event()
        self._nid: Any = None
        self._wndproc_ref: Any = None
        self._class_name = f"MailPulseTray_{os.getpid()}_{id(self)}"

    def start(self) -> bool:
        if os.name != "nt":
            return False
        if self._thread is not None and self._thread.is_alive():
            return True
        ready = threading.Event()
        ok_holder = {"ok": False}

        def run_pump() -> None:
            try:
                user32 = ctypes.windll.user32
                kernel32 = ctypes.windll.kernel32
                shell32 = ctypes.windll.shell32

                LRESULT = ctypes.c_ssize_t
                WNDPROC = ctypes.WINFUNCTYPE(
                    LRESULT,
                    wintypes.HWND,
                    wintypes.UINT,
                    wintypes.WPARAM,
                    wintypes.LPARAM,
                )

                class WNDCLASSEXW(ctypes.Structure):
                    _fields_ = [
                        ("cbSize", wintypes.UINT),
                        ("style", wintypes.UINT),
                        ("lpfnWndProc", WNDPROC),
                        ("cbClsExtra", ctypes.c_int),
                        ("cbWndExtra", ctypes.c_int),
                        ("hInstance", wintypes.HINSTANCE),
                        ("hIcon", wintypes.HICON),
                        ("hCursor", wintypes.HANDLE),
                        ("hbrBackground", wintypes.HBRUSH),
                        ("lpszMenuName", wintypes.LPCWSTR),
                        ("lpszClassName", wintypes.LPCWSTR),
                        ("hIconSm", wintypes.HICON),
                    ]

                class NOTIFYICONDATAW(ctypes.Structure):
                    _fields_ = [
                        ("cbSize", wintypes.DWORD),
                        ("hWnd", wintypes.HWND),
                        ("uID", wintypes.UINT),
                        ("uFlags", wintypes.UINT),
                        ("uCallbackMessage", wintypes.UINT),
                        ("hIcon", wintypes.HICON),
                        ("szTip", wintypes.WCHAR * 128),
                        ("dwState", wintypes.DWORD),
                        ("dwStateMask", wintypes.DWORD),
                        ("szInfo", wintypes.WCHAR * 256),
                        ("uVersion", wintypes.UINT),
                        ("szInfoTitle", wintypes.WCHAR * 64),
                        ("dwInfoFlags", wintypes.DWORD),
                    ]

                kernel32.GetModuleHandleW.argtypes = [wintypes.LPCWSTR]
                kernel32.GetModuleHandleW.restype = wintypes.HMODULE
                user32.DefWindowProcW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
                user32.DefWindowProcW.restype = LRESULT
                user32.GetCursorPos.argtypes = [ctypes.POINTER(wintypes.POINT)]
                user32.GetCursorPos.restype = wintypes.BOOL
                user32.LoadIconW.argtypes = [wintypes.HINSTANCE, ctypes.c_void_p]
                user32.LoadIconW.restype = wintypes.HICON
                user32.RegisterClassExW.argtypes = [ctypes.POINTER(WNDCLASSEXW)]
                user32.RegisterClassExW.restype = wintypes.ATOM
                user32.UnregisterClassW.argtypes = [wintypes.LPCWSTR, wintypes.HINSTANCE]
                user32.UnregisterClassW.restype = wintypes.BOOL
                user32.CreateWindowExW.argtypes = [
                    wintypes.DWORD, wintypes.LPCWSTR, wintypes.LPCWSTR, wintypes.DWORD,
                    ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int,
                    wintypes.HWND, wintypes.HMENU, wintypes.HINSTANCE, wintypes.LPVOID,
                ]
                user32.CreateWindowExW.restype = wintypes.HWND
                user32.DestroyWindow.argtypes = [wintypes.HWND]
                user32.DestroyWindow.restype = wintypes.BOOL
                user32.PostMessageW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
                user32.PostMessageW.restype = wintypes.BOOL
                user32.PostQuitMessage.argtypes = [ctypes.c_int]
                user32.PostQuitMessage.restype = None
                user32.GetMessageW.argtypes = [
                    ctypes.POINTER(wintypes.MSG),
                    wintypes.HWND,
                    wintypes.UINT,
                    wintypes.UINT,
                ]
                user32.GetMessageW.restype = wintypes.BOOL
                user32.TranslateMessage.argtypes = [ctypes.POINTER(wintypes.MSG)]
                user32.TranslateMessage.restype = wintypes.BOOL
                user32.DispatchMessageW.argtypes = [ctypes.POINTER(wintypes.MSG)]
                user32.DispatchMessageW.restype = LRESULT
                shell32.Shell_NotifyIconW.argtypes = [wintypes.DWORD, ctypes.POINTER(NOTIFYICONDATAW)]
                shell32.Shell_NotifyIconW.restype = wintypes.BOOL

                def wnd_proc(hwnd: int, msg: int, wparam: int, lparam: int) -> int:
                    if msg == WM_TRAYICON:
                        ev = int(lparam) & 0xFFFF
                        if ev in (WM_LBUTTONUP, WM_LBUTTONDBLCLK):
                            try:
                                self.on_left_click()
                            except Exception:
                                pass
                            return 0
                        if ev == WM_RBUTTONUP:
                            pt = wintypes.POINT()
                            user32.GetCursorPos(ctypes.byref(pt))
                            try:
                                self.on_right_click(int(pt.x), int(pt.y))
                            except Exception:
                                pass
                            return 0
                    elif msg == WM_CLOSE:
                        user32.DestroyWindow(hwnd)
                        return 0
                    elif msg == WM_DESTROY:
                        user32.PostQuitMessage(0)
                        return 0
                    return int(user32.DefWindowProcW(hwnd, msg, wparam, lparam))

                self._wndproc_ref = WNDPROC(wnd_proc)
                hinst = kernel32.GetModuleHandleW(None)
                hicon = user32.LoadIconW(None, ctypes.c_void_p(IDI_APPLICATION))

                wc = WNDCLASSEXW()
                wc.cbSize = ctypes.sizeof(WNDCLASSEXW)
                wc.lpfnWndProc = self._wndproc_ref
                wc.hInstance = hinst
                wc.lpszClassName = self._class_name
                wc.hIcon = hicon
                wc.hIconSm = hicon
                if not user32.RegisterClassExW(ctypes.byref(wc)):
                    ready.set()
                    return

                hwnd = user32.CreateWindowExW(
                    0, self._class_name, "MailPulseTray", 0,
                    0, 0, 0, 0, None, None, hinst, None,
                )
                if not hwnd:
                    user32.UnregisterClassW(self._class_name, hinst)
                    ready.set()
                    return
                self._hwnd = int(hwnd)

                nid = NOTIFYICONDATAW()
                nid.cbSize = ctypes.sizeof(NOTIFYICONDATAW)
                nid.hWnd = hwnd
                nid.uID = 1
                nid.uFlags = NIF_MESSAGE | NIF_ICON | NIF_TIP
                nid.uCallbackMessage = WM_TRAYICON
                nid.hIcon = hicon
                nid.szTip = self.tooltip
                self._nid = nid
                shell32.Shell_NotifyIconW(NIM_ADD, ctypes.byref(nid))
                ok_holder["ok"] = True
                ready.set()

                msg = wintypes.MSG()
                while not self._stop.is_set() and user32.GetMessageW(ctypes.byref(msg), None, 0, 0) > 0:
                    user32.TranslateMessage(ctypes.byref(msg))
                    user32.DispatchMessageW(ctypes.byref(msg))

                try:
                    shell32.Shell_NotifyIconW(NIM_DELETE, ctypes.byref(nid))
                except Exception:
                    pass
                try:
                    user32.UnregisterClassW(self._class_name, hinst)
                except Exception:
                    pass
            except Exception:
                ready.set()

        self._thread = threading.Thread(target=run_pump, daemon=True)
        self._thread.start()
        ready.wait(timeout=1.5)
        return ok_holder["ok"]

    def stop(self) -> None:
        self._stop.set()
        if os.name == "nt" and self._hwnd:
            try:
                user32 = ctypes.windll.user32
                user32.PostMessageW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
                user32.PostMessageW.restype = wintypes.BOOL
                user32.PostMessageW(self._hwnd, WM_CLOSE, 0, 0)
            except Exception:
                pass
            self._hwnd = 0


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
