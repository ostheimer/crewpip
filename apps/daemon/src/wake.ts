import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { Message, Session } from "@crewpip/shared";
import type { Inbox, PostInfo } from "./inbox.js";

/**
 * Ruhende Codex-Chats wecken (#66). Stellt CrewPip Post an einen Codex-Chat zu, der gerade keinen
 * Turn hat, reiht es mit `codex queue --thread <UUID> --message <Hinweis>` einen festen Hinweis ein.
 * Die Codex-App startet damit einen neuen Turn, und der Hook liefert die Post genau einmal aus
 * (Praxistest #58). Der Hinweis trägt keinen Nachrichteninhalt: Inhalt reist nur über den Hook.
 *
 * Grenzen, belegt in #58 und #64: Hat die Codex-App den Chat entladen (etwa nach ihrem Neustart),
 * nimmt niemand den eingereihten Hinweis auf, und `codex queue` meldet trotzdem Erfolg. Das zeigt
 * sich nur daran, dass sich der Chat in der Frist nicht meldet. Einen App-Server-Daemon richtet
 * CrewPip dafür bewusst nicht ein.
 */
export const WAKE_HINT =
  "CrewPip: Für dich liegt neue Post bereit. Sie steht in diesem Turn im Kontext; sonst mit dem MCP-Tool read_inbox abholen. Bitte lesen und bearbeiten.";

export type WakeOutcome = "pending" | "queued" | "woken" | "unconfirmed" | "archived" | "failed";

export interface WakeRow {
  id: number;
  session_id: string;
  message_id: number | null;
  at: string;
  outcome: WakeOutcome;
  detail: string | null;
  settled_at: string | null;
}

/** Ergebnis je Empfänger, für die Rückmeldung an den Absender. */
export interface WakeReport {
  sessionId: string;
  label: string;
  /**
   * geweckt: Hinweis eingereiht. steht-aus: ein früherer Hinweis wartet noch auf den Chat.
   * arbeitet: der Chat hat einen Turn und bekommt die Post an dessen Ende. aus: abgeschaltet.
   * nicht-moeglich: siehe reason; die Post wartet bis zur nächsten Eingabe.
   */
  result: "geweckt" | "steht-aus" | "arbeitet" | "aus" | "nicht-moeglich";
  reason?: string;
}

export interface CliResolution {
  path: string | null;
  reason?: string;
}

/**
 * Wo liegt die Codex-CLI? Reihenfolge, jeweils die erste ausführbare Datei:
 * 1. CREWPIP_CODEX_CLI, wenn gesetzt. Fehlt die Datei, wird nicht weitergesucht: eine ausdrückliche
 *    Einstellung soll nicht still durch eine andere CLI ersetzt werden.
 * 2. Die CLI in der ChatGPT-App (/Applications, dann ~/Applications). Sie gehört zur Desktop-App,
 *    die die Threads führt, und hat damit dieselbe Version wie deren Thread-Speicher. Auf dem
 *    Mac Studio ist das der einzige Ort (am 09.12.2026: 0.174.0-alpha.17, kein codex im PATH).
 * 3. codex im PATH. Der launchd-Dienst hat nur einen knappen PATH; das greift vor allem beim
 *    Start von Hand.
 */
export function resolveCodexCli(env: NodeJS.ProcessEnv = process.env, isExec: (p: string) => boolean = isExecutable): CliResolution {
  const configured = env.CREWPIP_CODEX_CLI?.trim();
  if (configured) {
    return isExec(configured) ? { path: configured } : { path: null, reason: `CREWPIP_CODEX_CLI nennt keine ausführbare Datei (${configured})` };
  }
  const home = env.HOME || os.homedir();
  const bundled = "Contents/Resources/codex-cli/bin/codex";
  for (const p of [path.join("/Applications/ChatGPT.app", bundled), path.join(home, "Applications/ChatGPT.app", bundled)]) {
    if (isExec(p)) return { path: p };
  }
  for (const dir of (env.PATH ?? "").split(path.delimiter).filter(Boolean)) {
    const p = path.join(dir, "codex");
    if (isExec(p)) return { path: p };
  }
  return { path: null, reason: "Codex-CLI nicht gefunden (ChatGPT-App, PATH; Pfad in CREWPIP_CODEX_CLI setzen)" };
}

function isExecutable(p: string): boolean {
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

export interface WakeOptions {
  /** Global ein (Standard) oder aus: CREWPIP_CODEX_WAKE=off */
  enabled?: boolean;
  /** Wird bei jedem Weckvorgang neu befragt, damit eine später installierte App ohne Neustart zählt. */
  cli?: () => CliResolution;
  /** Frist, in der sich ein geweckter Chat melden muss; danach gilt er als vermutlich entladen. */
  confirmMs?: number;
  /** Höchstens so viele Aufrufe von codex queue je Chat und Stunde (Schutz vor Weckschleifen). */
  maxPerHour?: number;
  /** Zeitlimit für einen Aufruf der CLI. */
  timeoutMs?: number;
  log?: (line: string) => void;
}

export function wakeOptionsFromEnv(env: NodeJS.ProcessEnv = process.env): WakeOptions {
  const num = (v: string | undefined, d: number) => (v && Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
  return {
    enabled: !["off", "0", "false", "aus"].includes((env.CREWPIP_CODEX_WAKE ?? "").trim().toLowerCase()),
    cli: () => resolveCodexCli(env),
    confirmMs: num(env.CREWPIP_CODEX_WAKE_CONFIRM_SECONDS, 120) * 1000,
    maxPerHour: num(env.CREWPIP_CODEX_WAKE_MAX_PER_HOUR, 6),
  };
}

const HOUR_MS = 60 * 60 * 1000;
/** Ab dieser Stille gilt ein Chat mit Status "working" als ruhend (siehe wakeOne). */
export const WORKING_STALE_MS = 30 * 60 * 1000;

export class Waker {
  private readonly enabled: boolean;
  private readonly cli: () => CliResolution;
  private readonly confirmMs: number;
  private readonly maxPerHour: number;
  private readonly timeoutMs: number;
  private readonly log: (line: string) => void;
  /** Ergebnis je Nachricht, bis der Absender es abholt oder es veraltet. */
  private readonly results = new Map<number, Promise<WakeReport[]>>();
  private readonly onMessage = (m: Message, info?: PostInfo) => {
    // Läuft synchron in Inbox.post: Ein Fehler beim Wecken darf das Ablegen nie abbrechen und
    // keine unbehandelte Ablehnung erzeugen, die den Dienst beendet.
    let p: Promise<WakeReport[]>;
    try {
      p = this.handle(m, info?.wake !== false).catch((e: unknown) => {
        this.log(`[wecken] #${m.id}: ${(e as Error).message}`);
        return [];
      });
    } catch (e) {
      this.log(`[wecken] #${m.id}: ${(e as Error).message}`);
      p = Promise.resolve([]);
    }
    this.results.set(m.id, p);
    // Wer nicht nachfragt (Oberfläche, Läufe), braucht das Ergebnis nicht; der Eintrag verfällt.
    void p.then(() => setTimeout(() => this.results.delete(m.id), 60_000).unref());
  };
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly db: DatabaseSync,
    private readonly inbox: Inbox,
    opts: WakeOptions = {},
  ) {
    this.enabled = opts.enabled ?? true;
    this.cli = opts.cli ?? (() => resolveCodexCli());
    this.confirmMs = opts.confirmMs ?? 120_000;
    this.maxPerHour = opts.maxPerHour ?? 6;
    this.timeoutMs = opts.timeoutMs ?? 15_000;
    this.log = opts.log ?? (() => {});
  }

  start(): void {
    this.inbox.on("message", this.onMessage);
    this.timer = setInterval(() => this.sweep(), Math.max(1000, Math.min(this.confirmMs, 30_000)));
    this.timer.unref();
  }

  stop(): void {
    this.inbox.off("message", this.onMessage);
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Ergebnis des Weckens für eine eben abgelegte Nachricht; leer, wenn niemand zu wecken war. */
  reportFor(messageId: number): Promise<WakeReport[]> {
    const p = this.results.get(messageId);
    this.results.delete(messageId);
    return p ?? Promise.resolve([]);
  }

  /**
   * Wie reportFor, aber höchstens waitMs lang: Hängt die CLI, soll post_message nicht bis zu
   * ihrem Zeitlimit warten. Was dann noch läuft, meldet "laeuft"; der Ausgang steht in wakes.
   */
  async reportWithin(messageId: number, waitMs = 3000): Promise<WakeReport[] | "laeuft"> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<"laeuft">((r) => (timer = setTimeout(() => r("laeuft"), waitMs)));
    return Promise.race([this.reportFor(messageId), late]).finally(() => clearTimeout(timer));
  }

  lastWake(sessionId: string): WakeRow | null {
    return (this.db.prepare("SELECT * FROM wakes WHERE session_id = ? ORDER BY id DESC LIMIT 1").get(sessionId) as WakeRow | undefined) ?? null;
  }

  /**
   * Offene Weckvorgänge auswerten: Hat sich der Chat seit dem Hinweis gemeldet (Hook oder
   * MCP-Aufruf, beides schreibt last_seen_at fort), war er erfolgreich; ist die Frist ohne
   * Meldung abgelaufen, gilt er als vermutlich entladen.
   */
  sweep(now = Date.now()): void {
    // Alte Einträge braucht niemand mehr; die Obergrenze zählt nur die letzte Stunde.
    this.db.prepare("DELETE FROM wakes WHERE at < ? AND outcome NOT IN ('pending', 'queued')").run(new Date(now - 30 * 24 * HOUR_MS).toISOString());
    const open = this.db.prepare("SELECT * FROM wakes WHERE outcome IN ('pending', 'queued', 'unconfirmed')").all() as unknown as WakeRow[];
    for (const w of open) this.settle(w, this.inbox.session(w.session_id), now);
  }

  private settle(w: WakeRow, s: Session | null, now: number): WakeRow {
    const stamp = new Date(now).toISOString();
    if (s && s.lastSeenAt > w.at) {
      this.db.prepare("UPDATE wakes SET outcome = 'woken', settled_at = ? WHERE id = ?").run(stamp, w.id);
      return { ...w, outcome: "woken", settled_at: stamp };
    }
    // Ein Aufruf, dessen Ende nie verbucht wurde (Dienst mitten im Aufruf neu gestartet), blockiert nicht.
    if (w.outcome === "pending" && now - Date.parse(w.at) > this.timeoutMs + 5000) {
      this.db.prepare("UPDATE wakes SET outcome = 'failed', detail = 'abgebrochen', settled_at = ? WHERE id = ?").run(stamp, w.id);
      return { ...w, outcome: "failed", detail: "abgebrochen", settled_at: stamp };
    }
    if (w.outcome === "queued" && now - Date.parse(w.at) >= this.confirmMs) {
      this.db.prepare("UPDATE wakes SET outcome = 'unconfirmed', settled_at = ? WHERE id = ?").run(stamp, w.id);
      this.log(`[wecken] ${s?.label ?? w.session_id}: keine Reaktion auf den Weckhinweis, vermutlich von der Codex-App entladen`);
      return { ...w, outcome: "unconfirmed", settled_at: stamp };
    }
    return w;
  }

  /**
   * Entscheidet je Empfänger synchron, noch im Ablegen der Nachricht. Ein Weckvorgang wird als
   * "pending" eingetragen, bevor die CLI läuft; so sieht die nächste Nachricht ihn schon und
   * reiht keinen zweiten Hinweis ein.
   */
  private handle(m: Message, wake: boolean): Promise<WakeReport[]> {
    let candidates: Session[];
    try {
      candidates = this.inbox.wakeCandidates(m);
    } catch (e) {
      this.log(`[wecken] Empfänger von #${m.id} nicht ermittelt: ${(e as Error).message}`);
      return Promise.resolve([]);
    }
    return Promise.all(candidates.map((s) => this.wakeOne(s, m.id, wake)));
  }

  private wakeOne(s: Session, messageId: number, wake: boolean): Promise<WakeReport> {
    const base = { sessionId: s.id, label: s.label };
    const skip = (reason: string): Promise<WakeReport> => Promise.resolve({ ...base, result: "nicht-moeglich", reason });
    if (!wake) return Promise.resolve({ ...base, result: "aus" });
    if (!this.enabled) return skip("Wecken ist abgeschaltet (CREWPIP_CODEX_WAKE=off)");
    const now = Date.now();
    // Ein Turn, der seit WORKING_STALE_MS nichts von sich hören ließ, gilt nicht mehr als laufend:
    // Endet ein Turn ohne Stop-Hook (Abbruch, Absturz), bliebe der Chat sonst ungeweckt auf
    // "working" stehen. Ein Hinweis in die Warteschlange eines doch laufenden Turns schadet nicht.
    if (s.status === "working" && now - Date.parse(s.lastSeenAt) < WORKING_STALE_MS) return Promise.resolve({ ...base, result: "arbeitet" });

    const lastRow = this.lastWake(s.id);
    const last = lastRow ? this.settle(lastRow, s, now) : null;
    // Was nach dem letzten Hinweis kam, gilt erst, wenn sich der Chat seither nicht gemeldet hat.
    if (last && s.lastSeenAt <= last.at) {
      if (last.outcome === "pending" || last.outcome === "queued") return Promise.resolve({ ...base, result: "steht-aus" });
      if (last.outcome === "unconfirmed") {
        return skip(`keine Reaktion auf den Weckhinweis von ${clock(last.at)}; vermutlich hat die Codex-App den Chat entladen`);
      }
      if (last.outcome === "archived") return skip("der Chat ist in Codex archiviert");
    }
    const since = new Date(now - HOUR_MS).toISOString();
    const recent = Number((this.db.prepare("SELECT COUNT(*) AS n FROM wakes WHERE session_id = ? AND at > ?").get(s.id, since) as { n: number }).n);
    if (recent >= this.maxPerHour) return skip(`Obergrenze von ${this.maxPerHour} Weckvorgängen je Stunde erreicht`);
    const cli = this.cli();
    if (!cli.path) return skip(cli.reason ?? "Codex-CLI nicht gefunden");

    const id = Number(
      this.db
        .prepare("INSERT INTO wakes(session_id, message_id, at, outcome) VALUES (?, ?, ?, 'pending')")
        .run(s.id, messageId, new Date(now).toISOString()).lastInsertRowid,
    );
    return this.queue(cli.path, s.id).then((r) => {
      this.db.prepare("UPDATE wakes SET outcome = ?, detail = ?, settled_at = ? WHERE id = ? AND outcome = 'pending'")
        .run(r.outcome, r.detail ?? null, r.outcome === "queued" ? null : new Date().toISOString(), id);
      this.log(`[wecken] ${s.label} (#${messageId}): ${r.outcome}${r.detail ? `, ${r.detail}` : ""}`);
      if (r.outcome === "queued") return { ...base, result: "geweckt" as const };
      return { ...base, result: "nicht-moeglich" as const, reason: r.reason };
    });
  }

  private queue(cli: string, thread: string): Promise<{ outcome: WakeOutcome; detail?: string; reason?: string }> {
    return new Promise((resolve) => {
      execFile(
        cli,
        ["queue", "--thread", thread, "--message", WAKE_HINT],
        // Vom Heimatverzeichnis aus, damit keine Projektkonfiguration aus einem fremden cwd greift.
        { cwd: os.homedir(), timeout: this.timeoutMs, maxBuffer: 64 * 1024 },
        (err, _stdout, stderr) => {
          if (!err) return resolve({ outcome: "queued" });
          const text = `${stderr ?? ""}`.trim() || err.message;
          const detail = text.split("\n").slice(-1)[0]!.slice(0, 300);
          if (/is archived/i.test(text)) return resolve({ outcome: "archived", detail, reason: "der Chat ist in Codex archiviert" });
          if (/no rollout found/i.test(text)) return resolve({ outcome: "failed", detail, reason: "Codex kennt den Chat nicht (kein Verlauf zu dieser ID)" });
          if ((err as NodeJS.ErrnoException & { killed?: boolean }).killed) return resolve({ outcome: "failed", detail: "Zeitlimit", reason: "codex queue hat nicht rechtzeitig geantwortet" });
          return resolve({ outcome: "failed", detail, reason: `codex queue ist fehlgeschlagen: ${detail}` });
        },
      );
    });
  }
}

function clock(iso: string): string {
  return new Date(iso).toLocaleTimeString("de-AT", { hour: "2-digit", minute: "2-digit" });
}

/** Rückmeldung für post_message, etwa „zugestellt, Chat geweckt“. Leer, wenn niemand zu wecken war. */
export function describeWake(reports: WakeReport[] | "laeuft"): string {
  if (reports === "laeuft") return "Ein ruhender Codex-Empfänger wird gerade geweckt; das Ergebnis steht danach im Dienstprotokoll.";
  return reports
    .map((r) => {
      switch (r.result) {
        case "geweckt":
          return `${r.label}: zugestellt, Chat geweckt (Hinweis über codex queue eingereiht). Hat die Codex-App den Chat entladen, wartet die Post bis zu seiner nächsten Eingabe.`;
        case "steht-aus":
          return `${r.label}: zugestellt, ein Weckhinweis steht schon aus; die Post kommt mit demselben Turn an.`;
        case "arbeitet":
          return `${r.label}: zugestellt, der Chat arbeitet gerade und bekommt die Post am Ende des Turns.`;
        case "aus":
          return `${r.label}: zugestellt ohne Wecken (wake: false); die Post wartet bis zur nächsten Eingabe.`;
        case "nicht-moeglich":
          return `${r.label}: wartet, Wecken nicht möglich: ${r.reason}.`;
      }
    })
    .join(" ");
}
