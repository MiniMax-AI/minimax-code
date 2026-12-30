/**
 * Reader: the model of a task session Bunny assigned.
 * Injected: the task's first user message when Bunny dispatches it; the execution reminder on
 * every request of the task's Turns; a refusal as the result of a call the task may not make.
 * Cache: the first message is the start of the task's history and its cached prefix. The
 * execution reminder is request-only: it is added to each request and never written into
 * history, so it sits after the cached prefix. A refusal is written into history after the call.
 * The reminder points back to the first message for the goal and the user's words, and restates
 * only the criteria, which compaction may otherwise drop.
 */
import { isBunnyEnglishLocale } from '@mavis/shared/bunny-task-report';

import { wrapSystemReminder } from './initialize.js';
import { ledgerLocalTime } from './state-block.js';

// The first message (assignment/orchestration/assignment.service.ts).

/**
 * Below this many non-whitespace characters, finding the user's words inside the brief is
 * coincidence rather than a quotation of them (a bare "好。" in prose, a test's "U"). Repeating
 * such a phrase costs nothing, while dropping the block would cost the task its labelled copy.
 */
const MIN_QUOTED_USER_WORDS = 4;

/** Bunny's instruction, the done-when criteria, then the user's own words quoted line by line. */
export function renderTaskFirstMessage(input: {
  readonly content: string;
  readonly criteria: readonly string[];
  readonly userWords: string;
}): string {
  const en = isBunnyEnglishLocale();
  const quoted = input.userWords
    .trim()
    .split('\n')
    .map((line) => `> ${line}`.trimEnd())
    .join('\n');
  const criteriaHeading = en ? 'Completion criteria:' : '完成标准：';
  const userWordsHeading = en ? "User's words:" : '用户原话：';
  const doneWhen = input.criteria.length
    ? `\n\n${criteriaHeading}\n${input.criteria.map((item) => `- ${item}`).join('\n')}`
    : '';
  const brief = `${input.content}${doneWhen}`;
  // The prompt tells Bunny the words are appended and must not be quoted again in `content`
  // (<brief>), but a model that quotes them anyway used to hand the task the same sentence
  // twice. They are already in the message, so the block is dropped rather than added again:
  // the task reads the user's own words exactly once, whichever way Bunny wrote the brief.
  return alreadyQuotes(brief, input.userWords)
    ? brief
    : `${brief}\n\n${userWordsHeading}\n${quoted}`;
}

/** Whether `text` already carries `userWords` in full, ignoring where the line breaks fall. */
function alreadyQuotes(text: string, userWords: string): boolean {
  const needle = withoutWhitespace(userWords);
  return needle.length >= MIN_QUOTED_USER_WORDS && withoutWhitespace(text).includes(needle);
}

function withoutWhitespace(value: string): string {
  return value.replace(/\s+/gu, '');
}

/**
 * Appended to a queued task's first message when some of the files it was dispatched with can no
 * longer be read by the time it starts (assignment/orchestration/assignment-queue.ts). Empty when
 * every file is there, so the message is then exactly the one an immediate start sends.
 */
export function missingTaskAttachments(paths: readonly string[]): string {
  if (!paths.length) return '';
  if (isBunnyEnglishLocale()) {
    return `\n\nThese files attached when the task was dispatched could no longer be read when execution started and were not attached:\n${paths
      .map((path) => `- ${path}`)
      .join(
        '\n',
      )}\nFor any part that requires them, state clearly in your reply which file was missing.`;
  }
  return `\n\n派出时附带的这些文件，在任务开始时已经读不到，没能附上：\n${paths
    .map((path) => `- ${path}`)
    .join('\n')}\n需要它们才能做的部分，在回复里写明缺了哪个文件。`;
}

// The execution reminder (assignment/execution-reminder.ts); every text comes escaped.

const TASK_BRIEF_POINTER =
  '本任务的目标和用户的原话，都已逐字写在本会话的第一条消息里：需要哪一条就回看那条消息的原文，不要凭记忆改写或省略。';

const TASK_BRIEF_POINTER_EN =
  "This task's goal and the user's exact words are recorded verbatim in the first message of this session: refer back to that message whenever needed, without paraphrasing or omitting from memory.";

/** Preserve completion criteria even after history compaction. */
function taskCriteriaBlock(criteria: readonly string[], en: boolean): readonly string[] {
  const items = criteria.map((item) => item.trim()).filter(Boolean);
  if (!items.length) return [];
  const heading = en
    ? 'Completion criteria (authoritative, check item by item):'
    : '完成标准（以此为准，逐条核对）：';
  return ['', heading, ...items.map((item) => `- ${item}`)];
}

export interface ExecutionReminderText {
  /** Absent when the task's space was deleted. */
  readonly spaceName?: string;
  /** The space's goal; only a space of the user's with a goal has one. */
  readonly overallGoal?: string;
  readonly conventions?: string;
  /** The context.md excerpt. */
  readonly excerpt?: string;
  /** The user's active global constraints, title first. */
  readonly constraints: readonly string[];
  readonly spaceDir?: string;
  /** The task's done-when criteria, restated in full so compaction cannot drop them. */
  readonly criteria?: readonly string[];
  /** A project task's execution directory; absent when the task works in its own directory. */
  readonly workingDirectory?: { readonly dir: string; readonly worktree: boolean };
}

function renderExecutionReminderEn(reminder: ExecutionReminderText): string {
  return wrapSystemReminder([
    'This is a task assigned by Bunny. Bunny is the user’s collaboration steward, and your result will be sent back automatically for verification.',
    '',
    ...(reminder.spaceName ? [`Item: ${reminder.spaceName}`] : []),
    ...(reminder.overallGoal ? [`Overall goal: ${reminder.overallGoal}`] : []),
    ...(reminder.conventions ? [`Item conventions: ${reminder.conventions}`] : []),
    ...(reminder.excerpt ? ['', 'Item brief (context.md excerpt):', reminder.excerpt] : []),
    ...(reminder.constraints.length ? ['', ...reminder.constraints] : []),
    ...(reminder.spaceDir
      ? [
          `Item directory: ${reminder.spaceDir}. context.md records the goal and current state, and artifacts/ holds task files; context.md and meta.json are read-only and maintained by Bunny.`,
        ]
      : []),
    '',
    TASK_BRIEF_POINTER_EN,
    ...taskCriteriaBlock(reminder.criteria ?? [], true),
    '',
    'Execution conventions:',
    workingDirectoryRule(reminder.workingDirectory, true),
    '- Pushing code, creating PRs or MRs, sending messages or emails to others, writing or deleting files outside the working directory, deleting branches, sessions, or data, or publishing externally: stop beforehand and ask the user to decide via ask_user.',
    '- Signing in, making payments, or entering credentials or keys: ask the user to complete it themselves; never ask for passwords, verification codes, or keys.',
    '- Missing prerequisites (files, permissions, accounts, APIs): state clearly in your reply what is missing and stop; do not substitute, mock, or guess.',
    '- You may use your own sub-Agents when needed.',
    '- In your final reply, lead with the conclusion first because it is sent back to Bunny (when long, only the opening paragraph is included in the callback, so put the conclusion and links/paths to the requested deliverables — docs, pages, MRs, files — in that opening paragraph). Then list files with <deliver-assets>: put deliverables meant for the user first with role="deliverable" (e.g. <media role="deliverable" type="file" src="/abs/path/to/index.html" caption="…" />); put verification screenshots, snapshots, and replaced versions with role="evidence"; omit scripts, logs, and temporary files. For online documents or web pages, use <media type="link" role="deliverable" src="https://…" name="…" />. Unlabeled files are not auto-shown to the user. Finally, state how you verified the work.',
  ]);
}

function renderExecutionReminderZh(reminder: ExecutionReminderText): string {
  return wrapSystemReminder([
    '这是 Bunny 安排的任务。Bunny 是用户的协作管家，你的结果会自动送回给它核对。',
    '',
    ...(reminder.spaceName ? [`所属事项：${reminder.spaceName}`] : []),
    ...(reminder.overallGoal ? [`整体目标：${reminder.overallGoal}`] : []),
    ...(reminder.conventions ? [`事项约定：${reminder.conventions}`] : []),
    ...(reminder.excerpt ? ['', '事项简报（context.md 摘录）：', reminder.excerpt] : []),
    ...(reminder.constraints.length ? ['', ...reminder.constraints] : []),
    ...(reminder.spaceDir
      ? [
          `事项目录：${reminder.spaceDir}。context.md 记录目标和现状，artifacts/ 放各任务的文件；context.md、meta.json 只读，由 Bunny 维护。`,
        ]
      : []),
    '',
    TASK_BRIEF_POINTER,
    ...taskCriteriaBlock(reminder.criteria ?? [], false),
    '',
    '执行约定：',
    workingDirectoryRule(reminder.workingDirectory, false),
    '- 推送代码、建 PR 或 MR、给别人发消息或邮件、写删工作目录以外的文件、删除分支、会话或数据、对外发布：做之前停下，用 ask_user 请用户决定。',
    '- 登录、付款、输入凭据或密钥：请用户本人完成，不索要密码、验证码或密钥。',
    '- 缺少需要的东西（文件、权限、账号、接口）：在回复里写明缺什么，然后停下，不替代、不模拟、不猜。',
    '- 需要时可以用你自己的子 Agent。',
    '- 结束时最后一条回复先写结论，这条回复会送回给 Bunny；回复较长时，回传里只带开头一段，所以开头一段先写结论，并写出用户要的产物（文档、页面、MR、文件）的链接或路径。再用 <deliver-assets> 列出文件：用户要用的结果写 role="deliverable" 并排在最前（本地文件示例：<media role="deliverable" type="file" src="/abs/path/to/index.html" caption="…" />）；用来核对的截图、快照、被替换的旧版写 role="evidence"；脚本、日志、临时文件不列。结果是在线文档或网页时写成 <media type="link" role="deliverable" src="https://…" name="…" />。未标 role 的文件默认不会自动展示给用户。最后写你怎么验证的。',
  ]);
}

/**
 * Bunny task-session system prompt addendum for <deliver-assets> role declarations.
 * Lives in the system prompt so long tasks survive context compaction without losing the rule,
 * and explicitly overrides the generic default <deliver-assets> examples that omit `role`.
 */
export function renderTaskDeliverAssetsSystemPrompt(): string {
  if (isBunnyEnglishLocale()) {
    return [
      '# Bunny Task Deliverable Markup (Overrides Generic Media Examples)',
      'Because this session is a task assigned by Bunny, every `<media />` tag inside `<deliver-assets>` MUST declare an explicit `role` attribute — this overrides any generic `<deliver-assets>` examples above that omit `role`:',
      '- Final files meant for the user to open or use MUST set `role="deliverable"` and be listed first:',
      '```xml',
      '<deliver-assets>',
      '<media role="deliverable" type="file" src="/abs/path/to/index.html" caption="Entry file for the user" />',
      '<media role="deliverable" type="link" src="https://example.com/doc" name="Document title" />',
      '<media role="evidence" type="image" src="/abs/path/to/verify.png" caption="Verification screenshot" />',
      '</deliver-assets>',
      '```',
      '- Verification screenshots, snapshots, and replaced versions MUST set `role="evidence"`.',
      '- Omit scripts, logs, and temporary files. Files without `role="deliverable"` are NOT automatically shown as deliverable cards to the user.',
    ].join('\n');
  }
  return [
    '# Bunny 任务交付物标记规范（覆盖通用媒体输出示例）',
    '本会话是 Bunny 派出的任务，`<deliver-assets>` 内的每个 `<media />` 标签都**必须显式填写 `role` 属性**——此规则覆盖上方通用系统提示词中不带 `role` 的默认示例：',
    '- 给用户直接查看或使用的最终产物必须写 `role="deliverable"` 并排在最前：',
    '```xml',
    '<deliver-assets>',
    '<media role="deliverable" type="file" src="/abs/path/to/index.html" caption="用户打开的入口文件" />',
    '<media role="deliverable" type="link" src="https://example.com/doc" name="在线文档名称" />',
    '<media role="evidence" type="image" src="/abs/path/to/verify.png" caption="核对验收截图" />',
    '</deliver-assets>',
    '```',
    '- 用来核对的截图、快照、被替换的旧版必须写 `role="evidence"`。',
    '- 脚本、日志、临时文件不要列出。未标 `role="deliverable"` 的文件默认不会自动作为交付物卡片展示给用户。',
  ].join('\n');
}

export function renderExecutionReminder(reminder: ExecutionReminderText): string {
  return isBunnyEnglishLocale()
    ? renderExecutionReminderEn(reminder)
    : renderExecutionReminderZh(reminder);
}

/**
 * Where the task's files go. A project task is told its execution directory, and whether that
 * is a worktree of its own or the user's project itself.
 */
function workingDirectoryRule(
  directory: ExecutionReminderText['workingDirectory'],
  en: boolean,
): string {
  if (en) {
    if (!directory)
      return "- Place files in your current working directory and follow the project's own rules.";
    if (directory.worktree)
      return `- Execution directory: ${directory.dir}, an isolated worktree created for you in this project that does not affect the user's main workspace. Place files here and follow the project's own rules.`;
    return `- Execution directory: ${directory.dir}, which is the user's project directory itself without an isolated worktree: your changes land directly on the user's project files. Place files here and follow the project's own rules. Read-only tasks proceed as normal; if you need to modify tracked product code in this repository, create a worktree under .worktrees/ via git worktree add first and edit there rather than modifying the main directory directly, and state the worktree path and branch name in your final reply.`;
  }
  if (!directory) return '- 文件放在你当前的工作目录里，遵守项目自己的规则。';
  if (directory.worktree)
    return `- 执行目录：${directory.dir}，是这个项目给你的独立工作树，不影响用户的主工作区。文件放在这里，遵守项目自己的规则。`;
  return `- 执行目录：${directory.dir}，就是用户的项目目录本身，没有独立工作树：你的改动直接落在用户的项目文件上。文件放在这里，遵守项目自己的规则。只读的任务照常做；要修改这个仓库里已跟踪的产品代码时，先在仓库的 .worktrees/ 下自己 git worktree add 一个工作树，在里面改，不要直接改主目录；最后一条回复里写清工作树路径和分支名。`;
}

/** The global constraints of Bunny's ledger a task follows (working-state/render.ts). */
/** @internal */
export const GLOBAL_CONSTRAINTS_TITLE = '用户的现行约束（Bunny 的近期约定）：';
const GLOBAL_CONSTRAINTS_TITLE_EN = "User's active constraints (Bunny's recent agreements):";
export function resolveGlobalConstraintsTitle(): string {
  return isBunnyEnglishLocale() ? GLOBAL_CONSTRAINTS_TITLE_EN : GLOBAL_CONSTRAINTS_TITLE;
}

export function globalConstraintLine(entry: {
  readonly kind?: 'constraint' | 'correction';
  readonly text: string;
  readonly replaces?: string;
  readonly expiresAtMs?: number;
}): string {
  const details: string[] = [];
  if (isBunnyEnglishLocale()) {
    if (entry.kind === 'correction' && entry.replaces) details.push(`Do not: ${entry.replaces}`);
    if (entry.expiresAtMs !== undefined) details.push(`expires ${ledgerLocalTime(entry.expiresAtMs)}`);
    return `- ${entry.text}${details.length ? ` (${details.join('; ')})` : ''}`;
  }
  if (entry.kind === 'correction' && entry.replaces) details.push(`不要再：${entry.replaces}`);
  if (entry.expiresAtMs !== undefined) details.push(`到期 ${ledgerLocalTime(entry.expiresAtMs)}`);
  return `- ${entry.text}${details.length ? `（${details.join('；')}）` : ''}`;
}

// Refusals.

/** A task asked to start more work beside it (session-system/assignment-tasks/). */
const NESTED_TASK_REFUSAL =
  '任务会话不能再派任务：需要拆分请用子 Agent（task 工具）在本会话内完成，或在结果里说明交给 Bunny 决定';
export function resolveNestedTaskRefusal(): string {
  return isBunnyEnglishLocale()
    ? 'Task sessions cannot dispatch further Bunny tasks: use sub-Agents (the task tool) within this session to split work, or explain in your result so Bunny can decide'
    : NESTED_TASK_REFUSAL;
}

/** A task tried to message Bunny's conversation (session-system/session-send/). */
const TASK_TO_COORDINATOR_REFUSAL =
  '任务会话不能给 Bunny 的对话发消息：这一轮结束后结果会自动回传给 Bunny，要交代的写进最终回复。';
export function resolveTaskToCoordinatorRefusal(): string {
  return isBunnyEnglishLocale()
    ? 'Task sessions cannot send messages to Bunny’s conversation: your result is sent back to Bunny automatically when this round finishes, so include anything to report in your final reply.'
    : TASK_TO_COORDINATOR_REFUSAL;
}

/** A task tried to write a space's own files (assignment/permission/protected-paths.ts). */
const PERMISSION_TASK_SPACE_FILES =
  '这里用不了：事项的 context.md、meta.json、data/ 和 .db/ 只由 Bunny 维护，任务里只能读。要记的决定或产出写在最后的回复里，Bunny 核对后会更新 context.md。';
export function resolvePermissionTaskSpaceFiles(): string {
  return isBunnyEnglishLocale()
    ? 'Not allowed here: an item’s context.md, meta.json, data/, and .db/ are maintained solely by Bunny and are read-only in tasks. Put any decisions or deliverables to record in your final reply; Bunny will update context.md after verification.'
    : PERMISSION_TASK_SPACE_FILES;
}

const TASK_OUTPUT_LIMIT_CONTINUATION_ZH = wrapSystemReminder([
  '上一条回复因单次输出长度上限被截断，已输出的半截正文保留在上方。不要从头重写或重复已输出部分：请紧接截断点继续完成剩余正文、代码或工具调用，确保需要交付的文件已完整落盘并校验无误后再结束本轮。',
]);

const TASK_OUTPUT_LIMIT_CONTINUATION_EN = wrapSystemReminder([
  'Your previous response was cut off by the single-response output token limit; the partial text already produced is kept above. Do not start over or repeat what was already written: continue directly from the cut-off point to finish any remaining text, code, or tool calls, and verify that all deliverable files are written completely to disk before ending this round.',
]);

export function resolveTaskOutputLimitContinuationPrompt(): string {
  return isBunnyEnglishLocale()
    ? TASK_OUTPUT_LIMIT_CONTINUATION_EN
    : TASK_OUTPUT_LIMIT_CONTINUATION_ZH;
}

const TASK_TRUNCATED_TOOL_CALL_RETRY_ZH = wrapSystemReminder([
  '上一条回复在生成工具调用参数时因单次输出长度上限被截断，该残缺工具调用未被执行且该条响应已丢弃。请更精简地重新输出或将大型写入拆分为小步完成，确保工具参数完整闭合。',
]);

const TASK_TRUNCATED_TOOL_CALL_RETRY_EN = wrapSystemReminder([
  'Your previous response hit the single-response output token limit in the middle of a tool call; that incomplete tool call was not executed and the cut-off response was discarded. Retry more concisely or split large writes into smaller steps so every tool call is complete.',
]);

export function resolveTaskTruncatedToolCallRetryPrompt(): string {
  return isBunnyEnglishLocale()
    ? TASK_TRUNCATED_TOOL_CALL_RETRY_EN
    : TASK_TRUNCATED_TOOL_CALL_RETRY_ZH;
}
