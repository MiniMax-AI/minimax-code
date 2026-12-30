import type { ContextUsagePromptRange } from '../contracts.js';

/** The composed system prompt and the Context Usage ranges measured inside it. */
export interface ComposedPrompt {
  readonly text: string;
  readonly ranges: readonly ContextUsagePromptRange[];
}

/**
 * Main-Agent prompt overrides: launch flags or the development override file.
 * `rawSystemPrompt` is the whole prompt; otherwise `customPrompt` replaces the
 * identity prompt, `appendSystemPrompt` follows it and `layers` leaves whole
 * layers out. Hidden task children and coordinators never receive them.
 */
export interface SystemPromptOverrides {
  /** The whole composed prompt as written: no layer, rule or other override is added. */
  readonly rawSystemPrompt?: string;
  readonly customPrompt?: string;
  readonly appendSystemPrompt?: string;
  readonly layers?: SystemPromptLayerSwitches;
}

/** `false` leaves that layer out of the composed prompt; absent keeps it. */
export interface SystemPromptLayerSwitches {
  /** Harness, response-style and preamble rules inserted into the identity text. */
  readonly runtimeRules?: boolean;
  /** The instructions preamble and the global and project instruction layers. */
  readonly instructions?: boolean;
  readonly environment?: boolean;
  readonly memory?: boolean;
  readonly skills?: boolean;
}

/** Where one composed layer sits in the prompt text (UTF-16 offsets). */
export interface SystemPromptSection {
  readonly kind:
    | 'identity'
    | 'runtime_rules'
    | 'append'
    | 'instructions'
    | 'environment'
    | 'session'
    | 'memory'
    | 'skills'
    | 'subagents'
    | 'raw';
  readonly startOffset: number;
  readonly endOffset: number;
}

/**
 * Host wording inserted into the identity prompt. The harness owns where each
 * rule lands and aligns heading levels to the prompt's hierarchy.
 */
export interface SystemPromptRuntimeRules {
  /** Inserted under `# Harness`. */
  readonly harness: string;
  /** Inserted under `## Response Style`, else under `# Communication & Delivery`. */
  readonly responseStyle: string;
  /**
   * Interactive surfaces only. Inserted under `## Preamble messages`, else
   * under `# Communication & Delivery`.
   */
  readonly preamble: string;
}

/**
 * The `# Environment` layer as the Host worded it. The harness keeps the order
 * and only adds the heading and the blank lines between rule paragraphs.
 */
export interface SystemPromptEnvironmentFacts {
  /** Lines directly under the heading, already worded by the Host. */
  readonly entries: readonly string[];
  /** Rule paragraphs after the entries, separated by blank lines. */
  readonly rules: readonly string[];
}

/** Host wording of one memory block; the harness renders the tag and body. */
export interface SystemPromptMemoryBlockWording {
  /** Appended verbatim inside the opening tag, e.g. ` path="…"`. */
  readonly attributes?: string;
  /** Lines between the opening tag and the body. */
  readonly intro: string;
}

/** Metadata of one memory topic; topic bodies are never injected. */
export interface SystemPromptMemoryTopic {
  readonly name: string;
  readonly description: string;
  /** Third line of the topic entry, e.g. `path: …` or `size: N bytes`. */
  readonly detail: string;
}

/** One readable Agent memory directory, canonical owner first. */
export interface SystemPromptAgentMemory {
  /** Retired owners are shown read-only inside one shared extra budget. */
  readonly canonical: boolean;
  readonly main: string;
  readonly summary: string;
  readonly topics: readonly SystemPromptMemoryTopic[];
  readonly wording: {
    readonly summary: SystemPromptMemoryBlockWording;
    readonly tail: SystemPromptMemoryBlockWording;
    readonly topics: SystemPromptMemoryBlockWording;
    /** Body of the note shown when the main memory is capped without a summary. */
    readonly note: string;
  };
}

/** One day of the canonical Agent's daily notes. */
export interface SystemPromptDailyNote {
  /** Local calendar date, `YYYY-MM-DD`. */
  readonly date: string;
  readonly content: string;
}

/** Raw memory the Host read for this Turn; the harness applies the budget and formats. */
export interface SystemPromptMemoryFacts {
  /** Shared user profile text, shown before Agent memory. */
  readonly userProfile?: string;
  /** Host guidance shown after the profile's `---` rule. */
  readonly userProfileGuidance: string;
  /**
   * Host 读到的记忆版本（配置里的真实选择）。只有显式 V2 才把资料放进整个共享预算；
   * 缺失按 V1 处理——V1 读空或记忆关闭同样会交出空数组，不能从空数据反推版本。
   */
  readonly memoryV2?: boolean;
  /** Readable Agent memory directories; empty when Agent recall is off. */
  readonly agents: readonly SystemPromptAgentMemory[];
  /** Today first, one entry per day back to seven days ago; absent when unread. */
  readonly dailyNotes?: readonly SystemPromptDailyNote[];
  /** A digest the Host already formatted; used only when `dailyNotes` is absent. */
  readonly dailyDigest?: string;
}

/**
 * Facts the Host collected for one system prompt. The harness owns the layer
 * order, the block skeletons, the shared memory budget and range offsets; all
 * product wording arrives here.
 */
export interface SystemPromptFacts {
  readonly persona?: string;
  /** Receives the runtime rules; the Host supplies any fallback identity. */
  readonly corePrompt: string;
  readonly basePrompt: string;
  /** Rendered by an Agent profile owner for the current surface. */
  readonly surfacePrompt?: string;
  readonly sessionPrompt: string;
  /** Precedes the instruction layers when at least one of them is present. */
  readonly instructionsPreamble?: string;
  readonly globalInstructions: string;
  readonly projectInstructions: string;
  readonly overrides?: SystemPromptOverrides;
  /**
   * False for a non-interactive surface (a task child), which gets the Session
   * Context layer instead of the root Session guidance and no overrides.
   */
  readonly interactiveSurface: boolean;
  readonly runtimeRules: SystemPromptRuntimeRules;
  readonly environment: SystemPromptEnvironmentFacts;
  /** Absent when the Host has no memory reader. */
  readonly memory?: SystemPromptMemoryFacts;
  readonly skillsCatalog: string;
  /** Host catalog rendered right after the Skills catalog, e.g. `<available_subagents>`. */
  readonly subagentCatalog?: string;
  /**
   * A trusted coordinator owns its whole identity prompt: only `corePrompt` and
   * the global instructions, without persona, runtime rules, overrides or
   * project instructions.
   */
  readonly coordinatorIdentity?: boolean;
  /** The coordination memory pipeline's block, last in the prompt; absent for every other Agent. */
  readonly coordinatorMemory?: string;
}
