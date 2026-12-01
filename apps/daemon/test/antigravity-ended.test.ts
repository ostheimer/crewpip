/**
 * Akzeptanztest #29: Antigravity kennt kein SessionEnd. CrewPip trägt gelöschte Gespräche und
 * beendete Unteragenten selbst aus. Sie verschwinden aus der Übersicht, die Historie bleibt.
 */
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { openDb } from "../src/db.js";
import { Inbox } from "../src/inbox.js";
import { Board } from "../src/board.js";
import { findEndedAntigravity } from "../src/registry/antigravity.js";

const MAIN = "20000000-1111-2222-3333-000000000001"; // Hauptgespräch, läuft
const DELETED = "20000000-1111-2222-3333-000000000002"; // in Antigravity gelöscht
const SUB_DONE = "20000000-1111-2222-3333-000000000003"; // Unteragent, fertig
const SUB_RUNNING = "20000000-1111-2222-3333-000000000004"; // Unteragent, arbeitet
const FRESH = "20000000-1111-2222-3333-000000000005"; // eben angelegt, noch nicht im Index
const ARCHIVED = "20000000-1111-2222-3333-000000000006"; // archiviert, Dateien vorhanden
const FORK = "20000000-1111-2222-3333-000000000007"; // Elternfeld, aber Tiefe 0: kein Unteragent

function antigravityRoot(): string {
  const root = mkdtempSync(path.join(tmpdir(), "crewpip-ended-test-"));
  mkdirSync(path.join(root, "brain"));
  mkdirSync(path.join(root, "conversations"));
  for (const id of [MAIN, SUB_DONE, SUB_RUNNING, ARCHIVED, FORK]) {
    mkdirSync(path.join(root, "brain", id));
    writeFileSync(path.join(root, "conversations", id + ".db"), "");
  }
  const db = new DatabaseSync(path.join(root, "conversation_summaries.db"));
  db.exec(`
    CREATE TABLE search_schema_version(version INTEGER);
    INSERT INTO search_schema_version VALUES (3);
    CREATE TABLE conversation_summaries(conversation_id TEXT PRIMARY KEY, status TEXT NOT NULL DEFAULT '',
      parent_conversation_id TEXT NOT NULL DEFAULT '', nesting_depth INTEGER NOT NULL DEFAULT 0, app_data_dir TEXT NOT NULL DEFAULT '');
    INSERT INTO conversation_summaries VALUES
      ('${MAIN}', 'CASCADE_RUN_STATUS_IDLE', '', 0, 'antigravity'),
      ('${SUB_DONE}', 'CASCADE_RUN_STATUS_IDLE', '${MAIN}', 1, 'antigravity'),
      ('${SUB_RUNNING}', 'CASCADE_RUN_STATUS_RUNNING', '${MAIN}', 1, 'antigravity'),
      ('${ARCHIVED}', 'CASCADE_RUN_STATUS_IDLE', '', 0, 'antigravity'),
      ('${FORK}', 'CASCADE_RUN_STATUS_IDLE', '${MAIN}', 0, 'antigravity');
  `);
  db.close();
  return root;
}

test("Gelöschte Gespräche und fertige Unteragenten werden ausgetragen, Historie bleibt", async () => {
  const root = antigravityRoot();
  try {
    const db = openDb(":memory:");
    const inbox = new Inbox(db, new Board(db));
    const cwd = mkdtempSync(path.join(tmpdir(), "crewpip-ended-cwd-"));
    for (const id of [MAIN, DELETED, SUB_DONE, SUB_RUNNING, FRESH, ARCHIVED, FORK]) inbox.upsertSession({ id, app: "antigravity", cwd });
    const old = new Date(Date.now() - 60 * 60_000).toISOString();
    db.prepare("UPDATE sessions SET started_at = ? WHERE id <> ?").run(old, FRESH);
    inbox.post({ human: "Andreas" }, `session:${DELETED}`, "liegt noch da");

    const open = db.prepare("SELECT id, started_at FROM sessions WHERE app = 'antigravity' AND ended_at IS NULL").all() as { id: string; started_at: string }[];
    const ended = await findEndedAntigravity(open.map(r => ({ id: r.id, startedAt: r.started_at })), root);
    assert.deepEqual([...ended.entries()].sort(), [[DELETED, "deleted"], [SUB_DONE, "subagent"]].sort());
    for (const id of ended.keys()) inbox.endSession(id);

    const visible = inbox.sessions().map(s => s.id).sort();
    assert.deepEqual(visible, [MAIN, SUB_RUNNING, FRESH, ARCHIVED, FORK].sort());
    // Keine Zustellung mehr, auch nicht über App-Post; ein laufendes Gespräch bekommt sie.
    inbox.post({ human: "Andreas" }, "app:antigravity", "an alle Antigravity-Chats");
    assert.equal(inbox.pendingFor(DELETED).length, 0);
    assert.equal(inbox.pendingFor(SUB_DONE).length, 0);
    assert.equal(inbox.pendingFor(MAIN).length, 1);
    // Nicht hart gelöscht: Zeile und Nachricht sind noch da.
    assert.ok(db.prepare("SELECT 1 FROM sessions WHERE id = ? AND ended_at IS NOT NULL").get(DELETED));
    assert.equal(inbox.recentFor(DELETED, 10).length, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("Ohne lesbare Antigravity-Daten wird nichts ausgetragen", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "crewpip-ended-empty-"));
  try {
    const old = new Date(Date.now() - 60 * 60_000).toISOString();
    // Weder Index noch Ordner: das belegt kein Löschen.
    assert.equal((await findEndedAntigravity([{ id: DELETED, startedAt: old }], root)).size, 0);
    mkdirSync(path.join(root, "brain"));
    mkdirSync(path.join(root, "conversations"));
    writeFileSync(path.join(root, "conversation_summaries.db"), "kein sqlite");
    assert.equal((await findEndedAntigravity([{ id: DELETED, startedAt: old }], root)).size, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
