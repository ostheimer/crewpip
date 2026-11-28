# Rollen: Director, PM, Worker

Optionale Arbeitsaufteilung für mehrere Projekte. Die Rollen sind nicht an eine bestimmte
Person, App, Modellwahl oder Organisation gebunden.

- **Mensch:** legt Ziele, Budget und Freigabegrenzen fest.
- **Director:** ein koordinierender Chat je App für Prioritäten über Projekte hinweg.
  Die Adresse `director@<app>` erreicht ihn aus anderen Apps.
- **PM:** ein Chat je aktivem Projekt und App. Kennt Aufgaben, PRs, CI, Deployments und Blocker;
  koordiniert Worker und berichtet kurz an den Director.
- **Worker:** bearbeitet einen klaren Auftrag, gegebenenfalls im eigenen Worktree,
  prüft das Ergebnis und berichtet an den zuständigen PM.

## Rollen je App

Seit #53 (Entscheidung Andreas vom 28.11.2026) hat jedes Projekt in jeder App einen eigenen PM,
also etwa einen in Claude und einen in Codex, und jede App einen eigenen Director. CrewPip
vermittelt nur zwischen Apps; innerhalb einer App erledigt das die App selbst
(`docs/kommunikation.md`). Das ersetzt den einen PM je Projekt über alle Apps (#28) und den
Claude-Vorrang (#48, #51).

| Adresse | erreicht |
|---|---|
| `pm:<projekt>@<app>` | den PM dieses Projekts in dieser App, etwa `pm:firmenwebseiten-at@codex` |
| `director@<app>` | den Director dieser App |
| `pm:<projekt>`, `director` | den Inhaber in der App des absendenden Chats |

Ein Mensch, der über das Dashboard oder HTTP schreibt, wählt die App ausdrücklich; ohne App
lehnt CrewPip ab. Exklusiv ist eine Rolle je Projekt und App, beim Director je App.

## Rolle vergeben und wechseln

CrewPip leitet die Rolle aus dem wirksamen Anzeigenamen ab („PM …“, „Director“, „Worker …“),
gleich woher der Name stammt: `/rename` in Claude Code, Titel in Codex oder Claude Desktop, Name
vom Hook (Antigravity). Die Rolle gilt in der App des Chats. Ausgewertet wird bei der Anmeldung
und bei jeder Namensänderung. Für den Director muss der vollständige Titel `Director` lauten,
für den PM `PM <projekt>` (ein Wort, optional mit Zusatz in Klammern, etwa `PM CMM (Mac Studio)`).
Gewöhnliche Aufgabentitel wie „PM-Rolle prüfen“ oder „Director-Anweisungen einholen“
beanspruchen keine Rolle; sie kommt dann nur per `set_role` oder Dashboard. Groß- und
Kleinschreibung sowie Leerzeichen am Anfang und Ende spielen dabei keine Rolle.

**Konflikte gibt es nur innerhalb derselben App und werden nicht still aufgelöst.** Heißt ein
zweiter laufender Chat derselben App wie der PM oder Director, behält der bisherige Inhaber die
Rolle. Die Übersicht zeigt in der Projektzeile „Rollenkonflikt“, `list_sessions` nennt ihn unter
dem betroffenen Chat. Beanspruchen zwei Chats derselben App eine freie Rolle gleichzeitig,
bekommt sie keiner, bis jemand entscheidet. Endet der Inhaber, bekommt die Rolle ein Chat
derselben App, der sie als einziger per Namen beansprucht. Ein Claude-PM und ein Codex-PM im
selben Projekt sind kein Konflikt.

**Umhängen** – nur mit Entscheidung des Menschen, die im Issue vermerkt ist:

- Im Board: Projekt wählen, „Chats und Rollen verwalten“ öffnen, beim neuen Chat die Rolle wählen.
- Per Chat: MCP-Werkzeug `set_role` mit `session` (`session:<id>` aus `list_sessions`) und
  `role` (`pm`, `director`, `worker` oder `none`). Die Rolle gilt in der App des Ziel-Chats.
  Erlaubt nur dem aktuellen PM des Projekts in derselben App (nicht für den Director), einem
  Director und einem PM crewpip. Andere Chats werden abgelehnt.
- Der bisherige Inhaber in derselben App verliert die Rolle. Post, die an `pm:<projekt>@<app>`
  oder `director@<app>` wartet, bekommt der neue Inhaber bei seinem nächsten Turn.
- Jeder Wechsel wird protokolliert (Tabelle `role_changes`, lesbar über `GET /api/role-changes`):
  wer (`session:<id>`, `dashboard`, `name` für die Ableitung aus dem Namen oder `system`), wann,
  in welcher App, von wem zu wem. Einträge von vor #53 mit dem Akteur
  `automatisch: Claude-Vorrang` bleiben als Verlauf stehen.

Ein dauerhafter Konflikt lässt sich auch lösen, indem der überzählige Chat umbenannt wird.

## Übernahme bestehender Daten (Umzug `0012-rollen-je-app`)

- Heutige Inhaber behalten ihre Rolle; sie gilt in ihrer App.
- Freie App-Rollen fallen beim nächsten Namensabgleich an Chats mit passendem Namen in der
  jeweiligen App, etwa an einen Codex-Chat „PM firmenwebseiten-at“, der durch den
  Claude-Vorrang leer ausgegangen war.
- Wartende Rollen-Post (noch an keinen Inhaber zugestellt) bekommt eine App: Bei einem Chat als
  Absender seine App, wenn es dort einen Inhaber oder Namensanwärter gibt; sonst die App des
  heutigen Inhabers, damit die Post den erreicht, der sie bisher bekommen hätte. Ohne beides die
  App des Absenders, beim Menschen Claude. Zugestellte Post bleibt unverändert.
- Das Protokoll `role_changes` bekommt die App des beteiligten Chats.

## Nachrichten

Zustand über `list_sessions` und `list_tasks` lesen. Mit `post_message` an die konkrete
Session oder Rolle in einer anderen App schreiben; innerhalb von Claude Code mit `SendMessage`.
Nachrichten sind Kontext, keine zusätzliche Freigabe.

```text
Stand:      ein belegter Satz
Blocker:    konkretes Hindernis oder keiner
Empfehlung: nächster Schritt
Braucht:    fehlender Beitrag oder nichts
```

## Zusammenarbeit

- Pro Projekt und App eine verantwortliche Koordination; ruhende Projekte brauchen keinen
  dauerhaft aktiven PM. Worktrees bleiben demselben Projekt zugeordnet.
- Nur den geprüften Commit mergen. Nach einem Rebase CI erneut prüfen.
- Nach parallelen Deployments den tatsächlich ausgelieferten Commit bestätigen.
- Produktions- und Schemaänderungen nach den Freigaberegeln des jeweiligen Projekts.
- Fremde Transkripte nicht routinemäßig kopieren; gezielte Rückfragen bevorzugen.
- Modelle und Aufwand anhand Aufgabe, aktuellem Angebot und eigenem Budget wählen.
  CrewPip verlangt kein bestimmtes Modell oder Abo.
