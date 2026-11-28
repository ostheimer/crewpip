# Roles: Director, PM, Worker

[Deutsch](rollen.md)

Optional division of work across several projects. Roles are not tied to a person, app, model
or organisation.

- **Human:** sets goals, budget and approval limits.
- **Director:** one coordinating chat per app for priorities across projects. The address
  `director@<app>` reaches it from other apps.
- **PM:** one chat per active project and app. Knows tasks, PRs, CI, deployments and blockers;
  coordinates workers and reports briefly to the director.
- **Worker:** works on a clear assignment, in its own worktree if needed, checks the result
  and reports to the responsible PM.

## Roles per app

Since #53 (decision of 28 Nov 2026) every project has its own PM in every app, e.g. one in
Claude and one in Codex, and every app has its own director. CrewPip only relays between apps;
within an app, the app's own mechanism is used (see [communication.md](communication.md)).

| Address | reaches |
|---|---|
| `pm:<project>@<app>` | the PM of that project in that app, e.g. `pm:firmenwebseiten-at@codex` |
| `director@<app>` | the director of that app |
| `pm:<project>`, `director` | the holder in the sending chat's app |

A person writing from the dashboard or over HTTP must name the app. A role is exclusive per
project and app, the director per app. Chats of an unknown app (`other`) get no PM or director
role from their name.

## Assigning and changing a role

CrewPip derives the role from the effective display name (“PM …”, “Director”, “Worker …”),
wherever the name comes from: `/rename` in Claude Code, the title in Codex or Claude Desktop,
or the name sent by the hook (Antigravity). The role applies in the chat's app. It is evaluated at registration and on every rename.
For the director role, the full title must be `Director`; for the PM it must be `PM <project>` (one word, optionally followed by a parenthetical such as `PM CMM (Mac Studio)`). Ordinary task titles such as “PM role check” or “Director instructions” claim no role; those get one only via `set_role` or the dashboard. The match ignores case and surrounding
whitespace.

**Conflicts only exist within one app and are never resolved silently.** A Claude PM and a
Codex PM in the same project are not a conflict. If a second running chat of the same app is
named like the PM or director, the current holder keeps the role. The overview shows “Role conflict” in the project
row and `list_sessions` lists it under the affected chat. If two chats claim a free role at the
same time, neither gets it until someone decides. CrewPip does not change existing roles on its
own; when the holder ends, a chat that is the only one claiming the role by name takes it over.

**Changing the holder** – only with the human's decision, recorded in the issue:

- On the board: select the project, open “Manage chats and roles”, pick the role for the new chat.
- From a chat: MCP tool `set_role` with `session` (`session:<id>` from `list_sessions`) and
  `role` (`pm`, `director`, `worker` or `none`). The role applies in the target chat's app.
  Allowed only for the project's current PM in the same app (not for director), a director and
  a PM crewpip. Other chats are refused.
- The previous holder in that app loses the role. Messages waiting for `pm:<project>@<app>` or
  `director@<app>` reach the new holder on its next turn.
- Every change is logged (table `role_changes`, readable via `GET /api/role-changes`): who
  (`session:<id>`, `dashboard`, or `name` when derived from the name), when, in which app, from
  whom to whom. Migration `0012-rollen-je-app` keeps current holders, gives pending role messages
  an app and lets free per-app roles go to chats named accordingly; details in [rollen.md](rollen.md).

A lasting conflict can also be resolved by renaming the surplus chat.

## Messages

Read the state with `list_sessions` and `list_tasks`. Write to the specific session or role
with `post_message`. Messages are context, not an additional approval.
