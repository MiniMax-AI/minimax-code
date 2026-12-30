import type { SessionContext } from '@mavis/harness';
import { AppError } from '../errors.js';
import { PRIMARY_AGENT_NAME } from '../../service/agent/index.js';
import type { SessionRecord } from '../../service/session-system/index.js';
import {
  SYSTEM_PROMPT_REMINDER_SOURCES,
  SystemPromptOverrideError,
  overrideDecision,
  type SystemPromptOverrideDecision,
  type SystemPromptOverrideDocument,
  type SystemPromptOverrideService,
} from '../../service/system-prompt-override/index.js';
import {
  readSessionAgentExecutionSnapshot,
  type AgentHostTurnCapabilityLifecycle,
  type ProductionAgentPreparation,
  type ProductionAgentProductCapabilities,
} from '../../service/turn-system/index.js';

/** Id of the unsaved Session stand-in used when no local Session is open. */
const UNSAVED_PREVIEW_SESSION_ID = 'system-prompt-preview';

/**
 * Parts of the default prompt in prompt order, and the layer switch that keeps
 * each one (none: always kept in modules mode). The first six are listed even
 * without text, so the editor can say a part is empty for this Session.
 */
const PREVIEW_MODULES: readonly {
  readonly kind: string;
  readonly layer?: keyof SystemPromptOverrideDecision['layers'];
  readonly listedWhenEmpty?: true;
}[] = [
  { kind: 'identity', listedWhenEmpty: true },
  { kind: 'runtime_rules', layer: 'runtimeRules', listedWhenEmpty: true },
  { kind: 'instructions', layer: 'instructions', listedWhenEmpty: true },
  { kind: 'environment', layer: 'environment', listedWhenEmpty: true },
  { kind: 'session' },
  { kind: 'memory', layer: 'memory', listedWhenEmpty: true },
  { kind: 'skills', layer: 'skills', listedWhenEmpty: true },
  { kind: 'subagents' },
];

interface PromptSection {
  readonly kind: string;
  readonly startOffset: number;
  readonly endOffset: number;
}

export interface SystemPromptOverrideApplicationDependencies {
  readonly service: SystemPromptOverrideService;
  readonly agents: ProductionAgentProductCapabilities['agents'];
  readonly preparation: Pick<ProductionAgentPreparation, 'previewSystemPrompt'>;
  readonly sessions: {
    /**
     * A plain read of the Session record. Not the execution snapshot: that one first
     * makes the Session ready to run (legacy history import), and a preview writes nothing.
     */
    readSession(sessionId: string): Promise<SessionRecord | undefined>;
    /** Empty for a Session that has not run a Turn yet. */
    hasHistory?(sessionId: string): Promise<boolean>;
    /** Default workspace and tool-call mode for the unsaved new-conversation preview. */
    newConversationDefaults?: () => {
      readonly workspaceDir: string;
      readonly toolCallMode: SessionContext['toolCallMode'];
    };
  };
  /** Same capability lifecycle a real Turn leases, so Plugin Skills match the next Turn. */
  readonly turnCapabilities?: Pick<AgentHostTurnCapabilityLifecycle, 'acquire'>;
}

export interface SystemPromptOverrideView {
  readonly document?: SystemPromptOverrideDocument;
  readonly revision?: string;
  readonly parseError?: string;
  readonly reminderSources: typeof SYSTEM_PROMPT_REMINDER_SOURCES;
  readonly filePath: string;
  /** The saved file changes the next Turn of a Session it reaches. */
  readonly active: boolean;
}

interface SystemPromptPreviewModule {
  readonly kind: string;
  /** The part's text in the default prompt, its regions joined by blank lines. */
  readonly content: string;
  /** The previewed prompt carries this part; a part without text, when its switch is on. */
  readonly kept: boolean;
}

export interface SystemPromptPreview {
  readonly systemPrompt: string;
  readonly sections: readonly PromptSection[];
  readonly remindersOff: readonly string[];
  readonly applied: boolean;
  /** The Session's system prompt without any override. */
  readonly defaultSystemPrompt: string;
  readonly modules: readonly SystemPromptPreviewModule[];
}

/**
 * Developer Tools System Prompt editor: reads and writes the override file and
 * previews a Session's next system prompt. Every method fails closed with
 * SYSTEM_PROMPT_OVERRIDE_UNAVAILABLE where `beta.promptOverride` resolves off.
 */
export class SystemPromptOverrideApplication {
  constructor(private readonly dependencies: SystemPromptOverrideApplicationDependencies) {}

  async get(): Promise<SystemPromptOverrideView> {
    return run(async () => {
      const { service } = this.dependencies;
      service.requireAvailable();
      const state = await service.readState();
      return {
        ...(state.status === 'ok' ? { document: state.document } : {}),
        ...(state.status === 'absent' ? {} : { revision: state.revision }),
        ...(state.status === 'invalid' ? { parseError: state.error } : {}),
        reminderSources: SYSTEM_PROMPT_REMINDER_SOURCES,
        filePath: service.filePath,
        active:
          state.status === 'ok' && overrideDecision(state.document, state.revision) !== undefined,
      };
    });
  }

  put(document: SystemPromptOverrideDocument, expectedRevision?: string): Promise<string> {
    return run(() => this.dependencies.service.write(document, expectedRevision));
  }

  delete(expectedRevision?: string): Promise<void> {
    return run(() => this.dependencies.service.delete(expectedRevision));
  }

  /**
   * The system prompt the Session's next Turn would get with `draft` (or the
   * saved file when absent); without `sessionId`, the first Turn of a new local
   * conversation in `appMode`. Builds without a Turn: no Session write, no
   * skill catalog commit, no reminder provider runs.
   */
  preview(input: {
    readonly sessionId?: string;
    readonly draft?: SystemPromptOverrideDocument;
    readonly appMode?: 'coding' | 'work';
  }): Promise<SystemPromptPreview> {
    return run(async () => {
      const { service, agents, preparation, turnCapabilities } = this.dependencies;
      const { sessionId, draft } = input;
      service.requireAvailable();
      if (draft) service.validate(draft);
      const target = await this.previewTarget(sessionId, input.appMode);
      const agent = await readSessionAgentExecutionSnapshot(agents, target.session);
      if (!agent) {
        throw new AppError(409, 'SESSION_AGENT_UNAVAILABLE', "The Session's Agent cannot be read.");
      }
      const decision = await service.decisionFor(target.session, draft);
      const lease = await turnCapabilities?.acquire({
        sessionId: target.session.sessionId,
        turnId: 'system-prompt-preview',
      });
      try {
        const built = await preparation.previewSystemPrompt({
          session: target.session,
          agent,
          override: decision ?? null,
          isSessionFirstTurn: target.firstTurn,
          ...(lease?.capabilities ? { desktopCapabilities: lease.capabilities } : {}),
          ...(target.unsaved ? { unsavedSession: true } : {}),
        });
        return {
          systemPrompt: built.systemPrompt,
          sections: built.sections,
          remindersOff: decision?.remindersOff ?? [],
          applied: decision !== undefined,
          defaultSystemPrompt: built.defaultPrompt.text,
          modules: previewModules(built.defaultPrompt, built.sections, decision),
        };
      } finally {
        lease?.release();
      }
    });
  }

  private async previewTarget(
    sessionId: string | undefined,
    appMode: 'coding' | 'work' = 'coding',
  ): Promise<{
    readonly session: SessionContext;
    readonly firstTurn: boolean;
    readonly unsaved: boolean;
  }> {
    const { sessions } = this.dependencies;
    if (sessionId) {
      const session = await sessions.readSession(sessionId);
      if (!session) throw new AppError(404, 'SESSION_NOT_FOUND', 'Session not found.');
      const hasHistory = sessions.hasHistory ? await sessions.hasHistory(sessionId) : true;
      return { session, firstTurn: !hasHistory, unsaved: false };
    }
    const defaults = sessions.newConversationDefaults?.() ?? {
      workspaceDir: process.cwd(),
      toolCallMode: undefined,
    };
    return {
      session: {
        sessionId: UNSAVED_PREVIEW_SESSION_ID,
        agentName: PRIMARY_AGENT_NAME,
        workspaceDir: defaults.workspaceDir,
        isDefaultWorkspace: true,
        sessionType: 'branch',
        sessionKind: 'conversation',
        archived: false,
        status: 'idle',
        visibility: 'visible',
        appMode,
        createdAtMs: 0,
        updatedAtMs: 0,
        ...(defaults.toolCallMode ? { toolCallMode: defaults.toolCallMode } : {}),
      },
      firstTurn: true,
      unsaved: true,
    };
  }
}

/**
 * Every part of the default prompt with its text, and whether the previewed
 * prompt carries it. The draft build answers that for a part with text, so the
 * gates that decide where an override applies live only in the harness; a part
 * without text has nothing to find there, so its switch answers.
 */
function previewModules(
  defaultPrompt: { readonly text: string; readonly sections: readonly PromptSection[] },
  draftSections: readonly PromptSection[],
  decision: SystemPromptOverrideDecision | undefined,
): readonly SystemPromptPreviewModule[] {
  const carried = new Set(draftSections.map((section) => section.kind));
  return PREVIEW_MODULES.flatMap(({ kind, layer, listedWhenEmpty }) => {
    const content = defaultPrompt.sections
      .filter((section) => section.kind === kind)
      .map((section) => defaultPrompt.text.slice(section.startOffset, section.endOffset))
      .join('\n\n');
    if (!content && !listedWhenEmpty) return [];
    return [{ kind, content, kept: content ? carried.has(kind) : switchedOn(decision, layer) }];
  });
}

/** The switch of a part without text: a raw prompt composes no part. */
function switchedOn(
  decision: SystemPromptOverrideDecision | undefined,
  layer: keyof SystemPromptOverrideDecision['layers'] | undefined,
): boolean {
  if (!decision) return true;
  if (decision.rawSystemPrompt) return false;
  return layer ? decision.layers[layer] : true;
}

async function run<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof SystemPromptOverrideError) {
      throw new AppError(STATUS[error.code], error.code, error.message);
    }
    throw error;
  }
}

const STATUS: Readonly<Record<SystemPromptOverrideError['code'], number>> = {
  SYSTEM_PROMPT_OVERRIDE_UNAVAILABLE: 403,
  SYSTEM_PROMPT_OVERRIDE_CONFLICT: 409,
  SYSTEM_PROMPT_OVERRIDE_INVALID: 400,
};
