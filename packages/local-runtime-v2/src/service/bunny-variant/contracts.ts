import type { AssistantMessageEvent, ThinkingLevel } from '@earendil-works/pi-ai';

/**
 * Developer Tools "多版本对比": replay one recorded model call under several prompt versions and
 * compare what the model does first. Dev and test builds only; nothing here runs a tool.
 */

/** Which conversation a recorded call belongs to, so the panel can group a task under Bunny. */
export type BunnyVariantSessionKind = 'bunny-main' | 'assignment' | 'review';

export interface BunnySessionPlacement {
  readonly kind: BunnyVariantSessionKind;
  /** The Bunny main conversation; a main conversation names itself. */
  readonly mainSessionId: string;
}

/** Where a Session sits in Bunny's tree; undefined for a Session Bunny has nothing to do with. */
export interface BunnySessionDirectory {
  describe(sessionId: string): Promise<BunnySessionPlacement | undefined>;
  /** The task and review Sessions a Bunny main conversation dispatched. */
  listDispatched(
    mainSessionId: string,
  ): Promise<readonly { readonly sessionId: string; readonly kind: 'assignment' | 'review' }[]>;
}

/** One recorded call as the overview lists it. */
export interface RecordedCallSummary {
  readonly callId: string;
  readonly turnId: string;
  readonly startedAtMs: number;
  readonly durationMs: number;
  /** When the attempt that answered sent its request, if observed. */
  readonly attemptStartedAtMs?: number;
  /** Absolute time of the first provider stream event, when observed. */
  readonly firstEventAtMs?: number;
  readonly providerId: string;
  readonly modelId: string;
  readonly apiId: string;
}

/**
 * Whether the request body of a recorded call can be read back. `payload_missing`: it was
 * recorded, but its file was deleted or damaged afterwards.
 */
export type RecordedRequestStatus =
  | 'available'
  | 'not_captured'
  | 'omitted_too_large'
  | 'capture_failed'
  | 'payload_missing';

export interface RecordedCallPayloads {
  readonly requestStatus: RecordedRequestStatus;
  /** The complete request body as it was sent; only with `available`. */
  readonly requestJson?: string;
  /** The provider response reassembled into its non-streaming shape, when kept. */
  readonly responseJson?: string;
}

/** A recorded call as the list shows it: whether it can be replayed and how it answered. */
export interface RecordedCall extends RecordedCallSummary {
  readonly requestStatus: RecordedRequestStatus;
  /** The provider response reassembled into its non-streaming shape, when kept. */
  readonly responseJson?: string;
}

/**
 * The only reader of recorded requests. Production reads the LLM Context Inspector history;
 * whoever fixes the payload capture only has to keep this contract.
 */
export interface RecordedCallSource {
  /**
   * Every call of a Session with its request status and response, in one read of its history:
   * a long conversation holds thousands of calls, so this must not read them one by one.
   */
  listCalls(sessionId: string): Promise<readonly RecordedCall[]>;
  /** Never throws for a call or body that is gone; `requestStatus` says why. */
  readPayloads(sessionId: string, callId: string): Promise<RecordedCallPayloads>;
}

type FirstActionType = 'tool' | 'text';

export interface FirstAction {
  readonly type: FirstActionType;
  readonly name?: string;
  /** The tool arguments as JSON, cut to a readable length. */
  readonly argsSummary?: string;
  /** Text blocks: the text. Reply tools such as send_to_user: the message, read from the full arguments. */
  readonly text?: string;
  /** The whole text when `text` had to be cut. */
  readonly fullText?: string;
  /** The tool's complete arguments, so a task or question can be drawn as Bunny would show it. */
  readonly input?: Record<string, unknown>;
}

export interface OriginalOutcome {
  readonly firstAction?: FirstAction;
  readonly firstText?: string;
  /** From the request to the first provider stream event. */
  readonly firstEventMs?: number;
  readonly durationMs: number;
}

export interface BunnyVariantCall {
  readonly callId: string;
  readonly sessionId: string;
  readonly sessionKind: BunnyVariantSessionKind;
  readonly mainSessionId: string;
  readonly turnId: string;
  readonly startedAtMs: number;
  readonly provider: string;
  readonly model: string;
  readonly api: string;
  readonly hasPayload: boolean;
  readonly requestStatus: RecordedRequestStatus;
  readonly original: OriginalOutcome;
}

export interface TextPatch {
  readonly find: string;
  readonly replace: string;
}

export type ThinkingOverride = 'off' | ThinkingLevel;

export interface VariantSpec {
  readonly id: string;
  readonly label: string;
  readonly kind: 'original' | 'systemFile' | 'patch';
  /** systemFile: a Bunny `system-prompt.md` read again for every run. */
  readonly path?: string;
  readonly patches?: readonly TextPatch[];
  readonly model?: string;
  readonly thinking?: ThinkingOverride;
}

/** `firstBlock` stops at the end of the first text or tool block; `firstTool` reads past text. */
export type StopAt = 'firstBlock' | 'firstTool';

export interface RunRequest {
  readonly sessionId: string;
  readonly callId: string;
  readonly n: number;
  readonly variants: readonly VariantSpec[];
  readonly stopAt?: StopAt;
}

export interface RunUsage {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
}

export interface VariantRun {
  readonly firstAction?: FirstAction;
  readonly firstText?: string;
  readonly firstEventMs?: number;
  readonly durationMs: number;
  readonly usage?: RunUsage;
  readonly error?: string;
}

interface VariantResult {
  readonly variantId: string;
  readonly runs: readonly VariantRun[];
}

/**
 * Why the local prompt file could not be swapped into a recorded request. `absent`: the request
 * holds no Bunny prompt at all. `differs`: it holds one that departs from the local rendering at
 * `line` (1-based, in the local rendering); `recorded` and `local` are that line from each side.
 */
export interface BunnyPromptMismatch {
  readonly reason: 'absent' | 'differs';
  /** The prompt file the request was compared with. */
  readonly promptPath: string;
  readonly line?: number;
  readonly recorded?: string;
  readonly local?: string;
}

export interface RunResponse {
  /** Variants that were not run because a text they replace is not in the request. */
  readonly anchorMismatch?: readonly string[];
  /** Set when a systemFile version is among them: where the prompts part ways. */
  readonly promptMismatch?: BunnyPromptMismatch;
  /**
   * systemFile versions that ran by replacing the prompt another build recorded (no local version
   * matched): that build's prompt differs from this one, and the replacement is rendered under
   * the switches config.yaml sets now, which may not be the ones the recording was made under.
   */
  readonly recordedPrompt?: readonly string[];
  readonly results: readonly VariantResult[];
}

/** Runtime-written text a patch can target, found in one recorded request. */
export type WrapperSegmentKind =
  | 'bunny-system-prompt'
  | 'task-criteria'
  | 'task-user-words'
  | 'execution-reminder'
  | 'execution-brief'
  | 'execution-constraints'
  | 'execution-criteria'
  | 'execution-conventions'
  | 'review-target'
  | 'review-goal'
  | 'review-criteria'
  | 'review-final-reply'
  | 'review-files'
  | 'review-verdict-contract';

export interface WrapperSegment {
  readonly kind: WrapperSegmentKind;
  /** The exact text: usable as a patch's `find` as is. */
  readonly text: string;
  /** JSON Pointer of the request string that holds it. */
  readonly pointer: string;
  /** UTF-16 offsets inside that string. */
  readonly start: number;
  readonly end: number;
  /** How many strings of the request hold this exact text; a patch replaces all of them. */
  readonly occurrences: number;
}

export interface SegmentsResponse {
  readonly sessionKind: BunnyVariantSessionKind;
  readonly segments: readonly WrapperSegment[];
}

/** The Bunny prompt file this runtime reads, polled so a saved edit can offer a rerun. */
export interface BunnyPromptFile {
  readonly path: string;
  readonly mtimeMs: number;
  /** Changes exactly when the file's content changes. */
  readonly contentHash: string;
  /** True when the content differs from the last committed version. */
  readonly modified: boolean;
}

/** Everything one variant run sends; the runner swaps it in for the payload it built. */
export interface VariantModelCall {
  readonly sessionId: string;
  readonly provider: string;
  readonly model: string;
  readonly api: string;
  readonly body: Record<string, unknown>;
  readonly modelOverride?: string;
  readonly thinking?: ThinkingOverride;
  readonly signal: AbortSignal;
}

export interface VariantModelRunner {
  stream(call: VariantModelCall): Promise<AsyncIterable<AssistantMessageEvent>>;
}

export class BunnyVariantError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 | 409,
    /** Set when the request body of the call cannot be read back. */
    readonly requestStatus?: RecordedRequestStatus,
  ) {
    super(message);
    this.name = 'BunnyVariantError';
  }
}
