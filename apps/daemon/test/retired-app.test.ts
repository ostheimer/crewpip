import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { openDb } from "../src/db.js";
import { MIGRATIONS } from "../src/migrations.js";
import { Inbox } from "../src/inbox.js";
import { Board } from "../src/board.js";
import { Runner } from "../src/runner/index.js";
import { createDaemon } from "../src/http.js";

// Akzeptanztests #65: Die frühere dritte App ist aus CrewPip entfernt. Post an sie wird
// verständlich abgelehnt, ihre Hooks melden keinen Chat mehr an, offene Sitzungen aus dem
// Bestand werden beendet (nicht gelöscht) und ihre Nachrichten bleiben als Historie lesbar.

const RETIRED = "antigravity";

function setup() {
  const db = openDb(":memory:");
  const board = new Board(db, { titles: new Map(), projects: new Map() });
  return { db, board, inbox: new Inbox(db, board) };
}

test("#65 Post an die entfernte App wird verständlich abgelehnt", () => {
  const { inbox } = setup();
  inbox.upsertSession({ id: "absender", app: "claude", cwd: "/p/crewpip" });
  for (const ziel of [`app:${RETIRED}`, `pm:crewpip@${RETIRED}`, `director@${RETIRED}`]) {
    assert.throws(() => inbox.post({ sessionId: "absender" }, ziel, "Hallo"), /nicht mehr an CrewPip angebunden/, ziel);
  }
  assert.equal(inbox.recent().length, 0, "nichts abgelegt");
});

test("#65 Hooks der entfernten App melden keinen Chat an", async () => {
  const { db, board, inbox } = setup();
  const runner = new Runner(db, board, { logDir: fs.mkdtempSync(path.join(os.tmpdir(), "crewpip-runs-")), timeoutMs: 5000, log: () => {} });
  const daemon = createDaemon(inbox, board, runner, { log: () => {}, probe: { owner: async () => null, agentChain: async () => [] } });
  await new Promise<void>((r) => daemon.server.listen(0, "127.0.0.1", r));
  try {
    const base = `http://127.0.0.1:${(daemon.server.address() as net.AddressInfo).port}`;
    for (const url of [`${base}/hooks/${RETIRED}/session-start`, `${base}/hooks/other/session-start`]) {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sessionId: "alt-1", cwd: "/p/crewpip", app: RETIRED }),
      });
      const body = await res.json() as { session: unknown };
      assert.equal(body.session, null, url);
    }
    assert.deepEqual(inbox.sessions({ includeEnded: true }).map((s) => s.id), []);
  } finally {
    await daemon.close();
  }
});

test("#65 Umzug beendet offene Sitzungen der entfernten App; Nachrichten und Zustellungen bleiben", () => {
  const p = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "crewpip-65-")), "crewpip.db");
  // Stand vor #65 nachbauen: alle Umzüge bis 0013.
  const old = new DatabaseSync(p);
  old.exec("CREATE TABLE schema_migrations (id TEXT PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')))");
  for (const m of MIGRATIONS.slice(0, MIGRATIONS.findIndex((x) => x.id === "0013-rollen-je-app-nachtrag") + 1)) {
    m.up(old);
    old.prepare("INSERT INTO schema_migrations(id) VALUES (?)").run(m.id);
  }
  old.exec("INSERT INTO projects(id, name, root) VALUES ('cp', 'crewpip', '/p/crewpip')");
  const ins = old.prepare(`INSERT INTO sessions(id, app, project, project_id, cwd, name, name_source, status, ended_at)
    VALUES (?, ?, 'crewpip', 'cp', '/p/crewpip', ?, 'user', 'idle', ?)`);
  ins.run("ag-offen", RETIRED, "Gespräch offen", null);
  ins.run("ag-beendet", RETIRED, "Gespräch beendet", "2026-12-01T10:00:00.000Z");
  ins.run("cl", "claude", "Claude-Chat", null);
  old.exec(`INSERT INTO messages(id, from_kind, from_id, from_app, from_project, from_name, to_target, text)
    VALUES (1, 'session', 'ag-offen', '${RETIRED}', 'crewpip', 'Gespräch offen', 'session:cl', 'Alte Post')`);
  old.exec("INSERT INTO deliveries(message_id, session_id, method) VALUES (1, 'cl', 'hook-prompt')");
  // Post an die App selbst, aus der Zeit vor #65: muss lesbar bleiben, auch wenn sie heute abgelehnt würde.
  const alt = old.prepare(`INSERT INTO messages(id, from_kind, from_id, from_app, from_project, from_name, to_target, text)
    VALUES (?, 'session', 'cl', 'claude', 'crewpip', 'Claude-Chat', ?, ?)`);
  alt.run(2, `app:${RETIRED}`, "An alle der App");
  alt.run(3, `pm:crewpip@${RETIRED}`, "An ihren PM");
  alt.run(4, `director@${RETIRED}`, "An ihren Director");
  old.prepare("INSERT INTO role_changes(role, project_id, app, from_session, to_session, actor) VALUES ('pm', 'cp', ?, NULL, 'ag-offen', 'dashboard')").run(RETIRED);
  old.prepare("INSERT INTO runs(project_id, app, cwd, prompt, mode, log_path) VALUES ('cp', ?, '/p/crewpip', 'alt', 'read-only', '/tmp/x.log')").run(RETIRED);
  old.close();

  const db = openDb(p);
  const row = (id: string) => db.prepare("SELECT ended_at FROM sessions WHERE id = ?").get(id) as { ended_at: string | null };
  assert.ok(row("ag-offen").ended_at, "offene Sitzung ist beendet");
  assert.equal(row("ag-beendet").ended_at, "2026-12-01T10:00:00.000Z", "bereits beendete bleibt unverändert");
  assert.equal(row("cl").ended_at, null, "andere Apps unberührt");
  assert.equal((db.prepare("SELECT COUNT(*) AS n FROM sessions").get() as { n: number }).n, 3, "nichts gelöscht");

  const inbox = new Inbox(db, new Board(db, { titles: new Map(), projects: new Map() }));
  assert.deepEqual(inbox.sessions().map((s) => s.id), ["cl"], "list_sessions zeigt nur noch die übrigen Apps");
  for (const s of inbox.sessions({ includeEnded: true })) assert.notEqual(s.app, RETIRED, "Historie zeigt keine unbekannte App");

  const all = inbox.recent();
  assert.deepEqual(all.map((x) => x.text).sort(), ["Alte Post", "An alle der App", "An ihren Director", "An ihren PM"], "alle alten Nachrichten bleiben lesbar");
  for (const x of all.filter((x) => x.text !== "Alte Post")) assert.deepEqual(x.pending, [], `${x.text}: wartet auf niemanden`);
  const m = all.find((x) => x.text === "Alte Post");
  assert.equal(m?.text, "Alte Post", "Nachricht bleibt erhalten");
  assert.equal(m?.from.kind === "session" ? m.from.app : null, "other", "Absender wird als App ohne eigenes Zeichen gezeigt");
  assert.deepEqual(m?.deliveries.map((d) => d.sessionId), ["cl"], "Zustellung bleibt erhalten");
  assert.deepEqual(inbox.roleChanges().map((c) => c.app), ["other"], "Rollenwechsel zeigt keine unbekannte App");
  const board = new Board(db, { titles: new Map(), projects: new Map() });
  const runner = new Runner(db, board, { logDir: fs.mkdtempSync(path.join(os.tmpdir(), "crewpip-runs-")), timeoutMs: 5000, log: () => {} });
  assert.deepEqual(runner.runs().map((x) => x.app), ["other"], "Lauf zeigt keine unbekannte App");
  db.close();
});
