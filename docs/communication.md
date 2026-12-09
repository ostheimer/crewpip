# How CrewPip works

**English** | [Deutsch](kommunikation.md)

Chats are never connected to each other directly. Each chat is connected to CrewPip on its own.
CrewPip is the mailbox in between: one chat leaves a message, the recipient picks it up at its
next step. The board shows the same explanation under “How CrewPip works”.

```
 Chat A (e.g. Codex)           CrewPip                    Chat B (e.g. Claude Code)
 ───────────────────  1 ──▶  mailbox on        2 ──▶  ─────────────────────────
                      post_   this Mac          hook or
                      message                   read_inbox

 Chat A ↔ Chat B: no direct connection
```

Calling a chat “connected” therefore always means: connected to CrewPip. The delivery receipts under each
message and the overview on the board show which chats actually exchange messages.

## Building blocks

- **Service.** The CrewPip service runs on this Mac at `127.0.0.1:7357` (launchd service
  `crewpip`, see `apps/daemon/src/config.ts`). It stores chats, messages, delivery receipts and
  tasks in `~/.crewpip/crewpip.db` and serves the board.
- **MCP server.** Every chat talks to the service over MCP (`/mcp/<app>`). `post_message` leaves
  a message, `read_inbox` fetches messages, `wait_for_message` waits for new ones and
  `list_sessions` shows the addresses of the other chats (`apps/daemon/src/mcp.ts`).
- **Hooks.** On session start, prompt (not in Cursor), end
  of turn and session end the app runs
  `apps/hook/crewpip-hook.mjs`. It registers the chat (`/hooks/<app>/<event>` in
  `apps/daemon/src/http.ts`) and brings waiting messages into the chat.

## Delivery paths

A message only arrives when something happens in the recipient chat or the chat checks its
inbox. Which hooks an app gets is defined in `apps/daemon/src/setup.ts`; how messages enter the
chat is defined in `formatOutput` (`apps/hook/crewpip-hook.mjs`).

| Path | Claude Code | Codex | Cursor |
|---|---|---|---|
| Leave a message | `post_message` | `post_message` | `post_message` |
| At session start | SessionStart hook | SessionStart hook | sessionStart hook |
| At the next prompt | UserPromptSubmit hook | UserPromptSubmit hook | no, only at session start |
| At the end of a turn | Stop hook, the chat continues with the message | Stop hook, the chat continues with the message | stop hook with `followup_message` |
| Fetch it yourself | `read_inbox` | `read_inbox` | `read_inbox` |
| Wait actively | `wait_for_message`, up to 50 s per call | same | same |

`CREWPIP_MAX_WAIT_SECONDS` caps the wait of `wait_for_message` (default 50 s, 25 s if no
timeout is given). Every pickup is stored as a delivery with path and time; the board shows it
under “Delivery receipts”.

## Addresses

A message goes to an address, not to a name. Names change, addresses do not. The sender never
receives its own message. Resolution happens in `targetSessions` and `pendingFor`
(`apps/daemon/src/inbox.ts`).

| Address | Recipient |
|---|---|
| `session:<id>` | exactly one chat. The address is listed by `list_sessions` and shown as “reply to” on every message. |
| `pm:<project>@<app>` | the PM of this project in this app. Resolved at pickup: if there is none right now, the message waits for the next one. |
| `director@<app>` | the director of this app, also resolved at pickup. |
| `pm:<project>`, `director` | without an app: the holder in the sending chat's app. A person (board, HTTP) must name the app. |
| `project:<name>` | all chats in a repository. |
| `app:<claude\|codex\|cursor>` | all chats of one app that were already running when the message was sent. |
| `all` | all chats that were already running when the message was sent. |
| `human:<name>` | a person. The message stays on the board. |

CrewPip only relays between apps: it refuses messages between two Claude chats, because Claude
Code has its own cross-session messaging (`ListAgents`, `SendMessage`). Codex and Cursor
have no documented equivalent, so CrewPip still delivers within those apps. Sources,
limits and details: [kommunikation.md](kommunikation.md), section “Nur zwischen Apps”.

Antigravity has not been connected since #65; CrewPip refuses messages to `app:antigravity`,
`pm:<project>@antigravity` or `director@antigravity`.

## States

The state on each chat describes its connection to CrewPip, not to other chats. The exact rule
is documented in [verbindung.md](verbindung.md) (German).

| Label | Meaning |
|---|---|
| Messages arrive | Connected to CrewPip: the hook has reported and the app is running. Messages arrive at the next turn, even while the chat is idle. |
| Without hook | CrewPip knows the chat, but its hook has never reported. Whether messages arrive on their own is uncertain; the chat can always fetch them with `read_inbox` or `wait_for_message`. |
| Restart needed | The chat is running and has had at least one turn since it started, but its hook never reported. It did not load the CrewPip hooks, usually because it was already running when they were set up. Only a restart of the chat connects it. |
| Stale | The chat's app is no longer running. The entry was left behind. |
| Ended | Unregistered. No longer shown as a chat in the overview; its message paths from the last 24 hours stay in the list, marked “ended”. |

Fixing “Without hook”:

1. Run `pnpm snippets --write` in the CrewPip folder.
2. Copy the hook entries for the app from `config/generated/`. For Codex, run `/hooks`
   afterwards and approve the four CrewPip hooks.
3. Restart the chat and enter a prompt (Cursor: start a new chat). It then shows “Messages arrive”. The same applies to
   “Restart needed”: Claude Code reads hooks when a chat starts.

Why a hook call failed (daemon unreachable, token rejected, input without a session ID) is
recorded per call in `~/.crewpip/hook-errors.log`, without contents and without the token.

## Waking idle Codex chats (#66)

When a Codex chat is idle, CrewPip nudges it on delivery instead of waiting for the next input.

- **When:** automatically for messages to a specific Codex chat (`session:<id>`) and to Codex roles
  (`pm:<project>@codex`, `director@codex`), whether sent by a chat, from the board or as a run
  report. Broadcasts (`project:`, `app:`, `all`) do not wake anyone. Turn it off per message with
  `post_message` and `wake: false`, or for the whole service with `CREWPIP_CODEX_WAKE=off`.
- **How:** `codex queue --thread <UUID> --message "<fixed hint>"`. The hint carries no message
  content. The Codex app starts a turn, and the prompt hook delivers the message exactly once.
- **Whom:** idle means no running turn (`status` is not `working`). A chat CrewPip has ended also
  counts, because CrewPip ends Codex chats after a day without a hook while they still exist in
  Codex. If a Codex role has no live holder, its most recently seen holder is woken.
- **Guarding against repeated wake-ups and loops:** never during a turn; the message arrives at the
  end of the turn. A turn silent for 30 minutes no longer counts as running, in case it ended
  without a stop hook. While a hint is pending, no second one is queued, so several messages in a short
  time lead to a single wake-up. At most `CREWPIP_CODEX_WAKE_MAX_PER_HOUR` (default 6) wake-ups per
  chat and hour.
- **Archived:** `codex queue` reports “is archived”. CrewPip records that and does not retry until
  the chat reports again.
- **Unloaded:** if the Codex app has unloaded the chat, for example after the app restarted, nobody
  picks up the hint although `codex queue` reports success. CrewPip notices because the chat does
  not report within `CREWPIP_CODEX_WAKE_CONFIRM_SECONDS` (default 120), records “probably unloaded”
  and wakes it again only after it has reported. This is not an error: the message waits for the
  next input. CrewPip does not set up an app-server daemon.
- **Feedback:** `post_message` reports per recipient, for example “zugestellt, Chat geweckt” or
  “wartet, Wecken nicht möglich: …”. Every call is stored in the `wakes` table (migration
  `0015-weckvorgaenge`) and in the service log.
- **CLI path:** `CREWPIP_CODEX_CLI`, otherwise the CLI bundled with the ChatGPT app
  (`/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex`, then under `~/Applications`),
  otherwise `codex` on the `PATH`.

## Overview on the board

Under “Chats on CrewPip” the board shows a star per repository: CrewPip in the middle, each chat
as a spoke (solid = messages arrive, dashed = without hook or stale). The shape stands for the
app (circle Claude, square Codex, triangle Cursor), always with its name.
These are CrewPip's own neutral symbols; Anthropic, OpenAI and Anysphere logos are not used.

Arcs between two chats and the list “Message paths in the last 24 hours” show who actually
exchanged messages: sender, recipient, count and last time, never the content. They are based on
deliveries (`flows` in `apps/daemon/src/inbox.ts`, HTTP `GET /api/flows?hours=24`). A message to
`pm:<project>@<app>` or `director@<app>` therefore counts for the chat that picked it up. Messages nobody
picked up do not appear.

## Limits

- **Only idle Codex chats are woken up.** Hooks only fire when something happens in the chat.
  CrewPip nudges idle Codex chats through `codex queue` (see above); messages for idle Claude and
  Cursor chats, and for chats the Codex app has unloaded, wait until someone types there.
- **“Sent” does not mean “read”.** Sent means: stored at CrewPip. “Delivered” means: it arrived
  in the recipient chat. That does not mean it is done.
- **Loop guard.** At the end of a turn CrewPip allows at most `CREWPIP_MAX_STOP_CONTINUATIONS` (default 10)
  continuations per chat until a person enters a prompt again. Remaining messages arrive at
  the next prompt, in Cursor at the next session start or end of turn. Cursor also limits its stop hook with `loop_limit`.
- **Codex threads share one process.** All threads of the ChatGPT app run through one `codex`
  process. If two work in the same folder, CrewPip tells them apart with a session key that only
  the hook of that thread receives. A thread that disappears without a session end counts as
  connected while the app is running.
- **This Mac only.** Every computer has its own board. Chats on two computers cannot reach each
  other.
- **No service, no messages.** If the service is not running, the hook exits silently with exit
  code 0. Chats keep working, just without messages.
