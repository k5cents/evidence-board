"""Shared evidence board: cards and red string, live over WebSocket.

A board is one JSON file named after its secret key. Anyone with the link
/b/<key> can edit, unless the board also has a password. There are no accounts,
but each player can have a personal link to the pages only they can read.

    python board.py new "Case name" --people Ann:red,Bob:blue
    python board.py link Name [key]
    python board.py link --dm [key]
    python board.py password [key]
    python board.py export [key]
    python board.py serve
"""
import argparse
import asyncio
import base64
import getpass
import hashlib
import hmac
import json
import os
import re
import secrets
import shutil
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

from aiohttp import WSMsgType, web
from pycrdt import Doc, Text

DATA = Path(os.environ.get("BOARD_DATA", "data"))
WEB = Path(__file__).parent / "web"
KEY = re.compile(r"[A-Za-z0-9_-]{16,40}")
ID = re.compile(r"[a-z0-9]{6,24}")
DAY = re.compile(r"\d{4}-\d\d-\d\d")
TYPES = ("note", "person", "group", "place", "clue", "question", "theory")
COLORS = ("red", "blue", "green", "yellow", "purple", "white")
HANDS = ("draft", "quick", "pen", "script", "slant", "marker", "machine", "book")  # web/fonts
STAMPS = ("confirmed", "ruled out", "dead", "answered")
NO_COLOR = "yellow"  # for names the board has no color for
LIMITS = {"card": 1000, "string": 3000, "area": 100}
MAX_HANDS = 100  # names with a handwriting of their own
MAX_MOVES = 500  # cards in one message
MAX_PAGES = 1000  # open pages whose last edit is remembered
KEEP_BACKUPS = 60
STALL = 60  # seconds a page has to take in what it's sent: enough to load a big board on a poor connection
PAD_LIMIT = 20000  # characters on one card's pad
PARTY = ""  # whose pad: the party's, or a player's name
CSP = (
    "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
    "connect-src 'self'; font-src 'self'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'"
)
LINE = web.ResponseKey("line", asyncio.Transport)  # a websocket's connection, to cut it with


def now():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


class Full(ValueError):
    """A pad edit refused for want of room. The page is told which pad, so it can keep the words."""
    def __init__(self, whose, id_):
        super().__init__("that pad is full")
        self.pad = {"page": "party" if whose == PARTY else "mine", "id": id_}


def text(limit):
    def check(v):
        if not isinstance(v, str):
            raise ValueError("expected text")
        # A page can cut an emoji in two at its limit, and half of one can't be saved.
        return v[:limit].encode("utf-8", "ignore").decode()
    return check


def coord(v):
    if isinstance(v, bool) or not isinstance(v, (int, float)) or not abs(v) <= 100_000:
        raise ValueError("bad coordinate")
    return round(v)


def size(v):
    if coord(v) < 40:
        raise ValueError("too small")
    return coord(v)


def flag(v):
    if not isinstance(v, bool):
        raise ValueError("expected true or false")
    return v


def matches(rx):
    def check(v):
        if not isinstance(v, str) or not rx.fullmatch(v):
            raise ValueError("bad reference")
        return v
    return check


def tape(v):
    """What a note is taped under: another card's id, or nothing."""
    return v if v == "" else matches(ID)(v)


def card_type(v):
    if v not in TYPES:
        raise ValueError("unknown card type")
    return v


def color(v):
    if v not in ("", *COLORS):
        raise ValueError("unknown color")
    return v


def hand(v):
    if v not in ("", *HANDS):
        raise ValueError("unknown handwriting")
    return v


def stamp(v):
    if v not in ("", *STAMPS):
        raise ValueError("unknown stamp")
    return v


class Untied(ValueError):
    """A string the board won't take. The page that tied it has drawn it already, so it must come down there."""


FIELDS = {
    "card": {"type": card_type, "title": text(120), "text": text(4000),
             "x": coord, "y": coord, "color": color, "stamp": stamp, "important": flag, "on": tape},
    "string": {"from": matches(ID), "to": matches(ID), "label": text(120), "hunch": flag, "color": color},
    "area": {"title": text(120), "x": coord, "y": coord, "w": size, "h": size, "color": color},
}
DEFAULTS = {  # an empty color means the author's own
    "card": {"type": "note", "title": "", "text": "", "x": 0, "y": 0, "color": "", "stamp": "",
             "important": False, "on": ""},
    "string": {"label": "", "hunch": False, "color": ""},
    "area": {"title": "", "x": 0, "y": 0, "w": 500, "h": 350, "color": ""},
}


class Board:
    def __init__(self, key):
        self.key = key
        self.path = DATA / f"{key}.json"
        self.state = json.loads(self.path.read_text())
        self.state.setdefault("areas", {})  # boards from before areas
        self.state.setdefault("hands", {})  # name -> handwriting, for those who chose one
        self.state.setdefault("pads", {})  # card id -> the party pad's words, for search, recap and export
        # What was removed before now can't be undone any more. The pads' own files still have the words.
        self.state["pads"] = {i: p for i, p in self.state["pads"].items() if i in self.state["cards"]}
        self.clients = {}  # websocket -> display name
        self.verified = {}  # websocket -> the name its personal link proves
        self.reading = {}  # websocket -> (whose, card id) of the pad it has open
        self.dms = set()   # websockets holding the DM's link, who can read every player's own pad
        self.peeking = {}  # DM websocket -> (player, card id) of the player's page it's reading
        self.docs = {}     # (whose, card id) -> pycrdt Doc
        self.pad_files = {}  # whose -> {card id: saved update}
        self.pad_dirty = set()  # (whose, card id) not saved yet
        self.pad_news = set()   # card ids whose party pad changed since everyone was told
        self.writing = {}  # websocket -> id of the card being written on
        self.heard = {}    # an open page's own id -> the number of the last edit taken from it
        self.trash = {}    # id -> (kind, the card or string, strings cut with it, notes taped under it), for undo
        self.saver = None
        self.sending = set()  # messages on their way out, kept here because asyncio wouldn't
        if self._ask():
            self.save()

    def _ask(self):
        """Open questions were once a mark any card could carry; now a question is a card of its own.
        A marked note or clue becomes one; any other card just loses the mark. True if anything changed."""
        marked = [c for c in self.state["cards"].values() if "question" in c]
        for c in marked:
            if c.pop("question") and c["type"] in ("note", "clue"):
                c["type"] = "question"
        return bool(marked)

    def items(self, kind):
        return self.state[kind + "s"]

    def repeat(self, page, n):
        """Whether this page's edit was taken in already, over a connection that died before saying so.
        If not it counts as taken from here on. Pages from before edits had numbers send none."""
        if n is None:
            return False
        if type(n) is not int or not 0 < n < 2 ** 53 or not ID.fullmatch(page):
            raise ValueError("bad message")
        last = self.heard.pop(page, 0)
        self.heard[page] = max(n, last)
        while len(self.heard) > MAX_PAGES:
            del self.heard[next(iter(self.heard))]
        return n <= last

    async def ack(self, ws, n):
        if n is not None:
            try:
                await ws.send_json({"ev": "ack", "n": n})
            except (ConnectionError, RuntimeError):
                pass  # gone, but there may be more from it to read

    def apply(self, msg, who):
        """Apply one edit and return the events to broadcast."""
        op, kind, id_ = msg.get("op"), msg.get("kind"), msg.get("id")
        if op == "move":
            return self._move(msg)
        if op == "hand":
            return self._hand(hand(msg.get("hand")), who)
        if kind not in FIELDS:
            raise ValueError("unknown kind")
        matches(ID)(id_)
        items = self.items(kind)
        if op == "new":
            return self._new(items, kind, id_, msg, who)
        if op == "put":
            patch = self._clean(kind, msg)
            if id_ not in items:
                return []  # somebody else removed it first
            if kind == "string":
                patch.pop("from", None)
                patch.pop("to", None)
            if patch.get("on"):
                self._check_tape(id_, patch["on"])
            items[id_].update(patch)
            # Tidying the layout is not a change of mind, so it is not stamped.
            if set(patch) - {"x", "y"}:
                items[id_].update(updated=now(), updated_by=who)
            return [{"ev": "put", "kind": kind, "item": items[id_]}]
        if op == "del":
            return self._delete(items, kind, id_)
        if op == "restore" and self.trash.get(id_, ("",))[0] == kind:
            return self._restore(id_)
        if op == "restore" and not self._around(id_):
            raise ValueError("the board no longer has that to bring back")  # it restarted since, most likely
        return []

    def _hand(self, style, who):
        hands = self.state["hands"]
        if style and who not in hands and len(hands) >= MAX_HANDS:
            raise ValueError("too many names have their own handwriting")
        hands.pop(who, None)
        if style:
            hands[who] = style
        return [{"ev": "hand", "name": who, "hand": style}]

    def _move(self, msg):
        """Move many things at once. Like any move, it doesn't count as a change."""
        moves = msg.get("items")
        if not isinstance(moves, list) or len(moves) > MAX_MOVES:
            raise ValueError("bad move")
        clean = []
        for move in moves:
            kind, id_, x, y = move
            if kind not in FIELDS or "x" not in FIELDS[kind]:
                raise ValueError("bad move")
            clean.append([kind, matches(ID)(id_), coord(x), coord(y)])
        clean = [m for m in clean if m[1] in self.items(m[0])]
        for kind, id_, x, y in clean:
            self.items(kind)[id_].update(x=x, y=y)
        return [{"ev": "move", "items": clean}] if clean else []

    def _clean(self, kind, msg):
        patch = msg.get("patch")
        if not isinstance(patch, dict):
            raise ValueError("missing patch")
        return {k: FIELDS[kind][k](v) for k, v in patch.items() if k in FIELDS[kind]}

    def _new(self, items, kind, id_, msg, who):
        if id_ in items:
            return []
        if len(items) >= LIMITS[kind]:
            raise ValueError("the board is full")
        item = {"id": id_, **DEFAULTS[kind], **self._clean(kind, msg)}
        if kind == "string":
            a, b = item.get("from"), item.get("to")
            if a == b or not self._can_tie(a, b):
                raise Untied("those two are tied already, or can't be now")
        if item.get("on"):
            self._check_tape(id_, item["on"])
        item.update(author=who, created=now(), updated=now(), updated_by=who)
        items[id_] = item
        return [{"ev": "put", "kind": kind, "item": item}]

    def taped(self, id_):
        """The notes taped under a card, top to bottom."""
        return sorted((c for c in self.state["cards"].values() if c.get("on") == id_), key=lambda c: c["created"])

    def _check_tape(self, id_, under):
        """A note tapes under a card of its own, one level deep. A taped note has no pin, so no string."""
        cards = self.state["cards"]
        if under == id_ or under not in cards or cards[under].get("on"):
            raise ValueError("a note can only be taped under a card")
        if id_ in cards and (self.taped(id_) or any(id_ in (s["from"], s["to"]) for s in self.state["strings"].values())):
            raise ValueError("a card with notes or string can't be taped under another")

    def _can_tie(self, a, b):
        cards = self.state["cards"]
        if a in cards and b in cards and (cards[a].get("on") or cards[b].get("on")):
            return False
        return a in cards and b in cards and not any(
            {s["from"], s["to"]} == {a, b} for s in self.state["strings"].values())

    def _around(self, id_):
        """Whether something is on the board, or removed but still there to bring back, by itself or with its card."""
        return id_ in self.trash or any(id_ in self.items(kind) for kind in FIELDS) or any(
            id_ == x["id"] for _, _, strings, notes in self.trash.values() for x in strings + notes)

    def _restore(self, id_):
        kind, item, strings, notes = self.trash.pop(id_)
        events = []
        if kind == "string":
            strings = [item]
        else:
            if item.get("on") and (item["on"] not in self.state["cards"] or self.state["cards"][item["on"]].get("on")):
                item["on"] = ""  # what it was taped under is gone, or taped under another now
            self.items(kind)[id_] = item
            events.append({"ev": "put", "kind": kind, "item": item})
        for n in notes:
            if n["id"] not in self.state["cards"]:
                self.state["cards"][n["id"]] = n
                events.append({"ev": "put", "kind": "card", "item": n})
        for s in strings:
            if self._can_tie(s["from"], s["to"]):
                self.state["strings"][s["id"]] = s
                events.append({"ev": "put", "kind": "string", "item": s})
            elif gone := [i for i in (s["from"], s["to"]) if i not in self.state["cards"] and i in self.trash]:
                self.trash[gone[0]][2].append(s)  # it comes back with that card instead
        return events

    def _delete(self, items, kind, id_):
        item = items.pop(id_, None)
        if not item:
            return []
        events, cut, notes = [{"ev": "del", "kind": kind, "id": id_}], [], []
        if kind == "card":
            # Notes taped under a card go with it, and come back with it.
            notes = self.taped(id_)
            for n in notes:
                del items[n["id"]]
                events.append({"ev": "del", "kind": "card", "id": n["id"]})
            strings = self.state["strings"]
            cut = [s for s in strings.values() if id_ in (s["from"], s["to"])]
            for s in cut:
                del strings[s["id"]]
                events.append({"ev": "del", "kind": "string", "id": s["id"]})
        self.trash[id_] = (kind, item, cut, notes)
        while len(self.trash) > 2 * LIMITS["card"]:
            del self.trash[next(iter(self.trash))]
        return events

    def save(self):
        today = DATA / "backups" / f"{self.key}-{now()[:10]}.json"
        if not today.exists():
            today.parent.mkdir(exist_ok=True)
            shutil.copy2(self.path, part := today.with_suffix(".tmp"))
            part.replace(today)  # whole or not at all: a day's copy is only made once
            for old in sorted(today.parent.glob(f"{self.key}-*.json"))[:-KEEP_BACKUPS]:
                old.unlink()
        write(self.path, self.state)
        touched = {whose for whose, _ in self.pad_dirty}
        for whose, id_ in self.pad_dirty:
            self.pad_files[whose][id_] = base64.b64encode(self.docs[(whose, id_)].get_update()).decode()
        for whose in touched:
            path = self.pad_path(whose)
            path.parent.mkdir(parents=True, exist_ok=True)
            write(path, self.pad_files[whose])
        self.pad_dirty.clear()

    def days(self):
        """The saved copies, oldest first: each is the board as that day's first edit found it."""
        found = []
        for path in sorted((DATA / "backups").glob(f"{self.key}-*.json")):
            day = path.stem[len(self.key) + 1:]
            if DAY.fullmatch(day):
                # Copying kept the file's time, which is when the board was last saved before then.
                at = datetime.fromtimestamp(path.stat().st_mtime, timezone.utc)
                found.append({"day": day, "at": at.isoformat(timespec="seconds")})
        return found

    def try_save(self):
        try:
            self.save()
        except Exception as err:
            # Not the whole error: it can hold the board's key, or its words.
            print(f"A board didn't save: {getattr(err, 'strerror', None) or type(err).__name__}", file=sys.stderr, flush=True)
            return False
        return True

    def save_soon(self):
        async def later():
            wait = 1
            await asyncio.sleep(wait)
            while not self.try_save():
                wait = min(wait * 2, 30)
                await asyncio.sleep(wait)
            self.saver = None
            if self.pad_news:
                news = {id_: self.state["pads"][id_] for id_ in self.pad_news if id_ in self.state["pads"]}
                self.pad_news.clear()
                await self.send({"ev": "pads", "pads": news})
        if self.saver is None:
            self.saver = asyncio.create_task(later())

    async def send(self, event, skip=None):
        self._tell([ws for ws in self.clients if ws is not skip], event)

    def _tell(self, sockets, event):
        """Send to each on its own, so a slow page holds nobody up. One that can't keep up is cut off
        rather than left out: it notices, comes back and gets the board afresh."""
        words = json.dumps(event)  # now, before anything in it changes

        async def tell(ws):
            try:
                await asyncio.wait_for(ws.send_str(words), STALL)
            except (ConnectionError, RuntimeError, asyncio.TimeoutError):
                ws[LINE].abort()
        for ws in sockets:
            task = asyncio.create_task(tell(ws))
            self.sending.add(task)
            task.add_done_callback(self.sending.discard)

    async def send_people(self):
        await self.send({"ev": "here", "names": sorted({n for n in self.clients.values() if n})})

    async def send_writing(self):
        cards = {}
        for ws, id_ in self.writing.items():
            if name := self.clients.get(ws):
                cards.setdefault(id_, []).append(name)
        await self.send({"ev": "writing", "cards": cards})

    async def signal(self, ws, msg):
        """Handle what only matters right now and is never saved."""
        op = msg.get("op")
        if op == "who":
            # A personal link settles who you are.
            self.clients[ws] = self.verified.get(ws) or text(30)(msg.get("name")).strip()
            await self.send_people()
            await self.send_writing()
        elif op == "writing":
            self.writing.pop(ws, None)
            if msg.get("id"):
                self.writing[ws] = matches(ID)(msg["id"])
            await self.send_writing()
        elif op == "ping":
            await self.send({"ev": "ping", "name": self.clients.get(ws, ""),
                             "x": coord(msg.get("x")), "y": coord(msg.get("y"))}, skip=ws)
        else:
            return False
        return True

    # Pads: longer notes behind a card, one the party shares and one for each player alone.
    # Each is a Yjs document that browsers edit at once; the server merges what they send
    # and passes it on. Only the party's words go into the board itself, where the page,
    # backups and export can see them. A player's own pad never leaves its file except
    # to a browser holding that player's personal link.
    def pad_path(self, whose):
        name = "party" if whose == PARTY else "player-" + hashlib.sha256(whose.encode()).hexdigest()[:24]
        return DATA / "pads" / self.key / f"{name}.json"

    def pad_file(self, whose):
        if whose not in self.pad_files:
            try:
                self.pad_files[whose] = json.loads(self.pad_path(whose).read_text())
            except FileNotFoundError:
                self.pad_files[whose] = {}
        return self.pad_files[whose]

    def pad(self, whose, id_):
        if (whose, id_) not in self.docs:
            self.pad_file(whose)
            doc = Doc()
            doc.get("pad", type=Text)
            if saved := self.pad_files[whose].get(id_):
                doc.apply_update(base64.b64decode(saved))
            self.docs[(whose, id_)] = doc
        return self.docs[(whose, id_)]

    def own_pages(self, whose):
        """Which cards on the board have words on this player's own pad, and how each begins."""
        ids = set(self.pad_file(whose)) | {id_ for w, id_ in self.docs if w == whose}
        pages = {}
        for id_ in ids & set(self.state["cards"]):
            words = str(self.pad(whose, id_).get("pad", type=Text)).strip()
            if words:
                pages[id_] = words.split("\n")[0][:120]
        return pages

    def _merge(self, key, update, who):
        doc = self.pad(*key)
        try:
            # Tried on a copy first: a merged edit can't be taken back.
            probe = Doc()
            probe.apply_update(doc.get_update())
            probe.apply_update(update)
            words = str(probe.get("pad", type=Text))
        except Exception as err:
            raise ValueError("bad pad edit") from err
        if len(words) > PAD_LIMIT:
            raise Full(*key)
        before = str(doc.get("pad", type=Text))
        # Keep the copy that was measured. An edit that builds on words that were refused has
        # nothing to join on to, and the next copy leaves it behind.
        self.docs[key] = probe
        self.pad_dirty.add(key)
        whose, id_ = key
        if whose == PARTY and words != before:
            self.state["pads"][id_] = {"text": words, "updated": now(), "by": who}
            self.pad_news.add(id_)
        self.save_soon()

    async def handle_pad(self, ws, msg):
        """Open a pad, edit it, or say where your cursor is. False for anything else."""
        op = msg.get("op")
        if op not in ("pad", "pad-edit", "pad-aware", "pad-list", "pad-peek"):
            return False
        if op == "pad-list":  # the contents of your own pad, or for the DM a player's, for browsing it
            if msg.get("player") is not None:
                player = self._player(ws, msg["player"])
                await ws.send_json({"ev": "pad-list", "player": player, "pages": self.own_pages(player)})
            elif not (whose := self.verified.get(ws)):
                raise ValueError("your own pad needs your personal link")
            else:
                await ws.send_json({"ev": "pad-list", "pages": self.own_pages(whose)})
            return True
        if op == "pad-peek":  # the DM reading a player's own page: its words, kept up to date
            self.peeking.pop(ws, None)
            if not msg.get("id"):
                return True  # stopped reading
            key = (self._player(ws, msg.get("player")), matches(ID)(msg["id"]))
            if key[1] not in self.state["cards"]:
                raise ValueError("that card isn't on the board")
            self.peeking[ws] = key
            await self._show_peekers(key, [ws])
            return True
        if op == "pad":
            self.reading.pop(ws, None)
            if not msg.get("id"):
                return True  # closed it
            id_ = matches(ID)(msg["id"])
            if msg.get("page") == "party":
                whose = PARTY
            elif not (whose := self.verified.get(ws)):
                raise ValueError("your own pad needs your personal link")
            if id_ not in self.state["cards"]:
                raise ValueError("that card isn't on the board")
            key = (whose, id_)
            # A browser coming back sends what it wrote while away.
            full = None
            if msg.get("update"):
                update = unpack(msg["update"])
                try:
                    self._merge(key, update, self.clients.get(ws) or "Someone")
                except Full as err:
                    full = err  # still open it: they need to see what's there to make room
                else:
                    await self._pass_on(ws, key, "pad-edit", msg["update"])
                    await self._show_peekers(key)
            self.reading[ws] = key
            await ws.send_json({"ev": "pad", "page": "party" if whose == PARTY else "mine", "id": id_,
                                "update": base64.b64encode(self.pad(*key).get_update()).decode()})
            if full:
                raise full
            return True
        key = self.reading.get(ws)
        if not key:
            return True  # it closed while this was on its way
        if op == "pad-edit":
            self._merge(key, unpack(msg.get("update")), self.clients.get(ws) or "Someone")
            await self._show_peekers(key)
        else:
            unpack(msg.get("update"))
        await self._pass_on(ws, key, op, msg["update"])
        return True

    def _player(self, ws, player):
        """The player whose own pad the DM asks for. Only the DM's link can, and only for a player with a link."""
        if ws not in self.dms:
            raise ValueError("only the DM's link can read the players' pads")
        if not isinstance(player, str) or player not in read_people(self.key):
            raise ValueError("no player by that name has a personal link")
        return player

    async def _show_peekers(self, key, only=None):
        """Send the DM the words on a player's page they're reading. The party's page they read like anyone."""
        if key[0] == PARTY:
            return
        words = str(self.pad(*key).get("pad", type=Text))
        self._tell(only or [w for w, k in self.peeking.items() if k == key],
                   {"ev": "pad-peek", "player": key[0], "id": key[1], "text": words})

    async def _pass_on(self, ws, key, op, update):
        page = "party" if key[0] == PARTY else "mine"
        self._tell([w for w, k in self.reading.items() if w is not ws and k == key],
                   {"ev": op, "page": page, "id": key[1], "update": update})

    def export(self):
        """The board as a reader wants it: strings carry the titles they join."""
        cards = self.state["cards"]

        def name(id_):
            c = cards[id_]
            return c["title"] or c["text"][:60] or f"(blank {c['type']})"

        def shade(item):
            theirs = self.state.get("colors", {}).get(item["author"], NO_COLOR)
            return item.get("color") or theirs

        def holding(card):
            # A card is in an area when its pin is; the page uses the same rule. A taped note goes with its card.
            card = cards.get(card.get("on")) or card
            x, y = card["x"] + (110 if card["type"] == "theory" else 100), card["y"] + 10
            return [a["title"] for a in self.state["areas"].values()
                    if a["title"] and a["x"] <= x <= a["x"] + a["w"] and a["y"] <= y <= a["y"] + a["h"]]

        def written(id_):
            """The party pad as runs of who wrote what. Words from before pads were signed have no name."""
            if not self.state["pads"].get(id_, {}).get("text"):
                return []
            runs = []
            for words, attrs in self.pad(PARTY, id_).get("pad", type=Text).diff():
                by = (attrs or {}).get("by", "")
                if runs and runs[-1]["by"] == by:
                    runs[-1]["text"] += words
                else:
                    runs.append({"by": by, "text": words})
            return runs

        def pad(card):
            meta = self.state["pads"].get(card["id"], {})
            return {"pad": meta.get("text", ""), "pad_updated": meta.get("updated", "") if meta.get("text") else "",
                    "pad_by": written(card["id"])}

        strings = [{**s, "color": shade(s), "from_title": name(s["from"]), "to_title": name(s["to"])}
                   for s in self.state["strings"].values()]
        tied = {i for s in strings for i in (s["from"], s["to"])}
        return {
            "board": self.state["name"],
            "exported": now(),
            "about": "Player-made notes. 'hunch' strings are guesses; 'loose' cards have no string; "
                     "'stamp' is the players' verdict; a 'question' card is something they want answered, "
                     "until it's stamped 'answered'; "
                     "'important' is what they circled; 'on' is the card a note is taped under, added later; "
                     "'areas' are the labeled parts of the board a card is in; "
                     "'pad' is the party's longer notes behind a card, 'pad_updated' when they last changed "
                     "(a card's own 'updated' doesn't count its pad), and 'pad_by' who wrote which words; "
                     "an empty 'by' is from before pads recorded it. Each player's own pad is never exported.",
            "cards": [{"stamp": "", "important": False, "on": "", **c, "color": shade(c), "loose": c["id"] not in tied and not c.get("on"),
                       "areas": holding(c), **pad(c)}
                      for c in cards.values()],
            "strings": strings,
        }


def write(path, state):
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(state, indent=1, ensure_ascii=False))
    tmp.replace(path)


def unpack(v):
    if not isinstance(v, str):
        raise ValueError("bad pad edit")
    try:
        return base64.b64decode(v, validate=True)
    except ValueError as err:
        raise ValueError("bad pad edit") from err


# Personal links: one per player, for the pad only they can read. Like the password,
# they live beside the board as hashes, so neither the page nor the export has them.
def people_path(key):
    return DATA / f"{key}.people"


def read_people(key):
    try:
        return json.loads(people_path(key).read_text())
    except FileNotFoundError:
        return {}


def link_token(nbytes):
    """A random token for a link. It never ends in - or _, which chat apps and
    terminals tend to leave off when they turn a link into something to click,
    nor starts with one, so a key typed on the command line can't pass for an option."""
    while not ((token := secrets.token_urlsafe(nbytes))[0].isalnum() and token[-1].isalnum()):
        pass
    return token


def hashed(token):
    return hashlib.sha256(token.encode()).hexdigest()


def issue_link(key, name):
    """A new personal link for this name. Any earlier one stops working."""
    name = text(30)(name).strip()
    if not name:
        raise ValueError("a personal link needs a name")
    token = link_token(18)
    people = read_people(key)
    people[name] = hashed(token)
    path = people_path(key)
    tmp = path.with_suffix(".peopletmp")
    tmp.touch(mode=0o600)
    tmp.write_text(json.dumps(people, indent=1, ensure_ascii=False))
    tmp.replace(path)
    return f"/b/{key}/me/{token}"


def dm_path(key):
    return DATA / f"{key}.dm"


def issue_dm_link(key):
    """A new link for the DM, who can read every player's own pad. Any earlier one stops working."""
    token = link_token(18)
    path = dm_path(key)
    tmp = path.with_suffix(".dmtmp")
    tmp.touch(mode=0o600)
    tmp.write_text(json.dumps({"hash": hashed(token)}))
    tmp.replace(path)
    return f"/b/{key}/me/{token}"


def is_dm(key, token):
    if not token:
        return False
    try:
        want = json.loads(dm_path(key).read_text())["hash"]
    except FileNotFoundError:
        return False
    return hmac.compare_digest(want, hashed(token))


def holder(key, token):
    """Whose personal link this is, or nobody's."""
    if not token:
        return ""
    want = hashed(token)
    return next((name for name, h in read_people(key).items() if hmac.compare_digest(h, want)), "")


# The password lives beside the board, not in it, so it can't reach the page or
# the export, and the running server can't overwrite a change made from the CLI.
def lock_path(key):
    return DATA / f"{key}.lock"


def digest(password, salt):
    return hashlib.scrypt(password.encode(), salt=salt, n=2**14, r=8, p=1)


def set_password(key, password):
    path = lock_path(key)
    if not password:
        path.unlink(missing_ok=True)
        return
    salt = secrets.token_bytes(16)
    tmp = path.with_suffix(".locktmp")
    tmp.touch(mode=0o600)
    tmp.write_text(json.dumps({"salt": salt.hex(), "hash": digest(password, salt).hex()}))
    tmp.replace(path)


def read_lock(key):
    try:
        lock = json.loads(lock_path(key).read_text())
    except FileNotFoundError:
        return None
    return bytes.fromhex(lock["salt"]), bytes.fromhex(lock["hash"])


def ticket(lock):
    """Cookie value for an unlocked device. Changing the password voids it."""
    return hmac.new(lock[1], b"evidence-board", "sha256").hexdigest()


BOARDS = web.AppKey("boards", dict)
MISSES = web.AppKey("misses", dict)  # (address, board key) -> times of recent wrong passwords
MAX_MISSES, MISS_WINDOW = 10, 600
MAX_GUESSERS = 10_000  # addresses remembered at once, so the list can't grow without end


def unlocked(request, key):
    lock = read_lock(key)
    return lock is None or hmac.compare_digest(
        request.cookies.get("board", "").encode(), ticket(lock).encode())


def find(request, guard=True):
    key = request.match_info["key"]
    boards = request.app[BOARDS]
    if key not in boards:
        if not KEY.fullmatch(key) or not (DATA / f"{key}.json").is_file():
            raise web.HTTPNotFound(text="No such board. Check the link.")
        boards[key] = Board(key)
    if guard and not unlocked(request, key):
        raise web.HTTPUnauthorized(text="This board needs its password.")
    return boards[key]


def ask(key, status, error=""):
    html = (WEB / "unlock.html").read_text().replace("{{key}}", key).replace("{{error}}", error)
    return web.Response(text=html, status=status, content_type="text/html")


async def page(request):
    board = find(request, guard=False)
    if not unlocked(request, board.key):
        return ask(board.key, 401)
    return web.FileResponse(WEB / "index.html")


async def back(request):
    """Reloading after a wrong password lands here."""
    raise web.HTTPSeeOther(f"/b/{find(request, guard=False).key}")


async def unlock(request):
    board = find(request, guard=False)
    lock = read_lock(board.key)
    done = web.HTTPSeeOther(f"/b/{board.key}")
    if lock is None:
        raise done
    # All of the form is in before the count is read: a form can be slow to arrive.
    password = (await request.post()).get("password", "")
    if not isinstance(password, str):
        raise web.HTTPBadRequest()
    # The reverse proxy must set this header itself (Caddy does); see the README.
    # Some proxies add a line of their own, so it's the last address of the last line.
    addr = (request.headers.getall("X-Forwarded-For", None) or [request.remote or ""])[-1].split(",")[-1].strip()
    who = (addr, board.key)  # each board keeps its own count, so opening one doesn't clear another's
    misses, cutoff = request.app[MISSES], time.monotonic() - MISS_WINDOW
    for old in [w for w, times in misses.items() if times[-1] < cutoff]:
        del misses[old]
    recent = [t for t in misses.get(who, []) if t > cutoff]
    if len(recent) >= MAX_MISSES:
        return ask(board.key, 429, "Too many tries. Wait ten minutes, then try again.")
    # Counted before the slow hash, so parallel guesses can't slip past the limit.
    misses.pop(who, None)  # so the oldest stay first
    misses[who] = recent + [time.monotonic()]
    if len(misses) > MAX_GUESSERS:
        del misses[next(iter(misses))]
    guess = await asyncio.to_thread(digest, password[:200], lock[0])
    if not hmac.compare_digest(guess, lock[1]):
        return ask(board.key, 401, "That's not it. Check with your DM.")
    misses.pop(who, None)
    done.set_cookie("board", ticket(lock), max_age=180 * 86400, path=f"/b/{board.key}",
                    httponly=True, samesite="Lax",
                    secure=request.headers.get("X-Forwarded-Proto") == "https")
    raise done


async def personal(request):
    """A player's own link: it leaves a cookie that opens their pad, then goes to the board."""
    board = find(request, guard=False)
    token = request.match_info["token"]
    # The DM's link has a cookie of its own, so the DM can hold a player's link too.
    cookie = "me" if holder(board.key, token) else "dm" if is_dm(board.key, token) else None
    if not cookie:
        raise web.HTTPNotFound(text="That personal link was replaced. Ask your DM for the new one.")
    done = web.HTTPSeeOther(f"/b/{board.key}")
    done.set_cookie(cookie, token, max_age=400 * 86400, path=f"/b/{board.key}",
                    httponly=True, samesite="Lax",
                    secure=request.headers.get("X-Forwarded-Proto") == "https")
    raise done


async def asset(request):
    return web.FileResponse(WEB / request.match_info["name"])


async def font(request):
    return web.FileResponse(WEB / "fonts" / f"{request.match_info['name']}.woff2", headers={
        "Content-Type": "font/woff2", "Cache-Control": "max-age=604800"})


async def export(request):
    board = find(request)
    body = json.dumps(board.export(), indent=2, ensure_ascii=False)
    return web.Response(text=body, content_type="application/json", headers={
        "Content-Disposition": f'attachment; filename="evidence-board-{now()[:10]}.json"'})


async def days(request):
    return web.json_response(find(request).days())


async def day(request):
    board = find(request)
    path = DATA / "backups" / f"{board.key}-{request.match_info['day']}.json"
    if not path.is_file():
        raise web.HTTPNotFound(text="No copy from that day.")
    return web.FileResponse(path)


async def live(request):
    board = find(request)
    if len(board.clients) >= 40:
        raise web.HTTPServiceUnavailable(text="Too many people on this board.")
    ws = web.WebSocketResponse(heartbeat=25, max_msg_size=256 * 1024)  # a whole pad, coming back online
    page_id = request.query.get("page", "")
    you = holder(board.key, request.cookies.get("me", ""))
    dm = is_dm(board.key, request.cookies.get("dm", ""))
    ws[LINE] = request.transport
    await ws.prepare(request)
    # The DM is told whose own pads there are to read: everyone with a personal link but themselves.
    players = sorted((p for p in read_people(board.key) if p != you), key=str.casefold) if dm else None
    # On the list before the board is sent: that can take a while, and edits made meanwhile follow it.
    board.clients[ws] = you
    if you:
        board.verified[ws] = you
    if dm:
        board.dms.add(ws)
    try:
        await ws.send_json({"ev": "state", **board.state, "you": you, "heard": board.heard.get(page_id, 0), **({"players": players} if dm else {})})
        async for raw in ws:
            if raw.type != WSMsgType.TEXT:
                continue
            n = None
            try:
                msg = json.loads(raw.data)
                if not isinstance(msg, dict):
                    raise ValueError("bad message")
                n = msg.get("n")
                if board.repeat(page_id, n) or await board.signal(ws, msg) or await board.handle_pad(ws, msg):
                    await board.ack(ws, n)
                    continue
                events = board.apply(msg, board.clients.get(ws) or "Someone")
            except (ValueError, TypeError) as err:
                if isinstance(err, Untied):
                    await ws.send_json({"ev": "del", "kind": "string", "id": msg["id"]})
                await ws.send_json({"ev": "error", "text": str(err), "n": n, **getattr(err, "pad", {})})
                await board.ack(ws, n)
                continue
            if events:
                board.save_soon()
            # Echoing a drag to the person dragging makes the card jump back, and
            # echoing handwriting makes it flicker while they try a few.
            mine = msg.get("op") in ("move", "hand") or (msg.get("op") == "put" and set(msg["patch"]) <= {"x", "y"})
            for event in events:
                await board.send(event, skip=ws if mine else None)
            await board.ack(ws, n)
    finally:
        board.clients.pop(ws, None)
        board.verified.pop(ws, None)
        board.dms.discard(ws)
        board.peeking.pop(ws, None)
        board.reading.pop(ws, None)
        board.writing.pop(ws, None)
        await board.send_people()
        await board.send_writing()
    return ws


async def harden(request, response):
    response.headers.setdefault("Cache-Control", "no-cache")
    response.headers.update({
        "Content-Security-Policy": CSP,
        "Referrer-Policy": "no-referrer",  # the link is the password
        "X-Content-Type-Options": "nosniff",
        "X-Robots-Tag": "noindex, nofollow",
    })


async def shutdown(app):
    for board in app[BOARDS].values():
        for ws in list(board.clients):
            await ws.close(code=1012)
        if board.saver:
            board.saver.cancel()
            board.try_save()  # one that can't be saved mustn't stop the next


async def healthz(request):
    return web.Response(text="ok")


async def front(request):
    return web.Response(text="This board needs its full link.")


def make_app():
    DATA.mkdir(parents=True, exist_ok=True)
    app = web.Application(client_max_size=16 * 1024)  # only the password form posts
    app[BOARDS] = {}
    app[MISSES] = {}
    app.on_response_prepare.append(harden)
    app.on_shutdown.append(shutdown)
    app.add_routes([
        web.get("/", front),
        web.get("/healthz", healthz),
        web.get(r"/static/{name:(?:board\.js|board\.css|unlock\.js|vendor/pad\.js|favicon\.svg)}", asset),
        web.get(rf"/static/fonts/{{name:(?:{'|'.join(HANDS)})}}.woff2", font),
        web.get("/b/{key}", page),
        web.get("/b/{key}/unlock", back),
        web.post("/b/{key}/unlock", unlock),
        web.get("/b/{key}/live", live),
        web.get("/b/{key}/me/{token}", personal),
        web.get("/b/{key}/export.json", export),
        web.get("/b/{key}/days", days),
        web.get(r"/b/{key}/days/{day:\d{4}-\d\d-\d\d}", day),
    ])
    return app


def create(name, people, colors=None):
    DATA.mkdir(parents=True, exist_ok=True)
    key = link_token(16)
    write(DATA / f"{key}.json",
          {"name": name, "people": people, "colors": colors or {}, "created": now(),
           "cards": {}, "strings": {}, "areas": {}, "hands": {}})
    return key


def board_keys():
    return [p.stem for p in DATA.glob("*.json")]


def pick(key):
    """The named board, or the only one there is."""
    keys = board_keys()
    if key:
        key = key.rsplit("/", 1)[-1]
        if key in keys:
            return key
        sys.exit("No such board.")
    if len(keys) != 1:
        sys.exit(f"There are {len(keys)} boards. Say which key.")
    return keys[0]


def ask_password(key):
    first = getpass.getpass("New password (leave empty to remove it): ")
    if first and len(first) < 8:
        sys.exit("Use at least 8 characters. Nothing changed.")
    if len(first) > 200:
        sys.exit("Use at most 200 characters. Nothing changed.")
    if first != getpass.getpass("Again: "):
        sys.exit("Those didn't match. Nothing changed.")
    set_password(key, first)
    print("Password set." if first else "Password removed.")


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    sub = cli.add_subparsers(dest="cmd", required=True)
    sub.add_parser("serve").add_argument("--port", type=int, default=8780)
    new = sub.add_parser("new")
    new.add_argument("name")
    new.add_argument("--people", default="", help="names offered on first visit, e.g. Ann:red,Bob:blue")
    for name in ("password", "export"):
        sub.add_parser(name).add_argument("key", nargs="?")
    link = sub.add_parser("link", help="give a player a new personal link, for the pad only they (and the DM) can read")
    link.add_argument("name", nargs="?", help="whose link; leave out with --dm")
    link.add_argument("key", nargs="?", help="which board, if there is more than one")
    link.add_argument("--dm", action="store_true", help="instead, a new link for the DM, who can read every player's pad")
    # Some older keys start with -, and would be taken for options.
    keys = board_keys()
    args = cli.parse_args(["/b/" + a if a[:1] == "-" and a in keys else a for a in sys.argv[1:]])
    if args.cmd == "new":
        pairs = [[x.strip() for x in p.partition(":")[::2]] for p in args.people.split(",") if p.strip()]
        if bad := [c for _, c in pairs if c and c not in COLORS]:
            sys.exit(f"Unknown color {bad[0]}. Use one of: {', '.join(COLORS)}.")
        names = [n for n, _ in pairs]
        if not all(names):
            sys.exit("Someone in --people has no name. Write them as Ann:red,Bob:blue.")
        if long := [n for n in names if len(n) > 30]:
            sys.exit(f"{long[0]} is too long. Names can have up to 30 characters.")
        if twice := [n for n in names if names.count(n) > 1]:
            sys.exit(f"{twice[0]} is in --people twice.")
        key = create(args.name, names, {n: c for n, c in pairs if c})
        print("/b/" + key)
        for n, _ in pairs:
            print(f"  {n}: {issue_link(key, n)}")
    elif args.cmd == "password":
        ask_password(pick(args.key))
    elif args.cmd == "link" and args.dm:
        if args.key:
            sys.exit("The DM's link has no name: board.py link --dm [key]")
        print(issue_dm_link(pick(args.name)))  # with no name, the only word is the key
        print("This one reads every player's own pad. Any earlier DM link stops working.")
    elif args.cmd == "link":
        name, key = args.name or "", args.key
        if name.rsplit("/", 1)[-1] in board_keys():
            name, key = key or "", name  # the key may also come first
        if not name.strip():
            sys.exit("Say whose link: board.py link Name [key], or board.py link --dm [key] for the DM's.")
        if not key and KEY.fullmatch(name.rsplit("/", 1)[-1]):
            sys.exit("No such board. For a player really called that, add the board's key.")
        print(issue_link(pick(key), name))
        print("Any earlier link for that name stops working.")
    elif args.cmd == "export":
        print(json.dumps(Board(pick(args.key)).export(), indent=2, ensure_ascii=False))
    else:
        # No access log: request paths contain the board key.
        web.run_app(make_app(), port=args.port, access_log=None)
