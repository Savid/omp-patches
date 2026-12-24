/**
 * An account whose saved reset is about to lapse is drained first: what
 * `keys.get` picks for a new conversation, not only the arithmetic behind it.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import { createAuthGatewayRouter, type AuthGatewayRequestLogPage } from "@oh-my-pi/pi-ai/auth-gateway";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import * as oauthUtils from "@oh-my-pi/pi-ai/registry/oauth";
import type { OAuthCredentials } from "@oh-my-pi/pi-ai/registry/oauth/types";
import type { FetchImpl } from "@oh-my-pi/pi-ai/types";
import type { UsageLimit, UsageReport } from "@oh-my-pi/pi-ai/usage";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import { oauthCredential } from "../helpers/uai1";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const A = "anthropic";

function limit(windowId: "5h" | "7d", used: number, resetsInMs: number): UsageLimit {
	return {
		id: `${A}:${windowId}`,
		label: windowId,
		scope: { provider: A, windowId, shared: true },
		window: {
			id: windowId,
			label: windowId,
			durationMs: windowId === "5h" ? 5 * HOUR : 7 * DAY,
			resetsAt: Date.now() + resetsInMs,
		},
		amount: { unit: "percent", used: used * 100, limit: 100, usedFraction: used, remainingFraction: 1 - used },
	};
}

let dir: TempDir;
let store: SqliteAuthCredentialStore;
let storage: AuthStorage | undefined;
const usage = new Map<string, UsageReport>();
const fetchUsage = vi.fn(async (params: { credential: { accountId?: string } }) => {
	return usage.get(params.credential.accountId ?? "") ?? null;
});

async function setup(accounts: string[]): Promise<AuthStorage> {
	const auth = (storage = new AuthStorage(store, {
		usageProviderResolver: provider => (provider === A ? { id: A, fetchUsage } : undefined),
	}));
	await auth.credentials.set(
		A,
		accounts.map(accountId =>
			oauthCredential(accountId, { expires: Date.now() + 7 * DAY, accountId, email: `${accountId}@example.com` }),
		),
	);
	return auth;
}

function report(accountId: string, weekUsed: number, resetExpiresInMs?: number): void {
	usage.set(accountId, {
		provider: A,
		fetchedAt: Date.now(),
		limits: [limit("5h", 0.1, 3 * HOUR), limit("7d", weekUsed, 5 * DAY)],
		metadata: { accountId },
		...(resetExpiresInMs === undefined
			? {}
			: {
					resetCredits: {
						availableCount: 1,
						credits: [
							{
								id: "credit",
								usable: true,
								clears: [`${A}:7d`],
								expiresAt: new Date(Date.now() + resetExpiresInMs).toISOString(),
							},
						],
					},
				}),
	} as UsageReport);
}

beforeEach(async () => {
	dir = await TempDir.create();
	store = await SqliteAuthCredentialStore.open(dir.join("agent.db"));
	usage.clear();
	fetchUsage.mockClear();
	vi.spyOn(oauthUtils, "getOAuthApiKey").mockImplementation(async (provider, all) => {
		const credential = all[provider] as OAuthCredentials | undefined;
		return credential?.accountId ? { apiKey: `api-${credential.accountId}`, newCredentials: credential } : null;
	});
});

afterEach(async () => {
	vi.restoreAllMocks();
	if (storage) storage.close();
	else store?.close();
	storage = undefined;
	await dir?.remove();
});

describe("an account whose saved reset is about to lapse", () => {
	test("gets a new conversation ahead of an emptier one", async () => {
		const auth = await setup(["empty", "lapsing"]);
		report("empty", 0.1);
		report("lapsing", 0.4);
		await auth.usage.reports?.();
		expect(await auth.keys.get(A, "before")).toBe("api-empty");

		report("lapsing", 0.4, DAY);
		await auth.usage.invalidate?.(A);
		await auth.usage.reports?.();
		expect(await auth.keys.get(A, "after")).toBe("api-lapsing");
		const ranking = await auth.oauth.ranking(A);
		expect(ranking?.places[0]?.secondaryDeadline).toBeNumber();
	});
});

test("oauth.ranking asks no usage endpoint, however stale its reports", async () => {
	const auth = await setup(["a", "b"]);
	await auth.oauth.ranking(A);
	await Bun.sleep(20);
	expect(fetchUsage).not.toHaveBeenCalled();
});

test("/v1/usage/requests names the account that answered after a switch", async () => {
	const auth = await setup(["a", "b"]);
	const asked: string[] = [];
	const events = [
		{
			type: "message_start",
			message: {
				id: "msg_1",
				type: "message",
				role: "assistant",
				model: "claude-sonnet-4-5",
				content: [],
				usage: { input_tokens: 1, output_tokens: 1 },
			},
		},
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } },
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
		{ type: "message_stop" },
	];
	const upstream = (async (_url: string | URL | Request, init?: RequestInit) => {
		const headers = new Headers(init?.headers);
		asked.push(headers.get("x-api-key") ?? headers.get("authorization")?.replace(/^Bearer /, "") ?? "");
		if (asked.length === 1) {
			return Response.json(
				{ type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } },
				{ status: 401 },
			);
		}
		return new Response(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), {
			headers: { "content-type": "text/event-stream" },
		});
	}) as FetchImpl;
	const model = buildModel({
		id: "claude-sonnet-4-5",
		name: "Claude",
		api: "anthropic-messages",
		provider: A,
		baseUrl: "https://api.anthropic.com",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 8_192,
	});
	const router = createAuthGatewayRouter({ storage: auth, resolveModel: () => model, fetch: upstream });
	try {
		const response = await router.route(
			new Request("http://gateway/v1/chat/completions", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ model: "claude-sonnet-4-5", messages: [{ role: "user", content: "hi" }] }),
			}),
			"test",
		);
		expect(response.status).toBe(200);
		expect(new Set(asked).size).toBe(2);
		const answered = asked.at(-1)?.replace(/^api-/, "");
		const byId = new Map(auth.oauth.accounts(A).map(account => [account.credentialId, account.accountId]));
		const page = (await (
			await router.route(new Request("http://gateway/v1/usage/requests"), "test")
		).json()) as AuthGatewayRequestLogPage;
		expect(byId.get(page.requests[0]?.credentialId ?? -1)).toBe(answered);
	} finally {
		router.close();
	}
});
