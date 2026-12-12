"use strict";
const $ = (id) => document.getElementById(id);
const base = location.pathname.replace(/\/$/, "");
const HINTS = {
  note: ["Note", "Heading", "What did you notice?"],
  person: ["Person", "Name", "Who are they?"],
  place: ["Place", "Where", "What happened here?"],
  clue: ["Clue", "What is it?", "Where did it turn up?"],
  theory: ["Theory", "We think…", "Because…"],
};
const cards = new Map();   // id -> card data
const strings = new Map(); // id -> string data
const els = new Map();     // card id -> its elements
const knots = new Map();   // string id -> its elements
const cam = { x: innerWidth / 2, y: innerHeight / 2, k: 1 };
const COLORS = ["red", "blue", "green", "yellow", "purple", "white"];
const nameKey = `board-name:${base}`;
let playerColors = {};
let me = localStorage.getItem(nameKey) || "";
let picked = null, tying = null, openKnot = null, seen = false;

const newId = () => Array.from(crypto.getRandomValues(new Uint8Array(12)), (b) => (b % 36).toString(36)).join("");
const colorFor = (name) => playerColors[name] || "yellow";
const colorOf = (item) => item.color || colorFor(item.author);
const make = (tag, cls, parent) => {
  const e = document.createElement(tag);
  e.className = cls;
  if (tag === "button") e.type = "button";
  parent?.append(e);
  return e;
};

/* ---- connection: edits apply here at once, and queue while offline ---- */
let ws, queue = [], retry = 500;
function connect() {
  ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}${base}/live`);
  ws.onmessage = (m) => receive(JSON.parse(m.data));
  ws.onclose = () => {
    $("offline").hidden = !seen;
    // A password was set or changed while this page was open.
    fetch(location.href).then((r) => r.status === 401 && location.reload()).catch(() => {});
    setTimeout(connect, retry);
    retry = Math.min(retry * 2, 10000);
  };
}
function send(msg) {
  if (ws?.readyState === 1 && seen && !queue.length) ws.send(JSON.stringify(msg));
  else queue.push(msg);
}
function receive(msg) {
  if (msg.ev === "state") {
    const waiting = queue;
    cards.clear();
    strings.clear();
    Object.values(msg.cards).forEach((c) => cards.set(c.id, c));
    Object.values(msg.strings).forEach((s) => strings.set(s.id, s));
    waiting.forEach(applyLocal);
    $("name").textContent = document.title = msg.name;
    playerColors = msg.colors || {};
    offerNames(msg.people || []);
    redrawAll();
    if (!seen) fit();
    seen = true;
    retry = 500;
    $("offline").hidden = true;
    if (me) ws.send(JSON.stringify({ op: "who", name: me }));
    waiting.forEach((m) => ws.send(JSON.stringify(m)));
    queue = [];
  } else if (msg.ev === "put") {
    const store = msg.kind === "card" ? cards : strings;
    const item = msg.item;
    if (msg.kind === "card" && drag?.id === item.id && drag.moved) {
      item.x = cards.get(item.id).x;
      item.y = cards.get(item.id).y;
    }
    store.set(item.id, item);
    msg.kind === "card" ? drawCard(item.id) : drawString(item.id);
  } else if (msg.ev === "del") {
    msg.kind === "card" ? dropCard(msg.id) : dropString(msg.id);
  } else if (msg.ev === "here") {
    $("here").textContent = msg.names.length > 1 ? `Here now: ${msg.names.join(", ")}.` : "";
  } else if (msg.ev === "error") {
    toast(`That didn't save: ${msg.text}.`);
  }
}
function applyLocal(m) {
  const store = m.kind === "card" ? cards : strings;
  if (m.op === "new") store.set(m.id, { id: m.id, title: "", text: "", img: "", label: "", hunch: false, color: "", author: me, ...m.patch });
  if (m.op === "put" && store.has(m.id)) Object.assign(store.get(m.id), m.patch);
  if (m.op === "del") store.delete(m.id);
}
function edit(op, kind, id, patch) {
  const msg = { op, kind, id, patch };
  applyLocal(msg);
  if (op === "del") kind === "card" ? dropCard(id) : dropString(id);
  else kind === "card" ? drawCard(id) : drawString(id);
  send(msg);
}

/* ---- drawing ---- */
function redrawAll() {
  [...els.keys()].forEach((id) => cards.has(id) || dropCard(id));
  [...knots.keys()].forEach((id) => strings.has(id) || dropString(id));
  cards.forEach((_, id) => drawCard(id));
  strings.forEach((_, id) => drawString(id));
}
function buildCard(id) {
  const card = make("article", "card", $("cards"));
  card.dataset.id = id;
  const h = [...id].reduce((a, c) => (a * 31 + c.charCodeAt(0)) % 997, 7);
  card.style.setProperty("--tilt", `${(h % 50) / 10 - 2.5}deg`);
  const e = { card, kind: make("span", "kind", card), photo: make("img", "photo", card) };
  e.photo.alt = "";
  e.photo.onload = () => drawStringsOf(id);
  for (const f of ["title", "text"]) {
    const box = (e[f] = make("div", f, card));
    box.tabIndex = 0;
    box.setAttribute("role", "textbox");
    box.dataset.field = f;
    if (f === "text") box.setAttribute("aria-multiline", "true");
  }
  const foot = make("div", "foot", card);
  e.by = make("span", "by", foot);
  e.add = make("button", "", foot);
  e.add.dataset.act = "photo";
  e.add.textContent = "Photo";
  e.del = make("button", "", foot);
  e.del.dataset.act = "del";
  e.del.textContent = "Remove";
  e.pin = make("button", "pin", $("pins"));
  e.pin.dataset.id = id;
  e.pin.title = "Drag to another card to tie string. Right-click for color.";
  els.set(id, e);
  return e;
}
function drawCard(id) {
  const c = cards.get(id);
  const e = els.get(id) || buildCard(id);
  const [kind, t, x] = HINTS[c.type];
  const state = ["held", "picked", "target"].filter((k) => e.card.classList.contains(k));
  e.card.className = ["card", c.type, ...state].join(" ");
  e.kind.textContent = kind;
  e.title.dataset.hint = t;
  e.text.dataset.hint = x;
  e.title.setAttribute("aria-label", t);
  e.text.setAttribute("aria-label", x);
  for (const f of ["title", "text"]) {
    if (!e[f].classList.contains("editing") && e[f].textContent !== c[f]) e[f].textContent = c[f];
  }
  e.photo.hidden = !c.img;
  const src = c.img ? `${base}/img/${c.img}` : "";
  if (src && e.photo.getAttribute("src") !== src) e.photo.src = src;
  e.by.textContent = c.author || "";
  e.pin.dataset.color = colorOf(c);
  e.pin.setAttribute("aria-label", `Tie string from ${c.title || kind}`);
  moveCard(id);
  $("empty").hidden = cards.size > 0;
}
function moveCard(id) {
  const c = cards.get(id), e = els.get(id);
  e.card.style.left = `${c.x}px`;
  e.card.style.top = `${c.y}px`;
  const p = pinOf(id);
  e.pin.style.left = `${p.x}px`;
  e.pin.style.top = `${p.y}px`;
  drawStringsOf(id);
}
function pinOf(id) {
  const c = cards.get(id);
  return { x: c.x + (c.type === "theory" ? 110 : 100), y: c.y + 10 };
}
function drawStringsOf(id) {
  strings.forEach((s) => (s.from === id || s.to === id) && drawString(s.id));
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
  e.g.setAttribute("class", s.hunch ? "hunch" : "");
  e.label.hidden = !s.label;
  e.label.textContent = s.label;
  e.label.style.left = `${c.x}px`;
  e.label.style.top = `${c.y}px`;
}
function dropCard(id) {
  const e = els.get(id);
  e?.card.remove();
  e?.pin.remove();
  els.delete(id);
  cards.delete(id);
  [...strings.values()].forEach((s) => (s.from === id || s.to === id) && dropString(s.id));
  if (tying === id) tie(null);
  if (picked === id) picked = null;
  $("empty").hidden = cards.size > 0;
}
function dropString(id) {
  const e = knots.get(id);
  e?.g.remove();
  e?.label.remove();
  knots.delete(id);
  strings.delete(id);
  if (openKnot === id) closeKnot(false);
}

/* ---- camera ---- */
function look() {
  $("world").style.transform = `translate(${cam.x}px,${cam.y}px) scale(${cam.k})`;
  $("view").style.backgroundPosition = `${cam.x}px ${cam.y}px`;
}
const toWorld = (x, y) => ({ x: (x - cam.x) / cam.k, y: (y - cam.y) / cam.k });
function zoom(k, x = innerWidth / 2, y = innerHeight / 2) {
  k = Math.min(2, Math.max(0.15, k));
  cam.x = x - ((x - cam.x) * k) / cam.k;
  cam.y = y - ((y - cam.y) * k) / cam.k;
  cam.k = k;
  look();
}
function fit() {
  if (cards.size) {
    const b = { l: 1e9, t: 1e9, r: -1e9, b: -1e9 };
    cards.forEach((c, id) => {
      const el = els.get(id).card;
      b.l = Math.min(b.l, c.x); b.t = Math.min(b.t, c.y);
      b.r = Math.max(b.r, c.x + el.offsetWidth); b.b = Math.max(b.b, c.y + el.offsetHeight);
    });
    const top = 80, bottom = 80, side = 30;
    cam.k = Math.min(1, Math.max(0.15, Math.min((innerWidth - side * 2) / (b.r - b.l), (innerHeight - top - bottom) / (b.b - b.t))));
    cam.x = innerWidth / 2 - ((b.l + b.r) / 2) * cam.k;
    cam.y = top + (innerHeight - top - bottom) / 2 - ((b.t + b.b) / 2) * cam.k;
  }
  look();
}
$("view").addEventListener("wheel", (e) => {
  e.preventDefault();
  const unit = e.deltaMode === 1 ? 16 : 1;
  if (e.ctrlKey || e.metaKey || (e.deltaX === 0 && Math.abs(e.deltaY) >= 100)) {
    zoom(cam.k * Math.exp(-Math.max(-60, Math.min(60, e.deltaY * unit)) * (e.ctrlKey ? 0.01 : 0.004)), e.clientX, e.clientY);
  } else {
    cam.x -= e.deltaX * unit;
    cam.y -= e.deltaY * unit;
    look();
  }
}, { passive: false });
$("in").onclick = () => zoom(cam.k * 1.25);
$("out").onclick = () => zoom(cam.k / 1.25);
$("fit").onclick = fit;

/* ---- pointer: drag cards, drag string, pan, pinch ---- */
const touches = new Map();
let press = null;
function longPress(id, x, y) {
  endDrag(null);
  navigator.vibrate?.(15);
  showColors("card", id, x, y);
}
let drag = null, pinch = null, temp = null, lastSent = 0;
$("view").addEventListener("pointerdown", (e) => {
  closeColors();
  if (e.button || (e.ctrlKey && e.pointerType === "mouse")) return; // right-click, or its Mac twin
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
  const at = { sx: e.clientX, sy: e.clientY, moved: false, target: e.target };
  if (pin) drag = { mode: "tie", id: pin.dataset.id, ...at };
  else if (card) {
    const c = cards.get(card.dataset.id);
    drag = { mode: "card", id: c.id, x: c.x, y: c.y, ...at };
  } else drag = { mode: "pan", x: cam.x, y: cam.y, ...at };
  if (e.pointerType === "touch" && drag.mode !== "pan") press = setTimeout(longPress, 550, drag.id, e.clientX, e.clientY);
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
  } else if (drag.mode === "card") {
    const c = cards.get(drag.id);
    if (!c) return (drag = null);
    els.get(drag.id).card.classList.add("held");
    c.x = Math.round(drag.x + dx / cam.k);
    c.y = Math.round(drag.y + dy / cam.k);
    moveCard(drag.id);
    if (Date.now() - lastSent > 60) {
      lastSent = Date.now();
      if (ws?.readyState === 1) send({ op: "put", kind: "card", id: drag.id, patch: { x: c.x, y: c.y } });
    }
  } else stretch(drag.id, e);
});
function cardAt(e) {
  for (const el of document.elementsFromPoint(e.clientX, e.clientY)) {
    const hit = el.closest(".card, .pin");
    if (hit) return hit.dataset.id;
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
  if (d.mode === "card") {
    els.get(d.id)?.card.classList.remove("held");
    const c = cards.get(d.id);
    if (d.moved && c) edit("put", "card", d.id, { x: c.x, y: c.y });
  }
  if (!e) return tie(null);
  if (d.mode === "tie") {
    if (d.moved) join(d.id, cardAt(e));
    else if (tying) join(tying, d.id);
    else tie(d.id);
  } else if (!d.moved) {
    if (tying) return join(tying, d.mode === "card" ? d.id : null);
    pick(d.mode === "card" ? d.id : null);
    const field = d.target.closest(".title, .text");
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
$("view").addEventListener("contextmenu", (e) => {
  if (e.target.closest(".editing")) return; // leave spell check alone
  e.preventDefault();
  const string = e.target.closest("[data-string]");
  const card = e.target.closest(".card, .pin");
  if (string) showColors("string", string.dataset.string, e.clientX, e.clientY);
  else if (card) showColors("card", card.dataset.id, e.clientX, e.clientY);
});
$("view").addEventListener("dblclick", (e) => {
  if (e.target.closest(".card, .pin, button, [data-string]")) return;
  const p = toWorld(e.clientX, e.clientY);
  addCard("note", p.x - 100, p.y - 20);
});
$("view").addEventListener("click", (e) => {
  const act = e.target.closest("[data-act]");
  const string = e.target.closest("[data-string]");
  if (string) return showKnot(string.dataset.string, e);
  // Pointer taps on a pin are handled above; detail 0 means the keyboard did it.
  const pin = e.target.closest(".pin");
  if (pin && e.detail === 0) return tying ? join(tying, pin.dataset.id) : tie(pin.dataset.id);
  if (!act) return;
  const id = act.closest(".card").dataset.id;
  if (act.dataset.act === "del") {
    const title = cards.get(id).title || "Card";
    edit("del", "card", id);
    toast(`${title} removed.`, () => send({ op: "restore", kind: "card", id }));
  } else {
    $("file").dataset.id = id;
    $("file").click();
  }
});
function pick(id) {
  if (picked) els.get(picked)?.card.classList.remove("picked");
  picked = id;
  if (id) els.get(id).card.classList.add("picked");
}

/* ---- writing on cards ---- */
let typing = null;
function startEditing(box) {
  if (box.classList.contains("editing")) return;
  box.classList.add("editing");
  box.contentEditable = "plaintext-only";
  box.focus();
  getSelection().selectAllChildren(box);
  getSelection().collapseToEnd();
}
function blurEditing() {
  if (document.activeElement?.closest?.(".card")) document.activeElement.blur();
}
function saveField(box) {
  clearTimeout(typing);
  const id = box.closest(".card")?.dataset.id, f = box.dataset.field;
  const value = box.innerText.replace(/\n$/, "").slice(0, f === "title" ? 120 : 4000);
  if (cards.has(id) && cards.get(id)[f] !== value) edit("put", "card", id, { [f]: value });
}
$("cards").addEventListener("focusin", (e) => e.target.dataset.field && startEditing(e.target));
$("cards").addEventListener("input", (e) => {
  clearTimeout(typing);
  typing = setTimeout(saveField, 500, e.target);
});
$("cards").addEventListener("focusout", (e) => {
  const box = e.target;
  if (!box.dataset.field) return;
  saveField(box);
  box.classList.remove("editing");
  box.contentEditable = "false";
  const c = cards.get(box.closest(".card")?.dataset.id);
  if (c) box.textContent = c[box.dataset.field];
});
$("cards").addEventListener("keydown", (e) => {
  if (e.key === "Enter" && e.target.dataset.field === "title") {
    e.preventDefault();
    e.target.nextElementSibling.focus();
  }
});
addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  blurEditing();
  closeKnot(true);
  closeColors();
  tie(null);
});
addEventListener("pagehide", blurEditing);

function addCard(type, x, y) {
  const id = newId();
  edit("new", "card", id, { type, x: Math.round(x), y: Math.round(y) });
  pick(id);
  startEditing(els.get(id).title);
}
$("add").addEventListener("click", (e) => {
  const type = e.target.dataset.type;
  if (!type) return;
  const p = toWorld(innerWidth / 2, innerHeight / 2 - 60);
  while ([...cards.values()].some((c) => Math.abs(c.x - p.x + 100) < 20 && Math.abs(c.y - p.y) < 20)) {
    p.x += 30;
    p.y += 30;
  }
  addCard(type, p.x - 100, p.y);
});

/* ---- photos are shrunk here before upload ---- */
$("file").onchange = async () => {
  const file = $("file").files[0], id = $("file").dataset.id;
  $("file").value = "";
  if (!file) return;
  try {
    const bmp = await createImageBitmap(file);
    const k = Math.min(1, 900 / Math.max(bmp.width, bmp.height));
    const cv = document.createElement("canvas");
    cv.width = Math.max(1, Math.round(bmp.width * k));
    cv.height = Math.max(1, Math.round(bmp.height * k));
    const cx = cv.getContext("2d");
    cx.fillStyle = "#fff";
    cx.fillRect(0, 0, cv.width, cv.height);
    cx.drawImage(bmp, 0, 0, cv.width, cv.height);
    const blob = await new Promise((r) => cv.toBlob(r, "image/jpeg", 0.85));
    const res = await fetch(`${base}/img`, { method: "POST", body: blob });
    if (!res.ok) throw new Error(await res.text());
    const { img } = await res.json();
    if (cards.has(id)) edit("put", "card", id, { img });
  } catch {
    toast("That photo didn't upload. Try a JPEG or PNG.");
  }
};

/* ---- colors ---- */
function swatches(box, kind, id) {
  const now = colorOf((kind === "card" ? cards : strings).get(id));
  box.replaceChildren(...COLORS.map((color) => {
    const b = make("button", "");
    const whose = Object.keys(playerColors).filter((n) => playerColors[n] === color).join(", ");
    b.dataset.color = color;
    b.title = whose ? `${color} (${whose})` : color;
    b.setAttribute("aria-label", b.title);
    b.setAttribute("aria-pressed", color === now);
    b.onclick = () => {
      if ((kind === "card" ? cards : strings).has(id)) edit("put", kind, id, { color });
      if (box === $("colors")) closeColors();
      else swatches(box, kind, id);
    };
    return b;
  }));
}
function showColors(kind, id, x, y) {
  closeKnot(true);
  tie(null);
  if (!(kind === "card" ? cards : strings).has(id)) return;
  const box = $("colors");
  box.setAttribute("aria-label", kind === "card" ? "Pin color" : "String color");
  swatches(box, kind, id);
  box.hidden = false;
  box.style.left = `${Math.max(8, Math.min(innerWidth - box.offsetWidth - 8, x + 6))}px`;
  box.style.top = `${Math.max(8, Math.min(innerHeight - box.offsetHeight - 8, y + 6))}px`;
}
function closeColors() {
  $("colors").hidden = true;
}

/* ---- string editor ---- */
function showKnot(id, e) {
  closeKnot(true);
  closeColors();
  const s = strings.get(id);
  if (!s) return;
  openKnot = id;
  $("why").value = s.label;
  $("hunch").checked = s.hunch;
  swatches($("knot-colors"), "string", id);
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
  const patch = { label: $("why").value.trim(), hunch: $("hunch").checked };
  if (patch.label !== s.label || patch.hunch !== s.hunch) edit("put", "string", id, patch);
}
$("knot").onsubmit = (e) => { e.preventDefault(); closeKnot(true); };
$("cut").onclick = () => {
  const { from, to, label, hunch, ...s } = strings.get(openKnot);
  const color = colorOf(s);
  edit("del", "string", openKnot);
  toast("String cut.", () => cards.has(from) && cards.has(to) && edit("new", "string", newId(), { from, to, label, hunch, color }));
};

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
  me = name.trim();
  if (!me) return;
  localStorage.setItem(nameKey, me);
  $("me").textContent = `You're ${me}`;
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
$("who").addEventListener("submit", (e) => { e.preventDefault(); setName($("other").value); });
$("who").addEventListener("cancel", (e) => me || e.preventDefault());
$("me").onclick = () => $("who").showModal();
if (me) setName(me);
$("export").href = `${base}/export.json`;
look();
connect();
