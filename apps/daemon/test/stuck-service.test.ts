/**
 * #68: Am 08.12.2026 kamen im Dienst stundenlang keine Ergebnisse von Dateizugriffen mehr an.
 * Die Ereignisschleife lief weiter: Startseite (synchron gelesen) und /api/health antworteten,
 * statische Dateien (asynchrones fs.stat) hingen, bis der Dienst neu startete.
 *
 * Nachgestellt wird dieselbe Außenwirkung: Vier open()-Aufrufe auf eine FIFO ohne Schreiber
 * belegen die vier libuv-Worker. Danach kommt kein asynchrones fs-Ergebnis mehr an, Sockets und
 * Timer laufen weiter. Jeder Test gibt die FIFO am Ende wieder frei.
 */
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import type { AddressInfo } from "node:net";
import { openDb } from "../src/db.js";
import { Board } from "../src/board.js";
import { Inbox } from "../src/inbox.js";
import { Runner } from "../src/runner/index.js";
import { createDaemon, type DaemonHandle } from "../src/http.js";
import type { ProcessProbe } from "../src/peer.js";

const TOKEN = "token-68";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crewpip-68-"));
const webDist = path.join(dir, "dist");
fs.mkdirSync(webDist);
fs.writeFileSync(path.join(webDist, "index.html"), "<html><head></head><body>Board</body></html>");
fs.writeFileSync(path.join(webDist, "app.js"), "console.log('board');");

/** Langsames Betriebssystem: lsof und ps brauchen hier 4 s, länger als der Hook wartet. */
const slow = { ms: 0 };
const probe: ProcessProbe = {
  owner: async () => null,
  agentChain: () => new Promise((r) => setTimeout(() => r([]), slow.ms).unref()),
};

let daemon: DaemonHandle;
let base = "";

before(async () => {
  const db = openDb(":memory:");
  const board = new Board(db);
  const runner = new Runner(db, board, { logDir: path.join(dir, "runs"), log: () => {} });
  daemon = createDaemon(new Inbox(db, board), board, runner, { token: TOKEN, log: () => {}, webDist, probe, healthPath: dir });
  await new Promise<void>((r) => daemon.server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(daemon.server.address() as AddressInfo).port}`;
});
after(async () => {
  await daemon.close();
});

/** Belegt alle libuv-Worker (der Test setzt UV_THREADPOOL_SIZE nicht, also 4); die Rückgabe gibt sie frei. */
function jamThreadpool(): () => Promise<void> {
  const fifo = path.join(dir, `fifo-${process.hrtime.bigint()}`);
  execFileSync("mkfifo", [fifo]);
  const blocked = Array.from({ length: 4 }, () => fs.promises.open(fifo, "r").then((h) => h.close()));
  return async () => {
    // O_RDWR blockiert bei einer FIFO nicht und zählt als Schreiber. Er bleibt offen, bis alle
    // wartenden open() zurück sind, damit keiner wieder einschläft.
    const writer = fs.openSync(fifo, "r+");
    try {
      await Promise.all(blocked);
    } finally {
      fs.closeSync(writer);
      fs.rmSync(fifo, { force: true });
    }
  };
}

async function timed(url: string, init: RequestInit = {}, limitMs = 5000) {
  const t0 = Date.now();
  try {
    const res = await fetch(url, { ...init, signal: AbortSignal.timeout(limitMs) });
    return { status: res.status, body: await res.text(), ms: Date.now() - t0 };
  } catch (e) {
    return { status: 0, body: (e as Error).name, ms: Date.now() - t0 };
  }
}

const auth = { headers: { "x-crewpip-token": TOKEN } };

test("#68 Gesund: /api/health meldet Datenbank und Dateizugriffe als ok", async () => {
  const r = await timed(`${base}/api/health`, auth);
  assert.equal(r.status, 200);
  const h = JSON.parse(r.body);
  assert.equal(h.ok, true);
  assert.equal(h.checks?.database?.ok, true, "Datenbank geprüft");
  assert.equal(h.checks?.files?.ok, true, "Dateizugriffe geprüft");
});

test("#68 Hänger: /api/health erkennt, dass Dateizugriffe nicht zurückkommen, und bleibt schnell", async () => {
  const release = jamThreadpool();
  try {
    // Vorbedingung: Die Nachstellung zeigt dasselbe Bild wie am 08.12.
    const page = await timed(`${base}/`, {}, 2000);
    assert.equal(page.status, 200, "Startseite antwortet weiter");
    const asset = await timed(`${base}/app.js`, {}, 800);
    assert.equal(asset.status, 0, "statische Datei hängt");

    const r = await timed(`${base}/api/health`, auth, 3000);
    assert.ok(r.ms < 1000, `Health muss schnell bleiben, brauchte ${r.ms} ms`);
    assert.equal(r.status, 503, `Health darf im Hänger nicht ok melden: ${r.status} ${r.body}`);
    const h = JSON.parse(r.body);
    assert.equal(h.ok, false);
    assert.equal(h.checks.files.ok, false);
    assert.equal(h.checks.database.ok, true, "Datenbank selbst ist in Ordnung");
  } finally {
    await release();
  }
  // Nach der Freigabe ist der Dienst wieder gesund.
  const r = await timed(`${base}/api/health`, auth);
  assert.equal(JSON.parse(r.body).ok, true);
});

test("#68 Wächter: bleibt der Hänger bestehen, löst er den Neustart aus", async () => {
  const { startWatchdog, checkFiles } = await import("../src/health.js");
  const stuck: string[] = [];
  const release = jamThreadpool();
  let dog: { stop(): void } | undefined;
  try {
    dog = startWatchdog({
      check: () => checkFiles(webDist, 100),
      intervalMs: 30,
      failures: 2,
      onStuck: (c) => stuck.push(c.error ?? "?"),
      log: () => {},
    });
    for (let i = 0; i < 40 && !stuck.length; i++) await new Promise((r) => setTimeout(r, 25));
    // Weiter warten: Ein zweiter Ausschlag fiele sonst nicht auf.
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(stuck.length, 1, "Wächter meldet den Hänger genau einmal");
  } finally {
    dog?.stop();
    await release();
  }
});

test("#68 Wächter: ein gesunder Dienst wird nicht neu gestartet", async () => {
  const { startWatchdog, checkFiles } = await import("../src/health.js");
  let stuck = 0;
  const dog = startWatchdog({ check: () => checkFiles(webDist, 100), intervalMs: 20, failures: 2, onStuck: () => stuck++, log: () => {} });
  await new Promise((r) => setTimeout(r, 300));
  dog.stop();
  assert.equal(stuck, 0);
});

test("#68 Fehlendes Prüfziel ist kein Hänger: Health bleibt ok, der Wächter startet nicht neu", async () => {
  const { startWatchdog, checkFiles } = await import("../src/health.js");
  const missing = path.join(dir, "gibt-es-nicht");
  const c = await checkFiles(missing, 200);
  assert.equal(c.ok, true, "ENOENT ist ein zurückgekommenes Ergebnis");
  assert.match(c.note ?? "", /ENOENT/);

  const db = openDb(":memory:");
  const board = new Board(db);
  const runner = new Runner(db, board, { logDir: path.join(dir, "runs2"), log: () => {} });
  const other = createDaemon(new Inbox(db, board), board, runner, { token: TOKEN, log: () => {}, probe, healthPath: missing });
  await new Promise<void>((r) => other.server.listen(0, "127.0.0.1", r));
  try {
    const r = await timed(`http://127.0.0.1:${(other.server.address() as AddressInfo).port}/api/health`, auth);
    assert.equal(r.status, 200, r.body);
  } finally {
    await other.close();
  }

  let stuck = 0;
  const dog = startWatchdog({ check: () => checkFiles(missing, 100), intervalMs: 20, failures: 2, onStuck: () => stuck++, log: () => {} });
  await new Promise((r) => setTimeout(r, 300));
  dog.stop();
  assert.equal(stuck, 0);
});

test("#68 Hook: ein langsames lsof hält den Hook nicht über sein Zeitlimit von 2,5 s auf", async () => {
  slow.ms = 4000;
  try {
    const r = await timed(`${base}/hooks/claude/session-start`, {
      method: "POST",
      headers: { ...auth.headers, "content-type": "application/json" },
      body: JSON.stringify({ app: "claude", event: "session-start", sessionId: "s-68", cwd: dir }),
    }, 6000);
    assert.equal(r.status, 200, r.body);
    assert.ok(r.ms < 2000, `Hook-Antwort nach ${r.ms} ms, der Hook gibt nach 2500 ms auf`);
  } finally {
    slow.ms = 0;
  }
});
