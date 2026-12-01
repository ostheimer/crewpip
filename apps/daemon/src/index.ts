#!/usr/bin/env node
import path from "node:path";
import { fileURLToPath } from "node:url";
import { config, baseUrl } from "./config.js";
import { openDb, schemaVersion } from "./db.js";
import { Inbox } from "./inbox.js";
import { Board } from "./board.js";
import { Runner } from "./runner/index.js";
import { createDaemon } from "./http.js";
import { findEndedAntigravity, refreshAntigravityArchives, type ArchiveState } from "./registry/antigravity.js";
import { NativeNames } from "./registry/native-names.js";
import type { AppKind } from "@crewpip/shared";
import { ClaudeRegistryWatcher, registryDir } from "./registry/claude.js";
import { loadOrCreateToken, tokenPath } from "./auth.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const webDist = path.resolve(here, "../../web/dist");

const db = openDb(config.dbPath, { log: (l) => console.log(l) });
const names = new NativeNames();
const board = new Board(db, names);
const archivedAntigravity = new Map<string, ArchiveState>();
const inbox = new Inbox(db, board, archivedAntigravity);
const runner = new Runner(db, board, {
  logDir: path.join(path.dirname(config.dbPath), "runs"),
  log: (l) => console.log(l),
});
const authDisabled = process.env.CREWPIP_AUTH === "off";
const token = authDisabled ? "" : loadOrCreateToken();
const daemon = createDaemon(inbox, board, runner, {
  webDist,
  schemaVersion: schemaVersion(db),
  token,
  authDisabled,
  allowedHosts: (process.env.CREWPIP_ALLOWED_HOSTS ?? "").split(",").map((h) => h.trim()).filter(Boolean),
});

let refreshing = false;
async function refreshNames() {
  if (refreshing) return;
  refreshing = true;
  try {
    const known = db.prepare("SELECT id, app FROM sessions WHERE app IN ('codex', 'claude', 'antigravity')").all() as unknown as { id: string; app: AppKind }[];
    if (await refreshAntigravityArchives(archivedAntigravity, known.filter(s => s.app === "antigravity").map(s => s.id))) inbox.emit("sessions");
    // Antigravity kennt kein SessionEnd: gelöschte Gespräche und fertige Unteragenten austragen (#29).
    try {
      const openAntigravity = db.prepare("SELECT id, started_at, last_seen_at FROM sessions WHERE app = 'antigravity' AND ended_at IS NULL").all() as unknown as { id: string; started_at: string; last_seen_at: string }[];
      const seen = new Map(openAntigravity.map(s => [s.id, s.last_seen_at]));
      for (const [id, reason] of await findEndedAntigravity(openAntigravity.map(s => ({ id: s.id, startedAt: s.started_at })))) {
        // Hat sich das Gespräch während der Prüfung per Hook gemeldet, bleibt es eingetragen.
        const now = db.prepare("SELECT last_seen_at FROM sessions WHERE id = ? AND ended_at IS NULL").get(id) as { last_seen_at: string } | undefined;
        if (!now || now.last_seen_at !== seen.get(id)) continue;
        inbox.endSession(id);
        console.log(`[antigravity] ${id} ausgetragen (${reason === "deleted" ? "gelöscht" : "Unteragent fertig"})`);
      }
    } catch (e) {
      console.log(`[antigravity] Austragen fehlgeschlagen: ${(e as Error).message}`);
    }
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

daemon.server.listen(config.port, config.host, () => {
  console.log(`crewpip-daemon läuft auf ${baseUrl()}  (DB: ${config.dbPath})`);
  console.log(`  MCP:   ${baseUrl()}/mcp/<app>`);
  console.log(`  Hooks: ${baseUrl()}/hooks/<app>/<event>`);
  console.log(`  Claude-Registry: ${registryDir()}`);
  console.log(`  Schema: ${schemaVersion(db)}`);
  console.log(authDisabled ? "  Zugangsschutz: AUS (CREWPIP_AUTH=off)" : `  Token: ${tokenPath()}`);
});

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    clearInterval(nameTimer);
    registry.stop();
    runner.stopAll();
    daemon.close().then(() => process.exit(0));
  });
}
