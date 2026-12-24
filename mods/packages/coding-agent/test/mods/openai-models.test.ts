/** `openai/<id>` reaches Codex and nothing else, whatever other providers call their models. */
import { describe, expect, it } from "bun:test";
import type { Api, Model, ModelSpec } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { indexModelsByRequestId, resolveGatewayModel } from "@oh-my-pi/pi-coding-agent/cli/auth-gateway-cli";

function model(api: Api, provider: string, id: string): Model<Api> {
	return buildModel({
		id,
		name: id,
		api,
		provider,
		baseUrl: "",
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		maxTokens: 8_192,
		contextWindow: 200_000,
		reasoning: true,
	} as ModelSpec<Api>);
}

const MODELS = [
	model("openai-completions", "openrouter", "openai/gpt-6-luna"),
	model("openai-completions", "openrouter", "openai/gpt-4o"),
	model("openai-completions", "openrouter", "anthropic/claude-opus-5.6"),
	model("openai-codex-responses", "openai-codex", "gpt-6-luna"),
	model("openai-responses", "openai", "gpt-6-luna"),
	model("openai-responses", "openai", "gpt-4o"),
];

function served(id: string, providers = ["openrouter", "openai-codex"]): string | undefined {
	const found = resolveGatewayModel(id, indexModelsByRequestId(MODELS, new Set(providers)));
	return found && `${found.provider} ${found.id}`;
}

describe("openai/<id> through the gateway", () => {
	it("is Codex's model, not OpenRouter's of that name", () => {
		expect(served("openai/gpt-6-luna")).toBe("openai-codex gpt-6-luna");
	});

	it("is unknown when Codex does not have it", () => {
		expect(served("openai/gpt-4o")).toBeUndefined();
		expect(served("openai/gpt-6-luna:floor")).toBeUndefined();
	});

	it("goes nowhere else when Codex is logged out", () => {
		expect(served("openai/gpt-6-luna", ["openrouter"])).toBeUndefined();
	});

	it("is Codex's even with an OpenAI API key", () => {
		expect(served("openai/gpt-6-luna", ["openai", "openai-codex"])).toBe("openai-codex gpt-6-luna");
		expect(served("openai/gpt-4o", ["openai", "openai-codex"])).toBeUndefined();
	});

	it("leaves every other name alone", () => {
		expect(served("openai-codex/gpt-6-luna")).toBe("openai-codex gpt-6-luna");
		expect(served("gpt-6-luna")).toBe("openai-codex gpt-6-luna");
		expect(served("openrouter/openai/gpt-6-luna")).toBe("openrouter openai/gpt-6-luna");
		expect(served("openrouter/openai/gpt-4o")).toBe("openrouter openai/gpt-4o");
		expect(served("anthropic/claude-opus-5.6")).toBe("openrouter anthropic/claude-opus-5.6");
	});
});
