/* The one piece of the page that isn't plain script: a shared pad, built from Yjs and
   CodeMirror into web/vendor/pad.js by `npm run build` here. The board talks to it only
   through Pad.mount, and carries what it sends over its own WebSocket. */
import * as Y from "yjs";
import { Awareness, encodeAwarenessUpdate, applyAwarenessUpdate, removeAwarenessStates } from "y-protocols/awareness";
import { yCollab, yUndoManagerKeymap } from "y-codemirror.next";
import { EditorView, Decoration, keymap, placeholder } from "@codemirror/view";
import { EditorState, StateField, StateEffect, RangeSetBuilder } from "@codemirror/state";
import { defaultKeymap } from "@codemirror/commands";
import { toBase64, fromBase64 } from "lib0/buffer";

const REMOTE = Symbol("remote");
const SIGNING = Symbol("signing");

/* Who wrote what: each stretch of text carries its writer's name, and is drawn in their
   handwriting. Text from before there were names has none and stays in the page's own hand. */
const redraw = StateEffect.define();
const writing = StateField.define({
  create: () => Decoration.none,
  update: (marks, tr) => tr.effects.find((e) => e.is(redraw))?.value ?? marks.map(tr.changes),
  provide: (field) => EditorView.decorations.from(field),
});
const inHand = new Map();
const markFor = (hand) => inHand.get(hand) || inHand.set(hand, Decoration.mark({ attributes: { "data-hand": hand } })).get(hand);
function marksOf(ytext, handOf) {
  const marks = new RangeSetBuilder();
  let at = 0;
  for (const { insert, attributes } of ytext.toDelta()) {
    const n = typeof insert === "string" ? insert.length : 1;
    const hand = attributes?.by && handOf(attributes.by);
    if (hand && n) marks.add(at, at + n, markFor(hand));
    at += n;
  }
  return { marks: marks.finish(), length: at };
}

/* send(op, data) carries "pad-edit" and "pad-aware" to the server, as base64. With handOf,
   what you type is signed with your name, and everyone's words are drawn in handOf(their name). */
export function mount(parent, { name, color, hint = "", limit = 20000, send, handOf }) {
  const doc = new Y.Doc();
  const ytext = doc.getText("pad");
  const awareness = new Awareness(doc);
  const mine = () => toBase64(encodeAwarenessUpdate(awareness, [doc.clientID]));
  doc.on("update", (update, origin) => origin !== REMOTE && send("pad-edit", toBase64(update)));
  awareness.on("update", ({ added, updated, removed }, origin) => {
    if (origin !== REMOTE) send("pad-aware", toBase64(encodeAwarenessUpdate(awareness, [...added, ...updated, ...removed])));
    else if (added.length && awareness.getLocalState()) send("pad-aware", mine()); // someone new: show them where you are
  });
  const introduce = () => awareness.setLocalStateField("user", { name, color, colorLight: `${color}33` });
  introduce();
  // Only your own typing, which yCollab adds here. By default it would also take in the tidying
  // Yjs does after others' edits, and an undo would be spent on that.
  const undo = new Y.UndoManager(ytext, { trackedOrigins: new Set() });
  // Typing stops at the limit. Others' edits always land, or the copies would drift apart.
  const full = EditorState.transactionFilter.of((tr) =>
    tr.docChanged && tr.newDoc.length > limit && tr.newDoc.length > tr.startState.doc.length &&
    (tr.isUserEvent("input") || tr.isUserEvent("move")) ? [] : tr);
  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc: ytext.toString(),
      extensions: [keymap.of([...yUndoManagerKeymap, ...defaultKeymap]), EditorView.lineWrapping, placeholder(hint), full, writing,
        EditorView.contentAttributes.of({ "aria-label": hint, spellcheck: "true" }),
        yCollab(ytext, awareness, { undoManager: undo })],
    }),
  });
  // The binding writes your typing into ytext in the middle of an editor update, when the editor
  // can't take another change. So signing it, and redrawing the hands, waits until just after.
  let unsigned = [], waiting = false, gone = false;
  const signLater = () => {
    if (waiting) return;
    waiting = true;
    queueMicrotask(() => {
      waiting = false;
      if (gone || !handOf) return;
      const spans = unsigned.map(([from, to]) => [Y.createAbsolutePositionFromRelativePosition(from, doc)?.index,
        Y.createAbsolutePositionFromRelativePosition(to, doc)?.index]).filter(([a, b]) => b > a);
      unsigned = [];
      if (spans.length) doc.transact(() => spans.forEach(([a, b]) => ytext.format(a, b - a, { by: name })), SIGNING);
      const { marks, length } = marksOf(ytext, handOf);
      if (length === view.state.doc.length) view.dispatch({ effects: redraw.of(marks) });
    });
  };
  ytext.observe((event, tr) => {
    if (handOf && tr.local && tr.origin !== SIGNING && tr.origin !== REMOTE && !undo.undoing) { // undo may bring back others' words; redo only yours
      let at = 0;
      for (const { insert, retain, attributes } of event.delta) {
        if (retain) at += retain;
        if (typeof insert !== "string") continue;
        if (attributes?.by !== name) {
          unsigned.push([Y.createRelativePositionFromTypeIndex(ytext, at), Y.createRelativePositionFromTypeIndex(ytext, at + insert.length, -1)]);
        }
        at += insert.length;
      }
    }
    signLater();
  });
  return {
    redraw: signLater, // after someone changes their handwriting
    rename(to, ink) { // what you type from here on is signed with the new name
      name = to;
      color = ink;
      introduce();
    },
    take: (data) => Y.applyUpdate(doc, fromBase64(data), REMOTE),
    seen: (data) => applyAwarenessUpdate(awareness, fromBase64(data), REMOTE),
    whole: () => toBase64(Y.encodeStateAsUpdate(doc)),
    text: () => ytext.toString(),
    focus: () => view.focus(),
    destroy() {
      gone = true;
      removeAwarenessStates(awareness, [doc.clientID], "local");
      awareness.destroy();
      view.destroy();
      doc.destroy();
    },
  };
}
