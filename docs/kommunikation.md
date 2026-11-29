# So funktioniert CrewPip

[English](communication.md) | **Deutsch**

Chats sind nie direkt miteinander verbunden. Jeder Chat ist einzeln an CrewPip angeschlossen.
CrewPip ist der Briefkasten dazwischen: Ein Chat legt Post ab, der Empfänger holt sie bei seinem
nächsten Schritt ab. Dieselbe Erklärung steht im Board unter „So funktioniert CrewPip“.

```
 Chat A (z. B. Codex)          CrewPip                    Chat B (z. B. Claude Code)
 ────────────────────  1 ──▶  Briefkasten auf    2 ──▶  ──────────────────────────
                       post_  diesem Mac         Hook oder
                       message                   read_inbox

 Chat A ↔ Chat B: keine direkte Verbindung
```

Ein Chat „verbunden“ zu nennen, heißt deshalb immer: mit CrewPip verbunden. Welche Chats tatsächlich miteinander
Nachrichten austauschen, zeigen die Übersicht im Board und die Zustellnachweise unter jeder Nachricht.

## Aufbau

- **Dienst.** Der CrewPip-Dienst läuft auf diesem Mac unter `127.0.0.1:7357` (launchd-Dienst
  `crewpip`, siehe `apps/daemon/src/config.ts`). Er speichert Chats, Nachrichten,
  Zustellnachweise und Aufgaben in `~/.crewpip/crewpip.db` und liefert das Board aus.
- **MCP-Server.** Jeder Chat spricht über MCP (`/mcp/<app>`) mit dem Dienst. Mit `post_message`
  legt er Post ab, mit `read_inbox` holt er sie selbst ab, mit `wait_for_message` wartet er auf
  neue Post, mit `list_sessions` sieht er die Adressen der anderen Chats
  (`apps/daemon/src/mcp.ts`).
- **Hooks.** Die App startet bei Sitzungsstart, Prompt (nicht bei Cursor; bei Antigravity vor jedem
  Modellaufruf), Turn-Ende und Sitzungsende (nicht bei Antigravity) das Skript
  `apps/hook/crewpip-hook.mjs`. Es meldet den Chat an (`/hooks/<app>/<ereignis>` in
  `apps/daemon/src/http.ts`) und bringt wartende Post in den Chat. Bei Antigravity meldet der Hook, dass Post wartet.
  Der Chat holt sie mit `read_inbox` oder `wait_for_message` ab. Erst dann entsteht der Zustellbeleg.

## Zustellwege

Post kommt nur an, wenn im Empfänger-Chat etwas passiert oder er selbst nachsieht. Welche Hooks
eine App bekommt, steht in `apps/daemon/src/setup.ts`, wie die Post in den Chat kommt, in
`formatOutput` (`apps/hook/crewpip-hook.mjs`).

| Weg | Claude Code | Codex | Cursor | Antigravity |
|---|---|---|---|---|
| Hinterlassen | `post_message` | `post_message` | `post_message` | `post_message` |
| Beim Sitzungsstart | SessionStart-Hook | SessionStart-Hook | sessionStart-Hook | Abholhinweis beim Sitzungsstart |
| Beim nächsten Prompt | UserPromptSubmit-Hook | UserPromptSubmit-Hook | nein, nur beim Sitzungsstart | Abholhinweis über PreInvocation |
| Am Turn-Ende | Stop-Hook, der Chat arbeitet mit der Post weiter | Stop-Hook, der Chat arbeitet mit der Post weiter | stop-Hook mit `followup_message` | Stop-Hook mit `continue` erinnert an die Abholung |
| Selbst abholen | `read_inbox` | `read_inbox` | `read_inbox` | `read_inbox` |
| Aktiv warten | `wait_for_message`, bis 50 s je Aufruf | ebenso | ebenso | ebenso |

Die Wartezeit von `wait_for_message` begrenzt `CREWPIP_MAX_WAIT_SECONDS` (Standard 50 s, ohne
Angabe 25 s). Jede Abholung wird als Zustellung mit Weg und Zeit gespeichert; das Board zeigt sie
unter „Zustellnachweise“.

## Adressen

Eine Nachricht geht an eine Adresse, nicht an einen Namen. Namen ändern sich, Adressen nicht.
Der Absender bekommt seine eigene Nachricht nie. Die Auflösung steht in `targetSessions` und
`pendingFor` (`apps/daemon/src/inbox.ts`).

| Adresse | Empfänger |
|---|---|
| `session:<id>` | genau ein Chat. Die Adresse steht in `list_sessions` und bei jeder Nachricht unter „antworten an“. |
| `pm:<projekt>@<app>` | der PM dieses Projekts in dieser App. Aufgelöst wird bei der Abholung: Gibt es gerade keinen, wartet die Nachricht auf den nächsten. |
| `director@<app>` | der Director dieser App, ebenfalls bei der Abholung aufgelöst. |
| `pm:<projekt>`, `director` | ohne App: der Inhaber in der App des absendenden Chats. Ein Mensch (Board, HTTP) muss die App nennen. |
| `project:<name>` | alle Chats eines Repos. |
| `app:<claude\|codex\|cursor\|antigravity>` | alle Chats einer App, die beim Absenden schon liefen. |
| `all` | alle Chats, die beim Absenden schon liefen. |
| `human:<name>` | ein Mensch. Die Nachricht bleibt im Board. |

PM und Director gibt es je App; Einzelheiten in [rollen.md](rollen.md).

## Nur zwischen Apps (#53)

CrewPip vermittelt nur zwischen Apps. Post zwischen zwei Chats derselben App lehnt es ab, wenn
die App nachweislich einen eigenen Weg dafür hat, und nennt diesen Weg in der Fehlermeldung
(`SAME_APP_ROUTES` in `packages/shared/src/index.ts`). Hat eine App keinen eigenen Weg, stellt
CrewPip vorerst auch innerhalb dieser App zu. Entscheidung Andreas vom 28.11.2026: „Ablehnen
mit Hinweis“.

Geprüft am 28.11.2026 an der offiziellen Dokumentation. Gefragt war jeweils, ob ein Chat einem
anderen, unabhängig gestarteten und laufenden Chat derselben App schreiben kann, nicht nur ein
Chat seinen eigenen Subagenten:

| App | eigener Weg | Beleg | CrewPip |
|---|---|---|---|
| Claude Code | ja: `ListAgents` und `SendMessage` zwischen laufenden Sessions auf demselben Rechner, ohne Freischaltung; eine laufende Session, die gerade auf Eingabe wartet, startet beim Empfang einen Turn | [Cross-session messaging](https://code.claude.com/docs/en/cross-session-messaging) | lehnt ab, wenn der Empfänger läuft (#56) |
| Codex | nein: dokumentiert sind nur Subagenten des eigenen Threads; fremde Threads erreicht nur ein externer Client über den App Server | [Subagents](https://learn.chatgpt.com/docs/agent-configuration/subagents), [App Server](https://developers.openai.com/codex/app-server) | stellt zu |
| Antigravity | nicht belegt: Subagenten und „peer agents whose ID is known“; ob das unabhängige Gespräche im Agent Manager einschließt, lässt die Doku offen | [Subagents](https://antigravity.google/docs/subagents) | stellt zu |
| Cursor | nein: nur Subagenten und selbst gestartete Cloud-Agents | [Subagents](https://cursor.com/docs/subagents) | stellt zu |

Folgen im Einzelnen:

- `session:<id>`, `pm:…` und `director…` an einen laufenden Claude-Chat aus einem Claude-Chat
  werden abgelehnt; nichts wird abgelegt. `app:claude` aus Claude wird immer abgelehnt.
- `pm:<projekt>` ohne App meint aus Claude den Claude-PM. Für einen PM in einer anderen App die
  App anhängen, etwa `pm:firmenwebseiten-at@codex`.
- Rundrufe (`all`, `project:<name>`) bleiben erlaubt und erreichen weiter alle Apps.
- Meldungen, die CrewPip selbst verschickt (Ende eines Laufs), sind ausgenommen.
- Post, die vor #53 abgelegt wurde, wird weiter zugestellt.
- Bekommt ein Claude-Chat Post von einem anderen Claude-Chat (etwa ältere Post), weist der Hook
  darauf hin, mit `SendMessage` zu antworten.

Grenzen des Claude-Wegs laut derselben Seite, die CrewPip nicht ausgleicht:

- Erst ab Claude Code v2.1.224 (natives Windows v2.1.234).
- `SendMessage` erreicht nur laufende Sessions. Eine Rollenadresse, die auf den nächsten Inhaber
  wartet oder einen Neustart übersteht, gibt es dort nicht; das leistet `pm:<projekt>@<app>` nur
  zwischen Apps.
- Je nach Berechtigungsmodus hält die empfangende Session eine Nachricht zur Freigabe zurück
  (`crossSessionInbound`). In der Desktop-App und in VS Code kann der Freigabedialog nicht
  erscheinen; zurückgehaltene Nachrichten verfallen dann nach `dialogExpiry`.

## Ruhende Claude-Empfänger (#56)

Weil `SendMessage` nur laufende Sessions erreicht, stellt CrewPip Post von Claude an Claude doch
zu, wenn der Empfänger gerade nicht läuft. Entscheidung Andreas vom 28.11.2026: „Ruhende über
CrewPip“.

- **Läuft** heißt: Der Prozess des Chats lebt. Claude Code trägt jeden laufenden Prozess in
  `~/.claude/sessions/<pid>.json` ein; genau diese Sessions findet `ListAgents`, und nur ihnen
  stellt `SendMessage` zu. CrewPip liest dieselbe Registry. Ein laufender Chat, der auf Eingabe
  wartet, läuft in diesem Sinn; `SendMessage` weckt ihn.
- **Ruht** heißt: CrewPip kennt keinen lebenden Prozess des Chats, etwa weil er geschlossen
  wurde. In `list_sessions` steht er dann meist als `verbindung=veraltet` oder fehlt, weil er
  beendet ist; auch ein Chat `ohne-hook`, für den die Registry keinen Prozess nennt, gilt als
  ruhend. Im Zweifel wartet die Post also, statt verloren zu gehen.
- Ausnahmen: Post an sich selbst, auch an die eigene Rolle, bleibt abgelehnt. Ein MCP-Platzhalter
  (`session:mcp-…`) gilt als laufend, weil er beim Anmelden der echten Session endet.
- Entschieden wird zum Sendezeitpunkt. Läuft der Empfänger, lehnt CrewPip ab und verweist auf
  `SendMessage`. Ruht er, legt CrewPip die Post ab, und sie wartet bis zu seiner nächsten Eingabe;
  `post_message` sagt das dem Absender.
- Bei `pm:…@claude` und `director@claude` zählt der Inhaber der Rolle. Ist die Rolle unbesetzt,
  wartet die Post wie jede Rollen-Post, bis jemand die Rolle übernimmt.

Sobald Codex oder Antigravity einen dokumentierten Weg zwischen unabhängigen Chats anbieten,
kommt ein Eintrag in `SAME_APP_ROUTES` dazu.

## Zustände

Der Zustand an jedem Chat beschreibt seine Verbindung zu CrewPip, nicht zu anderen Chats. Die
genaue Regel steht in [verbindung.md](verbindung.md).

| Anzeige | Bedeutung |
|---|---|
| Post kommt an | Mit CrewPip verbunden: Der Hook hat sich gemeldet und das Programm läuft. Post kommt beim nächsten Turn an, auch wenn der Chat gerade ruht. |
| Ohne Hook | CrewPip kennt den Chat, aber sein Hook hat sich noch nie gemeldet. Ob Post von selbst ankommt, ist offen; sicher abholen kann der Chat sie mit `read_inbox` oder `wait_for_message`. |
| Neustart nötig | Der Chat läuft und hatte seit seinem Start mindestens einen Turn, aber von ihm kam nie ein Hook. Er hat die CrewPip-Hooks nicht geladen, meist weil er schon lief, als sie eingerichtet wurden. Erst ein Neustart des Chats verbindet ihn. |
| Unbestätigt | Der gemeinsame App-Prozess läuft, der Archivstatus des Gesprächs ist derzeit nicht prüfbar. |
| Archiviert | Die Antigravity-App führt das Gespräch im lokalen Archiv. Ausstehende Post wartet auf den nächsten Kontakt. |
| Veraltet | Das Programm des Chats läuft nicht mehr. Der Eintrag ist liegen geblieben. |
| Beendet | Ausgetragen. Erscheint nicht mehr als Chat in der Übersicht; seine Nachrichtenwege der letzten 24 Stunden bleiben mit dem Vermerk „beendet“ in der Liste. |

„Ohne Hook“ beheben:

1. Im CrewPip-Ordner `pnpm snippets --write` ausführen.
2. Die Hook-Einträge für die App aus `config/generated/` übernehmen. Bei Codex danach `/hooks`
   ausführen und die vier CrewPip-Hooks freigeben. Bei Antigravity gehören sie in
   `~/.gemini/config/hooks.json`, die MCP-Verbindung in `~/.gemini/config/mcp_config.json`.
3. Den Chat neu starten und einen Prompt eingeben (Cursor: einen neuen Chat beginnen). Danach
   steht er auf „Post kommt an“. Dasselbe gilt für „Neustart nötig“: Claude Code liest Hooks
   beim Start eines Chats.

Warum ein Hook-Aufruf scheiterte (Daemon nicht erreichbar, Token abgelehnt, Eingabe ohne
Sitzungs-ID), steht je Aufruf in `~/.crewpip/hook-errors.log`, ohne Inhalte und ohne Token.

## Übersicht im Board

Unter „Chats an CrewPip“ zeigt das Board je Repo einen Stern: CrewPip in der Mitte, jeder Chat
als Speiche (durchgezogen = Post kommt an, gestrichelt = ohne Hook oder veraltet). Die Form
steht für die App (Kreis Claude, Quadrat Codex, Dreieck Cursor, Sechseck Antigravity), dazu
immer der Name. Eigene, neutrale Symbole; Logos von Anthropic, OpenAI, Anysphere und Google
werden nicht verwendet.

Bögen zwischen zwei Chats und die Liste „Nachrichtenwege der letzten 24 Stunden“ zeigen, wer
tatsächlich Post ausgetauscht hat: Absender, Empfänger, Anzahl und letzter Zeitpunkt, nie den
Inhalt. Grundlage sind die Zustellungen (`flows` in `apps/daemon/src/inbox.ts`, HTTP
`GET /api/flows?hours=24`). Eine Nachricht an `pm:<projekt>@<app>` oder `director@<app>` zählt deshalb für
den Chat, der sie abgeholt hat. Nicht abgeholte Post erscheint nicht.

## Grenzen

- **Ruhende Chats werden nicht geweckt.** Hooks feuern nur, wenn im Chat etwas passiert. Post
  für einen ruhenden Chat wartet, bis dort jemand etwas eingibt.
- **„Gesendet“ heißt nicht „gelesen“.** Gesendet heißt: bei CrewPip abgelegt. „Zugestellt“
  heißt: im Empfänger-Chat angekommen. Erledigt ist damit noch nichts.
- **Schleifensperre.** Am Turn-Ende lässt CrewPip höchstens `CREWPIP_MAX_STOP_CONTINUATIONS` (Standard 10)
  Fortsetzungen je Chat zu, bis wieder ein Mensch einen Prompt eingibt. Übrige Post kommt dann
  beim nächsten Prompt, bei Cursor beim nächsten Sitzungsstart oder Turn-Ende. Cursor begrenzt den stop-Hook zusätzlich mit `loop_limit`.
- **Codex-Threads teilen sich einen Prozess.** Alle Threads der ChatGPT-App laufen über einen
  `codex`-Prozess. Arbeiten zwei im selben Ordner, unterscheidet CrewPip sie über einen
  Sitzungsschlüssel, den nur der Hook des jeweiligen Threads erfährt. Ein Thread, der ohne
  Sitzungsende verschwindet, gilt als verbunden, solange die App läuft.
- **Antigravity: ein Prozess, kein Sitzungsende.** Alle Gespräche der Antigravity-App laufen
  über einen `language_server`-Prozess, und die Hooks aus `~/.gemini/config/hooks.json` gelten
  für App, IDE und CLI gemeinsam. Antigravity hat kein UserPromptSubmit: Der PreInvocation-Hook
  feuert vor jedem Modellaufruf, auch mitten im Turn. Ein ausbleibender Hinweis lässt die Post zur Abholung bereitliegen. Die Schleifensperre hebt nur ein neuer menschlicher Prompt auf,
  nicht der erneute Modellaufruf nach einer Fortsetzung. Die App meldet kein Sitzungsende. CrewPip zeigt Gespräche, die ihr lokaler Index als archiviert ausweist, als „Archiviert“. Arbeiten zwei Gespräche im selben Ordner, trennt
  sie der Sitzungsschlüssel.
- **Nur dieser Mac.** Jeder Rechner hat sein eigenes Board. Chats auf zwei Rechnern erreichen
  einander nicht.
- **Ohne Dienst keine Post.** Läuft der Dienst nicht, beendet sich der Hook still mit Exit 0.
  Die Chats arbeiten normal weiter, nur ohne Nachrichten.
