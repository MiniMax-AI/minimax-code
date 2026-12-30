import { formatBunnyLink } from '@mavis/shared/bunny-links';
import {
  defineRuntimeTool,
  withProgrammaticResult,
  TURN_TERMINATING_TOOL_RESULT_DETAIL,
  type ToolResult,
} from '@mavis/agent-core/tools';
import { isCoordinatorAgent } from '@mavis/shared/agent-coordination';
import { Type, type Static } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';

import { buildCreateAssignmentRequest } from './local-mavis-bunny.js';
import type {
  AssignmentComputerUseGrant,
  AssignmentOriginChannelAddress,
  LocalMavisSessionAdapter,
  LocalRuntimeTool,
  LocalRuntimeToolContext,
} from './types.js';

/**
 * The IM chat of the current turn, as an address the task can keep. Only
 * routing fields are copied. QQ also needs the incoming message id for reports.
 * Undefined on desktop turns or for an incomplete address.
 * The sender counts as part of the address: the runtime's delivery gate checks a
 * coordinator chat's creator by it, so an address without one could never be
 * answered, and is not kept.
 */
export function assignmentOriginChannel(
  ctx: Pick<LocalRuntimeToolContext, 'channelContext'>,
): AssignmentOriginChannelAddress | undefined {
  return originAddress(ctx.channelContext);
}

/**
 * Where a task created in this Turn answers: the Turn's own IM chat, or else the chat a task
 * report or verdict Turn answers in. Without the second, a fix task Bunny created while
 * reporting to a Feishu chat reported only to the desktop.
 * `assignment_send` keeps reading only the Turn's own chat: a send from a report Turn must not
 * move another task's replies. Nor does a takeover read the report's chat: the runtime keeps the
 * chat of the task it takes over (`followUpOrigin`), which a report Turn must not override.
 */
export function createdTaskOriginChannel(
  ctx: Pick<LocalRuntimeToolContext, 'channelContext' | 'reportReplyChannel'>,
): AssignmentOriginChannelAddress | undefined {
  return assignmentOriginChannel(ctx) ?? originAddress(ctx.reportReplyChannel);
}

function originAddress(channel: object | undefined): AssignmentOriginChannelAddress | undefined {
  if (!channel) return undefined;
  const text = (key: string): string | undefined => {
    const value: unknown = Reflect.get(channel, key);
    return typeof value === 'string' && value.trim() ? value : undefined;
  };
  const platform = text('platform');
  const clientName = text('clientName');
  const chatId = text('chatId');
  const chatType = text('chatType');
  const senderId = text('senderId');
  if (!platform || !clientName || !chatId || !chatType || !senderId) return undefined;
  const threadId = text('threadId');
  const sourceMessageId = platform === 'qq' ? text('sourceMessageId') : undefined;
  return {
    platform,
    clientName,
    chatId,
    chatType,
    senderId,
    ...(threadId ? { threadId } : {}),
    ...(sourceMessageId ? { sourceMessageId } : {}),
  };
}

const requiredText = (description: string) => Type.String({ minLength: 1, description });

/**
 * One completion criterion: plain text, or text with a check the runtime runs on the delivered
 * files by itself. Stored as the text followed by a `⟦check:{json}⟧` mark, which the runtime's
 * review checks (local-runtime-v2 review-checks/done-checks.ts) read back.
 */
const doneWhenItem = Type.Union([
  requiredText('One completion criterion'),
  Type.Object({
    text: requiredText('The criterion, as the user would read it'),
    check: Type.Object(
      {
        kind: Type.Union([
          Type.Literal('file_exists'),
          Type.Literal('contains'),
          Type.Literal('not_contains'),
          Type.Literal('heading'),
        ]),
        file: requiredText('Delivered file name or path the check reads'),
        all: Type.Optional(Type.Array(requiredText('Text that must appear'), { minItems: 1 })),
        any: Type.Optional(Type.Array(requiredText('Text that must not appear'), { minItems: 1 })),
      },
      {
        description:
          'Only for a criterion a machine can decide from file text alone: the file exists, contains (all), does not contain (any) or has headings containing (all). The runtime runs it on the delivered files.',
      },
    ),
  }),
]);

/**
 * Why a check cannot be stored as written, or undefined when it can. `contains` and `heading`
 * need `all`, `not_contains` needs `any`; a check without them is refused here rather than
 * stored as a mark the runtime would read back as plain text.
 */
function checkProblem(item: Static<typeof doneWhenItem>): string | undefined {
  if (typeof item === 'string') return undefined;
  const { kind, file, all, any } = item.check;
  const texts = (list: readonly string[] | undefined) =>
    !!list?.length && list.every((text) => text.trim().length > 0);
  if (!file.trim()) return `done_when check "${kind}" needs a file`;
  if ((kind === 'contains' || kind === 'heading') && !texts(all))
    return `done_when check "${kind}" needs a non-empty "all" list`;
  if (kind === 'not_contains' && !texts(any))
    return 'done_when check "not_contains" needs a non-empty "any" list';
  return undefined;
}

/** A criterion in its stored form: plain text, or text followed by its check mark. */
function storedCriterion(item: Static<typeof doneWhenItem>): string {
  if (typeof item === 'string') return item.trim();
  return `${item.text.trim()} ⟦check:${JSON.stringify(item.check)}⟧`;
}

/**
 * What `bunny.verdictGate` switches.
 *
 * **Off** (the default), dispatching a separate review assignment is disabled: neither
 * `assignment_claim_verdict` nor `assignment_create.review_of` is on the tool surface, and a raw
 * call that still passes `review_of` is rejected with guidance to verify via a `verifier`
 * sub-agent instead.
 *
 * **On** (`bunny.verdictGate: true`), `assignment_claim_verdict` appears with the claim moment in
 * front of its description, and `assignment_create` gains `review_of` with the trigger rule and
 * attachment contract.
 *
 * Which state a build starts in is decided by `isBunnyVerdictGateEnabledInConfig` in
 * `@mavis/config`; this module only renders the state its caller resolved. `deps.verdictGate`
 * absent therefore still means off.
 */
const REVIEW_OF_DESCRIPTION_OFF =
  'Only for independent reviews. The runtime attaches the original goal, completion criteria, final reply and deliverables to the first message. ' +
  'Supply the user request and review priorities. Omit for an ordinary task or when using executor.';
/** When to reach for `review_of` at all, and what filling it costs the checked task. */
const REVIEW_OF_TRIGGER =
  'Decide whether the result needs independent review based on the cost of a mistake. ' +
  'Request a review for deliverables, code changes, publishable documents or pages, and findings you will rely on for a conclusion, recommendation or decision. ' +
  'Skip it for simple lookups, existing records, discussion, direct answers or checks you can finish in one or two tool calls. ' +
  'Do not create a review for every task. Setting this field prevents recording a conclusion for the original task ' +
  'until you claim the verdict with assignment_claim_verdict. ';

const reviewOfProperty = (description: string) =>
  Type.Optional(
    Type.Object(
      {
        session_id: requiredText('Session ID of the task under review'),
        report_key: Type.Optional(
          requiredText('Report key of the specific result under review, if known'),
        ),
      },
      { description },
    ),
  );

/**
 * The files a new task starts with, as local paths. Left out, the runtime hands the task every
 * file the user attached in this Turn: Bunny sees those files but rarely names them, and a task
 * that only gets a description of a screenshot cannot check it. An empty
 * list is how Bunny says "none". The runtime registers each path as an asset of the task's own
 * Session, so the task reads its own copy and never the assigner's.
 */
const createAttachmentPaths = Type.Optional(
  Type.Array(requiredText('Local file path to attach'), {
    description:
      'Omit to attach all images and files supplied by the user this turn. ' +
      'Pass paths to attach only those files, or an empty array to attach none. The task gets its own copies. The response lists them in attachments. ' +
      'Supply readable local regular files. Local grep/glob exclusions apply to secrets (.ssh, .aws, .kube, .env, .env.*, *.key, *.pem, *.p12, *.pfx, .npmrc and private keys such as id_rsa) and repository metadata (.git, .svn, .hg). ' +
      'Files the user attached this turn are exempt from the exclusion list. Earlier attachments are checked against the exclusions and limits; ask the user to attach them again if needed. ' +
      'Each dispatch accepts at most 64 files, up to the receiving system’s per-file limit and 256 MiB total. Other local paths are allowed.',
  }),
);

/**
 * The files the assigner chose to send a task with a follow-up, as local paths. Nothing is
 * added for it: a follow-up mostly moves work along rather than handing over new material.
 */
const attachmentPaths = Type.Optional(
  Type.Array(requiredText('Readable local regular file to attach'), {
    description:
      'Local files to send with the follow-up, usually from the user’s current attachments. ' +
      'Ordinary follow-ups check readability only. External follow-ups also require attachment support and check sensitive paths, size and file origin before sending. ' +
      'Omit or pass an empty array to send no files. The task receives its own copies.',
  }),
);

/**
 * `computer_use` on `assignment_create` / `assignment_send`. The model only relays the user's
 * explicit request; whether it counts is the Turn's trusted `computerUseGrant` state (harness
 * `computer-use-grant-policy.ts`) and, for IM, the runtime's creator check.
 */
const computerUseProperty = Type.Optional(
  Type.Boolean({
    description:
      'Allow this task to operate native desktop apps with Computer Use. Omit by default. ' +
      'Set true only when the user’s own message this turn asks this task to operate a desktop app. ' +
      'On the local MCode desktop app a direct user message qualifies when Computer Use is enabled in Settings; in a Feishu or WeChat direct message with the bot the user must type @computer-use. ' +
      'Other IM platforms, group chats and Remote Control cannot grant; the user sends the request from the MCode desktop app instead. ' +
      'The runtime checks the grant for this turn and, in IM, verifies that the sender created the bot. ' +
      'Grants are rejected in groups and on turns triggered by schedules, task reports or background notifications. ' +
      'Past grants and your own access do not authorize a task. ' +
      'The grant covers only this task. A follow-up needs a fresh user request in that turn. ' +
      'If denied, dispatch without Computer Use or tell the user how to enable or grant it. Do not bypass the refusal.',
  }),
);

const createSchema = Type.Object({
  executor: Type.Optional(
    Type.Object(
      {
        plugin_id: requiredText(
          'External assistant plugin_id from external-assistants. Respect the named choice or match a specific capability to the task. With executor, omit model, effort, agent_name and computer_use. The assistant controls its own model.',
        ),
        harness_id: Type.Optional(
          requiredText('Assistant id when the plugin offers more than one'),
        ),
        target_ref: Type.Optional(requiredText('The exact target_ref for the selected bot')),
      },
      { additionalProperties: false },
    ),
  ),
  external_prompt: Type.Optional(
    requiredText(
      'When executor is set, send only this standalone request to the assistant. Keep internal review criteria, notes and budgets local.',
    ),
  ),
  title: requiredText(
    "Official title shown in lists, cards and task links. Use a short, stable label, usually two to six words, written in the user's language: the language of the user's own messages, not the language of the state block, existing names or this description. Preserve relevant product names and IDs as the user writes them. Put instructions, steps, status and progress in content. Use a title the user specified verbatim. See <naming>.",
  ),
  content: requiredText(
    "Self-contained goal, reason and location of relevant materials, written in the user's language",
  ),
  done_when: Type.Array(doneWhenItem, { minItems: 1 }),
  attachments: createAttachmentPaths,
  user_words: requiredText(
    'Quote the user’s words verbatim. On scheduled or report-triggered turns, use the triggering scheduled instruction or the most recent relevant user message. The runtime includes it in the task record, instructions and execution reminder.',
  ),
  project: Type.Optional(
    requiredText(
      'Use the workspace_dir from project_list. A display name can change or match the wrong directory. Ask the user to add a directory to a default project that has none. An absolute path to a registered project or an existing subdirectory runs there without falling back to its parent. To build on an earlier worktree, use its absolute path. Omit to use the runtime launch directory, falling back to the space directory only if no launch directory exists. The literal default selects the space directory. An unmatched value returns candidate projects.',
    ),
  ),
  space: Type.Optional(
    requiredText(
      'ID of the space this task advances. Required unless takes_over inherits the original space. If no space fits, call bunny_task_space_create before dispatch.',
    ),
  ),
  worktree: Type.Optional(
    Type.Boolean({
      default: false,
      description:
        'Create an isolated Git worktree. Defaults to false, which runs in the same project directory the user sees. ' +
        'Set true for changes to version-controlled product files (including additions, edits, removals and renames), ' +
        'or when the user asks for isolation. The runtime creates the worktree under .worktrees/. ' +
        'Omit when project already points to the original worktree. ' +
        'With project omitted, the launch directory must be a Git repository. Passing true for a space directory or a non-Git project fails.',
    }),
  ),
  agent_name: Type.Optional(
    requiredText(
      'Execution agent. Defaults to the user’s primary agent. Specify only when the user names an agent.',
    ),
  ),
  model: Type.Optional(
    requiredText(
      'Omit with executor. Temporary model override for this task only (`<provider>/<model>`, display name, or model ID). ' +
        'Omit by default to use the configured global task model in settings (including on takes_over). ' +
        'Pass only when the user explicitly specifies a model for this task, when taking over a task that used a user-specified model to keep that model, or when the user picks a temporary model to continue a blocked task; never guess or choose a model yourself. ' +
        'Check bunny_task_model_list first when the exact catalog name is not in context.',
    ),
  ),
  effort: Type.Optional(
    requiredText(
      'Omit with executor. Temporary thinking effort for this task (for example low, medium, high, or on/off on switch-based models). ' +
        'Omit by default so the runtime selects the model’s highest supported thinking effort. ' +
        'Pass only when the user explicitly specifies a reasoning level; unsupported values fail with the model’s valid options.',
    ),
  ),
  request_id: Type.Optional(requiredText('Idempotency key for retries')),
  closes_question_ids: Type.Optional(
    Type.Array(
      requiredText('Active open_question ledger entry ID resolved by dispatching this task'),
      {
        description:
          'Optional working-state open_question entry IDs that this dispatch resolves. Closed as answered in the same transaction when the task is accepted (immediately or queued); non-existent, non-question or already-closed IDs are ignored.',
      },
    ),
  ),
  takes_over: Type.Optional(
    requiredText(
      'Session ID of your own open task to take over, including running, stopped, failed or waiting for user input. Closed, canceled or superseded tasks cannot be taken over. Use assignment_send to continue a completed task. ' +
        'Use takeover for an unrecoverable execution error or a conversation too long to resume. Do not cancel first. For rework, send the request to the original task with assignment_send. ' +
        'The original stops and closes as superseded before its replacement starts. Omit space to inherit its space. Omitting model uses the global task model in settings; pass model explicitly to keep a user-specified model from the original task or to switch temporarily without changing settings. Describe previous progress and file locations for the replacement.',
    ),
  ),
  computer_use: computerUseProperty,
});

const {
  takes_over: takesOverSchemaProperty,
  computer_use: computerUseSchemaProperty,
  ...createSchemaLeadProperties
} = createSchema.properties;

/**
 * `createSchema` with `review_of` enabled (`bunny.verdictGate: true`).
 *
 * Built from `createSchema.properties` so every shared property stays identical and cannot drift.
 */
const createSchemaWithReviewTrigger = Type.Object({
  ...createSchemaLeadProperties,
  review_of: reviewOfProperty(REVIEW_OF_TRIGGER + REVIEW_OF_DESCRIPTION_OFF),
  takes_over: takesOverSchemaProperty,
  computer_use: computerUseSchemaProperty,
});

const SSH_PROJECT_DESCRIPTION_SUFFIX =
  ' For an SSH project, pass the runtime_id from project_list (or runtime_id:relative/sub/dir).' +
  ' If the default task model uses a custom provider, omit model to use the SSH host default unless the user specifies a model.';

const sshSkillsProperty = Type.Optional(
  Type.Array(requiredText('Skill name required on the target SSH host'), {
    description:
      'Optional skill names that must be installed on the target SSH host before the task starts.',
  }),
);

const sshReuseWorktreeOfProperty = Type.Optional(
  requiredText(
    'Optional session ID of an earlier task on the same SSH project whose existing Git worktree should be reused instead of creating another .worktrees/ directory.',
  ),
);

function withSshAssignmentSchema(base: typeof createSchema) {
  const baseProjectDesc = base.properties.project.description ?? '';
  return Type.Object({
    ...base.properties,
    project: Type.Optional(requiredText(baseProjectDesc + SSH_PROJECT_DESCRIPTION_SUFFIX)),
    skills: sshSkillsProperty,
    reuse_worktree_of: sshReuseWorktreeOfProperty,
  });
}

const createSchemaSsh = withSshAssignmentSchema(createSchema);
const createSchemaWithReviewTriggerSsh = Type.Object({
  ...createSchemaSsh.properties,
  review_of: createSchemaWithReviewTrigger.properties.review_of,
});

const SEND_REASONS = ['rework', 'supplement', 'decision'] as const;
const sendSchema = Type.Object({
  session_id: requiredText('Task session ID'),
  content: requiredText(
    "Additional instructions or rework request, written in the user's language",
  ),
  attachments: attachmentPaths,
  reason: Type.Union(
    [Type.Literal('rework'), Type.Literal('supplement'), Type.Literal('decision')],
    {
      description:
        'Required. Use rework for a failed review, supplement for additional or changed requirements or progress questions, and decision for a change to a user decision.',
    },
  ),
  next_turn: Type.Optional(
    Type.Boolean({
      description:
        'Set true only if the user explicitly asks to wait for the current turn to finish. Omit by default.',
    }),
  ),
  computer_use: computerUseProperty,
});
const summarySchema = Type.Object({
  items: Type.Array(
    Type.Object({
      session_id: requiredText('Actual task session ID for this conclusion'),
      summary: requiredText(
        'Verified conclusion for the task record. It does not appear in this turn’s reply.',
      ),
      deliverables: Type.Optional(
        Type.Array(Type.String({ minLength: 1 }), {
          description:
            'Paths or links you checked and confirmed as what the user should receive from this task. ' +
            'Fill it only when the task marked roles wrongly or not at all; it replaces the task’s own deliverables. ' +
            'Omit it when the task’s deliverables are right.',
        }),
      ),
      user_asked_recheck: Type.Optional(
        Type.Boolean({
          description:
            'This flag applies to a review the user stopped or an unverified external delivery. ' +
            'Wait for the user to explicitly ask you to re-check and conclude. Then check again and set true only if it passes. ' +
            'Otherwise omit the item. The tool rejects premature closure with ASSIGNMENT_CONCLUSION_NOT_RECORDED. ' +
            'Never resend an external request to perform this check.',
        }),
      ),
    }),
    { minItems: 1 },
  ),
});
/** The deliverables one conclusion names, trimmed and deduplicated in order; absent stays absent. */
function summaryDeliverables(item: { deliverables?: readonly string[] }): {
  deliverables?: string[];
} {
  if (!item.deliverables) return {};
  return {
    deliverables: [...new Set(item.deliverables.map((entry) => entry.trim()).filter(Boolean))],
  };
}
const cancelSchema = Type.Object({
  session_id: requiredText('Task session ID'),
  reason: Type.Optional(requiredText('Reason for cancellation')),
});
const stopSchema = Type.Object({ session_id: requiredText('Task session ID') });
const claimVerdictSchema = Type.Object({
  session_id: requiredText(
    'Session ID of the task under review, from the task attribute of <verdict-notice>.',
  ),
});
/**
 * Takes a stored review verdict into this Turn. Named in the close gate's refusal too
 * (`verdict-gate.ts` keeps its own copy of the literal, because that package must never
 * depend on this one), so a rename that misses either side fails a test.
 */
export const CLAIM_VERDICT_TOOL_NAME = 'assignment_claim_verdict';

/**
 * What this tool does. Only ever rendered with `CLAIM_VERDICT_TRIGGER` in front of it, because
 * the tool is registered only while the gate is on — every statement below needs a live gate.
 */
const CLAIM_VERDICT_DESCRIPTION =
  'Read the stored verdict into this turn and record that you have read it. ' +
  'Only a task with a review you dispatched and a stored verdict is eligible. A missing verdict, an ungated task or an already closed task returns an error. ' +
  'Claiming is not agreement. Use assignment_summary to close the task or assignment_send to request rework. ' +
  'Closing requires a claim. Otherwise assignment_summary returns ASSIGNMENT_VERDICT_REQUIRED and asks you to call this tool. ' +
  'A replacement verdict invalidates the previous claim; claim the new version. Returns outcome, summary and evidence. Bunny only.';
/** When to reach for this tool, which the off description states the rule of but not the moment. */
const CLAIM_VERDICT_TRIGGER =
  'When <verdict-notice> wakes you, read the verdict and cited evidence, then claim it with this tool. ' +
  'After claiming, close with assignment_summary or send rework to the original task with assignment_send. ';
/**
 * `additionalProperties: false` is load-bearing here, unlike the `task` tool that deliberately
 * leaves it off (see `TASK_TOOL_DESCRIPTION`). `send_to_user` is where a model ends its turn, so a
 * second tool call smuggled in as an extra key (`invoke name="run_code"`, MCT-202611-TPXWEI01,
 * MCT-202611-ZVTHNHAF) used to pass validation with the key silently dropped: the model read the
 * success and reported a dispatch that never happened. Rejecting the call makes the model resend
 * it properly instead. Pi's `validateToolArguments` does not strip unknown keys, so the schema
 * alone is enough to turn this into a retryable error.
 */
const sendToUserSchema = Type.Object(
  {
    content: Type.Optional(
      Type.Array(Type.String({ minLength: 1 }), {
        minItems: 1,
        description:
          'Each entry is one bubble. Usually send one or two. Keep related reasons and a complete list in the same entry. Omit with end_turn=true only for a system-only turn or after replying to the latest user input.',
      }),
    ),
    quote_question: Type.Optional(
      Type.Boolean({
        description:
          'Quote the current question once when returning to it after a dispatch, takeover or task summary card has separated it from the answer. Omit when replying directly.',
      }),
    ),
    end_turn: Type.Optional(
      Type.Boolean({
        description:
          'End this turn after delivery (or end silently when content is omitted). Defaults to false.',
      }),
    ),
  },
  { additionalProperties: false },
);
export const SEND_TO_USER_TOOL_NAME = 'send_to_user';
/** Consecutive invalid send_to_user calls in one turn before forcing turn termination. */
const SEND_TO_USER_MAX_CONSECUTIVE_FAILURES = 3;
const SEND_TO_USER_DESCRIPTION =
  'Your only channel for speaking to the user. Send chat replies and task reports as an array of Markdown strings in content. Use one entry for a single message. You may send the first point as soon as it is ready and follow up later. See <turn> for timing and end_turn, and <replies> for writing. When referring to a known task, link its title to #bunny/task/<actual-session-id>. A short answer can simply include the link.';

export interface SendToUserDelivery {
  readonly content: string;
  readonly messages?: readonly string[];
  readonly quoteQuestion: boolean;
}

/**
 * The delivery a send_to_user call would make, or undefined when the call cannot reach
 * the user. Arguments go through the same conversion and the same schema Pi validates
 * before executing the tool, so a call that Pi rejects here is rejected too; blank
 * content never delivers because the tool returns an error for it.
 *
 * Display projection, the preemption notice and the plain-text follow-up all read this
 * one answer. Painting at the Start frame happens before Pi validates, so a call the
 * schema rejects must not paint: the model gets the validation error and resends, and
 * the rejected copy would otherwise stay on screen beside the resent one
 *.
 */
export function readSendToUserDelivery(args: unknown): SendToUserDelivery | undefined {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) return undefined;
  // Pi clones before converting; the caller's object (the model's own arguments) must not
  // change under it. A value that cannot be cloned cannot be validated either.
  let candidate: Record<string, unknown>;
  try {
    candidate = structuredClone(args) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  // Backward compatibility: the published schema uses a plain string[] (no anyOf) so proxies and
  // providers that drop anyOf properties still pass `content`, while callers or models that still
  // send a single string (or a stringified JSON array) remain accepted here.
  const rawStringContent = typeof candidate.content === 'string' ? candidate.content : undefined;
  if (rawStringContent !== undefined) {
    if (!rawStringContent.trim()) return undefined;
    candidate.content = [rawStringContent];
  }
  Value.Convert(sendToUserSchema, candidate);
  if (!Value.Check(sendToUserSchema, candidate)) return undefined;
  if (rawStringContent !== undefined) {
    const unpacked = unpackStringifiedContentArray(rawStringContent);
    if (unpacked) {
      return {
        content: unpacked.join('\n\n'),
        messages: unpacked,
        quoteQuestion: candidate.quote_question === true,
      };
    }
    return {
      content: rawStringContent,
      quoteQuestion: candidate.quote_question === true,
    };
  }
  const content = candidate.content;
  if (
    !Array.isArray(content) ||
    !content.every((text) => typeof text === 'string' && text.trim())
  ) {
    return undefined;
  }
  return {
    content: content.join('\n\n'),
    messages: content,
    quoteQuestion: candidate.quote_question === true,
  };
}

/**
 * Some third-party models (e.g. Step5, payton-coding, glm-5.4) stringify the JSON array passed
 * to `send_to_user.content`. Unpack it when it parses cleanly as a
 * non-empty array of non-blank strings; leave ordinary text and malformed/empty/non-string
 * arrays untouched.
 */
function unpackStringifiedContentArray(raw: string): readonly string[] | undefined {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  if (
    !Array.isArray(parsed) ||
    parsed.length === 0 ||
    !parsed.every((item): item is string => typeof item === 'string' && item.trim().length > 0)
  ) {
    return undefined;
  }
  return parsed;
}

const DESKTOP_SETTINGS_GRANT =
  'enable Computer Use in Settings and send the request directly in the MCode desktop app';

/**
 * How to authorize, for each place a Turn can come from (harness `computerUseGrantRoute`, which
 * reads the channel grant policy: Feishu and WeChat direct messages only). Telling a user to do
 * something that never grants where they are sends them in a circle.
 */
const COMPUTER_USE_GRANT_HOW = {
  desktop: `On the desktop, the user must ${DESKTOP_SETTINGS_GRANT}.`,
  channel:
    'In IM, only a Feishu or WeChat direct message from the bot creator that writes ' +
    '@computer-use counts; group chats never qualify.',
  channel_unsupported:
    'This chat cannot grant it: IM grants work only in a Feishu or WeChat direct message from ' +
    `the bot creator. The user can send the request from the MCode desktop app instead (${DESKTOP_SETTINGS_GRANT}).`,
  remote_control:
    'Remote Control cannot grant it. The user must send the ' +
    `message from the MCode desktop app itself (${DESKTOP_SETTINGS_GRANT}).`,
} as const;

/**
 * The refusal names only the way to authorize that fits where this Turn came from. Without the
 * frozen route (an older host), an IM Turn carries `channelContext` and every other Turn is
 * treated as the desktop.
 */
function computerUseRefusal(
  ctx: Pick<LocalRuntimeToolContext, 'channelContext' | 'computerUseGrant'>,
): string {
  const how =
    COMPUTER_USE_GRANT_HOW[
      ctx.computerUseGrant?.route ?? (ctx.channelContext ? 'channel' : 'desktop')
    ];
  return (
    'computer_use is accepted only when the user explicitly authorized it in their own message ' +
    `that started this turn. ${how} Scheduled, task-report and background turns never qualify. ` +
    'Dispatch without computer_use, or tell the user exactly this way to authorize it and wait ' +
    'for that message.'
  );
}

/**
 * Bunny's assignment tools. Tasks default to the user's configured task model; `model` and
 * `effort` on `assignment_create` are strictly opt-in for explicit user-directed overrides.
 */
export function buildLocalAssignmentTools(deps: {
  sessionAdapter: LocalMavisSessionAdapter;
  /**
   * config.yaml `bunny.verdictGate`, already resolved by the caller. Absent or false omits
   * `review_of` and `assignment_claim_verdict` and rejects `review_of` dispatches; true enables
   * both on the surface.
   *
   * The product default is off and lives in `@mavis/config`.
   */
  verdictGate?: boolean;
  /**
   * True only when sshAssignmentEnabled(session) holds (Bunny session + Electron peer host +
   * SSH project or open remote task). Absent or false keeps schemas byte-identical to baseline.
   */
  sshAssignmentEnabled?: boolean;
}): LocalRuntimeTool[] {
  const adapter = deps.sessionAdapter;
  const consecutiveSendToUserFailures = new Map<string, number>();
  const verdictGate = deps.verdictGate === true;
  const sshEnabled = deps.sshAssignmentEnabled === true;
  const activeCreateSchema = sshEnabled
    ? verdictGate
      ? createSchemaWithReviewTriggerSsh
      : createSchemaSsh
    : verdictGate
      ? createSchemaWithReviewTrigger
      : createSchema;
  /**
   * `computer_use: true` becomes a grant only when the Turn holds an active `computerUseGrant.source`
   * (from a direct local desktop message with Computer Use enabled, or a verified IM `@computer-use`
   * DM; revoked in place if a non-granting or Remote Control steer joins the Turn). An IM grant names
   * the chat from trusted `channelContext` so the runtime verifies the sender as the Bot's creator.
   */
  function requireComputerUseGrant(
    ctx: LocalRuntimeToolContext,
    requested: boolean | undefined,
  ): { computerUse?: AssignmentComputerUseGrant } {
    if (requested !== true) return {};
    const grantSource = ctx.computerUseGrant?.source;
    if (grantSource === 'desktop') return { computerUse: { source: 'desktop' } };
    const channel = grantSource === 'channel' ? assignmentOriginChannel(ctx) : undefined;
    if (channel) return { computerUse: { source: 'channel', channel } };
    throw new Error(computerUseRefusal(ctx));
  }
  async function requireBunny(ctx: LocalRuntimeToolContext) {
    if (!ctx.sessionId || !isCoordinatorAgent(ctx.coordination))
      throw new Error('Only Bunny sessions can use assignment tools');
    const { session } = await adapter.getSession({ sessionId: ctx.sessionId });
    if (session?.agentName !== 'bunny' || session.archived)
      throw new Error('Only active Bunny sessions can use assignment tools');
    return ctx.sessionId;
  }
  return [
    defineRuntimeTool<typeof createSchemaWithReviewTriggerSsh, LocalRuntimeToolContext>({
      name: 'assignment_create',
      schema: activeCreateSchema as typeof createSchemaWithReviewTriggerSsh,
      description:
        'Dispatch a task in a space at the selected location and send its first instructions. The runtime supplies the space context and execution agreements and reports completion or failure. The response includes the session ID, space, execution directory and queue status. Report a successful dispatch only after receiving a session ID. Up to 20 tasks per user can run across all spaces; additional tasks queue. Tasks awaiting approval, input or review, failed tasks and stopped tasks do not occupy slots. A task has the in-app Browser by default: browser work needs no parameter and no grant from the user. Bunny only.',
      execute: (ctx, input, signal) =>
        run('assignment_create', async () => {
          const callerSessionId = await requireBunny(ctx);
          if (
            !input.title.trim() ||
            !input.content.trim() ||
            !input.user_words?.trim() ||
            !input.done_when.length ||
            input.done_when.some((item) => !storedCriterion(item))
          )
            throw new Error('title, content, user_words and done_when must not be empty');
          const invalidCheck = input.done_when.map(checkProblem).find(Boolean);
          if (invalidCheck) throw new Error(invalidCheck);
          if (!adapter.createAssignment) throw new Error('Assignment creation is unavailable');
          if (input.executor && (input.model !== undefined || input.effort !== undefined))
            throw Object.assign(
              new Error(
                'executor 与顶层 model、effort 互斥。使用外部助手时请移除这两个参数，模型由助手自身配置决定。',
              ),
              { code: 'external_model_conflict' },
            );
          if (Boolean(input.executor) !== Boolean(input.external_prompt?.trim()))
            throw new Error('executor and external_prompt must be provided together');
          const computerUse = requireComputerUseGrant(ctx, input.computer_use);
          if (!verdictGate && input.review_of !== undefined) {
            throw new Error(
              'Dispatching a separate review assignment with review_of is disabled. Verify the result with a verifier sub-agent via task, or send rework to the original task with assignment_send.',
            );
          }
          const model = input.model?.trim();
          if (input.model !== undefined && !model) throw new Error('model must not be empty');
          const effort = input.effort?.trim();
          if (input.effort !== undefined && !effort) throw new Error('effort must not be empty');
          const takesOver = input.takes_over?.trim();
          const closesQuestionIds = input.closes_question_ids?.map((id) => id.trim());
          if (closesQuestionIds?.some((id) => !id)) {
            throw new Error('closes_question_ids elements must not be empty');
          }
          const reviewSessionId = input.review_of?.session_id.trim();
          const reviewReportKey = input.review_of?.report_key?.trim();
          const reviewOf = reviewSessionId
            ? {
                sessionId: reviewSessionId,
                ...(reviewReportKey ? { reportKey: reviewReportKey } : {}),
              }
            : undefined;
          const originChannel = takesOver
            ? assignmentOriginChannel(ctx)
            : createdTaskOriginChannel(ctx);
          return adapter.createAssignment(
            {
              ...buildCreateAssignmentRequest({
                callerSessionId,
                ...(ctx.turnId ? { callerTurnId: ctx.turnId } : {}),
                title: input.title.trim(),
                content: input.content.trim(),
                ...(input.executor
                  ? {
                      executor: {
                        pluginId: input.executor.plugin_id.trim(),
                        ...(input.executor.harness_id
                          ? { harnessId: input.executor.harness_id.trim() }
                          : {}),
                        ...(input.executor.target_ref
                          ? { targetRef: input.executor.target_ref.trim() }
                          : {}),
                      },
                      externalPrompt: input.external_prompt?.trim(),
                    }
                  : {}),
                userWords: input.user_words.trim(),
                doneWhen: input.done_when.map(storedCriterion),
                // An empty list is passed on: it is how Bunny asks for no attachments at all.
                ...(input.attachments !== undefined ? { attachments: input.attachments } : {}),
                project: input.project,
                // Unnamed: the runtime gives the user's primary Agent, which is `main`
                // rather than `mavis` on installs upgraded from older versions.
                agent: input.agent_name,
                ...(model ? { model } : {}),
                ...(effort ? { effort } : {}),
                space: input.space,
                worktree: input.worktree,
                requestId: input.request_id,
                ...(closesQuestionIds?.length ? { closesQuestionIds } : {}),
                ...(reviewOf ? { reviewOf } : {}),
                ...(originChannel ? { originChannel } : {}),
                ...computerUse,
                reportBack: true,
              }),
              ...(takesOver ? { takesOver } : {}),
              ...(sshEnabled && input.skills?.length
                ? { skills: input.skills.map((item) => item.trim()).filter(Boolean) }
                : {}),
              ...(sshEnabled && input.reuse_worktree_of?.trim()
                ? { reuseWorktreeOf: input.reuse_worktree_of.trim() }
                : {}),
            },
            signal,
          );
        }),
    }),
    defineRuntimeTool<typeof sendSchema, LocalRuntimeToolContext>({
      name: 'assignment_send',
      schema: sendSchema,
      // Bounded observability vocabulary: splits rework / supplement / decision
      // in pi_tool_operation_result_* without new label keys.
      operationClassifier: {
        allowedValues: SEND_REASONS,
        classify: (args) =>
          args &&
          typeof args === 'object' &&
          typeof (args as { reason?: unknown }).reason === 'string'
            ? (args as { reason: string }).reason
            : undefined,
      },
      description:
        'Send follow-up work to an existing Bunny task. For external tasks, the follow-up always queues separately for the assistant and never interrupts its current turn. Send only the user-requested follow-up, without internal notes. For per-request billing, ask the user to follow up in the task instead. For ordinary tasks, a running task receives it by default in the current turn (mode=steered); an idle, stopped or completed task, including one closed after review or by the user, starts another turn and reports back (mode=activated). Set next_turn=true to queue it (mode=queued). Canceled and superseded tasks cannot resume. A follow-up does not grant permission; the user answers permission requests. Bunny only.',
      execute: (ctx, input, signal) =>
        run('assignment_send', async () => {
          const callerSessionId = await requireBunny(ctx);
          if (!input.session_id.trim() || !input.content.trim())
            throw new Error('session_id and content must not be empty');
          if (!(SEND_REASONS as readonly string[]).includes(input.reason))
            throw new Error('reason must be one of rework, supplement, decision');
          const computerUse = requireComputerUseGrant(ctx, input.computer_use);
          // An IM turn moves the task's replies to this chat; a desktop turn leaves them where they were.
          const originChannel = assignmentOriginChannel(ctx);
          return adapter.sendSession(
            {
              callerSessionId,
              callerTurnId: ctx.turnId,
              sessionId: input.session_id,
              content: input.content.trim(),
              ...(input.attachments?.length ? { attachments: input.attachments } : {}),
              reason: input.reason,
              // A follow-up for the same task belongs to the work in progress; queueing it
              // behind the running turn made the task finish without seeing it.
              ...(input.next_turn === true ? { forceQueue: true } : {}),
              ...(originChannel ? { originChannel } : {}),
              ...computerUse,
              reportBack: true,
            },
            signal,
          );
        }),
    }),
    defineRuntimeTool<typeof summarySchema, LocalRuntimeToolContext>({
      name: 'assignment_summary',
      schema: summarySchema,
      description:
        'Record a verified conclusion for each session_id after checking the task against its completion criteria. This write sends no chat message. For tasks under review it immediately and irreversibly marks them complete. The task panel, later status and conversation search use the conclusion. Premature closure hides unfinished work. Without a conclusion the task remains waiting for review, including after an interruption. If the task marked deliverable roles wrongly or not at all, list the checked deliverables on that item. If the user stopped verification or an external delivery is unverified, wait for the user to explicitly request a new check and closure. Check again and set user_asked_recheck=true on that item only if it passes. Bunny only.',
      execute: (ctx, input) =>
        run('assignment_summary', async () => {
          const callerSessionId = await requireBunny(ctx);
          if (!adapter.summarizeAssignments) throw new Error('Task summaries are unavailable');
          return adapter.summarizeAssignments({
            callerSessionId,
            items: input.items.map((item) => ({
              sessionId: item.session_id,
              summary: item.summary,
              ...(item.user_asked_recheck === true ? { userAskedRecheck: true } : {}),
              ...summaryDeliverables(item),
            })),
          });
        }),
    }),
    defineRuntimeTool<typeof cancelSchema, LocalRuntimeToolContext>({
      name: 'assignment_cancel',
      schema: cancelSchema,
      description:
        'Cancel a Bunny task, interrupting its current turn and permanently closing it as canceled. It cannot be resumed. Returns the updated status. Bunny only.',
      execute: (ctx, input) =>
        run('assignment_cancel', async () => {
          const callerSessionId = await requireBunny(ctx);
          if (!input.session_id.trim()) throw new Error('session_id must not be empty');
          if (!adapter.cancelAssignment) throw new Error('Assignment cancellation is unavailable');
          return adapter.cancelAssignment({
            callerSessionId,
            sessionId: input.session_id,
            reason: input.reason,
          });
        }),
    }),
    defineRuntimeTool<typeof stopSchema, LocalRuntimeToolContext>({
      name: 'assignment_stop',
      schema: stopSchema,
      description:
        'Stop the current turn of a task you dispatched. The task stays open as stopped until the user chooses to continue, complete or cancel it. This turn sends no report and is not resumed automatically. Returns the updated status. Bunny only.',
      execute: (ctx, input) =>
        run('assignment_stop', async () => {
          const callerSessionId = await requireBunny(ctx);
          if (!input.session_id.trim()) throw new Error('session_id must not be empty');
          if (!adapter.stopAssignment) throw new Error('Stopping a task is unavailable');
          return adapter.stopAssignment({ callerSessionId, sessionId: input.session_id });
        }),
    }),
    // Registered only while the gate is on. With it off there is no review link to claim and no
    // gate to satisfy, so offering the tool would only let the model call something that errors.
    ...(verdictGate
      ? [
          defineRuntimeTool<typeof claimVerdictSchema, LocalRuntimeToolContext>({
            name: CLAIM_VERDICT_TOOL_NAME,
            schema: claimVerdictSchema,
            description: CLAIM_VERDICT_TRIGGER + CLAIM_VERDICT_DESCRIPTION,
            execute: (ctx, input) =>
              run(CLAIM_VERDICT_TOOL_NAME, async () => {
                const callerSessionId = await requireBunny(ctx);
                if (!input.session_id.trim()) throw new Error('session_id must not be empty');
                if (!adapter.claimAssignmentVerdict)
                  throw new Error('Reading a review verdict is unavailable');
                return adapter.claimAssignmentVerdict({
                  callerSessionId,
                  sessionId: input.session_id.trim(),
                });
              }),
          }),
        ]
      : []),
    defineRuntimeTool<typeof sendToUserSchema, LocalRuntimeToolContext>({
      name: SEND_TO_USER_TOOL_NAME,
      schema: sendToUserSchema,
      description: SEND_TO_USER_DESCRIPTION,
      prepareArguments: prepareSendToUserArguments,
      execute: async (ctx, input) =>
        sendToUser(input, consecutiveSendToUserFailures, sendToUserTurnKey(ctx)),
    }),
  ] as LocalRuntimeTool[];
}

function prepareSendToUserArguments(args: unknown): Static<typeof sendToUserSchema> {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return args as Static<typeof sendToUserSchema>;
  }
  const record = args as Record<string, unknown>;
  const raw = record.content;
  if (typeof raw !== 'string') return args as Static<typeof sendToUserSchema>;
  const trimmed = raw.trim();
  if (trimmed.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (
        Array.isArray(parsed) &&
        parsed.length > 0 &&
        parsed.every((item) => typeof item === 'string' && item.trim().length > 0)
      ) {
        return { ...record, content: parsed } as Static<typeof sendToUserSchema>;
      }
    } catch {
      // Fall through and treat as a single string bubble.
    }
  }
  if (raw.length > 0) {
    return { ...record, content: [raw] } as Static<typeof sendToUserSchema>;
  }
  return args as Static<typeof sendToUserSchema>;
}

function sendToUserTurnKey(ctx: LocalRuntimeToolContext): string {
  return `${ctx.sessionId ?? ''}:${ctx.turnId ?? ''}`;
}

function sendToUser(
  input: Static<typeof sendToUserSchema>,
  consecutiveFailures: Map<string, number>,
  turnKey: string,
): ToolResult {
  if (input.content === undefined && input.end_turn === true) {
    consecutiveFailures.delete(turnKey);
    const text = JSON.stringify({ delivered: false, ended: true });
    return {
      tool_name: SEND_TO_USER_TOOL_NAME,
      text,
      content: [{ type: 'text', text }],
      details: { [TURN_TERMINATING_TOOL_RESULT_DETAIL]: true },
      terminate: true,
    };
  }
  const content = readSendToUserDelivery(input)?.content ?? '';
  if (!content.trim()) {
    const failures = (consecutiveFailures.get(turnKey) ?? 0) + 1;
    consecutiveFailures.set(turnKey, failures);
    if (failures >= SEND_TO_USER_MAX_CONSECUTIVE_FAILURES) {
      const text = JSON.stringify({
        delivered: false,
        ended: true,
        circuit_broken: true,
        error: `send_to_user failed ${failures} consecutive times with missing or empty content; ending turn to prevent an infinite retry loop.`,
      });
      return {
        tool_name: SEND_TO_USER_TOOL_NAME,
        text,
        content: [{ type: 'text', text }],
        details: { [TURN_TERMINATING_TOOL_RESULT_DETAIL]: true },
        isError: true,
        terminate: true,
      };
    }
    const text = JSON.stringify({
      delivered: false,
      error:
        'Provide content with non-empty text, or set end_turn=true without content to end silently',
    });
    return {
      tool_name: SEND_TO_USER_TOOL_NAME,
      text,
      content: [{ type: 'text', text }],
      isError: true,
    };
  }
  consecutiveFailures.delete(turnKey);
  const text = JSON.stringify({ delivered: true });
  const result: ToolResult = {
    tool_name: SEND_TO_USER_TOOL_NAME,
    text,
    content: [{ type: 'text', text }],
    details: { [SEND_TO_USER_TOOL_NAME]: { content } },
  };
  if (input.end_turn !== true) return result;
  // Same marker as the goal module's endTurn(): `terminate` is consumed by the agent loop,
  // while the detail survives in canonical history so continuation sees a deliberate end.
  return {
    ...result,
    details: { ...result.details, [TURN_TERMINATING_TOOL_RESULT_DETAIL]: true },
    terminate: true,
  };
}

async function run(name: string, action: () => Promise<unknown>): Promise<ToolResult> {
  try {
    let result = await action();
    if (name === 'assignment_create' && result && typeof result === 'object') {
      const sessionId = Reflect.get(result, 'sessionId');
      if (typeof sessionId === 'string') {
        result = {
          url: formatBunnyLink({ kind: 'task', id: sessionId }),
          replyHint:
            '向用户汇报这个任务时，用任务会话标题作为正式名称，把 url 自然链接在该名称上；阶段和进度写在链接前后，不为同一任务起别名。不要只写引号里的任务名，不要单列前缀。',
          ...result,
        };
      }
    }
    const text = JSON.stringify({ ok: true, result });
    // PTC always provides data; leaving it {} masks output in r.data || r.output.
    // Keep the structured value identical to the JSON visible to direct callers.
    return withProgrammaticResult(
      { tool_name: name, text, content: [{ type: 'text', text }] },
      { data: JSON.parse(text) as Record<string, unknown> },
    );
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? error.code : 'ASSIGNMENT_ERROR';
    const candidates =
      error instanceof Error && 'candidates' in error ? error.candidates : undefined;
    const text = JSON.stringify({
      ok: false,
      error: {
        code,
        message: error instanceof Error ? error.message : String(error),
        ...(candidates ? { candidates } : {}),
        ...(code === 'EXTERNAL_CONNECTION_REQUIRED' &&
        error instanceof Error &&
        'connection' in error
          ? { connection: error.connection }
          : {}),
      },
    });
    return withProgrammaticResult(
      { tool_name: name, text, content: [{ type: 'text', text }], isError: true },
      { data: JSON.parse(text) as Record<string, unknown> },
    );
  }
}
