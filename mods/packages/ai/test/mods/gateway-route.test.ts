/**
 * What a client of the gateway gets, through its router and with only the
 * upstream's HTTP faked: a gateway that answers with other encoders than the
 * ones our hooks are in fails here, though every encoder's own test passes.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { createAuthGatewayRouter } from "@oh-my-pi/pi-ai/auth-gateway";
import { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";
import type { Api, FetchImpl, Model, ModelSpec } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { createCodexModel } from "../helpers";

const MESSAGES = [{ role: "user", content: "hi" }];
const ROUTES: ReadonlyArray<readonly [path: string, body: Record<string, unknown>]> = [
	["/v1/chat/completions", { messages: MESSAGES, stream_options: { include_usage: true } }],
	["/v1/responses", { input: "hi" }],
	["/v1/messages", { messages: MESSAGES, max_tokens: 100 }],
];

function sse(events: unknown[], named = false): FetchImpl {
	const frames = events.map(event =>
		named
			? `event: ${(event as { type: string }).type}\ndata: ${JSON.stringify(event)}\n\n`
			: `data: ${JSON.stringify(event)}\n\n`,
	);
	return (async () =>
		new Response(frames.join("") + (named ? "" : "data: [DONE]\n\n"), {
			headers: { "content-type": "text/event-stream" },
		})) as unknown as FetchImpl;
}

function model<T extends Api>(api: T, provider: string, id: string, baseUrl: string): Model<T> {
	return buildModel({
		id,
		name: id,
		api,
		provider,
		baseUrl,
		input: ["text"],
		cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
		maxTokens: 8_192,
		contextWindow: 200_000,
		reasoning: true,
	} as ModelSpec<T>);
}

const OPENROUTER = sse([
	{ id: "gen-1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: "ok" } }] },
	{
		id: "gen-1",
		object: "chat.completion.chunk",
		choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
		usage: {
			prompt_tokens: 100,
			completion_tokens: 5,
			total_tokens: 105,
			cost: 0.0123,
			prompt_tokens_details: { cached_tokens: 40, cache_write_tokens: 0 },
		},
	},
]);

const ANTHROPIC = sse(
	[
		{
			type: "message_start",
			message: {
				id: "msg_1",
				type: "message",
				role: "assistant",
				model: "claude-sonnet-4-5",
				content: [],
				stop_reason: null,
				stop_sequence: null,
				usage: { input_tokens: 10, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
			},
		},
		{ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "plan" } },
		{ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig-1" } },
		{ type: "content_block_stop", index: 0 },
		{ type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "ok" } },
		{ type: "content_block_stop", index: 1 },
		{ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } },
		{ type: "message_stop" },
	],
	true,
);

const CODEX = sse([
	{
		type: "response.output_item.added",
		output_index: 0,
		item: { type: "message", id: "msg_1", role: "assistant", status: "in_progress", content: [] },
	},
	{ type: "response.content_part.added", part: { type: "output_text", text: "" } },
	{ type: "response.output_text.delta", delta: "ok" },
	{
		type: "response.output_item.done",
		output_index: 0,
		item: {
			type: "message",
			id: "msg_1",
			role: "assistant",
			status: "completed",
			content: [{ type: "output_text", text: "ok" }],
		},
	},
	{ type: "response.completed", response: { status: "completed", usage: { input_tokens: 1, output_tokens: 1 } } },
]);

describe("auth-gateway answers, through its router", () => {
	let dir: string;
	let storage: AuthStorage;

	beforeEach(async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "gw-route-"));
		storage = await AuthStorage.create(path.join(dir, "auth.db"));
		storage.keys.setRuntime("openrouter", "test-key");
		storage.keys.setRuntime("anthropic", "sk-ant-api-test");
	});

	afterEach(async () => {
		storage.close();
		await fs.rm(dir, { recursive: true, force: true });
	});

	async function answer(
		target: Model<Api>,
		upstream: FetchImpl,
		route: string,
		body: object,
		requested = `${target.provider}/${target.id}`,
	): Promise<string> {
		const router = createAuthGatewayRouter({ storage, resolveModel: () => target, fetch: upstream });
		try {
			const response = await router.route(
				new Request(`http://gateway${route}`, {
					method: "POST",
					headers: { "content-type": "application/json", "anthropic-version": "2023-06-01" },
					body: JSON.stringify({ model: requested, ...body }),
				}),
				"test",
			);
			const text = await response.text();
			expect(`${response.status} ${response.ok ? "" : text}`).toBe("200 ");
			return text;
		} finally {
			router.close();
		}
	}

	for (const [route, body] of ROUTES) {
		for (const stream of [false, true]) {
			it(`${route} sends OpenRouter's charge, stream: ${stream}`, async () => {
				const target = model("openai-completions", "openrouter", "test/model", "https://openrouter.ai/api/v1");
				expect(await answer(target, OPENROUTER, route, { ...body, stream })).toContain('"cost":0.0123');
			});
		}
	}

	for (const stream of [false, true]) {
		it(`Chat Completions sends Anthropic's thinking signature, stream: ${stream}`, async () => {
			const target = model("anthropic-messages", "anthropic", "claude-sonnet-4-5", "https://api.anthropic.com");
			const text = await answer(target, ANTHROPIC, "/v1/chat/completions", { messages: MESSAGES, stream });
			expect(text).toContain('"reasoning_details":[{"type":"reasoning.text","text":"plan","signature":"sig-1"');
		});
	}

	// The turn a client replays carries the name it asked for, which is not always the model's own.
	for (const requested of ["openai-codex/gpt-6-luna", "openai/gpt-6-luna", "gpt-6-luna", "@smol"]) {
		it(`Codex gets its own reasoning back from a client that calls it ${requested}`, async () => {
			const claims = { "https://api.openai.com/auth": { chatgpt_account_id: "acct-a" } };
			storage.keys.setRuntime("openai-codex", `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.s`);
			const sent: Array<{ encrypted_content?: string }> = [];
			const upstream = (async (_url: unknown, init?: RequestInit) => {
				const body = (await new Response(init?.body).json()) as { input: typeof sent };
				sent.push(...body.input);
				return CODEX(_url as string, init);
			}) as unknown as FetchImpl;
			const reasoning = { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "opaque" };
			await answer(
				createCodexModel("gpt-6-luna", { preferWebsockets: false }),
				upstream,
				"/v1/responses",
				{
					input: [
						{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] },
						reasoning,
						{ type: "function_call", call_id: "call_1", name: "look", arguments: "{}" },
						{ type: "function_call_output", call_id: "call_1", output: "stairs" },
					],
				},
				requested,
			);
			expect(sent.flatMap(item => item.encrypted_content ?? [])).toEqual(["opaque"]);
		});
	}

	for (const requested of ["claude-sonnet-4-5", "anthropic/claude-sonnet-4-5"]) {
		it(`Claude is not sent its unsigned thinking as text by a client that calls it ${requested}`, async () => {
			let sent = "";
			const upstream = (async (url: string, init?: RequestInit) => {
				sent = await new Response(init?.body).text();
				return ANTHROPIC(url, init);
			}) as unknown as FetchImpl;
			const turn = {
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "plan B", signature: "" },
					{ type: "text", text: "yes" },
				],
			};
			const target = model("anthropic-messages", "anthropic", "claude-sonnet-4-5", "https://api.anthropic.com");
			const body = { max_tokens: 100, messages: [...MESSAGES, turn, { role: "user", content: "go on" }] };
			await answer(target, upstream, "/v1/messages", body, requested);
			expect(sent).toContain('"yes"');
			expect(sent).not.toContain("plan B");
		});
	}
});
