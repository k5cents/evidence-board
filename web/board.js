"use strict";
const $ = (id) => document.getElementById(id);
const base = location.pathname.replace(/\/$/, "");
const HINTS = {
  note: ["Note", "Heading", "What did you notice?"],
  person: ["Person", "Name", "Who are they?"],
  group: ["Group", "Name", "Who are they?"],
  place: ["Place", "Where", "What happened here?"],
  clue: ["Clue", "What is it?", "Where did it turn up?"],
  question: ["Question", "What don't we know?", "What would answer it?"],
  theory: ["Theory", "We think…", "Because…"],
};
const cards = new Map();   // id -> card data
const strings = new Map(); // id -> string data
const areas = new Map();   // id -> area data
const els = new Map();     // card id -> its elements
const knots = new Map();   // string id -> its elements
const plots = new Map();   // area id -> its elements
const cam = { x: innerWidth / 2, y: innerHeight / 2, k: 1 };
const COLORS = ["red", "blue", "green", "yellow", "purple", "white"];
const STAMPS = ["confirmed", "ruled out", "dead", "answered"];
const ANSWER = "answered"; // only a question takes this stamp
/* A question until it's answered. Copies from before question cards marked any card instead. */
const asking = (c) => (c.type === "question" ? c.stamp !== ANSWER : Boolean(c.question));
const HANDS = { "": "The usual", draft: "Block letters", quick: "Quick", pen: "Felt tip", script: "Script", slant: "Slanted", marker: "Marker", machine: "Machine", book: "Old book" };
const nameKey = `board-name:${base}`;
let playerColors = Object.create(null), playerHands = {};
let me = localStorage.getItem(nameKey) || "";
let past = null; // while rewinding: the live board, kept up to date out of sight
let picked = null, group = new Set(), tying = null, openKnot = null, seen = false;
let pads = {}; // card id -> { text, updated, by } of the party's pad
let you = "";  // the name your personal link proves, if you came in by one

const newId = () => Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => (b % 36).toString(36)).join("");
const colorFor = (name) => playerColors[name] || "yellow";
const colorOf = (item) => item.color || colorFor(item.author);
const storeOf = (kind) => ({ card: cards, string: strings, area: areas })[kind];
const draw = (kind, id) => ({ card: drawCard, string: drawString, area: drawArea })[kind](id);
const drop = (kind, id) => ({ card: dropCard, string: dropString, area: dropArea })[kind](id);
/* A note taped under another card has no pin and no place of its own: it hangs under that card. */
const slipOf = (id) => { const on = cards.get(id)?.on; return on && cards.has(on) ? on : null; };
const rootOf = (id) => slipOf(id) || id;
const tapedUnder = (id) => [...cards.values()].filter((c) => c.on === id)
  .sort((a, b) => (a.created || "~").localeCompare(b.created || "~") || a.id.localeCompare(b.id)); // yours, not yet saved, go last
const nameOf = (c) => c.title || c.text?.split("\n")[0].slice(0, 60) || `Blank ${c.type}`;
/* The Enter that picks a word in an input method isn't one for us. Safari says so only with the 229. */
const composing = (e) => e.isComposing || e.keyCode === 229;
const make = (tag, cls, parent) => {
  const e = document.createElement(tag);
  e.className = cls;
  if (tag === "button") e.type = "button";
  parent?.append(e);
  return e;
};

/* ---- connection: edits apply here at once, and queue while offline ---- */
/* A dead connection can look open for minutes, so an edit stays in the queue until the server says it has
   it. Each has a number, and the board comes with the last one the server took from this page, so what's
   sent again on a new connection is only what never arrived. */
const session = newId(), PATIENCE = 20000;
let ws, live = false, answers = true, queue = [], count = 0, asked = 0, retry = 500; // live: this connection has sent the board, and so who you are
function connect() {
  ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}${base}/live?page=${session}`);
  ws.onmessage = (m) => {
    if (asked) asked = Date.now();
    receive(JSON.parse(m.data));
  };
  ws.onclose = lost;
}
function lost() {
  live = false;
  asked = 0;
  ws.onmessage = ws.onclose = null;
  ws.close();
  $("offline").hidden = !seen;
  // A password was set or changed while this page was open.
  fetch(location.href).then((r) => r.status === 401 && location.reload()).catch(() => {});
  setTimeout(connect, retry);
  retry = Math.min(retry * 2, 10000);
}
/* Something sent has had no answer, and nothing else has come either: try a new connection. */
setInterval(() => asked && Date.now() - asked > PATIENCE && lost(), 5000);
function send(msg) {
  msg.n = ++count;
  queue.push(msg);
  signal(msg);
}
// On its own, for what only matters right now: dropped, not queued, while offline.
function signal(msg) {
  if (!live) return;
  if (msg.n && answers) asked ||= Date.now();
  ws.send(JSON.stringify(msg));
  if (msg.n && !answers) receive({ ev: "ack", n: msg.n });
}
function receive(msg) {
  if (!live && msg.ev !== "state") return; // the board, when it comes, has this in it
  if (msg.ev === "put") noteOther(msg.item);
  if (msg.ev === "put" && msg.kind === "card" && !(past?.cards || cards).has(msg.item.id)) sendUnsaved(msg.item.id);
  if (past && ["put", "move", "del"].includes(msg.ev)) return keepUp(msg);
  if (msg.ev === "state") {
    leavePast();
    const other = msg.you && msg.you !== me; // another player's link was opened here: a handwriting was for the name that chose it
    answers = "heard" in msg; // a server from before edits had numbers never says what it has
    queue = queue.filter((m) => !(m.n <= msg.heard) && !(other && m.op === "hand"));
    cards.clear();
    strings.clear();
    areas.clear();
    Object.values(msg.cards).forEach((c) => cards.set(c.id, c));
    Object.values(msg.strings).forEach((s) => strings.set(s.id, s));
    Object.values(msg.areas || {}).forEach((a) => areas.set(a.id, a));
    playerHands = Object.assign(Object.create(null), msg.hands); // names can be anything, even "constructor"
    pads = msg.pads || {};
    for (const store of [cards, strings, areas]) store.forEach(noteOther);
    notePads(pads);
    queue.forEach(applyLocal);
    $("name").textContent = document.title = msg.name;
    playerColors = Object.assign(Object.create(null), msg.colors);
    you = msg.you || "";
    players = msg.players || null;
    lists = {};
    peeking = false; // the server forgot, with the old connection
    showTabs();
    if (you && you !== me) setName(you);
    $("me").disabled = Boolean(you);
    $("me").title = you ? "Your personal link says who you are" : "Change your name";
    offerNames(msg.people || []);
    offerHands();
    findFresh();
    if (following && !cards.has(following)) follow(null);
    writers = {};
    redrawAll();
    if (!seen) fit();
    seen = live = true;
    retry = 500;
    $("offline").hidden = true;
    if (me) ws.send(JSON.stringify({ op: "who", name: me }));
    [...queue].forEach((m) => {
      signal(m);
      if (m.op === "move") noteMoves(m.items);
    });
    writingOn = "";
    reportWriting();
    goToLink();
    if (padOn && !cards.has(padOn)) closePad();
    if (sheet && sheet.at.key !== keyOf(padPage, padOn)) putAway(); // your own page, but another player's link was opened since
    unsaved.forEach((p) => Object.assign(p, { n: Infinity, whole: true }));
    sendUnsaved();
    if (sheet?.at.key === keyOf(padPage, padOn)) joinPad(sheet.at, sheet.whole()); // back online: what you wrote while away goes too
    else if (padOn) showPad();
    else if (!$("pad").hidden) { // not openPads, which would take you out of a card you're in
      askList(padPage);
      showContents();
    }
    if (you) signal({ op: "pad-list" });
  } else if (msg.ev === "put") {
    const store = storeOf(msg.kind);
    const item = msg.item;
    if (store.has(item.id) && (dragging(msg.kind, item.id) || Date.now() - (lastMoved.get(item.id) || 0) < 3000)) {
      item.x = store.get(item.id).x;
      item.y = store.get(item.id).y;
    }
    if (msg.kind === "card") noteChange(item, store.get(item.id));
    store.set(item.id, item);
    draw(msg.kind, item.id);
  } else if (msg.ev === "move") {
    // Not one you've moved since: your own move can come back late, over a connection that has died.
    const moving = new Set(queue.flatMap((m) => (m.op === "move" ? m.items.map(([, id]) => id) : [])));
    place(msg.items.filter(([kind, id]) => !dragging(kind, id) && !moving.has(id)));
  } else if (msg.ev === "del") {
    drop(msg.kind, msg.id);
  } else if (msg.ev === "hand") {
    setHand(msg.name, msg.hand);
  } else if (msg.ev === "here") {
    $("here").textContent = msg.names.length > 1 ? `Here now: ${msg.names.join(", ")}.` : "";
  } else if (msg.ev === "writing") {
    const before = writers;
    writers = msg.cards;
    if (past) return;
    for (const id of new Set([...Object.keys(before), ...Object.keys(writers)])) cards.has(id) && drawCard(id);
  } else if (msg.ev === "ping") {
    showPing(msg.x, msg.y, msg.name);
  } else if (["pad", "pad-edit", "pad-aware"].includes(msg.ev)) {
    if (!sheet || msg.page !== padPage || msg.id !== padOn) return; // one you've since closed
    msg.ev === "pad-aware" ? sheet.seen(msg.update) : sheet.take(msg.update);
    if (sheet.at.full) {
      if (sheet.at.n === Infinity && over() <= 0) joinPad(sheet.at, sheet.whole()); // someone else made room
      sayPad();
    }
  } else if (msg.ev === "pads") {
    Object.assign(past ? past.pads : pads, msg.pads);
    notePads(msg.pads);
    if (!past) Object.keys(msg.pads).forEach((id) => cards.has(id) && drawCard(id));
    if (!past) padTurned();
  } else if (msg.ev === "pad-list") {
    lists[msg.player ? `player:${msg.player}` : "mine"] = msg.pages;
    padTurned();
  } else if (msg.ev === "pad-peek") {
    const page = `player:${msg.player}`, list = (lists[page] ||= {}), words = msg.text.trim();
    if (words) list[msg.id] = words.split("\n")[0].slice(0, 120);
    else delete list[msg.id];
    if (padPage !== page || padOn !== msg.id || !peeking) return;
    const then = $("pad-sheet").querySelector(".then");
    if (then) then.textContent = msg.text;
    if (!words) then?.replaceChildren(Object.assign(make("i", ""), { textContent: `Nothing on ${msg.player}'s page yet.` }));
    showFlips();
  } else if (msg.ev === "ack") {
    while (queue[0]?.n <= msg.n) queue.shift();
    unsaved.forEach((p, key) => {
      if (p.n > msg.n) return;
      p.whole = p.full = false;
      unsaved.delete(key);
    });
    sayPad();
    if (!queue.length && ![...unsaved.values()].some((p) => p.n < Infinity)) asked = 0;
  } else if (msg.ev === "error") {
    const pad = unsaved.get(keyOf(msg.page, msg.id)) || [...unsaved.values()].find((p) => p.n === msg.n);
    if (pad && (pad.n <= msg.n || !pad.whole)) {
      const more = pad.n > msg.n; // edits sent since, which mean nothing without the one refused
      pad.whole = true;
      pad.n = Infinity;
      if (more) sheet?.at === pad ? joinPad(pad, sheet.whole()) : sendUnsaved(pad.id);
    }
    if (pad && msg.page) pad.full = true;
    sayPad();
    toast(`That didn't save: ${msg.text}.`);
  }
}
function applyLocal(m) {
  if (m.op === "move") return setPlaces(m.items);
  if (m.op === "hand") return (playerHands[me] = m.hand);
  const store = storeOf(m.kind);
  if (m.op === "new") store.set(m.id, { id: m.id, title: "", text: "", label: "", hunch: false, color: "", stamp: "", important: false, on: "", author: me, ...m.patch });
  if (m.op === "put" && store.has(m.id)) Object.assign(store.get(m.id), m.patch);
  if (m.op === "del") store.delete(m.id);
}
function edit(op, kind, id, patch, { before, run, had } = {}) {
  if (past) return [];
  const msg = { op, kind, id, patch };
  const step = inverse(msg, before, had);
  if (op === "del") drop(kind, id); // which needs to see what the thing was
  else applyLocal(msg);
  if (op === "new" || op === "put") draw(kind, id);
  send(msg);
  return remember(step, run);
}
/* Moves are lists of [kind, id, x, y], so a whole group goes in one message. */
const placesOf = (list) => list.filter(([kind, id]) => storeOf(kind).has(id))
  .map(([kind, id]) => [kind, id, storeOf(kind).get(id).x, storeOf(kind).get(id).y]);
function setPlaces(items) {
  for (const [kind, id, x, y] of items) {
    const item = storeOf(kind).get(id);
    if (item) Object.assign(item, { x, y });
  }
}
function place(items) {
  setPlaces(items);
  for (const [kind, id] of items) if (storeOf(kind).has(id)) kind === "card" ? moveCard(id) : drawArea(id);
}
/* When you last moved each thing. Moves aren't echoed back to you, but edits are, and
   the echo of an edit made just before a move still has the old place in it. */
const lastMoved = new Map();
const noteMoves = (items) => items.forEach(([, id]) => lastMoved.set(id, Date.now()));
function sendPlaces(items) {
  noteMoves(items);
  for (let i = 0; i < items.length; i += 300) send({ op: "move", items: items.slice(i, i + 300) });
}
function shift(items, before = placesOf(items)) {
  if (past) return [];
  place(items);
  sendPlaces(items);
  return remember({ op: "move", items: before, mine: items });
}

/* ---- undo: each entry is the list of steps that reverses one thing you did ---- */
let done = [], undone = [], gathering = null;
const touched = new Map(); // id -> when someone else last changed it, even if you changed it after them
const noteOther = (x) => (x.updated_by || me) !== me && touched.set(x.id, x.updated);
const notePads = (all) => Object.entries(all).forEach(([id, p]) => noteOther({ id: `${id} pad`, updated_by: p.by, updated: p.updated }));
const theirs = (x) => touched.get(x.id) || ((x.author || me) !== me && x.created); // your own changes don't count
/* A thing and all that goes with it when it's removed: a card's string, the notes under it and its pad. */
function goesWith(kind, id) {
  const all = [storeOf(kind).get(id)];
  if (kind === "card") all.push(...stringsOf(id), ...tapedUnder(id));
  if (kind === "card" && pads[id]?.text.trim()) all.push({ id: `${id} pad` });
  return all.filter(Boolean);
}
/* had: when others had last changed all that, so putting it back and removing it again can tell what's new. */
function inverse({ op, kind, id, patch }, before, had = {}) {
  if (op === "del") return { op: "restore", kind, id, had: Object.fromEntries(goesWith(kind, id).map((x) => [x.id, theirs(x)])) };
  if (op !== "put") return { op: "del", kind, id, had };
  const now = storeOf(kind).get(id);
  before ||= Object.fromEntries(Object.keys(patch).map((k) => [k, now[k] ?? (k === "important" ? false : "")])); // older cards lack some fields
  return { op, kind, id, patch: before, mine: patch };
}
function remember(step, run) {
  if (gathering) return gathering.push(step);
  undone = [];
  const last = done.at(-1);
  if (run && last?.run === run) { // more typing in the same box
    last[0].mine = step.mine;
    return last;
  }
  const entry = Object.assign([step], { run });
  done.push(entry);
  if (done.length > 100) done.shift();
  return entry;
}
function together(work) {
  const steps = (gathering = []);
  try { work(); } finally { gathering = null; }
  if (steps.length) done.push(steps);
  if (done.length > 100) done.shift();
  undone = [];
  return steps;
}
function reverse(entry, from, to) {
  const at = from.indexOf(entry);
  if (at < 0) return;
  $("toast").hidden = true; // it may still be offering this undo
  from.splice(at, 1);
  gathering = [];
  const left = [...entry].reverse().filter((s) => !takeBack(s));
  const redone = gathering;
  gathering = null;
  if (redone.length) to.push(redone);
  reveal(redone);
  if (left.length) toast("Someone has changed that since, so it was left alone.");
}
/* Reverse one step, unless it would undo somebody else's work too. */
function takeBack(s) {
  if (s.op === "move") {
    const still = s.items.filter(([kind, id], i) => {
      const item = storeOf(kind).get(id);
      return item && item.x === s.mine[i][2] && item.y === s.mine[i][3];
    });
    if (still.length) shift(still);
    return still.length > 0;
  }
  const item = storeOf(s.kind).get(s.id);
  if (s.op === "restore") {
    if (item) return false;
    edit("restore", s.kind, s.id, undefined, { had: s.had });
    return true;
  }
  if (!item) return false;
  if (s.op === "del") {
    if (goesWith(s.kind, s.id).some((x) => theirs(x) && theirs(x) !== s.had[x.id])) return false;
    edit("del", s.kind, s.id);
    return true;
  }
  const keys = Object.keys(s.patch).filter((k) => (item[k] ?? "") === s.mine[k]);
  if (!keys.length) return false;
  edit("put", s.kind, s.id, Object.fromEntries(keys.map((k) => [k, s.patch[k]])));
  return true;
}
function undo() {
  done.length ? reverse(done.at(-1), done, undone) : toast("Nothing to undo.");
}
function redo() {
  undone.length ? reverse(undone.at(-1), undone, done) : toast("Nothing to redo.");
}

/* ---- drawing ---- */
function redrawAll() {
  [...els.keys()].forEach((id) => cards.has(id) || eraseCard(id));
  [...knots.keys()].forEach((id) => strings.has(id) || dropString(id));
  [...plots.keys()].forEach((id) => areas.has(id) || dropArea(id));
  areas.forEach((_, id) => drawArea(id));
  cards.forEach((_, id) => drawCard(id));
  strings.forEach((_, id) => drawString(id));
  showFresh();
}
function buildCard(id) {
  const card = make("article", "card", $("cards"));
  card.dataset.id = id;
  const h = [...id].reduce((a, c) => (a * 31 + c.charCodeAt(0)) % 997, 7);
  card.style.setProperty("--tilt", `${(h % 50) / 10 - 2.5}deg`);
  const e = { card, kind: make("button", "kind", card) };
  e.kind.title = "Change the category";
  for (const f of ["title", "text"]) {
    const box = (e[f] = make("div", f, card));
    box.tabIndex = 0;
    box.setAttribute("role", "textbox");
    box.dataset.field = f;
    if (f === "text") box.setAttribute("aria-multiline", "true");
  }
  e.ear = make("button", "ear", card); // the corner turns down once the pad has words on it
  e.ear.title = "Open the pad behind this card (P)";
  e.ear.setAttribute("aria-label", "Open the pad");
  e.tape = make("div", "tape", card);
  e.tape.style.setProperty("--tape", `${(h % 9) - 4}deg`);
  const foot = make("div", "foot", card);
  e.by = make("span", "by", foot);
  e.add = make("button", "add-note", foot);
  e.add.textContent = "+ Note";
  e.add.title = "Tape a note under this card";
  e.follow = make("button", "follow", foot);
  e.follow.textContent = "Follow";
  e.follow.title = "Show only what this card is tied to";
  e.del = make("button", "remove", foot);
  e.del.textContent = "Remove";
  e.stamp = make("div", "stamp", card);
  e.writer = make("div", "writer", card);
  e.pin = make("button", "pin", $("pins"));
  e.pin.dataset.id = id;
  e.pin.title = "Drag to another card to tie string, or to empty cork for a new card. Right-click for color and stamps.";
  els.set(id, e);
  sizes.observe(card);
  return e;
}
/* A card that grows or shrinks pushes the notes under it along. */
const sizes = new ResizeObserver((list) => new Set(list.map((r) => rootOf(r.target.dataset.id))).forEach(tapeDown));
function drawCard(id) {
  const c = cards.get(id);
  const e = els.get(id) || buildCard(id);
  const [kind, t, x] = HINTS[c.type];
  const state = ["held", "picked", "lift", "taped", "chosen", "target", "dim", "found", "off"].filter((k) => e.card.classList.contains(k));
  if (fresh.has(id)) state.push("fresh");
  if (pads[id]?.text.trim()) state.push("padded");
  if (id === padOn) state.push("pad-open");
  const on = slipOf(id);
  if (on) state.push("slip");
  e.card.className = ["card", c.type, ...state].join(" ");
  e.card.dataset.stamp = e.stamp.textContent = c.stamp || "";
  const names = past ? [] : (writers[id] || []).filter((n) => n !== me);
  e.writer.textContent = names.length ? `${names.join(" and ")} ${names.length > 1 ? "are" : "is"} writing` : "";
  if (names.length) e.card.dataset.color = colorFor(names[0]);
  else delete e.card.dataset.color;
  e.kind.textContent = kind;
  e.kind.setAttribute("aria-label", `${kind}. Change the category`);
  e.title.dataset.hint = t;
  e.text.dataset.hint = on ? `Add to ${nameOf(cards.get(on))}` : x;
  e.title.setAttribute("aria-label", t);
  e.text.setAttribute("aria-label", e.text.dataset.hint);
  e.pin.hidden = Boolean(on);
  e.follow.hidden = Boolean(on);
  e.ear.hidden = Boolean(on); // a taped note has no pad of its own
  if (id === padOn) $("pad-card").textContent = nameOf(c);
  for (const f of ["title", "text"]) {
    if (!e[f].classList.contains("editing")) {
      if (e[f].raw !== c[f]) paint(e[f], c[f]);
    } else if (c.updated_by !== me) takeIn(e[f], c[f]);
  }
  linkUp();
  e.card.dataset.hand = playerHands[c.author] || "";
  e.by.textContent = c.author || "";
  e.pin.dataset.color = colorOf(c);
  e.pin.setAttribute("aria-label", `Tie string from ${c.title || kind}${asking(c) ? ", an open question" : ""}${c.important ? ", important" : ""}`);
  ink(id);
  moveCard(id);
  if (e.on && e.on !== c.on) tapeDown(e.on); // it came untaped, or went to another card
  e.on = c.on;
  showEmpty();
  relight();
}
/* What's drawn on a card in pen: a circle around an important title, and a question mark after an
   open question. A card with only text has them there instead. Nothing goes past the card's edge. */
const ruler = make("div", "", document.body); // measures words without the tilt and zoom of the real ones
ruler.id = "ruler";
ruler.setAttribute("aria-hidden", "true");
make("span", "", ruler);
function ink(id) {
  const c = cards.get(id), e = els.get(id), words = ruler.firstChild;
  const said = (f) => (e[f].classList.contains("editing") ? read(e[f]) : c[f]);
  const field = !said("title").trim() && said("text").trim() ? "text" : "title", box = e[field];
  const ask = asking(c);
  for (const f of ["title", "text"]) e[f].style.paddingRight = ask && f === field ? `${c.important ? 34 : 24}px` : ""; // room for the question mark
  if (!c.important && !ask) {
    e.ink?.remove();
    e.ink = null;
    return;
  }
  ruler.className = field;
  ruler.dataset.hand = e.card.dataset.hand;
  ruler.style.width = `${box.clientWidth - (parseFloat(box.style.paddingRight) || 0)}px`;
  words.textContent = said(field).trim() ? said(field).replace(MENTION, "$1") : box.dataset.hint;
  const all = words.getBoundingClientRect(), lines = words.getClientRects(), last = lines[lines.length - 1];
  const x = box.offsetLeft, y = box.offsetTop;
  if (!e.ink) {
    e.ink = svg("svg", "ink", e.card);
    e.ink.setAttribute("aria-hidden", "true");
    svg("path", "ring", e.ink);
    svg("path", "ask", e.ink);
  }
  const [ring, mark] = e.ink.children, tall = lines.length > 1, up = tall ? 6 : 4;
  ring.setAttribute("d", c.important ? loop(x + all.left - 8, y + all.top - up, all.width + 16, all.height + up * 2, tall ? 0.5 : 0.74, id) : "");
  // Beside the circle if there is one. If not, after the last word and clear of the line above.
  const [qx, qy, h] = c.important ? [all.right + 14, all.top + (all.height - 33) / 2, 29] : tall ? [last.right + 5, last.top - 1, 23] : [last.right + 5, last.top - 7, 29];
  mark.setAttribute("d", ask ? hook(x + qx, y + qy, h, id) : "");
}
const inkAll = () => els.forEach((_, id) => cards.has(id) && ink(id));
document.fonts.addEventListener("loadingdone", inkAll);
/* A card always gets the same wobble. */
function shaky(seed) {
  let s = [...seed].reduce((a, c) => (a * 31 + c.charCodeAt(0)) >>> 0, 7);
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32) * 2 - 1;
}
/* A smooth line through every point. */
function stroke(p) {
  const at = (i) => p[Math.max(0, Math.min(p.length - 1, i))];
  const near = (a, b, c) => [0, 1].map((k) => (a[k] + (c[k] - b[k]) / 6).toFixed(1)).join(" ");
  return `M${near(p[0], p[0], p[0])}` + p.slice(1).map((q, i) => `C${near(p[i], at(i - 1), q)} ${near(q, at(i + 2), p[i])} ${near(q, q, q)}`).join("");
}
/* A question mark h tall, leaning a little. */
function hook(x, y, h, seed) {
  const wobble = shaky(`${seed}?`);
  const at = ([a, b]) => [x + (a + 0.1 * (1 - b)) * h + wobble() * h * 0.018, y + b * h + wobble() * h * 0.018];
  const dot = at([0.24, 0.95]);
  return stroke([[0.02, 0.24], [0.08, 0.08], [0.28, 0], [0.5, 0.07], [0.55, 0.25], [0.42, 0.42], [0.28, 0.54], [0.25, 0.72]].map(at))
    + stroke([dot, [dot[0] + 0.5, dot[1] + 0.4]]);
}
/* One and a bit turns, spiraling in a little so the ends cross. From 1, an oval, the curve gets squarer toward 0. */
function loop(x, y, w, h, curve, seed) {
  const wobble = shaky(seed), p = [];
  const bend = (v) => Math.sign(v) * Math.abs(v) ** curve;
  const steps = 30, from = -2.2 + wobble() * 0.25;
  for (let i = 0; i <= steps; i++) {
    const t = from + (Math.PI * 2 * 1.09 * i) / steps, size = (1.035 - 0.06 * (i / steps)) / 2;
    p.push([x + w / 2 + bend(Math.cos(t)) * w * size + wobble(), y + h / 2 + bend(Math.sin(t)) * h * size + wobble()]);
  }
  return stroke(p);
}
function moveCard(id) {
  const c = cards.get(id), e = els.get(id);
  if (slipOf(id) && !dragging("card", id)) return tapeDown(c.on);
  e.card.style.left = `${c.x}px`;
  e.card.style.top = `${c.y}px`;
  const p = pinOf(id);
  e.pin.style.left = `${p.x}px`;
  e.pin.style.top = `${p.y}px`;
  drawStringsOf(id);
  tapeDown(id);
}
/* Hang a card's notes under it, each overlapping the one above so the tape holds them on. */
const OVERLAP = 14;
function tapeDown(id) {
  const c = cards.get(id), e = els.get(id);
  if (!c || !e || slipOf(id)) return;
  const notes = tapedUnder(id).filter((n) => els.has(n.id) && !dragging("card", n.id));
  // Room at the foot of each card with a note under it, so the tape covers paper and not buttons.
  e.card.classList.toggle("taped", notes.length > 0);
  notes.forEach((n, i) => els.get(n.id).card.classList.toggle("taped", i < notes.length - 1));
  let above = e.card, y = c.y + e.card.offsetHeight;
  for (const n of notes) {
    const ne = els.get(n.id);
    n.x = c.x + 10;
    n.y = y - OVERLAP;
    ne.card.style.left = `${n.x}px`;
    ne.card.style.top = `${n.y}px`;
    // Later in the page draws on top, so the tape shows over the card above.
    if (above.compareDocumentPosition(ne.card) & Node.DOCUMENT_POSITION_PRECEDING) above.after(ne.card);
    above = ne.card;
    y = n.y + ne.card.offsetHeight;
  }
}
function pinOf(id) {
  const c = cards.get(id);
  return { x: c.x + (c.type === "theory" ? 110 : 100), y: c.y + 10 };
}
const stringsOf = (id) => [...strings.values()].filter((s) => s.from === id || s.to === id);
function drawStringsOf(id) {
  stringsOf(id).forEach((s) => drawString(s.id));
}
function curve(a, b) {
  const sag = Math.min(70, Math.hypot(b.x - a.x, b.y - a.y) * 0.12);
  const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
  return { d: `M${a.x} ${a.y}Q${mx} ${my + sag * 2} ${b.x} ${b.y}`, x: mx, y: my + sag };
}
function svg(tag, cls, parent) {
  const e = document.createElementNS("http://www.w3.org/2000/svg", tag);
  e.setAttribute("class", cls);
  parent.append(e);
  return e;
}
function drawString(id) {
  const s = strings.get(id);
  if (!cards.has(s.from) || !cards.has(s.to)) return;
  let e = knots.get(id);
  if (!e) {
    const g = svg("g", "", $("lines"));
    e = { g, paths: ["shade", "thread", "grab"].map((c) => svg("path", c, g)), label: make("button", "label", $("labels")) };
    e.paths[2].dataset.string = e.label.dataset.string = id;
    knots.set(id, e);
  }
  const c = curve(pinOf(s.from), pinOf(s.to));
  e.paths.forEach((p) => p.setAttribute("d", c.d));
  e.g.dataset.color = colorOf(s);
  e.g.classList.toggle("hunch", s.hunch);
  e.label.hidden = !s.label;
  e.label.textContent = s.label;
  e.label.style.left = `${c.x}px`;
  e.label.style.top = `${c.y}px`;
  relight();
}
function eraseCard(id) {
  const e = els.get(id);
  e?.card.remove();
  e?.pin.remove();
  els.delete(id);
  if (group.has(id) || picked === id) choose(chosen().filter((c) => c !== id));
}
function dropCard(id) {
  const notes = tapedUnder(id), on = slipOf(id);
  cards.delete(id); // first, or erasing could draw it again
  eraseCard(id);
  if (id === padOn) closePad();
  else padTurned();
  notes.forEach((n) => dropCard(n.id)); // the server takes them too
  if (on) tapeDown(on);
  stringsOf(id).forEach((s) => dropString(s.id));
  if (fresh.delete(id)) showFresh();
  if (following === id) follow(null);
  linkUp();
  if (tying === id) tie(null);
  showEmpty();
  relight();
}
const showEmpty = () => ($("empty").hidden = cards.size + areas.size > 0);
function dropString(id) {
  const e = knots.get(id);
  e?.g.remove();
  e?.label.remove();
  knots.delete(id);
  strings.delete(id);
  if (openKnot === id) closeKnot(false);
  relight();
}

/* ---- areas: labeled parts of the cork. A card is in one when its pin is ---- */
function drawArea(id) {
  const a = areas.get(id);
  let e = plots.get(id);
  if (!e) {
    const box = make("section", "area", $("areas"));
    const bar = make("div", "area-bar", box);
    e = { box, title: make("div", "area-title", bar), del: make("button", "area-remove", bar), size: make("div", "area-size", box) };
    box.dataset.id = id;
    Object.assign(e.title, { tabIndex: 0, title: "Drag to move the area and everything in it. Right-click for color." });
    e.title.setAttribute("role", "textbox");
    e.title.setAttribute("aria-label", "Area name");
    e.title.dataset.field = "title";
    e.title.dataset.hint = "Name this area";
    e.del.textContent = "Remove";
    e.del.title = "Remove the area and leave its cards";
    e.size.title = "Drag to resize";
    plots.set(id, e);
  }
  if (!e.title.classList.contains("editing")) {
    if (e.title.textContent !== a.title) e.title.textContent = a.title;
  } else if (a.updated_by !== me) takeIn(e.title, a.title);
  e.box.dataset.color = colorOf(a);
  Object.assign(e.box.style, { left: `${a.x}px`, top: `${a.y}px`, width: `${a.w}px`, height: `${a.h}px` });
  showEmpty();
  relight();
}
function dropArea(id) {
  plots.get(id)?.box.remove();
  plots.delete(id);
  areas.delete(id);
  showEmpty();
  relight();
}
const plotOf = ({ x, y, w, h }) => ({ l: x, t: y, r: x + w, b: y + h });
const holds = (a, id) => {
  const p = pinOf(rootOf(id)), b = plotOf(a);
  return p.x >= b.l && p.x <= b.r && p.y >= b.t && p.y <= b.b;
};
const areasOf = (id) => [...areas.values()].filter((a) => holds(a, id));
/* An area with its cards and any areas wholly inside it. */
function inside(id) {
  const a = areas.get(id), out = plotOf(a);
  const within = [...areas.values()].filter((o) => {
    const b = plotOf(o);
    return o !== a && b.l >= out.l && b.t >= out.t && b.r <= out.r && b.b <= out.b && o.w * o.h < a.w * a.h;
  });
  return [["area", id], ...within.map((o) => ["area", o.id]), ...[...cards.keys()].filter((c) => !slipOf(c) && holds(a, c)).map((c) => ["card", c])];
}
function addArea({ l, t, r, b }) {
  const id = newId();
  edit("new", "area", id, { x: Math.round(l), y: Math.round(t), w: Math.round(r - l), h: Math.round(b - t) });
  startEditing(plots.get(id).title);
}
let drawing = false;
function drawAreas(on) {
  drawing = on;
  document.body.classList.toggle("drawing", on);
  $("new-area").setAttribute("aria-pressed", on);
}
$("new-area").onclick = () => {
  $("add").hidePopover();
  drawAreas(!drawing);
  if (drawing) toast("Drag on the cork to draw the area.");
};

/* ---- camera ---- */
function look() {
  $("world").style.transform = `translate(${cam.x}px,${cam.y}px) scale(${cam.k})`;
  $("world").style.setProperty("--grow", Math.max(1, 0.6 / cam.k)); // area names stay readable from afar
  $("view").style.backgroundPosition = `${cam.x}px ${cam.y}px`;
  placePings();
}
const toWorld = (x, y) => ({ x: (x - cam.x) / cam.k, y: (y - cam.y) / cam.k });
function zoom(k, x = innerWidth / 2, y = innerHeight / 2) {
  k = Math.min(2, Math.max(0.15, k));
  cam.x = x - ((x - cam.x) * k) / cam.k;
  cam.y = y - ((y - cam.y) * k) / cam.k;
  cam.k = k;
  look();
}
function boxOf(id) {
  const c = cards.get(id), el = els.get(id).card;
  return { l: c.x, t: c.y, r: c.x + el.offsetWidth, b: c.y + el.offsetHeight };
}
const around = (boxes) => boxes.reduce((a, b) => (
  { l: Math.min(a.l, b.l), t: Math.min(a.t, b.t), r: Math.max(a.r, b.r), b: Math.max(a.b, b.b) }));
const stackOf = (id) => around([boxOf(id), ...tapedUnder(id).map((n) => boxOf(n.id))]); // a card with the notes under it
const touching = (a, b, gap = 0) => a.l < b.r + gap && b.l < a.r + gap && a.t < b.b + gap && b.t < a.b + gap;
const everything = () => [...[...cards.keys()].filter(shown).map(boxOf), ...[...areas.values()].map((a) => ({ ...plotOf(a), t: a.y - 40 }))]; // with their names
function fit(boxes = everything()) {
  if (boxes.length) {
    const b = around(boxes);
    const top = $("plate").getBoundingClientRect().bottom + 14, bottom = 80, side = 30;
    cam.k = Math.min(1, Math.max(0.15, Math.min((innerWidth - side * 2) / (b.r - b.l), (innerHeight - top - bottom) / (b.b - b.t))));
    cam.x = innerWidth / 2 - ((b.l + b.r) / 2) * cam.k;
    cam.y = top + (innerHeight - top - bottom) / 2 - ((b.t + b.b) / 2) * cam.k;
  }
  look();
}
let landing;
function flyTo(x, y) {
  $("view").classList.add("flying");
  clearTimeout(landing);
  landing = setTimeout(land, 400);
  cam.k = Math.max(cam.k, 0.8);
  cam.x = innerWidth / 2 - x * cam.k;
  cam.y = innerHeight / 2 - y * cam.k;
  look();
}
const land = () => $("view").classList.remove("flying");
const middleOf = (id) => ({ x: cards.get(id).x + 100, y: cards.get(id).y + els.get(id).card.offsetHeight / 2 });
const onScreen = (p, edge = 0) => {
  const x = p.x * cam.k + cam.x, y = p.y * cam.k + cam.y;
  return x >= edge && y >= edge && x <= innerWidth - edge && y <= innerHeight - edge;
};
function flyToCard(id) {
  unveil([id]);
  const p = middleOf(id);
  flyTo(p.x, p.y);
  pick(id);
}
/* After an undo, go to what changed unless some of it is already in sight. */
function reveal(steps) {
  const ids = steps.flatMap((s) => (s.op === "move" ? s.items.map((i) => i[1]) : strings.get(s.id)?.from || s.id));
  const spots = ids.filter((id) => cards.has(id) || areas.has(id)).map((id) => {
    const a = areas.get(id);
    return a ? { x: a.x + a.w / 2, y: a.y + a.h / 2 } : { ...middleOf(id), id };
  });
  if (!spots.length || spots.some((p) => onScreen(p, 40))) return;
  spots[0].id ? flyToCard(spots[0].id) : flyTo(spots[0].x, spots[0].y);
}
$("view").addEventListener("wheel", (e) => {
  e.preventDefault();
  land();
  const unit = e.deltaMode === 1 ? 16 : 1;
  // A mouse wheel counts in lines in Firefox, and in big steps elsewhere. A trackpad does neither.
  if (e.ctrlKey || e.metaKey || (e.deltaX === 0 && (e.deltaMode === 1 || Math.abs(e.deltaY) >= 100))) {
    zoom(cam.k * Math.exp(-Math.max(-60, Math.min(60, e.deltaY * unit)) * (e.ctrlKey ? 0.01 : 0.004)), e.clientX, e.clientY);
  } else {
    cam.x -= e.deltaX * unit;
    cam.y -= e.deltaY * unit;
    look();
  }
}, { passive: false });
$("in").onclick = () => zoom(cam.k * 1.25);
$("out").onclick = () => zoom(cam.k / 1.25);
$("fit").onclick = () => fit();

/* ---- pointer: drag cards, drag string, pan, pinch ---- */
const touches = new Map();
let press = null;
function longPress(id, x, y) {
  endDrag(null);
  if (past) return;
  navigator.vibrate?.(15);
  areas.has(id) ? showColors("area", id, x, y) : id ? showColors("card", id, x, y) : ping(x, y);
}
let drag = null, pinch = null, temp = null, lastSent = 0;
const dragging = (kind, id) => Boolean(drag?.moved && drag.items?.some((i) => i[0] === kind && i[1] === id));
/* A dashed box on the cork, from where the drag began to the pointer. */
let frame = null;
function drawFrame(d, e) {
  const a = toWorld(d.sx, d.sy), b = toWorld(e.clientX, e.clientY);
  const r = { l: Math.min(a.x, b.x), t: Math.min(a.y, b.y), r: Math.max(a.x, b.x), b: Math.max(a.y, b.y) };
  frame ||= make("div", "frame", $("world"));
  Object.assign(frame.style, { left: `${r.l}px`, top: `${r.t}px`, width: `${r.r - r.l}px`, height: `${r.b - r.t}px` });
  return r;
}
$("view").addEventListener("pointerdown", (e) => {
  closeColors();
  closeMaker();
  land();
  if (e.button || (e.ctrlKey && e.pointerType === "mouse")) return; // right-click, or its Mac twin
  if (e.altKey && !past) {
    e.preventDefault();
    return ping(e.clientX, e.clientY);
  }
  if (pinch && touches.size > 1) return; // a third finger
  touches.set(e.pointerId, e);
  if (touches.size === 2) {
    endDrag(null);
    const [a, b] = [...touches.values()];
    pinch = { d: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY), k: cam.k };
    return;
  }
  if (e.target.closest("button:not(.pin), .editing, [data-string]")) return;
  blurEditing();
  closeKnot(true);
  const pin = e.target.closest(".pin");
  const card = e.target.closest(".card");
  const at = { sx: e.clientX, sy: e.clientY, moved: false, target: e.target, shift: e.shiftKey };
  const area = e.target.closest(".area");
  if (past) drag = { mode: "pan", x: cam.x, y: cam.y, ...at }; // look, don't touch
  else if (drawing) drag = { mode: "area", ...at };
  else if (pin) drag = { mode: "tie", id: pin.dataset.id, ...at };
  else if (card) {
    const id = card.dataset.id, slip = Boolean(slipOf(id));
    // A note pulls off on its own. Its card's other notes ride along with the card.
    const ids = !slip && group.has(id) ? [...group].filter((i) => !slipOf(i)) : [id];
    drag = { mode: "card", id, slip, items: placesOf(ids.map((i) => ["card", i])), ...at };
  } else if (e.target.closest(".area-size")) {
    const { w, h } = areas.get(area.dataset.id);
    drag = { mode: "size", id: area.dataset.id, w, h, ...at };
  } else if (area) {
    drag = { mode: "move", id: area.dataset.id, items: placesOf(inside(area.dataset.id)), ...at };
  } else if (e.shiftKey) drag = { mode: "box", had: chosen(), ...at };
  else drag = { mode: "pan", x: cam.x, y: cam.y, ...at };
  if (e.pointerType === "touch") press = setTimeout(longPress, 550, drag.id, e.clientX, e.clientY);
  $("view").setPointerCapture(e.pointerId);
  e.preventDefault();
});
$("view").addEventListener("pointermove", (e) => {
  if (touches.has(e.pointerId)) touches.set(e.pointerId, e);
  if (pinch && touches.size === 2) {
    const [a, b] = [...touches.values()];
    const d = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
    return zoom((pinch.k * d) / pinch.d, (a.clientX + b.clientX) / 2, (a.clientY + b.clientY) / 2);
  }
  if (!drag) {
    if (tying) stretch(tying, e);
    return;
  }
  const dx = e.clientX - drag.sx, dy = e.clientY - drag.sy;
  if (!drag.moved && Math.hypot(dx, dy) < 5) return;
  drag.moved = true;
  clearTimeout(press);
  if (drag.mode === "pan") {
    $("view").classList.add("panning");
    cam.x = drag.x + dx;
    cam.y = drag.y + dy;
    look();
  } else if (drag.mode === "size") {
    const a = areas.get(drag.id);
    if (!a) return (drag = null);
    a.w = Math.max(120, Math.round(drag.w + dx / cam.k));
    a.h = Math.max(80, Math.round(drag.h + dy / cam.k));
    drawArea(drag.id);
  } else if (drag.mode === "area") {
    drag.box = drawFrame(drag, e);
  } else if (drag.items) {
    const there = moved(drag, dx, dy);
    if (!there.length) return (drag = null);
    there.forEach(([kind, id]) => kind === "card" && els.get(id).card.classList.add("held"));
    place(there);
    if (drag.slip) {
      const over = cardAt(e, drag.id);
      els.forEach((x, id) => x.card.classList.toggle("target", id === over && id !== cards.get(drag.id)?.on));
      if (slipOf(drag.id)) tapeDown(cards.get(drag.id).on); // close the gap it left
    }
    if (Date.now() - lastSent > 60) {
      lastSent = Date.now();
      if (live) sendPlaces(there);
    }
  } else if (drag.mode === "box") {
    const r = drawFrame(drag, e);
    drag.hits = [...new Set([...drag.had, ...[...cards.keys()].filter((id) => !slipOf(id) && shown(id) && touching(r, boxOf(id)))])];
    els.forEach((x, id) => x.card.classList.toggle("chosen", drag.hits.includes(id)));
  } else stretch(drag.id, e);
});
const moved = (d, dx, dy) => d.items.filter(([kind, id]) => storeOf(kind).has(id))
  .map(([kind, id, x, y]) => [kind, id, Math.round(x + dx / cam.k), Math.round(y + dy / cam.k)]);
/* The card under the pointer. String and notes go to the card a note is taped under. */
function cardAt(e, skip) {
  for (const el of document.elementsFromPoint(e.clientX, e.clientY)) {
    const hit = el.closest(".card, .pin");
    if (hit && hit.dataset.id !== skip) return rootOf(hit.dataset.id);
  }
  return null;
}
function stretch(from, e) {
  if (!cards.has(from)) return;
  temp ||= svg("path", "thread", $("lines"));
  temp.dataset.color = colorFor(me);
  temp.setAttribute("d", curve(pinOf(from), toWorld(e.clientX, e.clientY)).d);
  const over = cardAt(e);
  els.forEach((x, id) => x.card.classList.toggle("target", id === over && id !== from));
}
function tie(id) {
  tying = id;
  els.forEach((x, i) => {
    x.pin.classList.toggle("tying", i === id);
    x.card.classList.remove("target");
  });
  temp?.remove();
  temp = null;
}
function join(a, b) {
  tie(null);
  if (!b || a === b || !cards.has(a) || !cards.has(b)) return;
  const old = [...strings.values()].find((s) => (s.from === a && s.to === b) || (s.from === b && s.to === a));
  const id = old?.id || newId();
  if (!old) edit("new", "string", id, { from: a, to: b, label: "", hunch: false });
  showKnot(id);
}
function endDrag(e) {
  clearTimeout(press);
  const d = drag;
  drag = null;
  $("view").classList.remove("panning");
  if (!d) return;
  if (d.mode === "size" && d.moved && areas.has(d.id)) {
    const { w, h } = areas.get(d.id);
    edit("put", "area", d.id, { w, h }, { before: { w: d.w, h: d.h } });
  }
  if (d.items) {
    d.items.forEach(([, id]) => els.get(id)?.card.classList.remove("held"));
    const there = placesOf(d.items);
    if (d.slip && d.moved && there.length) loosen(d, e);
    else if (d.moved && there.length) shift(there, d.items.filter(([kind, id]) => storeOf(kind).has(id)));
  }
  frame?.remove();
  frame = null;
  if (d.mode === "box" && d.moved) return choose(d.hits);
  if (d.mode === "area") {
    if (!e) return;
    drawAreas(false);
    // A plain click gets a middling one.
    const { x, y } = toWorld(d.sx, d.sy), b = d.box || { l: x, t: y, r: x + 500, b: y + 350 };
    return addArea({ ...b, r: Math.max(b.r, b.l + 120), b: Math.max(b.b, b.t + 80) });
  }
  if (!e) return tie(null);
  if (d.mode === "tie") {
    if (d.moved) cardAt(e) ? join(d.id, cardAt(e)) : offerCard(d.id, e);
    else if (tying) join(tying, d.id);
    else tie(d.id);
  } else if (!d.moved && !past) {
    if (tying) return join(tying, d.mode === "card" ? d.id : null);
    if (d.shift) {
      const had = chosen();
      if (d.mode === "card" && !d.slip) choose(had.includes(d.id) ? had.filter((id) => id !== d.id) : [...had, d.id]);
      return;
    }
    pick(d.mode === "card" ? d.id : null);
    if (d.mode === "pan") follow(null);
    const to = d.target.closest(".mention")?.dataset.to;
    if (cards.has(to)) return flyToCard(to);
    const field = d.target.closest("[data-field]");
    if (field) startEditing(field);
  }
}
for (const type of ["pointerup", "pointercancel"]) {
  $("view").addEventListener(type, (e) => {
    touches.delete(e.pointerId);
    if (pinch) {
      if (!touches.size) pinch = null;
      return;
    }
    endDrag(type === "pointerup" ? e : null);
  });
}
// Otherwise a right-click on a card's words starts editing them instead of opening the menu.
$("view").addEventListener("mousedown", (e) => {
  if ((e.button === 2 || e.ctrlKey) && !e.target.closest(".editing")) e.preventDefault();
});
$("view").addEventListener("contextmenu", (e) => {
  if (e.target.closest(".editing")) return; // leave spell check alone
  e.preventDefault();
  if (past) return;
  const string = e.target.closest("[data-string]");
  const card = e.target.closest(".card, .pin");
  const area = e.target.closest(".area");
  if (area) showColors("area", area.dataset.id, e.clientX, e.clientY);
  else if (string) showColors("string", string.dataset.string, e.clientX, e.clientY);
  else if (card) showColors("card", card.dataset.id, e.clientX, e.clientY);
  else if (!e.target.closest("button")) addWhenLetGo(e);
});
$("view").addEventListener("dblclick", (e) => {
  if (past || e.altKey || e.target.closest(".card, .pin, .area, button, [data-string]")) return;
  const p = toWorld(e.clientX, e.clientY);
  addCard("note", p.x - 100, p.y - 20);
});
$("view").addEventListener("click", (e) => {
  const opening = !e.altKey && e.target.closest(".ear");
  if (opening) return openPad(opening.closest(".card").dataset.id, padPage, true);
  if (past || e.altKey) return; // that was a ping
  const remove = e.target.closest(".remove");
  const string = e.target.closest("[data-string]");
  if (string) return showKnot(string.dataset.string, e);
  // Pointer taps on a pin are handled above; detail 0 means the keyboard did it.
  const pin = e.target.closest(".pin");
  if (pin && e.detail === 0) return tying ? join(tying, pin.dataset.id) : tie(pin.dataset.id);
  const type = e.target.closest(".kind");
  if (type) {
    const at = type.getBoundingClientRect(); // the keyboard gives no place of its own
    return showColors("card", type.closest(".card").dataset.id, at.left, at.bottom);
  }
  const adding = e.target.closest(".add-note");
  if (adding) return addNote(adding.closest(".card").dataset.id);
  const start = e.target.closest(".follow");
  if (start) return follow(start.closest(".card").dataset.id);
  if (e.target.closest(".area-remove")) {
    const id = e.target.closest(".area").dataset.id;
    const entry = edit("del", "area", id);
    return toast("Area removed. Its cards are still here.", () => reverse(entry, done, undone));
  }
  if (!remove) return;
  removeCards([remove.closest(".card").dataset.id]);
});
/* A note let go of: onto another card it tapes there, away from its own it comes untaped,
   and close to where it was it goes back. */
function loosen(d, e) {
  const id = d.id, c = cards.get(id), [, , x0, y0] = d.items[0];
  els.forEach((x) => x.card.classList.remove("target"));
  const over = e && cardAt(e, id), was = { on: c.on, x: x0, y: y0 };
  if (over && over !== c.on) return edit("put", "card", id, { on: over }, { before: was });
  if (!over && Math.hypot(c.x - x0, c.y - y0) > 60) return edit("put", "card", id, { on: "", x: c.x, y: c.y }, { before: was });
  Object.assign(c, { x: x0, y: y0 });
  if (cards.has(c.on)) tapeDown(c.on);
}
function addNote(id) {
  const on = rootOf(id), c = cards.get(on), note = newId();
  if (!c) return;
  edit("new", "card", note, { type: "note", on, x: c.x + 10, y: c.y });
  unveil([note]);
  pick(note);
  startEditing(els.get(note).text);
  return note;
}
function removeCards(ids) {
  const what = ids.length > 1 ? `${ids.length} cards` : nameOf(cards.get(ids[0]));
  const entry = together(() => ids.filter((id) => !ids.includes(slipOf(id))).forEach((id) => edit("del", "card", id))); // notes go with their card
  toast(`${what} removed.`, () => reverse(entry, done, undone));
}

/* ---- picking: one card shows its buttons, several make a group ---- */
const chosen = () => (picked ? [picked] : [...group]);
const pick = (id) => choose(id ? [id] : []);
function choose(ids) {
  picked = ids.length === 1 ? ids[0] : null;
  group = new Set(ids.length > 1 ? ids : []);
  els.forEach((e, id) => {
    e.card.classList.toggle("picked", id === picked);
    e.card.classList.toggle("lift", Boolean(picked) && id !== picked && rootOf(id) === rootOf(picked)); // a card and its notes rise together
    e.card.classList.toggle("chosen", group.has(id));
  });
  $("group").hidden = !group.size;
  $("group-size").textContent = `${group.size} cards`;
  $("group").querySelector("[data-act=connect]").hidden = group.size !== 2;
  if (picked && !past) markSeen(picked);
  if (picked && padOn && rootOf(picked) !== padOn) openPad(picked); // the pad follows what you pick
}
$("group").onclick = ({ target }) => {
  const ids = [...group].filter((id) => cards.has(id));
  const act = target.dataset.act, at = target.getBoundingClientRect();
  const loose = ids.filter((id) => !slipOf(id)); // a taped note goes where its card does
  if (act === "tidy" && loose.length) shift(inRows(loose));
  if (act === "spread") spread(loose);
  if (act === "area") {
    const b = around(ids.map(stackOf));
    addArea({ l: b.l - 40, t: b.t - 30, r: b.r + 40, b: b.b + 40 });
  }
  if (act === "connect") showLink(...ids);
  if (act === "style") showColors("card", ids[0], at.left, at.bottom);
  if (act === "remove") removeCards(ids);
  if (act === "clear") choose([]);
};
/* Even rows that keep the rough order the cards are in now. */
function inRows(ids, corner = around(ids.map(boxOf))) {
  const across = Math.ceil(Math.sqrt(ids.length * 1.5));
  const order = ids.map((id) => cards.get(id)).sort((a, b) => a.y - b.y);
  const items = [];
  let y = Math.round(corner.t);
  while (order.length) {
    const row = order.splice(0, across).sort((a, b) => a.x - b.x);
    row.forEach((c, i) => items.push(["card", c.id, Math.round(corner.l) + i * 250, y]));
    y += Math.max(...row.map((c) => stackOf(c.id)).map((b) => b.b - b.t)) + 40;
  }
  return items;
}
/* Move each overlapping card to the nearest free spot. The ones that fit stay put. */
function spread(ids) {
  const going = new Set(ids), items = [];
  const taken = [...cards.keys()].filter((id) => !going.has(id) && !slipOf(id)).map(stackOf);
  const order = ids.map((id) => cards.get(id)).sort((a, b) => a.y - b.y || a.x - b.x);
  for (const c of order) {
    const b = stackOf(c.id);
    const free = (dx, dy) => {
      const at = { l: b.l + dx, t: b.t + dy, r: b.r + dx, b: b.b + dy };
      return !taken.some((t) => touching(at, t, 16)) && at;
    };
    let at = free(0, 0);
    for (let far = 40; !at; far += 40) {
      const turns = Math.ceil(far / 8);
      for (let i = 0; i < turns && !at; i++) {
        const angle = (i / turns) * 2 * Math.PI;
        at = free(Math.round(far * Math.cos(angle)), Math.round(far * Math.sin(angle)));
      }
    }
    taken.push(at);
    if (at.l !== b.l || at.t !== b.t) items.push(["card", c.id, at.l, at.t]);
  }
  items.length ? shift(items) : toast("Nothing overlaps.");
}

/* ---- new card on the end of a string ---- */
function offerCard(from, e) {
  if (!document.elementFromPoint(e.clientX, e.clientY)?.closest("#view")) return tie(null);
  const p = toWorld(e.clientX, e.clientY);
  // The string stays up, loose end and all, until a kind of card is chosen.
  els.forEach((x) => x.card.classList.remove("target"));
  const box = $("maker");
  box.hidden = false;
  box.style.left = 0; // full width, to measure
  box.style.left = `${Math.max(8, Math.min(innerWidth - box.offsetWidth - 8, e.clientX - box.offsetWidth / 2))}px`;
  box.style.top = `${Math.max(8, Math.min(innerHeight - box.offsetHeight - 8, e.clientY + 10))}px`;
  box.onclick = ({ target: { dataset: { type } } }) => {
    if (!type) return;
    closeMaker();
    if (!cards.has(from)) return;
    together(() => {
      const id = addCard(type, p.x - (type === "theory" ? 110 : 100), p.y - 10);
      edit("new", "string", newId(), { from, to: id, label: "", hunch: false });
    });
  };
  box.querySelector("button").focus();
}
function closeMaker() {
  if ($("maker").hidden) return;
  $("maker").hidden = true;
  tie(null);
}

/* ---- search and follow: both dim whatever is beside the point ---- */
let following = null, linking = null, steps = 1, hits = [], hit = -1, lighting = 0;
function relight() {
  lighting ||= requestAnimationFrame(() => {
    lighting = 0;
    showFilter();
    const words = $("finder").hidden ? "" : $("find").value.trim().toLowerCase();
    if (linking) showChain();
    const lit = linking ? new Set(chain(...linking)) : following ? within(following, steps) : words ? search(words) : null;
    const dim = (id) => Boolean(lit) && !lit.has(id) && !lit.has(slipOf(id));
    els.forEach((e, id) => {
      e.card.classList.toggle("off", !shown(id));
      e.pin.classList.toggle("off", !shown(id));
      e.card.classList.toggle("dim", dim(id));
      e.pin.classList.toggle("dim", dim(id));
      e.card.classList.toggle("found", !following && !linking && id === hits[hit]);
    });
    knots.forEach((e, id) => {
      const s = strings.get(id), off = dim(s.from) || dim(s.to);
      const away = !shown(s.from) || !shown(s.to);
      e.g.classList.toggle("off", away);
      e.label.classList.toggle("off", away);
      e.g.classList.toggle("dim", off);
      e.label.classList.toggle("dim", off);
    });
  });
}
function within(id, far) {
  const lit = new Set([id]);
  for (let i = 0; i < far; i++) {
    for (const from of [...lit]) stringsOf(from).forEach((s) => lit.add(s.from).add(s.to));
  }
  return lit;
}
/* The shortest run of cards tied from a to b, or null. */
function chain(a, b) {
  const ties = new Map();
  for (const { from, to } of strings.values()) {
    for (const [x, y] of [[from, to], [to, from]]) ties.has(x) ? ties.get(x).push(y) : ties.set(x, [y]);
  }
  const cameFrom = new Map([[a, null]]);
  for (const id of cameFrom.keys()) { // grows as it goes, nearest first
    if (id === b) {
      const path = [];
      for (let at = b; at; at = cameFrom.get(at)) path.unshift(at);
      return path;
    }
    for (const next of ties.get(id) || []) if (!cameFrom.has(next)) cameFrom.set(next, id);
  }
  return null;
}
function showLink(a, b) {
  const path = chain(a, b);
  if (!path) return toast("Nothing ties those two together yet.");
  follow(null);
  closeFinder();
  choose([]);
  linking = [a, b];
  unveil(path);
  showChain();
  land();
  fit(path.map(boxOf));
  relight();
}
/* Redone on every change, since someone may tie a shorter way or cut this one. */
function showChain() {
  const path = cards.has(linking[0]) && cards.has(linking[1]) && chain(...linking);
  if (!path) {
    follow(null);
    return toast("That connection was cut.");
  }
  $("trail").hidden = false;
  $("trail-what").textContent = path.length === 2 ? "Tied directly:" : `${path.length - 1} strings apart:`;
  $("trail-name").textContent = path.map((id) => nameOf(cards.get(id))).join(" → ");
  $("trail-far").hidden = true;
}
function follow(id) {
  if (id) closeFinder();
  linking = null;
  following = id;
  $("trail").hidden = !id;
  $("trail-far").hidden = false;
  $("trail-what").textContent = "Following";
  if (id) {
    $("trail-name").textContent = cards.get(id).title || HINTS[cards.get(id).type][0];
    $("further").checked = steps === 2;
  }
  relight();
}
$("further").onchange = (e) => { steps = e.target.checked ? 2 : 1; relight(); };
$("stop").onclick = () => follow(null);

function search(words) {
  const was = hits[hit];
  hits = [...cards.values()]
    .filter((c) => [c.title, c.text, c.author, c.stamp, HINTS[c.type][0], pads[c.id]?.text, ...stringsOf(c.id).map((s) => s.label),
      ...areasOf(c.id).map((a) => a.title)]
      .join("\n").toLowerCase().includes(words))
    .sort((a, b) => a.y - b.y || a.x - b.x)
    .map((c) => c.id);
  hit = hits.indexOf(was);
  countHits();
  return new Set(hits);
}
function countHits() {
  $("count").textContent = !$("find").value.trim() ? "" : !hits.length ? "None" : hit < 0 ? `${hits.length} found` : `${hit + 1} of ${hits.length}`;
}
function openFinder() {
  follow(null);
  closeKnot(true);
  $("finder").hidden = false;
  $("find").select();
  relight();
}
function closeFinder() {
  $("finder").hidden = true;
  hits = [];
  hit = -1;
  relight();
}
$("search").onclick = () => ($("finder").hidden ? openFinder() : closeFinder());
$("find").oninput = () => { hit = -1; hits = []; countHits(); relight(); };
$("find").onkeydown = (e) => {
  if (e.key !== "Enter" || composing(e)) return;
  e.preventDefault();
  const words = e.target.value.trim().toLowerCase();
  if (words) search(words);
  if (!hits.length) return;
  hit = e.shiftKey ? (hit <= 0 ? hits.length : hit) - 1 : (hit + 1) % hits.length;
  countHits();
  flyToCard(hits[hit]);
  relight();
};
$("close-finder").onclick = closeFinder;

/* ---- new since you last looked: remembered per device ---- */
const seenKey = `board-seen:${base}`;
const fresh = new Set();
let seenUpTo = "";
try {
  const saved = JSON.parse(localStorage.getItem(seenKey));
  seenUpTo = saved?.at || "";
  saved?.left.forEach((id) => fresh.add(id));
} catch { /* start over */ }
/* Compares the server's own times, so a wrong clock here doesn't matter. */
function findFresh() {
  for (const id of [...fresh]) cards.has(id) || fresh.delete(id);
  let latest = seenUpTo;
  cards.forEach((c) => {
    if (!c.updated) return;
    if (seenUpTo && c.updated > seenUpTo && c.updated_by !== me) fresh.add(c.id);
    if (c.updated > latest) latest = c.updated;
  });
  // An empty board still counts as a visit.
  seenUpTo = latest || "0";
}
function noteChange(item, was) {
  if (item.updated === was?.updated) return; // only moved
  if (item.updated > seenUpTo) seenUpTo = item.updated;
  if (item.updated_by === me) fresh.delete(item.id);
  else if (document.hidden || past) fresh.add(item.id);
  showFresh();
}
function markSeen(id) {
  if (!fresh.delete(id)) return;
  els.get(id)?.card.classList.remove("fresh");
  showFresh();
}
function showFresh() {
  localStorage.setItem(seenKey, JSON.stringify({ at: seenUpTo, left: [...fresh] }));
  $("news").hidden = !fresh.size || Boolean(past);
  $("next-new").textContent = `${fresh.size} new`;
}
$("next-new").onclick = () => {
  const [next] = [...fresh].sort((a, b) => (cards.get(a).updated < cards.get(b).updated ? -1 : 1));
  if (next) flyToCard(next);
};
$("all-seen").onclick = () => [...fresh].forEach(markSeen);

/* ---- filter: show only some cards, just for you. Rows narrow each other; choices in a row add up ---- */
const MARKS = { important: "Important" };
const filter = { marks: new Set(), types: new Set(), authors: new Set() };
const filtering = () => Object.values(filter).some((row) => row.size);
function passes(c) {
  const { marks, types, authors } = filter;
  return (!marks.size || [...marks].some((m) => c[m])) && (!types.size || types.has(c.type)) && (!authors.size || authors.has(c.author));
}
/* A card shows with its notes when it or any of them passes the filter. */
function shown(id) {
  const c = cards.get(rootOf(id));
  return Boolean(c) && (passes(c) || tapedUnder(c.id).some(passes));
}
function clearFilter() {
  Object.values(filter).forEach((row) => row.clear());
  relight();
}
/* Show everything again if any of these would be hidden. */
function unveil(ids) {
  if (!filtering() || ids.every(shown)) return;
  clearFilter();
  toast("Filter cleared, to show a card it was hiding.");
}
function showFilter() {
  const on = filtering();
  $("filter").setAttribute("aria-pressed", on);
  $("filtered").hidden = !on;
  if (on) {
    $("filtered-count").textContent = `${[...cards.keys()].filter(shown).length} of ${cards.size} cards`;
    const names = [[...filter.marks].map((m) => MARKS[m]), [...filter.types].map((t) => HINTS[t][0]), [...filter.authors]];
    $("filtered-what").textContent = names.filter((row) => row.length).map((row) => row.join(" or ")).join(", ");
    if (!chosen().every(shown)) choose(chosen().filter(shown));
  }
  if ($("filters").matches(":popover-open")) fillFilter();
}
function fillFilter() {
  const all = [...cards.values()], had = document.activeElement?.dataset.pick;
  const authors = [...new Set([...all.map((c) => c.author), ...filter.authors])].filter(Boolean).sort((a, b) => a.localeCompare(b));
  const rows = {
    marks: Object.entries(MARKS).map(([m, name]) => [m, name, all.filter((c) => c[m]).length]),
    types: Object.entries(HINTS).map(([t, [name]]) => [t, name, all.filter((c) => c.type === t).length]),
    authors: authors.map((a) => [a, a, all.filter((c) => c.author === a).length]),
  };
  for (const [row, choices] of Object.entries(rows)) {
    $(`filter-${row}`).replaceChildren(...choices.map(([value, name, n]) => {
      const b = make("button", "");
      b.textContent = `${name} ${n}`;
      b.setAttribute("aria-label", `${name}, ${n} card${n === 1 ? "" : "s"}`);
      b.dataset.pick = `${row} ${value}`;
      if (row === "authors") b.dataset.color = colorFor(value);
      b.setAttribute("aria-pressed", filter[row].has(value));
      b.disabled = !n && !filter[row].has(value);
      b.onclick = () => {
        filter[row].delete(value) || filter[row].add(value);
        relight();
      };
      return b;
    }));
  }
  $("filter-none").disabled = !filtering();
  if (had) [...$("filters").querySelectorAll("button")].find((b) => b.dataset.pick === had)?.focus();
}
$("filters").addEventListener("beforetoggle", (e) => {
  if (e.newState !== "open") return;
  blurEditing();
  closeKnot(true);
  tie(null);
  fillFilter();
});
$("filter-none").onclick = $("filter-clear").onclick = clearFilter;
function cardActions(ids) {
  const marked = ids.every((id) => cards.get(id).important);
  const actions = [[marked ? "Not important" : "Mark as important", () => change("card", ids, { important: !marked })]];
  if (ids.length === 1) {
    actions.unshift(["Add a note", () => addNote(ids[0])], ["Open the pad", () => openPad(ids[0], padPage, true)]);
    const link = `${location.origin}${base}#card=${ids[0]}`;
    actions.push(["Copy link", () => copyText(link, "Link copied. It opens the board at this card.")]);
  }
  $("card-acts").replaceChildren(...actions.map(([label, act]) => {
    const b = make("button", "");
    b.textContent = label;
    b.onclick = () => { closeColors(); act(); };
    return b;
  }));
}

/* ---- pings: "look here", in your color, gone in a few seconds ---- */
const pings = new Set();
function ping(x, y) {
  const p = toWorld(x, y);
  p.x = Math.round(p.x);
  p.y = Math.round(p.y);
  showPing(p.x, p.y, me);
  signal({ op: "ping", ...p });
}
function showPing(x, y, name) {
  const p = { x, y, ring: make("div", "ping", $("pings")), arrow: make("button", "arrow", $("arrows")) };
  p.ring.dataset.color = p.arrow.dataset.color = colorFor(name);
  make("span", "", p.ring).textContent = name;
  p.point = make("i", "", p.arrow);
  make("span", "", p.arrow).textContent = name;
  p.arrow.setAttribute("aria-label", `Go to where ${name || "someone"} is pointing`);
  p.arrow.onclick = () => flyTo(x, y);
  pings.add(p);
  placePings();
  setTimeout(() => {
    p.ring.remove();
    p.arrow.remove();
    pings.delete(p);
  }, 6000);
}
function placePings() {
  for (const p of pings) {
    const x = p.x * cam.k + cam.x, y = p.y * cam.k + cam.y;
    p.ring.style.left = `${x}px`;
    p.ring.style.top = `${y}px`;
    p.arrow.hidden = onScreen(p);
    if (p.arrow.hidden) continue;
    const cx = innerWidth / 2, cy = innerHeight / 2, dx = x - cx, dy = y - cy;
    const reach = Math.min((cx - 70) / Math.abs(dx || 1), (cy - 90) / Math.abs(dy || 1));
    p.arrow.style.left = `${cx + dx * reach}px`;
    p.arrow.style.top = `${cy + dy * reach}px`;
    p.point.style.transform = `rotate(${Math.atan2(dy, dx)}rad)`;
  }
}
addEventListener("resize", placePings);

/* ---- mentions: [[a card's title]] in a card's text links to it ---- */
const MENTION = /\[\[([^[\]\n]{1,120})\]\]/g;
const plain = (title) => title.trim().toLowerCase();
/* The box's own words. Mentions become links in linkUp, once every title is known. */
function paint(box, value) {
  box.raw = value;
  box.links = "";
  box.textContent = value;
}
let linkingUp = 0;
function linkUp() {
  linkingUp ||= requestAnimationFrame(() => {
    linkingUp = 0;
    const named = new Map();
    cards.forEach((c) => c.title && !named.has(plain(c.title)) && named.set(plain(c.title), c.id));
    cards.forEach((c, id) => {
      const box = els.get(id)?.text;
      if (!c.text.includes("[[") || !box || box.classList.contains("editing")) return;
      const parts = c.text.split(MENTION); // odd ones are titles
      const links = `to ${parts.filter((_, i) => i % 2).map((t) => named.get(plain(t)) || "")}`;
      if (parts.length < 2 || box.links === links) return;
      box.links = links;
      box.replaceChildren(...parts.map((t, i) => {
        if (i % 2 === 0) return t;
        const link = make("span", "mention");
        const to = named.get(plain(t));
        link.textContent = t;
        if (to) link.dataset.to = to;
        link.title = to ? "Go to this card" : "No card has this title";
        return link;
      }));
    });
  });
}
/* A new title is carried into the cards that mention the old one, as part of the same undo. */
function renameMentions(id, old, title, run) {
  const taken = [...cards.values()].some((c) => c.id !== id && plain(c.title) === plain(old));
  if (!old.trim() || !title.trim() || /[[\]\n]/.test(title) || plain(old) === plain(title) || taken) return;
  const entry = done.at(-1)?.run === run ? done.at(-1) : null;
  gathering = [];
  cards.forEach((c) => {
    const text = c.text.replace(MENTION, (all, t) => (plain(t) === plain(old) ? `[[${title.trim()}]]` : all));
    if (text !== c.text && text.length <= 4000) edit("put", "card", c.id, { text });
  });
  if (entry) entry.push(...gathering);
  else if (gathering.length) done.push(gathering);
  gathering = null;
}
/* After "[[", offer titles that fit what's typed so far. */
let offered = null;
function offerMentions(box) {
  const at = getSelection(), node = at.anchorNode;
  const typed = at.isCollapsed && node?.nodeType === 3 && box.contains(node) && node.data.slice(0, at.anchorOffset).match(/\[\[([^[\]\n]*)$/);
  if (!typed) return closeMentions();
  const words = plain(typed[1]), own = ownerOf(box);
  const titles = [...new Set([...cards.values()].filter((c) => c.id !== own && !/[[\]\n]/.test(c.title)).map((c) => c.title.trim()))]
    .filter((t) => t && plain(t).includes(words))
    .sort((a, b) => plain(b).startsWith(words) - plain(a).startsWith(words) || a.localeCompare(b)).slice(0, 6);
  if (!titles.length) return closeMentions();
  offered = { box, at: 0 };
  $("mentions").replaceChildren(...titles.map((t, i) => {
    const b = make("button", "");
    b.id = `mention-${i}`;
    b.setAttribute("role", "option");
    b.textContent = t;
    b.tabIndex = -1;
    return b;
  }));
  box.setAttribute("aria-controls", "mentions");
  markOffer(0);
  const spot = at.getRangeAt(0).getBoundingClientRect();
  $("mentions").hidden = false;
  $("mentions").style.left = 0; // full width, to measure
  $("mentions").style.left = `${Math.max(8, Math.min(innerWidth - $("mentions").offsetWidth - 8, spot.left))}px`;
  $("mentions").style.top = `${Math.max(8, Math.min(innerHeight - $("mentions").offsetHeight - 8, spot.bottom + 6))}px`;
}
function markOffer(i) {
  const all = [...$("mentions").children];
  offered.at = (i + all.length) % all.length;
  all.forEach((b, n) => {
    b.classList.toggle("on", n === offered.at);
    b.setAttribute("aria-selected", n === offered.at);
  });
  offered.box.setAttribute("aria-activedescendant", all[offered.at].id); // the focus stays in the card
}
function closeMentions() {
  for (const a of ["aria-controls", "aria-activedescendant"]) offered?.box.removeAttribute(a);
  offered = null;
  $("mentions").hidden = true;
}
function takeMention(title) {
  const at = getSelection(), node = at.anchorNode, here = at.anchorOffset;
  const start = node.data.lastIndexOf("[[", here - 1) + 2;
  closeMentions();
  at.setBaseAndExtent(node, start, node, here + (node.data.startsWith("]]", here) ? 2 : 0));
  document.execCommand("insertText", false, `${title}]]`); // keeps the browser's own undo
}
// The list goes when the caret leaves the "[[", or Enter would write over whatever it moved to.
document.addEventListener("selectionchange", () => offered && offerMentions(offered.box));
$("mentions").addEventListener("mousedown", (e) => e.preventDefault()); // stay in the card
// Not before the click: with the list gone, a tap would go on to press what was under it.
$("mentions").addEventListener("click", (e) => {
  if (offered && e.target.closest("button")) takeMention(e.target.textContent);
});
/* Runs before the card's own keys, so Enter picks a title and Escape only closes the list. */
$("cards").addEventListener("keydown", (e) => {
  if (!offered || composing(e)) return;
  const key = { ArrowDown: 1, ArrowUp: -1 }[e.key];
  if (key) markOffer(offered.at + key);
  else if (e.key === "Enter" || e.key === "Tab") takeMention($("mentions").children[offered.at].textContent);
  else if (e.key === "Escape") closeMentions();
  else return;
  e.preventDefault();
  e.stopPropagation();
}, true);

/* ---- writing on cards ---- */
let typing = null, writers = {}, writingOn = "";
const ownerOf = (box) => box?.closest(".card, .area")?.dataset.id;
/* Runs after focus settles, so going from title to text doesn't flicker. */
function reportWriting() {
  setTimeout(() => {
    const onPad = padOn && padPage === "party" && $("pad-sheet").contains(document.activeElement);
    const id = ownerOf(document.querySelector(".card .editing")) || (onPad ? padOn : "");
    if (id === writingOn) return;
    writingOn = id;
    signal({ op: "writing", id });
  });
}
const cut = (words, limit) => words.slice(0, limit).replace(/[\ud800-\udbff]$/, ""); // never half an emoji
const read = (box) => cut(box.innerText.replace(/\n$/, ""), box.dataset.field === "title" ? 120 : 4000);
/* Someone else changed the box you are in. Show it unless you have typed. */
function takeIn(box, value) {
  if (value === box.saved || read(box) !== box.saved || Date.now() - (box.savedAt || 0) < 2000) return;
  box.textContent = box.saved = value;
  getSelection().selectAllChildren(box);
  getSelection().collapseToEnd();
}
function startEditing(box) {
  if (past || box.classList.contains("editing")) return;
  if (box.links) paint(box, box.raw); // brackets and all
  box.saved = box.first = read(box);
  box.run = newId();
  box.classList.add("editing");
  reportWriting();
  box.contentEditable = "plaintext-only";
  box.focus();
  getSelection().selectAllChildren(box);
  getSelection().collapseToEnd();
}
function blurEditing() {
  if (document.activeElement?.closest?.(".card, .area")) document.activeElement.blur();
}
function saveField(box) {
  clearTimeout(typing);
  const id = ownerOf(box), f = box.dataset.field;
  const kind = areas.has(id) ? "area" : "card";
  const value = read(box);
  // Only what was typed here: sending an untouched box would undo someone else's change.
  if (!storeOf(kind).has(id) || value === box.saved) return;
  box.saved = value;
  box.savedAt = Date.now();
  edit("put", kind, id, { [f]: value }, { run: box.run });
}
$("world").addEventListener("focusin", (e) => e.target.dataset.field && startEditing(e.target));
$("world").addEventListener("input", (e) => {
  clearTimeout(typing);
  typing = setTimeout(saveField, 500, e.target);
  if (cards.has(ownerOf(e.target))) ink(ownerOf(e.target));
  if (e.target.dataset.field === "text") offerMentions(e.target);
});
$("world").addEventListener("focusout", (e) => {
  const box = e.target;
  if (!box.dataset.field || !box.classList.contains("editing")) return;
  saveField(box);
  closeMentions();
  box.classList.remove("editing");
  reportWriting();
  box.contentEditable = "false";
  const c = cards.get(ownerOf(box)) || areas.get(ownerOf(box));
  if (!c) return;
  paint(box, c[box.dataset.field]);
  if (box.dataset.field === "title" && cards.has(c.id)) renameMentions(c.id, box.first, c.title, box.run);
  linkUp();
});
$("world").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !composing(e) && e.target.dataset.field === "title") {
    e.preventDefault();
    e.target.closest(".area") ? e.target.blur() : e.target.nextElementSibling.focus();
  }
});
addEventListener("keydown", (e) => {
  if (document.querySelector("dialog[open]")) return;
  if (e.target.closest?.("#pad")) { // the pad has its own keys, and its own undo
    if (e.key === "Escape") closePad();
    return;
  }
  if (e.key === "Escape" && document.querySelector(":popover-open")) return; // the browser closes that, and only that
  if (past && e.key === "Escape" && $("finder").hidden) return leavePast();
  if (e.key === "Escape") {
    const busy = tying || drawing || document.querySelector(".editing, #knot:not([hidden]), #colors:not([hidden]), #maker:not([hidden])");
    blurEditing();
    closeKnot(true);
    closeColors();
    closeMaker();
    tie(null);
    drawAreas(false);
    if (busy) return;
    if (group.size) return choose([]);
    closeFinder();
    follow(null);
    return;
  }
  if (e.target.closest?.("input, .editing")) return; // typing, where the browser has its own undo
  if (e.key === "/" && !e.ctrlKey && !e.metaKey) {
    e.preventDefault();
    openFinder();
  } else if (past) {
    return;
  } else if ((e.ctrlKey || e.metaKey) && !e.altKey && ["z", "y"].includes(e.key.toLowerCase())) {
    e.preventDefault();
    if (drag) return;
    e.shiftKey || e.key.toLowerCase() === "y" ? redo() : undo();
  } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "a") {
    e.preventDefault();
    choose([...cards.keys()].filter((id) => !slipOf(id) && shown(id)));
  } else if (e.key.toLowerCase() === "p" && !e.ctrlKey && !e.metaKey && !e.altKey) {
    e.preventDefault();
    picked ? openPad(picked, padPage, true) : openPads();
  } else if ((e.key === "Delete" || e.key === "Backspace") && chosen().length && !drag) {
    e.preventDefault();
    removeCards(chosen());
  }
});
addEventListener("pagehide", blurEditing);

function addCard(type, x, y) {
  const id = newId();
  edit("new", "card", id, { type, x: Math.round(x), y: Math.round(y) });
  unveil([id]);
  pick(id);
  startEditing(els.get(id).title);
  return id;
}
/* Right-click on bare cork: the same menu, at the pointer, and the card goes there. */
let addAt = null, letGo = null;
/* A Mac sends the right-click as the button goes down; opened then, the menu would take the
   release for a click outside it and close. So with a button still held, wait for it to come up. */
function addWhenLetGo(e) {
  const { clientX: x, clientY: y } = e;
  removeEventListener("pointerup", letGo, true);
  if (!e.buttons) return addHere(x, y);
  letGo = () => {
    removeEventListener("pointerup", letGo, true);
    setTimeout(() => addHere(x, y)); // after the browser has handled the release
  };
  addEventListener("pointerup", letGo, true);
}
function addHere(x, y) {
  const box = $("add");
  if (box.matches(":popover-open")) box.hidePopover();
  addAt = toWorld(x, y);
  box.classList.add("here");
  box.showPopover();
  box.style.left = `${Math.max(8, Math.min(innerWidth - box.offsetWidth - 8, x))}px`;
  box.style.top = `${Math.max(8, Math.min(innerHeight - box.offsetHeight - 8, y))}px`;
}
$("add").addEventListener("click", (e) => {
  const type = e.target.closest("[data-type]")?.dataset.type;
  if (!type) return;
  const at = addAt;
  $("add").hidePopover();
  if (at) return addCard(type, at.x - (type === "theory" ? 110 : 100), at.y - 20);
  const p = toWorld(innerWidth / 2, innerHeight / 2 - 60);
  while ([...cards.values()].some((c) => Math.abs(c.x - p.x + 100) < 20 && Math.abs(c.y - p.y) < 20)) {
    p.x += 30;
    p.y += 30;
  }
  addCard(type, p.x - 100, p.y);
});

$("add").addEventListener("toggle", (e) => {
  const open = e.newState === "open";
  if (!open) {
    addAt = null;
    $("add").classList.remove("here");
    $("add").style.left = $("add").style.top = "";
  }
  $("new").classList.toggle("open", open && !addAt);
  $("new").setAttribute("aria-expanded", open);
  if (open) {
    if (drawing) drawAreas(false); // the + also cancels a half-started area
    $("add").querySelector("button").focus();
  }
});
$("add").addEventListener("keydown", (e) => {
  const items = [...$("add").querySelectorAll("button")], i = items.indexOf(document.activeElement);
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    items[(i + (e.key === "ArrowDown" ? 1 : items.length - 1)) % items.length].focus();
  }
});

/* ---- paste: text on the cork becomes cards ---- */
const BULLET = /^\s*(?:[-*•–+]\s+(?:\[[ xX]?\]\s+)?|\d{1,3}[.)]\s+|#{1,6}\s+)/;
const MOST = 100; // cards from one paste
let mouse = null;
$("view").addEventListener("pointermove", (e) => (mouse = e.pointerType === "mouse" ? { x: e.clientX, y: e.clientY } : null));
$("view").addEventListener("pointerleave", () => (mouse = null));
/* "Name: what we know" splits there. A long line is text, not a title. */
function cardFrom(line) {
  line = line.replace(BULLET, "").trim();
  const [, title, text] = line.match(/^([^:]{1,60}):\s+(\S.*)$/) || [];
  return title ? { title, text } : line.length <= 120 ? { title: line, text: "" } : { title: "", text: line };
}
function pasteCards(type, list) {
  const p = mouse ? toWorld(mouse.x, mouse.y) : toWorld(innerWidth / 2 - 100, innerHeight / 3);
  const x = Math.round(p.x), y = Math.round(p.y);
  if (list.some((c) => c.text.length > 4000)) toast("That was too long for one card, so the end was left off.");
  let ids;
  together(() => {
    ids = list.map(({ title, text }) => {
      const id = newId();
      edit("new", "card", id, { type, title, text: cut(text, 4000), x, y });
      return id;
    });
  });
  // Their heights are only known now. Not a step of its own: undo just removes them.
  if (ids.length > 1) {
    const rows = inRows(ids, { l: x, t: y });
    place(rows);
    sendPlaces(rows);
  }
  unveil(ids);
  choose(ids);
}
document.addEventListener("paste", (e) => {
  if (past || e.target.closest?.("input, textarea, .editing, #pad") || document.querySelector("dialog[open]")) return;
  const all = (e.clipboardData?.getData("text/plain") || "").replace(/\r\n?/g, "\n").trim();
  if (!all) return;
  e.preventDefault();
  const lines = all.split("\n").filter((l) => l.replace(BULLET, "").trim());
  if (lines.length < 2) return pasteCards("note", [cardFrom(all)]);
  const [first, ...rest] = all.split("\n");
  const whole = first.length <= 120 ? { title: first.trim(), text: rest.join("\n").trim() } : { title: "", text: all };
  $("paste-lines").textContent = `${lines.length} cards, one per line`;
  $("paste-lines").hidden = lines.length > MOST;
  $("paste-most").hidden = lines.length <= MOST;
  $("pasted").onclick = ({ target: { tagName, value } }) => {
    if (tagName !== "BUTTON") return; // the list of kinds has a value too
    $("pasted").close();
    if (value === "one") pasteCards($("paste-type").value, [whole]);
    if (value === "lines") pasteCards($("paste-type").value, lines.map(cardFrom));
  };
  $("pasted").showModal();
});

/* ---- colors ---- */
/* Change everything in the list, as one undo. */
function change(kind, ids, patch) {
  together(() => ids.filter((id) => storeOf(kind).has(id)).forEach((id) => edit("put", kind, id, patch)));
}
const same = (values) => (new Set(values).size === 1 ? values[0] : null);
function swatches(box, kind, ids) {
  const now = same(ids.map((id) => colorOf(storeOf(kind).get(id))));
  box.replaceChildren(...COLORS.map((color) => {
    const b = make("button", "");
    const whose = Object.keys(playerColors).filter((n) => playerColors[n] === color).join(", ");
    b.dataset.color = color;
    b.title = whose ? `${color} (${whose})` : color;
    b.setAttribute("aria-label", b.title);
    b.setAttribute("aria-pressed", color === now);
    b.onclick = () => {
      change(kind, ids, { color });
      if (box === $("pin-colors")) closeColors();
      else swatches(box, kind, ids);
    };
    return b;
  }));
}
function showColors(kind, id, x, y) {
  closeKnot(true);
  tie(null);
  if (!storeOf(kind).has(id)) return;
  const ids = kind === "card" && group.has(id) ? [...group] : [id];
  const box = $("colors");
  $("pin-colors").setAttribute("aria-label", { card: "Pin color", string: "String color", area: "Area color" }[kind]);
  swatches($("pin-colors"), kind, ids);
  $("types").hidden = $("stamps").hidden = $("card-acts").hidden = kind !== "card";
  if (kind === "card") {
    typeButtons(ids);
    stampButtons(ids);
    cardActions(ids);
  }
  box.hidden = false;
  box.style.left = 0; // full width, to measure
  box.style.left = `${Math.max(8, Math.min(innerWidth - box.offsetWidth - 8, x + 6))}px`;
  box.style.top = `${Math.max(8, Math.min(innerHeight - box.offsetHeight - 8, y + 6))}px`;
}
function typeButtons(ids) {
  const now = same(ids.map((id) => cards.get(id).type));
  $("types").replaceChildren(...Object.entries(HINTS).map(([type, [name]]) => {
    const b = make("button", "");
    b.textContent = name;
    b.setAttribute("aria-pressed", type === now);
    b.onclick = () => {
      if (type !== now) change("card", ids.filter((id) => cards.get(id)?.type !== type), { type });
      closeColors();
    };
    return b;
  }));
}
function stampButtons(ids) {
  const now = same(ids.map((id) => cards.get(id).stamp || ""));
  const questions = ids.every((id) => cards.get(id).type === "question");
  $("stamps").replaceChildren(...STAMPS.filter((stamp) => stamp !== ANSWER || questions || now === ANSWER).map((stamp) => {
    const b = make("button", "");
    b.textContent = stamp;
    b.setAttribute("aria-pressed", stamp === now);
    b.title = stamp === now ? "Take this stamp off" : "";
    b.onclick = () => {
      change("card", ids, { stamp: stamp === now ? "" : stamp });
      closeColors();
    };
    return b;
  }));
}
function closeColors() {
  $("colors").hidden = true;
}

/* ---- string editor ---- */
const knotSays = () => ({ label: $("why").value.trim(), hunch: $("hunch").checked });
let knotSaid = null; // what the editor said when it opened
function showKnot(id, e) {
  closeKnot(true);
  closeColors();
  const s = strings.get(id);
  if (!s) return;
  openKnot = id;
  $("why").value = s.label;
  $("hunch").checked = s.hunch;
  knotSaid = knotSays();
  swatches($("knot-colors"), "string", [id]);
  const c = curve(pinOf(s.from), pinOf(s.to));
  const x = e?.detail ? e.clientX : c.x * cam.k + cam.x, y = e?.detail ? e.clientY : c.y * cam.k + cam.y;
  const k = $("knot");
  k.hidden = false;
  k.style.left = `${Math.max(8, Math.min(innerWidth - k.offsetWidth - 8, x - 125))}px`;
  k.style.top = `${Math.max(8, Math.min(innerHeight - k.offsetHeight - 8, y + 14))}px`;
  $("why").focus();
}
function closeKnot(save) {
  const id = openKnot;
  openKnot = null;
  $("knot").hidden = true;
  const s = strings.get(id);
  if (!save || !s) return;
  // Only what was changed here: sending the rest would undo someone else's change.
  const patch = Object.fromEntries(Object.entries(knotSays()).filter(([k, v]) => v !== knotSaid[k] && v !== s[k]));
  if (Object.keys(patch).length) edit("put", "string", id, patch);
}
$("knot").onsubmit = (e) => { e.preventDefault(); closeKnot(true); };
$("cut").onclick = () => {
  const entry = edit("del", "string", openKnot);
  toast("String cut.", () => reverse(entry, done, undone));
};

/* ---- links to a card: the part after # never leaves the browser ---- */
function goToLink() {
  const id = location.hash.match(/^#card=([a-z0-9]+)$/)?.[1];
  if (!id || !seen) return;
  history.replaceState(null, "", base);
  cards.has(id) ? flyToCard(id) : toast("That card isn't on the board any more.");
}
addEventListener("hashchange", goToLink);
async function copyText(text, said) {
  try {
    await navigator.clipboard.writeText(text);
  } catch { // plain http, or no permission
    const box = make("textarea", "", document.querySelector("dialog[open]") || document.body);
    box.value = text;
    box.select();
    const ok = document.execCommand("copy");
    box.remove();
    if (!ok) return toast("Your browser wouldn't copy that.");
  }
  toast(said);
}

/* ---- earlier days: the server keeps a copy from the start of each active day ---- */
const when = (at) => new Date(at).toLocaleString([], { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const copies = new Map(); // day -> the board then
async function listDays() {
  const r = await fetch(`${base}/days`);
  if (!r.ok) throw Error();
  return r.json();
}
async function boardOn(day) {
  if (!copies.has(day)) {
    const r = await fetch(`${base}/days/${day}`);
    if (!r.ok) throw Error();
    copies.set(day, await r.json());
  }
  return copies.get(day);
}
const NO_DAYS = "Couldn't fetch the earlier days. Check your connection.";
const noDays = () => toast(NO_DAYS);

/* ---- recap: what changed since one of those days, as text to paste elsewhere ---- */
function recap(was, at) {
  const old = { cards: was.cards || {}, strings: was.strings || {} };
  const now = [...cards.values()], ties = [...strings.values()];
  const line = (c) => `${nameOf(c)} (${c.type})`;
  const about = (c) => {
    const text = c.title ? c.text.replace(MENTION, "$1").replace(/\s+/g, " ").trim() : "";
    return line(c) + (text && `: ${text.length > 140 ? `${text.slice(0, 139).trim()}…` : text}`);
  };
  const tie = (s, from) => `${nameOf(from(s.from))} – ${nameOf(from(s.to))}${s.label && `: ${s.label}`}${s.hunch ? " (a hunch)" : ""}`;
  const here = (id) => cards.get(id), then = (id) => old.cards[id];
  const both = now.filter((c) => then(c.id));
  const parts = [
    ["New cards", now.filter((c) => !then(c.id) && !slipOf(c.id)).map(about)],
    ["New notes", now.filter((c) => !then(c.id) && slipOf(c.id)).map((c) => `On ${nameOf(here(c.on))}, ${c.author}: ${nameOf(c)}`)],
    ["New string", ties.filter((s) => !old.strings[s.id]).map((s) => tie(s, here))],
    ["Stamped", now.filter((c) => c.stamp && c.stamp !== then(c.id)?.stamp && !(c.stamp === ANSWER && then(c.id) && asking(then(c.id)))).map((c) => `${nameOf(c)}: ${c.stamp}`)],
    ["Marked important", now.filter((c) => c.important && !then(c.id)?.important).map(nameOf)],
    ["Answered", both.filter((c) => asking(then(c.id)) && c.stamp === ANSWER).map(nameOf)],
    ["Rewritten", both.filter((c) => c.title !== then(c.id).title || c.text !== then(c.id).text).map(about)],
    ["Written on the pad", now.filter((c) => pads[c.id] && pads[c.id].text !== (was.pads?.[c.id]?.text || "")).map((c) => `${nameOf(c)}, last by ${pads[c.id].by}`)],
    ["Taken down", Object.values(old.cards).filter((c) => !cards.has(c.id)).map(line)],
    ["Cut string", Object.values(old.strings).filter((s) => !strings.has(s.id) && cards.has(s.from) && cards.has(s.to)).map((s) => tie(s, here))],
    ["Open questions", now.filter(asking).map(nameOf)],
  ].filter(([title, list]) => list.length);
  const news = parts.some(([title]) => title !== "Open questions");
  return [`${$("name").textContent}: since ${when(at)}`, ...(news ? [] : ["Nothing has changed."]),
    ...parts.map(([title, list]) => [title, ...list.map((l) => `- ${l}`)].join("\n"))].join("\n\n");
}
$("open-recap").onclick = async () => {
  $("more").hidePopover();
  let days;
  try { days = await listDays(); } catch { return noDays(); }
  if (!days.length) return toast("Nothing to compare with yet. Earlier copies start with the next edit.");
  blurEditing();
  $("since").replaceChildren(...days.reverse().map(({ day, at }) => Object.assign(document.createElement("option"), { value: day, textContent: when(at) })));
  const write = async () => {
    const { day, at } = days[$("since").selectedIndex];
    $("recap-text").value = "";
    $("recap-size").textContent = "Fetching that day…";
    $("copy-recap").disabled = true;
    const was = await boardOn(day).catch(() => null);
    if ($("since").value !== day) return false; // another was picked while it loaded
    if (!was) {
      $("recap-size").textContent = NO_DAYS;
      return false;
    }
    $("recap-text").value = recap(was, at);
    const n = $("recap-text").value.length;
    $("recap-size").textContent = `${n.toLocaleString()} characters.${n > 2000 ? " Discord takes 2,000 in one message." : ""}`;
    $("copy-recap").disabled = false;
    return true;
  };
  $("since").onchange = write;
  if (await write()) $("recap").showModal();
  else noDays();
};
$("copy-recap").onclick = () => {
  copyText($("recap-text").value, "Recap copied.");
  $("recap").close();
};

/* ---- rewind: look at the board as it was. Nothing can be edited there ---- */
let reel = [], playing = 0, turning = 0, plays = 0;
const swapIn = (board) => {
  for (const [store, items] of [[cards, board.cards], [strings, board.strings], [areas, board.areas]]) {
    store.clear();
    for (const item of items instanceof Map ? items.values() : Object.values(items || {})) store.set(item.id, item);
  }
  pads = board.pads || {};
  redrawAll();
  if (padOn) showPad();
  else if (!$("pad").hidden) showContents();
};
function keepUp(msg) {
  if (msg.ev === "move") {
    for (const [kind, id, x, y] of msg.items) {
      const item = past[`${kind}s`].get(id);
      if (item) past[`${kind}s`].set(id, { ...item, x, y });
    }
  } else if (msg.ev === "del") {
    past[`${msg.kind}s`].delete(msg.id);
    if (fresh.delete(msg.id)) showFresh();
  } else {
    if (msg.kind === "card") noteChange(msg.item, past.cards.get(msg.item.id));
    past[`${msg.kind}s`].set(msg.item.id, msg.item);
  }
  if (Number($("when").value) === reel.length) swapIn(past);
}
async function rewind() {
  $("more").hidePopover();
  try { reel = await listDays(); } catch { return noDays(); }
  if (!reel.length) return toast("No earlier days yet. A copy is kept from the start of each active day.");
  if (past) return;
  blurEditing();
  closeKnot(true);
  closeColors();
  closeMaker();
  closeFinder();
  follow(null);
  tie(null);
  drawAreas(false);
  choose([]);
  $("toast").hidden = true; // its Undo would do nothing here
  clearFilter();
  past = { cards: new Map(cards), strings: new Map(strings), areas: new Map(areas), pads };
  document.body.classList.add("past");
  $("rewind").hidden = false;
  $("when").max = reel.length;
  $("when").value = reel.length;
  $("when").focus();
  await turnTo(reel.length);
  fit();
}
/* The last stop on the slider is now. */
async function turnTo(i) {
  const turn = ++turning;
  let board = past;
  try { if (i < reel.length) board = await boardOn(reel[i].day); } catch { noDays(); return stopPlaying(); }
  if (!past || turn !== turning) return; // moved on while it loaded
  $("then").textContent = i < reel.length ? when(reel[i].at) : "Now";
  $("when").setAttribute("aria-valuetext", $("then").textContent);
  swapIn(board);
}
function leavePast() {
  if (!past) return;
  stopPlaying();
  turning++;
  closeFinder();
  const board = past;
  past = null;
  document.body.classList.remove("past");
  $("rewind").hidden = true;
  if (padOn && !board.cards.has(padOn)) closePad(); // its card has since been taken down
  swapIn(board);
}
function stopPlaying() {
  clearTimeout(playing);
  playing = 0;
  plays++; // a day still loading won't carry this run on
  $("play").textContent = "Play";
}
$("play").onclick = () => {
  if (playing) return stopPlaying();
  $("play").textContent = "Pause";
  let i = Number($("when").value) === reel.length ? -1 : Number($("when").value);
  const run = plays;
  const next = async () => {
    $("when").value = ++i;
    await turnTo(i);
    if (run !== plays) return;
    i < reel.length ? (playing = setTimeout(next, 900)) : stopPlaying();
  };
  playing = setTimeout(next);
};
$("when").oninput = (e) => { stopPlaying(); turnTo(Number(e.target.value)); };
$("open-rewind").onclick = rewind;
$("leave").onclick = leavePast;

/* ---- pads: longer notes behind a card. The party's page is shared as you type; your own page
   needs your personal link, and only your browsers and the DM's ever get it. The DM's link
   adds a tab for each player, whose pages the DM can read but not write on ---- */
const INKS = { red: "#b3161b", blue: "#1d5fb0", green: "#1f7a3a", yellow: "#b98a0b", purple: "#74389a", white: "#7a7466" };
const PAD_LIMIT = 20000; // characters on a page, as on the server
let padOn = null, padPage = "party", sheet = null; // the card whose pad is open, which page, and its editor
let lists = {};      // "mine" or "player:Name" -> {card id: how it begins} of the pages with words on them, once the server says
let players = null;  // with the DM's link: the players whose own pads you can read
let peeking = false; // reading a player's page, which the server keeps up to date
const playerOf = (page) => (page.startsWith("player:") ? page.slice(7) : "");
function askList(page) {
  if (past) return;
  const who = playerOf(page);
  if (who && players?.includes(who)) signal({ op: "pad-list", player: who });
  else if (page === "mine" && you) signal({ op: "pad-list" });
}
function stopPeek() {
  if (peeking) signal({ op: "pad-peek", id: "" });
  peeking = false;
}
/* Party, Mine, and for the DM one tab for each player. */
function showTabs() {
  const pages = ["party", ...(players && !you ? [] : ["mine"]), ...(players || []).map((p) => `player:${p}`)];
  if (!pages.includes(padPage)) {
    padPage = "party";
    if (padOn) showPad();
    else if (!$("pad").hidden) showContents();
  }
  $("pad-tabs").replaceChildren(...pages.map((page) => {
    const tab = make("button", "");
    tab.type = "button";
    tab.setAttribute("role", "tab");
    tab.dataset.page = page;
    tab.textContent = page === "party" ? "Party" : page === "mine" ? "Mine" : playerOf(page);
    if (playerOf(page)) tab.title = `${playerOf(page)}'s own pad. Only they and you can read it.`;
    tab.setAttribute("aria-selected", page === padPage);
    return tab;
  }));
}
function openPad(id, page = padPage, focus = false) {
  id = rootOf(id);
  if (!cards.has(id)) return;
  const was = padOn;
  if (id !== was || page !== padPage || !sheet) {
    closeMenus();
    padOn = id;
    padPage = page;
    $("pad").hidden = false;
    $("open-pads").setAttribute("aria-pressed", true);
    document.body.classList.add("padding");
    if (was && cards.has(was)) drawCard(was);
    drawCard(id);
    showPad();
  }
  clearOfPad(id);
  if (focus) sheet?.focus();
}
/* They sit above the pad, so they mustn't stay up over it. */
function closeMenus() {
  closeKnot(true);
  closeColors();
  closeMaker();
}
$("pad").addEventListener("pointerdown", closeMenus);
/* The pages with words on them, on the party's pad or your own, in order of the cards' names.
   The page you're on stays in the list while it's blank, so you can flip on from it. */
function padPages(page = padPage) {
  const begun = page === "party" ? Object.keys(pads).filter((id) => pads[id]?.text.trim()) : Object.keys(lists[page] || {});
  const ids = new Set(begun.filter((id) => cards.has(id) && !slipOf(id)));
  if (padOn && page === padPage && cards.has(padOn)) ids.add(padOn); // while rewinding, its card may not be up yet
  return [...ids].sort((a, b) => nameOf(cards.get(a)).localeCompare(nameOf(cards.get(b)), undefined, { sensitivity: "base" }) || a.localeCompare(b));
}
/* The pad on its own, open at its contents: every card with something written behind it. */
function openPads(page = padPage) {
  const was = padOn;
  closeMenus();
  putAway();
  stopPeek();
  padOn = null;
  padPage = page;
  if (was && cards.has(was)) drawCard(was);
  $("pad").hidden = false;
  $("open-pads").setAttribute("aria-pressed", true);
  document.body.classList.add("padding");
  if (!past) signal({ op: "pad", id: "" });
  reportWriting();
  askList(page);
  showContents();
  $("pad-sheet").querySelector("button")?.focus();
}
let resting = ""; // the entry the keyboard was on, kept while a list is on its way
function showContents() {
  $("pad").classList.add("contents");
  $("pad-card").textContent = "All the pads";
  $("pad-card").title = "";
  for (const tab of $("pad-tabs").children) tab.setAttribute("aria-selected", tab.dataset.page === padPage);
  const page = $("pad-sheet"), on = document.activeElement;
  if (on !== document.body) resting = page.contains(on) ? on.dataset.id || "" : "";
  page.replaceChildren();
  delete page.dataset.hand;
  const say = (words) => { $("pad-said").textContent = words; $("pad-said").hidden = !words; };
  const who = playerOf(padPage);
  if (padPage !== "party" && past) return say(notKept(who));
  if (padPage === "mine" && !you) return say(NO_LINK);
  if (padPage !== "party" && !lists[padPage]) return say("Turning the pages…");
  const ids = padPages();
  if (!ids.length) {
    return say(who ? `Nothing on ${who}'s own pad yet.` : `Nothing on ${padPage === "mine" ? "your own" : "the party's"} pad yet. Open one from a card's top-right corner.`);
  }
  const whose = who ? `, only ${who} and you can read them` : padPage === "mine" ? ", only you and your DM can read them" : "";
  say(`${ids.length} ${ids.length === 1 ? "page" : "pages"}${whose}`);
  const list = make("ol", "index", page);
  for (const id of ids) {
    const b = make("button", "", make("li", "", list));
    b.type = "button";
    b.dataset.id = id;
    b.dataset.color = colorOf(cards.get(id));
    make("b", "", b).textContent = nameOf(cards.get(id));
    const words = padPage === "party" ? pads[id].text.trim().split("\n")[0] : lists[padPage][id];
    make("span", "", b).textContent = words;
    if (padPage === "party" && pads[id].by) b.title = `Last written by ${pads[id].by}`;
    b.onclick = () => turnPad(id);
  }
  if (resting) [...list.querySelectorAll("button")].find((b) => b.dataset.id === resting)?.focus({ preventScroll: true });
  resting = "";
}
/* Go to a page of the pad, and to its card on the board. */
function turnPad(id) {
  if (!cards.has(id)) return;
  if (shown(id)) flyToCard(id);
  openPad(id, padPage);
  $("pad-next").focus({ preventScroll: true });
}
/* Something on the pads changed: keep the contents and the page count right. */
function padTurned() {
  if ($("pad").hidden) return;
  padOn ? showFlips() : showContents();
}
function flipPad(by) {
  const ids = padPages(), at = ids.indexOf(padOn);
  if (padOn && ids[at + by]) turnPad(ids[at + by]);
}
function showFlips() {
  const ids = padPages(), at = ids.indexOf(padOn);
  $("pad-prev").disabled = !padOn || at <= 0;
  $("pad-next").disabled = !padOn || at < 0 || at >= ids.length - 1;
  $("pad-count").textContent = padOn && at >= 0 && (padPage === "party" || lists[padPage]) ? `${at + 1} of ${ids.length}` : "";
}
/* Slide the board so the pad doesn't cover the card it's about. */
function clearOfPad(id) {
  const b = boxOf(id), edge = $("pad").getBoundingClientRect().left - 24;
  const l = b.l * cam.k + cam.x, r = b.r * cam.k + cam.x;
  if (r <= edge || edge < 240) return; // on a narrow screen the pad covers the board anyway
  $("view").classList.add("flying");
  clearTimeout(landing);
  landing = setTimeout(land, 400);
  cam.x += edge / 2 - (l + r) / 2;
  look();
}
function showPad() {
  putAway();
  stopPeek();
  const who = playerOf(padPage);
  const c = cards.get(padOn);
  $("pad").classList.remove("contents");
  $("pad-card").textContent = c ? nameOf(c) : "";
  $("pad-card").title = "Go to this card";
  showFlips();
  for (const tab of $("pad-tabs").children) tab.setAttribute("aria-selected", tab.dataset.page === padPage);
  const page = $("pad-sheet");
  page.replaceChildren();
  page.dataset.hand = padPage === "mine" ? playerHands[me] || "" : who ? playerHands[who] || "" : "";
  const say = (words) => { $("pad-said").textContent = words; $("pad-said").hidden = !words; };
  if (past) {
    signal({ op: "pad", id: "" });
    if (padPage !== "party") return say(notKept(who));
    make("div", "then", page).textContent = pads[padOn]?.text || "";
    return say(c ? (pads[padOn]?.text ? "" : "Nothing on the pad yet then.") : "This card wasn't on the board then.");
  }
  if (padPage === "mine" && !you) {
    signal({ op: "pad", id: "" });
    return say(NO_LINK);
  }
  askList(padPage); // so the page you just left is in the contents
  if (who) { // a player's own page, for the DM to read: just its words, as the player writes them
    signal({ op: "pad", id: "" });
    make("div", "then", page);
    signal({ op: "pad-peek", player: who, id: padOn });
    peeking = true;
    return say(`${who}'s own page. Only ${who} and you can read it, and only ${who} can write on it.`);
  }
  const key = keyOf(padPage, padOn), at = unsaved.get(key) || { page: padPage, id: padOn, key, n: 0 };
  joinPad(at, at.update); // first, or nobody reading the page hears that you came
  sheet = Pad.mount(page, {
    name: me || "Someone",
    color: INKS[colorFor(me)],
    hint: padPage === "mine" ? "Your own notes…" : "Everything else the party knows about this…",
    limit: PAD_LIMIT,
    send: (op, update) => (op === "pad-edit" ? sendWords(update) : signal({ op, update })),
    handOf: padPage === "party" ? (name) => playerHands[name] || "" : null, // the party's page is in everyone's own hand
  });
  sheet.at = at;
  if (at.update) sheet.take(at.update);
  sayPad();
}
const over = () => sheet.text().length - PAD_LIMIT;
function sayPad() {
  if (!sheet) return;
  const { full } = sheet.at, extra = full ? over() : 0;
  $("pad-said").textContent = full ? `This pad is full, and your latest words on it aren't saved.${extra > 0 ? ` Take ${extra} characters off and they will be.` : ""}`
    : padPage === "mine" ? "Only you and your DM can read this page." : "";
  $("pad-said").hidden = !$("pad-said").textContent;
}
const NO_LINK = "Your own pad needs your personal link. Ask your DM for it. Nobody but you and your DM can read what you write there.";
const notKept = (who) => `${who ? `${who}'s` : "Your"} own pad isn't kept day by day. Go back to the live board to read it.`;
/* Pads with words of yours that the server hasn't said it has. They are kept here when you leave the page.
   Words sent over a connection that's gone, or refused because the pad was full, go again as the whole page,
   since sending a word twice does no harm. */
const unsaved = new Map(); // key -> { page, id, key, update: the page as you left it, n: the number it last went with, or Infinity if
                           // it has still to go, whole: until the server has it, send all of it and not just what's new }
const keyOf = (page, id) => `${page === "mine" ? `mine:${you}` : page} ${id}`; // whose, too: another player's link may be opened here
function joinPad(at, update) {
  if (update) {
    unsaved.set(at.key, at);
    at.whole = true;
    at.n = live ? ++count : Infinity;
  }
  signal({ op: "pad", page: at.page, id: at.id, ...(update && { update, n: at.n }) });
}
function sendWords(update) {
  const { at } = sheet;
  if (at.full && over() > 0) { // it would only be refused again
    unsaved.set(at.key, Object.assign(at, { n: Infinity, whole: true }));
    return sayPad();
  }
  if (!live || at.whole) return joinPad(at, sheet.whole());
  unsaved.set(at.key, at);
  at.n = ++count;
  signal({ op: "pad-edit", update, n: at.n });
}
/* Send what's kept from pages that aren't open, or from one card's, then go back to the page that is. */
function sendUnsaved(id) {
  const kept = [...unsaved.values()].filter((p) => p !== sheet?.at && p.key === keyOf(p.page, p.id) && (!id || p.id === id));
  const ready = kept.filter((p) => id || cards.has(p.id));
  if (ready.length < kept.length) toast("A card was removed while you were away. What you wrote on its pad will be saved if the card is put back.");
  ready.forEach((p) => joinPad(p, p.update));
  if (ready.length) sheet ? joinPad(sheet.at, unsaved.has(sheet.at.key) && sheet.whole()) : signal({ op: "pad", id: "" });
}
/* Take the page off the pad, which tells the others your cursor has gone. */
function putAway() {
  if (sheet && unsaved.has(sheet.at.key)) sheet.at.update = sheet.whole();
  sheet?.destroy();
  sheet = null;
}
function closePad() {
  if ($("pad").hidden) return;
  const id = padOn;
  putAway();
  stopPeek();
  padOn = null;
  $("pad").hidden = true;
  $("pad").classList.remove("contents");
  $("open-pads").setAttribute("aria-pressed", false);
  document.body.classList.remove("padding");
  signal({ op: "pad", id: "" });
  reportWriting();
  if (id && cards.has(id)) drawCard(id);
}
$("pad-close").onclick = closePad;
$("pad-index").onclick = () => openPads();
$("pad-prev").onclick = () => flipPad(-1);
$("pad-next").onclick = () => flipPad(1);
$("open-pads").onclick = () => (padOn || $("pad").hidden ? openPads() : closePad());
$("pad-card").onclick = () => {
  if (!padOn || !cards.has(padOn)) return;
  flyToCard(padOn);
  clearOfPad(padOn);
};
$("pad-tabs").onclick = ({ target }) => {
  const tab = target.closest("[data-page]");
  if (!tab) return;
  if (padOn) openPad(padOn, tab.dataset.page, true);
  else openPads(tab.dataset.page);
};
/* Alt and the arrows flip the pages, even while you write */
$("pad").addEventListener("keydown", (e) => {
  if (!e.altKey || e.ctrlKey || e.metaKey || !["ArrowLeft", "ArrowRight"].includes(e.key) || !padOn) return;
  e.preventDefault();
  flipPad(e.key === "ArrowLeft" ? -1 : 1);
});
$("pad-sheet").addEventListener("focusin", reportWriting);
$("pad-sheet").addEventListener("focusout", reportWriting);

/* ---- names and messages ---- */
let toastTimer;
function toast(text, undo) {
  const [span, button] = $("toast").children;
  span.textContent = text;
  button.hidden = !undo;
  button.onclick = () => { $("toast").hidden = true; undo(); };
  $("toast").hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => ($("toast").hidden = true), 8000);
}
function setName(name) {
  name = name.trim();
  if (!name) return;
  me = name;
  localStorage.setItem(nameKey, me);
  $("me").textContent = `You're ${me}`;
  $("my-hand").hidden = false;
  sheet?.rename(me, INKS[colorFor(me)]);
  offerHands();
  if (ws?.readyState === 1) ws.send(JSON.stringify({ op: "who", name: me }));
  if ($("who").open) $("who").close();
}
function offerNames(names) {
  $("people").replaceChildren(...names.map((n) => {
    const b = make("button", "");
    b.textContent = n;
    b.dataset.color = colorFor(n);
    b.onclick = () => setName(n);
    return b;
  }));
  if (!me && !$("who").open) $("who").showModal();
}
/* ---- handwriting: a card is in its author's, whoever edits it ---- */
function setHand(name, hand) {
  playerHands[name] = hand;
  cards.forEach((c, id) => { if (c.author === name) els.get(id).card.dataset.hand = hand; });
  inkAll();
  sheet?.redraw();
  offerHands();
}
function offerHands() {
  if (!$("hands").childElementCount) {
    for (const hand of Object.keys(HANDS)) {
      const b = make("button", "", $("hands"));
      b.dataset.hand = hand;
      b.append(make("b", ""), make("small", ""));
      b.onclick = () => {
        setHand(me, hand);
        send({ op: "hand", hand });
      };
    }
  }
  for (const b of $("hands").children) {
    const { hand } = b.dataset;
    const others = hand ? Object.keys(playerHands).filter((n) => n !== me && playerHands[n] === hand) : [];
    b.firstChild.textContent = me;
    b.lastChild.textContent = [HANDS[hand], ...others].join(", ");
    b.setAttribute("aria-pressed", (playerHands[me] || "") === hand);
  }
}
$("my-hand").onclick = () => { offerHands(); $("hand").showModal(); };
$("plain").checked = localStorage.getItem("board-plain") === "yes";
$("plain").onchange = () => {
  document.body.classList.toggle("plain", $("plain").checked);
  localStorage.setItem("board-plain", $("plain").checked ? "yes" : "");
  inkAll();
};
$("plain").onchange();

$("who").addEventListener("submit", (e) => { e.preventDefault(); setName($("other").value); });
$("who").addEventListener("cancel", (e) => me || e.preventDefault());
$("help").onclick = () => $("how").showModal();
$("me").onclick = () => $("who").showModal();
if (me) setName(me);
$("export").href = `${base}/export.json`;
look();
connect();
