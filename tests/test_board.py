"""Run with: .venv/bin/python -m unittest discover tests"""
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent.parent))
import asyncio
import base64
import io
import json
import os
import subprocess
from unittest import mock

import board
from aiohttp import web
from aiohttp.test_utils import AioHTTPTestCase
from pycrdt import Doc, Text

A, B, S = "aaaaaaaa", "bbbbbbbb", "ssssssss"


def new(id_, kind="card", **patch):
    return {"op": "new", "kind": kind, "id": id_, "patch": patch}


def typed(words, after=None):
    """A Yjs edit that adds words at the end, as a browser's pad would send it."""
    doc = Doc()
    pad = doc.get("pad", type=Text)
    if after:
        doc.apply_update(base64.b64decode(after))
    before = doc.get_state()
    pad += words
    return base64.b64encode(doc.get_update(before)).decode()


def words(update):
    doc = Doc()
    doc.apply_update(base64.b64decode(update))
    return str(doc.get("pad", type=Text))


class CommandLineTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        board.DATA = Path(tmp.name)
        self.key = board.create("Case", ["Ann"])

    def run_cli(self, *args):
        return subprocess.run([sys.executable, board.__file__, *args], capture_output=True, text=True,
                              env={**os.environ, "BOARD_DATA": str(board.DATA)})

    def link(self, *args):
        """Whose link it made, on which board."""
        r = self.run_cli("link", *args)
        self.assertEqual(r.returncode, 0, r.stderr)
        _, _, key, _, token = r.stdout.split("\n")[0].split("/")
        return key, "the DM" if board.is_dm(key, token) else board.holder(key, token)

    def refused(self, *args):
        r = self.run_cli(*args)
        self.assertNotEqual(r.returncode, 0)
        self.assertNotIn("Traceback", r.stderr)
        return r.stderr

    def test_link_needs_a_key_only_with_several_boards(self):
        self.assertEqual(self.link("Ann"), (self.key, "Ann"))
        self.assertEqual(self.link("--dm"), (self.key, "the DM"))
        self.assertIn("No such board", self.refused("link", self.key[:-1]))  # a mistyped key
        for words in ([], [self.key], [" "]):
            self.assertIn("Say whose link", self.refused("link", *words))
        other = board.create("Another", [])
        self.assertIn("Say which key", self.refused("link", "Ann"))
        self.assertIn("Say which key", self.refused("link", "--dm"))
        self.assertIn("No such board", self.refused("link", "Ann", "Bob"))
        self.assertIn("has no name", self.refused("link", "--dm", "Ann", other))
        for key in (self.key, other):
            for words in (["Ann", key], [key, "Ann"], ["Ann", "/b/" + key]):
                self.assertEqual(self.link(*words), (key, "Ann"))
            self.assertEqual(self.link("--dm", key), (key, "the DM"))
            self.assertEqual(self.link(key, "--dm"), (key, "the DM"))
        self.assertEqual(set(board.read_people(self.key)), {"Ann"})

    def test_an_old_key_that_starts_with_a_dash(self):
        key = "-" + self.key[1:]
        (board.DATA / f"{self.key}.json").rename(board.DATA / f"{key}.json")
        board.create("Another", [])
        r = self.run_cli("export", key)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(json.loads(r.stdout)["board"], "Case")
        for words in (["Ann", key], [key, "Ann"]):
            self.assertEqual(self.link(*words), (key, "Ann"))
        self.assertEqual(self.link("--dm", key), (key, "the DM"))

    def test_new_checks_the_people_before_making_a_board(self):
        for people, why in (("Ann:red,:blue", "no name"), (" :red", "no name"), ("Ann:pink", "Unknown color"),
                            ("Ann:red,Ann", "twice"), ("x" * 31, "too long")):
            self.assertIn(why, self.refused("new", "Another", "--people", people))
        self.assertEqual(board.board_keys(), [self.key])
        r = self.run_cli("new", "Another", "--people", "Ann:red, Bob,")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(set(board.read_people(r.stdout.split("\n")[0][3:])), {"Ann", "Bob"})


class BoardTest(AioHTTPTestCase):
    async def get_application(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        board.DATA = Path(self.tmp.name)
        self.url = "/b/" + board.create("Case", ["Ann"])
        return board.make_app()

    async def join(self, name, link="", dm=""):
        token, dm = link.rsplit("/", 1)[-1], dm.rsplit("/", 1)[-1]
        cookies = "; ".join(f"{k}={v}" for k, v in (("me", token), ("dm", dm)) if v)
        ws = await self.client.ws_connect(self.url + "/live", headers={"Cookie": cookies} if cookies else None)
        state = await ws.receive_json()
        self.assertEqual(state["ev"], "state")
        await ws.send_json({"op": "who", "name": name})
        while (await ws.receive_json())["ev"] != "here":
            pass
        return ws, state

    async def until(self, ws, ev, timeout=2):
        while True:
            msg = await ws.receive_json(timeout=timeout)
            if msg["ev"] == ev:
                return msg

    async def export(self):
        return await (await self.client.get(self.url + "/export.json")).json()

    async def test_edits_reach_everyone_and_export(self):
        ann, _ = await self.join("Ann")
        bob, _ = await self.join("Bob")
        await ann.send_json(new(A, type="person", title="The butler"))
        got = await self.until(bob, "put")
        self.assertEqual((got["item"]["title"], got["item"]["author"]), ("The butler", "Ann"))
        await bob.send_json(new(B, type="theory", title="He did it"))
        await bob.send_json(new(S, "string", **{"from": A, "to": B, "label": "why?", "hunch": True}))
        await self.until(ann, "put")
        await self.until(ann, "put")
        out = await self.export()
        self.assertEqual(out["strings"][0]["from_title"], "The butler")
        self.assertEqual(out["strings"][0]["to_title"], "He did it")
        self.assertFalse(any(c["loose"] for c in out["cards"]))

    async def test_edits_made_while_you_load_follow_the_board(self):
        ann, _ = await self.join("Ann")
        loaded, send = asyncio.Event(), web.WebSocketResponse.send_json

        async def slow(ws, event):
            await send(ws, event)
            if event["ev"] == "state":
                await loaded.wait()

        with mock.patch.object(web.WebSocketResponse, "send_json", slow):
            bob = await self.client.ws_connect(self.url + "/live")
            self.assertEqual((await bob.receive_json())["cards"], {})
            await ann.send_json(new(A, title="Meanwhile"))
            await self.until(ann, "put")
            loaded.set()
            self.assertEqual((await self.until(bob, "put"))["item"]["title"], "Meanwhile")

    async def test_leaving_while_the_board_loads_leaves_nobody_behind(self):
        ann, _ = await self.join("Ann")
        live, send = self.app[board.BOARDS][self.url[3:]], web.WebSocketResponse.send_json

        async def gone(ws, event):
            if event["ev"] == "state":
                raise ConnectionResetError
            await send(ws, event)

        with mock.patch.object(web.WebSocketResponse, "send_json", gone), self.assertLogs("aiohttp.server"):
            bob = await self.client.ws_connect(self.url + "/live")
            await bob.receive()
        self.assertEqual(list(live.clients.values()), ["Ann"])

    async def test_a_page_that_stalls_is_cut_off_and_holds_nobody_up(self):
        key = self.url[3:]
        link, dm_link = board.issue_link(key, "Bob"), board.issue_dm_link(key)
        ann, _ = await self.join("Ann")
        await ann.send_json(new(A))
        await self.until(ann, "put")
        send, stalled = web.WebSocketResponse.send_str, set()

        async def stalls(ws, words, compress=None):
            if (ws, json.loads(words)["ev"]) in stalled:
                await asyncio.sleep(60)
            await send(ws, words, compress)

        rename = {"op": "put", "kind": "card", "id": A, "patch": {"title": "x"}}
        write = {"op": "pad-edit", "update": typed("x")}
        with mock.patch.object(web.WebSocketResponse, "send_str", stalls), mock.patch.object(board, "STALL", 1):
            for ev, msg in (("put", rename), ("pad-edit", write), ("pad-peek", write)):
                slow, _ = await self.join("Bob", *(("", dm_link) if ev == "pad-peek" else (link,)))
                stalled.add((list(self.app[board.BOARDS][key].clients)[-1], ev))
                bob, _ = await self.join("Bob", link)
                if ev == "pad-peek":
                    await slow.send_json({"op": "pad-peek", "player": "Bob", "id": A})
                else:
                    await slow.send_json({"op": "pad", "page": "mine", "id": A})
                    await self.until(slow, "pad")
                await bob.send_json({"op": "pad", "page": "mine", "id": A})
                await self.until(bob, "pad")
                start = time.monotonic()
                await bob.send_json(msg)
                if ev == "put":
                    await bob.send_json(msg)
                    for _ in range(2):
                        await self.until(bob, "put")  # though it's behind the slow one
                    self.assertLess(time.monotonic() - start, 0.5)
                while not slow.closed:
                    await slow.receive(timeout=3)
                self.assertEqual(slow.close_code, 1006)  # so the page reconnects
                await bob.close()

    async def test_a_card_can_change_category(self):
        live = board.Board(self.url[3:])
        live.apply(new(A, type="person", title="The Vistani"), "Ann")
        for type_ in board.TYPES:
            live.apply({"op": "put", "kind": "card", "id": A, "patch": {"type": type_}}, "Bob")
            card = live.state["cards"][A]
            self.assertEqual((card["type"], card["title"], card["author"]), (type_, "The Vistani", "Ann"))
        with self.assertRaises(ValueError):
            live.apply({"op": "put", "kind": "card", "id": A, "patch": {"type": "crowd"}}, "Bob")

    async def test_removing_a_card_cuts_string_and_undo_brings_both_back(self):
        ann, _ = await self.join("Ann")
        for m in (new(A), new(B), new(S, "string", **{"from": A, "to": B})):
            await ann.send_json(m)
            await self.until(ann, "put")
        await ann.send_json({"op": "del", "kind": "card", "id": A})
        await self.until(ann, "del")
        await self.until(ann, "del")
        self.assertEqual((await self.export())["strings"], [])
        await ann.send_json({"op": "restore", "kind": "card", "id": A})
        await self.until(ann, "put")
        await self.until(ann, "put")
        self.assertEqual(len((await self.export())["strings"]), 1)

    async def test_undoing_a_removal_from_before_a_restart_says_it_failed(self):
        live = board.Board(self.url[3:])
        back = {"op": "restore", "kind": "card"}
        for m in (new(A), new(B, on=A), {"op": "del", "kind": "card", "id": A}):
            live.apply(m, "Ann")
        self.assertEqual(live.apply({**back, "id": B}, "Ann"), [])  # it comes back with its card
        self.assertEqual(len(live.apply({**back, "id": A}, "Ann")), 2)
        self.assertEqual(live.apply({**back, "id": A}, "Bob"), [])  # it's back already
        live.apply({"op": "del", "kind": "card", "id": A}, "Ann")
        live.save()
        live = board.Board(self.url[3:])
        with self.assertRaisesRegex(ValueError, "no longer has that"):
            live.apply({**back, "id": A}, "Ann")

    async def test_a_second_string_between_two_cards_comes_down_again(self):
        ann, _ = await self.join("Ann")
        bob, _ = await self.join("Bob")
        for m in (new(A), new(B), new(S, "string", **{"from": A, "to": B})):
            await ann.send_json(m)
            await self.until(bob, "put")
        late = new("tttttttt", "string", **{"from": B, "to": A, "label": "Bob's reason"})
        await bob.send_json(late)
        self.assertEqual(await bob.receive_json(timeout=2), {"ev": "del", "kind": "string", "id": "tttttttt"})
        self.assertIn("tied already", (await self.until(bob, "error"))["text"])
        await bob.send_json({"op": "ping", "x": 0, "y": 0})
        while (msg := await ann.receive_json(timeout=2))["ev"] != "ping":
            self.assertNotEqual(msg["ev"], "del")  # nobody else ever saw it
        await ann.send_json(new(S, "string", **{"from": A, "to": B}))  # the same one sent twice is no mistake
        await ann.send_json({"op": "ping", "x": 0, "y": 0})
        self.assertEqual((await bob.receive_json(timeout=2))["ev"], "ping")
        self.assertEqual([s["id"] for s in (await self.export())["strings"]], [S])

    async def test_cut_string_comes_back_as_it_was(self):
        live = board.Board(self.url[3:])
        tie = new(S, "string", **{"from": A, "to": B, "label": "owes money"})
        for m in (new(A), new(B), tie):
            live.apply(m, "Ann")
        cut = {"op": "del", "kind": "string", "id": S}
        back = {"op": "restore", "kind": "string", "id": S}
        live.apply(cut, "Bob")
        self.assertEqual(live.apply({**back, "kind": "card"}, "Bob"), [])
        live.apply(back, "Bob")
        kept = live.state["strings"][S]
        self.assertEqual((kept["label"], kept["author"]), ("owes money", "Ann"))
        # Not if the two have been tied again since.
        live.apply(cut, "Bob")
        live.apply(new("tttttttt", "string", **{"from": B, "to": A}), "Bob")
        self.assertEqual(live.apply(back, "Bob"), [])
        self.assertEqual(list(live.state["strings"]), ["tttttttt"])

    async def test_notes_taped_under_a_card(self):
        live = board.Board(self.url[3:])
        N, M = "nnnnnnnn", "mmmmmmmm"
        live.apply(new(A, type="person", title="Ireena", x=0, y=0), "Ann")
        live.apply(new(B, title="Ismark"), "Ann")
        live.apply(new(N, text="Followed by whom?", on=A), "Bob")
        live.apply(new(M, text="Later: it was the wolves.", on=A), "Ann")  # your own card too
        self.assertEqual([n["id"] for n in live.taped(A)], [N, M])
        # One level deep, onto a card that's there, and never string to or from a note.
        for bad in (new("cccccccc", on=N), new("dddddddd", on="gonegone")):
            with self.assertRaises(ValueError):
                live.apply(bad, "Bob")
        with self.assertRaises(ValueError):
            live.apply(new(S, "string", **{"from": N, "to": B}), "Bob")
        live.apply(new(S, "string", **{"from": A, "to": B}), "Bob")
        for under in (A, N):  # B is tied, and A has notes of its own
            with self.assertRaises(ValueError):
                live.apply({"op": "put", "kind": "card", "id": B if under == A else A, "patch": {"on": under}}, "Bob")
        out = {c["id"]: c for c in live.export()["cards"]}
        self.assertEqual((out[N]["on"], out[N]["loose"], out[B]["on"]), (A, False, ""))
        # Taking the card down takes its notes, and undo brings them all back.
        events = live.apply({"op": "del", "kind": "card", "id": A}, "Bob")
        self.assertEqual(sorted(e["id"] for e in events if e["kind"] == "card"), sorted([A, N, M]))
        self.assertEqual(list(live.state["cards"]), [B])
        live.apply({"op": "restore", "kind": "card", "id": A}, "Bob")
        self.assertEqual([n["id"] for n in live.taped(A)], [N, M])
        self.assertEqual(len(live.state["strings"]), 1)
        # Untaped, a note is a card of its own: it can be tied, and taped back once it isn't.
        live.apply({"op": "put", "kind": "card", "id": N, "patch": {"on": "", "x": 300, "y": 40}}, "Bob")
        self.assertEqual([n["id"] for n in live.taped(A)], [M])
        live.apply(new("tttttttt", "string", **{"from": N, "to": B}), "Bob")
        with self.assertRaises(ValueError):
            live.apply({"op": "put", "kind": "card", "id": N, "patch": {"on": A}}, "Bob")
        live.apply({"op": "del", "kind": "string", "id": "tttttttt"}, "Bob")
        live.apply({"op": "put", "kind": "card", "id": N, "patch": {"on": A}}, "Bob")
        self.assertEqual(len(live.taped(A)), 2)

    async def test_a_note_comes_back_loose_if_its_card_cannot_hold_it(self):
        live = board.Board(self.url[3:])
        N, M = "nnnnnnnn", "mmmmmmmm"
        for m in (new(A), new(B), new(N, on=A, x=10), new(M, on=B, x=20)):
            live.apply(m, "Ann")
        for id_ in (N, M, A):
            live.apply({"op": "del", "kind": "card", "id": id_}, "Ann")
        live.apply({"op": "restore", "kind": "card", "id": N}, "Ann")  # its card is gone
        live.apply({"op": "put", "kind": "card", "id": B, "patch": {"on": N}}, "Bob")
        [event] = live.apply({"op": "restore", "kind": "card", "id": M}, "Ann")  # its card is a taped note now
        self.assertEqual((event["item"]["id"], event["item"]["on"], event["item"]["x"]), (M, "", 20))
        self.assertEqual({i: c["on"] for i, c in live.state["cards"].items()}, {N: "", B: N, M: ""})
        self.assertEqual(len(live.apply(new(S, "string", **{"from": N, "to": M}), "Bob")), 1)

    async def test_a_string_waits_for_both_its_cards_to_come_back(self):
        for order in ((A, B), (B, A), (S, A, B), (A, S, B)):
            live = board.Board(self.url[3:])
            for m in (new(A), new(B), new(S, "string", **{"from": A, "to": B, "label": "why"})):
                live.apply(m, "Ann")
            kinds = {A: "card", B: "card", S: "string"}
            for id_ in ((S, A, B) if S in order else (A, B)):
                live.apply({"op": "del", "kind": kinds[id_], "id": id_}, "Ann")
            for id_ in order:
                live.apply({"op": "restore", "kind": kinds[id_], "id": id_}, "Ann")
            self.assertEqual([s["label"] for s in live.state["strings"].values()], ["why"], order)

    async def test_moving_a_group(self):
        ann, _ = await self.join("Ann")
        bob, _ = await self.join("Bob")
        for id_ in (A, B):
            await ann.send_json(new(id_))
            await self.until(bob, "put")
        before = self.app[board.BOARDS][self.url[3:]].state["cards"][A]["updated_by"]
        moves = [["card", A, 10, 20], ["card", B, -5, 3.6], ["card", "gonegone", 1, 1]]
        await bob.send_json({"op": "move", "items": moves})
        got = await self.until(ann, "move")
        self.assertEqual(got["items"], [["card", A, 10, 20], ["card", B, -5, 4]])
        self.assertEqual(before, (await self.export())["cards"][0]["updated_by"])
        # One bad move refuses the lot.
        for bad in ([["card", A, 1, 1], ["card", B, "1", 1]], [["string", S, 1, 1]], [["card", A]], "x", None,
                    [["card", A, 1, 1]] * (board.MAX_MOVES + 1)):
            await bob.send_json({"op": "move", "items": bad})
            await self.until(bob, "error")
        self.assertEqual((await self.export())["cards"][0]["x"], 10)

    async def test_areas(self):
        key = self.url[3:]
        live = board.Board(key)
        del live.state["areas"]  # a board from before areas
        live.save()
        live = board.Board(key)
        live.apply(new(S, "area", title="Vallaki", x=0, y=0, w=300, h=200), "Ann")
        live.apply(new(A, x=0, y=0), "Ann")
        live.apply(new(B, x=250, y=0), "Ann")  # its pin is past the edge
        self.assertEqual([c["areas"] for c in live.export()["cards"]], [["Vallaki"], []])
        live.apply({"op": "move", "items": [["area", S, 200, 0]]}, "Bob")
        self.assertEqual([c["areas"] for c in live.export()["cards"]], [[], ["Vallaki"]])
        live.apply({"op": "del", "kind": "area", "id": S}, "Bob")
        self.assertEqual((live.state["areas"], len(live.state["cards"])), ({}, 2))
        live.apply({"op": "restore", "kind": "area", "id": S}, "Bob")
        self.assertEqual(live.state["areas"][S]["title"], "Vallaki")
        for bad in (5, -50, "9", 1e9):
            with self.assertRaises(ValueError):
                live.apply({"op": "put", "kind": "area", "id": S, "patch": {"w": bad}}, "Ann")

    async def test_important_cards(self):
        live = board.Board(self.url[3:])
        live.apply(new(A), "Ann")
        del live.state["cards"][A]["important"]  # a board from before important cards
        self.assertIs(live.export()["cards"][0]["important"], False)
        live.apply({"op": "put", "kind": "card", "id": A, "patch": {"important": True}}, "Bob")
        self.assertIs(live.export()["cards"][0]["important"], True)
        with self.assertRaises(ValueError):
            live.apply({"op": "put", "kind": "card", "id": A, "patch": {"important": 1}}, "Ann")

    async def test_questions(self):
        live = board.Board(self.url[3:])
        live.apply(new(A, type="question", title="Where is Ferron"), "Ann")
        live.apply({"op": "put", "kind": "card", "id": A, "patch": {"stamp": "answered"}}, "Bob")
        [card] = live.export()["cards"]
        self.assertEqual((card["type"], card["stamp"]), ("question", "answered"))
        self.assertNotIn("question", card)
        live.apply({"op": "put", "kind": "card", "id": A, "patch": {"question": True}}, "Bob")  # an old page's mark
        self.assertNotIn("question", live.state["cards"][A])

    async def test_open_question_marks_become_question_cards(self):
        key = self.url[3:]
        live = board.Board(key)
        for id_, type_, flag in ((A, "clue", True), (B, "person", True), ("cccccccc", "place", False)):
            live.apply(new(id_, type=type_, title=id_), "Ann")
            live.state["cards"][id_]["question"] = flag  # a board from before question cards
        live.save()
        live = board.Board(key)
        cards = live.state["cards"]
        self.assertFalse(any("question" in c for c in cards.values()))
        self.assertEqual([cards[i]["type"] for i in (A, B, "cccccccc")], ["question", "person", "place"])
        self.assertEqual((len(cards), live.state["strings"]), (3, {}))
        self.assertEqual(json.loads(live.path.read_text())["cards"], cards)  # saved, so it happens once

    async def test_earlier_days(self):
        key = self.url[3:]
        self.assertEqual(await (await self.client.get(self.url + "/days")).json(), [])
        live = board.Board(key)
        live.apply(new(A, title="first"), "Ann")
        live.save()  # keeps the empty board as today's copy
        live.apply(new(B, title="second"), "Ann")
        live.save()
        (board.DATA / "backups" / f"{key}-notes.json").write_text("{}")
        [only] = await (await self.client.get(self.url + "/days")).json()
        self.assertEqual(only["day"], board.now()[:10])
        was = await (await self.client.get(f"{self.url}/days/{only['day']}")).json()
        self.assertEqual((was["name"], was["cards"]), ("Case", {}))
        for path in ("1999-01-01", "notes", "..%2F..", "2026-01-02.json"):
            self.assertEqual((await self.client.get(f"{self.url}/days/{path}")).status, 404, path)

    async def test_stamps(self):
        live = board.Board(self.url[3:])
        live.apply(new(A), "Ann")
        del live.state["cards"][A]["stamp"]  # a board from before stamps
        self.assertEqual(live.export()["cards"][0]["stamp"], "")
        live.apply({"op": "put", "kind": "card", "id": A, "patch": {"stamp": "ruled out"}}, "Bob")
        self.assertEqual(live.export()["cards"][0]["stamp"], "ruled out")
        with self.assertRaises(ValueError):
            live.apply({"op": "put", "kind": "card", "id": A, "patch": {"stamp": "nope"}}, "Ann")

    async def test_pings_and_writing_are_passed_on_but_not_saved(self):
        ann, _ = await self.join("Ann")
        bob, _ = await self.join("Bob")
        await ann.send_json({"op": "ping", "x": 5.4, "y": -20})
        self.assertEqual(await self.until(bob, "ping"), {"ev": "ping", "name": "Ann", "x": 5, "y": -20})
        await ann.send_json({"op": "ping", "x": "5", "y": 0})
        await self.until(ann, "error")
        await ann.send_json({"op": "writing", "id": A})
        while not (got := await self.until(bob, "writing"))["cards"]:
            pass  # joining sends an empty list first
        self.assertEqual(got["cards"], {A: ["Ann"]})
        await ann.close()
        self.assertEqual((await self.until(bob, "writing"))["cards"], {})
        self.assertIsNone(self.app[board.BOARDS][self.url[3:]].saver)

    async def test_an_edit_sent_again_is_not_applied_twice(self):
        async def open_page():
            ws = await self.client.ws_connect(self.url + "/live?page=" + "p" * 12)
            return ws, (await ws.receive_json())["heard"]

        def put(title, n):
            return {"op": "put", "kind": "card", "id": A, "patch": {"title": title}, "n": n}

        ann, heard = await open_page()
        self.assertEqual(heard, 0)
        bob, _ = await self.join("Bob")
        await ann.send_json({**new(A), "n": 1})
        await ann.send_json(put("Mine", 2))
        await ann.send_json({**put("Bad", 3), "patch": {"x": "far"}})
        self.assertEqual([(await self.until(ann, "ack"))["n"] for _ in range(3)], [1, 2, 3])  # a refused edit is done with too
        # Nothing said so to Ann's page, as far as it knows. It comes back, and Bob has changed the card since.
        await bob.send_json({"op": "put", "kind": "card", "id": A, "patch": {"title": "Bob's"}})
        await self.until(bob, "put")
        again, heard = await open_page()
        self.assertEqual(heard, 3)
        await again.send_json(put("Mine", 2))
        self.assertEqual((await self.until(again, "ack"))["n"], 2)
        self.assertEqual((await self.export())["cards"][0]["title"], "Bob's")
        await again.send_json(put("Newer", 4))
        await self.until(again, "ack")
        self.assertEqual((await self.export())["cards"][0]["title"], "Newer")
        # What was still on its way over the old connection can't undo that.
        await ann.send_json(put("Mine", 4))
        await self.until(ann, "ack")
        self.assertEqual((await self.export())["cards"][0]["title"], "Newer")

    async def test_edits_are_read_to_the_end_when_a_page_goes(self):
        async def signal(self, ws, msg, busy=board.Board.signal):
            if msg["n"] == 1:
                await asyncio.sleep(0.3)  # the rest come in meanwhile
                ws[board.LINE].abort()  # and then she's gone, so no answer can reach her
            return await busy(self, ws, msg)
        ann = await self.client.ws_connect(self.url + "/live?page=" + "p" * 12)
        await ann.receive_json()
        with mock.patch.object(board.Board, "signal", signal):
            for n in range(1, 101):
                await ann.send_json({**new(f"ccccc{n:03}"), "n": n})
            await asyncio.sleep(0.6)
        self.assertEqual(len((await self.export())["cards"]), 100)

    async def test_numbered_edits(self):
        live = self.app[board.BOARDS]
        ann, state = await self.join("Ann")  # a page from before edits had numbers
        self.assertEqual(state["heard"], 0)
        await ann.send_json(new(A))
        await self.until(ann, "put")
        for bad in ("1", 0, True, 1.5, 2 ** 60):
            await ann.send_json({**new(B), "n": bad})
            self.assertIn("bad message", (await self.until(ann, "error"))["text"])
        live = live[self.url[3:]]
        for i in range(board.MAX_PAGES + 5):
            live.repeat(f"page{i:08}", 1)
        self.assertEqual(len(live.heard), board.MAX_PAGES)

    async def test_bad_edits_are_refused(self):
        ann, _ = await self.join("Ann")
        for m in (new("../x"), new(A, type="bomb"), new(A, x="1"), new(A, x=float("nan")),
                  {"op": "new", "kind": "card", "id": A}, {"op": "put", "kind": "card", "id": A},
                  {"op": "put", "kind": "card", "id": A, "patch": 7}, [], "x"):
            await ann.send_json(m)
            await self.until(ann, "error")
        self.assertEqual((await self.export())["cards"], [])

    async def test_unknown_keys_and_files(self):
        for path in ("/b/nope", "/b/" + "x" * 22, "/b/..%2F..%2Fetc", self.url + "/img"):
            self.assertEqual((await self.client.get(path)).status, 404, path)

    async def test_saved_to_disk(self):
        ann, _ = await self.join("Ann")
        await ann.send_json(new(A, title="kept"))
        await self.until(ann, "put")
        live = self.app[board.BOARDS][self.url[3:]]
        await live.saver
        self.assertEqual(board.Board(self.url[3:]).state["cards"][A]["title"], "kept")

    async def test_half_an_emoji_is_dropped_and_the_board_still_saves(self):
        ann, _ = await self.join("Zoe\ud83d")
        half, title = "\ud83d", "x" * 119
        await ann.send_json(new(A, title=title + half, text=half + "words"))  # as a page cutting at its limit sends it
        await ann.send_json(new(B, title=title + "\U0001f600"))
        await ann.send_json(new(S, "string", **{"from": A, "to": B, "label": "why" + half}))
        await ann.send_json(new("rrrrrrrr", "area", title=half))
        await ann.send_json({"op": "hand", "hand": "pen"})
        for _ in range(4):
            await self.until(ann, "put")
        await asyncio.wait_for(self.app[board.BOARDS][self.url[3:]].saver, 5)
        kept = board.Board(self.url[3:]).state
        self.assertEqual((kept["cards"][A]["title"], kept["cards"][A]["text"]), (title, "words"))
        self.assertEqual(kept["cards"][B]["title"], title + "\U0001f600")  # a whole one stays
        self.assertEqual((kept["cards"][A]["author"], kept["strings"][S]["label"]), ("Zoe", "why"))
        self.assertEqual((kept["areas"]["rrrrrrrr"]["title"], kept["hands"]), ("", {"Zoe": "pen"}))
        self.assertEqual(len((await self.export())["cards"]), 2)

    async def test_a_save_that_fails_is_reported_and_tried_again(self):
        ann, _ = await self.join("Ann")
        await ann.send_json(new(A, title="kept"))
        await self.until(ann, "put")
        await ann.send_json({"op": "pad", "page": "party", "id": A})
        await self.until(ann, "pad")
        await ann.send_json({"op": "pad-edit", "update": typed("Kept too.")})
        written, fails = board.write, ["party"]  # the pad's file, the first time

        def full(path, state):
            if path.stem in fails:
                fails.remove(path.stem)
                raise OSError(28, "No space left on device", str(path))
            written(path, state)
        with mock.patch.object(board, "write", full), mock.patch("sys.stderr", io.StringIO()) as log:
            self.assertEqual((await self.until(ann, "pads", timeout=8))["pads"][A]["text"], "Kept too.")
        self.assertEqual(log.getvalue(), "A board didn't save: No space left on device\n")
        again = board.Board(self.url[3:])
        self.assertEqual(again.state["cards"][A]["title"], "kept")
        self.assertEqual(str(again.pad(board.PARTY, A).get("pad", type=Text)), "Kept too.")

    async def test_a_daily_copy_is_whole_or_not_there(self):
        live = board.Board(self.url[3:])

        def cut_short(src, dst):
            Path(dst).write_text("{")
            raise OSError(28, "No space left on device")
        with mock.patch.object(board.shutil, "copy2", cut_short), mock.patch("sys.stderr", io.StringIO()):
            self.assertFalse(live.try_save())
        self.assertEqual(live.days(), [])
        self.assertTrue(live.try_save())
        [copy] = (board.DATA / "backups").glob("*")
        self.assertEqual(json.loads(copy.read_text())["name"], "Case")

    async def test_a_board_that_cant_be_saved_doesnt_stop_the_next_at_shutdown(self):
        keys = [self.url[3:], board.create("Another", [])]
        for key in keys:
            live = self.app[board.BOARDS][key] = board.Board(key)
            live.apply(new(A, title="kept"), "Ann")
            live.save_soon()
        written = board.write

        def full(path, state):
            if path.stem == keys[0]:
                raise OSError(28, "No space left on device")
            written(path, state)
        with mock.patch.object(board, "write", full), mock.patch("sys.stderr", io.StringIO()):
            await board.shutdown(self.app)
        self.assertEqual(board.Board(keys[1]).state["cards"][A]["title"], "kept")

    async def test_saved_when_the_server_stops(self):
        ann, _ = await self.join("Ann")
        await ann.send_json(new(A, title="just in time"))
        await self.until(ann, "put")
        self.assertEqual(board.Board(self.url[3:]).state["cards"], {})  # it waits a second for more
        await self.client.close()
        self.assertEqual(board.Board(self.url[3:]).state["cards"][A]["title"], "just in time")

    async def test_only_so_many_backups_are_kept(self):
        key, backups = self.url[3:], board.DATA / "backups"
        backups.mkdir()
        for name in [f"{key}-2020-{m:02}-{d:02}" for m in (1, 2, 3) for d in range(1, 29)] + ["x" * 22 + "-2020-01-01"]:
            (backups / f"{name}.json").write_text("{}")
        live = board.Board(key)
        live.save()
        kept = [day["day"] for day in live.days()]
        self.assertEqual((len(kept), kept[0], kept[-1]), (board.KEEP_BACKUPS, "2020-01-26", board.now()[:10]))
        self.assertTrue((backups / f"{'x' * 22}-2020-01-01.json").exists())  # another board's

    def test_only_the_server_can_read_the_secrets(self):
        key = self.url[3:]
        self.addCleanup(os.umask, os.umask(0))
        for _ in range(2):  # made, then replaced
            board.set_password(key, "correct horse")
            board.issue_link(key, "Ann")
            board.issue_dm_link(key)
            for path in (board.lock_path(key), board.people_path(key), board.dm_path(key)):
                self.assertEqual(path.stat().st_mode & 0o777, 0o600, path.suffix)

    async def test_every_answer_keeps_the_link_private_and_scripts_out(self):
        for path in (self.url, self.url + "/export.json", "/static/board.js", "/b/nope"):
            sent = (await self.client.get(path)).headers
            for rule in ("default-src 'none'", "script-src 'self'", "connect-src 'self'", "frame-ancestors 'none'"):
                self.assertIn(rule, sent["Content-Security-Policy"].split("; "), path)
            self.assertEqual(sent["Referrer-Policy"], "no-referrer", path)
            self.assertEqual(sent["X-Content-Type-Options"], "nosniff", path)
            self.assertEqual(sent["X-Robots-Tag"], "noindex, nofollow", path)
            self.assertEqual(sent["Cache-Control"], "no-cache", path)

    async def test_password_guards_every_route(self):
        key = self.url[3:]
        self.assertEqual((await self.client.get(self.url)).status, 200)
        board.set_password(key, "correct horse")
        page = await self.client.get(self.url)
        self.assertEqual(page.status, 401)
        self.assertEqual((await self.client.get("/static/unlock.js")).status, 200)
        self.assertEqual((await self.client.get("/static/favicon.svg")).status, 200)
        self.assertNotIn("Case", await page.text())
        (board.DATA / "backups").mkdir()
        (board.DATA / "backups" / f"{key}-2026-01-02.json").write_text((board.DATA / f"{key}.json").read_text())
        for path in ("/export.json", "/live", "/days", "/days/2026-01-02"):
            self.assertEqual((await self.client.get(self.url + path)).status, 401, path)
        # Nor is a copy of it a board of its own, with no password.
        self.assertEqual((await self.client.get(f"/b/backups%2F{key}-2026-01-02/export.json")).status, 404)

        bad = await self.client.post(self.url + "/unlock", data={"password": "wrong"})
        self.assertEqual(bad.status, 401)
        again = await self.client.get(self.url + "/unlock")
        self.assertEqual((again.status, again.url.path), (401, self.url))
        good = await self.client.post(self.url + "/unlock", data={"password": "correct horse"},
                                      headers={"X-Forwarded-Proto": "https"}, allow_redirects=False)
        self.assertEqual(good.status, 303)
        cookie = good.cookies["board"]
        self.assertTrue(cookie["secure"] and cookie["httponly"])
        jar = {"Cookie": f"board={cookie.value}"}
        self.assertEqual((await self.client.get(self.url, headers=jar)).status, 200)
        ws = await self.client.ws_connect(self.url + "/live", headers=jar)
        state = await ws.receive_json()
        self.assertFalse({"salt", "hash", "lock"} & set(state))

        board.set_password(key, "something else")
        self.assertEqual((await self.client.get(self.url, headers=jar)).status, 401)
        board.set_password(key, "")
        self.assertEqual((await self.client.get(self.url)).status, 200)

    async def test_the_limit_goes_by_the_address_the_proxy_saw(self):
        board.set_password(self.url[3:], "correct horse")
        got = []
        for i in range(board.MAX_MISSES + 1):  # the visitor's own claim comes first, and changes
            r = await self.client.post(self.url + "/unlock", data={"password": "no"},
                                       headers={"X-Forwarded-For": f"6.6.6.{i}, 1.1.1.1"})
            got.append(r.status)
        self.assertEqual(got, [401] * board.MAX_MISSES + [429])

    async def test_guessing_is_limited(self):
        board.set_password(self.url[3:], "correct horse")
        me, other = {"X-Forwarded-For": "1.1.1.1"}, {"X-Forwarded-For": "2.2.2.2"}
        for _ in range(board.MAX_MISSES):
            r = await self.client.post(self.url + "/unlock", data={"password": "no"}, headers=me)
            self.assertEqual(r.status, 401)
        right = {"password": "correct horse"}
        r = await self.client.post(self.url + "/unlock", data=right, headers=me)
        self.assertEqual(r.status, 429)
        r = await self.client.post(self.url + "/unlock", data=right, headers=other, allow_redirects=False)
        self.assertEqual(r.status, 303)

    async def test_the_limit_goes_by_the_address_the_proxy_adds(self):
        board.set_password(self.url[3:], "correct horse")
        for sent in (("6.6.6.6, 1.1.1.1",), ("6.6.6.6", "1.1.1.1")):  # added to the visitor's line, or as another
            await self.client.post(self.url + "/unlock", data={"password": "no"},
                                   headers=[("X-Forwarded-For", v) for v in sent])
            self.assertEqual([addr for addr, _ in self.app[board.MISSES]], ["1.1.1.1"])
        self.assertEqual(len(self.app[board.MISSES]["1.1.1.1", self.url[3:]]), 2)

    async def test_each_board_counts_its_own_wrong_tries(self):
        other = "/b/" + board.create("Other", [])
        board.set_password(self.url[3:], "correct horse")
        board.set_password(other[3:], "other horse")
        for _ in range(board.MAX_MISSES - 1):
            await self.client.post(self.url + "/unlock", data={"password": "no"})
        r = await self.client.post(other + "/unlock", data={"password": "other horse"}, allow_redirects=False)
        self.assertEqual(r.status, 303)
        got = [(await self.client.post(self.url + "/unlock", data={"password": "no"})).status for _ in range(2)]
        self.assertEqual(got, [401, 429])

    async def test_only_so_many_guessers_are_remembered(self):
        board.set_password(self.url[3:], "correct horse")
        with mock.patch.object(board, "MAX_GUESSERS", 3):
            for i in (1, 2, 3, 1, 4, 5):  # 1 tried again, so 2 and 3 are the oldest
                await self.client.post(self.url + "/unlock", data={"password": "no"}, headers={"X-Forwarded-For": f"1.1.1.{i}"})
        self.assertEqual([addr for addr, _ in self.app[board.MISSES]], ["1.1.1.1", "1.1.1.4", "1.1.1.5"])

    async def test_slow_forms_count_toward_the_limit(self):
        board.set_password(self.url[3:], "correct horse")
        sent = asyncio.Event()

        async def form():
            yield b"password="
            await sent.wait()
            yield b"no"

        tries = [asyncio.create_task(self.client.post(self.url + "/unlock", data=form(), headers={
            "Content-Type": "application/x-www-form-urlencoded"})) for _ in range(board.MAX_MISSES + 5)]
        await asyncio.sleep(0.3)  # all of them are waiting on their forms
        sent.set()
        got = sorted(r.status for r in await asyncio.gather(*tries))
        self.assertEqual(got, [401] * board.MAX_MISSES + [429] * 5)

    async def test_colors_follow_the_author_until_changed(self):
        live = board.Board(self.url[3:])
        live.state["colors"] = {"Ann": "green"}
        live.apply(new(A), "Ann")
        live.apply(new(B), "Guest")
        live.apply(new(S, "string", **{"from": A, "to": B}), "Ann")
        out = live.export()
        self.assertEqual([c["color"] for c in out["cards"]], ["green", board.NO_COLOR])
        self.assertEqual(out["strings"][0]["color"], "green")
        live.apply({"op": "put", "kind": "string", "id": S, "patch": {"color": "blue"}}, "Guest")
        self.assertEqual(live.export()["strings"][0]["color"], "blue")
        self.assertEqual(live.export()["strings"][0]["author"], "Ann")
        with self.assertRaises(ValueError):
            live.apply({"op": "put", "kind": "card", "id": A, "patch": {"color": "url(x)"}}, "Ann")

    async def test_each_player_has_a_handwriting(self):
        ann, state = await self.join("Ann")
        bob, _ = await self.join("Bob")
        self.assertEqual(state["hands"], {})
        await ann.send_json({"op": "hand", "hand": "marker"})
        got = await self.until(bob, "hand")
        self.assertEqual((got["name"], got["hand"]), ("Ann", "marker"))
        _, state = await self.join("Cat")
        self.assertEqual(state["hands"], {"Ann": "marker"})
        for bad in ("url(x)", None, ["marker"]):
            await bob.send_json({"op": "hand", "hand": bad})
            self.assertIn("handwriting", (await self.until(bob, "error"))["text"])
        await ann.send_json({"op": "hand", "hand": ""})
        await self.until(bob, "hand")
        live = self.app[board.BOARDS][self.url[3:]]
        self.assertEqual(live.state["hands"], {})
        for i in range(board.MAX_HANDS):
            live.apply({"op": "hand", "hand": "pen"}, f"Guest {i}")
        live.apply({"op": "hand", "hand": "book"}, "Guest 0")
        with self.assertRaises(ValueError):
            live.apply({"op": "hand", "hand": "pen"}, "One more")

    async def test_fonts_are_served(self):
        for name in board.HANDS:
            r = await self.client.get(f"/static/fonts/{name}.woff2")
            self.assertEqual((r.status, r.headers["Content-Type"]), (200, "font/woff2"))
            self.assertEqual((await r.read())[:4], b"wOF2")
        self.assertEqual((await self.client.get("/static/fonts/OFL.woff2")).status, 404)

    async def test_a_personal_link_leaves_a_cookie_and_a_new_one_replaces_it(self):
        key = self.url[3:]
        first = board.issue_link(key, "Ann")
        r = await self.client.get(first, allow_redirects=False)
        self.assertEqual((r.status, r.headers["Location"]), (303, self.url))
        self.assertIn("HttpOnly", r.headers["Set-Cookie"])
        self.assertIn(f"Path={self.url}", r.headers["Set-Cookie"])
        self.assertEqual(board.holder(key, first.rsplit("/", 1)[-1]), "Ann")
        board.issue_link(key, "Ann")
        self.assertEqual((await self.client.get(first, allow_redirects=False)).status, 404)
        self.assertEqual(board.holder(key, first.rsplit("/", 1)[-1]), "")
        self.assertNotIn("Ann", (await self.client.get(self.url + "/export.json")).headers.get("Set-Cookie", ""))

    def test_links_end_and_keys_start_with_a_letter_or_digit(self):
        # About 1 in 32 random tokens would end in - or _, and lose it when made clickable.
        key = self.url[3:]
        for _ in range(200):
            for link in (board.issue_link(key, "Ann"), board.issue_dm_link(key), board.link_token(16)):
                self.assertTrue(link[-1].isalnum(), link)
            self.assertTrue(link[0].isalnum(), link)  # a key starting with - looks like an option

    async def test_a_personal_link_settles_your_name(self):
        link = board.issue_link(self.url[3:], "Ann")
        ann, state = await self.join("Bob", link)
        self.assertEqual(state["you"], "Ann")
        await ann.send_json(new(A, title="Mine"))
        self.assertEqual((await self.until(ann, "put"))["item"]["author"], "Ann")
        _, state = await self.join("Ann")
        self.assertEqual(state["you"], "")

    async def test_the_party_pad_is_shared_as_you_type(self):
        ann, _ = await self.join("Ann")
        bob, _ = await self.join("Bob")
        await ann.send_json(new(A, title="The letter"))
        await self.until(bob, "put")
        for ws in (ann, bob):
            await ws.send_json({"op": "pad", "page": "party", "id": A})
            self.assertEqual(words((await self.until(ws, "pad"))["update"]), "")
        edit = typed("Signed by Kolyan.")
        await ann.send_json({"op": "pad-edit", "update": edit})
        got = await self.until(bob, "pad-edit")
        self.assertEqual((got["page"], got["id"], words(got["update"])), ("party", A, "Signed by Kolyan."))
        await bob.send_json({"op": "pad-aware", "update": base64.b64encode(b"cursor").decode()})
        self.assertEqual((await self.until(ann, "pad-aware"))["update"], base64.b64encode(b"cursor").decode())
        news = await self.until(bob, "pads")
        self.assertEqual(news["pads"][A]["text"], "Signed by Kolyan.")
        self.assertEqual(news["pads"][A]["by"], "Ann")
        self.assertEqual((await self.export())["cards"][0]["pad"], "Signed by Kolyan.")
        # Someone who opens it later gets it all, and so does the next server.
        cat, _ = await self.join("Cat")
        await cat.send_json({"op": "pad", "page": "party", "id": A})
        self.assertEqual(words((await self.until(cat, "pad"))["update"]), "Signed by Kolyan.")
        again = board.Board(self.url[3:])
        self.assertEqual(str(again.pad(board.PARTY, A).get("pad", type=Text)), "Signed by Kolyan.")

    async def test_a_removed_cards_pad_goes_once_it_cannot_come_back(self):
        key = self.url[3:]
        live = board.Board(key)
        live.save_soon = lambda: None
        for id_, on in ((A, ""), (B, A), ("cccccccc", "")):
            live.apply(new(id_, on=on), "Ann")
            live._merge((board.PARTY, id_), base64.b64decode(typed(f"On {id_}.")), "Ann")
        gone = {"op": "del", "kind": "card", "id": A}
        live.apply(gone, "Ann")
        live.save()
        live.apply({**gone, "op": "restore"}, "Ann")  # undone while the server still can: nothing lost
        self.assertEqual({c["id"]: c["pad"] for c in live.export()["cards"]}, {i: f"On {i}." for i in (A, B, "cccccccc")})
        live.apply(gone, "Ann")
        live.save()
        live = board.Board(key)
        self.assertEqual({i: p["text"] for i, p in live.state["pads"].items()}, {"cccccccc": "On cccccccc."})
        self.assertEqual(str(live.pad(board.PARTY, A).get("pad", type=Text)), f"On {A}.")

    async def test_signed_words_keep_their_writer_and_read_as_plain_text(self):
        ann, _ = await self.join("Ann")
        await ann.send_json(new(A))
        await self.until(ann, "put")
        await ann.send_json({"op": "pad", "page": "party", "id": A})
        await self.until(ann, "pad")
        doc = Doc()
        pad = doc.get("pad", type=Text)
        pad.insert(0, "Ann's line. ", {"by": "Ann"})
        pad.insert(len(pad), "Bob's line.", {"by": "Bob"})
        await ann.send_json({"op": "pad-edit", "update": base64.b64encode(doc.get_update()).decode()})
        self.assertEqual((await self.until(ann, "pads"))["pads"][A]["text"], "Ann's line. Bob's line.")  # sent once saved
        live = self.app[board.BOARDS][self.url[3:]]
        self.assertEqual(live.pad(board.PARTY, A).get("pad", type=Text).diff(),
                         [("Ann's line. ", {"by": "Ann"}), ("Bob's line.", {"by": "Bob"})])
        for out in (await self.export(), board.Board(self.url[3:]).export()):  # the page's, and the command line's
            card = out["cards"][0]
            self.assertEqual(card["pad"], "Ann's line. Bob's line.")
            self.assertEqual(card["pad_by"], [{"by": "Ann", "text": "Ann's line. "}, {"by": "Bob", "text": "Bob's line."}])
            self.assertTrue(card["pad_updated"] >= card["updated"])

    async def test_what_you_wrote_offline_merges_when_you_come_back(self):
        ann, _ = await self.join("Ann")
        bob, _ = await self.join("Bob")
        await ann.send_json(new(A))
        await self.until(bob, "put")
        await bob.send_json({"op": "pad", "page": "party", "id": A})
        await self.until(bob, "pad")
        await ann.send_json({"op": "pad", "page": "party", "id": A, "update": typed("Written away.")})
        self.assertEqual(words((await self.until(ann, "pad"))["update"]), "Written away.")
        self.assertEqual(words((await self.until(bob, "pad-edit"))["update"]), "Written away.")

    async def test_words_that_no_longer_fit_when_you_come_back(self):
        ann, _ = await self.join("Ann")
        bob, _ = await self.join("Bob")
        await ann.send_json(new(A))
        await self.until(bob, "put")
        await bob.send_json({"op": "pad", "page": "party", "id": A, "update": typed("b" * (board.PAD_LIMIT - 5))})
        await self.until(bob, "pad")
        await ann.send_json({"op": "pad", "page": "party", "id": A, "update": typed("Written away.")})
        # Told so, and shown what's there, to make room.
        got = await self.until(ann, "pad")
        self.assertEqual(words(got["update"]), "b" * (board.PAD_LIMIT - 5))
        error = await self.until(ann, "error")
        self.assertEqual((error["text"], error["page"], error["id"]), ("that pad is full", "party", A))
        await bob.send_json({"op": "pad-edit", "update": typed("!")})
        self.assertEqual(words((await self.until(ann, "pad-edit"))["update"]), "!")
        await ann.send_json({"op": "pad-edit", "update": typed("Written away.")})
        error = await self.until(ann, "error")
        self.assertEqual((error["page"], error["id"]), ("party", A))

    async def test_your_own_pad_needs_your_link_and_reaches_only_you(self):
        key = self.url[3:]
        ann_link, bob_link = board.issue_link(key, "Ann"), board.issue_link(key, "Bob")
        ann, _ = await self.join("Ann", ann_link)
        ann2, _ = await self.join("Ann", ann_link)  # her phone
        bob, _ = await self.join("Bob", bob_link)
        guest, _ = await self.join("Ann")  # says she's Ann, without the link
        await ann.send_json(new(A))
        await self.until(guest, "put")
        await guest.send_json({"op": "pad", "page": "mine", "id": A})
        self.assertIn("personal link", (await self.until(guest, "error"))["text"])
        for ws in (ann, ann2, bob):
            await ws.send_json({"op": "pad", "page": "mine", "id": A})
            await self.until(ws, "pad")
        await ann.send_json({"op": "pad-edit", "update": typed("Ireena is the one.")})
        got = await self.until(ann2, "pad-edit")
        self.assertEqual((got["page"], words(got["update"])), ("mine", "Ireena is the one."))
        await bob.send_json({"op": "pad-edit", "update": typed("Bob's own.")})
        await bob.send_json({"op": "ping", "x": 0, "y": 0})
        for ws in (ann, ann2, guest):  # everything they got before the ping
            while (msg := await ws.receive_json(timeout=2))["ev"] != "ping":
                self.assertNotIn(msg["ev"], ("pad-edit", "pad-aware"))
        live = self.app[board.BOARDS][key]
        self.assertNotIn(A, live.state["pads"])
        live.save()
        self.assertNotIn("Ireena", (board.DATA / f"{key}.json").read_text())
        self.assertNotIn("Ireena", json.dumps(await self.export()))
        await ann.send_json({"op": "pad-list"})
        self.assertEqual((await self.until(ann, "pad-list"))["pages"], {A: "Ireena is the one."})
        await guest.send_json({"op": "pad-list"})
        self.assertIn("personal link", (await self.until(guest, "error"))["text"])
        again = board.Board(key)
        self.assertEqual(again.own_pages("Bob"), {A: "Bob's own."})
        self.assertEqual(str(again.pad("Ann", A).get("pad", type=Text)), "Ireena is the one.")
        self.assertEqual(str(again.pad("Bob", A).get("pad", type=Text)), "Bob's own.")

    async def test_the_dm_link_reads_every_players_own_pad_and_writes_on_none(self):
        key = self.url[3:]
        ann_link = board.issue_link(key, "Ann")
        board.issue_link(key, "Bob")
        dm_link = board.issue_dm_link(key)
        r = await self.client.get(dm_link, allow_redirects=False)
        self.assertEqual((r.status, r.headers["Location"]), (303, self.url))
        self.assertIn("dm=", r.headers["Set-Cookie"])
        self.client.session.cookie_jar.clear()  # each below says which links it holds
        ann, state = await self.join("Ann", ann_link)
        self.assertNotIn("players", state)
        dm, state = await self.join("Dee", dm=dm_link)
        self.assertEqual((state["you"], state["players"]), ("", ["Ann", "Bob"]))
        mixed, state = await self.join("Bob", board.issue_link(key, "Bob"), dm=dm_link)  # a DM who also plays
        self.assertEqual((state["you"], state["players"]), ("Bob", ["Ann"]))
        await ann.send_json(new(A))
        await self.until(dm, "put")
        await ann.send_json({"op": "pad", "page": "mine", "id": A})
        await self.until(ann, "pad")
        await dm.send_json({"op": "pad-peek", "player": "Ann", "id": A})
        self.assertEqual((await self.until(dm, "pad-peek"))["text"], "")
        await ann.send_json({"op": "pad-edit", "update": typed("Ireena is the one.")})
        got = await self.until(dm, "pad-peek")
        self.assertEqual((got["player"], got["id"], got["text"]), ("Ann", A, "Ireena is the one."))
        await dm.send_json({"op": "pad-edit", "update": typed("DM was here.")})  # with her page open: dropped
        await dm.send_json({"op": "pad-list", "player": "Ann"})
        self.assertEqual((await self.until(dm, "pad-list"))["pages"], {A: "Ireena is the one."})
        # Nobody else can, the DM can't write there, and only players with links have pads to read.
        for ws, op in ((ann, {"op": "pad-peek", "player": "Bob", "id": A}), (ann, {"op": "pad-list", "player": "Bob"}),
                       (dm, {"op": "pad-peek", "player": "Zed", "id": A}),
                       (dm, {"op": "pad", "page": "mine", "id": A})):
            await ws.send_json(op)
            self.assertIn("error", (await self.until(ws, "error"))["ev"])
        await dm.send_json({"op": "pad-peek", "id": ""})
        await ann.send_json({"op": "pad-edit", "update": typed(" More.")})
        await ann.send_json({"op": "ping", "x": 0, "y": 0})
        while (msg := await dm.receive_json(timeout=2))["ev"] != "ping":
            self.assertNotEqual(msg["ev"], "pad-peek")  # stopped reading, so not told
        self.assertNotIn("DM was here", str(self.app[board.BOARDS][key].pad("Ann", A).get("pad", type=Text)))
        board.issue_dm_link(key)
        self.assertEqual((await self.client.get(dm_link, allow_redirects=False)).status, 404)
        self.assertFalse(board.is_dm(key, dm_link.rsplit("/", 1)[-1]))

    async def test_a_pad_has_a_limit_and_refuses_nonsense(self):
        ann, _ = await self.join("Ann")
        await ann.send_json(new(A))
        await self.until(ann, "put")
        await ann.send_json({"op": "pad", "page": "party", "id": B})
        self.assertIn("isn't on the board", (await self.until(ann, "error"))["text"])
        await ann.send_json({"op": "pad", "page": "party", "id": A})
        first = (await self.until(ann, "pad"))["update"]
        for bad in ("not base64!", 7, base64.b64encode(b"\x01\x02").decode()):
            await ann.send_json({"op": "pad-edit", "update": bad})
            self.assertIn("bad pad edit", (await self.until(ann, "error"))["text"])
        await ann.send_json({"op": "pad-edit", "update": typed("x" * (board.PAD_LIMIT + 1), first)})
        self.assertIn("full", (await self.until(ann, "error"))["text"])
        live = self.app[board.BOARDS][self.url[3:]]
        self.assertEqual(str(live.pad(board.PARTY, A).get("pad", type=Text)), "")

    async def test_words_built_on_refused_ones_cannot_pass_the_limit_behind_them(self):
        ann, _ = await self.join("Ann")
        await ann.send_json(new(A))
        await ann.send_json({"op": "pad", "page": "party", "id": A})
        await self.until(ann, "pad")
        doc, updates = Doc(), []
        pad = doc.get("pad", type=Text)
        for some in ("a" * 10, "b" * 9000, "c" * 11000):
            before = doc.get_state()
            pad += some
            updates.append(base64.b64encode(doc.get_update(before)).decode())
        live = self.app[board.BOARDS][self.url[3:]]
        for update in (updates[1], updates[2], updates[0]):
            await ann.send_json({"op": "pad-edit", "update": update})
        await self.until(ann, "pads")
        self.assertLessEqual(len(str(live.pad(board.PARTY, A).get("pad", type=Text))), board.PAD_LIMIT)
        whole = base64.b64encode(doc.get_update()).decode()
        await ann.send_json({"op": "pad-edit", "update": whole})
        self.assertIn("full", (await self.until(ann, "error"))["text"])
        del pad[0:1000]
        await ann.send_json({"op": "pad", "page": "party", "id": A, "update": base64.b64encode(doc.get_update()).decode()})
        self.assertEqual(words((await self.until(ann, "pad"))["update"]), str(pad))


if __name__ == "__main__":
    unittest.main()
