"""MailPulse — Silent Windows Background Daemon.

Runs under pythonw.exe with zero console window.
Supervises:
  1. node bridge/server.js   (with CREATE_NO_WINDOW, output logged to bridge/data/bridge.log)
  2. desktop/widget.py       (launched once /api/health responds, unless --no-widget)

Controlled cleanly via bridge/data/stop.signal (used by stop-mailpulse.bat).
"""

from __future__ import annotations

import ctypes
import datetime
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request

ROOT_DIR = Path(__file__).resolve().parent.parent
DEFAULT_DATA_DIR = ROOT_DIR / "bridge" / "data"
BRIDGE_SCRIPT = ROOT_DIR / "bridge" / "server.js"
WIDGET_SCRIPT = ROOT_DIR / "desktop" / "widget.py"

MUTEX_NAME = "Local\\MailPulseBridgeDaemonMutex"
ERROR_ALREADY_EXISTS = 183
MAX_LOG_BYTES = 2 * 1024 * 1024
CREATE_NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000) if os.name == "nt" else 0

_MUTEX_HANDLE = None


def acquire_single_instance_mutex(name: str = MUTEX_NAME) -> bool:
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


def resolve_node() -> str:
    found = shutil.which("node")
    if found:
        return found
    fallback = Path(r"C:\Program Files\nodejs\node.exe")
    if fallback.exists():
        return str(fallback)
    raise FileNotFoundError("node.exe not found in PATH or C:\\Program Files\\nodejs\\node.exe")


def resolve_pythonw() -> str:
    exe = Path(sys.executable)
    if exe.name.lower() == "pythonw.exe":
        return str(exe)
    sibling = exe.with_name("pythonw.exe")
    if sibling.exists():
        return str(sibling)
    found = shutil.which("pythonw")
    if found and "windowsapps" not in found.lower():
        return found
    return str(exe)


def rotate_log_if_needed(log_path: Path) -> None:
    try:
        if log_path.exists() and log_path.stat().st_size > MAX_LOG_BYTES:
            backup = log_path.with_suffix(".log.1")
            if backup.exists():
                backup.unlink()
            log_path.replace(backup)
    except OSError:
        pass


def log_line(log_path: Path, message: str) -> None:
    try:
        log_path.parent.mkdir(parents=True, exist_ok=True)
        rotate_log_if_needed(log_path)
        ts = datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")
        with log_path.open("a", encoding="utf-8") as fh:
            fh.write(f"[{ts}] [daemon] {message}\n")
    except OSError:
        pass


def write_json_atomic(path: Path, data: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(f".{os.getpid()}.tmp")
    tmp.write_text(json.dumps(data, indent=2), encoding="utf-8")
    tmp.replace(path)


def read_bridge_port(data_dir: Path, override_port: int | None = None) -> int:
    if override_port is not None:
        return int(override_port)
    cfg_path = data_dir / "config.json"
    if cfg_path.exists():
        try:
            cfg = json.loads(cfg_path.read_text(encoding="utf-8"))
            if isinstance(cfg, dict) and cfg.get("port"):
                return int(cfg["port"])
        except (OSError, ValueError, json.JSONDecodeError):
            pass
    return 47821


def wait_for_health(port: int, timeout_sec: float = 8.0) -> bool:
    deadline = time.time() + timeout_sec
    url = f"http://127.0.0.1:{port}/api/health"
    while time.time() < deadline:
        try:
            with urllib.request.urlopen(url, timeout=1.0) as resp:
                if resp.status == 200:
                    return True
        except (urllib.error.URLError, TimeoutError, OSError):
            pass
        time.sleep(0.25)
    return False


def terminate_process(proc: subprocess.Popen | None, wait_sec: float = 3.0) -> None:
    if proc is None or proc.poll() is not None:
        return
    try:
        proc.terminate()
        proc.wait(timeout=wait_sec)
    except subprocess.TimeoutExpired:
        try:
            proc.kill()
            proc.wait(timeout=2.0)
        except Exception:
            pass
    except Exception:
        pass


def spawn_bridge(node_exe: str, log_path: Path, port_override: int | None = None) -> tuple[subprocess.Popen, object]:
    log_path.parent.mkdir(parents=True, exist_ok=True)
    rotate_log_if_needed(log_path)
    log_fh = log_path.open("a", encoding="utf-8")
    env = os.environ.copy()
    if port_override is not None:
        env["PORT"] = str(int(port_override))
    proc = subprocess.Popen(
        [node_exe, str(BRIDGE_SCRIPT)],
        cwd=str(ROOT_DIR),
        env=env,
        stdin=subprocess.DEVNULL,
        stdout=log_fh,
        stderr=subprocess.STDOUT,
        creationflags=CREATE_NO_WINDOW,
    )
    return proc, log_fh


def spawn_widget(pythonw_exe: str, bridge_log_path: Path, widget_log_path: Path) -> tuple[subprocess.Popen | None, object | None]:
    if not WIDGET_SCRIPT.exists():
        log_line(bridge_log_path, f"Widget script missing: {WIDGET_SCRIPT}")
        return None, None
    try:
        widget_log_path.parent.mkdir(parents=True, exist_ok=True)
        rotate_log_if_needed(widget_log_path)
        wlog_fh = widget_log_path.open("a", encoding="utf-8")
        proc = subprocess.Popen(
            [pythonw_exe, str(WIDGET_SCRIPT)],
            cwd=str(ROOT_DIR),
            stdin=subprocess.DEVNULL,
            stdout=wlog_fh,
            stderr=subprocess.STDOUT,
            creationflags=CREATE_NO_WINDOW,
        )
        return proc, wlog_fh
    except Exception as exc:
        log_line(bridge_log_path, f"Failed to launch widget: {exc}")
        return None, None


def run_daemon(
    data_dir: Path = DEFAULT_DATA_DIR,
    no_widget: bool = False,
    port_override: int | None = None,
    use_mutex: bool = True,
) -> int:
    if use_mutex and not acquire_single_instance_mutex():
        return 0

    data_dir.mkdir(parents=True, exist_ok=True)
    log_path = data_dir / "bridge.log"
    widget_log_path = data_dir / "widget.log"
    daemon_json = data_dir / "daemon.json"
    stop_signal = data_dir / "stop.signal"
    restart_bridge_signal = data_dir / "restart-bridge.signal"

    for sig_file in (stop_signal, restart_bridge_signal):
        if sig_file.exists():
            try:
                sig_file.unlink()
            except OSError:
                pass

    try:
        node_exe = resolve_node()
    except FileNotFoundError as exc:
        log_line(log_path, str(exc))
        return 1

    pythonw_exe = resolve_pythonw()
    started_at = datetime.datetime.now(datetime.timezone.utc).isoformat()
    log_line(log_path, f"Starting MailPulse daemon (node={node_exe}, no_widget={no_widget})")

    bridge_proc, log_fh = spawn_bridge(node_exe, log_path, port_override=port_override)
    port = read_bridge_port(data_dir, override_port=port_override)
    healthy = wait_for_health(port, timeout_sec=8.0)
    log_line(log_path, f"Bridge health check on port {port}: {'OK' if healthy else 'timeout'}")

    widget_proc: subprocess.Popen | None = None
    widget_log_fh: object | None = None
    if not no_widget:
        widget_proc, widget_log_fh = spawn_widget(pythonw_exe, log_path, widget_log_path)
        if widget_proc:
            log_line(log_path, f"Launched desktop widget (pid={widget_proc.pid})")

    def update_state_file() -> None:
        write_json_atomic(
            daemon_json,
            {
                "daemonPid": os.getpid(),
                "bridgePid": bridge_proc.pid if bridge_proc and bridge_proc.poll() is None else None,
                "widgetPid": widget_proc.pid if widget_proc and widget_proc.poll() is None else None,
                "port": port,
                "startedAt": started_at,
            },
        )

    update_state_file()
    restart_times: list[float] = []
    widget_restart_times: list[float] = []

    try:
        while True:
            if stop_signal.exists():
                log_line(log_path, "Stop signal detected; shutting down cleanly.")
                break

            if restart_bridge_signal.exists():
                try:
                    restart_bridge_signal.unlink()
                except OSError:
                    pass
                log_line(log_path, "Restart-bridge signal detected; restarting bridge...")
                terminate_process(bridge_proc, wait_sec=3.0)
                try:
                    log_fh.close()
                except Exception:
                    pass
                bridge_proc, log_fh = spawn_bridge(node_exe, log_path, port_override=port_override)
                port = read_bridge_port(data_dir, override_port=port_override)
                healthy = wait_for_health(port, timeout_sec=8.0)
                log_line(log_path, f"Bridge restarted (port={port}, healthy={healthy})")
                update_state_file()

            if bridge_proc.poll() is not None:
                code = bridge_proc.returncode
                try:
                    log_fh.close()
                except Exception:
                    pass
                now = time.time()
                restart_times = [t for t in restart_times if now - t < 60.0]
                if len(restart_times) >= 5:
                    log_line(log_path, f"Bridge exited (code={code}); too many restarts in 60s, stopping daemon.")
                    return 1
                restart_times.append(now)
                backoff = min(10.0, 1.5 * len(restart_times))
                log_line(log_path, f"Bridge exited unexpectedly (code={code}); restarting in {backoff:.1f}s...")
                time.sleep(backoff)
                if stop_signal.exists():
                    break
                bridge_proc, log_fh = spawn_bridge(node_exe, log_path, port_override=port_override)
                wait_for_health(port, timeout_sec=8.0)
                update_state_file()

            if not no_widget and widget_proc is not None and widget_proc.poll() is not None:
                wcode = widget_proc.returncode
                if widget_log_fh is not None:
                    try:
                        widget_log_fh.close()
                    except Exception:
                        pass
                    widget_log_fh = None
                if stop_signal.exists():
                    break
                if wcode == 0:
                    log_line(log_path, "Desktop widget exited cleanly (code=0); not restarting.")
                    widget_proc = None
                    update_state_file()
                else:
                    now = time.time()
                    widget_restart_times = [t for t in widget_restart_times if now - t < 60.0]
                    if len(widget_restart_times) >= 5:
                        log_line(log_path, f"Desktop widget crashed (code={wcode}); too many restarts in 60s, stopping widget supervision.")
                        widget_proc = None
                        update_state_file()
                    else:
                        widget_restart_times.append(now)
                        backoff = min(10.0, 1.5 * len(widget_restart_times))
                        log_line(log_path, f"Desktop widget exited unexpectedly (code={wcode}); restarting in {backoff:.1f}s...")
                        time.sleep(backoff)
                        if stop_signal.exists():
                            break
                        widget_proc, widget_log_fh = spawn_widget(pythonw_exe, log_path, widget_log_path)
                        if widget_proc:
                            log_line(log_path, f"Restarted desktop widget (pid={widget_proc.pid})")
                        update_state_file()

            time.sleep(1.0)
    finally:
        terminate_process(widget_proc, wait_sec=2.0)
        terminate_process(bridge_proc, wait_sec=3.0)
        if widget_log_fh is not None:
            try:
                widget_log_fh.close()
            except Exception:
                pass
        try:
            log_fh.close()
        except Exception:
            pass
        for f in (stop_signal, restart_bridge_signal, daemon_json):
            try:
                if f.exists():
                    f.unlink()
            except OSError:
                pass
        log_line(log_path, "Daemon stopped.")

    return 0


def run_smoke_test() -> int:
    test_port = 47839
    with tempfile.TemporaryDirectory(prefix="mailpulse-daemon-smoke-") as tmp:
        tmp_dir = Path(tmp)
        stop_signal = tmp_dir / "stop.signal"
        daemon_json = tmp_dir / "daemon.json"
        log_path = tmp_dir / "bridge.log"

        # Note: bridge/server.js uses its own default dataDir unless modified,
        # so we keep --no-widget and run against PORT=47839 without touching port 47821.
        result_holder: dict[str, int] = {}

        def runner() -> None:
            result_holder["rc"] = run_daemon(
                data_dir=tmp_dir,
                no_widget=True,
                port_override=test_port,
                use_mutex=False,
            )

        t = threading.Thread(target=runner, daemon=True)
        t.start()

        try:
            if not wait_for_health(test_port, timeout_sec=8.0):
                print("[FAIL] Smoke-test bridge did not become healthy on port", test_port)
                stop_signal.write_text("stop", encoding="utf-8")
                t.join(timeout=6.0)
                return 1

            # Wait briefly for daemon.json to be written
            for _ in range(20):
                if daemon_json.exists():
                    break
                time.sleep(0.1)

            if not daemon_json.exists():
                print("[FAIL] daemon.json was not written")
                return 1
            if not log_path.exists():
                print("[FAIL] bridge.log was not written")
                return 1

            meta = json.loads(daemon_json.read_text(encoding="utf-8"))
            if not meta.get("bridgePid"):
                print("[FAIL] daemon.json missing bridgePid")
                return 1

            stop_signal.write_text("stop", encoding="utf-8")
            t.join(timeout=8.0)
            if t.is_alive():
                print("[FAIL] Daemon did not stop within 8s after stop.signal")
                return 1

            if result_holder.get("rc") != 0:
                print("[FAIL] Daemon returned non-zero:", result_holder.get("rc"))
                return 1

            if daemon_json.exists():
                print("[FAIL] daemon.json was not cleaned up")
                return 1

            print(f"[OK] daemon smoke test passed (port={test_port}, bridgePid={meta['bridgePid']})")
            return 0
        finally:
            if not stop_signal.exists() and t.is_alive():
                stop_signal.write_text("stop", encoding="utf-8")
                t.join(timeout=5.0)


def main(argv: list[str] | None = None) -> int:
    args = list(sys.argv[1:] if argv is None else argv)
    if "--smoke-test" in args:
        return run_smoke_test()
    no_widget = "--no-widget" in args
    return run_daemon(data_dir=DEFAULT_DATA_DIR, no_widget=no_widget, use_mutex=True)


if __name__ == "__main__":
    raise SystemExit(main())
