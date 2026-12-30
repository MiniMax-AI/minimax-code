/**
 * Whether a turn read the session its input referenced, as the probe's consumers record it.
 *
 * `unavailable` is the honest answer whenever the probe is not wired or failed: it says the
 * fact was not observed, never that the session went unread.
 */
export type ReferencedSessionRead = 'read' | 'not_read' | 'unavailable';

export type ReferenceConsumptionVerdict = 'consumed' | 'not_consumed' | 'unknown';

/** Stable, machine-readable reason for the verdict. */
export type ReferenceConsumptionReason =
  /** A read call returned the referenced session's messages. */
  | 'referenced_session_read'
  /** A read call also carried the quoted message id(s). */
  | 'quoted_message_read'
  /** The turn issued no message-reading call at all. */
  | 'no_read_call'
  /** A read call targeted the referenced session but failed. */
  | 'read_call_failed'
  /** Read calls exist, none of them for the referenced session. */
  | 'read_call_other_session'
  /** The session was read, but not the quoted message, and a hit was required. */
  | 'quoted_message_not_in_read'
  /** No referenced session and no quoted message id were supplied. */
  | 'no_reference_target'
  /** No tool-call record was available to inspect. */
  | 'tool_calls_unavailable'
  /** A read call named the current session (`me`) that could not be resolved. */
  | 'read_call_unresolved'
  /** The only matching read call never reached a terminal success. */
  | 'read_call_incomplete';

/** The reference the turn was supposed to consume. */
export interface ReferenceTarget {
  /** Session id carried by `<session-reference>`. */
  readonly sessionId?: string;
  /** SSH project runtime id when the referenced session lives on an SSH host. */
  readonly runtimeId?: string;
  /** Quoted message ids, when the caller knows them. */
  readonly messageIds?: readonly string[];
}

export interface ReferenceConsumptionProbeOptions {
  /** Resolves the `session_id: "me"` alias used by the read tools. */
  readonly currentSessionId?: string;
  /**
   * Require the read call to carry a quoted message id, not just the session.
   * Default `false`: reading the referenced session counts as consumption.
   */
  readonly requireMessageHit?: boolean;
}

/** How a call was recognised as a message read. */
export type ReadCallMatch =
  /** The `session_messages` tool, top level or as a PTC child. */
  | 'session_messages_tool'
  /** The `mavis` tool with the `session messages` command. */
  | 'mavis_command'
  /** A shell call running the `mavis session messages` CLI. */
  | 'shell_command'
  /** A `run_code` body calling `session_messages` with no child record. */
  | 'run_code_source';

/** Whether the call could name a session, and whether it did. */
export type SessionResolution =
  /** A concrete session id was read from the arguments. */
  | 'resolved'
  /** `me`, or a missing id, with no `currentSessionId` to resolve it. */
  | 'alias_unresolved'
  /** Recognised from free text (shell command / run_code body). */
  | 'not_addressable';

/**
 * `succeeded` when the call finished (or carried no status at all — a record
 * that exists is treated as issued), `failed` on a terminal failure,
 * `incomplete` while still running or when a PTC child outcome is unknown.
 */
export type ReadCallOutcome = 'succeeded' | 'failed' | 'incomplete';

export interface ObservedReadCall {
  readonly toolName: string;
  readonly toolCallId?: string;
  readonly parentToolCallId?: string;
  /** True when the call was issued from inside a `run_code` PTC batch. */
  readonly fromPtcChild: boolean;
  readonly matchedBy: ReadCallMatch;
  /** The raw `session_id` argument, including the `me` alias. */
  readonly sessionIdArg?: string;
  /** `sessionIdArg` resolved against `currentSessionId`. */
  readonly resolvedSessionId?: string;
  readonly resolution: SessionResolution;
  readonly outcome: ReadCallOutcome;
  /** Target message ids found in this call's arguments or result. */
  readonly matchedMessageIds: readonly string[];
  /** The command / source text a shell or run_code call was recognised from. */
  readonly searchText?: string;
}

export interface ReferenceConsumptionReading {
  readonly verdict: ReferenceConsumptionVerdict;
  readonly reason: ReferenceConsumptionReason;
  readonly target: ReferenceTarget;
  /** Every message-reading call seen in the turn, in record order. */
  readonly readCalls: readonly ObservedReadCall[];
  /** The subset that targeted the referenced session or quoted message. */
  readonly matchingCalls: readonly ObservedReadCall[];
  /** Union of the quoted message ids the matching calls actually carried. */
  readonly matchedMessageIds: readonly string[];
  /** True when the consumption evidence came from inside a `run_code` call. */
  readonly consumedViaPtcChild: boolean;
}
