/**
 * Reader: Bunny's main conversation model.
 * Injected: as the result of a tool call Bunny made: an assignment tool, a space or session
 * command, a file write the permission layer refused, a conversation search, or a command the
 * command-line runtime cannot run.
 * Cache: the result is written into canonical history after the call, so later requests read
 * it from the cached prefix.
 */
import { isBunnyEnglishLocale } from '@mavis/shared/bunny-task-report';

// Assignment tools (assignment/orchestration/assignment.service.ts).

const ASSIGNMENT_ERROR_ZH = {
  sendQueued: '这个任务还在排队，等它开始后再补充；要改内容就先 assignment_cancel 再重新派',
  sendCancelled:
    '这个任务已取消，不能续派。要接着做，用 assignment_create 新派一个任务，把原任务做到哪、留下的文件和结论写进任务说明',
  cancelPending: '任务还在停止中，请稍后再取消',
  takeoverNotOwned: 'takes_over 只能接手 Bunny 自己派的任务',
  takeoverPending: '原任务还在停止中，请稍后再接手',
  stopNotOwned: '只能停止 Bunny 自己派的任务',
  stopClosed: '这个任务已经结束，不用停止',
  stopQueued: '这个任务还在排队，没有在执行；不要它了就用 assignment_cancel',
  stopNotRunning: '这个任务现在没有在执行，不用停止',
  projectPathNotFound:
    '路径不是已登记项目或其下的现有目录，请从候选项目中选择，或传候选项目下的目录。',
  projectNotMatched: '项目未唯一匹配，请从候选项目中选择名称或路径。',
} as const;

const ASSIGNMENT_ERROR_EN = {
  sendQueued:
    'This task is still queued. Wait until it starts before sending a follow-up, or call assignment_cancel first and dispatch a new task to change its instructions.',
  sendCancelled:
    'This task was cancelled and cannot be continued. To proceed, dispatch a new task with assignment_create and include how far the original task got, its files, and its conclusions.',
  cancelPending: 'The task is still stopping; try cancelling again shortly.',
  takeoverNotOwned: 'takes_over can only take over tasks dispatched by Bunny.',
  takeoverPending: 'The original task is still stopping; try taking over again shortly.',
  stopNotOwned: 'Can only stop tasks dispatched by Bunny.',
  stopClosed: 'This task has already ended and does not need to be stopped.',
  stopQueued:
    'This task is still queued and not running; use assignment_cancel if it is no longer needed.',
  stopNotRunning: 'This task is not currently running and does not need to be stopped.',
  projectPathNotFound:
    'The path is not a registered project or an existing subdirectory under one. Choose from the candidate projects or pass an existing directory under one.',
  projectNotMatched:
    'The project did not match uniquely. Choose a name or path from the candidate projects.',
} as const;

export const ASSIGNMENT_ERROR = {
  get sendQueued(): string {
    return isBunnyEnglishLocale() ? ASSIGNMENT_ERROR_EN.sendQueued : ASSIGNMENT_ERROR_ZH.sendQueued;
  },
  get sendCancelled(): string {
    return isBunnyEnglishLocale()
      ? ASSIGNMENT_ERROR_EN.sendCancelled
      : ASSIGNMENT_ERROR_ZH.sendCancelled;
  },
  get cancelPending(): string {
    return isBunnyEnglishLocale()
      ? ASSIGNMENT_ERROR_EN.cancelPending
      : ASSIGNMENT_ERROR_ZH.cancelPending;
  },
  get takeoverNotOwned(): string {
    return isBunnyEnglishLocale()
      ? ASSIGNMENT_ERROR_EN.takeoverNotOwned
      : ASSIGNMENT_ERROR_ZH.takeoverNotOwned;
  },
  get takeoverPending(): string {
    return isBunnyEnglishLocale()
      ? ASSIGNMENT_ERROR_EN.takeoverPending
      : ASSIGNMENT_ERROR_ZH.takeoverPending;
  },
  get stopNotOwned(): string {
    return isBunnyEnglishLocale()
      ? ASSIGNMENT_ERROR_EN.stopNotOwned
      : ASSIGNMENT_ERROR_ZH.stopNotOwned;
  },
  get stopClosed(): string {
    return isBunnyEnglishLocale() ? ASSIGNMENT_ERROR_EN.stopClosed : ASSIGNMENT_ERROR_ZH.stopClosed;
  },
  get stopQueued(): string {
    return isBunnyEnglishLocale() ? ASSIGNMENT_ERROR_EN.stopQueued : ASSIGNMENT_ERROR_ZH.stopQueued;
  },
  get stopNotRunning(): string {
    return isBunnyEnglishLocale()
      ? ASSIGNMENT_ERROR_EN.stopNotRunning
      : ASSIGNMENT_ERROR_ZH.stopNotRunning;
  },
  get projectPathNotFound(): string {
    return isBunnyEnglishLocale()
      ? ASSIGNMENT_ERROR_EN.projectPathNotFound
      : ASSIGNMENT_ERROR_ZH.projectPathNotFound;
  },
  get projectNotMatched(): string {
    return isBunnyEnglishLocale()
      ? ASSIGNMENT_ERROR_EN.projectNotMatched
      : ASSIGNMENT_ERROR_ZH.projectNotMatched;
  },
};

export function assignmentTakenOver(successorSessionId: string | undefined): string {
  if (isBunnyEnglishLocale()) {
    return `This task was taken over by a new task (${successorSessionId ?? 'unknown'}) and cannot be continued; send follow-ups to the successor task instead.`;
  }
  return `这个任务已被新任务（${successorSessionId ?? '未知'}）接手，不能续派；要补充就发给接手的任务`;
}

/** A completed task carries on through assignment_send; a cancelled or taken-over one cannot. */
export function takeoverClosed(state: 'completed' | 'cancelled' | 'taken_over'): string {
  if (isBunnyEnglishLocale()) {
    return state === 'completed'
      ? 'The original task is already completed and does not need a takeover; use assignment_send directly to continue.'
      : 'The original task was cancelled or already taken over; dispatch a new task directly and include its conclusions in the prompt.';
  }
  return state === 'completed'
    ? '原任务已完成，不用接手；要接着做，直接用 assignment_send 发给它'
    : '原任务已取消或已被接手，不用接手；直接新派任务，把它的结论写进说明';
}

export function assignmentModelUnavailable(modelKey: string, reason: string): string {
  if (isBunnyEnglishLocale()) {
    return `Task model ${modelKey} is unavailable; task was not created: ${reason}`;
  }
  return `任务模型 ${modelKey} 不可用，没有创建任务：${reason}`;
}

type SpaceChoice = { readonly id: string; readonly name: string };

function spaceChoices(spaces: readonly SpaceChoice[]): string {
  if (isBunnyEnglishLocale()) {
    return spaces.length
      ? `Existing items: ${spaces.map((item) => `${item.name} (${item.id})`).join(', ')}.`
      : 'No items exist yet.';
  }
  return spaces.length
    ? `已有事项：${spaces.map((item) => `${item.name}（${item.id}）`).join('、')}。`
    : '还没有事项。';
}

export function assignmentSpaceNotFound(wanted: string, spaces: readonly SpaceChoice[]): string {
  if (isBunnyEnglishLocale()) {
    return `Item "${wanted}" was not found; task was not dispatched. ${spaceChoices(spaces)} If none match, create an item with bunny_task_space_create first, then dispatch the task.`;
  }
  return `找不到事项「${wanted}」，任务没有派出。${spaceChoices(spaces)}都不相符就先用 bunny_task_space_create 新建事项，再派任务。`;
}

export function assignmentSpaceRequired(spaces: readonly SpaceChoice[]): string {
  if (isBunnyEnglishLocale()) {
    return `Missing space; task was not dispatched. ${spaceChoices(spaces)} Set space to the item ID this task advances; if none match, create an item with bunny_task_space_create first, then dispatch the task.`;
  }
  return `没有填 space，任务没有派出。${spaceChoices(spaces)}space 填这个任务推进的事项 ID；都不相符就先用 bunny_task_space_create 新建事项，再派任务。`;
}

/** Where a task runs, as the create result and its reports name it. */
export function executionLocationText(location: {
  readonly project?: string;
  readonly worktree: boolean;
}): string {
  if (isBunnyEnglishLocale()) {
    if (location.project === undefined) return 'item directory';
    return `${location.project}${location.worktree ? ' (worktree)' : ''}`;
  }
  if (location.project === undefined) return '事项目录';
  return `${location.project}${location.worktree ? '（工作树）' : ''}`;
}

/** A project sub-directory the task's new worktree does not have yet. */
export function worktreeSubPathMissing(subPath: string): string {
  if (isBunnyEnglishLocale()) {
    return `${subPath} does not exist in the worktree (possibly uncommitted); the task starts from the worktree root`;
  }
  return `${subPath} 在工作树里不存在（可能还没提交），任务从工作树根目录开始`;
}

// Space commands (application/session/bunny-composition.ts).

const SPACE_CONTEXT_NOTICE_HINT =
  'context.md 已更新，但宿主不会替你通知。请对 openTasks 里每个受这次改动影响的任务调用 assignment_send，reason 填 decision';
const SPACE_CONTEXT_NOTICE_HINT_EN =
  'context.md has been updated, edit notice is not sent automatically by the host. Call assignment_send with reason "decision" for every task in openTasks affected by this change';

export function resolveSpaceContextNoticeHint(): string {
  return isBunnyEnglishLocale() ? SPACE_CONTEXT_NOTICE_HINT_EN : SPACE_CONTEXT_NOTICE_HINT;
}

// context.md writes (session-system/files/library/space-context.ts).

/**
 * A revision the caller passed, cut so a wrong value cannot flood the tool result. A
 * revision is a hash of the summary, never the summary itself.
 */
export function spaceContextRevisionEcho(revision: string): string {
  if (isBunnyEnglishLocale()) {
    return revision.length > 64 ? `${revision.slice(0, 64)}… (truncated)` : revision;
  }
  return revision.length > 64 ? `${revision.slice(0, 64)}…（已截断）` : revision;
}

/**
 * A write whose revision is no longer current. Both revisions are named: a caller that
 * mistyped one, or spliced a new prefix onto an old suffix, sees its own value next to the
 * current one instead of retrying the same wrong string. What the write would have replaced
 * travels in the error's model details, so the rewrite needs no second read. Nothing was
 * written.
 */
export function spaceContextConflict(providedRevision: string, currentRevision: string): string {
  if (isBunnyEnglishLocale()) {
    return (
      `context.md was modified concurrently and nothing was written: you passed revision ${spaceContextRevisionEcho(providedRevision)}, ` +
      `while the current revision is ${currentRevision}. Merge any changes from the current content into your update ` +
      `and write again with the current revision.`
    );
  }
  return (
    `context.md 已被改过，这次没有写入：你传的 revision 是 ${spaceContextRevisionEcho(providedRevision)}，` +
    `当前 revision 是 ${currentRevision}。把你要改的那部分现在的内容里的改动并进这次要写的内容，` +
    `用当前 revision 再写一次。`
  );
}

export interface SpaceContextLockedSectionUsage {
  readonly heading: string;
  readonly length: number;
}

function formatBloatedLockedSections(
  sections: readonly SpaceContextLockedSectionUsage[],
  english: boolean,
): string {
  const ordered = [...sections].sort((a, b) => b.length - a.length);
  if (english) {
    return ordered.map((item) => `"${item.heading}" (${item.length} chars)`).join(', ');
  }
  return ordered.map((item) => `「${item.heading}」${item.length} 字符`).join('、');
}

export function spaceContextLockedSectionsBloatedHint(
  totalLockedChars: number,
  softLimit: number,
  sections: readonly SpaceContextLockedSectionUsage[],
): string {
  if (isBunnyEnglishLocale()) {
    return `Locked sections alone total ${totalLockedChars} chars (>= ${softLimit}-char soft limit: ${formatBloatedLockedSections(sections, true)}); background tidying never modifies locked sections, so prune stale entries in those sections directly`;
  }
  return `锁定节合计 ${totalLockedChars} 个字符（已达软线 ${softLimit}，后台整理不会改动锁定节：${formatBloatedLockedSections(sections, false)}），请直接清理其中的过期条目`;
}

function spaceContextLockedSectionsUsageHint(
  totalLockedChars: number,
  sections: readonly SpaceContextLockedSectionUsage[],
): string {
  if (isBunnyEnglishLocale()) {
    return `Locked sections currently use ${totalLockedChars} chars (${formatBloatedLockedSections(sections, true)}; background tidying never modifies locked sections)`;
  }
  return `当前锁定节占 ${totalLockedChars} 个字符（${formatBloatedLockedSections(sections, false)}；后台整理不会改动锁定节）`;
}

function resolveLockedSectionsSuffix(
  locked:
    | {
        readonly totalLength: number;
        readonly softLimit: number;
        readonly sections: readonly SpaceContextLockedSectionUsage[];
      }
    | undefined,
): string {
  if (!locked || locked.sections.length === 0) return '';
  const detail =
    locked.totalLength >= locked.softLimit
      ? spaceContextLockedSectionsBloatedHint(
          locked.totalLength,
          locked.softLimit,
          locked.sections,
        )
      : spaceContextLockedSectionsUsageHint(locked.totalLength, locked.sections);
  return isBunnyEnglishLocale() ? `; ${detail}` : `；${detail}`;
}

/** The write as it would land: `current` is the summary before the write, when it was read. */
export function spaceContextTooLong(
  length: number,
  limit: number,
  current?: number,
  locked?: {
    readonly totalLength: number;
    readonly softLimit: number;
    readonly sections: readonly SpaceContextLockedSectionUsage[];
  },
): string {
  const suffix = resolveLockedSectionsSuffix(locked);
  if (isBunnyEnglishLocale()) {
    const now = current === undefined ? '' : ` (currently ${current} chars)`;
    return `The updated summary would be ${length} chars${now}, exceeding the ${limit}-char limit; shorten it by at least ${length - limit} chars${suffix}`;
  }
  const now = current === undefined ? '' : `（当前 ${current} 个字符）`;
  return `summary 改完会变成 ${length} 个字符${now}，上限 ${limit}，至少要删掉 ${length - limit} 个字符${suffix}`;
}

/** A background tidy may not touch a section whose entries only Bunny or the user retires. */
export function spaceContextLockedSectionChanged(heading: string): string {
  if (isBunnyEnglishLocale()) {
    return `Tidying cannot modify section "${heading}": only Bunny may edit or remove its entries; tidying only compresses "Decisions", "Progress", and "Next Steps"`;
  }
  return `整理不能改「${heading}」这一节：只有 Bunny 能删改里面的条目，整理只压缩「已定事项」「进展」「下一步」`;
}

/** A background tidy that did not shrink the summary leaves it as it was. */
export function spaceContextTidyDidNotShrink(before: number, after: number): string {
  if (isBunnyEnglishLocale()) {
    return `Tidied summary is ${after} chars, not shorter than the original ${before} chars; keeping original text`;
  }
  return `整理后的 summary 有 ${after} 个字符，不比原来的 ${before} 个字符短，保留原文`;
}

const SPACE_CONTEXT_SUMMARY_TAG = 'summary 里不能出现 </summary> 标签';
const SPACE_CONTEXT_SUMMARY_TAG_EN = 'summary must not contain the </summary> tag';

export function resolveSpaceContextSummaryTag(): string {
  return isBunnyEnglishLocale() ? SPACE_CONTEXT_SUMMARY_TAG_EN : SPACE_CONTEXT_SUMMARY_TAG;
}

// Session commands (session-system/session-send/mavis-tool-adapters.ts).

const SESSION_FOREIGN_TARGET =
  'Bunny 只能停止、修改或发消息给自己派出的任务；其他对话只读。要接着做，用 assignment_create 派一个新任务，把它的进展写进任务说明。';
const SESSION_FOREIGN_TARGET_EN =
  'Bunny can only stop, modify, or message tasks it dispatched itself; other conversations are read-only. To continue that work, dispatch a new task with assignment_create and include its progress in the prompt.';

export function resolveSessionForeignTarget(): string {
  return isBunnyEnglishLocale() ? SESSION_FOREIGN_TARGET_EN : SESSION_FOREIGN_TARGET;
}

/**
 * 影子 Bunny（轻分叉）里，分叉前就有的任务属于用户真实的对话，不归这次对比。
 * 见 service/bunny-shadow/pre-fork-tasks.ts。
 */
const SHADOW_PRE_FORK_TASK =
  '这个任务在分叉前就有了，属于用户真实的对话，不在这次影子对比里：这里不能停止、取消、修改或接手它，可以读。';
const SHADOW_PRE_FORK_TASK_EN =
  'This task existed before the shadow fork and belongs to the live user conversation rather than this shadow comparison: it is read-only here and cannot be stopped, cancelled, modified, or taken over.';

export function resolveShadowPreForkTask(): string {
  return isBunnyEnglishLocale() ? SHADOW_PRE_FORK_TASK_EN : SHADOW_PRE_FORK_TASK;
}

// File writes the permission layer refuses (assignment/permission/).

const PERMISSION_RUNTIME_DIRECTORY =
  '这里用不了：Bunny 的数据库目录 data/ 和回收站 .trash/ 只由运行时维护，不能直接写或删。';
const PERMISSION_RUNTIME_DIRECTORY_EN =
  "Unavailable here: Bunny's database directory data/ and trash .trash/ are maintained solely by the runtime and cannot be written to or deleted directly.";

export function resolvePermissionRuntimeDirectory(): string {
  return isBunnyEnglishLocale() ? PERMISSION_RUNTIME_DIRECTORY_EN : PERMISSION_RUNTIME_DIRECTORY;
}

const PERMISSION_SPACE_CONTEXT_ARCHIVE =
  '这里用不了：事项的 context-archive.md 是系统整理 context.md 时留下的原文存档，只能读，不能写或删。要找回整理掉的内容，读出来再用 bunny_task_space_context_write 写回 context.md。';
const PERMISSION_SPACE_CONTEXT_ARCHIVE_EN =
  'Unavailable here: context-archive.md is the read-only archive saved when tidying context.md and cannot be written to or deleted. To restore tidied content, read it and write it back to context.md with bunny_task_space_context_write.';

export function resolvePermissionSpaceContextArchive(): string {
  return isBunnyEnglishLocale()
    ? PERMISSION_SPACE_CONTEXT_ARCHIVE_EN
    : PERMISSION_SPACE_CONTEXT_ARCHIVE;
}

const PERMISSION_SPACE_CONTEXT_FILE =
  '这里用不了：事项的 context.md 不能用文件工具或 bash 直接写。改简报用 bunny_task_space_context_write（先 bunny_task_space_context_read 拿 revision），改目标用 bunny_task_space_update 的 goal。';
const PERMISSION_SPACE_CONTEXT_FILE_EN =
  'Unavailable here: an item context.md cannot be written directly with file tools or bash. Update the brief with bunny_task_space_context_write (read revision via bunny_task_space_context_read first), or update the objective with goal in bunny_task_space_update.';

export function resolvePermissionSpaceContextFile(): string {
  return isBunnyEnglishLocale() ? PERMISSION_SPACE_CONTEXT_FILE_EN : PERMISSION_SPACE_CONTEXT_FILE;
}

/** Asks the user instead of passing automatically: the task owning the session is unknown. */
const PERMISSION_UNKNOWN_OWNER = '读不到这个会话的任务归属，不能按自动通过处理，这一次请你确认';
const PERMISSION_UNKNOWN_OWNER_EN =
  'Could not determine task ownership for this session, so automatic approval cannot apply; please confirm this action';

export function resolvePermissionUnknownOwner(): string {
  return isBunnyEnglishLocale() ? PERMISSION_UNKNOWN_OWNER_EN : PERMISSION_UNKNOWN_OWNER;
}

// Conversation search (bunny/conversation-search/, session-system/messages/search-index/).

const SEARCH_ERROR_ZH = {
  scope: '原文检索只用于 Bunny 当前的主对话',
  cursor: 'cursor 与这次的 query 和过滤条件不匹配；换了条件请不带 cursor 重新查询',
} as const;

const SEARCH_ERROR_EN = {
  scope: "Full-text conversation search applies only to Bunny's current main conversation",
  cursor:
    'The cursor does not match the current query and filter conditions; omit cursor when changing search parameters',
} as const;

export const SEARCH_ERROR = {
  get scope(): string {
    return isBunnyEnglishLocale() ? SEARCH_ERROR_EN.scope : SEARCH_ERROR_ZH.scope;
  },
  get cursor(): string {
    return isBunnyEnglishLocale() ? SEARCH_ERROR_EN.cursor : SEARCH_ERROR_ZH.cursor;
  },
};

export function searchDateInvalid(key: string): string {
  if (isBunnyEnglishLocale()) {
    return `${key} must be an ISO date or timestamp, e.g. 2026-10-01`;
  }
  return `${key} 要用 ISO 日期或时间，例如 2026-10-01`;
}

export function searchMessageNotFound(messageId: string): string {
  if (isBunnyEnglishLocale()) {
    return `Message not found: ${messageId}. Pass a message_id returned by conversation_search`;
  }
  return `没有找到这条消息：${messageId}。message_id 用 conversation_search 结果里的值`;
}

// The command-line runtime (session-handoff/hosted/hosted-agent-capability-restrictions.ts).

const CLI_REFUSAL_ZH = {
  cron: '这里用不了：命令行版暂不支持定时任务，请在桌面端设置。',
  miniapp: '这里用不了：命令行版暂不支持 Mini App，请在桌面端打开。',
} as const;

const CLI_REFUSAL_EN = {
  cron: 'Unavailable here: scheduled tasks are not supported in the CLI yet; configure them in the desktop app.',
  miniapp:
    'Unavailable here: Mini Apps are not supported in the CLI yet; open them in the desktop app.',
} as const;

export const CLI_REFUSAL = {
  get cron(): string {
    return isBunnyEnglishLocale() ? CLI_REFUSAL_EN.cron : CLI_REFUSAL_ZH.cron;
  },
  get miniapp(): string {
    return isBunnyEnglishLocale() ? CLI_REFUSAL_EN.miniapp : CLI_REFUSAL_ZH.miniapp;
  },
};
