import type {
  AgentExtension,
  TurnAssemblyCtx,
  TurnEndHandler,
  TurnStartHandler,
} from '@mavis/agent-runtime';
import { isBunnyEnglishLocale } from '@mavis/shared/bunny-task-report';
import { BUNNY_AGENT_NAME } from './contracts.js';
import { isBunnyRoundCountedCall } from './round-budget.js';

/**
 * Bunny's dispatch check on the first lookup of a user's Turn.
 *
 * The round budget reminds only from the third round on, so a Turn that opens with one or two
 * rounds of its own survey and then dispatches is never told it should have dispatched first.
 * This check looks only at the first counted call of a Turn the user wrote, and refuses it once
 * when it is plainly work the `<dispatch>` section hands to a task:
 * - a survey: several commands or tool calls in one `run_code` or `bash`, scoped by a time
 *   window or a history state (merged MRs, tags, releases, a date) — checking across versions
 *   or periods;
 * - a deliverable: loading a skill whose own name (after any `plugin:` prefix) says it only
 *   makes media — a media kind together with a plain making word (`image-generation`,
 *   `story-video-generator`), or a text-to-speech skill. Any name with a document format
 *   (`pptx`, `pptx-generator`, `docx`, `pdf`, `xlsx`, `lark-slides`) is never refused:
 *   those skills read their format too, and a "summarise this deck" opening must run. A missed
 *   making Turn is cheaper than a refused read.
 * A plain status read (`git status`, one list, one file) and a direct answer never match.
 *
 * The check decides a Turn once, on its first counted call: whatever that call is, every later
 * call of the Turn is admitted, changed or not. The refusal says how to proceed.
 *
 * The round budget asks this check before it counts a top-level call (`refuse`), so a refused
 * call is booked as a refused call there — no round, no dispatch position, one `blockedCalls`
 * — and this extension itself only learns which Turns the user wrote. Anything this check cannot
 * read is admitted.
 */

const RUN_CODE_TOOL = 'run_code';
const BASH_TOOL = 'bash';
const SKILL_TOOL = 'skill';
const DISPATCH_TOOL = 'assignment_create';
/** Loads an on-demand tool's definition: it looks nothing up, so the check waits for the call after it. */
const TOOL_SEARCH_TOOL = 'tool_search';

const SURVEY_COMMAND = /\b(?:git|glab|gh|lark-cli|curl)\s+[a-z-]/g;
const SURVEY_TOOL_CALL = /\btools\.(?:bash|read|grep|glob|web_fetch|web_search)\s*\(/g;
const SURVEY_TIME_WINDOW =
  /--(?:since|after|until|before)\b|\b(?:since|until|after|before)=|\b(?:updated|merged|created)_(?:after|before)\b|\b20\d{2}-\d{2}-\d{2}\b/;
const SURVEY_HISTORY_STATE =
  /--state[= ]merged\b|--merged\b|state=merged|\bgit tag\b|\btag list\b|\brelease list\b|refs\/tags|--tags\b/;
/** A skill makes a deliverable only when its own name has a media kind and a plain making word. */
const DELIVERABLE_SKILL_KIND = /image|video|music|audio|speech|voice|poster|presentation|sticker/i;
const DELIVERABLE_SKILL_MAKING = /generat|creator|creater|maker/i;
const DELIVERABLE_SKILL_DIRECT = /^(?:tts|text-to-speech)\b/i;
/** Document skills read their format as well as write it, whatever their name says. */
const READABLE_DOCUMENT_FORMAT = /ppt|slide|deck|docx|\bword\b|pdf|xlsx|excel|sheet/i;

/** What the first counted call is, as far as this check can tell. */
type BunnyFirstLookupKind = 'survey' | 'deliverable' | 'none';

/**
 * Classifies one top-level call.
 * @internal Exported only for focused tests.
 */
export function classifyBunnyFirstLookup(toolName: string, args: unknown): BunnyFirstLookupKind {
  if (toolName === SKILL_TOOL) return classifySkill(stringArgument(args, 'name'));
  const scriptKey = SCRIPT_ARGUMENT[toolName];
  const script = scriptKey === undefined ? undefined : stringArgument(args, scriptKey);
  return script !== undefined && isSurveyScript(script) ? 'survey' : 'none';
}

const SCRIPT_ARGUMENT: Readonly<Record<string, string>> = {
  [RUN_CODE_TOOL]: 'code',
  [BASH_TOOL]: 'command',
};

function classifySkill(name: string | undefined): BunnyFirstLookupKind {
  if (name === undefined) return 'none';
  const own = name.slice(name.lastIndexOf(':') + 1);
  if (READABLE_DOCUMENT_FORMAT.test(name)) return 'none';
  const makes =
    DELIVERABLE_SKILL_DIRECT.test(own) ||
    (DELIVERABLE_SKILL_KIND.test(own) && DELIVERABLE_SKILL_MAKING.test(own));
  return makes ? 'deliverable' : 'none';
}

function isSurveyScript(script: string): boolean {
  const several =
    countMatches(script, SURVEY_COMMAND) >= 2 || countMatches(script, SURVEY_TOOL_CALL) >= 2;
  return several && (SURVEY_TIME_WINDOW.test(script) || SURVEY_HISTORY_STATE.test(script));
}

/**
 * The refusal the model reads instead of the call's result.
 * @internal Exported only for focused tests.
 */
export function bunnyFirstLookupRefusal(
  kind: 'survey' | 'deliverable',
  skillName?: string,
): string {
  if (isBunnyEnglishLocale()) {
    if (kind === 'deliverable') {
      return [
        `This call was not executed: the first step of this turn attempted to load a deliverable-producing skill${skillName ? ` (${skillName})` : ''}.`,
        'Per <dispatch>, dispatch a task directly with assignment_create to produce deliverables: put the user requirements, constraints, and completion criteria in the brief so the task loads this skill and completes the deliverable.',
        'If the user is only asking what this skill can do without requesting an actual deliverable, proceed directly: this check blocks at most once per turn, and subsequent calls will go through.',
      ].join('\n');
    }
    return [
      'This call was not executed: the first step of this turn is a multi-source check across time windows or historical states (querying by dates, merged records, tags, or releases).',
      'Per <dispatch>, dispatch a task directly with assignment_create for this kind of check: put the scope, sources, time window, and expected output format in the brief instead of surveying first yourself.',
      'If the user only needs a single ready fact answerable in one or two reads, proceed directly: this check blocks at most once per turn, and subsequent calls will go through.',
    ].join('\n');
  }
  if (kind === 'deliverable') {
    return [
      `这次调用没有执行：本轮第一步是加载制作交付物的 skill${skillName ? `（${skillName}）` : ''}。`,
      '按 <dispatch>，制作交付物直接派任务（assignment_create）：把用户的要求、约束和验收写进简报，由任务去加载这个 skill 并完成制作。',
      '如果用户只是问这个 skill 能做什么、并不需要真的制作，可以直接继续：本轮只拦这一次，之后的调用都会放行。',
    ].join('\n');
  }
  return [
    '这次调用没有执行：本轮第一步就是跨时间窗或历史状态的多来源核对（按日期、已合并记录、tag 或版本去查）。',
    '按 <dispatch>，这类核对直接派任务（assignment_create）：把要核对的范围、来源、时间窗和交付形式写进简报，不要先自己摸底。',
    '如果用户其实只要一条现成事实、一两次读取就能答完，可以直接继续：本轮只拦这一次，之后的调用都会放行。',
  ].join('\n');
}

interface TurnState {
  readonly eligible: boolean;
  /** The Turn's first counted call or dispatch has been seen; nothing is checked after it. */
  decided: boolean;
}

/** A refusal the round budget returns in place of running the call. */
interface BunnyFirstLookupRefusal {
  readonly kind: 'survey' | 'deliverable';
  readonly reason: string;
}

export interface BunnyFirstLookupDispatchCheck {
  /** Mounted on Bunny Turns: learns which Turns the user wrote. */
  readonly extension: AgentExtension;
  /**
   * Asked by the round budget before it counts a top-level call; never throws. Returns the
   * refusal for the Turn's first counted call when it is a survey or a deliverable skill.
   */
  refuse(
    ctx: Pick<TurnAssemblyCtx, 'sessionId' | 'turnId' | 'agentName'>,
    call: { readonly name: string; readonly args: unknown },
  ): BunnyFirstLookupRefusal | undefined;
}

export function createBunnyFirstLookupDispatchCheck(): BunnyFirstLookupDispatchCheck {
  const turns = new Map<string, TurnState>();

  const onTurnStart: TurnStartHandler = (event, ctx) => {
    if (ctx.agentName !== BUNNY_AGENT_NAME) return;
    // Only a Turn the user wrote: task reports, schedules, retries and recoveries are left alone.
    turns.set(turnKey(ctx), {
      eligible: event.isOrdinaryInputTurn === true && event.isUserAuthoredInput === true,
      decided: false,
    });
  };

  const onTurnEnd: TurnEndHandler = (_event, ctx) => {
    turns.delete(turnKey(ctx));
  };

  return {
    extension: {
      id: 'bunny-first-lookup-dispatch-check',
      description: "Track Bunny user Turns for the round budget's first-lookup dispatch check.",
      init(pi) {
        pi.on('turn_start', onTurnStart);
        pi.on('turn_end', onTurnEnd);
      },
    },
    refuse(ctx, call) {
      if (ctx.agentName !== BUNNY_AGENT_NAME) return undefined;
      try {
        const state = turns.get(turnKey(ctx));
        if (!state || state.decided) return undefined;
        return checkFirstCall(state, call.name, call.args);
      } catch {
        // A check that cannot read the call never decides whether it runs.
        return undefined;
      }
    },
  };
}

/** Decides the Turn on its first counted call or dispatch; free calls leave it undecided. */
function checkFirstCall(
  state: TurnState,
  name: string,
  args: unknown,
): BunnyFirstLookupRefusal | undefined {
  if (name === DISPATCH_TOOL) {
    state.decided = true;
    return undefined;
  }
  if (name === TOOL_SEARCH_TOOL) return undefined;
  if (name !== RUN_CODE_TOOL && !isBunnyRoundCountedCall(name, args)) return undefined;
  state.decided = true;
  if (!state.eligible) return undefined;
  const kind = classifyBunnyFirstLookup(name, args);
  if (kind === 'none') return undefined;
  return { kind, reason: bunnyFirstLookupRefusal(kind, stringArgument(args, 'name')) };
}

function countMatches(text: string, pattern: RegExp): number {
  return text.match(pattern)?.length ?? 0;
}

function stringArgument(args: unknown, name: string): string | undefined {
  const value = typeof args === 'object' && args !== null ? Reflect.get(args, name) : undefined;
  return typeof value === 'string' ? value : undefined;
}

function turnKey(ctx: Pick<TurnAssemblyCtx, 'sessionId' | 'turnId'>): string {
  return `${ctx.sessionId}\u0000${ctx.turnId}`;
}
