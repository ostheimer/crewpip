import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { hookOff } from "../crewpip-hook.mjs";

/**
 * #69: Automatische Kurzläufe (z. B. Prüfläufe mit einer Sitzung je Fall) sollen sich gar nicht
 * erst bei CrewPip anmelden. Mit CREWPIP_HOOK_OFF=1 schickt der Hook nichts an den Dienst,
 * schreibt nichts ins Fehlerprotokoll und endet still mit Exit 0.
 */

const script = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../crewpip-hook.mjs");

async function withServer(fn) {
  let calls = 0;
  const server = http.createServer((req, res) => {
    calls++;
    req.resume();
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ session: null, messages: [], mayContinue: true }));
    });
  });
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  try {
    await fn(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise((ok) => server.close(ok));
  }
  return calls;
}

async function run(url, extraEnv, event = "session-start") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "crewpip-hookoff-"));
  const log = path.join(dir, "hook-errors.log");
  const env = { ...process.env, CREWPIP_URL: url, CREWPIP_HOOK_TIMEOUT_MS: "2000", CREWPIP_HOOK_ERROR_LOG: log, CREWPIP_TOKEN: "t" };
  delete env.CREWPIP_HOOK_OFF;
  const child = spawn(process.execPath, [script, "codex", event], { env: { ...env, ...extraEnv } });
  let stdout = "";
  child.stdout.on("data", (d) => (stdout += d));
  child.stdin.end(JSON.stringify({ session_id: "kurzlauf-1", cwd: "/p/a" }));
  const status = await new Promise((ok) => child.on("close", ok));
  return { status, stdout, log: fs.existsSync(log) ? fs.readFileSync(log, "utf8") : "" };
}

test("#69 CREWPIP_HOOK_OFF=1: kein Aufruf beim Dienst, keine Ausgabe, kein Protokolleintrag", async () => {
  const results = [];
  const calls = await withServer(async (url) => {
    for (const event of ["session-start", "prompt", "stop", "session-end"]) results.push(await run(url, { CREWPIP_HOOK_OFF: "1" }, event));
  });
  assert.equal(calls, 0, "der Dienst darf von einem abgeschalteten Hook nichts hören");
  for (const r of results) {
    assert.equal(r.status, 0);
    assert.equal(r.stdout, "");
    assert.equal(r.log, "");
  }
});

test("#69 ohne Schalter, leer oder 0 meldet sich der Hook wie bisher", async () => {
  for (const value of [undefined, "", "0"]) {
    const calls = await withServer(async (url) => {
      const r = await run(url, value === undefined ? {} : { CREWPIP_HOOK_OFF: value });
      assert.equal(r.status, 0);
    });
    assert.equal(calls, 1, `CREWPIP_HOOK_OFF=${JSON.stringify(value)} darf den Hook nicht abschalten`);
  }
});

test("#69 hookOff: welche Werte abschalten", () => {
  for (const v of ["1", "true", "yes", "on", " 1 "]) assert.equal(hookOff({ CREWPIP_HOOK_OFF: v }), true, v);
  for (const v of [undefined, "", "0", "false", "FALSE", "no", " "]) assert.equal(hookOff({ CREWPIP_HOOK_OFF: v }), false, String(v));
});
