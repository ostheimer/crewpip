import { access, readFile, readdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { DatabaseSync } from "node:sqlite";

export type ArchiveState = "archived" | "open" | "unconfirmed";

/** Oberste Felder des von Antigravity 2.34 geschriebenen Protobuf-Textes. Unbekannte
 * Schreibweisen bleiben unbestätigt. Ein Titel oder Zeitstempel ist kein Archivkennzeichen. */
function archiveFlag(text: string): boolean | null | undefined {
  const source = text.trim();
  if (!source) return undefined;
  const field = /\s*([A-Za-z_]\w*)\s*:\s*("(?:\\.|[^"\\])*"|[\w+.-]+|\{(?:[^"{}]|"(?:\\.|[^"\\])*")*\})(?=\s|$)/gy;
  let result: boolean | undefined;
  while (field.lastIndex < source.length) {
    const match = field.exec(source);
    if (!match) return undefined;
    if (match[1] === "archived") {
      if (result !== undefined || !["true", "false"].includes(match[2]!)) return undefined;
      result = match[2] === "true";
    }
  }
  return result ?? null;
}

/** Der lokale Index enthält auch Text-Chunks mit archived=0 für archivierte Chats. Nur die
 * Kopfzeile (-1) gilt für das Gespräch. Die Abfrage liest weder Titel noch Nachrichten. */
function appHeaders(file: string, ids: string[]): Map<string, number | null> | undefined {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    if (db.prepare("SELECT version FROM search_schema_version").get()?.version !== 3) return undefined;
    const rows = db.prepare(
      `WITH wanted(id) AS MATERIALIZED (SELECT value FROM json_each(?)),
       headers AS MATERIALIZED (
         SELECT conversation_id, MAX(archived) AS archived FROM conversations_fts
         WHERE chunk_index = -1 AND conversation_id IN (SELECT id FROM wanted) GROUP BY conversation_id
       )
       SELECT s.conversation_id, h.archived FROM conversation_summaries s
       LEFT JOIN headers h ON h.conversation_id = s.conversation_id
       WHERE s.app_data_dir = 'antigravity' AND s.conversation_id IN (SELECT id FROM wanted)`
    ).all(JSON.stringify(ids));
    return new Map(rows.map(r => [String(r.conversation_id), r.archived === null ? null : Number(r.archived)]));
  } catch { return undefined; }
  finally { db?.close(); }
}

/** Zeilen der Gesprächsübersicht (beliebige App) mit Laufstatus und Elterngespräch. Fehlt eine
 * ID hier, kennt Antigravity das Gespräch nicht mehr. Gelesen werden keine Titel oder Inhalte. */
type SummaryRow = { status: string; parent: boolean; app: string };
function summaryRows(file: string, ids: string[]): Map<string, SummaryRow> | undefined {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    if (db.prepare("SELECT version FROM search_schema_version").get()?.version !== 3) return undefined;
    const rows = db.prepare(
      `SELECT conversation_id, status, parent_conversation_id <> '' AND nesting_depth > 0 AS parent, app_data_dir
       FROM conversation_summaries WHERE conversation_id IN (SELECT value FROM json_each(?))`
    ).all(JSON.stringify(ids));
    return new Map(rows.map(r => [String(r.conversation_id), { status: String(r.status), parent: Number(r.parent) === 1, app: String(r.app_data_dir) }]));
  } catch { return undefined; }
  finally { db?.close(); }
}

// Node-SQLite arbeitet synchron. Auch bei großen Archiven muss der Daemon Post annehmen können.
if (!isMainThread && workerData?.task === "antigravity-archives") {
  parentPort?.postMessage(appHeaders(workerData.file, workerData.ids));
}
if (!isMainThread && workerData?.task === "antigravity-summaries") {
  parentPort?.postMessage(summaryRows(workerData.file, workerData.ids));
}

function inWorker<T>(task: string, file: string, ids: string[]): Promise<T | undefined> {
  return new Promise<T | undefined>((resolve) => {
    const worker = new Worker(new URL(import.meta.url), { workerData: { task, file, ids } });
    // Hängt SQLite, darf der 30-Sekunden-Abgleich nicht dauerhaft stehen bleiben.
    const timer = setTimeout(() => { resolve(undefined); void worker.terminate(); }, 20_000);
    worker.once("message", (v: T | undefined) => { clearTimeout(timer); resolve(v); });
    worker.once("error", () => { clearTimeout(timer); resolve(undefined); });
    worker.once("exit", () => { clearTimeout(timer); resolve(undefined); });
  }).catch(() => undefined);
}
const readHeaders = (file: string, ids: string[]) => inWorker<Map<string, number | null>>("antigravity-archives", file, ids);

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** Start und 30-Sekunden-Abgleich. Nur IDs vom Board werden als Dateinamen verwendet. */
export async function refreshAntigravityArchives(
  states: Map<string, ArchiveState>,
  ids: string[],
  root = path.join(os.homedir(), ".gemini", "antigravity"),
): Promise<boolean> {
  const candidates = ids.filter(id => uuid.test(id));
  if (!candidates.length) return false;
  const headers = await readHeaders(path.join(root, "conversation_summaries.db"), candidates);
  const directory = path.join(root, "annotations");
  const files = await readdir(directory).then(entries => new Set(entries)).catch(() => undefined);
  let changed = false;
  for (const id of candidates) {
    const file = id + ".pbtxt";
    const listed = files?.has(file);
    const header = headers?.get(id);
    const annotation = listed ? await readFile(path.join(directory, file), "utf8").then(archiveFlag).catch(() => undefined) : undefined;
    const previous = states.get(id);
    let state: ArchiveState = "unconfirmed";
    if (header === 1 || annotation === true) state = "archived";
    else if (header !== undefined && (header === 0 || annotation === false) &&
      (listed === false || annotation !== undefined)) state = "open";
    if (state === "unconfirmed" && previous === "archived") state = "archived";
    if (state !== previous) { states.set(id, state); changed = true; }
  }
  return changed;
}

export type AntigravityEnding = "deleted" | "subagent";

/** Ein frisch angelegtes Gespräch steht kurz noch nicht im Index (#29). */
const DELETE_GRACE_MS = 10 * 60_000;
const missing = (file: string) => access(file).then(() => false, (e: NodeJS.ErrnoException) => e.code === "ENOENT");

/**
 * Antigravity kennt kein SessionEnd (#29). Ausgetragen wird nur bei positivem Nachweis:
 * - gelöscht: Der Index ist lesbar, kennt das Gespräch nicht mehr, und weder `brain/<ID>`
 *   noch `conversations/<ID>.db` existieren, bei vorhandenen Elternordnern.
 * - Unteragent: Antigravity führt das Gespräch mit Elterngespräch und Tiefe > 0 (Forschungs- oder
 *   Selbst-Agent) und meldet es als ruhend. Es ist kein eigener Chat; meldet es sich erneut
 *   über den Hook, ist es wieder eingetragen.
 * Unlesbare Quellen ergeben nie ein Austragen.
 */
export async function findEndedAntigravity(
  sessions: { id: string; startedAt: string }[],
  root = path.join(os.homedir(), ".gemini", "antigravity"),
  now = Date.now(),
): Promise<Map<string, AntigravityEnding>> {
  const ended = new Map<string, AntigravityEnding>();
  const candidates = sessions.filter(s => uuid.test(s.id));
  if (!candidates.length) return ended;
  const rows = await inWorker<Map<string, SummaryRow>>("antigravity-summaries", path.join(root, "conversation_summaries.db"), candidates.map(s => s.id));
  if (!rows) return ended;
  const brain = path.join(root, "brain");
  const conversations = path.join(root, "conversations");
  const dirsReadable = await Promise.all([readdir(brain), readdir(conversations)]).then(() => true, () => false);
  for (const s of candidates) {
    const row = rows.get(s.id);
    if (row) {
      if (row.app === "antigravity" && row.parent && row.status === "CASCADE_RUN_STATUS_IDLE") ended.set(s.id, "subagent");
      continue;
    }
    const started = Date.parse(s.startedAt);
    if (!dirsReadable || !(now - started >= DELETE_GRACE_MS)) continue;
    if (await missing(path.join(brain, s.id)) && await missing(path.join(conversations, s.id + ".db"))) ended.set(s.id, "deleted");
  }
  return ended;
}
