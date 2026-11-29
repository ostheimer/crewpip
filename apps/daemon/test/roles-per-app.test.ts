import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openDb } from "../src/db.js";
import { MIGRATIONS } from "../src/migrations.js";
import { Inbox } from "../src/inbox.js";
import { Board } from "../src/board.js";

// Akzeptanztests Issue #53: PM und Director je App; CrewPip vermittelt nur zwischen Apps.

function setup() {
  const db = openDb(":memory:");
  const titles = new Map<string, string>();
  const board = new Board(db, { titles, projects: new Map() });
  return { db, board, titles, inbox: new Inbox(db, board) };
}
const sess = (inbox: Inbox, id: string) => inbox.sessions().find((s) => s.id === id)!;
const pendingIds = (inbox: Inbox, id: string) => inbox.pendingFor(id).map((m) => m.id);

/** firmenwebseiten.at mit je einem PM in Claude und Codex, dazu Arbeitschats in anderen Projekten. */
function firma() {
  const ctx = setup();
  const { inbox } = ctx;
  // Läuft (#56): Nur einen laufenden Claude-Chat erreicht SendMessage, nur dann lehnt CrewPip ab.
  inbox.upsertSession({ id: "pm-claude", app: "claude", cwd: "/p/firmenwebseiten-at", name: "PM firmenwebseiten-at", pid: process.pid });
  inbox.upsertSession({ id: "pm-codex", app: "codex", cwd: "/p/firmenwebseiten-at", name: "PM firmenwebseiten-at" });
  inbox.upsertSession({ id: "codex-chat", app: "codex", cwd: "/p/kunde", name: "Codex-Arbeitschat" });
  inbox.upsertSession({ id: "pm-cmm", app: "claude", cwd: "/p/cmm", name: "PM cmm" });
  inbox.upsertSession({ id: "ag-chat", app: "antigravity", cwd: "/p/kunde", name: "Antigravity-Chat" });
  inbox.syncNameRoles();
  return ctx;
}

test("#53 Je ein Claude- und ein Codex-PM im selben Projekt, ohne Konflikt", () => {
  const { inbox } = firma();
  assert.equal(sess(inbox, "pm-claude").role, "pm");
  assert.equal(sess(inbox, "pm-codex").role, "pm");
  assert.equal(sess(inbox, "pm-claude").roleConflict, null);
  assert.equal(sess(inbox, "pm-codex").roleConflict, null);
});

test("#53 Beispiel 1: Codex-Chat an pm:<projekt> erreicht den Codex-PM, nicht den Claude-PM", () => {
  const { inbox } = firma();
  const m = inbox.post({ sessionId: "codex-chat" }, "pm:firmenwebseiten-at", "Bitte prüfen");
  assert.deepEqual(m.to, { kind: "pm", project: "firmenwebseiten-at", app: "codex" });
  assert.deepEqual(pendingIds(inbox, "pm-codex"), [m.id]);
  assert.deepEqual(pendingIds(inbox, "pm-claude"), []);
});

test("#53 Beispiel 2: Codex an Codex-PM bleibt erlaubt, weil Codex keinen eigenen Weg zwischen Threads hat", () => {
  const { inbox } = firma();
  const m = inbox.post({ sessionId: "codex-chat" }, "pm:firmenwebseiten-at@codex", "Direkt an den Codex-PM");
  assert.deepEqual(pendingIds(inbox, "pm-codex"), [m.id]);
  const d = inbox.post({ sessionId: "codex-chat" }, "session:pm-codex", "Auch direkt adressiert");
  assert.deepEqual(pendingIds(inbox, "pm-codex"), [m.id, d.id]);
});

test("#53 Beispiel 3: Claude-PM an Codex-PM über pm:<projekt>@codex", () => {
  const { inbox } = firma();
  const m = inbox.post({ sessionId: "pm-claude" }, "pm:firmenwebseiten-at@codex", "Übergabe an Codex");
  assert.deepEqual(pendingIds(inbox, "pm-codex"), [m.id]);
  assert.deepEqual(pendingIds(inbox, "pm-claude"), []);
});

test("#53 Beispiel 4: Claude an Claude lehnt CrewPip mit Hinweis auf den Weg von Claude Code ab", () => {
  const { inbox } = firma();
  for (const to of ["pm:firmenwebseiten-at", "pm:firmenwebseiten-at@claude", "session:pm-claude"]) {
    assert.throws(() => inbox.post({ sessionId: "pm-cmm" }, to, "Umweg"), /Claude Code/, to);
  }
  assert.equal(inbox.recent().length, 0, "nichts abgelegt");
});

test("#53 Beispiel 5: Antigravity an pm:<projekt> landet nicht beim Claude-PM", () => {
  const { inbox } = firma();
  inbox.upsertSession({ id: "pm-ag", app: "antigravity", cwd: "/p/firmenwebseiten-at", name: "PM firmenwebseiten-at" });
  inbox.syncNameRoles();
  const m = inbox.post({ sessionId: "ag-chat" }, "pm:firmenwebseiten-at", "Aus Antigravity");
  assert.deepEqual(m.to, { kind: "pm", project: "firmenwebseiten-at", app: "antigravity" });
  assert.deepEqual(pendingIds(inbox, "pm-ag"), [m.id]);
  assert.deepEqual(pendingIds(inbox, "pm-claude"), []);
  assert.deepEqual(pendingIds(inbox, "pm-codex"), []);
  // Wer den Codex-PM erreichen will, sagt es.
  const c = inbox.post({ sessionId: "ag-chat" }, "pm:firmenwebseiten-at@codex", "An Codex");
  assert.deepEqual(pendingIds(inbox, "pm-codex"), [c.id]);
});

test("#53 Director je App: zwei Directors ohne Konflikt, director geht an den der eigenen App", () => {
  const { inbox } = setup();
  inbox.upsertSession({ id: "dir-claude", app: "claude", cwd: "/p/zentrale", name: "Director", pid: process.pid });
  inbox.upsertSession({ id: "dir-codex", app: "codex", cwd: "/p/zentrale", name: "Director" });
  inbox.upsertSession({ id: "codex-chat", app: "codex", cwd: "/p/kunde" });
  inbox.upsertSession({ id: "claude-chat", app: "claude", cwd: "/p/kunde" });
  inbox.syncNameRoles();
  assert.equal(sess(inbox, "dir-claude").role, "director");
  assert.equal(sess(inbox, "dir-codex").role, "director");
  assert.equal(sess(inbox, "dir-claude").roleConflict, null);
  assert.equal(sess(inbox, "dir-codex").roleConflict, null);

  const m = inbox.post({ sessionId: "codex-chat" }, "director", "Frage an den Director");
  assert.deepEqual(m.to, { kind: "director", app: "codex" });
  assert.deepEqual(pendingIds(inbox, "dir-codex"), [m.id]);
  assert.deepEqual(pendingIds(inbox, "dir-claude"), []);
  assert.throws(() => inbox.post({ sessionId: "claude-chat" }, "director", "Umweg"), /Claude Code/);
  const x = inbox.post({ sessionId: "claude-chat" }, "director@codex", "An den Codex-Director");
  assert.deepEqual(pendingIds(inbox, "dir-codex"), [m.id, x.id]);
});

test("#53 Ein Mensch wählt die App ausdrücklich", () => {
  const { inbox } = firma();
  assert.throws(() => inbox.post({ human: "Andreas" }, "pm:firmenwebseiten-at", "Ohne App"), /App/);
  assert.throws(() => inbox.post({ human: "Andreas" }, "director", "Ohne App"), /App/);
  const m = inbox.post({ human: "Andreas" }, "pm:firmenwebseiten-at@claude", "An Claude");
  assert.deepEqual(pendingIds(inbox, "pm-claude"), [m.id]);
  assert.deepEqual(pendingIds(inbox, "pm-codex"), []);
});

test("#53 Konflikte gibt es nur innerhalb derselben App; set_role nimmt nur dort ab", () => {
  const { inbox } = firma();
  inbox.upsertSession({ id: "pm-claude-2", app: "claude", cwd: "/p/firmenwebseiten-at", name: "PM firmenwebseiten-at" });
  inbox.syncNameRoles();
  assert.equal(sess(inbox, "pm-claude-2").role, null);
  assert.equal(sess(inbox, "pm-claude-2").roleConflict?.holderId, "pm-claude");
  assert.equal(sess(inbox, "pm-codex").roleConflict, null);
  inbox.setRole("pm-claude-2", "pm", "dashboard");
  assert.equal(sess(inbox, "pm-claude").role, null);
  assert.equal(sess(inbox, "pm-codex").role, "pm", "der Codex-PM bleibt");
  const change = inbox.roleChanges().find((c) => c.toSession === "pm-claude-2");
  assert.equal(change?.fromSession, "pm-claude");
  assert.equal(change?.app, "claude");
});

test("#53 Kein Claude-Vorrang mehr: ein neuer Claude-Chat nimmt dem Codex-Director nichts", () => {
  const { inbox } = setup();
  inbox.upsertSession({ id: "dx", app: "codex", cwd: "/p/zentrale", name: "Director" });
  inbox.upsertSession({ id: "dc", app: "claude", cwd: "/p/leitung", name: "Director" });
  assert.equal(sess(inbox, "dx").role, "director");
  assert.equal(sess(inbox, "dc").role, "director");
  assert.ok(!inbox.roleChanges().some((c) => c.actor.includes("Claude-Vorrang")));
});

test("#53 Datenübernahme: Rollen bleiben, wartende Rollen-Post geht an die App des Absenders, freie App-Rollen werden vergeben", () => {
  const p = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "crewpip-53-")), "crewpip.db");
  // Stand vor #53 nachbauen: alle Umzüge bis 0011.
  const old = new DatabaseSync(p);
  old.exec("CREATE TABLE schema_migrations (id TEXT PRIMARY KEY, applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')))");
  for (const m of MIGRATIONS.slice(0, MIGRATIONS.findIndex((x) => x.id === "0011-rollenwechsel") + 1)) {
    m.up(old);
    old.prepare("INSERT INTO schema_migrations(id) VALUES (?)").run(m.id);
  }
  old.exec(`INSERT INTO projects(id, name, root) VALUES ('fw', 'firmenwebseiten-at', '/p/firmenwebseiten-at'), ('kunde', 'kunde', '/p/kunde')`);
  const ins = old.prepare(`INSERT INTO sessions(id, app, project, project_id, cwd, name, name_source, role, role_claim, status)
    VALUES (?, ?, ?, ?, ?, ?, 'user', ?, ?, 'idle')`);
  // Heute: der Claude-Chat hält PM und Director, der Codex-PM ging durch den Claude-Vorrang leer aus.
  ins.run("pm-claude", "claude", "firmenwebseiten-at", "fw", "/p/firmenwebseiten-at", "PM firmenwebseiten-at", "pm", "PM firmenwebseiten-at");
  // Wie in Production: Codex speichert „Session hh:mm“, der native Titel steht nur in role_claim.
  ins.run("pm-codex", "codex", "firmenwebseiten-at", "fw", "/p/firmenwebseiten-at", "Session 10:02", null, "PM firmenwebseiten-at");
  old.exec("UPDATE sessions SET name_source = 'auto' WHERE id = 'pm-codex'");
  ins.run("dir-claude", "claude", "zentrale", null, "/p/zentrale", "Director", "director", "Director");
  // Ein Claude-Chat „PM kunde“, dem der Mensch die Rolle im Dashboard abgenommen hat.
  ins.run("abgegeben", "claude", "kunde", "kunde", "/p/kunde", "PM kunde", "worker", "PM kunde");
  old.prepare("INSERT INTO role_changes(role, project_id, from_session, to_session, actor) VALUES ('pm', 'kunde', 'abgegeben', NULL, 'dashboard')").run();
  // Ein Codex-Chat „PM kunde“, dem set_role am 26.11. die Rolle zugunsten eines Claude-Chats
  // abgenommen hat: eine Folge des alten Modells (ein PM über alle Apps), keine Abgabe in Codex.
  ins.run("cx-kunde", "codex", "kunde", "kunde", "/p/kunde", "PM kunde", null, "PM kunde");
  old.prepare("INSERT INTO role_changes(role, project_id, from_session, to_session, actor) VALUES ('pm', 'kunde', 'cx-kunde', 'abgegeben', 'session:pm-crewpip')").run();
  // Codex-Chat „PM alt“, der per set_role an einen anderen Codex-Chat abgegeben hat: Abgabe in
  // derselben App, bleibt geschützt. Der Nachfolger hat die Rolle später im Dashboard verloren.
  ins.run("cx-alt-a", "codex", "alt", null, "/p/alt", "PM alt", null, "PM alt");
  ins.run("cx-alt-b", "codex", "alt", null, "/p/alt", "Codex B", null, "Codex B");
  old.prepare("INSERT INTO role_changes(role, project_id, from_session, to_session, actor) VALUES ('pm', NULL, 'cx-alt-a', 'cx-alt-b', 'session:pm-crewpip')").run();
  old.prepare("INSERT INTO role_changes(role, project_id, from_session, to_session, actor) VALUES ('pm', NULL, 'cx-alt-b', NULL, 'dashboard')").run();
  // Codex-Chat „PM rueck“, beim Umzug beendet; kehrt danach zurück.
  ins.run("cx-rueck", "codex", "rueck", null, "/p/rueck", "PM rueck", null, "PM rueck");
  old.exec("UPDATE sessions SET ended_at = '2026-11-28T17:30:00Z', status = 'ended' WHERE id = 'cx-rueck'");
  ins.run("codex-chat", "codex", "kunde", "kunde", "/p/kunde", "Codex-Arbeitschat", null, "Codex-Arbeitschat");
  ins.run("claude-chat", "claude", "kunde", "kunde", "/p/kunde", "Claude-Arbeitschat", null, "Claude-Arbeitschat");
  old.prepare("INSERT INTO role_changes(role, project_id, from_session, to_session, actor) VALUES ('pm', 'fw', NULL, 'pm-claude', 'name')").run();
  const msg = old.prepare(`INSERT INTO messages(from_kind, from_id, from_app, from_project, from_name, to_target, text) VALUES (?, ?, ?, ?, ?, ?, ?)`);
  const fromCodex = Number(msg.run("session", "codex-chat", "codex", "kunde", "Codex-Arbeitschat", "pm:firmenwebseiten-at", "wartet, von Codex").lastInsertRowid);
  const fromClaude = Number(msg.run("session", "claude-chat", "claude", "kunde", "Claude-Arbeitschat", "pm:fw", "wartet, von Claude").lastInsertRowid);
  const fromHuman = Number(msg.run("human", "Andreas", null, null, "Andreas", "director", "wartet, vom Menschen").lastInsertRowid);
  const fromOther = Number(msg.run("session", "fremd", "other", "kunde", "fremd", "pm:kunde", "wartet, von unbekannter App").lastInsertRowid);
  const done = Number(msg.run("session", "codex-chat", "codex", "kunde", "Codex-Arbeitschat", "pm:fw", "schon zugestellt").lastInsertRowid);
  old.prepare("INSERT INTO deliveries(message_id, session_id, method, at) VALUES (?, 'pm-claude', 'mcp-read', '2026-11-27T10:00:00Z')").run(done);
  old.close();

  const db = openDb(p);
  const board = new Board(db, { titles: new Map([["codex:pm-codex", "PM firmenwebseiten-at"]]), projects: new Map() });
  const inbox = new Inbox(db, board);
  inbox.syncNameRoles();

  assert.equal(sess(inbox, "pm-claude").role, "pm", "heutiger Inhaber behält seine Rolle");
  assert.equal(sess(inbox, "dir-claude").role, "director");
  assert.equal(sess(inbox, "pm-codex").role, "pm", "freie Codex-Rolle fällt an den Chat mit passendem Namen");
  assert.equal(sess(inbox, "pm-codex").roleConflict, null);
  assert.equal(sess(inbox, "abgegeben").role, "worker", "eine ausdrückliche Abgabe bleibt bestehen");
  assert.equal(sess(inbox, "cx-kunde").role, "pm", "eine Übergabe in eine andere App ist keine Abgabe in Codex");
  assert.equal(sess(inbox, "cx-alt-a").role, null, "eine Abgabe an einen Chat derselben App bleibt bestehen");
  inbox.upsertSession({ id: "cx-rueck", app: "codex", cwd: "/p/rueck", name: "PM rueck" });
  assert.equal(sess(inbox, "cx-rueck").role, "pm", "ein beim Umzug beendeter Chat wird bei seiner Rückkehr ausgewertet");

  assert.deepEqual(inbox.message(fromCodex)?.to, { kind: "pm", project: "firmenwebseiten-at", app: "codex" });
  assert.deepEqual(inbox.message(fromClaude)?.to, { kind: "pm", project: "fw", app: "claude" });
  assert.deepEqual(inbox.message(fromHuman)?.to, { kind: "director", app: "claude" }, "Mensch: App des heutigen Inhabers");
  assert.deepEqual(pendingIds(inbox, "pm-codex"), [fromCodex]);
  assert.deepEqual(pendingIds(inbox, "pm-claude"), [fromClaude]);
  assert.deepEqual(pendingIds(inbox, "dir-claude"), [fromHuman]);
  assert.equal(inbox.message(done)?.deliveries.length, 1, "zugestellte Post bleibt unverändert");
  assert.deepEqual(inbox.message(fromOther)?.to, { kind: "pm", project: "kunde", app: "claude" }, "keine unlesbare Adresse @other");
  assert.doesNotThrow(() => inbox.recent(), "Verlauf bleibt lesbar");
  assert.equal(inbox.roleChanges().find((c) => c.toSession === "pm-claude")?.app, "claude", "Protokoll kennt die App");
});

test("#53 Review: Ein Chat ohne bekannte App nennt die App ausdrücklich; nichts Unlesbares wird abgelegt", () => {
  const { inbox } = firma();
  inbox.upsertSession({ id: "fremd", app: "other", cwd: "/p/kunde" });
  assert.throws(() => inbox.post({ sessionId: "fremd" }, "director", "ohne App"), /App/);
  assert.throws(() => inbox.post({ sessionId: "fremd" }, "pm:firmenwebseiten-at", "ohne App"), /App/);
  assert.equal(inbox.recent().length, 0, "nichts abgelegt, Verlauf bleibt lesbar");
  const m = inbox.post({ sessionId: "fremd" }, "pm:firmenwebseiten-at@codex", "mit App");
  assert.deepEqual(pendingIds(inbox, "pm-codex"), [m.id]);
});

test("#53 Review: Ein Chat ohne bekannte App bekommt PM oder Director nicht aus dem Namen", () => {
  const { inbox } = setup();
  inbox.upsertSession({ id: "o", app: "other", cwd: "/p/x", name: "PM x" });
  inbox.upsertSession({ id: "d", app: "other", cwd: "/p/y", name: "Director" });
  inbox.syncNameRoles();
  assert.equal(sess(inbox, "o").role, null);
  assert.equal(sess(inbox, "d").role, null);
});

test("#53 Review: Altpost an einen Projektnamen mit @ bleibt lesbar; neue Post mit unbekannter App wird abgelehnt", () => {
  const { db, inbox } = firma();
  db.prepare("INSERT INTO messages(from_kind, from_id, from_name, to_target, text) VALUES ('human', 'A', 'A', 'pm:foo@bar', 'alt')").run();
  assert.doesNotThrow(() => inbox.recent());
  assert.throws(() => inbox.post({ sessionId: "codex-chat" }, "pm:firmenwebseiten-at@codx", "Tippfehler"), /Unbekannte App/);
});
