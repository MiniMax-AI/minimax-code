import { describe, expect, it } from "vitest";
import { convertMessages } from "../src/providers/google-shared.ts";
import type { Context, Model } from "../src/types.ts";

function makeModel<TApi extends "google-generative-ai" | "google-vertex">(
	api: TApi,
	provider: Model<TApi>["provider"],
	id: string,
): Model<TApi> {
	return {
		id,
		name: id,
		api,
		provider,
		baseUrl: "https://example.com",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128000,
		maxTokens: 8192,
	};
}

function makeContext(
	model: { api: string; provider: string; id: string },
	mediaMimeType = "image/png",
): Context {
	const now = Date.now();
	return {
		messages: [
			{ role: "user", content: "read the files", timestamp: now },
			{
				role: "assistant",
				content: [
					{ type: "toolCall", id: "call_a", name: "read", arguments: { path: "a.txt" } },
					{ type: "toolCall", id: "call_img", name: "read", arguments: { path: "image.png" } },
					{ type: "toolCall", id: "call_b", name: "read", arguments: { path: "b.txt" } },
				],
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "toolUse",
				timestamp: now,
			},
			{
				role: "toolResult",
				toolCallId: "call_a",
				toolName: "read",
				content: [{ type: "text", text: "alpha text" }],
				isError: false,
				timestamp: now,
			},
			{
				role: "toolResult",
				toolCallId: "call_img",
				toolName: "read",
				content: [{ type: "image", data: "abc", mimeType: mediaMimeType }],
				isError: false,
				timestamp: now,
			},
			{
				role: "toolResult",
				toolCallId: "call_b",
				toolName: "read",
				content: [{ type: "text", text: "beta text" }],
				isError: false,
				timestamp: now,
			},
		],
	};
}

describe("google-shared image tool result routing", () => {
	it("keeps parallel function responses together and appends images after them for Gemini 2.x", () => {
		const model = makeModel("google-generative-ai", "google", "gemini-2.5-flash");
		const contents = convertMessages(model, makeContext(model));

		expect(contents).toHaveLength(3);
		const parts = contents[2].parts ?? [];
		expect(parts).toHaveLength(5);
		expect(parts.slice(0, 3).every((part) => part.functionResponse && !part.functionResponse.parts)).toBe(true);
		expect(parts[3]?.text).toBe("Tool result image:");
		expect(parts[4]?.inlineData).toEqual({ mimeType: "image/png", data: "abc" });
	});

	it("nests image tool results for Gemini 3 Google API models", () => {
		const model = makeModel("google-generative-ai", "google", "gemini-3-pro-preview");
		const contents = convertMessages(model, makeContext(model));

		expect(contents).toHaveLength(3);
		const toolResultTurn = contents[2];
		expect(toolResultTurn.parts).toHaveLength(3);
		const imageResponse = toolResultTurn.parts?.[1]?.functionResponse;
		expect(imageResponse).toBeTruthy();
		expect(imageResponse?.parts).toHaveLength(1);
		expect(imageResponse?.parts?.[0]?.inlineData).toBeTruthy();
	});

	it.each(["audio/mpeg", "video/mp4"])("appends %s tool output after the Gemini 3 function responses", (mimeType) => {
		const model = makeModel("google-generative-ai", "google", "gemini-4-argon");
		const contents = convertMessages(model, makeContext(model, mimeType));

		expect(contents).toHaveLength(3);
		const parts = contents[2].parts ?? [];
		expect(parts.slice(0, 3).every((part) => part.functionResponse && !part.functionResponse.parts)).toBe(true);
		expect(parts.slice(3)).toEqual([{ text: "Tool result media from read:" }, { inlineData: { mimeType, data: "abc" } }]);
	});

	it("keeps user text after parallel tool results in its own user content", () => {
		const model = makeModel("google-generative-ai", "google", "gemini-3.8-flash");
		const context = makeContext(model, "application/pdf");
		context.messages.push(
			{ role: "user", content: "<system-reminder>todo</system-reminder>", timestamp: Date.now() },
			{ role: "user", content: [{ type: "text", text: "what now?" }], timestamp: Date.now() },
		);
		const contents = convertMessages(model, context);

		expect(contents.map((content) => content.role)).toEqual(["user", "model", "user", "user"]);
		const parts = contents[2].parts ?? [];
		expect(parts).toHaveLength(3);
		expect(parts.every((part) => part.functionResponse && part.text === undefined)).toBe(true);
		expect(parts[0].functionResponse?.response).toEqual({ output: "alpha text" });
		expect(parts[2].functionResponse?.response).toEqual({ output: "beta text" });
		// Consecutive text messages join the new content, never the tool results.
		expect(contents[3].parts).toEqual([{ text: "<system-reminder>todo</system-reminder>" }, { text: "what now?" }]);
	});

	it("keeps user text after a failed tool result in its own user content", () => {
		const model = makeModel("google-generative-ai", "google", "gemini-3.8-flash");
		const context = makeContext(model, "application/pdf");
		const lastResult = context.messages[context.messages.length - 1];
		if (lastResult.role === "toolResult") lastResult.isError = true;
		context.messages.push({ role: "user", content: "try again", timestamp: Date.now() });
		const contents = convertMessages(model, context);

		expect(contents[2].parts?.[2]?.functionResponse?.response).toEqual({ error: "beta text" });
		expect(contents[3].parts).toEqual([{ text: "try again" }]);
	});

	it("keeps a user image beside the function responses because it cannot ride their text", () => {
		const model = makeModel("google-generative-ai", "google", "gemini-3.8-flash");
		const context = makeContext(model, "application/pdf");
		context.messages.push({
			role: "user",
			content: [
				{ type: "text", text: "see this" },
				{ type: "image", data: "xyz", mimeType: "image/png" },
			],
			timestamp: Date.now(),
		});
		const contents = convertMessages(model, context);

		expect(contents.map((content) => content.role)).toEqual(["user", "model", "user"]);
		const parts = contents[2].parts ?? [];
		expect(parts.slice(0, 3).every((part) => part.functionResponse)).toBe(true);
		expect(parts.slice(3)).toEqual([{ text: "see this" }, { inlineData: { mimeType: "image/png", data: "xyz" } }]);
		expect(parts[2].functionResponse?.response).toEqual({ output: "beta text" });
	});

	it("signs the same calls with appended text as without it", () => {
		const model = makeModel("google-generative-ai", "google", "gemini-3.8-flash");
		const context = makeContext({ ...model, id: "gemini-2.5-flash", provider: "other" }, "application/pdf");
		context.messages.push({ role: "user", content: "<system-reminder>todo</system-reminder>", timestamp: Date.now() });
		const contents = convertMessages(model, context);

		// Appending text must not change which calls carry the placeholder.
		expect(contents[1].parts?.find((part) => part.functionCall)?.thoughtSignature).toBe(
			"skip_thought_signature_validator",
		);
		expect(contents[3].parts).toEqual([{ text: "<system-reminder>todo</system-reminder>" }]);
	});

	it("nests PDF tool output inside the Gemini 3 function response", () => {
		const model = makeModel("google-generative-ai", "google", "gemini-4-argon");
		const contents = convertMessages(model, makeContext(model, "application/pdf"));

		expect(contents).toHaveLength(3);
		expect(contents[2].parts?.[1]?.functionResponse?.parts).toEqual([
			{ inlineData: { mimeType: "application/pdf", data: "abc" } },
		]);
	});
});

/** A clean user message, then an unsigned tool call from another model and its result. */
function makeCrossModelToolTurn(model: { api: string; provider: string; id: string }): Context {
	const now = Date.now();
	return {
		messages: [
			{ role: "user", content: "read the files", timestamp: now },
			{
				role: "assistant",
				content: [{ type: "toolCall", id: "call_a", name: "read", arguments: { path: "a.txt" } }],
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "toolUse",
				timestamp: now,
			},
			{
				role: "toolResult",
				toolCallId: "call_a",
				toolName: "read",
				content: [{ type: "text", text: "alpha text" }],
				isError: false,
				timestamp: now,
			},
		],
	};
}

const USER_IMAGE_MESSAGE = {
	role: "user" as const,
	content: [
		{ type: "text" as const, text: "see this" },
		{ type: "image" as const, data: "xyz", mimeType: "image/png" },
	],
	timestamp: Date.now(),
};

describe("google-shared placeholder signatures when a user message joins the tool turn", () => {
	it("signs the cross-model call when a user image joins the function responses", () => {
		const model = makeModel("google-generative-ai", "google", "gemini-4-carbon");
		const context = makeCrossModelToolTurn({ ...model, id: "other-model", provider: "other" });
		context.messages.push({ ...USER_IMAGE_MESSAGE, timestamp: Date.now() });
		const contents = convertMessages(model, context);

		expect(contents.map((content) => content.role)).toEqual(["user", "model", "user"]);
		const parts = contents[2].parts ?? [];
		expect(parts[0]?.functionResponse).toBeTruthy();
		expect(parts.slice(1)).toEqual([{ text: "see this" }, { inlineData: { mimeType: "image/png", data: "xyz" } }]);
		// The merged block still carries a function response, so Gemini stays in the tool turn
		// and validates the unsigned cross-model step of that turn.
		expect(contents[1].parts?.find((part) => part.functionCall)?.thoughtSignature).toBe(
			"skip_thought_signature_validator",
		);
	});

	it("signs the cross-model call when deferred tool media precedes a plain user message", () => {
		const model = makeModel("google-generative-ai", "google", "gemini-4-carbon");
		const context = makeCrossModelToolTurn({ ...model, id: "other-model", provider: "other" });
		const lastResult = context.messages[context.messages.length - 1];
		if (lastResult.role === "toolResult") {
			lastResult.content = [{ type: "image", data: "abc", mimeType: "video/mp4" }];
		}
		context.messages.push({ role: "user", content: "what now?", timestamp: Date.now() });
		const contents = convertMessages(model, context);

		const parts = contents[2].parts ?? [];
		expect(parts[0]?.functionResponse).toBeTruthy();
		expect(parts.slice(1)).toEqual([
			{ text: "Tool result media from read:" },
			{ inlineData: { mimeType: "video/mp4", data: "abc" } },
		]);
		// The tool result content keeps its media; only the user text moves out of it.
		expect(contents[3].parts).toEqual([{ text: "what now?" }]);
		expect(contents[1].parts?.find((part) => part.functionCall)?.thoughtSignature).toBe(
			"skip_thought_signature_validator",
		);
	});

	it("leaves the cross-model call unsigned once a later user message opens a new turn", () => {
		const model = makeModel("google-generative-ai", "google", "gemini-4-carbon");
		const context = makeCrossModelToolTurn({ ...model, id: "other-model", provider: "other" });
		context.messages.push(
			{ ...USER_IMAGE_MESSAGE, timestamp: Date.now() },
			{
				role: "assistant",
				content: [{ type: "text", text: "Done" }],
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "stop",
				timestamp: Date.now(),
			},
			{ role: "user", content: "next question", timestamp: Date.now() },
		);
		const contents = convertMessages(model, context);

		expect(contents.map((content) => content.role)).toEqual(["user", "model", "user", "model", "user"]);
		expect(contents[4].parts?.some((part) => part.functionResponse)).toBe(false);
		expect(contents[1].parts?.find((part) => part.functionCall)?.thoughtSignature).toBeUndefined();
		expect(JSON.stringify(contents)).not.toContain("skip_thought_signature_validator");
	});

	it("does not add skip_thought_signature_validator for Vertex", () => {
		const model = makeModel("google-vertex", "google-vertex", "gemini-4-carbon");
		const context = makeCrossModelToolTurn({ ...model, id: "other-model", provider: "other" });
		context.messages.push({ ...USER_IMAGE_MESSAGE, timestamp: Date.now() });
		const contents = convertMessages(model, context);

		const parts = contents[2].parts ?? [];
		expect(parts[0]?.functionResponse).toBeTruthy();
		expect(contents[1].parts?.find((part) => part.functionCall)?.thoughtSignature).toBeUndefined();
		expect(JSON.stringify(contents)).not.toContain("skip_thought_signature_validator");
	});
});

const VALID_THOUGHT_SIGNATURE = "AAAAAAAAAAAAAAAAAAAAAA==";

/**
 * A history ending in tool results: one step carries a real signature, the next
 * step is an unsigned cross-model call.
 */
function makeMixedSignatureToolTurn(model: { api: string; provider: string; id: string }): Context {
	const now = Date.now();
	return {
		messages: [
			{ role: "user", content: "read the files", timestamp: now },
			{
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "call_a",
						name: "read",
						arguments: { path: "a.txt" },
						thoughtSignature: VALID_THOUGHT_SIGNATURE,
					},
				],
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "toolUse",
				timestamp: now,
			},
			{
				role: "toolResult",
				toolCallId: "call_a",
				toolName: "read",
				content: [{ type: "text", text: "alpha text" }],
				isError: false,
				timestamp: now,
			},
			{
				role: "assistant",
				content: [{ type: "toolCall", id: "call_b", name: "read", arguments: { path: "b.txt" } }],
				api: model.api,
				provider: "other",
				model: "other-model",
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: "toolUse",
				timestamp: now,
			},
			{
				role: "toolResult",
				toolCallId: "call_b",
				toolName: "read",
				content: [{ type: "text", text: "beta text" }],
				isError: false,
				timestamp: now,
			},
		],
	};
}

describe("google-shared appending text after tool results", () => {
	it("keeps the converted history intact and only appends the text content", () => {
		const model = makeModel("google-generative-ai", "google", "gemini-4-carbon");
		const historyOnly = makeMixedSignatureToolTurn(model);
		const withText = makeMixedSignatureToolTurn(model);
		withText.messages.push({ role: "user", content: "what now?", timestamp: Date.now() });

		const historySnapshot = JSON.stringify(historyOnly.messages);
		const withTextSnapshot = JSON.stringify(withText.messages);
		const historyContents = convertMessages(model, historyOnly);
		const withTextContents = convertMessages(model, withText);

		expect(withTextContents).toHaveLength(historyContents.length + 1);
		expect(withTextContents.slice(0, historyContents.length)).toEqual(historyContents);
		expect(withTextContents[historyContents.length]).toEqual({ role: "user", parts: [{ text: "what now?" }] });
		// Converting must not rewrite the input messages either.
		expect(JSON.stringify(historyOnly.messages)).toBe(historySnapshot);
		expect(JSON.stringify(withText.messages)).toBe(withTextSnapshot);
	});

	it("keeps the real signature and still signs the unsigned step", () => {
		const model = makeModel("google-generative-ai", "google", "gemini-4-carbon");
		const context = makeMixedSignatureToolTurn(model);
		context.messages.push({ role: "user", content: "what now?", timestamp: Date.now() });
		const contents = convertMessages(model, context);

		expect(contents[1].parts?.find((part) => part.functionCall)?.thoughtSignature).toBe(VALID_THOUGHT_SIGNATURE);
		expect(contents[3].parts?.find((part) => part.functionCall)?.thoughtSignature).toBe(
			"skip_thought_signature_validator",
		);
	});

	it("keeps text after tool results separate without placeholder signatures for Vertex", () => {
		const model = makeModel("google-vertex", "google-vertex", "gemini-4-carbon");
		const context = makeMixedSignatureToolTurn({ ...model, id: "other-model", provider: "other" });
		context.messages.push({ role: "user", content: "what now?", timestamp: Date.now() });
		const contents = convertMessages(model, context);

		expect(contents.map((content) => content.role)).toEqual(["user", "model", "user", "model", "user", "user"]);
		expect(contents[contents.length - 1].parts).toEqual([{ text: "what now?" }]);
		expect(JSON.stringify(contents)).not.toContain("skip_thought_signature_validator");
	});
});
