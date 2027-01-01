import ctypes
import json
import os
from pathlib import Path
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
import json
import os
from pathlib import Path
import sys
import time

root = Path(os.environ["SHARED_TEST"])
with (root / "starts").open("a") as log:
    print(json.dumps([os.getpid(), sys.argv[1:]]), file=log)
if os.environ.get("SHARED_TEST_FAIL"):
    print("Permission denied (publickey).", file=sys.stderr)
    sys.exit(255)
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

    def start(self, output=None, from_stdin=False, stall_ms=None):
        argv = [sys.executable, "-u", "-" if from_stdin else COLLECT, "--shared", "atlas"]
        if stall_ms is not None:
            argv[2:3] = ["-c", "import sys; sys.path.insert(0, sys.argv.pop(1)); import collect; "
                         "collect._SHARED_STDOUT_STALL_MS = int(sys.argv.pop(1)); sys.exit(collect._main())",
                         str(COLLECT.parent), str(stall_ms)]
        proc = subprocess.Popen(argv, env=self.env, stdout=output, stderr=subprocess.PIPE,
                                stdin=subprocess.PIPE if from_stdin else subprocess.DEVNULL)
        self.addCleanup(self.stop, proc)
        if from_stdin:
            with proc.stdin:
                proc.stdin.write(COLLECT.read_bytes())
            proc.stdin = None
        return proc

    def reader(self, name, from_stdin=False):
        output = self.root / name
        with output.open("wb") as stream:
            return self.start(stream, from_stdin=from_stdin), output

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
        snapshot, = self.shared.glob("v1-*.jsonl")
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
        import fcntl

        holder = self.start(subprocess.PIPE, stall_ms=2000)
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
        self.emit(b'{"new":true}\n')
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
        self.configure(dict(ATLAS, via="missing"),
                       dict(ATLAS, port=2200.0, user="desk", identity="~/.ssh/atlas", share=True))
        result = self.run_shared("atlas", SHARED_TEST_FAIL="1")
        self.assertEqual(result.returncode, 255)
        self.assertEqual(result.stdout, b"")
        self.assertEqual(result.stderr, b"Permission denied (publickey).\n")
        self.assertEqual(self.started()[0][1], [
            "-o", "BatchMode=yes", "-o", "ConnectTimeout=15", "-o", "ServerAliveInterval=5",
            "-o", "ServerAliveCountMax=2", "-p", "2200", "-l", "desk", "-i", "~/.ssh/atlas",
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
                       {"via": "atlas"}, {"via": "-hub"}, {"share": "true"}, {"name": "Atlas\n"},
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
