/**
 * `omp auth-gateway serve` as the image runs it: that the command itself starts
 * the saved-reset salvage, serves its plan, keeps `openai/*` to Codex, and
 * finishes answers when stopped.
 */
import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import { startAuthBroker } from "@oh-my-pi/pi-ai/auth-broker";
import { TempDir } from "@oh-my-pi/pi-utils";
import { isolatedCliEnv } from "../helpers/Ucodingagen29";

const BEARER = "gateway-wiring-token";

test("auth-gateway serve spends saved resets under consent, keeps openai/* to Codex, and finishes an answer after SIGTERM", async () => {
	using dir = TempDir.createSync("omp-gateway-wiring-");
	const home = dir.join("home");
	fs.mkdirSync(path.join(home, ".omp/agent"), { recursive: true });
	fs.writeFileSync(path.join(home, ".omp/agent/config.yml"), 'claudeResets: { autoRedeemWeekly: "yes" }\n');

	const asked = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const chunk = (delta: object, finish: string | null = null) =>
		`data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
	using upstream = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch() {
			return new Response(
				(async function* () {
					yield chunk({ content: "first " });
					asked.resolve();
					await release.promise;
					yield chunk({ content: "last" });
					yield `${chunk({}, "stop")}data: [DONE]\n\n`;
				})(),
				{ headers: { "content-type": "text/event-stream" } },
			);
		},
	});
	const extension = dir.join("acme.ts");
	await Bun.write(
		extension,
		`export default pi => pi.registerProvider("acme", { baseUrl: "http://127.0.0.1:${upstream.port}/v1", api: "openai-completions", models: [{ id: "chat" }, { id: "openai/chat" }], oauth: { name: "Acme", login: async () => { throw new Error("no"); } } });\n`,
	);
	const store = await SqliteAuthCredentialStore.open(dir.join("broker.db"));
	const storage = new AuthStorage(store);
	await storage.credentials.set("acme", {
		type: "oauth",
		access: "acme-access",
		refresh: "acme-refresh",
		expires: Date.now() + 3_600_000,
	});
	const broker = startAuthBroker({ storage, bind: "127.0.0.1:0", bearerTokens: [BEARER], disableRefresher: true });
	const proc = Bun.spawn(
		[
			process.execPath,
			path.resolve(import.meta.dir, "../../src/cli.ts"),
			"auth-gateway",
			"serve",
			"--bind=127.0.0.1:0",
			"--no-auth",
			"--no-extensions",
			"-e",
			extension,
		],
		{
			cwd: dir.path(),
			env: {
				...isolatedCliEnv(home, "OMP_AUTH_BROKER_ACCOUNT_POOL_FILE"),
				OMP_AUTH_BROKER_URL: broker.url,
				OMP_AUTH_BROKER_TOKEN: BEARER,
			},
			stdin: "ignore",
			stdout: "pipe",
			stderr: "ignore",
		},
	);
	try {
		let printed = "";
		const reader = proc.stdout.pipeThrough(new TextDecoderStream()).getReader();
		while (!printed.includes("reset salvage: anthropic")) {
			const { done, value } = await reader.read();
			if (done) throw new Error(`the gateway started no reset salvage:\n${printed}`);
			printed += value;
		}
		const url = /auth-gateway listening on (\S+)/.exec(printed)?.[1];
		const plan = await fetch(new URL("/v1/usage/reset-plan", url));
		expect(plan.status).toBe(200);
		expect(await plan.json()).toMatchObject({ providers: ["anthropic"], plans: [], spends: [] });

		const ask = (model: string) =>
			fetch(new URL("/v1/chat/completions", url), {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ model, stream: true, messages: [{ role: "user", content: "hi" }] }),
			});
		// Codex is not logged in here, and no other provider's `openai/chat` may answer for it.
		expect((await ask("openai/chat")).status).toBe(404);
		const answer = await ask("acme/chat");
		expect(answer.status).toBe(200);
		await asked.promise;
		proc.kill("SIGTERM");
		while (!printed.includes("Received SIGTERM")) {
			const { done, value } = await reader.read();
			if (done) break;
			printed += value;
		}
		// Longer than a gateway that only waits for its cleanup pass would take to exit.
		await Bun.sleep(1_000);
		release.resolve();
		const text = await answer.text();
		expect(text).toContain("last");
		expect(text).toContain("[DONE]");
		await proc.exited;
	} finally {
		release.resolve();
		proc.kill("SIGKILL");
		await proc.exited;
		await broker.close();
		storage.close();
		store.close();
	}
}, 60_000);
