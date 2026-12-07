import type {
  AfterLlmCallHandler,
  AfterToolCallHandler,
  AgentExtension,
  BeforeLlmCallHandler,
  BeforeToolCallHandler,
  ExtensionAPI,
  HandlerFor,
  HistoryChangedHandler,
  HookName,
  LlmCallPreparedHandler,
  ModelContextAssemblyCtx,
  RuntimeToolContribution,
  StepEndHandler,
  TurnAssemblyCtx,
  TurnEndHandler,
  TurnStartHandler,
} from '@mavis/agent-runtime';

/** Whose Turn an extension contribution is assembled for. */
export type ExtensionTurn = Pick<ModelContextAssemblyCtx, 'sessionId' | 'agentName'>;

type AppliesTo = (turn: ExtensionTurn) => boolean;

/**
 * Mounts an extension for the Turns `appliesTo` accepts. The judgement runs
 * once per contribution from the assembly context, so it must not read
 * anything. Every other Turn never reaches the extension: its tools, prompt
 * contributions, reminders and hooks are left out as if it were not loaded,
 * and the reminders of the other extensions keep their content and order.
 */
export function scopeAgentExtension(
  extension: AgentExtension,
  appliesTo: AppliesTo,
): AgentExtension {
  return {
    id: extension.id,
    ...(extension.description !== undefined ? { description: extension.description } : {}),
    init: (pi) => extension.init(scopedApi(pi, appliesTo)),
  };
}

function scopedApi(pi: ExtensionAPI, appliesTo: AppliesTo): ExtensionAPI {
  const on = (event: HookName, handler: HandlerFor<HookName>): void => {
    switch (event) {
      case 'before_tool_call':
        return pi.on(event, scopeToolHook(handler as BeforeToolCallHandler, appliesTo));
      case 'after_tool_call':
        return pi.on(event, scopeToolHook(handler as AfterToolCallHandler, appliesTo));
      case 'turn_start':
        return pi.on(event, scopeHook(handler as TurnStartHandler, appliesTo));
      case 'turn_end':
        return pi.on(event, scopeHook(handler as TurnEndHandler, appliesTo));
      case 'on_history_changed':
        return pi.on(event, scopeHook(handler as HistoryChangedHandler, appliesTo));
      case 'before_llm_call':
        return pi.on(event, scopeHook(handler as BeforeLlmCallHandler, appliesTo));
      case 'on_llm_call_prepared':
        return pi.on(event, scopeHook(handler as LlmCallPreparedHandler, appliesTo));
      case 'after_llm_call':
        return pi.on(event, scopeHook(handler as AfterLlmCallHandler, appliesTo));
      case 'on_step_end':
        return pi.on(event, scopeHook(handler as StepEndHandler, appliesTo));
    }
  };
  return {
    params: pi.params,
    registerTool: (contribution) => pi.registerTool(scopedTool(contribution, appliesTo)),
    contributeSystemPrompt: (contribute) =>
      pi.contributeSystemPrompt((ctx) => (appliesTo(ctx) ? contribute(ctx) : undefined)),
    contributeUserPromptPrefix: (contribute) =>
      pi.contributeUserPromptPrefix((ctx) => (appliesTo(ctx) ? contribute(ctx) : undefined)),
    registerReminderProvider: (provider) =>
      pi.registerReminderProvider({
        name: provider.name,
        compute: (ctx) => (appliesTo(ctx) ? provider.compute(ctx) : null),
      }),
    on,
  };
}

function scopedTool(
  contribution: RuntimeToolContribution,
  appliesTo: AppliesTo,
): RuntimeToolContribution {
  return (ctx) => {
    if (!appliesTo(ctx)) return null;
    return typeof contribution === 'function' ? contribution(ctx) : contribution;
  };
}

function scopeHook<E, R>(
  handler: (event: E, ctx: TurnAssemblyCtx) => R,
  appliesTo: AppliesTo,
): (event: E, ctx: TurnAssemblyCtx) => R | undefined {
  return (event, ctx) => (appliesTo(ctx) ? handler(event, ctx) : undefined);
}

function scopeToolHook<I, S, R>(
  handler: (input: I, signal: S, ctx: TurnAssemblyCtx) => R,
  appliesTo: AppliesTo,
): (input: I, signal: S, ctx: TurnAssemblyCtx) => R | undefined {
  return (input, signal, ctx) => (appliesTo(ctx) ? handler(input, signal, ctx) : undefined);
}
