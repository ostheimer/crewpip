import { test } from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../src/db.js";
import { Inbox } from "../src/inbox.js";
import { Board } from "../src/board.js";

// Akzeptanztests Issue #56: Claude an Claude lehnt CrewPip nur ab, wenn der Empfänger läuft.
// Ruht er, stellt CrewPip zu, und die Post wartet bis zu seiner nächsten Eingabe.

/** Läuft: die Claude-Registry nennt einen lebenden Prozess. Dieser Testprozess lebt sicher. */
const ALIVE = process.pid;
/** Ruht: der Prozess ist beendet. So hohe PIDs vergeben macOS und Linux nicht. */
const DEAD = 2147483646;

function setup() {
  const db = openDb(":memory:");
  const board = new Board(db, { titles: new Map(), projects: new Map() });
  const inbox = new Inbox(db, board);
  // Absender: ein laufender Claude-Arbeitschat in einem anderen Projekt.
  inbox.upsertSession({ id: "worker", app: "claude", cwd: "/p/kunde", name: "Arbeitschat", pid: ALIVE });
  return { inbox };
}
const pendingIds = (inbox: Inbox, id: string) => inbox.pendingFor(id).map((m) => m.id);

test("#56 Empfänger läuft: CrewPip lehnt ab und verweist auf SendMessage", () => {
  const { inbox } = setup();
  inbox.upsertSession({ id: "pm", app: "claude", cwd: "/p/firma", name: "PM firma", pid: ALIVE });
  inbox.upsertSession({ id: "dir", app: "claude", cwd: "/p/zentrale", name: "Director", pid: ALIVE });
  inbox.syncNameRoles();
  for (const to of ["session:pm", "pm:firma", "pm:firma@claude", "director", "director@claude"]) {
    assert.throws(() => inbox.post({ sessionId: "worker" }, to, "Umweg"), /SendMessage/, to);
  }
  assert.equal(inbox.recent().length, 0, "nichts abgelegt");
});

test("#56 Empfänger ruht: CrewPip stellt zu, die Post wartet bis zur nächsten Eingabe", () => {
  const { inbox } = setup();
  // Ruhend, aber noch nicht ausgetragen: Prozess weg, Registry-Abgleich steht noch aus.
  inbox.upsertSession({ id: "pm", app: "claude", cwd: "/p/firma", name: "PM firma", pid: DEAD });
  inbox.upsertSession({ id: "dir", app: "claude", cwd: "/p/zentrale", name: "Director", pid: DEAD });
  inbox.syncNameRoles();
  const a = inbox.post({ sessionId: "worker" }, "session:pm", "Direkt");
  const b = inbox.post({ sessionId: "worker" }, "pm:firma@claude", "An die Rolle");
  const c = inbox.post({ sessionId: "worker" }, "director", "An den Director");
  for (const m of [a, b, c]) assert.equal(m.waitsForNextInput, true, `Absender erfährt es (#${m.id})`);
  assert.deepEqual(pendingIds(inbox, "pm"), [a.id, b.id]);
  assert.deepEqual(pendingIds(inbox, "dir"), [c.id]);

  // Beendeter Chat (Registry hat ihn ausgetragen): Post an ihn wartet, bis er zurückkommt.
  inbox.endSession("pm");
  const d = inbox.post({ sessionId: "worker" }, "session:pm", "Nach dem Ende");
  assert.equal(d.waitsForNextInput, true);
  inbox.upsertSession({ id: "pm", app: "claude", cwd: "/p/firma", name: "PM firma", pid: ALIVE });
  assert.ok(pendingIds(inbox, "pm").includes(d.id), "nach der Rückkehr zugestellt");
});

test("#56 Rolle unbesetzt: Rollen-Post wartet, bis jemand die Rolle übernimmt", () => {
  const { inbox } = setup();
  const m = inbox.post({ sessionId: "worker" }, "pm:firma@claude", "Wer immer PM wird");
  const d = inbox.post({ sessionId: "worker" }, "director", "Wer immer Director wird");
  assert.equal(m.waitsForNextInput, true);
  assert.equal(d.waitsForNextInput, true);
  inbox.upsertSession({ id: "pm", app: "claude", cwd: "/p/firma", name: "PM firma", pid: ALIVE });
  inbox.upsertSession({ id: "dir", app: "claude", cwd: "/p/zentrale", name: "Director", pid: ALIVE });
  inbox.syncNameRoles();
  assert.deepEqual(pendingIds(inbox, "pm"), [m.id]);
  assert.deepEqual(pendingIds(inbox, "dir"), [d.id]);
});

test("#56 Post zwischen Apps bleibt unberührt und trägt keinen Hinweis", () => {
  const { inbox } = setup();
  inbox.upsertSession({ id: "pm-codex", app: "codex", cwd: "/p/firma", name: "PM firma", pid: ALIVE });
  inbox.syncNameRoles();
  const m = inbox.post({ sessionId: "worker" }, "pm:firma@codex", "Zwischen Apps");
  assert.equal(m.waitsForNextInput, undefined);
  assert.deepEqual(pendingIds(inbox, "pm-codex"), [m.id]);
});

test("#56 Post an sich selbst und an einen MCP-Platzhalter bleibt abgelehnt", () => {
  const { inbox } = setup();
  inbox.upsertSession({ id: "pm", app: "claude", cwd: "/p/firma", name: "PM firma", pid: DEAD });
  inbox.syncNameRoles();
  // Der PM selbst ruht laut Registry, schreibt aber gerade: an sich und an die eigene Rolle.
  assert.throws(() => inbox.post({ sessionId: "pm" }, "session:pm", "An mich"), /SendMessage/);
  assert.throws(() => inbox.post({ sessionId: "pm" }, "pm:firma@claude", "An meine Rolle"), /SendMessage/);
  inbox.upsertSession({ id: "mcp-platzhalter", app: "claude", cwd: "/p/ohne-hook" });
  assert.throws(() => inbox.post({ sessionId: "worker" }, "session:mcp-platzhalter", "An Platzhalter"), /SendMessage/);
  assert.equal(inbox.recent().length, 0, "nichts abgelegt");
});
