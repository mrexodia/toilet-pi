#!/usr/bin/env python3
"""Refresh stored Pi OAuth credentials through the installed CLI (Python 3.9+)."""

import argparse
from contextlib import contextmanager
import errno
import json
import logging
import math
import os
from pathlib import Path
import re
import shutil
import signal
import subprocess
import sys
import tempfile

if os.name == "nt":
    import msvcrt
else:
    import fcntl


@contextmanager
def refresh_lock(path):
    """Skip overlapping script runs without interfering with Pi's own auth lock."""
    with path.open("a+b") as lock:
        if lock.seek(0, os.SEEK_END) == 0:
            lock.write(b"\0")
            lock.flush()
        lock.seek(0)
        try:
            if os.name == "nt":
                msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                fcntl.flock(lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as error:
            if error.errno not in (errno.EACCES, errno.EAGAIN, errno.EDEADLK):
                raise
            yield False
            return
        try:
            yield True
        finally:
            lock.seek(0)
            if os.name == "nt":
                msvcrt.locking(lock.fileno(), msvcrt.LK_UNLCK, 1)
            else:
                fcntl.flock(lock.fileno(), fcntl.LOCK_UN)
        # Do not unlink: another process may already have opened this inode.


def windows_system32_tool(name, env=None):
    source = env if env is not None else os.environ
    system_root = source.get("SystemRoot") or source.get("WINDIR")
    if not system_root:
        return None
    return str(Path(system_root) / "System32" / name)


def resolve_pi_executable(raw_pi, env=None):
    """Resolve --pi without Windows CWD hijacking for bare command names."""
    source = env if env is not None else os.environ
    expanded = os.path.expanduser(raw_pi)
    if os.path.dirname(expanded) or os.path.splitdrive(expanded)[0]:
        found = shutil.which(expanded, path=source.get("PATH", ""))
        return os.path.abspath(found) if found else None

    path_env = source.get("PATH", "")
    if os.name == "nt":
        # Python < 3.12 shutil.which() prepends CWD on Windows. Search explicit
        # PATH directories directly and skip empty / current-directory entries.
        pathext = source.get("PATHEXT", ".COM;.EXE;.BAT;.CMD")
        exts = [ext.strip() for ext in pathext.split(os.pathsep) if ext.strip()]
        has_ext = bool(Path(expanded).suffix)
        for raw_entry in path_env.split(os.pathsep):
            entry = raw_entry.strip().strip('"')
            if not entry or entry in (".", ".\\", "./"):
                continue
            candidates = (
                [Path(entry) / expanded]
                if has_ext
                else [Path(entry) / f"{expanded}{ext}" for ext in exts]
            )
            for candidate in candidates:
                try:
                    if candidate.is_file():
                        return os.path.abspath(str(candidate))
                except OSError:
                    continue
        return None

    found = shutil.which(expanded, path=path_env)
    return os.path.abspath(found) if found else None


def terminate_process_tree(process):
    """Terminate the child process tree and wait up to a bounded 10 seconds."""
    if os.name == "nt":
        taskkill = windows_system32_tool("taskkill.exe")
        if taskkill:
            try:
                subprocess.run(
                    [taskkill, "/pid", str(process.pid), "/t", "/f"],
                    stdin=subprocess.DEVNULL,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    timeout=10,
                    check=False,
                    creationflags=subprocess.CREATE_NO_WINDOW,
                )
            except (OSError, subprocess.TimeoutExpired):
                pass
        if process.poll() is None:
            try:
                process.kill()
            except OSError:
                pass
    else:
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except (ProcessLookupError, PermissionError, OSError):
            try:
                process.kill()
            except OSError:
                pass
    try:
        process.wait(timeout=10)
    except subprocess.TimeoutExpired:
        pass


class _SignalTerminated(BaseException):
    def __init__(self, signum):
        super().__init__(f"terminated by signal {signum}")
        self.signum = signum


def check_provider(pi, provider, agent_dir, timeout):
    env = os.environ.copy()
    env["PI_CODING_AGENT_DIR"] = str(agent_dir)
    command = [pi, "auth", "check", "--provider", provider, "--json"]
    if os.name == "nt" and Path(pi).suffix.lower() in (".cmd", ".bat"):
        # cmd.exe needs its own quoting, not subprocess.list2cmdline(). Expand
        # paths through env once so literal %, !, &, and spaces stay literal.
        env["_PI_REFRESH_AUTH_CLI"] = pi
        env["_PI_REFRESH_AUTH_PROVIDER"] = provider
        cmd = windows_system32_tool("cmd.exe", env)
        if not cmd:
            raise FileNotFoundError("SystemRoot is not set; cannot locate cmd.exe")
        command = (
            f'"{cmd}" /d /v:off /s /c '
            '""%_PI_REFRESH_AUTH_CLI%" auth check --provider "%_PI_REFRESH_AUTH_PROVIDER%" --json"'
        )

    # A temporary file avoids pipe-buffer deadlocks and keeps CLI output private.
    # Avoid Popen's context manager so a stuck child never blocks indefinitely on __exit__.
    with tempfile.TemporaryFile() as output:
        process = subprocess.Popen(
            command,
            env=env,
            cwd=agent_dir,
            stdin=subprocess.DEVNULL,
            stdout=output,
            stderr=subprocess.DEVNULL,
            start_new_session=os.name != "nt",
            creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0,
        )
        try:
            code = process.wait(timeout=timeout)
        except subprocess.TimeoutExpired:
            # Kill the tree too: pi.cmd starts Node, and killing only cmd.exe
            # would leave its child running after the script releases its lock.
            terminate_process_tree(process)
            logging.error("%s: timed out after %s seconds", provider, timeout)
            return False
        except BaseException:
            terminate_process_tree(process)
            raise
        output.seek(0)
        payload = output.read(65_537)

    try:
        result = json.loads(payload) if len(payload) <= 65_536 else None
    except (ValueError, UnicodeError):
        result = None
    expected_codes = {"ready": 0, "not_ready": 1, "invalid": 2}
    if (
        not isinstance(result, dict)
        or result.get("provider") != provider
        or not isinstance(result.get("status"), str)
        or expected_codes.get(result["status"]) != code
    ):
        logging.error("%s: invalid auth-check response (exit %s)", provider, code)
        return False
    status = result["status"]
    reason = result.get("reason")
    if status == "not_ready" and reason == "provider_not_found":
        logging.info("%s: skipped (provider not recognized by installed Pi)", provider)
        return True
    if status == "ready":
        logging.info("%s: ready", provider)
        return True
    # Never echo arbitrary CLI fields; unexpected output could contain secrets.
    if reason not in ("credentials_not_configured", "invalid_state", "credential_not_available"):
        reason = "unknown reason"
    logging.error("%s: %s (exit %s; reason: %s)", provider, status, code, reason)
    return False


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--pi", default="pi", help="Pi executable or Windows .cmd path (default: pi on PATH)")
    parser.add_argument(
        "--agent-dir", default=os.environ.get("PI_CODING_AGENT_DIR") or "~/.pi/agent",
        help="Pi config directory (default: PI_CODING_AGENT_DIR or ~/.pi/agent)",
    )
    parser.add_argument("--timeout", type=float, default=60, help="Timeout per provider in seconds (default: 60)")
    parser.add_argument("--verbose", action="store_true", help="Also log successful checks and skipped runs")
    args = parser.parse_args(argv)
    if not math.isfinite(args.timeout) or args.timeout <= 0:
        parser.error("--timeout must be a finite positive number")
    logging.basicConfig(
        level=logging.INFO if args.verbose else logging.WARNING,
        format="%(asctime)s %(levelname)s %(message)s",
    )
    agent_dir = Path(args.agent_dir).expanduser().resolve()
    auth_path = agent_dir / "auth.json"
    previous_sigterm = None
    if hasattr(signal, "SIGTERM"):
        try:
            def _handle_sigterm(signum, _frame):
                raise _SignalTerminated(signum)
            previous_sigterm = signal.signal(signal.SIGTERM, _handle_sigterm)
        except (ValueError, OSError):
            previous_sigterm = None

    try:
        with refresh_lock(agent_dir / "auth-refresh.lock") as acquired:
            if not acquired:
                logging.info("Another refresh run is active; skipping")
                return 0
            try:
                with auth_path.open(encoding="utf-8-sig") as auth_file:
                    auth = json.load(auth_file)
            except (OSError, UnicodeError, ValueError) as error:
                # Do not log exception text: malformed JSON can contain secrets.
                logging.error("Cannot read %s (%s)", auth_path, type(error).__name__)
                return 1
            if not isinstance(auth, dict):
                logging.error("Expected a JSON object in %s", auth_path)
                return 1
            providers = [
                provider for provider, credential in auth.items()
                if isinstance(credential, dict) and credential.get("type") == "oauth"
            ]
            if not providers:
                logging.info("No stored OAuth providers")
                return 0
            pi = resolve_pi_executable(args.pi)
            if pi is None:
                logging.error("Pi executable not found; set --pi to its absolute path")
                return 1
            success = True
            for provider in providers:
                # No shell metacharacters, whitespace, or flags from auth.json.
                if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]*", provider):
                    logging.error("Skipping an OAuth entry with an unsafe provider ID")
                    success = False
                    continue
                try:
                    if not check_provider(pi, provider, agent_dir, args.timeout):
                        success = False
                except OSError as error:
                    logging.error("%s: cannot launch Pi (%s)", provider, type(error).__name__)
                    success = False
            return 0 if success else 1
    except KeyboardInterrupt:
        return 130
    except _SignalTerminated as error:
        return 128 + error.signum
    except OSError as error:
        logging.error("Cannot access refresh lock in %s (%s)", agent_dir, type(error).__name__)
        return 1
    finally:
        if previous_sigterm is not None:
            try:
                signal.signal(signal.SIGTERM, previous_sigterm)
            except (ValueError, OSError):
                pass


if __name__ == "__main__":
    sys.exit(main())
