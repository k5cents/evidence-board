"""One evening at the board: two players in real browsers, against a real server.

Skipped without Playwright. To set it up, see Tests in the README."""
import base64
import json
import os
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from contextlib import suppress
from pathlib import Path
from urllib.request import urlopen

try:
    from playwright.sync_api import expect, sync_playwright
except ImportError:
    raise unittest.SkipTest("the browser test needs requirements-dev.txt") from None

ROOT = Path(__file__).parent.parent
SERVE = "import sys, board; board.web.run_app(board.make_app(), host='127.0.0.1', port=int(sys.argv[1]), access_log=None)"
WAIT = 20  # seconds for anything to show up; a page may take 10 to try its connection again
SECRET, SECRET_2 = "I stole the silver", "and buried it by the mill"
# What a page holds, as the export has it. Each page works out for itself where a taped note hangs.
BOARD = """() => Object.fromEntries([...cards.values(), ...strings.values()].map((item) => {
  const shown = { ...item, color: colorOf(item), ...(cards.has(item.id) && { pad: pads[item.id]?.text || "" }) };
  if (item.on) delete shown.x, delete shown.y;
  return [item.id, shown];
}))"""


class Line:
    """A player's connection, which can go dead without a word or be cut. Playwright's own offline mode
    leaves websockets open."""
    def __init__(self, server_port):
        self.server_port, self.dead, self.down, self.ends = server_port, False, False, []
        self.door = socket.create_server(("127.0.0.1", 0))
        self.port = self.door.getsockname()[1]
        threading.Thread(target=self.answer, daemon=True).start()

    def answer(self):
        with suppress(OSError):  # until the door closes
            while True:
                page, server = self.door.accept()[0], socket.socket()
                if self.down or server.connect_ex(("127.0.0.1", self.server_port)):
                    page.close()
                    server.close()
                    continue
                self.ends += [page, server]
                for ends in ((page, server), (server, page)):
                    threading.Thread(target=self.carry, args=ends, daemon=True).start()

    def carry(self, a, b):
        with suppress(OSError):
            while words := a.recv(65536):
                if not self.dead:
                    b.sendall(words)
        self.hang_up(a, b)

    def hang_up(self, *ends):
        for end in ends:
            with suppress(OSError):  # it may have already
                end.shutdown(socket.SHUT_RDWR)

    def cut(self):
        self.down = True
        self.hang_up(*self.ends)

    def mend(self):
        self.dead = self.down = False

    def close(self):
        self.hang_up(self.door, *self.ends)
        for end in (self.door, *self.ends):
            end.close()


class Player:
    def __init__(self, browser, server_port, path):
        self.line, self.frames, self.complaints, self.away = Line(server_port), [], [], False
        self.page = browser.new_context(viewport={"width": 1700, "height": 900}).new_page()
        self.page.set_default_timeout(WAIT * 1000)
        self.keys = self.page.keyboard
        self.page.on("websocket", lambda ws: ws.on("framereceived", self.frames.append))
        self.page.on("pageerror", lambda err: self.complaints.append(str(err)))
        self.page.on("console", self.listen)
        self.page.goto(f"http://127.0.0.1:{self.line.port}{path}")

    def listen(self, said):
        # The browser itself reports each failed try to connect.
        if said.type == "error" and not (self.away and ("net::ERR_" in said.text or "WebSocket" in said.text)):
            self.complaints.append(said.text)

    def back(self):
        expect(self.page.locator("#offline")).to_be_hidden()
        self.away = False

    def card(self, words):
        return self.page.locator(".card").filter(has_text=words)

    def sees(self, *cards):
        for words in cards:
            expect(self.card(words)).to_be_visible()

    def add(self, column, row, title, text):
        self.page.mouse.dblclick(300 + 260 * column, 190 + 300 * row)
        expect(self.page.locator(".title.editing")).to_be_focused()
        self.keys.type(title)
        self.keys.press("Enter")
        self.type(text)

    def type(self, words):
        self.keys.type(words)
        self.keys.press("Escape")

    def tape(self, words, under):
        self.card(under).hover()
        self.card(under).get_by_text("+ Note").click()
        self.type(words)

    def tie(self, a, b, label):
        pin = self.page.locator(".pin")
        pin.and_(self.page.get_by_label(f"from {a}")).drag_to(pin.and_(self.page.get_by_label(f"from {b}")))
        self.keys.type(label)
        self.keys.press("Enter")

    def open_pad(self, words, tab):
        self.card(words).hover()
        self.card(words).get_by_label("Open the pad").click()
        self.page.get_by_role("tab", name=tab).click()

    def pad_says(self, *words):
        for some in words:
            expect(self.page.locator("#pad-sheet")).to_contain_text(some)

    def was_sent(self, words):
        """Whether the server sent these words to this page, in the open or inside a pad's update."""
        return any(words in frame or words.encode() in base64.b64decode(json.loads(frame).get("update") or "") for frame in self.frames)


class TwoPlayersTest(unittest.TestCase):
    maxDiff = None

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.data = Path(tmp.name)
        self.env = {**os.environ, "BOARD_DATA": tmp.name}
        made = subprocess.run([sys.executable, "board.py", "new", "Case", "--people", "Ann:red,Bob:blue"],
                              cwd=ROOT, env=self.env, capture_output=True, text=True, check=True).stdout.split()
        self.path, link = made[0], made[made.index("Ann:") + 1]
        with socket.create_server(("127.0.0.1", 0)) as free:
            self.port = free.getsockname()[1]
        self.log = open(self.data / "log", "w+")
        self.addCleanup(self.log.close)
        self.serve()
        self.addCleanup(lambda: (self.server.kill(), self.server.wait()))
        play = sync_playwright().start()
        self.addCleanup(play.stop)
        browser = play.chromium.launch()
        self.addCleanup(browser.close)
        expect.set_options(timeout=WAIT * 1000)
        self.ann, self.bob = Player(browser, self.port, link), Player(browser, self.port, self.path)
        for player in (self.ann, self.bob):
            self.addCleanup(player.line.close)

    def serve(self):
        self.server = subprocess.Popen([sys.executable, "-c", SERVE, str(self.port)], cwd=ROOT, env=self.env, stdout=self.log, stderr=self.log)
        while self.server.poll() is None:  # until it answers
            try:
                return socket.create_connection(("127.0.0.1", self.port)).close()
            except ConnectionRefusedError:
                time.sleep(0.05)
        self.fail((self.data / "log").read_text())

    def export(self):
        with urlopen(f"http://127.0.0.1:{self.port}{self.path}/export.json") as r:
            return json.load(r)

    def assert_alike(self):
        """Both pages hold the same board, and it's the one the server has, once the last edits are in."""
        end = time.monotonic() + WAIT
        while True:
            ann, bob, export = self.ann.page.evaluate(BOARD), self.bob.page.evaluate(BOARD), self.export()
            server = {x["id"]: {k: x[k] for k in ann.get(x["id"], x)} for x in export["cards"] + export["strings"]}
            if ann == bob == server or time.monotonic() > end:
                self.assertEqual(ann, bob)
                return self.assertEqual(ann, server)
            self.ann.page.wait_for_timeout(50)

    def test_an_evening(self):
        ann, bob = self.ann, self.bob
        bob.page.get_by_role("button", name="Bob").click()
        for player in (ann, bob):
            expect(player.page.locator("#here")).to_contain_text("Ann, Bob")

        # Together: cards, a note, string and the party's pad, each seen by the other, and who's writing.
        ann.add(0, 0, "The burgomaster", "Dead in his house")
        bob.sees("Dead in his house")
        bob.add(1, 0, "The church", "Bells at night")
        ann.sees("Bells at night")
        ann.card("The church").locator(".text").click()
        expect(bob.card("The church")).to_contain_text("Ann is writing")
        ann.type(", every night")
        bob.sees("Bells at night, every night")
        bob.tape("His daughter lives", under="The burgomaster")
        ann.sees("His daughter lives")
        ann.tie("The burgomaster", "The church", "buried at")
        expect(bob.page.locator("#labels")).to_contain_text("buried at")
        for player in (ann, bob):
            player.open_pad("Dead in his house", "Party")
        ann.keys.type("Ann was here. ")
        bob.pad_says("Ann was here.")
        bob.keys.type("So was Bob. ")
        ann.pad_says("So was Bob.")
        ann.page.get_by_role("tab", name="Mine").click()
        ann.keys.insert_text(SECRET)  # in one piece, so it can be looked for in what Bob is sent

        # Ann's connection goes dead, then drops. Both keep writing, and she leaves each page she wrote on.
        ann.pad_says(SECRET)
        ann.line.dead = True
        ann.add(2, 0, "The mill", "Smells of pie")
        ann.away = True
        ann.line.cut()
        expect(ann.page.locator("#offline")).to_be_visible()
        ann.open_pad("Dead in his house", "Mine")
        ann.keys.insert_text(SECRET_2)
        ann.page.get_by_role("tab", name="Party").click()
        ann.keys.type("Ann wrote this offline. ")
        ann.page.get_by_label("Close the pad").click()
        ann.card("The church").locator(".text").click()
        ann.type(", then silence")
        ann.tie("The church", "The mill", "same baker")
        bob.keys.type("Bob wrote this meanwhile. ")
        bob.card("The church").locator(".title").click()
        bob.type(" of Barovia")
        bob.add(3, 0, "The tavern", "Three owners")
        ann.line.mend()
        ann.back()
        ann.sees("The church of Barovia", "Three owners")
        bob.sees("Smells of pie", "Bells at night, every night, then silence")
        expect(bob.page.locator("#labels")).to_contain_text("same baker")
        for player in (ann, bob):
            player.open_pad("Dead in his house", "Party")
            player.pad_says("Ann was here.", "So was Bob.", "Ann wrote this offline.", "Bob wrote this meanwhile.")
        ann.page.get_by_label("Close the pad").click()

        # Ann takes back a card, but not the note Bob has put on it since.
        ann.add(0, 1, "The wolves", "Led by a man")
        bob.sees("Led by a man")
        bob.tape("Afraid of silver", under="The wolves")
        ann.sees("Afraid of silver")
        wolves = f'.card[data-id="{ann.card("The wolves").get_attribute("data-id")}"]'
        for key, title, text in (("Control+z", "The wolves", ""), ("Control+z", "", ""), ("Control+z", "", ""),
                                 ("Control+Shift+z", "The wolves", ""), ("Control+Shift+z", "The wolves", "Led by a man")):
            ann.keys.press(key)
            for player in (ann, bob):
                expect(player.page.locator(f"{wolves} .title")).to_have_text(title)
                expect(player.page.locator(f"{wolves} .text")).to_have_text(text)
                player.sees("Afraid of silver")
        bob.card("The tavern").hover()
        bob.card("The tavern").get_by_text("Remove").click()
        expect(ann.card("The tavern")).to_have_count(0)
        bob.keys.press("Control+z")
        ann.sees("The tavern")
        bob.card("The mill").drag_to(bob.page.locator("#view"), target_position={"x": 820, "y": 320})
        self.assert_alike()  # now as well as at the end, since a restart sends both the board afresh

        # The server restarts right after an edit, and both write while it's down.
        ann.tape("Children cry inside", under="The mill")
        bob.sees("Children cry inside")
        ann.away = bob.away = True
        self.server.terminate()
        self.server.wait(WAIT)
        for player in (ann, bob):
            expect(player.page.locator("#offline")).to_be_visible()
        ann.add(1, 1, "The gate", "Opens by itself")
        bob.add(2, 1, "The fog", "Chokes whoever leaves")
        self.serve()
        ann.back()
        bob.back()
        ann.sees("Chokes whoever leaves", "Children cry inside")
        bob.sees("Opens by itself", "Children cry inside")
        ann.open_pad("Dead in his house", "Mine")
        ann.pad_says(SECRET, SECRET_2)

        # Bob looks back to before the first card while Ann goes on.
        bob.page.get_by_role("button", name="More").click()
        bob.page.get_by_role("button", name="Rewind").click()
        bob.page.locator("#when").fill("0")  # its first stop
        expect(bob.page.locator(".card")).to_have_count(0)
        ann.tape("Locked at dusk", under="The gate")
        bob.page.get_by_role("button", name="Back to the live board").click()
        bob.sees("Locked at dusk", "The church of Barovia")

        self.assert_alike()
        for secret in (SECRET, SECRET_2):
            self.assertTrue(ann.was_sent(secret))  # so this would notice
            self.assertFalse(bob.was_sent(secret))
            self.assertNotIn(secret, bob.page.content())
            self.assertNotIn(secret, json.dumps(self.export()))
        for player in (ann, bob):
            # Its errors are told in order, so once this one is, so are all before it.
            with player.page.expect_console_message(lambda said: said.text == "the end"):
                player.page.evaluate("new Promise(requestIdleCallback).then(() => console.log('the end'))")
            self.assertEqual(player.complaints, [])
            self.assertEqual([f for f in player.frames if json.loads(f).get("ev") == "error"], [])
        self.log.seek(0)
        self.assertNotIn("Error", self.log.read())
