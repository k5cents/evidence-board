"""Run with: .venv/bin/python -m unittest discover tests"""
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent.parent))
import board
from aiohttp.test_utils import AioHTTPTestCase

A, B, S = "aaaaaaaa", "bbbbbbbb", "ssssssss"


def new(id_, kind="card", **patch):
    return {"op": "new", "kind": kind, "id": id_, "patch": patch}


class BoardTest(AioHTTPTestCase):
    async def get_application(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        board.DATA = Path(self.tmp.name)
        self.url = "/b/" + board.create("Case", ["Ann"])
        return board.make_app()

    async def join(self, name):
        ws = await self.client.ws_connect(self.url + "/live")
        state = await ws.receive_json()
        self.assertEqual(state["ev"], "state")
        await ws.send_json({"op": "who", "name": name})
        while (await ws.receive_json())["ev"] != "here":
            pass
        return ws, state

    async def until(self, ws, ev):
        while True:
            msg = await ws.receive_json(timeout=2)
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
        self.assertEqual(live.apply(new(S, "string", **{"from": N, "to": B}), "Bob"), [])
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

    async def test_open_questions(self):
        live = board.Board(self.url[3:])
        live.apply(new(A), "Ann")
        del live.state["cards"][A]["question"]  # a board from before questions
        self.assertIs(live.export()["cards"][0]["question"], False)
        live.apply({"op": "put", "kind": "card", "id": A, "patch": {"question": True}}, "Bob")
        self.assertIs(live.export()["cards"][0]["question"], True)
        with self.assertRaises(ValueError):
            live.apply({"op": "put", "kind": "card", "id": A, "patch": {"question": "yes"}}, "Ann")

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

    async def test_bad_edits_are_refused(self):
        ann, _ = await self.join("Ann")
        for m in (new("../x"), new(A, type="bomb"), new(A, x="1"), new(A, x=float("nan")),
                  {"op": "new", "kind": "card", "id": A}, [], "x"):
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

    async def test_password_guards_every_route(self):
        key = self.url[3:]
        self.assertEqual((await self.client.get(self.url)).status, 200)
        board.set_password(key, "correct horse")
        page = await self.client.get(self.url)
        self.assertEqual(page.status, 401)
        self.assertEqual((await self.client.get("/static/unlock.js")).status, 200)
        self.assertNotIn("Case", await page.text())
        (board.DATA / "backups").mkdir()
        (board.DATA / "backups" / f"{key}-2026-01-02.json").write_text('{"name": "Case"}')
        for path in ("/export.json", "/live", "/days", "/days/2026-01-02"):
            self.assertEqual((await self.client.get(self.url + path)).status, 401, path)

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


if __name__ == "__main__":
    unittest.main()
