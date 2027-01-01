import ctypes
import fcntl
import json
import os
from pathlib import Path
import select
import signal
import subprocess
import sys
import tempfile
import time
import unittest


COLLECT = Path(__file__).resolve().parents[1] / "collect.py"
ATLAS = {"name": "Atlas", "ssh": "atlas", "os": "windows"}
HUB = {"name": "Hub", "ssh": "hub"}
FAKE_SSH = r"""
import fcntl
import json
import os
from pathlib import Path
import sys
import time

root = Path(os.environ["SHARED_TEST"])
if os.environ.get("SHARED_TEST_FILL_STDERR"):
    fd = sys.stderr.fileno()
    os.write(fd, b"x" * fcntl.fcntl(fd, fcntl.F_GETPIPE_SZ))
with (root / "starts").open("a") as log:
    print(json.dumps([os.getpid(), sys.argv[1:]]), file=log)
if os.environ.get("SHARED_TEST_FAIL"):
    print("Permission denied (publickey).", file=sys.stderr)
    sys.exit(255)
if os.environ.get("SHARED_TEST_CLOSE_STDOUT"):
    os.close(sys.stdout.fileno())
    time.sleep(60)
offset = 0
while True:
    with (root / "samples").open("rb") as source:
        source.seek(offset)
        frame = source.read()
    if frame:
        sys.stdout.buffer.write(frame)
        sys.stdout.buffer.flush()
        offset += len(frame)
    time.sleep(0.03)
"""


@unittest.skipUnless(sys.platform.startswith("linux"), "uses Linux parent-death signals")
class SharedReaderTest(unittest.TestCase):
    def setUp(self):
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.root = Path(root.name)
        self.config = self.root / "cfg" / "mainframe" / "hosts.json"
        self.config.parent.mkdir(parents=True)
        self.configure(ATLAS, HUB)
        self.samples = self.root / "samples"
        self.samples.touch()
        self.starts = self.root / "starts"
        self.starts.touch()
        self.runtime = self.root / "runtime"
        self.runtime.mkdir(mode=0o700)
        self.shared = self.runtime / "omarchy-mainframe"
        ssh = self.root / "ssh"
        ssh.write_text(f"#!{sys.executable}\n" + FAKE_SSH)
        ssh.chmod(0o700)
        self.env = dict(os.environ, XDG_CONFIG_HOME=str(self.config.parent.parent),
                        XDG_RUNTIME_DIR=str(self.runtime), SHARED_TEST=root.name,
                        PATH=f"{root.name}:{os.environ['PATH']}")

    def configure(self, *hosts):
        self.config.write_text(json.dumps({"hosts": hosts}))

    def until(self, condition, message, timeout=4):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if condition():
                return
            time.sleep(0.03)
        self.fail(message)

    def started(self):
        return [json.loads(line) for line in self.starts.read_text().splitlines()]

    def stop(self, proc):
        if proc.poll() is None:
            proc.terminate()
        try:
            _, stderr = proc.communicate(timeout=3)
        except subprocess.TimeoutExpired:
            proc.kill()
            _, stderr = proc.communicate(timeout=3)
            self.fail(f"reader did not stop: {stderr!r}")

    def start(self, output=None, from_stdin=False, **limits):
        argv = [sys.executable, "-u", "-" if from_stdin else COLLECT, "--shared", "atlas"]
        if limits:
            argv[2:3] = [
                "-c", "import json, sys; sys.path.insert(0, sys.argv.pop(1)); import collect; "
                "vars(collect).update(json.loads(sys.argv.pop(1))); sys.exit(collect._main())",
                str(COLLECT.parent), json.dumps({"_SHARED_" + key: value for key, value in limits.items()}),
            ]
        proc = subprocess.Popen(argv, env=self.env, stdout=output, stderr=subprocess.PIPE,
                                stdin=subprocess.PIPE if from_stdin else subprocess.DEVNULL)
        self.addCleanup(self.stop, proc)
        if from_stdin:
            with proc.stdin:
                proc.stdin.write(COLLECT.read_bytes())
            proc.stdin = None
        return proc

    def reader(self, name, from_stdin=False, **limits):
        output = self.root / name
        with output.open("wb") as stream:
            return self.start(stream, from_stdin=from_stdin, **limits), output

    def run_shared(self, *args, **changes):
        return subprocess.run([sys.executable, COLLECT, "--shared", *args], env=dict(self.env, **changes),
                              input=b"untrusted stdin", capture_output=True, timeout=4)

    def emit(self, frame):
        with self.samples.open("ab") as stream:
            stream.write(frame)

    def test_three_readers_forward_each_line_once(self):
        readers = [self.reader("local"), self.reader("via-a", from_stdin=True),
                   self.reader("via-b", from_stdin=True)]
        self.until(lambda: len(self.started()) == 1, "SSH did not start")
        expected = b""
        for frame in (b'{ "number": 1 }\r\n', b'{"number":2}\n', b'{"number":2}\n'):
            self.emit(frame)
            expected += frame
            self.until(lambda: all(output.read_bytes() == expected for _, output in readers),
                       "readers did not get the same line")
        time.sleep(0.5)
        self.assertTrue(all(output.read_bytes() == expected for _, output in readers))
        self.assertEqual(len(self.started()), 1)
        snapshot, = self.shared.glob("v2-*.jsonl")
        self.assertEqual(snapshot.read_bytes(), frame)
        self.assertEqual(snapshot.stat().st_mode & 0o777, 0o600)
        self.assertEqual(self.shared.stat().st_mode & 0o777, 0o700)

    def test_follower_takes_over_and_sigkill_stops_the_old_ssh(self):
        libc = ctypes.CDLL(None, use_errno=True)
        original = ctypes.c_int()
        self.assertEqual(libc.prctl(37, ctypes.byref(original), 0, 0, 0), 0)
        self.assertEqual(libc.prctl(36, 1, 0, 0, 0), 0)
        self.addCleanup(libc.prctl, 36, original.value, 0, 0, 0)
        holder, output = self.reader("holder")
        self.emit(b'{"before":true}\n')
        self.until(lambda: output.stat().st_size > 0, "holder did not read from SSH")
        old_ssh = self.started()[0][0]
        self.addCleanup(self.reap_if_adopted, old_ssh)
        followers = [self.reader(f"follower-{index}") for index in range(2)]
        self.until(lambda: all(out.stat().st_size > 0 for _, out in followers), "followers did not start")
        self.samples.write_bytes(b"")
        holder.kill()
        self.assertEqual(holder.wait(timeout=2), -signal.SIGKILL)
        self.until(lambda: len(self.started()) >= 2, "follower did not take over", timeout=2.2)
        self.assertEqual(len(self.started()), 2)
        self.until(lambda: not Path(f"/proc/{old_ssh}").exists() or self.reap_if_adopted(old_ssh),
                   "old SSH survived SIGKILL of the holder", timeout=2)
        self.emit(b'{"after":true}\n')
        expected = b'{"before":true}\n{"after":true}\n'
        self.until(lambda: all(out.read_bytes() == expected for _, out in followers),
                   "the followers did not continue")
        self.assertEqual(len(self.started()), 2)

    def test_holder_with_stalled_stdout_hands_off_to_one_follower(self):
        holder = self.start(subprocess.PIPE, STDOUT_STALL_MS=2000)
        self.until(lambda: len(self.started()) == 1, "SSH did not start")
        old_ssh = self.started()[0][0]
        followers = [self.reader(f"follower-{index}") for index in range(2)]
        before = b'{"before":true}\n'
        self.emit(before)
        self.until(lambda: all(out.read_bytes() == before for _, out in followers),
                   "followers did not start")

        capacity = fcntl.fcntl(holder.stdout, fcntl.F_GETPIPE_SZ)
        large = b'{"large":"' + b"x" * max(capacity * 2, 128 * 1024) + b'"}\n'
        self.emit(large)
        self.until(lambda: all(out.read_bytes() == before + large for _, out in followers),
                   "followers did not get the complete line while the holder was blocked", timeout=1.5)
        self.assertIsNone(holder.poll())
        self.assertEqual(len(self.started()), 1)

        self.samples.write_bytes(b"")
        self.assertEqual(holder.wait(timeout=2.5), 0)
        self.assertFalse(Path(f"/proc/{old_ssh}").exists())
        self.until(lambda: len(self.started()) == 2, "one follower did not take over", timeout=2.2)
        after = b'{"after":true}\n'
        self.emit(after)
        self.until(lambda: all(out.read_bytes() == before + large + after for _, out in followers),
                   "followers did not continue")
        self.assertEqual(len(self.started()), 2)
        self.assertTrue(Path(f"/proc/{self.started()[1][0]}").exists())

    def test_slow_stdout_drain_does_not_extend_a_line_deadline(self):
        holder = self.start(subprocess.PIPE, STDOUT_STALL_MS=700)
        self.until(lambda: len(self.started()) == 1, "SSH did not start")
        capacity = fcntl.fcntl(holder.stdout, fcntl.F_GETPIPE_SZ)
        self.emit(b"x" * max(capacity * 2, 128 * 1024) + b"\n")
        self.until(lambda: bool(list(self.shared.glob("*.jsonl"))), "line did not reach holder")
        drained = 0
        deadline = time.monotonic() + 1.15
        while time.monotonic() < deadline and holder.poll() is None:
            if select.select([holder.stdout], [], [], 0.08)[0]:
                drained += len(os.read(holder.stdout.fileno(), 4096))
            time.sleep(0.08)
        self.assertGreaterEqual(drained, 3 * 4096)
        self.assertEqual(holder.wait(timeout=0.15), 0)
        self.assertFalse(Path(f"/proc/{self.started()[0][0]}").exists())

    def test_stopped_holder_leaves_followers_free_to_exit(self):
        holder, output = self.reader("holder")
        self.emit(b'{"before":true}\n')
        self.until(lambda: output.stat().st_size > 0, "holder did not read from SSH")
        ssh_pid = self.started()[0][0]
        holder.send_signal(signal.SIGSTOP)
        try:
            limits = dict(POLL_MS=50, FIRST_LINE_S=1.5, SILENCE_S=0.55)
            follower, seen = self.reader("seen", **limits)
            self.until(lambda: seen.stat().st_size > 0, "follower did not get the initial snapshot")
            snapshot, = self.shared.glob("*.jsonl")
            old = time.time() - 10
            os.utime(snapshot, (old, old))
            waiting, empty = self.reader("waiting", **limits)
            _, stderr = follower.communicate(timeout=1.2)
            self.assertEqual(follower.returncode, 1)
            self.assertEqual(stderr, b"shared reader is silent\n")
            self.assertIsNone(waiting.poll())
            _, stderr = waiting.communicate(timeout=2)
            self.assertEqual(waiting.returncode, 1)
            self.assertEqual(stderr, b"shared reader is silent\n")
            self.assertEqual(empty.read_bytes(), b"")
            self.assertIsNone(holder.poll())
            self.assertEqual(len(self.started()), 1)
        finally:
            holder.send_signal(signal.SIGCONT)
        self.emit(b'{"after":true}\n')
        self.until(lambda: output.read_bytes().endswith(b'{"after":true}\n'), "holder did not resume")
        self.stop(holder)
        self.assertFalse(Path(f"/proc/{ssh_pid}").exists())

    def assert_silent_holder_exited(self, holder, timeout):
        _, stderr = holder.communicate(timeout=timeout)
        self.assertEqual(holder.returncode, 1)
        self.assertEqual(stderr, b"shared reader is silent\n")
        (ssh_pid, _), = self.started()
        self.assertFalse(Path(f"/proc/{ssh_pid}").exists())
        lock_path, = self.shared.glob("*.lock")
        with lock_path.open("rb") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)

    def test_holder_exits_when_silent_from_the_start(self):
        holder, output = self.reader("holder", FIRST_LINE_S=0.6)
        self.assert_silent_holder_exited(holder, timeout=1.5)
        self.assertEqual(output.read_bytes(), b"")

    def test_silent_holder_releases_ssh_and_lock_with_full_stderr(self):
        self.env["SHARED_TEST_FILL_STDERR"] = "1"
        holder, _ = self.reader("holder", FIRST_LINE_S=0.6)
        self.until(lambda: len(self.started()) == 1, "SSH did not fill stderr")
        (ssh_pid, _), = self.started()
        lock_path, = self.shared.glob("*.lock")
        with lock_path.open("rb") as lock:
            def released():
                if Path(f"/proc/{ssh_pid}").exists():
                    return False
                try:
                    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError:
                    return False
                return True

            self.until(released, "SSH or lock outlived the silence limit", timeout=1.5)
        capacity = fcntl.fcntl(holder.stderr, fcntl.F_GETPIPE_SZ)
        _, stderr = holder.communicate(timeout=1)
        self.assertEqual(holder.returncode, 1)
        self.assertEqual(stderr, b"x" * capacity + b"shared reader is silent\n")

    def test_holder_exits_when_silent_after_one_complete_line(self):
        holder, output = self.reader("holder", FIRST_LINE_S=3, SILENCE_S=0.6)
        frame = b'{"before":true}\n'
        self.emit(frame)
        self.until(lambda: output.read_bytes() == frame, "holder did not read the line")
        self.assert_silent_holder_exited(holder, timeout=1.5)

    def test_half_line_does_not_change_the_holder_silence_limit(self):
        holder, output = self.reader("holder", FIRST_LINE_S=1.5, SILENCE_S=0.3, STDOUT_STALL_MS=300)
        partial = b"x" * (2 * 1024 * 1024)
        self.emit(partial)
        self.until(lambda: output.stat().st_size == len(partial), "holder did not read the partial line")
        with self.assertRaises(subprocess.TimeoutExpired):
            holder.wait(timeout=0.55)
        self.assert_silent_holder_exited(holder, timeout=1.4)
        self.assertEqual(list(self.shared.glob("*.jsonl")), [])

    def test_ssh_eof_reaps_ssh_and_releases_lock(self):
        self.env["SHARED_TEST_CLOSE_STDOUT"] = "1"
        holder = self.start(subprocess.PIPE, EOF_WAIT_S=0.3)
        self.until(lambda: len(self.started()) == 1, "SSH did not start")
        old_ssh = self.started()[0][0]
        del self.env["SHARED_TEST_CLOSE_STDOUT"]
        follower, output = self.reader("follower", POLL_MS=50)
        self.assertEqual(holder.wait(timeout=1.5), 1)
        self.assertFalse(Path(f"/proc/{old_ssh}").exists())
        self.until(lambda: len(self.started()) == 2, "follower did not get the lock")
        self.emit(b'{"after":true}\n')
        self.until(lambda: output.stat().st_size > 0, "follower did not read from SSH")
        self.assertIsNone(follower.poll())

    def test_config_change_restarts_one_ssh_with_new_options(self):
        holder, output = self.reader("holder", CONFIG_CHECK_S=0.2, POLL_MS=50)
        self.emit(b'{"before":true}\n')
        self.until(lambda: output.stat().st_size > 0, "holder did not read from SSH")
        old_ssh = self.started()[0][0]
        followers = [self.reader(f"follower-{index}", CONFIG_CHECK_S=0.2, POLL_MS=50)
                     for index in range(2)]
        self.until(lambda: all(out.stat().st_size > 0 for _, out in followers), "followers did not start")

        self.configure(dict(ATLAS, name="Renamed", via="missing"))
        time.sleep(0.4)
        self.assertIsNone(holder.poll())
        self.assertEqual(len(self.started()), 1)

        replacement = self.config.with_suffix(".tmp")
        replacement.write_text(json.dumps({"hosts": [dict(ATLAS, port=2200, via="missing")]}))
        stamp = self.config.stat().st_mtime_ns
        os.utime(replacement, ns=(stamp, stamp))
        replacement.replace(self.config)
        self.assertEqual(holder.wait(timeout=1.5), 0)
        self.assertFalse(Path(f"/proc/{old_ssh}").exists())
        self.until(lambda: len(self.started()) == 2, "new options did not start an SSH stream")
        self.assertIn("2200", self.started()[1][1])
        self.assertEqual(len(list(self.shared.glob("*.lock"))), 1)
        self.emit(b'{"after":true}\n')
        self.until(lambda: all(out.read_bytes().endswith(b'{"after":true}\n') for _, out in followers),
                   "followers did not get the new stream")
        self.assertEqual(len(self.started()), 2)

        self.configure(dict(ATLAS, port=0))
        self.assertEqual([proc.wait(timeout=2.5) for proc, _ in followers], [1, 1])
        self.assertFalse(Path(f"/proc/{self.started()[1][0]}").exists())

    def test_unreadable_or_partial_config_keeps_ssh_until_valid_edit(self):
        holder, output = self.reader("holder", CONFIG_CHECK_S=0.2, POLL_MS=50)
        self.emit(b'{"before":true}\n')
        self.until(lambda: output.stat().st_size > 0, "holder did not read from SSH")
        old_ssh = self.started()[0]
        follower, seen = self.reader("follower", CONFIG_CHECK_S=0.2, POLL_MS=50)
        self.until(lambda: seen.stat().st_size > 0, "follower did not start")

        self.config.unlink()
        with self.assertRaises(subprocess.TimeoutExpired):
            holder.wait(timeout=0.45)
        self.config.write_text("{")
        stamp = self.config.stat().st_mtime_ns
        with self.assertRaises(subprocess.TimeoutExpired):
            holder.wait(timeout=0.45)
        during = b'{"during":true}\n'
        self.emit(during)
        self.until(lambda: all(out.read_bytes().endswith(during) for out in (output, seen)),
                   "readers did not forward SSH output during the partial edit")
        self.assertEqual(self.started(), [old_ssh])

        self.configure(dict(ATLAS, port=2200))
        os.utime(self.config, ns=(stamp, stamp))
        self.assertEqual(holder.wait(timeout=1.5), 0)
        self.assertFalse(Path(f"/proc/{old_ssh[0]}").exists())
        self.until(lambda: len(self.started()) == 2, "follower did not take over with new options")
        self.assertIn("2200", self.started()[1][1])
        after = b'{"after":true}\n'
        self.emit(after)
        self.until(lambda: seen.read_bytes().endswith(after), "follower did not read from the new stream")
        self.assertIsNone(follower.poll())

    def test_in_place_config_edit_with_restored_mtime_hands_off_ssh(self):
        self.configure(dict(ATLAS, port=2200))
        holder, output = self.reader("holder", CONFIG_CHECK_S=0.5)
        self.emit(b'{"before":true}\n')
        self.until(lambda: output.stat().st_size > 0, "holder did not read from SSH")
        (old_ssh, _), = self.started()
        follower, seen = self.reader("follower", POLL_MS=50)
        self.until(lambda: seen.stat().st_size > 0, "follower did not start")

        before = self.config.stat()
        self.configure(dict(ATLAS, port=2201))
        os.utime(self.config, ns=(before.st_atime_ns, before.st_mtime_ns))
        after = self.config.stat()
        self.assertEqual((after.st_ino, after.st_mtime_ns), (before.st_ino, before.st_mtime_ns))
        self.assertEqual(holder.wait(timeout=1.5), 0)
        self.assertFalse(Path(f"/proc/{old_ssh}").exists())
        self.until(lambda: len(self.started()) == 2, "follower did not take over", timeout=1.5)
        self.assertIn("2201", self.started()[1][1])
        self.assertIsNone(follower.poll())

    def test_new_holder_after_a_port_change_does_not_share_the_old_snapshot(self):
        holder, output = self.reader("holder", CONFIG_CHECK_S=0.2)
        before = b'{"before":true}\n'
        self.emit(before)
        self.until(lambda: output.read_bytes() == before, "holder did not read from SSH")
        self.samples.write_bytes(b"")
        self.configure(dict(ATLAS, port=2200))
        self.assertEqual(holder.wait(timeout=1.5), 0)

        self.reader("new-holder")
        self.until(lambda: len(self.started()) == 2, "new holder did not start SSH")
        self.assertIn("2200", self.started()[1][1])
        follower, seen = self.reader("new-follower", FIRST_LINE_S=0.6, SILENCE_S=3)
        self.assertEqual(follower.wait(timeout=1.5), 1)
        self.assertEqual(seen.read_bytes(), b"")
        self.assertEqual(len(self.started()), 2)

    def test_snapshot_write_failure_keeps_holder_output(self):
        holder, output = self.reader("holder")
        self.until(lambda: len(self.started()) == 1, "SSH did not start")
        self.shared.chmod(0o500)
        self.addCleanup(self.shared.chmod, 0o700)
        for frame in (b'{"number":1}\n', b'{"number":2}\n'):
            self.emit(frame)
            self.until(lambda: output.read_bytes().endswith(frame), "holder dropped a line")
        holder.terminate()
        _, stderr = holder.communicate(timeout=2)
        self.assertEqual(holder.returncode, 0)
        self.assertEqual(stderr.count(b"cannot save snapshot"), 1)
        self.assertEqual(list(self.shared.glob("*.jsonl")), [])

    @staticmethod
    def reap_if_adopted(pid):
        try:
            return os.waitpid(pid, os.WNOHANG)[0] == pid
        except ChildProcessError:
            return False

    def test_holders_and_followers_detect_closed_stdout_while_idle(self):
        holder = self.start(subprocess.PIPE)
        self.until(lambda: len(self.started()) == 1, "SSH did not start")
        old_ssh = self.started()[0][0]
        follower = self.start(subprocess.PIPE)
        snapshot = next(iter(self.shared.glob("*.lock")))
        self.until(lambda: any(path.resolve() == snapshot for path in Path(f"/proc/{follower.pid}/fd").glob("*")),
                   "follower did not open the lock")
        follower.stdout.close()
        self.assertEqual(follower.wait(timeout=2), 0)
        self.assertIsNone(holder.poll())
        holder.stdout.close()
        self.assertEqual(holder.wait(timeout=2), 0)
        self.assertFalse(Path(f"/proc/{old_ssh}").exists())
        self.assertEqual(len(self.started()), 1)

    def test_follower_skips_a_snapshot_already_old_at_start(self):
        self.reader("holder")
        self.emit(b'{"old":true}\n')
        self.until(lambda: bool(list(self.shared.glob("*.jsonl"))), "snapshot was not saved")
        snapshot, = self.shared.glob("*.jsonl")
        old = time.time() - 10
        os.utime(snapshot, (old, old))
        _, output = self.reader("follower")
        time.sleep(0.65)
        self.assertEqual(output.read_bytes(), b"")
        replacement = snapshot.with_suffix(".replacement")
        replacement.write_bytes(b'{"new":true}\n')
        os.utime(replacement, (old - 20, old - 20))
        replacement.replace(snapshot)
        self.until(lambda: output.read_bytes() == b'{"new":true}\n', "new line was not forwarded")

    def test_oversized_lines_are_forwarded_but_not_saved(self):
        _, output = self.reader("holder")
        large = b'{"x":"' + b"x" * (2 * 1024 * 1024) + b'"}\n'
        self.emit(large)
        self.until(lambda: output.stat().st_size == len(large), "holder dropped an oversized line")
        self.assertEqual(output.read_bytes(), large)
        self.assertEqual(list(self.shared.glob("*.jsonl")), [])
        self.emit(b'{"small":true}\n')
        self.until(lambda: bool(list(self.shared.glob("*.jsonl"))), "following line was not saved")
        snapshot, = self.shared.glob("*.jsonl")
        self.assertEqual(snapshot.read_bytes(), b'{"small":true}\n')

    def test_ssh_failure_and_configured_argv_pass_through(self):
        self.configure(dict(ATLAS, via="-bad"),
                       dict(ATLAS, port=2200.0, user="desk", identity="~/.ssh/atlas", share=True))
        result = self.run_shared("atlas", SHARED_TEST_FAIL="1")
        self.assertEqual(result.returncode, 255)
        self.assertEqual(result.stdout, b"")
        self.assertEqual(result.stderr, b"Permission denied (publickey).\n")
        self.assertEqual(self.started()[0][1], [
            "-o", "BatchMode=yes", "-o", "ConnectTimeout=15", "-o", "ServerAliveInterval=5",
            "-o", "ServerAliveCountMax=2", "-o", "ControlMaster=no", "-o", "ControlPath=none",
            "-p", "2200", "-l", "desk", "-i", "~/.ssh/atlas",
            "-o", "IdentitiesOnly=yes", "--", "atlas", "mainframe", "stream",
        ])

    def test_unknown_linux_and_hostile_aliases_are_refused(self):
        for args in [("missing",), ("hub",), ("-oProxyCommand=x",), ("atlas", "-F", "desk")]:
            with self.subTest(args=args):
                result = self.run_shared(*args)
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(result.stdout, b"")
        self.assertEqual(self.started(), [])

    def test_hostile_config_values_are_refused(self):
        for option in ({"user": "-root"}, {"user": "desk\n"}, {"port": "22"}, {"port": True},
                       {"port": 65536}, {"identity": "~/../desk"}, {"identity": "/a;desk"},
                       {"via": "-hub"}, {"share": "true"}, {"name": "Atlas\n"},
                       {"share": True, "via": "hub"}, {"os": "linux"}):
            with self.subTest(option=option):
                self.configure(dict(ATLAS, **option), HUB)
                self.assertNotEqual(self.run_shared("atlas").returncode, 0)
        self.assertEqual(self.started(), [])

    def test_unsafe_runtime_directory_is_refused(self):
        self.shared.symlink_to(self.config.parent, target_is_directory=True)
        result = self.run_shared("atlas", SHARED_TEST_FAIL="1")
        self.assertEqual(result.returncode, 1)
        self.assertIn(b"unsafe shared collection directory", result.stderr)
        self.assertEqual(self.started(), [])
