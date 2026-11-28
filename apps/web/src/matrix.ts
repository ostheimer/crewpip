import type { AppKind, ConnectionState, Project, Session } from "@crewpip/shared";

/** Feste Reihenfolge der Spalten; es erscheinen nur Apps, die auf diesem Mac vorkommen. */
export const APP_ORDER: AppKind[] = ["claude", "codex", "cursor", "antigravity", "other"];

const STATE_ORDER: Record<ConnectionState, number> = { connected: 0, "no-hook": 1, "restart-needed": 2, stale: 3, archived: 4, unconfirmed: 5, ended: 6 };

export interface MatrixRow {
  id: string;
  name: string;
  /** Chats je App, die besten zuerst (verbunden, dann ohne Hook, dann veraltet, jüngster Kontakt zuerst). */
  cells: Partial<Record<AppKind, Session[]>>;
  sessions: Session[];
  /** PM je App (#53), in der Reihenfolge von APP_ORDER. */
  pms: Session[];
  /** Director je App (#53): der Director dieser Zeile, sonst der dieser App. Beendete Chats zählen nicht. */
  directors: Session[];
  connected: number;
  /** PM oder Director dieser Zeile sind „Ohne Hook“: Post erreicht sie nicht von selbst. */
  alert: boolean;
  /** Chats, die per Namen PM oder Director beanspruchen, die Rolle aber nicht haben (#28). */
  conflicts: Session[];
}

export interface Matrix {
  apps: AppKind[];
  rows: MatrixRow[];
  /** Repos ohne lebenden Chat. */
  withoutChat: Project[];
}

const byQuality = (a: Session, b: Session) => STATE_ORDER[a.connection] - STATE_ORDER[b.connection] || b.lastSeenAt.localeCompare(a.lastSeenAt);

/**
 * Matrix Repo × App aus den Chats. Reine Ableitung: Namen, Rollen und Zustände kommen unverändert
 * aus der Session (Feld `name`, `role`, `connection`); hier wird nichts neu berechnet oder umbenannt.
 */
export function buildMatrix(sessions: Session[], projects: Project[], projectId: string | null): Matrix {
  const live = sessions.filter(s => s.connection !== "ended");
  const byApp = (a: Session, b: Session) => APP_ORDER.indexOf(a.app) - APP_ORDER.indexOf(b.app);
  /** Je App der erste Inhaber in der gegebenen Reihenfolge. */
  const perApp = (list: Session[]) => list.filter((s, i) => list.findIndex(o => o.app === s.app) === i).sort(byApp);
  const directors = perApp(live.filter(s => s.role === "director").sort(byQuality));
  const projectNames = new Map(projects.map(p => [p.id, p.name]));
  const groups = new Map<string, { name: string; sessions: Session[] }>();
  for (const s of live) {
    if (projectId && s.projectId !== projectId) continue;
    const g = groups.get(s.projectId) ?? { name: projectNames.get(s.projectId) ?? s.project, sessions: [] };
    g.sessions.push(s);
    groups.set(s.projectId, g);
  }
  const rows: MatrixRow[] = [...groups.entries()].map(([id, g]) => {
    const sorted = [...g.sessions].sort(byQuality);
    const cells: MatrixRow["cells"] = {};
    for (const s of sorted) (cells[s.app] ??= []).push(s);
    const pms = perApp(sorted.filter(s => s.role === "pm"));
    // Ein Director gilt für alle Repos seiner App. Gezeigt wird je App der Director dieser Zeile,
    // sonst der dieser App; hervorgehoben wird nur, wenn ein PM oder ein Director dieser Zeile ohne Hook ist.
    const localDirectors = sorted.filter(s => s.role === "director");
    return {
      id, name: g.name, cells, sessions: sorted, pms, directors: perApp([...localDirectors, ...directors]),
      connected: sorted.filter(s => s.connection === "connected").length,
      alert: [...pms, ...localDirectors].some(h => h.connection === "no-hook" || h.connection === "restart-needed"),
      conflicts: sorted.filter(s => s.roleConflict),
    };
  }).sort((a, b) => a.name.localeCompare(b.name));
  const present = new Set(rows.flatMap(r => r.sessions.map(s => s.app)));
  return {
    apps: APP_ORDER.filter(a => present.has(a)),
    rows,
    withoutChat: projects.filter(p => !groups.has(p.id) && (!projectId || p.id === projectId)),
  };
}
