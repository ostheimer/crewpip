import fs from "node:fs/promises";

/**
 * Gesundheitsprüfung des Dienstes (#68).
 *
 * Am 08.12.2026 kam im Dienst stundenlang kein Ergebnis eines asynchronen Dateizugriffs mehr an.
 * Die Ereignisschleife lief weiter: Startseite, Hooks und das alte /api/health antworteten,
 * statische Board-Dateien hingen. Eine Stapelaufnahme zeigte alle libuv-Worker untätig und die
 * Schleife wartend. Das passt zu einer verlorenen Weckmeldung des Threadpools: libuv weckt die
 * Schleife nur, solange sein „pending“-Merker frei ist; bleibt er nach einem Verlust gesetzt,
 * kommt kein Ergebnis mehr an. Warum die Meldung verloren ging, ließ sich nicht belegen.
 *
 * Deshalb prüft der Dienst den Weg selbst: einen echten asynchronen Dateizugriff mit Frist.
 * Kommt er nicht zurück, meldet /api/health den Zustand, und der Wächter beendet den Prozess,
 * damit launchd ihn neu startet. Ein Neustart hat den Zustand am 08.12. behoben.
 */
export interface HealthCheck {
  ok: boolean;
  /** Dauer in Millisekunden; bei einer überschrittenen Frist die Frist selbst. */
  ms: number;
  error?: string;
  /** Auskunft ohne Störung, etwa wenn das Prüfziel fehlt. */
  note?: string;
}

/**
 * Asynchroner Dateizugriff über den Threadpool, mit Frist. Geprüft wird, ob überhaupt ein
 * Ergebnis zurückkommt: Auch ein Fehler wie ENOENT beweist, dass der Weg funktioniert. Nur eine
 * überschrittene Frist ist eine Störung; sonst würde ein fehlender Ordner einen Neustart auslösen.
 */
export function checkFiles(target: string, timeoutMs: number): Promise<HealthCheck> {
  const t0 = performance.now();
  return new Promise<HealthCheck>((resolve) => {
    const timer = setTimeout(
      () => resolve({ ok: false, ms: timeoutMs, error: `Dateizugriff kam nach ${timeoutMs} ms nicht zurück` }),
      timeoutMs,
    );
    fs.stat(target).then(
      () => {
        clearTimeout(timer);
        resolve({ ok: true, ms: Math.round(performance.now() - t0) });
      },
      (e: Error) => {
        clearTimeout(timer);
        resolve({ ok: true, ms: Math.round(performance.now() - t0), note: `Prüfziel nicht lesbar: ${e.message}` });
      },
    );
  });
}

/** Lesender Zugriff auf die Datenbank. Synchron; eine Sperre meldet SQLite sofort als Fehler. */
export function checkDatabase(ping: () => unknown): HealthCheck {
  const t0 = performance.now();
  try {
    ping();
    return { ok: true, ms: Math.round(performance.now() - t0) };
  } catch (e) {
    return { ok: false, ms: Math.round(performance.now() - t0), error: `Datenbank: ${(e as Error).message}` };
  }
}

/**
 * Prüft in festem Abstand. Schlägt die Prüfung `failures`-mal hintereinander fehl, ruft der
 * Wächter einmal `onStuck` und hört auf. Läuft noch eine Prüfung, fällt die nächste aus.
 */
export function startWatchdog(o: {
  check: () => Promise<HealthCheck>;
  intervalMs: number;
  failures: number;
  onStuck: (last: HealthCheck) => void;
  log: (line: string) => void;
}): { stop(): void } {
  let misses = 0;
  let running = false;
  let stopped = false;
  const timer = setInterval(() => {
    if (running || stopped) return;
    running = true;
    void o.check().catch((e: Error): HealthCheck => ({ ok: false, ms: 0, error: `Prüfung fehlgeschlagen: ${e.message}` })).then((c) => {
      running = false;
      if (stopped) return;
      if (c.ok) {
        if (misses) o.log(`[wächter] Dateizugriffe wieder in Ordnung (${c.ms} ms)`);
        misses = 0;
        return;
      }
      misses++;
      o.log(`[wächter] Prüfung ${misses}/${o.failures} fehlgeschlagen: ${c.error ?? "unbekannt"}`);
      if (misses >= o.failures) {
        stopped = true;
        clearInterval(timer);
        o.onStuck(c);
      }
    });
  }, o.intervalMs);
  timer.unref();
  return {
    stop() {
      stopped = true;
      clearInterval(timer);
    },
  };
}
