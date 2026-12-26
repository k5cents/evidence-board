"""Tries deploy/update.sh with real containers, for GitHub to run.

It takes the live board's container name and port, so it only runs when asked, and never beside a board:
    docker build -t evidence-board:built . && BOARD_TEST_UPDATES=1 python -m unittest tests.test_update
"""
import os
import shutil
import socket
import subprocess
import tempfile
import time
import unittest
import urllib.request
from pathlib import Path

ROOT = Path(__file__).parent.parent
IMAGE = "localhost:5000/evidence-board:main"


def docker(*args, **kw):
    return subprocess.run(["docker", *args], check=True, capture_output=True, text=True, **kw).stdout.strip()


@unittest.skipUnless(os.environ.get("BOARD_TEST_UPDATES"), "needs Docker, and a machine with no board on it")
class UpdateTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if docker("ps", "-aq", "--filter", "name=^evidence-board$"):
            raise RuntimeError("There's a board on this machine. Not touching it.")
        docker("run", "-d", "--name", "board-test-registry", "-p", "127.0.0.1:5000:5000", "registry:2")
        cls.addClassCleanup(docker, "rm", "-f", "board-test-registry")

    def setUp(self):
        self.home = Path(tempfile.mkdtemp())
        self.addCleanup(subprocess.run, ["sudo", "rm", "-rf", str(self.home)])
        shutil.copy(ROOT / "compose.yml", self.home)
        (self.home / "deploy").mkdir()
        shutil.copy(ROOT / "deploy" / "update.sh", self.home / "deploy")
        (self.home / "data").mkdir()
        (self.home / "data").chmod(0o777)
        docker("tag", "evidence-board:built", "evidence-board:local")
        self.compose("up", "-d", "--no-build")
        self.addCleanup(self.compose, "down")
        self.wait()
        self.compose("exec", "-T", "evidence-board", "python", "board.py", "new", "Case", "--people", "Ann:red")
        self.first = self.running()

    def compose(self, *args):
        return docker("compose", *args, cwd=self.home)

    def wait(self):
        for _ in range(50):
            try:
                return urllib.request.urlopen("http://127.0.0.1:8780/healthz", timeout=2).read()
            except OSError:
                time.sleep(0.2)
        self.fail("The board didn't answer.")

    def running(self):
        return docker("inspect", "-f", "{{.Image}}", "evidence-board")

    def publish(self, version, *lines):
        """Put a new version in the registry, as GitHub would."""
        docker("build", "-t", IMAGE, "--label", f"org.opencontainers.image.revision={version}", "-",
               input="\n".join(["FROM evidence-board:built", *lines]))
        docker("push", IMAGE)

    def update(self, *args):
        r = subprocess.run([self.home / "deploy" / "update.sh", *args], capture_output=True, text=True, timeout=200,
                           env={**os.environ, "BOARD_IMAGE": IMAGE, "BOARD_BACKUPS": str(self.home / "backups")})
        return r.returncode, r.stdout + r.stderr

    def backups(self):
        return list((self.home / "backups").glob("*"))

    def test_updates_once_after_a_private_backup(self):
        self.publish("two")
        code, said = self.update()
        self.assertEqual(code, 0, said)
        self.assertIn("Updated to version two", said)
        self.assertNotEqual(self.running(), self.first)
        self.wait()
        [backup] = self.backups()
        self.assertEqual(backup.stat().st_mode & 0o777, 0o600)
        inside = subprocess.run(["tar", "-tf", backup], check=True, capture_output=True, text=True).stdout
        self.assertRegex(inside, r"data/\S+\.json")
        self.assertRegex(inside, r"data/\S+\.people")
        self.assertEqual(self.update(), (0, ""))
        self.assertEqual(len(self.backups()), 1)

    def test_waits_while_someone_is_connected(self):
        self.publish("busy")
        with socket.create_connection(("127.0.0.1", 8780)) as page:
            page.sendall(b"GET /healthz HTTP/1.1\r\nHost: x\r\n\r\n")
            page.recv(1000)
            code, said = self.update()
            self.assertEqual(code, 0, said)
            self.assertIn("in use", said)
            self.assertEqual(self.running(), self.first)
            code, said = self.update("--now")
            self.assertEqual(code, 0, said)
        self.assertNotEqual(self.running(), self.first)

    def test_a_version_that_does_not_start_is_undone_and_not_retried(self):
        self.publish("mute", 'CMD ["sleep", "inf"]')
        code, said = self.update()
        self.assertEqual(code, 1, said)
        self.assertIn("the one before is back", said)
        self.assertEqual(self.running(), self.first)
        self.wait()
        code, said = self.update()
        self.assertEqual(code, 1, said)
        self.assertIn("turned down before", said)
        self.publish("mended")
        self.assertEqual(self.update()[0], 0)
        self.assertNotEqual(self.running(), self.first)

    def test_a_version_that_cannot_open_the_boards_is_never_started(self):
        since = docker("inspect", "-f", "{{.State.StartedAt}}", "evidence-board")
        self.publish("forgetful", "USER 0", "RUN echo 'raise SystemExit(1)' > board.py", "USER 8780")
        code, said = self.update()
        self.assertEqual(code, 1, said)
        self.assertIn("can't open these boards", said)
        self.assertEqual(docker("inspect", "-f", "{{.State.StartedAt}}", "evidence-board"), since)

    def test_leaves_a_stopped_board_stopped(self):
        self.publish("later")
        self.compose("stop")
        code, said = self.update()
        self.assertEqual(code, 0, said)
        self.assertEqual(docker("inspect", "-f", "{{.State.Running}}", "evidence-board"), "false")
