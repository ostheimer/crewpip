# Wann ein Chat als verbunden gilt

Das Dashboard zeigt unter „Chats an CrewPip“ je Repo jeden eingetragenen Chat mit einem von
fünf Zuständen. Die Regel steht in `connectionOf` (`apps/daemon/src/inbox.ts`) und ist in
`apps/daemon/test/connection.test.ts` getestet. Das MCP-Werkzeug `list_sessions` nennt
denselben Zustand als `verbindung=…`.

| Zustand | Bedingung | Bedeutung |
| --- | --- | --- |
| Post kommt an (`connected`) | nicht ausgetragen, der Hook hat sich mindestens einmal gemeldet, der Agent-Prozess läuft | Post kommt beim nächsten Turn an, auch wenn der Chat gerade ruht. |
| Ohne Hook (`no-hook`) | eingetragen, aber nie über den Hook gemeldet (nur Claude-Registry oder nur MCP-Aufruf) | CrewPip kennt den Chat, aber ob Post von selbst ankommt, ist offen. Meldet sich der Hook auch nach dem nächsten Turn nicht, Chat neu starten oder Einrichtung prüfen. |
| Neustart nötig (`restart-needed`) | Claude: der Prozess läuft, hat seit seinem Start mindestens einen Turn beendet (Registry `status` = `idle`, letzte Statusänderung mindestens 10 s nach dem Start und mindestens 10 s her), aber kein Hook kam aus diesem Prozess | Der Chat hat die CrewPip-Hooks nicht geladen. Nur ein Neustart des Chats hilft (siehe unten). |
| Veraltet (`stale`) | der Agent-Prozess läuft nicht mehr, der Eintrag ist aber offen | Liegen gebliebener Eintrag. Der Dienst trägt ihn nach fünf Minuten ohne Kontakt aus (#69). |
| Beendet (`ended`) | ausgetragen (SessionEnd, Claude-Registry, Platzhalter abgelöst, von Hand oder vom Dienst, siehe „Austragen ohne lebenden Prozess“) | erscheint nicht in der Übersicht. Verlauf und Post bleiben; meldet sich der Chat zurück, ist er wieder da und bekommt wartende Post. |

## Signale

- **Hook gemeldet:** Bei jedem Hook-Aufruf ermittelt der Daemon die Prozesskette über dem Hook
  und speichert sie (`proc_chain`), solange keine lebende bekannt ist. Eine gespeicherte Kette
  gibt es nur über den Hook-Weg.
- **Hook aus dem laufenden Prozess:** Bei Claude zählt die Kette nur, wenn sie die PID aus der
  Registry enthält. Die Desktop-App setzt eine Session nach einem Neustart mit derselben ID in
  einem neuen Prozess fort; eine Kette des alten Prozesses belegt dann keine Verbindung mehr,
  und der nächste Hook ermittelt sie neu.
- **Turn ohne Hook:** Die Registry nennt je Prozess `status` (`busy` im Turn, sonst `idle`) und
  `statusUpdatedAt`. Ein geladener Stop-Hook meldet sich am Ende jedes Turns; ist ein Turn seit
  mindestens 10 s vorbei und kam trotzdem nie ein Hook aus dem Prozess, hat er die Hooks nicht
  geladen. Fehlen die Felder
  (ältere Claude-Version), bleibt es bei „Ohne Hook“.
- **Prozess lebt:** Für Claude Code die PID aus der Registry `~/.claude/sessions`, sonst der
  Agent an der Spitze der Prozesskette (bei Codex der gemeinsame `codex`-Prozess der
  ChatGPT-App). Geprüft mit `kill(pid, 0)`.
- **Letzter Kontakt:** `last_seen_at`, gesetzt bei jedem Hook- und MCP-Kontakt. Er wird
  angezeigt und entscheidet nur bei Chats ohne bekannten Prozess über das Austragen.

## Warum kein Zeitfenster

Ein ruhender Chat darf nicht als getrennt erscheinen. Am Stand vom 19.11.2026 hatten offene,
erreichbare Chats ihren letzten Kontakt teils über einen Tag zurück; ein Zeitfenster hätte
sie fälschlich getrennt gezeigt. Beendete Chats tragen Claude (Registry) und Codex (Hook
`SessionEnd`) bereits selbst aus, und alle Codex-Threads teilen sich einen Prozess. Der
Prozesszustand ist deshalb das tragfähigere Signal.

Grenze: Ein Codex-Thread, der ohne `SessionEnd` verschwindet, bleibt verbunden, solange die
ChatGPT-App läuft. Der letzte Kontakt steht deshalb an jedem Chat dabei.

## Austragen ohne lebenden Prozess (#69)

Der Dienst prüft einmal pro Minute alle offenen Chats (`Inbox.endStale`) und trägt aus:

- Chats, deren bekannter Prozess nicht mehr läuft (der Zustand „Veraltet“) und die seit fünf
  Minuten keinen Kontakt hatten. Die Frist deckt einen Chat ab, der gerade in einem neuen Prozess
  zurückkehrt und dessen neue Prozesskette der Hook noch ermittelt; jeder Hook frischt den
  letzten Kontakt auf;
- Chats ohne bekannten Prozess (weder Registry-PID noch Prozesskette), die seit 24 Stunden
  keinen Hook- oder MCP-Kontakt hatten.

Ein Chat mit lebendem Prozess bleibt offen, gleich wie lange er ruht. Ausgetragen heißt beendet,
nicht gelöscht. Anlass: Kurzlebige Sitzungen, etwa automatische Prüfläufe, schicken oft kein
`SessionEnd`. Am 09.12.2026 standen so rund 240 längst verschwundene Codex-Sitzungen als offen
in der Datenbank und machten jede Auswertung der offenen Chats teurer.

### Kurzläufe gar nicht erst anmelden

Wer automatisch viele kurze Sitzungen startet (Prüfläufe, Skripte mit `codex exec` oder
`claude -p`), setzt für diese Läufe `CREWPIP_HOOK_OFF=1`. Der Hook liest dann nur seine Eingabe,
meldet nichts an den Dienst, schreibt nichts ins Fehlerprotokoll und endet still. Solche
Sitzungen bekommen keine Post. Codex-Läufe erscheinen dann gar nicht in CrewPip. Claude-Läufe
sieht der Dienst weiterhin kurz über die Session-Registry von Claude Code (`~/.claude/sessions`)
und trägt sie aus, sobald ihr Prozess endet; das kostet nur einen kurzen Abgleich. `0`, `false`, `no` oder ein leerer
Wert schalten den Hook nicht ab. Die Variable muss in der Umgebung des gestarteten Programms
stehen, zum Beispiel:

```sh
CREWPIP_HOOK_OFF=1 codex exec "…"
```

Das MCP-Werkzeug `crewpip` bleibt davon unberührt; ein Kurzlauf, der es nicht braucht, lässt es
in seiner eigenen Einrichtung weg.

Das Dashboard holt die Sitzungen zusätzlich alle 30 Sekunden neu, weil das Ende eines
Prozesses kein Ereignis auslöst.

## Warum ein Neustart nötig sein kann (#21)

Claude Code liest die Hook-Liste beim Start eines Chat-Prozesses. Ändert sich
`~/.claude/settings.json` später, übernehmen laufende Prozesse das nicht verlässlich. Belegt am
19./20.11.2026: Die CrewPip-Hooks kamen am 19.11. gegen 13:55 UTC in die Einstellungen (die
Sicherung der Einrichtung von 14:18 Ortszeit hat noch keinen `hooks`-Block). In den
Transkripten zeigt die Stop-Hook-Zusammenfassung (`stop_hook_summary`) vorher bei allen Chats
5 Hooks, danach bei neu gestarteten 6. Von 21 Chats, die schon liefen, hatten 11 den
CrewPip-Hook später (einige erst nach einem Neustart ihres Prozesses), 10 nie, darunter Director, PM CMM und PM firmenwebseiten.at. Diese Chats
hatten Turns, aber CrewPip hat nie einen Hook-Aufruf von ihnen bekommen. Erst ein neuer Prozess
(Chat schließen und wieder öffnen) lädt die Hooks.

CrewPip kann einem laufenden Prozess keine Hooks nachreichen. Das Dashboard zeigt solche Chats
deshalb als „Neustart nötig“.

Grenzen der Erkennung: Ein Hook, der ankommt, verhindert „Neustart nötig“ für den laufenden
Prozess auch dann, wenn sich seine Prozesskette nicht ermitteln ließ; diese Merkung lebt nur im
Speicher des Daemons. Ob Claude Code den Registry-Status auch bei lokalen Befehlen ohne Stop-Hook
(etwa `/compact`) wechselt, ist nicht geprüft; ein solcher Wechsel allein könnte einen Chat
fälschlich als „Neustart nötig“ zeigen, bis der nächste Turn einen Hook schickt.

## Verbindung und Rollen je App (#53)

Der Verbindungszustand gilt je Chat, unabhängig von seiner Rolle. Weil PM und Director je App
geführt werden, hebt die Übersicht eine Projektzeile hervor, sobald einer ihrer PMs oder
Directors, gleich in welcher App, „Ohne Hook“ oder „Neustart nötig“ ist. Post an
`pm:<projekt>@<app>` oder `director@<app>` erreicht nur den Inhaber in dieser App; ist er nicht
verbunden, wartet sie, statt an den Inhaber einer anderen App zu gehen. Innerhalb von Claude
Code läuft Post nicht über CrewPip, sondern über `SendMessage` (`docs/kommunikation.md`). Der
Hook bleibt trotzdem nötig: Er stellt Post aus anderen Apps zu.

## Fehlgeschlagene Hook-Aufrufe

Das Hook-Skript schreibt jeden fehlgeschlagenen Aufruf als eine Zeile nach
`~/.crewpip/hook-errors.log` (änderbar über `CREWPIP_HOOK_ERROR_LOG`): Zeit, App, Ereignis,
Sitzungs-ID, Verzeichnis und Grund (z. B. `fetch failed (ECONNREFUSED)`, `Daemon antwortete 401`,
`Zeitlimit überschritten`, `Eingabe ohne Sitzungs-ID`). Prompts, Antworten und das Token stehen
nie darin. Ab 256 KB wird die Datei nach `hook-errors.log.1` verschoben. Der Daemon protokolliert
zusätzlich in `~/.crewpip/daemon.log`, wenn er einen Hook-Aufruf wegen fehlendem oder falschem
Token ablehnt oder ihn ohne Sitzungs-ID oder Verzeichnis verwirft.
