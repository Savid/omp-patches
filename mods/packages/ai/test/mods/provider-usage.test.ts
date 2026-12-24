import { afterEach, describe, expect, it, vi } from "bun:test";
import { streamAnthropic } from "@oh-my-pi/pi-ai/providers/anthropic";
import { AnthropicMessages } from "@oh-my-pi/pi-ai/providers/anthropic-client";
import {
	encodeResponse as encodeMessagesResponse,
	encodeStream as encodeMessagesStream,
} from "@oh-my-pi/pi-ai/providers/anthropic-messages-server";
import {
	encodeResponse as encodeChatResponse,
	encodeStream as encodeChatStream,
	parseRequest as parseChatRequest,
} from "@oh-my-pi/pi-ai/providers/openai-chat-server";
import {
	encodeResponse as encodeResponsesResponse,
	encodeStream as encodeResponsesStream,
} from "@oh-my-pi/pi-ai/providers/openai-responses-server";
import { populateResponsesUsageFromResponse } from "@oh-my-pi/pi-ai/providers/openai-shared";
import type { AssistantMessage } from "@oh-my-pi/pi-ai/types";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getOpenRouterHeaders } from "@oh-my-pi/pi-ai/utils/openrouter-headers";
import { assistantMessage, chunk, completionsModel, deltaChunk, runStream, userContext } from "../helpers/tai8";
import { anthropicSonnet, sayHiContext, textBlock, toRequest } from "../helpers/tai10-anthropic";

/**
 * From what a provider sends to what the gateway answers. The hooks sit in the
 * providers and the report travels on the usage object, so a provider that
 * stops calling them, or that copies the usage field by field, shows up only
 * here: the tests in usage.test.ts put the report on the usage themselves.
 */
type Wire = Record<string, any>;
const chatUsage = (message: AssistantMessage) => encodeChatResponse(message, "m").usage as Wire;
const responsesUsage = (message: AssistantMessage) => encodeResponsesResponse(message, "m").usage as Wire;
const messagesUsage = (message: AssistantMessage) => encodeMessagesResponse(message, "m").usage as Wire;

/** The last frame with a usage object that a route streams for `message`. */
async function streamedUsage(
	encode: (events: AssistantMessageEventStream) => ReadableStream<Uint8Array>,
	message: AssistantMessage,
): Promise<Wire> {
	const events = new AssistantMessageEventStream();
	queueMicrotask(() => {
		events.push({ type: "start", partial: message });
		events.push({ type: "done", reason: "stop", message });
	});
	const frames = (await new Response(encode(events)).text())
		.split("\n")
		.filter(line => line.startsWith("data: {"))
		.map(line => JSON.parse(line.slice(6)) as Wire);
	return frames.map(frame => frame.usage ?? frame.response?.usage).findLast(usage => usage);
}

afterEach(() => {
	vi.restoreAllMocks();
});

async function openRouterTurn(usage: Wire): Promise<AssistantMessage> {
	const model = completionsModel({
		id: "vendor/model",
		provider: "openrouter",
		baseUrl: "https://openrouter.ai/api/v1",
		cost: { input: 1000, output: 1000, cacheRead: 100, cacheWrite: 1000 },
	});
	const { result } = await runStream(model, userContext(), [
		[
			deltaChunk({ role: "assistant", content: "Hello" }),
			deltaChunk({}, "stop"),
			chunk({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, ...usage } }),
		],
	]);
	expect(result.stopReason).toBe("stop");
	return result;
}

async function anthropicTurn(start: Wire, delta: Wire): Promise<AssistantMessage> {
	vi.spyOn(AnthropicMessages.prototype, "create").mockImplementation((() =>
		toRequest([
			{ type: "message_start", message: { id: "msg", usage: { input_tokens: 12, output_tokens: 0, ...start } } },
			...textBlock(0, "Hi"),
			{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 4, ...delta } },
			{ type: "message_stop" },
		])) as never);
	const result = await streamAnthropic(anthropicSonnet, sayHiContext, { apiKey: "sk-ant-test" }).result();
	expect(result.stopReason).toBe("stop");
	return result;
}

describe("auth-gateway usage: from the provider's stream to the gateway's answer", () => {
	it("forwards OpenRouter's charge and its zero cache write on every route", async () => {
		const message = await openRouterTurn({ cost: 0.0062, prompt_tokens_details: { cache_write_tokens: 0 } });
		expect(chatUsage(message)).toMatchObject({
			cost: 0.0062,
			prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
		});
		expect(responsesUsage(message)).toMatchObject({
			cost: 0.0062,
			input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
		});
		expect(messagesUsage(message).cost).toBe(0.0062);
		for (const wire of [chatUsage(message), responsesUsage(message), messagesUsage(message)])
			expect(wire.estimated_cost).toBeUndefined();
	});

	it("streams the same usage as it answers with, on every route", async () => {
		const message = await openRouterTurn({ cost: 0.0062, prompt_tokens_details: { cache_write_tokens: 0 } });
		const chat = (events: AssistantMessageEventStream) =>
			encodeChatStream(events, "m", { extra: { includeStreamingUsage: true } } as never);
		expect(await streamedUsage(chat, message)).toEqual(chatUsage(message));
		expect(await streamedUsage(events => encodeResponsesStream(events, "m"), message)).toEqual(
			responsesUsage(message),
		);
		expect((await streamedUsage(events => encodeMessagesStream(events, "m"), message)).cost).toBe(0.0062);
	});

	it("sends the catalog price as an estimate, and no cache write, when OpenRouter reports neither", async () => {
		const message = await openRouterTurn({});
		for (const wire of [chatUsage(message), responsesUsage(message), messagesUsage(message)]) {
			expect(wire.cost).toBeUndefined();
			expect(wire.estimated_cost).toBeCloseTo(0.015, 10);
		}
		expect(chatUsage(message).prompt_tokens_details).toEqual({ cached_tokens: 0 });
		expect(responsesUsage(message).input_tokens_details).toEqual({ cached_tokens: 0 });
	});

	it("sends no cost at all for a bring-your-own-key fee without the inference cost", async () => {
		const message = await openRouterTurn({ cost: 0, is_byok: true });
		for (const wire of [chatUsage(message), responsesUsage(message), messagesUsage(message)]) {
			expect(wire.cost).toBeUndefined();
			expect(wire.estimated_cost).toBeUndefined();
		}
	});

	it("forwards a zero cache write from a Responses upstream", () => {
		const message = assistantMessage([{ type: "text", text: "ok" }]);
		populateResponsesUsageFromResponse(message, {
			input_tokens: 10,
			output_tokens: 5,
			total_tokens: 15,
			input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
		} as never);
		expect(responsesUsage(message).input_tokens_details).toEqual({ cached_tokens: 0, cache_write_tokens: 0 });
	});

	it.each([
		["message_start", { cache_creation_input_tokens: 0 }, {}],
		["message_delta", {}, { cache_creation_input_tokens: 0 }],
	])("forwards Anthropic's zero cache write from %s", async (_event, start, delta) => {
		const message = await anthropicTurn(start, delta);
		expect(chatUsage(message).prompt_tokens_details).toEqual({ cached_tokens: 0, cache_write_tokens: 0 });
	});

	it("leaves the cache write out when Anthropic does not report one", async () => {
		const message = await anthropicTurn({}, {});
		expect(chatUsage(message).prompt_tokens_details).toEqual({ cached_tokens: 0 });
	});
});

describe("auth-gateway Chat Completions: streamed Anthropic thinking", () => {
	it("streams reasoning_details once, before the finish", async () => {
		const message = assistantMessage(
			[
				{ type: "thinking", thinking: "plan", thinkingSignature: "sig-1" },
				{ type: "text", text: "done" },
			],
			{ api: "anthropic-messages", provider: "anthropic" },
		);
		const events = new AssistantMessageEventStream();
		queueMicrotask(() => {
			events.push({ type: "start", partial: message });
			events.push({ type: "done", reason: "stop", message });
		});
		const text = await new Response(encodeChatStream(events, "claude-test")).text();
		const choices = text
			.split("\n")
			.filter(line => line.startsWith("data: {"))
			.flatMap(line => (JSON.parse(line.slice(6)) as Wire).choices as Wire[]);
		const at = choices.flatMap((choice, index) => (choice.delta?.reasoning_details ? [index] : []));
		expect(at).toHaveLength(1);
		expect(choices[at[0]!]!.delta.reasoning_details).toEqual([
			{ type: "reasoning.text", text: "plan", signature: "sig-1", format: "anthropic-claude-v1", index: 0 },
		]);
		expect(choices.findIndex(choice => choice.finish_reason)).toBeGreaterThan(at[0]!);
	});

	it("rejects reasoning_details that are not a list", () => {
		const request = (reasoning_details: unknown) => ({
			model: "m",
			messages: [{ role: "assistant", content: "done", reasoning_details }],
		});
		expect(() => parseChatRequest(request("text"))).toThrow();
		expect(() => parseChatRequest(request(null))).not.toThrow();
	});
});

it("does not ask OpenRouter to answer from its response cache", () => {
	expect(Object.keys(getOpenRouterHeaders()).filter(name => /^x-openrouter-cache/i.test(name))).toEqual([]);
});
