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

function makeContext(model: { api: string; provider: string; id: string }): Context {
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
				content: [{ type: "image", data: "abc", mimeType: "image/png" }],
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
	it("keeps separate synthetic image turn for Gemini 2.x Google API models", () => {
		const model = makeModel("google-generative-ai", "google", "gemini-2.5-flash");
		const contents = convertMessages(model, makeContext(model));

		expect(contents).toHaveLength(5);
		expect(contents[2].parts?.every((part) => part.functionResponse)).toBe(true);
		expect(contents[3].parts?.[0]?.text).toBe("Tool result image:");
		expect(contents[3].parts?.[1]?.inlineData).toBeTruthy();
		expect(contents[4].parts?.[0]?.functionResponse).toBeTruthy();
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
			{ text: "what now?" },
		]);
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
