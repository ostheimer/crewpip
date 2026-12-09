import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openDb } from "../src/db.js";
import { Inbox } from "../src/inbox.js";
import { Board } from "../src/board.js";
import net from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Runner } from "../src/runner/index.js";
import { createDaemon } from "../src/http.js";
import type { ProcessProbe } from "../src/peer.js";
import { Waker, WAKE_HINT, WORKING_STALE_MS, describeWake, resolveCodexCli, wakeOptionsFromEnv } from "../src/wake.js";

// Akzeptanztests Issue #66: Post an einen ruhenden Codex-Chat stößt ihn über `codex queue` an.
// Die Codex-CLI ersetzt ein Stub-Skript, das jeden Aufruf protokolliert und je Thread-ID wie die
// echte CLI 0.174 antwortet (Wortlaut der Fehler am 09.12.2026 mit der installierten CLI geprüft).

const ALIVE = process.pid;

function stubCli(): { cli: string; calls: () => string[][] } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crewpip-codex-"));
  const log = path.join(dir, "calls.jsonl");
  const cli = path.join(dir, "codex");
  fs.writeFileSync(
    cli,
    `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");
const thread = args[args.indexOf("--thread") + 1] || "";
if (thread.startsWith("archiviert")) {
  process.stderr.write("Error: failed to queue session message: thread/queue/add failed: session " + thread + " is archived. Run \`codex unarchive " + thread + "\` to unarchive it first. (code -32600)\\n");
  process.exit(1);
}
if (thread.startsWith("unbekannt")) {
  process.stderr.write("Error: failed to queue session message: thread/queue/add failed: failed to read thread: invalid thread-store request: no rollout found for thread id " + thread + " (code -32603)\\n");
  process.exit(1);
}
`,
  );
  fs.chmodSync(cli, 0o755);
  return { cli, calls: () => (fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []) };
}

function setup(opts: { confirmMs?: number; maxPerHour?: number } = {}) {
  const db = openDb(":memory:");
  const board = new Board(db, { titles: new Map(), projects: new Map() });
  const inbox = new Inbox(db, board);
  const stub = stubCli();
  const waker = new Waker(db, inbox, { cli: () => ({ path: stub.cli }), confirmMs: opts.confirmMs ?? 60_000, maxPerHour: opts.maxPerHour ?? 6 });
  waker.start();
  // Absender: ein laufender Claude-Chat.
  inbox.upsertSession({ id: "claude-pm", app: "claude", cwd: "/p/crewpip", name: "PM crewpip", pid: ALIVE });
  // Empfänger: ein ruhender Codex-Chat (letzter Hook war "stop").
  inbox.upsertSession({ id: "codex-a", app: "codex", cwd: "/p/kunde", name: "Arbeitschat", status: "idle" });
  return { db, inbox, waker, stub };
}

async function post(inbox: Inbox, waker: Waker, to: string, text: string, opts: { wake?: boolean } = {}) {
  const m = inbox.post({ sessionId: "claude-pm" }, to, text, opts);
  return { m, reports: await waker.reportFor(m.id) };
}

/** Was ein Hook-Aufruf "prompt" im Daemon tut: Session auffrischen, Post abholen. */
function promptHook(inbox: Inbox, id: string, cwd: string) {
  inbox.upsertSession({ id, app: "codex", cwd, status: "working" });
  return inbox.take(id, "hook-prompt");
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("#66 ruhender Codex-Chat: CrewPip ruft codex queue genau einmal mit festem Hinweis auf", async (t) => {
  const { inbox, waker, stub } = setup();
  t.after(() => waker.stop());
  const { m, reports } = await post(inbox, waker, "session:codex-a", "Bitte prüfen");
  assert.deepEqual(stub.calls(), [["queue", "--thread", "codex-a", "--message", WAKE_HINT]]);
  assert.equal(reports.length, 1);
  assert.equal(reports[0]!.result, "geweckt");
  assert.match(describeWake(reports), /geweckt/);
  assert.ok(!WAKE_HINT.includes("Bitte prüfen"), "der Hinweis trägt keinen Nachrichteninhalt");

  // Der geweckte Chat holt die Post per Hook genau einmal ab.
  const got = promptHook(inbox, "codex-a", "/p/kunde");
  assert.deepEqual(got.map((x) => x.id), [m.id]);
  assert.deepEqual(promptHook(inbox, "codex-a", "/p/kunde"), []);
  assert.equal(inbox.message(m.id)!.deliveries.length, 1);
  waker.sweep();
  assert.equal(waker.lastWake("codex-a")!.outcome, "woken");
});

test("#66 mehrere Nachrichten kurz hintereinander führen zu einem Weckvorgang", async (t) => {
  const { inbox, waker, stub } = setup();
  t.after(() => waker.stop());
  await post(inbox, waker, "session:codex-a", "Eins");
  const second = await post(inbox, waker, "session:codex-a", "Zwei");
  const third = await post(inbox, waker, "session:codex-a", "Drei");
  assert.equal(stub.calls().length, 1);
  assert.equal(second.reports[0]!.result, "steht-aus");
  assert.equal(third.reports[0]!.result, "steht-aus");
  assert.match(describeWake(second.reports), /steht schon aus/);
  // Alle drei kommen mit dem einen Turn an.
  assert.equal(promptHook(inbox, "codex-a", "/p/kunde").length, 3);
});

test("#66 kein Wecken mitten in einem Turn", async (t) => {
  const { inbox, waker, stub } = setup();
  t.after(() => waker.stop());
  inbox.upsertSession({ id: "codex-a", app: "codex", cwd: "/p/kunde", status: "working" });
  const { reports } = await post(inbox, waker, "session:codex-a", "Während der Arbeit");
  assert.equal(stub.calls().length, 0);
  assert.equal(reports[0]!.result, "arbeitet");
});

test("#66 ein Turn ohne Stop-Hook blockiert das Wecken nicht auf Dauer", async (t) => {
  const { db, inbox, waker, stub } = setup();
  t.after(() => waker.stop());
  inbox.upsertSession({ id: "codex-a", app: "codex", cwd: "/p/kunde", status: "working" });
  db.prepare("UPDATE sessions SET last_seen_at = ? WHERE id = 'codex-a'").run(new Date(Date.now() - WORKING_STALE_MS - 1000).toISOString());
  const { reports } = await post(inbox, waker, "session:codex-a", "Hängt der Turn?");
  assert.equal(reports[0]!.result, "geweckt");
  assert.equal(stub.calls().length, 1);
});

test("#66 ein Fehler beim Wecken bricht das Ablegen nicht ab", async (t) => {
  const db = openDb(":memory:");
  const board = new Board(db, { titles: new Map(), projects: new Map() });
  const inbox = new Inbox(db, board);
  const waker = new Waker(db, inbox, { cli: () => { throw new Error("kaputt"); } });
  waker.start();
  t.after(() => waker.stop());
  inbox.upsertSession({ id: "codex-b", app: "codex", cwd: "/p/y", status: "idle" });
  const m = inbox.post({ human: "Andreas" }, "session:codex-b", "Trotzdem ablegen");
  assert.deepEqual(await waker.reportFor(m.id), []);
  assert.deepEqual(inbox.pendingFor("codex-b").map((x) => x.id), [m.id]);
});

test("#66 nach dem Turn ist der Chat wieder weckbar", async (t) => {
  const { inbox, waker, stub } = setup();
  t.after(() => waker.stop());
  await post(inbox, waker, "session:codex-a", "Erste");
  promptHook(inbox, "codex-a", "/p/kunde");
  await sleep(5);
  inbox.upsertSession({ id: "codex-a", app: "codex", cwd: "/p/kunde", status: "idle" }); // Stop-Hook
  const { reports } = await post(inbox, waker, "session:codex-a", "Zweite");
  assert.equal(reports[0]!.result, "geweckt");
  assert.equal(stub.calls().length, 2);
});

test("#66 archivierter Chat: sauber gemeldet und nicht wiederholt", async (t) => {
  const { inbox, waker, stub } = setup();
  t.after(() => waker.stop());
  inbox.upsertSession({ id: "archiviert-1", app: "codex", cwd: "/p/alt", status: "idle" });
  const first = await post(inbox, waker, "session:archiviert-1", "Hallo?");
  assert.equal(first.reports[0]!.result, "nicht-moeglich");
  assert.match(first.reports[0]!.reason!, /archiviert/);
  assert.match(describeWake(first.reports), /wartet, Wecken nicht möglich: .*archiviert/);
  const second = await post(inbox, waker, "session:archiviert-1", "Noch einmal");
  assert.match(second.reports[0]!.reason!, /archiviert/);
  assert.equal(stub.calls().length, 1, "kein zweiter Aufruf");
  assert.equal(waker.lastWake("archiviert-1")!.outcome, "archived");
});

test("#66 entladener Chat: ohne Reaktion vermerkt, nicht wiederholt, kein Fehler", async (t) => {
  const { inbox, waker, stub } = setup({ confirmMs: 30 });
  t.after(() => waker.stop());
  const first = await post(inbox, waker, "session:codex-a", "Hallo");
  assert.equal(first.reports[0]!.result, "geweckt");
  await sleep(60);
  waker.sweep();
  assert.equal(waker.lastWake("codex-a")!.outcome, "unconfirmed");
  const second = await post(inbox, waker, "session:codex-a", "Noch da?");
  assert.equal(second.reports[0]!.result, "nicht-moeglich");
  assert.match(second.reports[0]!.reason!, /entladen/);
  assert.equal(stub.calls().length, 1, "kein weiterer Hinweis in die Warteschlange");
  // Meldet sich der Chat (der Mensch öffnet ihn), ist er wieder weckbar.
  promptHook(inbox, "codex-a", "/p/kunde");
  await sleep(5);
  inbox.upsertSession({ id: "codex-a", app: "codex", cwd: "/p/kunde", status: "idle" });
  const third = await post(inbox, waker, "session:codex-a", "Jetzt?");
  assert.equal(third.reports[0]!.result, "geweckt");
});

test("#66 Rollenziel pm:<projekt>@codex weckt auch einen ausgetragenen Inhaber", async (t) => {
  const { inbox, waker, stub } = setup();
  t.after(() => waker.stop());
  inbox.upsertSession({ id: "codex-pm", app: "codex", cwd: "/p/crewpip", name: "PM crewpip", status: "idle" });
  inbox.syncNameRoles();
  assert.equal(inbox.session("codex-pm")!.role, "pm");
  inbox.endSession("codex-pm"); // nach #69: einen Tag ohne Hook ausgetragen
  const { m, reports } = await post(inbox, waker, "pm:crewpip@codex", "An den Codex-PM");
  assert.deepEqual(stub.calls(), [["queue", "--thread", "codex-pm", "--message", WAKE_HINT]]);
  assert.equal(reports[0]!.result, "geweckt");
  assert.deepEqual(promptHook(inbox, "codex-pm", "/p/crewpip").map((x) => x.id), [m.id]);
});

test("#66 Abschalten je Nachricht, Rundschreiben und Claude-Empfänger wecken nicht", async (t) => {
  const { inbox, waker, stub } = setup();
  t.after(() => waker.stop());
  const off = await post(inbox, waker, "session:codex-a", "Nur ablegen", { wake: false });
  assert.equal(off.reports[0]!.result, "aus");
  await post(inbox, waker, "project:kunde", "An alle im Projekt");
  await post(inbox, waker, "all", "An alle");
  inbox.upsertSession({ id: "cursor-x", app: "cursor", cwd: "/p/kunde", status: "idle" });
  await post(inbox, waker, "session:cursor-x", "Cursor");
  assert.equal(stub.calls().length, 0);
});

test("#66 Obergrenze je Stunde schützt vor Weckschleifen", async (t) => {
  const { inbox, waker, stub } = setup({ maxPerHour: 2 });
  t.after(() => waker.stop());
  for (let i = 0; i < 3; i++) {
    const { reports } = await post(inbox, waker, "session:codex-a", `Runde ${i}`);
    if (i < 2) assert.equal(reports[0]!.result, "geweckt", `Runde ${i}`);
    else {
      assert.equal(reports[0]!.result, "nicht-moeglich");
      assert.match(reports[0]!.reason!, /Obergrenze/);
    }
    promptHook(inbox, "codex-a", "/p/kunde");
    await sleep(5);
    inbox.upsertSession({ id: "codex-a", app: "codex", cwd: "/p/kunde", status: "idle" });
  }
  assert.equal(stub.calls().length, 2);
});

test("#66 unbekannter Thread und fehlende CLI werden gemeldet, nicht geworfen", async (t) => {
  const { inbox, waker } = setup();
  t.after(() => waker.stop());
  inbox.upsertSession({ id: "unbekannt-1", app: "codex", cwd: "/p/x", status: "idle" });
  const { reports } = await post(inbox, waker, "session:unbekannt-1", "?");
  assert.equal(reports[0]!.result, "nicht-moeglich");
  assert.match(reports[0]!.reason!, /kennt den Chat nicht/);

  const db = openDb(":memory:");
  const board = new Board(db, { titles: new Map(), projects: new Map() });
  const inbox2 = new Inbox(db, board);
  const w2 = new Waker(db, inbox2, { cli: () => ({ path: null, reason: "Codex-CLI nicht gefunden" }) });
  w2.start();
  t.after(() => w2.stop());
  inbox2.upsertSession({ id: "codex-b", app: "codex", cwd: "/p/y", status: "idle" });
  const m = inbox2.post({ human: "Andreas" }, "session:codex-b", "Hallo");
  const r = await w2.reportFor(m.id);
  assert.equal(r[0]!.result, "nicht-moeglich");
  assert.match(r[0]!.reason!, /nicht gefunden/);
});

test("#66 CLI-Pfad: Einstellung, gebündelte CLI der ChatGPT-App, PATH, abgeschaltet", () => {
  const exe = new Set(["/opt/codex", "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex", "/usr/local/bin/codex"]);
  const isExec = (p: string) => exe.has(p);
  assert.equal(resolveCodexCli({ CREWPIP_CODEX_CLI: "/opt/codex" }, isExec).path, "/opt/codex");
  assert.match(resolveCodexCli({ CREWPIP_CODEX_CLI: "/fehlt" }, isExec).reason!, /CREWPIP_CODEX_CLI/);
  assert.equal(resolveCodexCli({ HOME: "/Users/x", PATH: "/usr/local/bin" }, isExec).path, "/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex");
  exe.delete("/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex");
  assert.equal(resolveCodexCli({ HOME: "/Users/x", PATH: "/usr/bin:/usr/local/bin" }, isExec).path, "/usr/local/bin/codex");
  assert.equal(resolveCodexCli({ HOME: "/Users/x", PATH: "/usr/bin" }, isExec).path, null);
  assert.equal(wakeOptionsFromEnv({ CREWPIP_CODEX_WAKE: "off" }).enabled, false);
  assert.equal(wakeOptionsFromEnv({}).enabled, true);
});

test("#66 Ende zu Ende: post_message meldet das Wecken, der Hook liefert die Post genau einmal", async (t) => {
  const db = openDb(":memory:");
  const board = new Board(db);
  const inbox = new Inbox(db, board);
  const stub = stubCli();
  const waker = new Waker(db, inbox, { cli: () => ({ path: stub.cli }) });
  waker.start();
  const runner = new Runner(db, board, { logDir: fs.mkdtempSync(path.join(os.tmpdir(), "crewpip-runs-")), timeoutMs: 5000, log: () => {} });
  const probe: ProcessProbe = { owner: async () => null, agentChain: async () => [] };
  const daemon = createDaemon(inbox, board, runner, { token: "t", probe, waker, log: () => {} });
  await new Promise<void>((r) => daemon.server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(daemon.server.address() as net.AddressInfo).port}`;
  t.after(async () => { waker.stop(); await daemon.close(); });
  const req = (url: string, body: unknown) =>
    fetch(`${base}${url}`, { method: "POST", headers: { "content-type": "application/json", "x-crewpip-token": "t" }, body: JSON.stringify(body) }).then((r) => r.json() as Promise<{ messages: { text: string }[] }>);

  // Codex-PM meldet sich und beendet seinen Turn: er ruht.
  await req("/hooks/codex/session-start", { app: "codex", sessionId: "codex-pm", cwd: "/p/crewpip", name: "PM crewpip" });
  await req("/hooks/codex/stop", { app: "codex", sessionId: "codex-pm", cwd: "/p/crewpip" });
  inbox.upsertSession({ id: "claude-pm", app: "claude", cwd: "/p/crewpip-claude", name: "PM crewpip", pid: process.pid });
  inbox.syncNameRoles();

  const client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp/claude?app=claude`), { requestInit: { headers: { "x-crewpip-token": "t" } } }));
  t.after(() => client.close());
  const out = (r: unknown) => (r as { content: { text: string }[] }).content.map((c) => c.text).join("\n");
  const first = out(await client.callTool({ name: "post_message", arguments: { cwd: "/p/crewpip-claude", to: "pm:crewpip@codex", text: "Bitte mit OK antworten" } }));
  assert.match(first, /zugestellt, Chat geweckt/);
  const quiet = out(await client.callTool({ name: "post_message", arguments: { cwd: "/p/crewpip-claude", to: "pm:crewpip@codex", text: "Ohne Wecken", wake: false } }));
  assert.match(quiet, /ohne Wecken/);
  assert.equal(stub.calls().length, 1);

  // Der Hinweis startet einen Turn: Prompt-Hook liefert beide Nachrichten, ein zweiter nichts mehr.
  const got = await req("/hooks/codex/prompt", { app: "codex", sessionId: "codex-pm", cwd: "/p/crewpip" });
  assert.deepEqual(got.messages.map((m) => m.text), ["Bitte mit OK antworten", "Ohne Wecken"]);
  assert.deepEqual((await req("/hooks/codex/prompt", { app: "codex", sessionId: "codex-pm", cwd: "/p/crewpip" })).messages, []);
  waker.sweep();
  assert.equal(waker.lastWake("codex-pm")!.outcome, "woken");
});
