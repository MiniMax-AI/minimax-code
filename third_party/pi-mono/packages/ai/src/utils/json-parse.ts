import { parse as partialParse } from "partial-json";

const VALID_JSON_ESCAPES = new Set(['"', "\\", "/", "b", "f", "n", "r", "t", "u"]);

/** Default character ceiling for per-chunk partial JSON parsing during toolcall_delta streaming. */
export const MAX_STREAMING_JSON_PARSE_CHARS = 16_384;

function escapeControlCode(code: number): string {
	switch (code) {
		case 0x08:
			return "\\b";
		case 0x0c:
			return "\\f";
		case 0x0a:
			return "\\n";
		case 0x0d:
			return "\\r";
		case 0x09:
			return "\\t";
		default:
			return `\\u${code.toString(16).padStart(4, "0")}`;
	}
}

function isHexDigit(code: number): boolean {
	return (code >= 0x30 && code <= 0x39) || (code >= 0x41 && code <= 0x46) || (code >= 0x61 && code <= 0x66);
}

function hasFourHexDigits(json: string, start: number): boolean {
	if (start + 4 > json.length) return false;
	return (
		isHexDigit(json.charCodeAt(start)) &&
		isHexDigit(json.charCodeAt(start + 1)) &&
		isHexDigit(json.charCodeAt(start + 2)) &&
		isHexDigit(json.charCodeAt(start + 3))
	);
}

/**
 * Repairs malformed JSON string literals by:
 * - escaping raw control characters inside strings
 * - doubling backslashes before invalid escape characters
 *
 * Uses slice-based segment assembly and returns the input string untouched when no repair is needed.
 */
export function repairJson(json: string): string {
	let parts: string[] | undefined;
	let segmentStart = 0;
	let inString = false;

	const replaceAt = (index: number, replacement: string): void => {
		parts ??= [];
		if (index > segmentStart) {
			parts.push(json.slice(segmentStart, index));
		}
		parts.push(replacement);
		segmentStart = index + 1;
	};

	for (let index = 0; index < json.length; index++) {
		const code = json.charCodeAt(index);

		if (!inString) {
			if (code === 0x22) {
				inString = true;
			}
			continue;
		}

		if (code === 0x22) {
			inString = false;
			continue;
		}

		if (code === 0x5c) {
			const nextChar = json[index + 1];
			if (nextChar === undefined) {
				replaceAt(index, "\\\\");
				continue;
			}

			if (nextChar === "u" && hasFourHexDigits(json, index + 2)) {
				index += 5;
				continue;
			}

			if (nextChar !== "u" && VALID_JSON_ESCAPES.has(nextChar)) {
				index += 1;
				continue;
			}

			replaceAt(index, "\\\\");
			continue;
		}

		if (code <= 0x1f) {
			replaceAt(index, escapeControlCode(code));
		}
	}

	if (!parts) {
		return json;
	}
	if (segmentStart < json.length) {
		parts.push(json.slice(segmentStart));
	}
	return parts.join("");
}

type JsonReviver = (this: unknown, key: string, value: unknown, context?: { source?: string }) => unknown;

const INTEGER_LITERAL = /^-?(?:0|[1-9]\d*)$/;

/**
 * Keeps integer literals that a double cannot hold exactly as their source digits.
 *
 * Models sometimes emit long digit strings (ID numbers, snowflake IDs) as unquoted JSON
 * numbers. Plain JSON.parse rounds them to the nearest double, and schema coercion then
 * stringifies the rounded value, so a string parameter silently receives different digits.
 * Keeping the source text lets string parameters receive the digits the model emitted, while
 * number/integer parameters coerce the string back to the same double as before.
 * Relies on JSON.parse source text access (Node 21+); without it the rounded number is kept.
 */
const preserveUnsafeIntegerSource: JsonReviver = (_key, value, context) => {
	if (
		typeof value === "number" &&
		!Number.isSafeInteger(value) &&
		typeof context?.source === "string" &&
		INTEGER_LITERAL.test(context.source)
	) {
		return context.source;
	}
	return value;
};

export function parseJsonWithRepair<T>(json: string, reviver?: JsonReviver): T {
	try {
		return JSON.parse(json, reviver) as T;
	} catch (error) {
		const repairedJson = repairJson(json);
		if (repairedJson !== json) {
			return JSON.parse(repairedJson, reviver) as T;
		}
		throw error;
	}
}

function mayBeCompleteJson(trimmed: string): boolean {
	const first = trimmed[0];
	const last = trimmed[trimmed.length - 1];
	if (first === "{") return last === "}";
	if (first === "[") return last === "]";
	return true;
}

/**
 * Attempts to parse potentially incomplete JSON during streaming.
 * Always returns a valid object, even if the JSON is incomplete.
 * Integers beyond Number.MAX_SAFE_INTEGER in complete JSON are returned as their source digits.
 *
 * @param partialJson The partial JSON string from streaming
 * @returns Parsed object or empty object if parsing fails
 */
export function parseStreamingJson<T = Record<string, unknown>>(partialJson: string | undefined): T {
	if (!partialJson) {
		return {} as T;
	}
	const trimmed = partialJson.trim();
	if (trimmed === "") {
		return {} as T;
	}

	if (mayBeCompleteJson(trimmed)) {
		try {
			return parseJsonWithRepair<T>(partialJson, preserveUnsafeIntegerSource);
		} catch {
			// Incomplete nested object/array ending with } or ]: fall through to partial-json.
		}
	}

	try {
		const result = partialParse(partialJson);
		return (result ?? {}) as T;
	} catch {
		try {
			const result = partialParse(repairJson(partialJson));
			return (result ?? {}) as T;
		} catch {
			return {} as T;
		}
	}
}

/**
 * Incremental helper for `toolcall_delta` events: parses partial JSON while it stays within
 * `maxInlineChars` (default 16 KiB) and reuses `previous` once the buffer grows past that
 * threshold so large streamed tool arguments remain O(N) instead of O(N^2).
 * Callers must still invoke `parseStreamingJson(partialJson)` once when the tool call finishes.
 */
export function parseStreamingJsonChunk<T = Record<string, unknown>>(
	partialJson: string | undefined,
	previous?: T,
	maxInlineChars: number = MAX_STREAMING_JSON_PARSE_CHARS,
): T {
	if (!partialJson || partialJson.trim() === "") {
		return {} as T;
	}
	if (partialJson.length > maxInlineChars) {
		return previous ?? ({} as T);
	}
	return parseStreamingJson<T>(partialJson);
}
