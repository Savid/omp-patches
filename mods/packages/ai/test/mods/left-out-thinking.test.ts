/**
 * Unit test: a client may leave out older assistant turns' thinking and keep
 * only the newest turn's. Each block it leaves out changes every prefix after
 * it, so a request must anchor a cache breakpoint on a prefix the next request
 * repeats, or that request reads nothing past the head.
 *
 * No network: a capturing `fetch` records the serialized wire body and returns
 * a 400 so the request short-circuits.
 */
import { describe, expect, it } from "bun:test";
import { streamAnthropic } from "@oh-my-pi/pi-ai/providers/anthropic";
import type { MessageCreateParams } from "@oh-my-pi/pi-ai/providers/anthropic-wire";
import type { AssistantMessage, Context, Message, Model, ModelSpec } from "@oh-my-pi/pi-ai/types";
import { requestBodyText } from "@oh-my-pi/pi-ai/utils/request-body";
import { buildModel } from "@oh-my-pi/pi-catalog/build";

const MODEL_SPEC: ModelSpec<"anthropic-messages"> = {
	id: "claude-sonnet-4-5",
	name: "Claude Sonnet 4.5",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "https://api.anthropic.com",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 8_192,
};

const MODEL: Model<"anthropic-messages"> = buildModel(MODEL_SPEC);

const TOOLS: Context["tools"] = [
	{
		name: "move",
		description: "Move the hero",
		parameters: { type: "object", properties: {}, additionalProperties: false },
	},
];

async function captureWireBody(messages: Message[]): Promise<MessageCreateParams> {
	let body: MessageCreateParams | undefined;
	const fetchMock = (async (_input: string | URL | Request, init?: RequestInit) => {
		body = JSON.parse(requestBodyText(init) ?? "{}") as MessageCreateParams;
		return new Response(
			JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "captured" } }),
			{ status: 400, headers: { "Content-Type": "application/json" } },
		);
	}) as typeof fetch;

	await streamAnthropic(
		MODEL,
		{ systemPrompt: ["Play the game."], messages, tools: TOOLS },
		{ apiKey: "sk-ant-api-test", fetch: fetchMock },
	)
		.result()
		.catch(() => undefined);

	if (!body) throw new Error("wire body was not captured");
	return body;
}

/** One step of a tool loop: the assistant turn, with or without its thinking, and its tool result. */
function step(n: number, thinking: boolean): Message[] {
	const assistant: AssistantMessage = {
		role: "assistant",
		content: [
			...(thinking ? [{ type: "thinking" as const, thinking: `plan ${n}`, thinkingSignature: `sig-${n}` }] : []),
			{ type: "toolCall", id: `toolu_${n}`, name: "move", arguments: {} },
		],
		api: "anthropic-messages",
		provider: "anthropic",
		model: MODEL_SPEC.id,
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "toolUse",
		timestamp: n * 2 + 1,
	};
	return [
		assistant,
		{
			role: "toolResult",
			toolCallId: `toolu_${n}`,
			toolName: "move",
			content: [{ type: "text", text: `screen ${n}` }],
			isError: false,
			timestamp: n * 2 + 2,
		},
	];
}

/** A tool loop of `steps` steps, keeping thinking in the steps `kept` names. */
function loop(steps: number, kept: (n: number) => boolean): Message[] {
	const messages: Message[] = [{ role: "user", content: "Reach the stairs.", timestamp: 1 }];
	for (let n = 1; n <= steps; n++) messages.push(...step(n, kept(n)));
	return messages;
}

function cachedMessageIndices(body: MessageCreateParams): number[] {
	return (body.messages ?? []).flatMap((message, index) =>
		Array.isArray(message.content) &&
		message.content.some(block => (block as { cache_control?: unknown }).cache_control != null)
			? [index]
			: [],
	);
}

/** The wire messages up to and including `end`, as the cache hashes them: without breakpoints. */
function prefix(body: MessageCreateParams, end: number): string {
	return JSON.stringify(body.messages.slice(0, end + 1), (key, value) =>
		key === "cache_control" ? undefined : value,
	);
}

describe("anthropic prompt caching when older thinking is left out", () => {
	it("anchors a prefix the next request repeats once it leaves this turn's thinking out too", async () => {
		const now = await captureWireBody(loop(3, n => n === 3));
		const next = await captureWireBody(loop(4, n => n === 4));

		const tail = now.messages.length - 1;
		const anchors = cachedMessageIndices(now).filter(index => index !== tail);
		expect(anchors).toHaveLength(1);
		// The message before the turn that keeps its thinking: the second step's tool result.
		expect(anchors[0]).toBe(tail - 2);
		expect(prefix(next, anchors[0])).toBe(prefix(now, anchors[0]));
	});

	it("keeps the second trailing anchor when every turn keeps its thinking", async () => {
		const body = await captureWireBody(loop(3, () => true));
		const tail = body.messages.length - 1;
		expect(cachedMessageIndices(body)).toEqual([tail - 1, tail]);
	});
});
