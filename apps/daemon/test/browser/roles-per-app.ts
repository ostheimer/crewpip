import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import { chromium, type Browser } from "playwright-core";
import { openDb } from "../../src/db.js";
import { Board } from "../../src/board.js";
import { Inbox } from "../../src/inbox.js";
import { Runner } from "../../src/runner/index.js";
import { createDaemon, type DaemonHandle } from "../../src/http.js";

/**
 * Akzeptanztest zu Issue #53 im Board: PM und Director je App. Die Projektzeile nennt den
 * Claude- und den Codex-PM ohne Rollenkonflikt; im Schreibfeld wählt der Mensch die App.
 */

let browser: Browser;
let daemon: DaemonHandle;
let inbox: Inbox;
let url: string;
const token = randomUUID();
const ALIVE = process.pid;

before(async () => {
  const db = openDb(":memory:");
  const board = new Board(db);
  inbox = new Inbox(db, board);
  const runner = new Runner(db, board, { logDir: tmpdir() });
  runner.available = () => [];
  for (const [id, app, cwd, name] of [
    ["pm-claude", "claude", "/nirgends/demo-firma", "PM demo-firma"],
    ["pm-codex", "codex", "/nirgends/demo-firma", "PM demo-firma"],
    ["dir-claude", "claude", "/nirgends/zentrale", "Director"],
    ["dir-codex", "codex", "/nirgends/zentrale", "Director"],
  ] as const) {
    inbox.upsertSession({ id, app, cwd, name, pid: ALIVE, status: "idle" });
    inbox.setProcChain(id, [{ pid: ALIVE, comm: app }]);
  }
  inbox.syncNameRoles();
  daemon = createDaemon(inbox, board, runner, {
    webDist: fileURLToPath(new URL("../../../web/dist/", import.meta.url)), token, log: () => {},
  });
  await new Promise<void>(resolve => daemon.server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(daemon.server.address() as AddressInfo).port}`;
  browser = await chromium.launch({ channel: "chrome", headless: true });
});
after(async () => { await browser?.close(); await daemon?.close(); });

test("#53 Board: je App ein PM ohne Konflikt; der Mensch schreibt gezielt an den Codex-PM", async () => {
  const page = await browser.newPage({ locale: "de-AT" });
  try {
    await page.goto(url);
    const panel = page.getByRole("region", { name: "Chats an CrewPip" });
    await panel.waitFor();
    const firma = panel.locator('[data-repo="demo-firma"]');
    await firma.locator(".repo-toggle").click();
    const text = await firma.innerText();
    assert.match(text, /PM:\s*PM demo-firma \(Claude\)[\s\S]*PM demo-firma \(Codex\)/);
    assert.equal(await firma.locator(".repo-conflict").count(), 0, "kein Rollenkonflikt zwischen Apps");
    if (process.env.CREWPIP_SCREENSHOT) await panel.screenshot({ path: process.env.CREWPIP_SCREENSHOT });

    await page.getByRole("button", { name: "Director schreiben" }).click();
    const select = page.locator(".composer select");
    assert.equal(await select.inputValue(), "director@claude");
    const values = await select.locator("option").evaluateAll(os => os.map(o => (o as HTMLOptionElement).value));
    for (const v of ["director@claude", "director@codex"]) assert.ok(values.includes(v), v);
    const pmCodex = values.find(v => /^pm:.+@codex$/.test(v) && v.includes(inbox.session("pm-codex")!.projectId));
    assert.ok(pmCodex, "PM je App wählbar");
    await select.selectOption(pmCodex!);
    await page.getByLabel("Nachricht", { exact: true }).fill("Bitte den Stand prüfen");
    if (process.env.CREWPIP_SCREENSHOT_COMPOSER) await page.locator(".composer").screenshot({ path: process.env.CREWPIP_SCREENSHOT_COMPOSER });
    await page.getByRole("button", { name: "Nachricht senden" }).click();
    await page.locator(".notice-banner").waitFor();
    assert.deepEqual(inbox.pendingFor("pm-codex").map(m => m.text), ["Bitte den Stand prüfen"]);
    assert.deepEqual(inbox.pendingFor("pm-claude"), []);
  } finally { await page.close(); }
});
