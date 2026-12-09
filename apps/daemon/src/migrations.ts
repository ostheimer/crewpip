import type { DatabaseSync } from "node:sqlite";
import { roleFromName, type AppKind } from "@crewpip/shared";

export interface Migration {
  /** Aufsteigend sortierbar; einmal vergeben, nie wieder ändern. */
  id: string;
  /** Kurz, für die Ausgabe. */
  title: string;
  up(db: DatabaseSync): void;
}

function columns(db: DatabaseSync, table: string): Set<string> {
  return new Set((db.prepare(`PRAGMA table_info(${table})`).all() as unknown as { name: string }[]).map((c) => c.name));
}

/**
 * Umzüge werden der Reihe nach angewandt und in `schema_migrations` festgehalten. Jeder läuft
 * in einer eigenen Transaktion; schlägt einer fehl, bleibt die Datenbank auf dem Stand davor.
 *
 * Der erste Eintrag ist bewusst wiederholbar geschrieben (IF NOT EXISTS, geprüfte Spalten).
 * Er ist der gemeinsame Ausgangspunkt für frische Datenbanken und für die, die schon vor
 * Einführung der Umzüge entstanden sind. Ab dem zweiten Eintrag schützt das Verzeichnis vor
 * doppelter Anwendung, dort ist diese Vorsicht nicht mehr nötig.
 */
export const MIGRATIONS: Migration[] = [
  {
    id: "0001-grundschema",
    title: "Projekte, Aufgaben, Läufe, Sessions, Nachrichten, Zustellungen",
    up: (db) => {
      db.exec(`
        CREATE TABLE IF NOT EXISTS projects (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          root TEXT NOT NULL UNIQUE,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
          archived_at TEXT
        );

        CREATE TABLE IF NOT EXISTS tasks (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          project_id TEXT NOT NULL REFERENCES projects(id),
          title TEXT NOT NULL,
          body TEXT NOT NULL DEFAULT '',
          status TEXT NOT NULL DEFAULT 'open',
          assignee_session_id TEXT REFERENCES sessions(id),
          worktree_path TEXT,
          worktree_branch TEXT,
          worktree_created_at TEXT,
          created_by TEXT NOT NULL DEFAULT 'unbekannt',
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
          updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
        );
        CREATE INDEX IF NOT EXISTS tasks_project_idx ON tasks(project_id, status);
        CREATE UNIQUE INDEX IF NOT EXISTS tasks_worktree_idx ON tasks(worktree_path) WHERE worktree_path IS NOT NULL;

        CREATE TABLE IF NOT EXISTS runs (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          task_id INTEGER REFERENCES tasks(id),
          project_id TEXT NOT NULL REFERENCES projects(id),
          app TEXT NOT NULL,
          cwd TEXT NOT NULL,
          prompt TEXT NOT NULL,
          mode TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'running',
          pid INTEGER,
          exit_code INTEGER,
          log_path TEXT NOT NULL,
          summary TEXT,
          started_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
          ended_at TEXT
        );
        CREATE INDEX IF NOT EXISTS runs_task_idx ON runs(task_id, id);

        CREATE TABLE IF NOT EXISTS sessions (
          id TEXT PRIMARY KEY,
          app TEXT NOT NULL,
          project TEXT NOT NULL,
          worktree TEXT,
          cwd TEXT NOT NULL,
          name TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'idle',
          name_source TEXT NOT NULL DEFAULT 'auto',
          project_id TEXT,
          pid INTEGER,
          socket_path TEXT,
          socket_token TEXT,
          stop_continuations INTEGER NOT NULL DEFAULT 0,
          started_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
          last_seen_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
          ended_at TEXT
        );
        CREATE INDEX IF NOT EXISTS sessions_cwd_idx ON sessions(app, cwd, ended_at);

        CREATE TABLE IF NOT EXISTS messages (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          from_kind TEXT NOT NULL,
          from_id TEXT NOT NULL,
          from_app TEXT,
          from_project TEXT,
          from_worktree TEXT,
          from_name TEXT NOT NULL,
          to_target TEXT NOT NULL,
          text TEXT NOT NULL,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
        );
        CREATE INDEX IF NOT EXISTS messages_target_idx ON messages(to_target, id);

        CREATE TABLE IF NOT EXISTS deliveries (
          message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
          session_id TEXT NOT NULL REFERENCES sessions(id),
          method TEXT NOT NULL,
          at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
          PRIMARY KEY (message_id, session_id)
        );
      `);
      // Datenbanken aus 0.1.0 und 0.2.0 kennen diese Spalten noch nicht.
      const s = columns(db, "sessions");
      if (!s.has("name_source")) db.exec("ALTER TABLE sessions ADD COLUMN name_source TEXT NOT NULL DEFAULT 'auto'");
      if (!s.has("pid")) db.exec("ALTER TABLE sessions ADD COLUMN pid INTEGER");
      if (!s.has("worktree")) db.exec("ALTER TABLE sessions ADD COLUMN worktree TEXT");
      if (!s.has("project_id")) db.exec("ALTER TABLE sessions ADD COLUMN project_id TEXT");
      if (!columns(db, "messages").has("from_worktree")) db.exec("ALTER TABLE messages ADD COLUMN from_worktree TEXT");
    },
  },
  {
    id: "0002-indizes",
    title: "Indizes für Sessions je Projekt, laufende Läufe und Zustellungen",
    up: (db) => {
      db.exec(`
        CREATE INDEX IF NOT EXISTS sessions_project_idx ON sessions(project_id, ended_at);
        CREATE INDEX IF NOT EXISTS runs_status_idx ON runs(status);
        CREATE INDEX IF NOT EXISTS deliveries_session_idx ON deliveries(session_id, message_id);
      `);
    },
  },
  {
    id: "0003-rollen",
    title: "Rolle je Session, abgeleitet aus den bisherigen Namen",
    up: (db) => {
      db.exec("ALTER TABLE sessions ADD COLUMN role TEXT");
      db.exec("CREATE INDEX IF NOT EXISTS sessions_role_idx ON sessions(role, project_id, ended_at)");
      // Die Namenskonvention aus docs/rollen.md ist schon in Gebrauch; sie wird übernommen,
      // damit bestehende Sitzungen ihre Rolle nicht von Hand nachgetragen bekommen.
      db.exec(`
        UPDATE sessions SET role = 'director' WHERE name LIKE 'Director%';
        UPDATE sessions SET role = 'pm'       WHERE role IS NULL AND name LIKE 'PM %';
        UPDATE sessions SET role = 'worker'   WHERE role IS NULL AND name LIKE 'Worker %';
      `);
    },
  },
  {
    id: "0004-lauf-herkunft",
    title: "Wer einen Lauf gestartet hat, und welche Session aus einem Lauf stammt",
    up: (db) => {
      db.exec("ALTER TABLE runs ADD COLUMN started_by_session_id TEXT");
      db.exec("ALTER TABLE sessions ADD COLUMN spawned_by_run INTEGER");
      db.exec("CREATE INDEX IF NOT EXISTS runs_starter_idx ON runs(started_by_session_id, started_at)");
    },
  },
  {
    id: "0005-socket-token-zuruecksetzen",
    title: "Veraltete Socket-Token verwerfen; sie kommen beim nächsten Hook zurück",
    up: (db) => {
      // Für vorhandene Zeilen lässt sich nicht mehr feststellen, ob das Token zum aktuellen
      // Prozess gehört. Ein falsches Token verwirft Claude Code stillschweigend, deshalb ist
      // "kein Token" die sichere Annahme: dann greifen die Hooks.
      db.exec("UPDATE sessions SET socket_token = NULL WHERE socket_token IS NOT NULL");
    },
  },
  {
    id: "0006-socket-spalten-entfernen",
    title: "Socket-Pfad und -Token aus den Sessions entfernen",
    up: (db) => {
      // Der Push-Weg ist entfallen: Claude Code hält Nachrichten von fremden Prozessen
      // zurück, die Zustellung läuft über die Hooks. Damit gibt es keinen Grund mehr, den
      // Messaging-Token einer fremden Sitzung überhaupt zu speichern.
      const cols = new Set((db.prepare("PRAGMA table_info(sessions)").all() as unknown as { name: string }[]).map((c) => c.name));
      if (cols.has("socket_token")) db.exec("ALTER TABLE sessions DROP COLUMN socket_token");
      if (cols.has("socket_path")) db.exec("ALTER TABLE sessions DROP COLUMN socket_path");
    },
  },
  {
    id: "0007-projekt-bootstrap",
    title: "Bootstrap-Befehl je Projekt und sein Protokoll am Task",
    up: (db) => {
      db.exec("ALTER TABLE projects ADD COLUMN bootstrap TEXT");
      db.exec("ALTER TABLE tasks ADD COLUMN bootstrap_log TEXT");
    },
  },
  {
    id: "0008-lauf-push",
    title: "Ergebnis des Pushs, den CrewPip nach einem schreibenden Lauf ausführt",
    up: (db) => {
      db.exec("ALTER TABLE runs ADD COLUMN push_log TEXT");
    },
  },
  {
    id: "0009-prozesskette",
    title: "Prozesse über dem Hook je Session, damit MCP-Aufrufe am Prozess statt am Verzeichnis erkannt werden",
    up: (db) => {
      db.exec("ALTER TABLE sessions ADD COLUMN proc_chain TEXT");
    },
  },
  {
    id: "0010-sitzungsschluessel",
    title: "Sitzungsschlüssel je Session: unterscheidet Threads, die sich einen Prozess teilen",
    up: (db) => {
      db.exec("ALTER TABLE sessions ADD COLUMN mcp_key TEXT");
      db.exec("CREATE UNIQUE INDEX idx_sessions_mcp_key ON sessions(mcp_key) WHERE mcp_key IS NOT NULL");
    },
  },
  {
    id: "0011-rollenwechsel",
    title: "Protokoll der Rollenwechsel und zuletzt ausgewerteter Name je Session (#28)",
    up: (db) => {
      // role_claim: der wirksame Anzeigename, aus dem zuletzt eine Rolle abgeleitet wurde.
      // Bestehende Rollen bleiben unverändert; NULL heißt nur „noch nicht ausgewertet“.
      db.exec("ALTER TABLE sessions ADD COLUMN role_claim TEXT");
      db.exec(`CREATE TABLE role_changes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        role TEXT NOT NULL,
        project_id TEXT,
        from_session TEXT,
        to_session TEXT,
        actor TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      )`);
    },
  },
  {
    id: "0012-rollen-je-app",
    title: "PM und Director je App: Protokoll mit App, wartende Rollen-Post mit App, Namen neu auswerten (#53)",
    up: (db) => {
      db.exec("ALTER TABLE role_changes ADD COLUMN app TEXT");
      db.exec(`UPDATE role_changes SET app = (SELECT s.app FROM sessions s WHERE s.id = COALESCE(role_changes.to_session, role_changes.from_session))`);

      // Wartende Rollen-Post (an keinen Inhaber zugestellt) bekommt die App, in der sie ankommen
      // soll. Bisher gab es je Projekt einen PM und einen Director über alle Apps; jetzt je App.
      // Chat als Absender: seine App, wie bei neuer Post, sofern es dort einen Inhaber oder
      // Namensanwärter gibt. Sonst, und beim Menschen: die App des heutigen Inhabers, damit die
      // Post den erreicht, der sie bisher bekommen hätte. Ohne beides: die App des Absenders,
      // beim Menschen Claude. Bereits zugestellte Post bleibt unverändert.
      const waiting = db.prepare(`SELECT id, from_kind, from_app, to_target FROM messages m
        WHERE (m.to_target = 'director' OR (m.to_target LIKE 'pm:%' AND m.to_target NOT LIKE '%@%'))
          AND NOT EXISTS (SELECT 1 FROM deliveries d WHERE d.message_id = m.id)`).all() as unknown as
        { id: number; from_kind: string; from_app: AppKind | null; to_target: string }[];
      // role_claim ist der zuletzt ausgewertete wirksame Name, bei Codex der native Titel; name
      // ist dort oft nur „Session hh:mm“.
      type Row = { app: AppKind; role: string | null; name: string; role_claim: string | null };
      const live = (target: string): Row[] => {
        if (target === "director") return db.prepare("SELECT app, role, name, role_claim FROM sessions WHERE ended_at IS NULL").all() as unknown as Row[];
        const project = target.slice(3);
        return db.prepare(`SELECT app, role, name, role_claim FROM sessions WHERE ended_at IS NULL
          AND project_id IN (SELECT id FROM projects WHERE id = ? OR name = ?)`).all(project, project) as unknown as Row[];
      };
      const update = db.prepare("UPDATE messages SET to_target = ? WHERE id = ?");
      for (const m of waiting) {
        // "other" ist keine adressierbare App (parseTarget lehnt @other ab): wie ohne App behandeln.
        if (m.from_app === "other") m.from_app = null;
        const role = m.to_target === "director" ? "director" : "pm";
        const rows = live(m.to_target);
        const holder = rows.find((r) => r.role === role)?.app ?? null;
        const own = m.from_kind === "session" && m.from_app
          && rows.some((r) => r.app === m.from_app && (r.role === role || roleFromName(r.name) === role || roleFromName(r.role_claim ?? "") === role));
        const app = own ? m.from_app! : holder ?? (m.from_kind === "session" && m.from_app ? m.from_app : "claude");
        update.run(`${m.to_target}@${app}`, m.id);
      }

      // Namen lebender Chats ohne PM- oder Director-Rolle beim nächsten Abgleich neu auswerten:
      // Freie App-Rollen fallen so an Chats mit passendem Namen in ihrer App. Heutige Inhaber
      // behalten ihre Rolle; sie gilt künftig in ihrer App. Hat ein Mensch oder Chat einem Chat
      // PM oder Director ausdrücklich abgenommen (Dashboard, set_role), bleibt das bestehen.
      db.exec(`UPDATE sessions SET role_claim = NULL WHERE ended_at IS NULL AND (role IS NULL OR role NOT IN ('pm', 'director'))
        AND NOT EXISTS (SELECT 1 FROM role_changes c WHERE c.from_session = sessions.id AND c.role IN ('pm', 'director')
          AND (c.actor = 'dashboard' OR c.actor LIKE 'session:%'))`);
    },
  },
  {
    id: "0013-rollen-je-app-nachtrag",
    title: "Übergaben in eine andere App gelten nicht als Abgabe der eigenen App-Rolle (#53)",
    up: (db) => {
      // 0012 hat ausdrückliche Abgaben (Dashboard, set_role) geschützt. Vor #53 gab es aber einen
      // PM über alle Apps: Ging die Rolle per set_role an einen Chat einer anderen App, hat der
      // abgebende Chat seine App-Rolle nie abgegeben. Solche Chats werten ihren Namen neu aus;
      // geschützt bleibt nur eine Abgabe ohne Nachfolger oder an einen Chat derselben App.
      // Auch beendete Chats: Sie werten ihren Namen aus, sobald sie sich zurückmelden.
      db.exec(`UPDATE sessions SET role_claim = NULL WHERE (role IS NULL OR role NOT IN ('pm', 'director'))
        AND NOT EXISTS (SELECT 1 FROM role_changes c WHERE c.from_session = sessions.id AND c.role IN ('pm', 'director')
          AND (c.actor = 'dashboard' OR c.actor LIKE 'session:%')
          AND (c.to_session IS NULL OR (SELECT t.app FROM sessions t WHERE t.id = c.to_session) = sessions.app))`);
    },
  },
  {
    id: "0014-antigravity-austragen",
    title: "Offene Sitzungen der entfernten App Antigravity beenden (#65)",
    up: (db) => {
      // Die App ist nicht mehr angebunden. Ihre Sitzungen werden beendet, nicht gelöscht:
      // Nachrichten und Zustellungen verweisen auf sie und bleiben als Historie erhalten.
      db.exec(`UPDATE sessions SET ended_at = strftime('%Y-%m-%dT%H:%M:%fZ','now'), status = 'ended'
        WHERE app = 'antigravity' AND ended_at IS NULL`);
    },
  },
  {
    id: "0015-weckvorgaenge",
    title: "Weckvorgänge für ruhende Codex-Chats festhalten (#66)",
    up: (db) => {
      // Ein Eintrag je Aufruf von `codex queue`. outcome: pending (läuft), queued (eingereiht,
      // Reaktion steht aus), woken (der Chat hat sich danach gemeldet), unconfirmed (keine Reaktion
      // in der Frist, vermutlich von der Codex-App entladen), archived, failed.
      db.exec(`
        CREATE TABLE wakes (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          session_id TEXT NOT NULL,
          message_id INTEGER,
          at TEXT NOT NULL,
          outcome TEXT NOT NULL CHECK (outcome IN ('pending', 'queued', 'woken', 'unconfirmed', 'archived', 'failed')),
          detail TEXT,
          settled_at TEXT
        );
        CREATE INDEX wakes_session_at ON wakes(session_id, at);
      `);
    },
  },
];
