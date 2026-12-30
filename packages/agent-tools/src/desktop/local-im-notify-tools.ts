/**
 * `listIMBots` / `sendIMMsg` — proactive IM notification through the bots this
 * device already bound (Feishu / Telegram / WeChat / QQ / WeCom / DingTalk / Slack).
 *
 * The tool layer owns everything that can be decided without the channel
 * subsystem: the flat `content` schema, strict per-type validation, and the
 * workspace fence on `files[].path` (`resolveWithinWorkspace`). The host
 * adapter only ever receives absolute paths that already passed that fence,
 * picks the bot, resolves the recipient and performs the sends.
 *
 * Both tools are on-demand: they never enter the default tool list, and a PTC
 * turn reaches them inside `run_code` like the cron tools.
 */
import { stat } from 'node:fs/promises';

import { defineRuntimeTool, type ToolResult } from '@mavis/agent-core/tools';
import { Type } from '@sinclair/typebox';

import { resolveWithinWorkspace } from './path-guard.js';
import type { LocalRuntimeTool, LocalRuntimeToolContext } from './types.js';

/** Content shape a bot platform accepts. Kept a string union on the wire. */
export type LocalImNotifyContentType = 'feishu_card' | 'telegram_rich' | 'text';

export const LOCAL_IM_NOTIFY_CONTENT_TYPES: readonly LocalImNotifyContentType[] = [
  'feishu_card',
  'telegram_rich',
  'text',
];

/** Feishu Card 2.0 header colours accepted by `content.color`. */
export const FEISHU_CARD_COLORS = [
  'blue',
  'wathet',
  'turquoise',
  'green',
  'yellow',
  'orange',
  'red',
  'carmine',
  'violet',
  'purple',
  'indigo',
  'grey',
] as const;

export type FeishuCardColor = (typeof FEISHU_CARD_COLORS)[number];

export interface LocalImNotifyContentInput {
  readonly type: LocalImNotifyContentType;
  /** `feishu_card` only; required for that type. */
  readonly title?: string;
  /** `feishu_card` only; defaults to `blue`. */
  readonly color?: FeishuCardColor;
  /** `feishu_card` and `telegram_rich`; required for those types. */
  readonly markdown?: string;
  /** `text` only; required for that type. */
  readonly text?: string;
}

export interface LocalImNotifyFileInput {
  /** Absolute path, already validated to live inside the session workspace. */
  readonly path: string;
  readonly name?: string;
}

export interface LocalImNotifySendInput {
  readonly content: LocalImNotifyContentInput;
  readonly files: readonly LocalImNotifyFileInput[];
  /** `bot_id` from `listIMBots`; omitted means the current Agent's only bound bot. */
  readonly bot?: string;
  /** `private` (default) or an allowed group id. */
  readonly target?: string;
}

export interface LocalImNotifyListInput {
  /** Agent name (internal or display name) to filter by, or `'all'` for every Agent; omitted means the current Agent. */
  readonly agent?: string;
}

export type LocalImNotifyFileStatus = 'sent' | 'skipped' | 'failed';

export interface LocalImNotifyFileResult {
  readonly path: string;
  readonly status: LocalImNotifyFileStatus;
  readonly code?: string;
  readonly message?: string;
}

export type LocalImNotifyStatus = 'sent' | 'partial' | 'failed';

/**
 * Whether the body reached the user. `partial` means the platform accepted the
 * first `content_sent_messages` messages and then refused the rest.
 */
export type LocalImNotifyContentDelivery = 'sent' | 'partial' | 'failed';

export interface LocalImNotifySendResult {
  readonly ok: boolean;
  readonly status: LocalImNotifyStatus;
  readonly bot_id?: string;
  readonly platform?: string;
  readonly target?: string;
  readonly content?: LocalImNotifyContentDelivery;
  /** Set only with `content: 'partial'`: body messages the user already has. */
  readonly content_sent_messages?: number;
  readonly code?: string;
  readonly message?: string;
  readonly files?: readonly LocalImNotifyFileResult[];
}

export interface LocalImNotifyBotGroup {
  readonly group_id: string;
  readonly name?: string;
}

export interface LocalImNotifyBotPrivate {
  readonly sendable: boolean;
  readonly reason?: string;
}

/** How a bot's group traffic is configured; WeChat has no group conversations here. */
export type LocalImNotifyGroupPolicy = 'disabled' | 'allowlist' | 'all';

export interface LocalImNotifyBotView {
  readonly bot_id: string;
  readonly platform: string;
  readonly content_type: LocalImNotifyContentType;
  readonly bot_name?: string;
  readonly agent: string;
  /** Agent display name; omitted when unknown or identical to `agent`. */
  readonly agent_display_name?: string;
  readonly private: LocalImNotifyBotPrivate;
  readonly groups: readonly LocalImNotifyBotGroup[];
  /** Only for platforms with group chats (Feishu, Telegram, Slack). */
  readonly group_policy?: LocalImNotifyGroupPolicy;
  /** The `access-control.yaml` entry key for this bot; only for Feishu, Telegram, and Slack. */
  readonly access_control_key?: string;
}

/** Host capability behind both tools; absent on hosts without IM. */
export interface LocalImNotifyAdapter {
  listBots(
    ctx: LocalRuntimeToolContext,
    input?: LocalImNotifyListInput,
    signal?: AbortSignal,
  ): Promise<readonly LocalImNotifyBotView[]>;
  send(
    ctx: LocalRuntimeToolContext,
    input: LocalImNotifySendInput,
    signal?: AbortSignal,
  ): Promise<LocalImNotifySendResult>;
}

export const LIST_IM_BOTS_TOOL_NAME = 'listIMBots';
export const SEND_IM_MSG_TOOL_NAME = 'sendIMMsg';

/** Error codes this layer can produce; the host owns the remaining ones. */
export const LOCAL_IM_NOTIFY_TOOL_CODES = {
  contentInvalid: 'CONTENT_INVALID',
  fileNotFound: 'FILE_NOT_FOUND',
  fileEmpty: 'FILE_EMPTY',
  fileOutsideWorkspace: 'FILE_OUTSIDE_WORKSPACE',
  sendFailed: 'SEND_FAILED',
} as const;

const LIST_DESCRIPTION =
  'List the IM bots bound on this device (Feishu, Telegram, WeChat, QQ, WeCom, DingTalk, Slack), one entry per bot. ' +
  'Each entry has bot_id, platform, content_type (the content.type sendIMMsg needs for that platform), bot_name when the platform reports one, ' +
  'agent (the internal Agent name), agent_display_name when the host resolves a different display name for it, ' +
  'private.sendable with a reason when a private message cannot be sent right now, and groups. ' +
  'For Feishu, Telegram, and Slack bots, group_policy is disabled (default empty allowlist), allowlist, or all, access_control_key is the entry key in <activeDataDir>/access-control.yaml, and groups lists only explicitly allowed groups (all lists none because proactive notifications require an explicit group allowlist). ' +
  'By default (when agent is omitted) it lists only the bots bound to the current Agent. ' +
  'Pass an Agent name (internal name or display name) to inspect a specific Agent, or "all" to list bound bots across all Agents on this device — ' +
  'for example when the current Agent has no matching bound bot, or when the user asks for another Agent\'s bot or all channels. ' +
  'Prefer a bot bound to the current Agent when one is available; when unsure, omit bot in sendIMMsg and the system uses the only bot bound to the current Agent. ' +
  'Call this before sendIMMsg whenever the platform of the bot is not already known.';

const SEND_DESCRIPTION = [
  'Send a one-way notification through an IM bot already bound on this device, to the bot owner in private or to an allowed group.',
  'It only sends: no reply comes back through this tool, so use ask_user when the user has to answer.',
  'A session started from IM already delivers its final reply to that conversation; do not use this tool for it.',
  '',
  'content.type must match the platform of the bot, otherwise the call is refused with CONTENT_TYPE_MISMATCH:',
  `feishu_card (Feishu) needs title and markdown, and takes an optional color (${FEISHU_CARD_COLORS.join(', ')}; default ${FEISHU_CARD_COLORS[0]}).`,
  'Feishu renders headings, lists, code blocks, tables, coloured text, text tags and Feishu emoji; task lists (- [ ]) are not supported.',
  'telegram_rich (Telegram) needs markdown. Telegram renders headings, lists, code blocks, tables, highlight, hidden text and collapsible blocks.',
  'Do not write a <footer> block yourself; the source line is appended for you.',
  'text (WeChat, QQ, WeCom, DingTalk, Slack) needs text and is delivered as plain text.',
  'Write the notification in the language of the request it answers.',
  '',
  'files are files inside the workspace of the current session, absolute or relative to it; each one is sent as its own message after the content.',
  'A file outside the workspace, a URL, a directory or an empty file is not sent and is reported per file; the other files still go out.',
  'Keeping files to about 9 and a Feishu title to about 30 characters reads better, but neither is enforced.',
  'Put images in files rather than in the body.',
  '',
  'bot is a bot_id from listIMBots. Prefer a bot bound to the current Agent when one is available (the default listIMBots scope); ' +
  'when unsure, omit bot and the system uses the only bot bound to the current Agent.',
  'target is private (default) or a group id from listIMBots; send to a group only when the user explicitly asked for it.',
  'A group id works only when listed in groups (group_policy: "allowlist"). If the user asked to send to a Feishu, Telegram, or Slack channel/group that is not yet allowed: when the group id is unknown, have the user add the bot to that group/channel and @mention it once so the denied inbound event logs chatId in <activeDataDir>/v2/observability/logs/im-runtime-*.log; then confirm with the user via ask_user (naming the group and bot) before adding the group id to accessControl[access_control_key].allowedGroups in <activeDataDir>/access-control.yaml (reloaded automatically on save, no restart needed). Write every group id as a quoted string (for example "-5174547534" or "C01234567") so IDs stay strings. Never edit access-control.yaml without explicit user confirmation, and never read bot credentials or probe local ports to bypass the group gate.',
  '',
  'WeChat usually allows about 10 consecutive messages per user message (the body and each file count as one); once used up the user has to send a new message in WeChat.',
  'On RATE_LIMITED or WECHAT_CONTEXT_EXPIRED do not retry in a loop: wait as the message says, or ask the user to send a new message in WeChat. On SEND_TIMEOUT the platform may already have accepted the request, so confirm before resending.',
  'Returns status sent, partial (content sent, some files not) or failed, with one result per file in the order the files were passed.',
  'On failed no file was sent at all.',
  'On failed, content tells you about the body: failed means none of it went out, while partial means the first content_sent_messages messages already reached the user ' +
  'and only the rest was refused. Never resend the whole body in that case; continue from what is missing.',
  'On partial the body has already been delivered in full: never send it again, only deal with the files that did not go out.',
].join('\n');

const contentSchema = Type.Object(
  {
    type: Type.String({
      enum: [...LOCAL_IM_NOTIFY_CONTENT_TYPES],
      description:
        'Content shape, which must match the platform of the bot: feishu_card, telegram_rich or text.',
    }),
    title: Type.Optional(
      Type.String({
        description: 'feishu_card only, and required for it. Around 30 characters reads best.',
      }),
    ),
    color: Type.Optional(
      Type.String({
        enum: [...FEISHU_CARD_COLORS],
        description: 'feishu_card only. Header colour; defaults to blue.',
      }),
    ),
    markdown: Type.Optional(
      Type.String({
        description: 'feishu_card and telegram_rich, and required for both.',
      }),
    ),
    text: Type.Optional(
      Type.String({ description: 'text only, and required for it. Delivered verbatim.' }),
    ),
  },
  {
    description:
      'Notification body. The fields a type needs are validated when the call runs; the extra fields of the other types are ignored.',
  },
);

const fileSchema = Type.Object(
  {
    path: Type.String({
      description:
        'File inside the workspace of the current session, absolute or relative to it. URLs are refused.',
    }),
    name: Type.Optional(Type.String({ description: 'Display name for the attachment.' })),
  },
  { additionalProperties: false },
);

export const ListImBotsToolDef = {
  name: LIST_IM_BOTS_TOOL_NAME,
  loading: 'on_demand' as const,
  description: LIST_DESCRIPTION,
  schema: Type.Object(
    {
      agent: Type.Optional(
        Type.String({
          description:
            'Agent whose bound bots to list (internal Agent name or display name), or "all" for every Agent on this device. Omit to list only the current Agent\'s bound bots.',
        }),
      ),
    },
    { additionalProperties: false },
  ),
};

export const SendImMsgToolDef = {
  name: SEND_IM_MSG_TOOL_NAME,
  loading: 'on_demand' as const,
  description: SEND_DESCRIPTION,
  schema: Type.Object(
    {
      content: contentSchema,
      files: Type.Optional(
        Type.Array(fileSchema, {
          description:
            'Files from the workspace of the current session, each sent as its own message after the content. Around 9 reads best.',
        }),
      ),
      bot: Type.Optional(
        Type.String({
          description:
            'bot_id from listIMBots. Omit to use the only bot bound to the current Agent.',
        }),
      ),
      target: Type.Optional(
        Type.String({
          description:
            'private (default) for the bot owner, or a group id from listIMBots.',
        }),
      ),
    },
    { additionalProperties: false },
  ),
};

type FileRejection = {
  readonly path: string;
  readonly code: string;
  readonly message: string;
};

type AcceptedFile = {
  readonly reportedPath: string;
  readonly absolutePath: string;
};

/**
 * One `files[]` entry, kept in the order the model passed it so the per-file
 * results read back the same way the call listed them.
 */
export interface NotifyFileEntry {
  readonly index: number;
  /** Path the result reports: the resolved absolute path, or the raw input. */
  readonly reportedPath: string;
  /** Absolute path once the workspace fence accepted it. */
  readonly absolutePath?: string;
  readonly name?: string;
  /** Set when this layer refused the entry before the host saw it. */
  readonly rejection?: { readonly code: string; readonly message: string };
}

/** Reject anything that is not a path on this machine before touching the fence. */
function looksLikeUrl(value: string): boolean {
  return /^[a-z][a-z0-9+.-]*:\/\//iu.test(value);
}

async function resolveNotifyFile(
  rawPath: unknown,
  workspaceRoot: string,
): Promise<{ accepted: AcceptedFile } | { rejected: FileRejection }> {
  const reportedPath = typeof rawPath === 'string' ? rawPath : '';
  const trimmed = reportedPath.trim();
  if (!trimmed) {
    return {
      rejected: {
        path: reportedPath,
        code: LOCAL_IM_NOTIFY_TOOL_CODES.fileNotFound,
        message: 'files[].path must be a non-empty path.',
      },
    };
  }
  if (looksLikeUrl(trimmed)) {
    return {
      rejected: {
        path: trimmed,
        code: LOCAL_IM_NOTIFY_TOOL_CODES.fileOutsideWorkspace,
        message: 'Only files inside the workspace of the current session can be sent.',
      },
    };
  }

  let absolutePath: string;
  try {
    absolutePath = await resolveWithinWorkspace(trimmed, workspaceRoot);
  } catch {
    return {
      rejected: {
        path: trimmed,
        code: LOCAL_IM_NOTIFY_TOOL_CODES.fileOutsideWorkspace,
        message: 'Only files inside the workspace of the current session can be sent.',
      },
    };
  }

  let stats: Awaited<ReturnType<typeof stat>>;
  try {
    stats = await stat(absolutePath);
  } catch {
    return {
      rejected: {
        path: absolutePath,
        code: LOCAL_IM_NOTIFY_TOOL_CODES.fileNotFound,
        message: 'The file does not exist.',
      },
    };
  }
  if (!stats.isFile()) {
    return {
      rejected: {
        path: absolutePath,
        code: LOCAL_IM_NOTIFY_TOOL_CODES.fileNotFound,
        message: 'Only a regular file can be sent.',
      },
    };
  }
  if (stats.size === 0) {
    return {
      rejected: {
        path: absolutePath,
        code: LOCAL_IM_NOTIFY_TOOL_CODES.fileEmpty,
        message: 'An empty file is refused by the platform.',
      },
    };
  }
  return { accepted: { reportedPath: absolutePath, absolutePath } };
}

function invalidContent(message: string): ToolResult {
  return notifyResult(
    SEND_IM_MSG_TOOL_NAME,
    {
      ok: false,
      status: 'failed',
      code: LOCAL_IM_NOTIFY_TOOL_CODES.contentInvalid,
      message,
    },
    true,
  );
}

/**
 * Strict per-type validation of the flat `content` object. The platform is
 * unknown here, so this only checks the fields the declared type needs.
 */
export function validateNotifyContent(
  raw: unknown,
): { content: LocalImNotifyContentInput } | { message: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { message: 'content must be an object.' };
  }
  const record = raw as Record<string, unknown>;
  const type = record.type;
  if (
    typeof type !== 'string' ||
    !LOCAL_IM_NOTIFY_CONTENT_TYPES.includes(type as LocalImNotifyContentType)
  ) {
    return {
      message: `content.type must be one of ${LOCAL_IM_NOTIFY_CONTENT_TYPES.join(', ')}.`,
    };
  }
  const readText = (key: string): string | undefined => {
    const value = record[key];
    return typeof value === 'string' && value.trim() ? value : undefined;
  };

  if (type === 'feishu_card') {
    const title = readText('title');
    const markdown = readText('markdown');
    if (!title) return { message: 'content.title is required for feishu_card.' };
    if (!markdown) return { message: 'content.markdown is required for feishu_card.' };
    const color = record.color;
    if (color !== undefined) {
      if (typeof color !== 'string' || !FEISHU_CARD_COLORS.includes(color as FeishuCardColor)) {
        return { message: `content.color must be one of ${FEISHU_CARD_COLORS.join(', ')}.` };
      }
    }
    return {
      content: {
        type,
        title,
        markdown,
        ...(color === undefined ? {} : { color: color as FeishuCardColor }),
      },
    };
  }

  if (type === 'telegram_rich') {
    const markdown = readText('markdown');
    if (!markdown) return { message: 'content.markdown is required for telegram_rich.' };
    return { content: { type, markdown } };
  }

  const text = readText('text');
  if (!text) return { message: 'content.text is required for text.' };
  return { content: { type: 'text', text } };
}

function notifyResult(
  toolName: string,
  payload: Record<string, unknown>,
  isError: boolean,
): ToolResult {
  const text = JSON.stringify(payload);
  return {
    tool_name: toolName,
    text,
    content: [{ type: 'text', text }],
    details: { output: payload },
    // Always explicit: a `partial` send has to read as "not an error", otherwise
    // the model is invited to send a body that already went out.
    isError,
    // The payload is written whole on every path, so the completeness statement
    // desktopToolOk also writes is what makes `r.status` read `complete` in run_code.
    programmatic: { data: payload, completeness: { truncated: false } },
  };
}

export function buildLocalImNotifyTools(deps: {
  adapter: LocalImNotifyAdapter;
  workspaceRoot: string;
}): LocalRuntimeTool[] {
  const listTool = defineRuntimeTool<
    typeof ListImBotsToolDef.schema,
    LocalRuntimeToolContext
  >({
    ...ListImBotsToolDef,
    execute: async (ctx, input, signal): Promise<ToolResult> => {
      try {
        const agent =
          typeof input.agent === 'string' && input.agent.trim() ? input.agent.trim() : undefined;
        const bots = await deps.adapter.listBots(ctx, agent ? { agent } : undefined, signal);
        return notifyResult(LIST_IM_BOTS_TOOL_NAME, { ok: true, bots }, false);
      } catch (error) {
        return notifyResult(
          LIST_IM_BOTS_TOOL_NAME,
          {
            ok: false,
            code: LOCAL_IM_NOTIFY_TOOL_CODES.sendFailed,
            message: error instanceof Error ? error.message : String(error),
          },
          true,
        );
      }
    },
  }) as LocalRuntimeTool;

  const sendTool = defineRuntimeTool<typeof SendImMsgToolDef.schema, LocalRuntimeToolContext>(
    {
      ...SendImMsgToolDef,
      execute: async (ctx, input, signal): Promise<ToolResult> => {
        const validated = validateNotifyContent(input.content);
        if ('message' in validated) return invalidContent(validated.message);

        const rawFiles = Array.isArray(input.files) ? input.files : [];
        const entries: NotifyFileEntry[] = [];
        for (const [index, raw] of rawFiles.entries()) {
          const record =
            raw && typeof raw === 'object' && !Array.isArray(raw)
              ? (raw as Record<string, unknown>)
              : {};
          const name = typeof record.name === 'string' ? record.name.trim() : '';
          const outcome = await resolveNotifyFile(record.path, deps.workspaceRoot);
          if ('rejected' in outcome) {
            entries.push({
              index,
              reportedPath: outcome.rejected.path,
              ...(name ? { name } : {}),
              rejection: { code: outcome.rejected.code, message: outcome.rejected.message },
            });
            continue;
          }
          entries.push({
            index,
            reportedPath: outcome.accepted.reportedPath,
            absolutePath: outcome.accepted.absolutePath,
            ...(name ? { name } : {}),
          });
        }
        const accepted = entries.filter((entry) => entry.rejection === undefined);

        const bot = typeof input.bot === 'string' && input.bot.trim() ? input.bot.trim() : undefined;
        const target =
          typeof input.target === 'string' && input.target.trim() ? input.target.trim() : undefined;

        let hostResult: LocalImNotifySendResult;
        try {
          hostResult = await deps.adapter.send(
            ctx,
            {
              content: validated.content,
              files: accepted.map((entry) => ({
                path: entry.absolutePath ?? entry.reportedPath,
                ...(entry.name ? { name: entry.name } : {}),
              })),
              ...(bot ? { bot } : {}),
              ...(target ? { target } : {}),
            },
            signal,
          );
        } catch (error) {
          hostResult = {
            ok: false,
            status: 'failed',
            code: LOCAL_IM_NOTIFY_TOOL_CODES.sendFailed,
            message: error instanceof Error ? error.message : String(error),
          };
        }

        // Only `failed` is an error. `partial` means the body already went out,
        // so flagging it would invite the model to send the body a second time.
        const merged = mergeSendResult(hostResult, entries);
        return notifyResult(
          SEND_IM_MSG_TOOL_NAME,
          merged,
          (merged.status as string | undefined) === 'failed',
        );
      },
    },
  ) as LocalRuntimeTool;

  return [listTool, sendTool];
}

/**
 * Folds the workspace rejections this layer produced into the host result,
 * keeps the per-file results in the order the call listed them, and recomputes
 * `ok` / `status` over the whole file list.
 */
export function mergeSendResult(
  host: LocalImNotifySendResult,
  entries: readonly NotifyFileEntry[],
): Record<string, unknown> {
  const rejectionResult = (entry: NotifyFileEntry): LocalImNotifyFileResult => ({
    path: entry.reportedPath,
    status: 'skipped',
    code: entry.rejection?.code ?? LOCAL_IM_NOTIFY_TOOL_CODES.fileNotFound,
    message: entry.rejection?.message ?? 'The file was refused before it was sent.',
  });

  const rejectedResults = entries
    .filter((entry) => entry.rejection !== undefined)
    .map(rejectionResult);

  if (host.status === 'failed') {
    // Nothing was attempted for the accepted files: the content never went out.
    return {
      ...host,
      ...(rejectedResults.length > 0 ? { files: rejectedResults } : {}),
    };
  }

  // The host produces exactly one result per accepted file, in the order they
  // were passed, so the nth accepted entry takes the nth host result. Matching
  // by path would collapse two results into one whenever the same file is sent
  // twice, which is a legitimate call.
  const hostFiles = host.files ?? [];
  let hostIndex = 0;
  const merged: LocalImNotifyFileResult[] = entries.map((entry) => {
    if (entry.rejection) return rejectionResult(entry);
    const hostFile = hostFiles[hostIndex];
    hostIndex += 1;
    return (
      hostFile ?? {
        path: entry.reportedPath,
        status: 'skipped',
        code: LOCAL_IM_NOTIFY_TOOL_CODES.sendFailed,
        message: 'The host reported no result for this file.',
      }
    );
  });

  const allSent = merged.every((file) => file.status === 'sent');
  const status: LocalImNotifyStatus = allSent ? 'sent' : 'partial';
  return {
    ...host,
    ok: allSent,
    status,
    ...(merged.length > 0 ? { files: merged } : {}),
  };
}

/** @internal exported for the focused unit suite. */
export const __testing = { resolveNotifyFile, looksLikeUrl };
