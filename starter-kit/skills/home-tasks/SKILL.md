---
name: home-tasks
description: "Reading and changing the user's tasks in Home, their task board on this Mac, through its API: find, add, propose, update, comment on and mark done a task; link this chat to a card, also when the user names one; answer a [Home note], a [Home] line or a 'Home board changes' block. Use when the user mentions something they must do, a deadline, 'later', 'remind me' or 'park this'; when they say task, board, Home or to-do, or name a card (PER-12); when you start, wait on them, or finish work that belongs to a card; or when a message starts with [Home note] or [Home] or holds 'Home board changes for this chat'."
---

# Home tasks

Home is the user's task board on this Mac. They read it at http://127.0.0.1:9831 and in Paseo's Tasks screen; both show the same tasks. You read and change it through its API.

- API: `http://127.0.0.1:9830/api/v1`, JSON in and out. Writes need `Content-Type: application/json`.
- Key: `~/.config/task-board/agent.token`. Send it as `Authorization: Bearer <token>`. Never print it, never put it in a file, a card or a reply.
- Home not answering (`curl -s http://127.0.0.1:9830/healthz` fails): tell the user in one line, change nothing, and say it restarts with `launchctl kickstart -k gui/$(id -u)/local.home.task-board`.

```bash
T=$(cat ~/.config/task-board/agent.token)
H=http://127.0.0.1:9830/api/v1
curl -s -H "Authorization: Bearer $T" $H/projects                          # projects: id, key, name
curl -s -H "Authorization: Bearer $T" "$H/tasks?status=todo,progress"      # tasks (filters optional)
curl -s -H "Authorization: Bearer $T" "$H/projects/<project id>/tasks"
curl -s -H "Authorization: Bearer $T" $H/tasks/<task id>                   # one task + its comments
```

A task looks like `{"id":"t1a2b3c4d","key":"PER-12","project":"personal","title":"...","status":"todo","priority":"none","notes":"","due":null,"rev":3,"updatedBy":"owner","changes":[{"at":1765000000000,"by":"owner","fields":["status"]}]}`. Use `id` in calls; `key` (like `PER-12`) is the short name the user sees, so use it when you talk to them. Home calls the user `owner` (on the board and in Paseo's Tasks screen) and you (the agent key) `agent`, in `updatedBy`, `changes` and comments. `changes` lists the last 20 writes, oldest first: who wrote which fields, `at` in milliseconds. To know who set a field, find the last entry that names it.

## Values

- `status`: `suggested` (your proposal, waiting for the user), `backlog` (someday), `todo` (not started), `progress`, `review` (waiting on the user), `done`.
- `priority`: `urgent`, `high`, `medium`, `low`, `none`.
- `due`: `"YYYY-MM-DD"` or `null`.
- `notes`: plain text. Links go last, after a line `Links:`, one per line (see Rules).
- `rev`: goes up on every change. Every update sends the `rev` you last read.

## Change a task

```bash
# add (to a project)
curl -s -X POST -H "Authorization: Bearer $T" -H 'Content-Type: application/json' \
  -d '{"title":"Send the signed lease","due":"2026-12-20","notes":"Source: user in chat, 2026-12-04"}' \
  $H/projects/<project id>/tasks
# update: status, title, priority, notes, due (any of them), with the rev you read
curl -s -X PATCH -H "Authorization: Bearer $T" -H 'Content-Type: application/json' \
  -d '{"rev":3,"status":"progress"}' $H/tasks/<task id>
# comment
curl -s -X POST -H "Authorization: Bearer $T" -H 'Content-Type: application/json' \
  -d '{"text":"started: first draft of the lease letter"}' $H/tasks/<task id>/comments
# delete (only a card you made; every write, this one too, needs the Content-Type header)
curl -s -X DELETE -H "Authorization: Bearer $T" -H 'Content-Type: application/json' $H/tasks/<task id>
```

`409` on an update: someone changed the task after you read it. The reply has `current`: read it, decide again, resend with its `rev`. If the field you meant to change now has another value set by the user, their change wins: stop and ask. Never delete a task you did not make; the user deletes their own.

## Propose a task (the user decides)

When the user mentions something they must do themselves, a deadline, a promise, or says "later" / "remind me" / "park this" about their own to-do, propose a card. An ask you finish in this reply is not a task.

1. Check the board first. A card that already fits gets a comment instead of a new card. Then check what the user removed: `curl -s -H "Authorization: Bearer $T" "$H/deleted?project=<project id>"` lists deleted and archived cards, newest first (`title`, `key`, `how`: `deleted` or `archived`, `by`, `at`). Never add again a card the user deleted or dismissed (`"by":"owner"`) unless they ask for it in the chat.
2. Add it with `"status":"suggested"` and `"from":"<your Paseo agent id>"` (`$PASEO_AGENT_ID`). It lands in Home's Suggested list with Add and Dismiss buttons and a link back to this chat. "Later" items get a `due` date.
3. Tell the user in one line per card, with its key: `Proposed PER-14 "Send the signed lease" (due 20 Dec) in Home: tap Add or Dismiss.` At most 3 per reply.
4. The user may answer in the chat or in Home. "yes" in the chat: set the card to `todo` (or `backlog` for later items). "no": delete the card you made. In Home, Add makes it `todo` and Dismiss deletes it; read the task before you write, and never propose a dismissed card again unless the user brings it up.

No project fits: ask which project, or whether to add one in Home (you cannot create projects).

## Work on a card

When you start real work that belongs to a card:

1. **Find or make the card** (above). Done when you hold one task id.
2. **Link this chat to it.** Label yourself with Paseo's `update_agent` tool: `project=<project name exactly as Home shows it>`, `task=<task id>`, and `task-url=http://127.0.0.1:9831/#task/<task id>` (Paseo then shows an "Open task" button in this chat). Home checks every 20 s; then the card shows a dot for you with a link to this chat, and turns to "needs you" when your last reply asks numbered questions. Check with `curl -s -H "Authorization: Bearer $T" $H/tasks/<task id>/agents`.
3. **Keep it true**, in the same turn each thing happens:

   | When | status | comment |
   |---|---|---|
   | work starts | `progress` | `started: <goal in one line>` |
   | you wait on the user (a question, an OK, a check) | `review` | `waiting on you: <what, in a few words>` |
   | the user answered, work goes on | `progress` | `resumed: <what they decided>` |
   | the goal works and the user has the result | `done` | `done: <where the result is>` |

4. **Add links** the user would open: this chat, the main files, web pages. Put them in the notes' `Links:` block (read the task, add your line at the end, PATCH `notes` with the `rev`).

### Link yourself when the user names a card

When the user names a card in the chat, by its key (`PER-12`) or by a title that clearly fits one card (check with `GET /projects/<project id>/tasks` or `GET /tasks/<task id>`), link this chat to it in the same turn, without asking: step 2 above (the labels, with the task id, not the title, so a rename does not break the match), plus a `paseo://h/<server id>/agent/<your agent id>` line in the card's `Links:` block (step 4). Keep your other labels. Done when `GET /tasks/<task id>/agents` lists this chat. A linked chat gets that card's `[Home]` lines and its late and due-today lines.

Two cards named: label the main one, and add the link line to both (the hook also finds a chat by the link in a card's notes). A title that fits two cards, or none: ask which; do not guess. A card the user only mentions in passing is not a reason to link.

## "Home board changes" block

When the user sends a message, a hook checks your chat's cards: the cards linked to your chat (by your labels, a link to your chat in the card's notes, or a card you proposed) and the other cards of your chat's Home project. Your project is your `project=` label; without one, the project named like the git repo your chat's folder is in (or whose workspace folder holds it). So a chat linked to no card still hears about its project. If the user changed any of these since your last turn, the message comes with `Home board changes for this chat:` and up to 7 short lines, each ending with who did it (`by owner` is the user). On your project's other cards only the user's changes count; on your linked cards any change does. Treat each line as the user's word, as if they had typed it. After a compaction you get `Home cards linked to this chat: ...` instead, and once a day per linked card `PER-12 is late` or `PER-12 is due today`. Nothing added means nothing changed (or Home did not answer within 2 s). Your own writes are never echoed back.

- `marked done`, `moved to <status>`, `due moved`, `title changed`: adjust your work to it. Do not undo it; never write the old status or title back.
- `card PER-12 added by owner: "<title>"`: the user made a card in your project. Read it; if it is the work you are doing, link yourself to it (above).
- `card PER-12 deleted by owner: do not re-create it`: the user deleted the card on purpose. Do not add it again and do not change it; remove the `task=` label with `update_agent` if it still names that card. Ask only if the work itself needs a card.
- `archived on the board by owner`: the user is done with it; no more writes to it.
- `new comments on PER-12 (owner): ...`: read the whole thread (`GET /tasks/<task id>`) before you act on it.
- `+N more: read ...`: more lines were cut; read those cards with the API.

## `[Home]` lines while you work

While you are working, Home itself may send you one line the moment the user changes a card linked to you: `[Home] PER-12 "<title>" was marked done by the owner.`, `... was deleted by the owner; do not re-create it.`, or `... was moved from <project> to <project> by the owner.` It is the user's word, the same as the block above: stop work that the change makes pointless, finish the step you are on, and say in your reply what you did about it. Do not write back to a deleted card.

## Notes from the user ([Home note])

A message that starts with `[Home note]` is the user writing on a card in Home. Treat it as their message about that card. Answer on the card with a comment (`POST /tasks/<task id>/comments`), and in this chat as usual. A note on a Suggested card says whether they tapped Add or Dismiss. A message that starts with `[Home notes]` holds several notes, numbered, one per card: answer each on its own card.

Read past comments with `GET /tasks/<task id>` (the `comments` list: `by`, `text`, `at` in milliseconds).

## Rules

- **The user's moves stand.** Never move a card out of `done` that the user ticked done, and never re-create a card they deleted or dismissed. Write a comment on the card (or tell them in the chat) instead. Only their own words in the chat allow it. Before you change a card's status, read it: a `done` card that you did not mark done yourself counts as ticked by the user.
- **Notes text**: plain text. Start with `Source: <who asked, when>`. Keep the `Links:` block last; Home edits it in place and shows each line as a button.
- **Renaming** a task breaks the `task=` label match only when the label holds the title; labels hold the task id, so renames are safe.
- **Link shapes** Home turns into buttons: `paseo://h/<server id>/agent/<agent id>` (a Paseo chat; the server id is in `/Applications/Paseo.app/Contents/Resources/bin/paseo daemon status --json`), `https://...`. Anything else shows as plain text.
- **Subagents** you start get no labels of their own. They comment on your card as `<name>: <text>`; you move the status.
