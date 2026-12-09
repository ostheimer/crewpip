import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { WebSocket } from "ws";
import type { WsEvent } from "@crewpip/shared";
import { openDb } from "../src/db.js";
// Als Namensraum geladen, damit die Datei auch am Stand vor #69 lädt und jeder Test einzeln
// an seinem fehlenden Verhalten scheitert statt an einem fehlenden Export.
import * as inboxModule from "../src/inbox.js";
import { Inbox } from "../src/inbox.js";
import { Board } from "../src/board.js";
import { Runner } from "../src/runner/index.js";
import { createDaemon } from "../src/http.js";

/**
 * #69: Bei vielen kurzlebigen Sitzungen stand der Dienst bei 100 % Rechenzeit. Gemessen
 * (Profil am Nachbau mit einer Kopie der echten Datenbank): Jede einzelne Änderung an einer
 * Sitzung baute die ganze Sitzungsliste für die Oberfläche neu auf, auch ohne offene Oberfläche;
 * ein Registry-Abgleich mit 112 Einträgen tat das 55-mal und blockierte 5,7 s.
 */

const TOKEN = "t";

async function daemonWith(inbox: Inbox, board: Board, db: ReturnType<typeof openDb>) {
  const runner = new Runner(db, board, { logDir: fs.mkdtempSync(path.join(os.tmpdir(), "crewpip-runs-")), timeoutMs: 5000, log: () => {} });
  const daemon = createDaemon(inbox, board, runner, { log: () => {}, token: TOKEN });
  await new Promise<void>((r) => daemon.server.listen(0, "127.0.0.1", r));
  return { daemon, port: (daemon.server.address() as net.AddressInfo).port };
}

/** Zählt, wie oft die Sitzungsliste aufgebaut wird. */
function countRebuilds(inbox: Inbox): { n: number } {
  const counter = { n: 0 };
  const original = inbox.sessions.bind(inbox);
  inbox.sessions = (opts) => {
    counter.n++;
    return original(opts);
  };
  return counter;
}

function liveSessions(inbox: Inbox, n: number): void {
  for (let i = 0; i < n; i++) inbox.upsertSession({ id: `codex-${i}`, app: "codex", cwd: `/p/proj-${i % 7}`, name: `Chat ${i}` });
}

const settle = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("Ohne offene Oberfläche baut der Dienst die Sitzungsliste bei Änderungen nicht auf", async () => {
  const db = openDb(":memory:");
  const board = new Board(db);
  const inbox = new Inbox(db, board);
  const { daemon } = await daemonWith(inbox, board, db);
  try {
    liveSessions(inbox, 50);
    const rebuilds = countRebuilds(inbox);
    const sync = inbox.registrySync();
    for (let i = 0; i < 100; i++) {
      sync.upsert({ pid: process.pid, sessionId: `claude-${i}`, cwd: "/p/claude", name: `c${i}`, nameSource: "derived", startedAt: null, status: "idle", statusAt: null });
    }
    await settle(400);
    assert.equal(rebuilds.n, 0, "niemand sieht zu: kein Aufbau der Liste");
  } finally {
    await daemon.close();
  }
});

test("Viele Änderungen kurz hintereinander ergeben einen Aufbau der Liste, mit dem neuesten Stand", async () => {
  const db = openDb(":memory:");
  const board = new Board(db);
  const inbox = new Inbox(db, board);
  const { daemon, port } = await daemonWith(inbox, board, db);
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${TOKEN}`);
  const events: WsEvent[] = [];
  ws.on("message", (d) => events.push(JSON.parse(String(d)) as WsEvent));
  try {
    await new Promise<void>((r, j) => { ws.once("open", () => r()); ws.once("error", j); });
    liveSessions(inbox, 50);
    await settle(400);
    events.length = 0;
    const rebuilds = countRebuilds(inbox);
    const sync = inbox.registrySync();
    for (let i = 0; i < 100; i++) {
      sync.upsert({ pid: process.pid, sessionId: `claude-${i}`, cwd: "/p/claude", name: `c${i}`, nameSource: "derived", startedAt: null, status: "idle", statusAt: null });
    }
    await settle(600);
    assert.ok(rebuilds.n <= 2, `höchstens zwei Aufbauten für 100 Änderungen, gezählt: ${rebuilds.n}`);
    const lists = events.filter((e): e is Extract<WsEvent, { type: "sessions" }> => e.type === "sessions");
    assert.ok(lists.length >= 1, "die Oberfläche bekommt die Liste trotzdem");
    assert.equal(lists.at(-1)!.sessions.length, 150, "die zuletzt gesendete Liste enthält alle Änderungen");
  } finally {
    ws.close();
    await daemon.close();
  }
});

test("Sitzungen ohne lebenden Prozess werden ausgetragen, Verlauf und wartende Post bleiben", () => {
  const STALE_WITHOUT_PROCESS_MS = inboxModule.STALE_WITHOUT_PROCESS_MS;
  assert.equal(typeof STALE_WITHOUT_PROCESS_MS, "number", "Frist für Sitzungen ohne bekannten Prozess");
  const db = openDb(":memory:");
  const board = new Board(db);
  const inbox = new Inbox(db, board);
  // Ein Prozess, der sicher beendet ist.
  const dead = spawnSync(process.execPath, ["-e", ""]).pid!;
  const now = Date.parse("2026-12-09T12:00:00.000Z");
  const ago = (ms: number) => new Date(now - ms).toISOString();
  const chain = (pid: number) => [{ pid, comm: "codex" }];

  inbox.upsertSession({ id: "tot", app: "codex", cwd: "/p/a" });
  inbox.setProcChain("tot", chain(dead));
  inbox.upsertSession({ id: "lebt", app: "codex", cwd: "/p/a" });
  inbox.setProcChain("lebt", chain(process.pid));
  inbox.upsertSession({ id: "still-alt", app: "codex", cwd: "/p/b" });
  inbox.upsertSession({ id: "still-neu", app: "codex", cwd: "/p/b" });
  inbox.upsertSession({ id: "claude-registry", app: "claude", cwd: "/p/c", pid: process.pid });
  const seen = db.prepare("UPDATE sessions SET last_seen_at = ? WHERE id = ?");
  seen.run(ago(10 * 60_000), "tot");
  seen.run(ago(STALE_WITHOUT_PROCESS_MS + 60_000), "still-alt");
  seen.run(ago(60_000), "still-neu");
  seen.run(ago(STALE_WITHOUT_PROCESS_MS + 60_000), "lebt");
  seen.run(ago(STALE_WITHOUT_PROCESS_MS + 60_000), "claude-registry");
  const msg = inbox.post({ human: "Mensch" }, "session:still-alt", "wartet");

  const ended = inbox.endStale(now);

  assert.deepEqual(ended.sort(), ["still-alt", "tot"]);
  const live = inbox.sessions().map((s) => s.id).sort();
  assert.deepEqual(live, ["claude-registry", "lebt", "still-neu"], "lebender Prozess oder kürzlich aktiv: bleibt");
  assert.equal(inbox.session("still-alt")?.status, "ended", "ausgetragen, nicht gelöscht");
  assert.ok(inbox.message(msg.id), "die Nachricht bleibt erhalten");

  // Meldet sich die Sitzung zurück, ist sie wieder da und bekommt ihre Post.
  inbox.upsertSession({ id: "still-alt", app: "codex", cwd: "/p/b", status: "working" });
  assert.deepEqual(inbox.take("still-alt", "hook-prompt").map((m) => m.text), ["wartet"]);
});

test("Ein gerade zurückgekehrter Chat mit der Kette seines alten Prozesses bleibt offen", () => {
  const db = openDb(":memory:");
  const board = new Board(db);
  const inbox = new Inbox(db, board);
  const dead = spawnSync(process.execPath, ["-e", ""]).pid!;
  // So steht es nach upsertSession im Hook, bevor die neue Kette ermittelt ist oder wenn die
  // Prozesssuche ins Zeitlimit läuft: offen, eben gesehen, Kette des alten Prozesses.
  inbox.upsertSession({ id: "zurueck", app: "codex", cwd: "/p/a", status: "working" });
  inbox.setProcChain("zurueck", [{ pid: dead, comm: "codex" }]);
  assert.deepEqual(inbox.endStale(), [], "eben noch aktiv: bleibt offen");
  const later = Date.now() + inboxModule.STALE_DEAD_PROCESS_MS + 60_000;
  assert.deepEqual(inbox.endStale(later), ["zurueck"], "erst nach der Ruhefrist ausgetragen");
});
