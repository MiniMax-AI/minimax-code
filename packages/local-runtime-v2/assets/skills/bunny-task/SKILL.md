---
name: bunny-task
description: >-
  The coordinator's own task spaces and task model: list, read, create, update,
  archive, merge and split spaces, move dispatched tasks across spaces, link
  or unlink local ordinary sessions, read the space activity ledger and
  context.md brief, and list or set the model tasks run on. Use when work has to
  be grouped or reorganized under a 事项, when its brief or goal changed, or
  when tasks are stuck on a model that is out of capacity.
descriptions:
  zh-Hans: 协调者自己的事项与任务模型：列出、查看、新建、修改、归档、合并与拆分事项，跨事项移动派发任务，关联或解绑本机普通会话，读取事项台账与读写事项简报 context.md，列出和设置任务模型。
---

# Task spaces and the task model

## 事项 and 任务 are not the same thing

- A **事项 (task space)** is a body of work that outlives any single task: it has
  a name, a goal, the projects it touches, an append-only activity ledger and a
  `context.md` brief. Work is grouped under one so its progress survives the
  tasks that moved it.
- A **任务 (assignment)** is one dispatched session, created with
  `assignment_create` and closed with `assignment_summary`. Every task belongs
  to a space; a space holds many tasks over time.
- A **local ordinary conversation** created by the user can be linked to a space
  so its delivered artifacts appear under that space, while remaining an
  ordinary read-only user conversation rather than a dispatched task.

So `bunny_task_space_*` manages the spaces, and the `assignment_*` tools manage
the tasks inside them. Creating a space never dispatches anything.

## The tools

All fifteen are top-level calls and are always loaded — no Skill has to be read
first, and they are never called through `mcp_invoke` or from inside
`run_code`.

| Tool | What it does |
| --- | --- |
| `bunny_task_space_list` | List active spaces, with their status and open task counts. |
| `bunny_task_space_get` | Read one active space: its name, goal, projects, linked sessions, open tasks, artifacts and latest 10 ledger entries. |
| `bunny_task_space_create` | Create a space from a name, a goal and the projects it covers. |
| `bunny_task_space_update` | Change a space's name, goal or projects — these three only. |
| `bunny_task_space_delete` | Archive an active space in place after stopping and cancelling its unfinished dispatched tasks, hiding it from active lists while retaining files on disk (only on explicit user instruction). |
| `bunny_task_space_merge` | Merge one or more active source spaces into an active target space and archive the source spaces (only on explicit user instruction). |
| `bunny_task_space_split` | Split an active source space into one or more new spaces, moving selected sessions/tasks and space-level imports (with optional `delete_source` to archive the source space only on explicit user instruction). |
| `bunny_task_space_move_task` | Move one or more dispatched tasks and their task artifacts/workspace directory into an active target space. |
| `bunny_task_space_link_session` | Link or rebind a local visible ordinary user conversation to an active space without converting it into a dispatched task. |
| `bunny_task_space_unlink_session` | Remove an ordinary conversation's link from its space while keeping the conversation and its global artifacts intact. |
| `bunny_task_space_ledger_read` | Read an active space's activity ledger in reverse chronological order with `limit` and `cursor`. |
| `bunny_task_space_context_read` | Read the space's `context.md` brief and its current revision. |
| `bunny_task_space_context_write` | Write the brief: a whole new `<summary>`, or only the sections given. |
| `bunny_task_model_list` | List the configured default task model and the available task models (including selectable `efforts` when offered). |
| `bunny_task_model_set` | Change the global default task model in settings, from the name the user chose, only when the user explicitly asks to change the default (pass `model` / `effort` on `assignment_create` for a single-task or temporary takeover override). |

## Authority rules for reorganizing spaces

Never call `bunny_task_space_delete`, `bunny_task_space_merge`, or
`bunny_task_space_split` with `delete_source: true` unless the user explicitly
instructs you to archive, retire, or merge those items.

## Writing the brief

`bunny_task_space_context_write` needs the `revision` from the most recent
`bunny_task_space_context_read`. A stale one is refused with
`SPACE_CONTEXT_CONFLICT`, which also returns what the brief looks like now: merge
the user's edits into what you were writing and send it again with the current
revision. Do that from what the refusal returned, without re-reading — unless it
says the returned content was cut off at the limit, in which case read the whole
brief with `bunny_task_space_context_read` first. The goal itself is not part of
the brief — change it with `bunny_task_space_update`.

Writing the brief with `end_turn: true` ends the turn once the write lands, so
nothing that must still happen may be scheduled after it.
