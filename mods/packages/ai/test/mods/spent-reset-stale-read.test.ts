/**
 * A usage report fetched after a saved reset was spent may still carry saved
 * resets read before the spend: account usage is polled more often than resets
 * are. Kept, the spent reset would be drained for, and planned, again.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import type { CredentialPool } from "@oh-my-pi/pi-ai/auth/pool";
import { oauthUsageRequest, UsageCache } from "@oh-my-pi/pi-ai/auth/usage-cache";
import type { UsageReport } from "@oh-my-pi/pi-ai/usage";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import { oauthCredential } from "../helpers/uai1";

const A = "anthropic";
let dir: TempDir;
let store: SqliteAuthCredentialStore;

beforeEach(async () => {
	dir = await TempDir.create();
	store = await SqliteAuthCredentialStore.open(dir.join("agent.db"));
});

afterEach(async () => {
	await new AuthStorage(store).close();
	await dir.remove();
});

for (const [name, readAfter, kept] of [
	["drops saved resets read before the spend", -1_000, false],
	["keeps saved resets read after the spend", 1_000, true],
] as const) {
	test(name, () => {
		const credential = oauthCredential("a", { accountId: "a" });
		const pool = { entries: () => [{ id: 1, credential }] } as unknown as CredentialPool;
		const cache = new UsageCache(store, pool, () => undefined);
		const spentAt = Date.now() - 10_000;
		const key = cache.reportKey(oauthUsageRequest(A, credential, undefined));
		const value = {
			provider: A,
			fetchedAt: spentAt + 5_000,
			limits: [],
			metadata: { resetCreditsRead: { at: spentAt + readAfter } },
			resetCredits: { availableCount: 1, credits: [] },
		} as unknown as UsageReport;
		cache.set(key, { value, expiresAt: Date.now() + 60_000 });

		cache.invalidate(A, undefined, { credentialId: 1, cleared: [`${A}:7d`], spentAt });

		const after = cache.getStale<UsageReport | null>(key)?.value;
		expect(after?.fetchedAt).toBe(value.fetchedAt);
		expect(after?.resetCredits !== undefined).toBe(kept);
	});
}
