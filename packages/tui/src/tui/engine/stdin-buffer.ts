/**
 * StdinBuffer buffers input and emits complete sequences.
 *
 * This is necessary because stdin data events can arrive in partial chunks,
 * especially for escape sequences like mouse events. Without buffering,
 * partial sequences can be misinterpreted as regular keypresses.
 *
 * For example, the mouse SGR sequence `\x1b[<35;20;5m` might arrive as:
 * - Event 1: `\x1b`
 * - Event 2: `[<35`
 * - Event 3: `;20;5m`
 *
 * The buffer accumulates these until a complete sequence is detected.
 * Call the `process()` method to feed input data.
 *
 * Based on code from OpenTUI (https://github.com/anomalyco/opentui)
 * MIT License - Copyright (c) 2025 opentui
 */

import { EventEmitter } from "events";
import { isKeyRelease, isKeyRepeat, matchesKey } from "./keys.js";

const ESC = "\x1b";
const DEFAULT_SEQUENCE_TIMEOUT_MS = 50;
const DEFAULT_ESCAPE_TIMEOUT_MS = 10;
const DEFAULT_PASTE_TIMEOUT_MS = 5_000;
export const BRACKETED_PASTE_START = "\x1b[200~";
export const BRACKETED_PASTE_END = "\x1b[201~";
export const MAX_BRACKETED_PASTE_CHARS = 1_048_576;

function trailingMarkerPrefixLength(text: string, marker: string): number {
	const maxPrefix = Math.min(text.length, marker.length - 1);
	for (let length = maxPrefix; length > 0; length--) {
		if (text.endsWith(marker.slice(0, length))) {
			return length;
		}
	}
	return 0;
}

const MAX_PASTE_CANCEL_BURST_CHARS = 256;
const MAX_PARTIAL_CSI_CANCEL_PREFIX_CHARS = 32;
// Only incomplete CSI numeric/modifier prefixes (never OSC `\x1b]`, DCS `\x1bP`, or APC `\x1b_`)
// can become a Kitty or modifyOtherKeys Ctrl+C / Escape cancel sequence across chunks.
const PARTIAL_CSI_CANCEL_PREFIX_REGEX = /^(?:\x1b|\x1b\x1b)\[[0-9;:]*$/;

function isCancelPress(sequence: string, allowEscape: boolean): boolean {
	if (isKeyRelease(sequence)) {
		return false;
	}
	if (matchesKey(sequence, "ctrl+c")) {
		return true;
	}
	// Never treat a lone 1-byte ESC as an unambiguous paste cancel because a split
	// `ESC [201~` end marker across a slow SSH link starts with a standalone ESC byte.
	if (allowEscape && sequence !== ESC && matchesKey(sequence, "escape")) {
		return true;
	}
	return false;
}

function isCancelRelease(sequence: string, allowEscape: boolean): boolean {
	if (!isKeyRelease(sequence)) {
		return false;
	}
	if (matchesKey(sequence, "ctrl+c")) {
		return true;
	}
	if (allowEscape && matchesKey(sequence, "escape")) {
		return true;
	}
	return false;
}

function parseExplicitPasteCancelSequences(
	candidate: string,
	allowEscape: boolean,
):
	| { kind: "matched"; sequences: string[] }
	| { kind: "partial"; remainder: string }
	| { kind: "none" } {
	if (
		candidate.length === 0 ||
		candidate.length > MAX_PASTE_CANCEL_BURST_CHARS ||
		candidate.includes(BRACKETED_PASTE_END) ||
		candidate.includes(BRACKETED_PASTE_START)
	) {
		return { kind: "none" };
	}
	// Do not hijack partial prefixes of ESC[200~ or ESC[201~
	if (
		(BRACKETED_PASTE_END.startsWith(candidate) && candidate.length < BRACKETED_PASTE_END.length) ||
		(BRACKETED_PASTE_START.startsWith(candidate) && candidate.length < BRACKETED_PASTE_START.length)
	) {
		return { kind: "none" };
	}
	const extracted = extractCompleteSequences(candidate);
	// WezTerm coalesced Escape press + Kitty CSI-u Escape release (`\x1b\x1b[27;...u`)
	if (
		allowEscape &&
		extracted.remainder === "" &&
		extracted.sequences.length === 2 &&
		extracted.sequences[0] === ESC &&
		isCancelRelease(extracted.sequences[1]!, true)
	) {
		return { kind: "matched", sequences: extracted.sequences };
	}
	if (
		extracted.sequences.length === 0 &&
		extracted.remainder.length <= MAX_PARTIAL_CSI_CANCEL_PREFIX_CHARS &&
		PARTIAL_CSI_CANCEL_PREFIX_REGEX.test(extracted.remainder)
	) {
		return { kind: "partial", remainder: extracted.remainder };
	}
	if (
		extracted.remainder === "" &&
		extracted.sequences.length > 0 &&
		extracted.sequences.some((seq) => isCancelPress(seq, allowEscape) && !isKeyRepeat(seq)) &&
		extracted.sequences.every(
			(seq) => isCancelPress(seq, allowEscape) || isCancelRelease(seq, allowEscape),
		)
	) {
		// Strip key-repeat events so holding Ctrl+C once to exit a stuck timed-out paste
		// cannot trigger both the exit confirmation and immediate exit in one physical press.
		return {
			kind: "matched",
			sequences: extracted.sequences.filter((seq) => !isKeyRepeat(seq)),
		};
	}
	return { kind: "none" };
}

export type BracketedPasteConsumeResult =
	| { status: "buffering"; overflowed: boolean; timedOut: boolean }
	| { status: "completed"; content: string | undefined; remaining: string }
	| { status: "interrupted"; sequences: string[] };

export function dispatchBracketedPasteResult(
	result: BracketedPasteConsumeResult,
	onPaste: (content: string) => void,
	onSequence: (sequence: string) => void,
	onRemaining: (remaining: string) => void,
): void {
	if (result.status === "completed") {
		if (result.content !== undefined) {
			onPaste(result.content);
		}
		if (result.remaining.length > 0) {
			onRemaining(result.remaining);
		}
		return;
	}
	if (result.status === "interrupted") {
		for (const sequence of result.sequences) {
			onSequence(sequence);
		}
	}
}

export class BracketedPasteAccumulator {
	private active = false;
	private overflowed = false;
	private timedOut = false;
	private pendingCancelPrefix = "";
	private buffer = "";

	isActive(): boolean {
		return this.active;
	}

	start(initialData = ""): BracketedPasteConsumeResult {
		this.active = true;
		this.overflowed = false;
		this.timedOut = false;
		this.pendingCancelPrefix = "";
		this.buffer = "";
		// Payload bytes sharing the opening `ESC [200~` chunk belong to the paste itself,
		// not a later interactive cancel keypress.
		return this.append(initialData, false);
	}

	/**
	 * Transitions an unclosed paste (whether short or oversized) into bounded
	 * drain/resync mode so buffered memory is released while any delayed paste
	 * tail chunks (including carriage returns or split `ESC` + `[201~`) continue
	 * draining safely until `ESC [201~`, a new `ESC [200~`, or an explicit cancel.
	 */
	markTimedOut(): void {
		if (!this.active) return;
		this.timedOut = true;
		this.overflowed = true;
		if (this.pendingCancelPrefix.length > 0) {
			this.buffer += this.pendingCancelPrefix;
			this.pendingCancelPrefix = "";
		}
		const trailingPrefix = Math.max(
			trailingMarkerPrefixLength(this.buffer, BRACKETED_PASTE_END),
			trailingMarkerPrefixLength(this.buffer, BRACKETED_PASTE_START),
		);
		this.buffer = trailingPrefix > 0 ? this.buffer.slice(-trailingPrefix) : "";
	}

	append(chunk: string, allowCancel = true): BracketedPasteConsumeResult {
		const hasPendingMarkerPrefix =
			trailingMarkerPrefixLength(this.buffer, BRACKETED_PASTE_END) > 0 ||
			trailingMarkerPrefixLength(this.buffer, BRACKETED_PASTE_START) > 0;
		// Only intercept interactive Ctrl+C / Escape cancel sequences after `pasteTimeout` has
		// transitioned an unclosed paste into timed-out resync mode, so in-flight pastes that
		// legitimately carry tmux CSI-u Ctrl+<letter> sequences are never split mid-paste.
		if (
			allowCancel &&
			this.timedOut &&
			(!hasPendingMarkerPrefix || this.pendingCancelPrefix.length > 0)
		) {
			const cancelCandidate = this.pendingCancelPrefix + chunk;
			const parsedCancel = parseExplicitPasteCancelSequences(cancelCandidate, this.timedOut);
			if (parsedCancel.kind === "matched") {
				this.clear();
				return { status: "interrupted", sequences: parsedCancel.sequences };
			}
			if (parsedCancel.kind === "partial") {
				this.pendingCancelPrefix = parsedCancel.remainder;
				return {
					status: "buffering",
					overflowed: this.overflowed,
					timedOut: this.timedOut,
				};
			}
			if (this.pendingCancelPrefix.length > 0) {
				this.buffer += this.pendingCancelPrefix;
				this.pendingCancelPrefix = "";
			}
		}

		this.buffer += chunk;

		while (true) {
			const endIndex = this.buffer.indexOf(BRACKETED_PASTE_END);
			const restartIndex = this.buffer.indexOf(BRACKETED_PASTE_START);

			if (restartIndex !== -1 && (endIndex === -1 || restartIndex < endIndex)) {
				this.overflowed = false;
				this.timedOut = false;
				this.pendingCancelPrefix = "";
				this.buffer = this.buffer.slice(restartIndex + BRACKETED_PASTE_START.length);
				continue;
			}

			if (endIndex !== -1) {
				const dropContent = this.overflowed || this.timedOut;
				const pastedContent = dropContent ? undefined : this.buffer.slice(0, endIndex);
				const remaining = this.buffer.slice(endIndex + BRACKETED_PASTE_END.length);
				const validContent =
					pastedContent !== undefined && pastedContent.length <= MAX_BRACKETED_PASTE_CHARS
						? pastedContent
						: undefined;
				this.clear();
				return { status: "completed", content: validContent, remaining };
			}

			const trailingPrefix = Math.max(
				trailingMarkerPrefixLength(this.buffer, BRACKETED_PASTE_END),
				trailingMarkerPrefixLength(this.buffer, BRACKETED_PASTE_START),
			);
			if (
				this.overflowed ||
				this.timedOut ||
				this.buffer.length - trailingPrefix > MAX_BRACKETED_PASTE_CHARS
			) {
				this.overflowed = true;
				// Retain only any active trailing prefix of an end or restart marker across chunks.
				this.buffer = trailingPrefix > 0 ? this.buffer.slice(-trailingPrefix) : "";
			}

			return {
				status: "buffering",
				overflowed: this.overflowed,
				timedOut: this.timedOut,
			};
		}
	}

	clear(): void {
		this.active = false;
		this.overflowed = false;
		this.timedOut = false;
		this.pendingCancelPrefix = "";
		this.buffer = "";
	}
}

/**
 * Check if a string is a complete escape sequence or needs more data
 */
function isCompleteSequence(data: string): "complete" | "incomplete" | "not-escape" {
	if (!data.startsWith(ESC)) {
		return "not-escape";
	}

	if (data.length === 1) {
		return "incomplete";
	}

	const afterEsc = data.slice(1);

	// CSI sequences: ESC [
	if (afterEsc.startsWith("[")) {
		// Check for old-style mouse sequence: ESC[M + 3 bytes
		if (afterEsc.startsWith("[M")) {
			// Old-style mouse needs ESC[M + 3 bytes = 6 total
			return data.length >= 6 ? "complete" : "incomplete";
		}
		return isCompleteCsiSequence(data);
	}

	// OSC sequences: ESC ]
	if (afterEsc.startsWith("]")) {
		return isCompleteOscSequence(data);
	}

	// DCS sequences: ESC P ... ESC \ (includes XTVersion responses)
	if (afterEsc.startsWith("P")) {
		return isCompleteDcsSequence(data);
	}

	// APC sequences: ESC _ ... ESC \ (includes Kitty graphics responses)
	if (afterEsc.startsWith("_")) {
		return isCompleteApcSequence(data);
	}

	// SS3 sequences: ESC O
	if (afterEsc.startsWith("O")) {
		// ESC O followed by a single character
		return afterEsc.length >= 2 ? "complete" : "incomplete";
	}

	// Meta key sequences: ESC followed by a single character
	if (afterEsc.length === 1) {
		return "complete";
	}

	// Unknown escape sequence - treat as complete
	return "complete";
}

/**
 * Check if CSI sequence is complete
 * CSI sequences: ESC [ ... followed by a final byte (0x40-0x7E)
 */
function isCompleteCsiSequence(data: string): "complete" | "incomplete" {
	if (!data.startsWith(`${ESC}[`)) {
		return "complete";
	}

	// Need at least ESC [ and one more character
	if (data.length < 3) {
		return "incomplete";
	}

	const payload = data.slice(2);

	// CSI sequences end with a byte in the range 0x40-0x7E (@-~)
	// This includes all letters and several special characters
	const lastChar = payload[payload.length - 1]!;
	const lastCharCode = lastChar.charCodeAt(0);

	if (lastCharCode >= 0x40 && lastCharCode <= 0x7e) {
		// Special handling for SGR mouse sequences
		// Format: ESC[<B;X;Ym or ESC[<B;X;YM
		if (payload.startsWith("<")) {
			// Must have format: <digits;digits;digits[Mm]
			const mouseMatch = /^<\d+;\d+;\d+[Mm]$/.test(payload);
			if (mouseMatch) {
				return "complete";
			}
			// If it ends with M or m but doesn't match the pattern, still incomplete
			if (lastChar === "M" || lastChar === "m") {
				// Check if we have the right structure
				const parts = payload.slice(1, -1).split(";");
				if (parts.length === 3 && parts.every((p) => /^\d+$/.test(p))) {
					return "complete";
				}
			}

			return "incomplete";
		}

		return "complete";
	}

	return "incomplete";
}

/**
 * Check if OSC sequence is complete
 * OSC sequences: ESC ] ... ST (where ST is ESC \ or BEL)
 */
function isCompleteOscSequence(data: string): "complete" | "incomplete" {
	if (!data.startsWith(`${ESC}]`)) {
		return "complete";
	}

	// OSC sequences end with ST (ESC \) or BEL (\x07)
	if (data.endsWith(`${ESC}\\`) || data.endsWith("\x07")) {
		return "complete";
	}

	return "incomplete";
}

/**
 * Check if DCS (Device Control String) sequence is complete
 * DCS sequences: ESC P ... ST (where ST is ESC \)
 * Used for XTVersion responses like ESC P >| ... ESC \
 */
function isCompleteDcsSequence(data: string): "complete" | "incomplete" {
	if (!data.startsWith(`${ESC}P`)) {
		return "complete";
	}

	// DCS sequences end with ST (ESC \)
	if (data.endsWith(`${ESC}\\`)) {
		return "complete";
	}

	return "incomplete";
}

/**
 * Check if APC (Application Program Command) sequence is complete
 * APC sequences: ESC _ ... ST (where ST is ESC \)
 * Used for Kitty graphics responses like ESC _ G ... ESC \
 */
function isCompleteApcSequence(data: string): "complete" | "incomplete" {
	if (!data.startsWith(`${ESC}_`)) {
		return "complete";
	}

	// APC sequences end with ST (ESC \)
	if (data.endsWith(`${ESC}\\`)) {
		return "complete";
	}

	return "incomplete";
}

/**
 * Split accumulated buffer into complete sequences
 */
function parseUnmodifiedKittyPrintableCodepoint(sequence: string): number | undefined {
	const match = sequence.match(/^\x1b\[(\d+)(?::\d*)?(?::\d+)?u$/);
	if (!match) return undefined;

	const codepoint = parseInt(match[1]!, 10);
	return codepoint >= 32 ? codepoint : undefined;
}

function extractCompleteSequences(buffer: string): { sequences: string[]; remainder: string } {
	const sequences: string[] = [];
	let pos = 0;

	while (pos < buffer.length) {
		const remaining = buffer.slice(pos);

		// Try to extract a sequence starting at this position
		if (remaining.startsWith(ESC)) {
			// Find the end of this escape sequence
			let seqEnd = 1;
			while (seqEnd <= remaining.length) {
				const candidate = remaining.slice(0, seqEnd);
				const status = isCompleteSequence(candidate);

				if (status === "complete") {
					// WezTerm with enable_kitty_keyboard sends the Escape key press as a
					// raw '\x1b' byte (simple text path in encode_kitty, ignoring
					// DISAMBIGUATE_ESCAPE_CODES) and the release as a full Kitty CSI-u
					// sequence. These arrive concatenated as '\x1b\x1b[27;...u'.
					// The buffer would normally treat '\x1b\x1b' as a complete meta-key
					// sequence (ESC + single char), leaving '[27;...u' to be typed as
					// plain text. If the character immediately following '\x1b\x1b'
					// would begin a new escape sequence, emit only the first ESC and
					// restart from the second.
					if (candidate === "\x1b\x1b") {
						const nextChar = remaining[seqEnd];
						if (
							nextChar === "[" || // CSI
							nextChar === "]" || // OSC
							nextChar === "O" || // SS3
							nextChar === "P" || // DCS
							nextChar === "_" // APC
						) {
							sequences.push(ESC);
							pos += 1;
							break;
						}
					}
					sequences.push(candidate);
					pos += seqEnd;
					break;
				} else if (status === "incomplete") {
					seqEnd++;
				} else {
					// Should not happen when starting with ESC
					sequences.push(candidate);
					pos += seqEnd;
					break;
				}
			}

			if (seqEnd > remaining.length) {
				return { sequences, remainder: remaining };
			}
		} else {
			// Not an escape sequence - take a single character
			sequences.push(remaining[0]!);
			pos++;
		}
	}

	return { sequences, remainder: "" };
}

export type StdinBufferOptions = {
	/**
	 * Maximum time to wait for an incomplete sequence such as CSI or mouse
	 * (default: 50ms).
	 */
	timeout?: number;
	/**
	 * Maximum time to wait after a lone ESC before treating it as Escape
	 * (default: 10ms). Increase for high-latency Alt+key input (SSH).
	 */
	escapeTimeout?: number;
	/**
	 * Maximum idle silence before abandoning an unterminated oversized bracketed
	 * paste drain (default: 5000ms). Kept separate from `timeout` so slow SSH
	 * paste chunks never leak as keypresses.
	 */
	pasteTimeout?: number;
};

export type StdinBufferEventMap = {
	data: [string];
	paste: [string];
};

/**
 * Buffers stdin input and emits complete sequences via the 'data' event.
 * Handles partial escape sequences that arrive across multiple chunks.
 */
export class StdinBuffer extends EventEmitter<StdinBufferEventMap> {
	private buffer: string = "";
	private timeout: ReturnType<typeof setTimeout> | null = null;
	private readonly timeoutMs: number;
	private readonly escapeTimeoutMs: number;
	private readonly pasteTimeoutMs: number;
	private readonly paste = new BracketedPasteAccumulator();
	private pendingKittyPrintableCodepoint: number | undefined;
	private suppressCtrlCRepeat = false;

	constructor(options: StdinBufferOptions = {}) {
		super();
		this.timeoutMs = options.timeout ?? DEFAULT_SEQUENCE_TIMEOUT_MS;
		this.escapeTimeoutMs = options.escapeTimeout ?? DEFAULT_ESCAPE_TIMEOUT_MS;
		this.pasteTimeoutMs = options.pasteTimeout ?? DEFAULT_PASTE_TIMEOUT_MS;
	}

	private scheduleTwoStageTimeout(timeoutMs: number, onExpire: () => void): void {
		// Timers run before stdin reads within one event-loop turn. If a render
		// blocks past the deadline, the rest of this sequence may already be
		// queued. Arm the final 1ms from inside the timer so Node runs it in a
		// later turn, after queued stdin has reached process(), which cancels it.
		this.timeout = setTimeout(() => {
			this.timeout = setTimeout(() => {
				this.timeout = null;
				onExpire();
			}, 1);
		}, Math.max(0, timeoutMs - 1));
	}

	public process(data: string | Buffer): void {
		// Clear any pending timeout
		if (this.timeout) {
			clearTimeout(this.timeout);
			this.timeout = null;
		}

		// Handle high-byte conversion (for compatibility with parseKeypress)
		// If buffer has single byte > 127, convert to ESC + (byte - 128)
		let str: string;
		if (Buffer.isBuffer(data)) {
			if (data.length === 1 && data[0]! > 127) {
				const byte = data[0]! - 128;
				str = `\x1b${String.fromCharCode(byte)}`;
			} else {
				str = data.toString();
			}
		} else {
			str = data;
		}

		if (str.length === 0 && this.buffer.length === 0 && !this.paste.isActive()) {
			this.emitDataSequence("");
			return;
		}

		// Some terminal paste actions send plain text even with mode 2004 enabled.
		// Preserve a multiline text chunk before splitting it into keypresses: CR
		// would otherwise submit each line. Require text after a newline so ordinary
		// text + Enter still submits. Never guess across chunks or control sequences;
		// bracketed paste remains the only unambiguous framing for those inputs.
		if (
			!this.paste.isActive() && this.buffer.length === 0 &&
			!/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(str) &&
			/[\r\n][^\r\n]/.test(str)
		) {
			this.pendingKittyPrintableCodepoint = undefined;
			this.emit("paste", str);
			return;
		}

		if (this.paste.isActive()) {
			const payload = this.buffer + str;
			this.buffer = "";
			this.handlePasteResult(this.paste.append(payload));
			return;
		}

		this.buffer += str;

		const startIndex = this.buffer.indexOf(BRACKETED_PASTE_START);
		if (startIndex !== -1) {
			if (startIndex > 0) {
				const beforePaste = this.buffer.slice(0, startIndex);
				const result = extractCompleteSequences(beforePaste);
				for (const sequence of result.sequences) {
					this.emitDataSequence(sequence);
				}
			}

			this.pendingKittyPrintableCodepoint = undefined;
			const afterStart = this.buffer.slice(startIndex + BRACKETED_PASTE_START.length);
			this.buffer = "";
			this.handlePasteResult(this.paste.start(afterStart));
			return;
		}

		const result = extractCompleteSequences(this.buffer);
		this.buffer = result.remainder;

		for (const sequence of result.sequences) {
			this.emitDataSequence(sequence);
		}

		if (this.buffer.length > 0) {
			const timeoutMs = this.buffer === ESC ? this.escapeTimeoutMs : this.timeoutMs;
			this.scheduleTwoStageTimeout(timeoutMs, () => {
				const flushed = this.flush();
				for (const sequence of flushed) {
					this.emitDataSequence(sequence);
				}
			});
		}
	}

	private handlePasteResult(result: BracketedPasteConsumeResult): void {
		if (result.status === "completed" || result.status === "interrupted") {
			this.pendingKittyPrintableCodepoint = undefined;
			dispatchBracketedPasteResult(
				result,
				(content) => this.emit("paste", content),
				(sequence) => this.emitDataSequence(sequence),
				(remaining) => this.process(remaining),
			);
			if (
				result.status === "interrupted" &&
				result.sequences.some((seq) => !isKeyRelease(seq) && matchesKey(seq, "ctrl+c")) &&
				!result.sequences.some((seq) => isKeyRelease(seq) && matchesKey(seq, "ctrl+c"))
			) {
				this.suppressCtrlCRepeat = true;
			}
			return;
		}

		this.pendingKittyPrintableCodepoint = undefined;
		if (result.timedOut) {
			return;
		}

		// Arm the separate two-stage paste idle timer for both normal buffering and
		// oversized draining so any already-queued stdin chunks arrive before expiry,
		// and unclosed pastes release memory into bounded resync drain mode.
		this.scheduleTwoStageTimeout(this.pasteTimeoutMs, () => {
			this.paste.markTimedOut();
		});
	}

	private emitDataSequence(sequence: string): void {
		if (this.suppressCtrlCRepeat) {
			if (isKeyRepeat(sequence) && matchesKey(sequence, "ctrl+c")) {
				return;
			}
			if (isKeyRelease(sequence) || !matchesKey(sequence, "ctrl+c")) {
				this.suppressCtrlCRepeat = false;
			} else {
				this.suppressCtrlCRepeat = false;
			}
		}
		const rawCodepoint = sequence.length === 1 ? sequence.codePointAt(0) : undefined;
		if (rawCodepoint !== undefined && rawCodepoint === this.pendingKittyPrintableCodepoint) {
			this.pendingKittyPrintableCodepoint = undefined;
			return;
		}

		this.pendingKittyPrintableCodepoint = parseUnmodifiedKittyPrintableCodepoint(sequence);
		this.emit("data", sequence);
	}

	flush(): string[] {
		if (this.timeout) {
			clearTimeout(this.timeout);
			this.timeout = null;
		}

		if (this.buffer.length === 0) {
			return [];
		}

		const sequences = [this.buffer];
		this.buffer = "";
		this.pendingKittyPrintableCodepoint = undefined;
		return sequences;
	}

	clear(): void {
		if (this.timeout) {
			clearTimeout(this.timeout);
			this.timeout = null;
		}
		this.buffer = "";
		this.paste.clear();
		this.pendingKittyPrintableCodepoint = undefined;
		this.suppressCtrlCRepeat = false;
	}

	getBuffer(): string {
		return this.buffer;
	}

	destroy(): void {
		this.clear();
	}
}
