import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import os from "node:os";
import { formatOutput, callDaemon, sessionIdOf, cwdOf, renderMessages } from "../crewpip-hook.mjs";

// Fehlschläge dieser Tests nicht ins echte Protokoll ~/.crewpip/hook-errors.log schreiben.
process.env.CREWPIP_HOOK_ERROR_LOG = path.join(os.tmpdir(), `crewpip-hook-test-${process.pid}.log`);

const script = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../crewpip-hook.mjs");
const msgs = [{ id: 7, from: { kind: "session", label: "Codex · example-project / Thread 14:02" }, toLabel: "Claude · example-project / api-worker", replyTo: "session:x1", text: "hi", createdAt: "2026-09-01T10:00:00Z" }];

test("renderMessages nennt Absender, Empfänger und Antwortadresse", () => {
  const t = renderMessages(msgs);
  assert.match(t, /von: Codex · example-project \/ Thread 14:02/);
  assert.match(t, /antworten an: session:x1/);
});

test("#53 renderMessages: Post von einem Claude-Chat beantwortet ein Claude-Chat mit SendMessage, nicht über CrewPip", () => {
  const fromClaude = [{ ...msgs[0], from: { kind: "session", app: "claude", label: "Claude · crewpip / PM crewpip" } }];
  assert.match(renderMessages(fromClaude, "claude"), /SendMessage/);
  assert.doesNotMatch(renderMessages(msgs, "claude"), /SendMessage/, "Absender aus Codex: Antwort über CrewPip");
  assert.doesNotMatch(renderMessages(fromClaude, "codex"), /SendMessage/, "Empfänger in Codex: Antwort über CrewPip");
});

test("formatOutput: Claude Code / Codex / Cursor", () => {
  assert.equal(formatOutput("claude", "prompt", { messages: [] }), null);
  assert.equal(formatOutput("claude", "prompt", { messages: msgs }).hookSpecificOutput.hookEventName, "UserPromptSubmit");
  assert.equal(formatOutput("claude", "stop", { messages: msgs }).hookSpecificOutput.decision, "block");
  assert.deepEqual(Object.keys(formatOutput("codex", "stop", { messages: msgs })), ["decision", "reason"]);
  assert.equal(formatOutput("codex", "session-start", { messages: msgs }).hookSpecificOutput.hookEventName, "SessionStart");
  assert.ok("followup_message" in formatOutput("cursor", "stop", { messages: msgs }));
  assert.ok("additional_context" in formatOutput("cursor", "session-start", { messages: msgs }));
  assert.equal(formatOutput("cursor", "prompt", { messages: msgs }), null, "Cursor kann beim Prompt keinen Kontext einspeisen");
});

test("sessionIdOf: Cursor nutzt conversation_id", () => {
  assert.equal(sessionIdOf("cursor", { conversation_id: "c1" }), "c1");
  assert.equal(sessionIdOf("claude", { session_id: "s1" }), "s1");
});

test("callDaemon schickt Kontext und Token, aber keine Socket-Daten mehr", async () => {
  let seen;
  const fetchImpl = async (url, init) => { seen = { url, body: JSON.parse(init.body) }; return { ok: true, json: async () => ({ session: null, messages: [], mayContinue: true }) }; };
  await callDaemon({ app: "claude", event: "stop", payload: { session_id: "s1", cwd: "/p" }, env: { CREWPIP_SESSION_NAME: "planer", CLAUDE_CODE_MESSAGING_SOCKET: "/tmp/x.sock", CLAUDE_CODE_MESSAGING_TOKEN: "t" }, fetchImpl });
  assert.equal(seen.url, "http://127.0.0.1:7357/hooks/claude/stop");
  assert.equal(seen.body.name, "planer");
  assert.equal(seen.body.cwd, "/p");
  // Der Push-Weg ist entfallen; CrewPip bekommt keine Socket-Daten mehr zu sehen.
  assert.equal("socketPath" in seen.body, false);
  assert.equal("socketToken" in seen.body, false);
});

test("Skript endet still mit Exit 0, wenn der Daemon nicht erreichbar ist", () => {
  const r = spawnSync("node", [script, "claude", "stop"], { input: JSON.stringify({ session_id: "s" }), env: { ...process.env, CREWPIP_URL: "http://127.0.0.1:1", CREWPIP_HOOK_TIMEOUT_MS: "500" }, encoding: "utf8" });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, "");
});

test("Skript endet still bei falschen Argumenten oder kaputtem stdin", () => {
  assert.equal(spawnSync("node", [script, "foo", "bar"], { input: "{", encoding: "utf8" }).status, 0);
  const r = spawnSync("node", [script, "claude", "stop"], { input: "not json", env: { ...process.env, CREWPIP_URL: "http://127.0.0.1:1", CREWPIP_HOOK_TIMEOUT_MS: "500" }, encoding: "utf8" });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, "");
});

test("Sitzungsschlüssel bei stop nur mit Nachrichten, nie allein (Aufgabe #46)", () => {
  // Ein Stop wird blockiert, damit der Chat weiterläuft. Das ist nur zu rechtfertigen, wenn
  // ohnehin Post zuzustellen ist — ein Stop allein für den Schlüssel wäre eine Schleife.
  assert.equal(formatOutput("codex", "stop", { messages: [], sessionKey: "k-allein" }), null, "leerer Stop bleibt unblockiert");
  assert.equal(formatOutput("claude", "stop", { messages: [], sessionKey: "k-allein" }), null);
  const mit = formatOutput("codex", "stop", { messages: msgs, sessionKey: "k-mit" });
  assert.equal(mit.decision, "block");
  assert.match(mit.reason, /Sitzungsschlüssel: k-mit/);
  assert.match(mit.reason, /hi/, "die Nachricht selbst bleibt erhalten");
  // Beim Ende des Chats nützt der Schlüssel nichts mehr.
  assert.equal(formatOutput("codex", "session-end", { messages: [], sessionKey: "k-ende" }), null);
});

test("Antigravity (#20): Gespräch über conversationId, Projekt über workspacePaths", () => {
  const p = { conversationId: "ag-conv-1", workspacePaths: ["/p/ag-projekt", "/p/zweit"], lastUserInput: "Fix den Test" };
  assert.equal(sessionIdOf("antigravity", p), "ag-conv-1");
  assert.equal(cwdOf("antigravity", p, {}), "/p/ag-projekt");
  // Antigravity 2.33 schickt zusätzlich cwd mit; es dient nur als Rückfall, leere Werte zählen nicht.
  assert.equal(cwdOf("antigravity", { ...p, cwd: "/p/anders" }, {}), "/p/ag-projekt");
  assert.equal(cwdOf("antigravity", { conversationId: "x", workspacePaths: [""], cwd: "/p/echt" }, {}), "/p/echt");
  assert.equal(cwdOf("antigravity", { conversationId: "x" }, {}), null, "ohne Projekt keine Anmeldung, nie ~/.gemini/config");
});

test("Antigravity meldet wartende Post mit festem Systemhinweis und eigenem Schlüssel", () => {
  for (const event of ["session-start", "prompt"]) {
    assert.equal(formatOutput("antigravity", event, { messages: [] }), null);
    const result = formatOutput("antigravity", event, { inboxNotice: true, sessionKey: "k1", messages: msgs });
    const text = result.injectSteps[0].systemMessage.systemMessage;
    assert.match(text, /read_inbox/);
    assert.match(text, /Sitzungsschlüssel: k1/);
    assert.ok(!text.includes(msgs[0].text));
    assert.equal(result.terminationBehavior, undefined);
    const onlyKey = formatOutput("antigravity", event, { sessionKey: "k1" });
    assert.match(onlyKey.injectSteps[0].systemMessage.systemMessage, /Sitzungsschlüssel: k1/);
  }
  const stop = formatOutput("antigravity", "stop", { inboxNotice: true, sessionKey: "k1" });
  assert.equal(stop.decision, "continue");
  assert.match(stop.reason, /read_inbox/);
  assert.match(stop.reason, /Sitzungsschlüssel: k1/);
  assert.equal(formatOutput("antigravity", "stop", { messages: [], sessionKey: "k" }), null);
});

test("Antigravity (#20): callDaemon meldet Turn-Beginn nur bei invocationNum 0, ohne Prompt-Text", async () => {
  let seen;
  const fetchImpl = async (url, init) => { seen = { url, body: JSON.parse(init.body) }; return { ok: true, json: async () => ({ session: null, messages: [], mayContinue: true }) }; };
  const payload = { conversationId: "c1", workspacePaths: ["/p/x"], lastUserInput: "geheimer Prompt", invocationNum: 0 };
  await callDaemon({ app: "antigravity", event: "prompt", payload, env: {}, fetchImpl });
  assert.equal(seen.url, "http://127.0.0.1:7357/hooks/antigravity/notice/prompt");
  assert.equal(seen.body.sessionId, "c1");
  assert.equal(seen.body.cwd, "/p/x");
  assert.equal(seen.body.turnStart, true, "erster Modellaufruf nach Eingabe des Menschen");
  assert.ok(!JSON.stringify(seen.body).includes("geheimer Prompt"), "Prompt-Text verlässt den Hook nicht");
  // Gemessen: nach einem Stop mit "continue" kommt PreInvocation mit invocationNum 1.
  await callDaemon({ app: "antigravity", event: "prompt", payload: { ...payload, invocationNum: 1 }, env: {}, fetchImpl });
  assert.equal(seen.body.turnStart, false);
  await callDaemon({ app: "antigravity", event: "prompt", payload: { conversationId: "c1", workspacePaths: ["/p/x"] }, env: {}, fetchImpl });
  assert.equal(seen.body.turnStart, false, "ohne invocationNum vorsichtshalber kein neuer Turn");
  await callDaemon({ app: "claude", event: "prompt", payload: { session_id: "s", cwd: "/p" }, env: {}, fetchImpl });
  assert.equal(seen.body.turnStart, null, "andere Apps: jeder prompt ist ein menschlicher Prompt");
});

test("Antigravity (#20): Skript akzeptiert die App und endet still ohne Daemon", () => {
  const r = spawnSync("node", [script, "antigravity", "prompt"], { input: JSON.stringify({ conversationId: "c", workspacePaths: ["/p"] }), env: { ...process.env, CREWPIP_URL: "http://127.0.0.1:1", CREWPIP_HOOK_TIMEOUT_MS: "500" }, encoding: "utf8" });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, "");
});
