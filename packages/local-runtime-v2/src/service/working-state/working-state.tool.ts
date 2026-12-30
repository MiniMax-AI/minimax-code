import { defineRuntimeTool } from '@mavis/agent-core/tools';
import { isBunnyEnglishLocale } from '@mavis/shared/bunny-task-report';
import { Type } from '@sinclair/typebox';
import type { WorkingStateEntry, WorkingStateSource } from './contracts.js';
import { WORKING_STATE_TOOL_NAME } from './contracts.js';
import type { WorkingStateService } from './working-state.service.js';

/** Where Bunny's tool call comes from; bound by composition to the Bunny main session. */
export interface WorkingStateToolSource {
  /** Throws unless the session is Bunny's active main conversation. */
  requireMain(sessionId: string): void;
  /** The latest message the user typed, the source of a front write. */
  latestUser(sessionId: string): { readonly messageId: string; readonly atMs: number } | undefined;
}

/** @internal Exported only for focused tests. */
export const WORKING_STATE_TOOL_DESCRIPTION = [
  '读写工作状态账本（近期约定）。什么时候写、什么不进账本，见系统提示的 <memory> 和 <ask_user>。',
  'action：add 新增，必填 kind、text；kind 取 correction（纠正）、constraint（约束）、open_question（待答问题）、context_gap（已说定、还没写进事项 context.md 的决定）；scope 默认 global，四种 kind 均可传 space:<事项 ID> 绑定活跃事项；expires_at 可选，ISO 8601 时间，到期自动关闭。用户纠正时，text 写新做法，replaces 写被否定的做法。text 用用户原话的语言写，名字、编号、数字和带名字的说法照原文写，不要翻译（“Atlas board”不写成“Atlas 看板”）。',
  'update 改写一条现行条目，必填 entry_id、text，可选 scope（省略时沿用原条目的 scope，传 global 或 space:<事项 ID> 可迁移作用域）：text 写完整的现行规则，例外也写进去（如“周报一律不抄送客户，只有季度总结可以抄送”）；旧条目变为已替代，返回新条目。close 关闭一条现行条目，必填 entry_id、reason（answered 已回答、done 已完成、withdrawn 撤回）；answered、withdrawn 还必填 note：answered 写用户的回答，withdrawn 写这条为什么不再适用。关闭的条目连同 note 在账本里再列 7 天。update 和 close 的 text、note 保留原条目里的名字和编号，之后按名字问起才对得上。',
  'context_gap 用 bunny_task_space_context_write 写进事项 context.md 的“已定事项”后，当轮用 close（done）关闭这条条目。',
  'list 只读，可按 kind、scope、status（active、superseded、done）过滤，返回条目和账本版本；注入因篇幅截掉的条目用它读全。',
  'add、update、close 写入的 text、replaces、note 在写库前过一遍内容审核：账本每轮都会重新注入，被拦下的说法会在之后每一轮把整轮卡死，而那时已经没人能改写它。审核命中时这条不写入（也不会写入一半），只返回被拒字段和长度，不回显原文；把那一处换成中性、概括的说法后重试。',
].join('\n');

function entryView(entry: WorkingStateEntry) {
  return {
    id: entry.id,
    kind: entry.kind,
    scope: entry.scope,
    text: entry.text,
    ...(entry.replaces ? { replaces: entry.replaces } : {}),
    ...(entry.expiresAtMs === undefined
      ? {}
      : { expires_at: new Date(entry.expiresAtMs).toISOString() }),
    ...(entry.supersedes ? { supersedes: entry.supersedes } : {}),
    status: entry.status,
    ...(entry.closeReason ? { close_reason: entry.closeReason } : {}),
    ...(entry.closeNote ? { close_note: entry.closeNote } : {}),
    author: entry.author,
    ...(entry.inferred ? { inferred: true } : {}),
    ...(entry.source ? { source_message_id: entry.source.messageId } : {}),
  };
}

function expiresAt(value: string | undefined): number | undefined {
  if (value === undefined || value === '') return undefined;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) throw new Error('expires_at must be an ISO 8601 time');
  return ms;
}

interface WorkingStateToolArgs {
  readonly action: 'add' | 'update' | 'close' | 'list';
  readonly entry_id?: string;
  readonly kind?: string;
  readonly text?: string;
  readonly replaces?: string;
  readonly scope?: string;
  readonly expires_at?: string;
  readonly reason?: string;
  readonly note?: string;
  readonly status?: string;
}

function required<T>(value: T | undefined, message: string): T {
  if (value === undefined || value === '') throw new Error(message);
  return value;
}

type ActionRunner = (
  service: WorkingStateService,
  args: WorkingStateToolArgs,
  source: WorkingStateSource | undefined,
  signal: AbortSignal | undefined,
) => unknown | Promise<unknown>;

const ACTIONS: Record<WorkingStateToolArgs['action'], ActionRunner> = {
  list: (service, args) => ({
    revision: service.revision(),
    entries: service
      .list({ kind: args.kind, scope: args.scope, status: args.status })
      .map(entryView),
  }),
  add: async (service, args, source, signal) =>
    entryView(
      await service.add(
        {
          kind: required(args.kind, 'add requires kind and text'),
          text: required(args.text, 'add requires kind and text'),
          scope: args.scope,
          replaces: args.replaces,
          expiresAtMs: expiresAt(args.expires_at),
          source,
        },
        'front',
        signal,
      ),
    ),
  update: async (service, args, source, signal) =>
    entryView(
      await service.update(
        {
          id: required(args.entry_id, 'update requires entry_id and text'),
          text: required(args.text, 'update requires entry_id and text'),
          ...(args.scope === undefined ? {} : { scope: args.scope }),
          ...(args.replaces === undefined ? {} : { replaces: args.replaces }),
          ...(args.expires_at === undefined
            ? {}
            : { expiresAtMs: expiresAt(args.expires_at) ?? null }),
          source,
        },
        'front',
        signal,
      ),
    ),
  close: async (service, args, _source, signal) => {
    const reason = required(args.reason, 'close requires entry_id and reason');
    // The answer, or why a rule no longer applies, is lost unless it is written down here.
    const note =
      reason === 'done'
        ? args.note
        : required(
            args.note?.trim(),
            'close with answered or withdrawn requires note: the answer, or why it no longer applies',
          );
    return entryView(
      await service.close(
        required(args.entry_id, 'close requires entry_id and reason'),
        reason,
        'front',
        { note, signal },
      ),
    );
  },
};

const WORKING_STATE_TOOL_DESCRIPTION_EN = [
  'Read and write the working-state ledger (Recent agreements). See <memory> and <ask_user> in the system prompt for when to write and what stays out of the ledger.',
  'action: add creates an entry and requires kind and text; kind is correction, constraint, open_question, or context_gap (an agreed decision not yet written into the item context.md); scope defaults to global and all four kinds accept space:<item ID> for an active item; expires_at is an optional ISO 8601 timestamp for automatic expiry. On a user correction, put the new practice in text and the rejected practice in replaces. Write text in the language of the user words, keeping names, IDs, numbers, and named expressions verbatim without translating them.',
  'update rewrites an active entry and requires entry_id and text (optional scope keeps the existing scope when omitted, or migrates to global / space:<item ID>): write the complete current rule including any exceptions; the old entry becomes superseded and the new entry is returned. close closes an active entry and requires entry_id and reason (answered, done, or withdrawn); answered and withdrawn also require note (answered records the user answer, withdrawn records why the rule no longer applies). Closed entries and their note remain listed in the ledger for 7 days. Keep names and IDs from the original entry in text and note so later lookups by name still match.',
  'After writing a context_gap into the item context.md Decisions section with bunny_task_space_context_write, close that entry with close (reason: done) in the same turn.',
  'list is read-only, optionally filtered by kind, scope, or status (active, superseded, done), returning entries and the ledger revision; use it to read entries truncated from the injected state block.',
  'text, replaces, and note written by add, update, and close pass pre-write content review before storage: the ledger is re-injected every turn, so a blocked phrasing would stall future turns. When blocked, nothing is written and only the position and length of the refused span are returned without echoing the text; rephrase that span neutrally and retry.',
].join('\n');

/** Bunny's front tool over the ledger; bound only to Bunny's main conversation. */
export function createWorkingStateTool(
  service: WorkingStateService,
  source: WorkingStateToolSource,
  identity: { sessionId: string; turnId: string },
) {
  return defineRuntimeTool({
    name: WORKING_STATE_TOOL_NAME,
    source: 'builtin',
    description: isBunnyEnglishLocale()
      ? WORKING_STATE_TOOL_DESCRIPTION_EN
      : WORKING_STATE_TOOL_DESCRIPTION,
    schema: Type.Object(
      {
        action: Type.Union([
          Type.Literal('add'),
          Type.Literal('update'),
          Type.Literal('close'),
          Type.Literal('list'),
        ]),
        entry_id: Type.Optional(Type.String({ minLength: 1, maxLength: 100 })),
        kind: Type.Optional(
          Type.Union(
            ['correction', 'constraint', 'open_question', 'context_gap'].map((kind) =>
              Type.Literal(kind),
            ),
          ),
        ),
        text: Type.Optional(Type.String({ minLength: 1, maxLength: 4000 })),
        replaces: Type.Optional(Type.String({ maxLength: 4000 })),
        scope: Type.Optional(Type.String({ maxLength: 200 })),
        expires_at: Type.Optional(Type.String({ maxLength: 64 })),
        reason: Type.Optional(
          Type.Union([Type.Literal('answered'), Type.Literal('done'), Type.Literal('withdrawn')]),
        ),
        note: Type.Optional(Type.String({ maxLength: 4000 })),
        status: Type.Optional(
          Type.Union([Type.Literal('active'), Type.Literal('superseded'), Type.Literal('done')]),
        ),
      },
      { additionalProperties: false },
    ),
    async execute(context, rawArgs, signal) {
      signal?.throwIfAborted();
      if (context.sessionId !== identity.sessionId || context.turnId !== identity.turnId)
        throw new Error('Wrong Bunny working_state execution context');
      source.requireMain(context.sessionId);
      const message = source.latestUser(context.sessionId);
      const origin = message
        ? { sessionId: context.sessionId, messageId: message.messageId, atMs: message.atMs }
        : undefined;
      const args = rawArgs as WorkingStateToolArgs;
      // The service reviews every text before it writes; a refusal throws here and Bunny reads
      // where the refused span sits (never its characters), so it can reword and retry.
      const result = await ACTIONS[args.action](service, args, origin, signal);
      const text = JSON.stringify(result);
      return { tool_name: WORKING_STATE_TOOL_NAME, text, content: [{ type: 'text', text }] };
    },
  });
}
