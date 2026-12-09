#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";
import { config, baseUrl } from "./config.js";
import { openDb, schemaVersion } from "./db.js";
import { Inbox } from "./inbox.js";
import { Board } from "./board.js";
import { Runner } from "./runner/index.js";
import { createDaemon } from "./http.js";
import { NativeNames } from "./registry/native-names.js";
import type { AppKind } from "@crewpip/shared";
import { ClaudeRegistryWatcher, registryDir } from "./registry/claude.js";
import { loadOrCreateToken, tokenPath } from "./auth.js";
import { checkFiles, startWatchdog } from "./health.js";
import { Waker, wakeOptionsFromEnv } from "./wake.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const webDist = path.resolve(here, "../../web/dist");

const db = openDb(config.dbPath, { log: (l) => console.log(l) });
const names = new NativeNames();
const board = new Board(db, names);
const inbox = new Inbox(db, board);
const runner = new Runner(db, board, {
  logDir: path.join(path.dirname(config.dbPath), "runs"),
  log: (l) => console.log(l),
});
// Ruhende Codex-Chats bei neuer Post über codex queue wecken (#66).
const wakeOpts = wakeOptionsFromEnv();
const waker = new Waker(db, inbox, { ...wakeOpts, log: (l) => console.log(l) });
waker.start();
const authDisabled = process.env.CREWPIP_AUTH === "off";
const token = authDisabled ? "" : loadOrCreateToken();
// Ziel der Dateiprüfungen (#68): das Datenverzeichnis, das es immer gibt, anders als web/dist.
const dataDir = path.dirname(config.dbPath);
const daemon = createDaemon(inbox, board, runner, {
  webDist,
  healthPath: dataDir,
  schemaVersion: schemaVersion(db),
  token,
  authDisabled,
  allowedHosts: (process.env.CREWPIP_ALLOWED_HOSTS ?? "").split(",").map((h) => h.trim()).filter(Boolean),
  waker,
});

let refreshing = false;
async function refreshNames() {
  if (refreshing) return;
  refreshing = true;
  try {
    const known = db.prepare("SELECT id, app FROM sessions WHERE app IN ('codex', 'claude')").all() as unknown as { id: string; app: AppKind }[];
    if (await names.refresh(known)) {
      board.confirmLegacyClaudeTitles();
      board.emit("projects");
      inbox.emit("sessions");
    }
    // Rollen folgen dem wirksamen Namen, auch dem nativen Titel aus Codex oder Claude Desktop (#28).
    inbox.syncNameRoles();
  } catch (e) {
    console.log(`[namen] Abgleich fehlgeschlagen: ${(e as Error).message}`);
  } finally { refreshing = false; }
}
// Erst die nativen Namen lesen, dann Registry und Hooks zulassen: Sonst bekäme beim Start der
// Chat eine Rolle, dessen Name zufällig zuerst ausgewertet wird, obwohl ein anderer sie
// ebenfalls beansprucht (#28).
await refreshNames();

// Übernimmt Namen (auch nach /rename), Inbox-Sockets und beendete Sessions aus der
// Session-Registry von Claude Code, auch für Fenster ohne eingerichtete Hooks.
const registry = new ClaudeRegistryWatcher(inbox.registrySync(), { log: (l) => console.log(l) });
registry.start();
const nameTimer = setInterval(() => void refreshNames(), 30_000);
nameTimer.unref();

// Sitzungen ohne lebenden Prozess austragen (#69). Beendet, nicht gelöscht; siehe Inbox.endStale.
function endStale() {
  try {
    const ended = inbox.endStale();
    if (ended.length) console.log(`[sitzungen] ${ended.length} Sitzung(en) ohne lebenden Prozess ausgetragen`);
  } catch (e) {
    console.log(`[sitzungen] Austragen fehlgeschlagen: ${(e as Error).message}`);
  }
}
endStale();
const staleTimer = setInterval(endStale, 60_000);
staleTimer.unref();

// Kommen Dateizugriffe nicht mehr zurück, hilft nur ein Neustart (#68). Der Prozess beendet sich,
// launchd (KeepAlive) startet ihn neu. Zwei Fehlschläge mit je 10 s Frist schließen eine kurze
// Lastspitze aus; ohne Wächter dauerte der Zustand am 08.12.2026 Stunden.
const watchdog = startWatchdog({
  check: () => checkFiles(dataDir, 10_000),
  intervalMs: 30_000,
  failures: 2,
  log: (l) => console.log(l),
  // Laufende Läufe bekommen SIGTERM und gehen verloren, wie bei jedem Neustart des Dienstes;
  // ihr Ende meldet der neue Dienst nicht mehr. Das ist der Preis dafür, dass Post wieder fließt.
  onStuck: (c) => {
    console.log(`[wächter] ${new Date().toISOString()} Dateizugriffe hängen (${c.error}); Dienst beendet sich für einen Neustart durch launchd (#68)`);
    runner.stopAll();
    process.exit(1);
  },
});

daemon.server.listen(config.port, config.host, () => {
  console.log(`crewpip-daemon läuft auf ${baseUrl()}  (DB: ${config.dbPath})`);
  console.log(`  MCP:   ${baseUrl()}/mcp/<app>`);
  console.log(`  Hooks: ${baseUrl()}/hooks/<app>/<event>`);
  console.log(`  Claude-Registry: ${registryDir()}`);
  console.log(`  Schema: ${schemaVersion(db)}`);
  const cli = wakeOpts.cli!();
  console.log(`  Codex wecken: ${wakeOpts.enabled ? (cli.path ?? `nicht möglich, ${cli.reason}`) : "AUS (CREWPIP_CODEX_WAKE=off)"}`);
  console.log(authDisabled ? "  Zugangsschutz: AUS (CREWPIP_AUTH=off)" : `  Token: ${tokenPath()}`);
});

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    clearInterval(nameTimer);
    clearInterval(staleTimer);
    watchdog.stop();
    waker.stop();
    registry.stop();
    runner.stopAll();
    daemon.close().then(() => process.exit(0));
  });
}
