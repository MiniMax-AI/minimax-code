/**
 * Agent loop that works with AgentMessage throughout.
 * Transforms to Message[] only at the LLM call boundary.
 */

import {
	type AssistantMessage,
	type Context,
	EventStream,
	streamSimple,
	type ToolResultMessage,
	validateToolArguments,
} from "@earendil-works/pi-ai";
import type {
	AgentContext,
	AgentEvent,
	AgentLoopConfig,
	AgentMessage,
	AgentTool,
	AgentToolCall,
	AgentToolResult,
	StreamFn,
} from "./types.ts";

export type AgentEventSink = (event: AgentEvent) => Promise<void> | void;

/**
 * Optional host-owned relationship for a tool call executed outside a model
 * tool batch. The loop does not infer it from arguments or message text.
 */
export interface ToolCallExecutionOptions {
	parentToolCallId?: string;
	parentDescription?: string;
	missingToolMessage?: (toolName: string) => string | undefined;
}

/** The subset of loop configuration used by one tool-call lifecycle. */
export type ToolCallLifecycleConfig = Pick<
	AgentLoopConfig,
	"beforeToolCall" | "onToolExecutionStart" | "afterToolCall" | "missingToolMessage"
>;

/**
 * Start an agent loop with a new prompt message.
 * The prompt is added to the context and events are emitted for it.
 */
export function agentLoop(
	prompts: AgentMessage[],
	context: AgentContext,
	config: AgentLoopConfig,
	signal?: AbortSignal,
	streamFn?: StreamFn,
): EventStream<AgentEvent, AgentMessage[]> {
	const stream = createAgentStream();

	void runAgentLoop(
		prompts,
		context,
		config,
		async (event) => {
			stream.push(event);
		},
		signal,
		streamFn,
	).then((messages) => {
		stream.end(messages);
	});

	return stream;
}

/**
 * Continue an agent loop from the current context without adding a new message.
 * Used for retries - context already has user message or tool results.
 *
 * **Important:** The last message in context must convert to a `user` or `toolResult` message
 * via `convertToLlm`. If it doesn't, the LLM provider will reject the request.
 * This cannot be validated here since `convertToLlm` is only called once per turn.
 */
export function agentLoopContinue(
	context: AgentContext,
	config: AgentLoopConfig,
	signal?: AbortSignal,
	streamFn?: StreamFn,
): EventStream<AgentEvent, AgentMessage[]> {
	if (context.messages.length === 0) {
		throw new Error("Cannot continue: no messages in context");
	}

	if (context.messages[context.messages.length - 1].role === "assistant") {
		throw new Error("Cannot continue from message role: assistant");
	}

	const stream = createAgentStream();

	void runAgentLoopContinue(
		context,
		config,
		async (event) => {
			stream.push(event);
		},
		signal,
		streamFn,
	).then((messages) => {
		stream.end(messages);
	});

	return stream;
}

export function runAgentLoop(
	prompts: AgentMessage[],
	context: AgentContext,
	config: AgentLoopConfig,
	emit: AgentEventSink,
	signal?: AbortSignal,
	streamFn?: StreamFn,
): Promise<AgentMessage[]> {
	const currentContext: AgentContext = {
		...context,
		messages: [...context.messages, ...prompts],
	};
	return executeAgentLoop(prompts, currentContext, config, emit, signal, streamFn);
}

async function executeAgentLoop(
	prompts: AgentMessage[],
	currentContext: AgentContext,
	config: AgentLoopConfig,
	emit: AgentEventSink,
	signal?: AbortSignal,
	streamFn?: StreamFn,
): Promise<AgentMessage[]> {
	const newMessages: AgentMessage[] = [...prompts];

	await emit({ type: "agent_start" });
	await emit({ type: "turn_start" });
	for (const prompt of prompts) {
		await emit({ type: "message_start", message: prompt });
		await emit({ type: "message_end", message: prompt });
	}

	await runLoop(currentContext, newMessages, config, signal, emit, streamFn);
	return newMessages;
}

export async function runAgentLoopContinue(
	context: AgentContext,
	config: AgentLoopConfig,
	emit: AgentEventSink,
	signal?: AbortSignal,
	streamFn?: StreamFn,
): Promise<AgentMessage[]> {
	if (context.messages.length === 0) {
		throw new Error("Cannot continue: no messages in context");
	}

	if (context.messages[context.messages.length - 1].role === "assistant") {
		throw new Error("Cannot continue from message role: assistant");
	}

	const newMessages: AgentMessage[] = [];
	const currentContext: AgentContext = { ...context };

	await emit({ type: "agent_start" });
	await emit({ type: "turn_start" });

	await runLoop(currentContext, newMessages, config, signal, emit, streamFn);
	return newMessages;
}

function createAgentStream(): EventStream<AgentEvent, AgentMessage[]> {
	return new EventStream<AgentEvent, AgentMessage[]>(
		(event: AgentEvent) => event.type === "agent_end",
		(event: AgentEvent) => (event.type === "agent_end" ? event.messages : []),
	);
}

/**
 * Main loop logic shared by agentLoop and agentLoopContinue.
 */
async function runLoop(
	initialContext: AgentContext,
	newMessages: AgentMessage[],
	initialConfig: AgentLoopConfig,
	signal: AbortSignal | undefined,
	emit: AgentEventSink,
	streamFn?: StreamFn,
): Promise<void> {
	let currentContext = initialContext;
	let config = initialConfig;
	let firstTurn = true;
	// Check for steering messages at start (user may have typed while waiting)
	let pendingMessages: AgentMessage[] = (await config.getSteeringMessages?.()) || [];

	// Outer loop: continues when queued follow-up messages arrive after agent would stop
	while (true) {
		let hasMoreToolCalls = true;

		// Inner loop: process tool calls and steering messages
		while (hasMoreToolCalls || pendingMessages.length > 0) {
			if (!firstTurn) {
				await emit({ type: "turn_start" });
			} else {
				firstTurn = false;
			}

			// Process pending messages (inject before next assistant response)
			if (pendingMessages.length > 0) {
				for (const message of pendingMessages) {
					await emit({ type: "message_start", message });
					await emit({ type: "message_end", message });
					currentContext.messages.push(message);
					newMessages.push(message);
				}
				pendingMessages = [];
			}

			// Stream assistant response
			const message = await streamAssistantResponse(currentContext, config, signal, emit, streamFn);
			newMessages.push(message);

			if (message.stopReason === "error" || message.stopReason === "aborted") {
				await emit({ type: "turn_end", message, toolResults: [] });
				await emit({ type: "agent_end", messages: newMessages });
				return;
			}

			// Check for tool calls
			const toolCalls = message.content.filter((c) => c.type === "toolCall");

			const toolResults: ToolResultMessage[] = [];
			hasMoreToolCalls = false;
			if (toolCalls.length > 0) {
				const executedToolBatch = await executeToolCalls(currentContext, message, config, signal, emit);
				toolResults.push(...executedToolBatch.messages);
				hasMoreToolCalls = !executedToolBatch.terminate;

				for (const result of toolResults) {
					currentContext.messages.push(result);
					newMessages.push(result);
				}
			}

			await emit({ type: "turn_end", message, toolResults });

			const nextTurnContext = {
				message,
				toolResults,
				context: currentContext,
				newMessages,
			};
			const nextTurnSnapshot = await config.prepareNextTurn?.(nextTurnContext);
			if (nextTurnSnapshot) {
				currentContext = nextTurnSnapshot.context ?? currentContext;
				config = {
					...config,
					model: nextTurnSnapshot.model ?? config.model,
					reasoning:
						nextTurnSnapshot.thinkingLevel === undefined
							? config.reasoning
							: nextTurnSnapshot.thinkingLevel === "off"
								? undefined
								: nextTurnSnapshot.thinkingLevel,
				};
			}

			if (
				await config.shouldStopAfterTurn?.({
					message,
					toolResults,
					context: currentContext,
					newMessages,
				})
			) {
				await emit({ type: "agent_end", messages: newMessages });
				return;
			}

			pendingMessages = (await config.getSteeringMessages?.()) || [];
			if ((await config.shouldStopAfterSteering?.()) === true) {
				await emit({ type: "agent_end", messages: newMessages });
				return;
			}
		}

		// Agent would stop here. Check for follow-up messages.
		const followUpMessages = (await config.getFollowUpMessages?.()) || [];
		if (followUpMessages.length > 0) {
			// Set as pending so inner loop processes them
			pendingMessages = followUpMessages;
			continue;
		}

		// No more messages, exit
		break;
	}

	await emit({ type: "agent_end", messages: newMessages });
}

/**
 * Stream an assistant response from the LLM.
 * This is where AgentMessage[] gets transformed to Message[] for the LLM.
 */
async function streamAssistantResponse(
	context: AgentContext,
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	emit: AgentEventSink,
	streamFn?: StreamFn,
): Promise<AssistantMessage> {
	// Apply context transform if configured (AgentMessage[] → AgentMessage[])
	let messages = context.messages;
	if (config.transformContext) {
		messages = await config.transformContext(messages, signal);
	}

	// Convert to LLM-compatible messages (AgentMessage[] → Message[])
	const llmMessages = await config.convertToLlm(messages);

	// Build LLM context
	const llmContext: Context = {
		systemPrompt: context.systemPrompt,
		messages: llmMessages,
		tools: context.tools,
	};

	const streamFunction = streamFn || streamSimple;

	// Resolve API key (important for expiring tokens)
	const resolvedApiKey =
		(config.getApiKey ? await config.getApiKey(config.model.provider) : undefined) || config.apiKey;

	const response = await streamFunction(config.model, llmContext, {
		...config,
		apiKey: resolvedApiKey,
		signal,
	});

	let partialMessage: AssistantMessage | null = null;
	let addedPartial = false;

	for await (const event of response) {
		switch (event.type) {
			case "start":
				partialMessage = event.partial;
				context.messages.push(partialMessage);
				addedPartial = true;
				await emit({ type: "message_start", message: { ...partialMessage } });
				break;

			case "text_start":
			case "text_delta":
			case "text_end":
			case "thinking_start":
			case "thinking_delta":
			case "thinking_end":
			case "toolcall_start":
			case "toolcall_delta":
			case "toolcall_end":
				if (partialMessage) {
					partialMessage = event.partial;
					context.messages[context.messages.length - 1] = partialMessage;
					await emit({
						type: "message_update",
						assistantMessageEvent: event,
						message: { ...partialMessage },
					});
				}
				break;

			case "done":
			case "error": {
				const finalMessage = normalizeUnexpectedToolCall(await response.result(), config);
				if (addedPartial) {
					context.messages[context.messages.length - 1] = finalMessage;
				} else {
					context.messages.push(finalMessage);
				}
				if (!addedPartial) {
					await emit({ type: "message_start", message: { ...finalMessage } });
				}
				await emit({ type: "message_end", message: finalMessage });
				return finalMessage;
			}
		}
	}

	const finalMessage = normalizeUnexpectedToolCall(await response.result(), config);
	if (addedPartial) {
		context.messages[context.messages.length - 1] = finalMessage;
	} else {
		context.messages.push(finalMessage);
		await emit({ type: "message_start", message: { ...finalMessage } });
	}
	await emit({ type: "message_end", message: finalMessage });
	return finalMessage;
}

function normalizeUnexpectedToolCall(
	message: AssistantMessage,
	config: AgentLoopConfig,
): AssistantMessage {
	const fallback = config.unexpectedToolCallFallback?.trim();
	if (
		!fallback ||
		message.stopReason === "error" ||
		message.stopReason === "aborted" ||
		!message.content.some((block) => block.type === "toolCall")
	) {
		return message;
	}
	const content = message.content.filter((block) => block.type !== "toolCall");
	const existingFallback = content.some((block) => block.type === "text" && block.text.includes(fallback));
	if (!existingFallback) {
		const textIndex = content.findLastIndex((block) => block.type === "text");
		const textBlock = content[textIndex];
		if (textBlock?.type === "text" && textBlock.text.trim()) {
			content[textIndex] = { ...textBlock, text: `${textBlock.text.trimEnd()}\n\n${fallback}` };
		} else {
			content.push({ type: "text", text: fallback });
		}
	}
	return {
		...message,
		content,
		stopReason: "stop",
	};
}

/**
 * Execute tool calls from an assistant message.
 */
async function executeToolCalls(
	currentContext: AgentContext,
	assistantMessage: AssistantMessage,
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	emit: AgentEventSink,
): Promise<ExecutedToolCallBatch> {
	const toolCalls = assistantMessage.content.filter((c) => c.type === "toolCall");
	const batchContext = withResolvedMissingTools(currentContext, toolCalls, config);
	const hasSequentialToolCall = toolCalls.some(
		(tc) => batchContext.tools?.find((t) => t.name === tc.name)?.executionMode === "sequential",
	);
	if (config.toolExecution === "sequential" || hasSequentialToolCall) {
		return executeToolCallsSequential(batchContext, assistantMessage, toolCalls, config, signal, emit);
	}
	return executeToolCallsParallel(batchContext, assistantMessage, toolCalls, config, signal, emit);
}

/**
 * Adds the tools the host resolved for this batch's uncataloged calls to the context the batch
 * executes with. The context used for model requests keeps its own tools.
 */
function withResolvedMissingTools(
	context: AgentContext,
	toolCalls: readonly AgentToolCall[],
	config: AgentLoopConfig,
): AgentContext {
	if (!config.resolveMissingTool) return context;
	const catalogNames = new Set((context.tools ?? []).map((tool) => tool.name));
	const resolved: AgentTool<any>[] = [];
	for (const toolCall of toolCalls) {
		if (catalogNames.has(toolCall.name)) continue;
		const tool = config.resolveMissingTool(toolCall);
		if (tool?.name !== toolCall.name) continue;
		if (!resolved.some((candidate) => candidate.name === tool.name)) resolved.push(tool);
	}
	return resolved.length === 0 ? context : { ...context, tools: [...(context.tools ?? []), ...resolved] };
}

type ExecutedToolCallBatch = {
	messages: ToolResultMessage[];
	terminate: boolean;
};

async function executeToolCallsSequential(
	currentContext: AgentContext,
	assistantMessage: AssistantMessage,
	toolCalls: AgentToolCall[],
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	emit: AgentEventSink,
): Promise<ExecutedToolCallBatch> {
	const finalizedCalls: FinalizedToolCallOutcome[] = [];
	const messages: ToolResultMessage[] = [];

	for (const [toolIndex, toolCall] of toolCalls.entries()) {
		const finalized = await executeToolCall(
			currentContext,
			assistantMessage,
			toolCall,
			config,
			signal,
			emit,
		);
		const toolResultMessage = createToolResultMessage(finalized);
		await emitToolResultMessage(toolResultMessage, emit);
		finalizedCalls.push(finalized);
		messages.push(toolResultMessage);

		if (finalized.terminateAgent === true || signal?.aborted) {
			for (const skippedToolCall of toolCalls.slice(toolIndex + 1)) {
				await emit({
					type: "tool_execution_start",
					toolCallId: skippedToolCall.id,
					toolName: skippedToolCall.name,
					args: skippedToolCall.arguments,
				});
				const skipped = {
					toolCall: skippedToolCall,
					result: createErrorToolResult(
						finalized.terminateAgent === true
							? "Tool execution skipped because the agent was stopped by a hook"
							: "Tool execution skipped because the operation was aborted",
					),
					isError: true,
				} satisfies FinalizedToolCallOutcome;
				await emitToolExecutionEnd(skipped, emit);
				const skippedMessage = createToolResultMessage(skipped);
				await emitToolResultMessage(skippedMessage, emit);
				finalizedCalls.push(skipped);
				messages.push(skippedMessage);
			}
			break;
		}
	}

	return {
		messages,
		terminate: shouldTerminateToolBatch(finalizedCalls),
	};
}

async function executeToolCallsParallel(
	currentContext: AgentContext,
	assistantMessage: AssistantMessage,
	toolCalls: AgentToolCall[],
	config: AgentLoopConfig,
	signal: AbortSignal | undefined,
	emit: AgentEventSink,
): Promise<ExecutedToolCallBatch> {
	const finalizedCalls: FinalizedToolCallEntry[] = [];

	for (const [toolIndex, toolCall] of toolCalls.entries()) {
		await emit({
			type: "tool_execution_start",
			toolCallId: toolCall.id,
			toolName: toolCall.name,
			args: toolCall.arguments,
		});

		const preparation = await prepareToolCall(currentContext, assistantMessage, toolCall, config, signal);
		if (preparation.kind === "immediate") {
			const finalized = {
				toolCall,
				result: preparation.result,
				isError: preparation.isError,
				args: preparation.args,
				...(preparation.failure === undefined ? {} : { failure: preparation.failure }),
				terminateAgent: preparation.terminateAgent,
			} satisfies FinalizedToolCallOutcome;
			await emitToolExecutionEnd(finalized, emit);
			finalizedCalls.push(finalized);
			if (preparation.terminateAgent === true || signal?.aborted) {
				await skipPreparedParallelToolCalls(
					finalizedCalls,
					preparation.terminateAgent === true
						? "Tool execution skipped because the agent was stopped by a hook"
						: "Tool execution skipped because the operation was aborted",
					emit,
				);
				await appendSkippedParallelToolCalls(
					finalizedCalls,
					toolCalls.slice(toolIndex + 1),
					preparation.terminateAgent === true
						? "Tool execution skipped because the agent was stopped by a hook"
						: "Tool execution skipped because the operation was aborted",
					emit,
				);
				break;
			}
			continue;
		}

		finalizedCalls.push({ kind: "prepared-entry", preparation });
		if (signal?.aborted) {
			await skipPreparedParallelToolCalls(
				finalizedCalls,
				"Tool execution skipped because the operation was aborted",
				emit,
			);
			await appendSkippedParallelToolCalls(
				finalizedCalls,
				toolCalls.slice(toolIndex + 1),
				"Tool execution skipped because the operation was aborted",
				emit,
			);
			break;
		}
	}

	const orderedFinalizedCalls = await Promise.all(
		finalizedCalls.map(async (entry) => {
			if (!isPreparedToolCallEntry(entry)) return entry;
			const executed = await executePreparedToolCall(
				currentContext,
				assistantMessage,
				entry.preparation,
				config,
				signal,
				emit,
			);
			const finalized = await finalizeExecutedToolCall(
				currentContext,
				assistantMessage,
				entry.preparation,
				executed,
				config,
				signal,
			);
			await emitToolExecutionEnd(finalized, emit);
			return finalized;
		}),
	);
	const messages: ToolResultMessage[] = [];
	for (const finalized of orderedFinalizedCalls) {
		const toolResultMessage = createToolResultMessage(finalized);
		await emitToolResultMessage(toolResultMessage, emit);
		messages.push(toolResultMessage);
	}

	return {
		messages,
		terminate: shouldTerminateToolBatch(orderedFinalizedCalls),
	};
}

export type PreparedToolCall = {
	kind: "prepared";
	toolCall: AgentToolCall;
	tool: AgentTool<any>;
	args: unknown;
};

export type ToolCallFailureKind =
	| "tool_not_found"
	| "argument_preparation"
	| "argument_validation"
	| "before_hook"
	| "blocked"
	| "cancelled"
	| "execution"
	| "after_hook";

/** Source-owned failure classification; hosts must not infer it from text. */
export interface ToolCallFailure {
	kind: ToolCallFailureKind;
	message: string;
	blockedBy?: string;
	approvalStatus?: "denied" | "expired";
}

export type ImmediateToolCallOutcome = {
	kind: "immediate";
	result: AgentToolResult<any>;
	isError: boolean;
	args?: unknown;
	failure?: ToolCallFailure;
	terminateAgent?: boolean;
};

export type ExecutedToolCallOutcome = {
	result: AgentToolResult<any>;
	isError: boolean;
	failure?: ToolCallFailure;
};

export type FinalizedToolCallOutcome = {
	toolCall: AgentToolCall;
	result: AgentToolResult<any>;
	isError: boolean;
	args?: unknown;
	failure?: ToolCallFailure;
	isErrorOrigin?: "tool" | "hook";
	terminateAgent?: boolean;
};

type FinalizedToolCallEntry =
	| FinalizedToolCallOutcome
	| { kind: "prepared-entry"; preparation: PreparedToolCall };

function isPreparedToolCallEntry(
	entry: FinalizedToolCallEntry,
): entry is { kind: "prepared-entry"; preparation: PreparedToolCall } {
	return "kind" in entry && entry.kind === "prepared-entry";
}

async function skipPreparedParallelToolCalls(
	finalizedCalls: FinalizedToolCallEntry[],
	reason: string,
	emit: AgentEventSink,
): Promise<void> {
	for (const [index, entry] of finalizedCalls.entries()) {
		if (!isPreparedToolCallEntry(entry)) continue;
		const skipped = {
			toolCall: entry.preparation.toolCall,
			result: createErrorToolResult(reason),
			isError: true,
		} satisfies FinalizedToolCallOutcome;
		await emitToolExecutionEnd(skipped, emit);
		finalizedCalls[index] = skipped;
	}
}

async function appendSkippedParallelToolCalls(
	finalizedCalls: FinalizedToolCallEntry[],
	toolCalls: readonly AgentToolCall[],
	reason: string,
	emit: AgentEventSink,
): Promise<void> {
	for (const toolCall of toolCalls) {
		await emit({
			type: "tool_execution_start",
			toolCallId: toolCall.id,
			toolName: toolCall.name,
			args: toolCall.arguments,
		});
		const skipped = {
			toolCall,
			result: createErrorToolResult(reason),
			isError: true,
		} satisfies FinalizedToolCallOutcome;
		await emitToolExecutionEnd(skipped, emit);
		finalizedCalls.push(skipped);
	}
}

function shouldTerminateToolBatch(finalizedCalls: FinalizedToolCallOutcome[]): boolean {
	return (
		finalizedCalls.some((finalized) => finalized.terminateAgent === true) ||
		(finalizedCalls.length > 0 && finalizedCalls.every((finalized) => finalized.result.terminate === true))
	);
}

function prepareToolCallArguments(tool: AgentTool<any>, toolCall: AgentToolCall): AgentToolCall {
	if (!tool.prepareArguments) {
		return toolCall;
	}
	const preparedArguments = tool.prepareArguments(toolCall.arguments);
	if (preparedArguments === toolCall.arguments) {
		return toolCall;
	}
	return {
		...toolCall,
		arguments: preparedArguments as Record<string, any>,
	};
}

export async function prepareToolCall(
	currentContext: AgentContext,
	assistantMessage: AssistantMessage,
	toolCall: AgentToolCall,
	config: ToolCallLifecycleConfig,
	signal: AbortSignal | undefined,
	options: ToolCallExecutionOptions = {},
): Promise<PreparedToolCall | ImmediateToolCallOutcome> {
	const tool = currentContext.tools?.find((t) => t.name === toolCall.name);
	if (!tool) {
		const message =
			options.missingToolMessage?.(toolCall.name) ??
			config.missingToolMessage?.(toolCall.name) ??
			`Tool ${toolCall.name} not found`;
		return {
			kind: "immediate",
			result: createErrorToolResult(message),
			isError: true,
			failure: { kind: "tool_not_found", message },
		};
	}

	let preparedToolCall: AgentToolCall;
	try {
		preparedToolCall = prepareToolCallArguments(tool, toolCall);
	} catch (error) {
		return {
			kind: "immediate",
			result: createErrorToolResult(error instanceof Error ? error.message : String(error)),
			isError: true,
			failure: {
				kind: "argument_preparation",
				message: error instanceof Error ? error.message : String(error),
			},
		};
	}

	let validatedArgs: unknown;
	try {
		validatedArgs = validateToolArguments(tool, preparedToolCall);
	} catch (error) {
		return {
			kind: "immediate",
			result: createErrorToolResult(error instanceof Error ? error.message : String(error)),
			isError: true,
			failure: {
				kind: "argument_validation",
				message: error instanceof Error ? error.message : String(error),
			},
		};
	}

	if (config.beforeToolCall) {
		let beforeResult;
		try {
			beforeResult = await config.beforeToolCall(
				{
					assistantMessage,
					toolCall,
					args: validatedArgs,
					context: currentContext,
					...(options.parentToolCallId === undefined
						? {}
						: { parentToolCallId: options.parentToolCallId }),
					...(options.parentDescription === undefined
						? {}
						: { parentDescription: options.parentDescription }),
				},
				signal,
			);
		} catch (error) {
			return {
				kind: "immediate",
				result: createErrorToolResult(error instanceof Error ? error.message : String(error)),
				isError: true,
				args: validatedArgs,
				failure: {
					kind: "before_hook",
					message: error instanceof Error ? error.message : String(error),
				},
			};
		}
		if (signal?.aborted) {
			return {
				kind: "immediate",
				result: createErrorToolResult("Operation aborted"),
				isError: true,
				args: validatedArgs,
				failure: { kind: "cancelled", message: "Operation aborted" },
			};
		}
		if (beforeResult?.block) {
			const message = beforeResult.reason || "Tool execution was blocked";
			return {
				kind: "immediate",
				result: createErrorToolResult(message),
				isError: true,
				args: validatedArgs,
				failure: {
					kind: "blocked",
					message,
					...(beforeResult.blockedBy === undefined ? {} : { blockedBy: beforeResult.blockedBy }),
					...(beforeResult.approvalStatus === undefined
						? {}
						: { approvalStatus: beforeResult.approvalStatus }),
				},
				terminateAgent: beforeResult.terminateAgent,
			};
		}
	}
	if (signal?.aborted) {
		return {
			kind: "immediate",
			result: createErrorToolResult("Operation aborted"),
			isError: true,
			args: validatedArgs,
			failure: { kind: "cancelled", message: "Operation aborted" },
		};
	}
	return {
		kind: "prepared",
		toolCall,
		tool,
		args: validatedArgs,
	};
}

export async function executePreparedToolCall(
	currentContext: AgentContext,
	assistantMessage: AssistantMessage,
	prepared: PreparedToolCall,
	config: ToolCallLifecycleConfig,
	signal: AbortSignal | undefined,
	emit: AgentEventSink,
	options: ToolCallExecutionOptions = {},
): Promise<ExecutedToolCallOutcome> {
	const updateEvents: Promise<void>[] = [];

	try {
		config.onToolExecutionStart?.({
				assistantMessage,
				toolCall: prepared.toolCall,
				args: prepared.args,
				context: currentContext,
				...(options.parentToolCallId === undefined
					? {}
					: { parentToolCallId: options.parentToolCallId }),
				...(options.parentDescription === undefined
					? {}
					: { parentDescription: options.parentDescription }),
			});
		const result = await prepared.tool.execute(
			prepared.toolCall.id,
			prepared.args as never,
			signal,
			(partialResult) => {
				updateEvents.push(
					Promise.resolve(
						emit({
							type: "tool_execution_update",
							toolCallId: prepared.toolCall.id,
							toolName: prepared.toolCall.name,
							args: prepared.toolCall.arguments,
							partialResult,
							...(options.parentToolCallId === undefined
								? {}
								: { parentToolCallId: options.parentToolCallId }),
						}),
					),
				);
			},
		);
		await Promise.all(updateEvents);
		return { result, isError: false };
	} catch (error) {
		await Promise.all(updateEvents);
		return {
			result: createErrorToolResult(error instanceof Error ? error.message : String(error)),
			isError: true,
			failure: {
				kind: "execution",
				message: error instanceof Error ? error.message : String(error),
			},
		};
	}
}

export async function finalizeExecutedToolCall(
	currentContext: AgentContext,
	assistantMessage: AssistantMessage,
	prepared: PreparedToolCall,
	executed: ExecutedToolCallOutcome,
	config: ToolCallLifecycleConfig,
	signal: AbortSignal | undefined,
	options: ToolCallExecutionOptions = {},
): Promise<FinalizedToolCallOutcome> {
	let result = executed.result;
	let isError = executed.isError;
	let isErrorOrigin: "tool" | "hook" | undefined = executed.isError ? "tool" : undefined;
	let failure = executed.failure;
	let terminateAgent = false;

	if (config.afterToolCall) {
		try {
			const afterResult = await config.afterToolCall(
				{
					assistantMessage,
					toolCall: prepared.toolCall,
					args: prepared.args,
					result,
					isError,
					context: currentContext,
					...(options.parentToolCallId === undefined
						? {}
						: { parentToolCallId: options.parentToolCallId }),
					...(options.parentDescription === undefined
						? {}
						: { parentDescription: options.parentDescription }),
				},
				signal,
			);
			if (afterResult) {
				result = {
					content: afterResult.content ?? result.content,
					details: afterResult.details ?? result.details,
					terminate: afterResult.terminate ?? result.terminate,
				};
				if (afterResult.isError !== undefined) {
					isError = afterResult.isError;
					isErrorOrigin = afterResult.isError
						? (afterResult.isErrorOrigin ?? "hook")
						: undefined;
				}
				terminateAgent = afterResult.terminateAgent === true;
			}
		} catch (error) {
			result = createErrorToolResult(error instanceof Error ? error.message : String(error));
			isError = true;
			failure = {
				kind: "after_hook",
				message: error instanceof Error ? error.message : String(error),
			};
		}
	}

	return {
		toolCall: prepared.toolCall,
		result,
		isError,
		args: prepared.args,
		...(failure === undefined ? {} : { failure }),
		...(isErrorOrigin === undefined ? {} : { isErrorOrigin }),
		terminateAgent,
	};
}

/**
 * Execute one tool call through Pi's complete lifecycle without creating a
 * model-history tool-result message. Hosts that execute a nested call can use
 * this with a trusted parent id; ordinary batches keep their phased path so
 * parallel preparation remains ordered.
 */
export async function executeToolCall(
	currentContext: AgentContext,
	assistantMessage: AssistantMessage,
	toolCall: AgentToolCall,
	config: ToolCallLifecycleConfig,
	signal: AbortSignal | undefined,
	emit: AgentEventSink,
	options: ToolCallExecutionOptions = {},
): Promise<FinalizedToolCallOutcome> {
	await emit({
		type: "tool_execution_start",
		toolCallId: toolCall.id,
		toolName: toolCall.name,
		args: toolCall.arguments,
		...(options.parentToolCallId === undefined
			? {}
			: { parentToolCallId: options.parentToolCallId }),
	});

	const preparation = await prepareToolCall(
		currentContext,
		assistantMessage,
		toolCall,
		config,
		signal,
		options,
	);
	const finalized =
		preparation.kind === "immediate"
			? {
					toolCall,
					result: preparation.result,
					isError: preparation.isError,
					args: preparation.args,
					...(preparation.failure === undefined ? {} : { failure: preparation.failure }),
					terminateAgent: preparation.terminateAgent,
				}
			: await finalizeExecutedToolCall(
					currentContext,
					assistantMessage,
					preparation,
					await executePreparedToolCall(
						currentContext,
						assistantMessage,
						preparation,
						config,
						signal,
						emit,
						options,
					),
					config,
					signal,
					options,
				);

	await emitToolExecutionEnd(finalized, emit, options);
	return finalized;
}

function createErrorToolResult(message: string): AgentToolResult<any> {
	return {
		content: [{ type: "text", text: message }],
		details: {},
	};
}

async function emitToolExecutionEnd(
	finalized: FinalizedToolCallOutcome,
	emit: AgentEventSink,
	options: ToolCallExecutionOptions = {},
): Promise<void> {
	await emit({
		type: "tool_execution_end",
		toolCallId: finalized.toolCall.id,
		toolName: finalized.toolCall.name,
		result: finalized.result,
		isError: finalized.isError,
		...(options.parentToolCallId === undefined
			? {}
			: { parentToolCallId: options.parentToolCallId }),
	});
}

function createToolResultMessage(finalized: FinalizedToolCallOutcome): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: finalized.toolCall.id,
		toolName: finalized.toolCall.name,
		content: finalized.result.content,
		details: finalized.result.details,
		isError: finalized.isError,
		timestamp: Date.now(),
	};
}

async function emitToolResultMessage(toolResultMessage: ToolResultMessage, emit: AgentEventSink): Promise<void> {
	await emit({ type: "message_start", message: toolResultMessage });
	await emit({ type: "message_end", message: toolResultMessage });
}
