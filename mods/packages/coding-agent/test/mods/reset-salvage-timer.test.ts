/** The gateway's salvage as `serve` starts it: on its timer, with the account picker aimed ahead of the spend. */
import { expect, test } from "bun:test";
import type { AuthStorage, UsageLimit, UsageReport } from "@oh-my-pi/pi-ai";
import { lapsingResetDeadline } from "@oh-my-pi/pi-ai/auth/usage-report";
import { TempDir } from "@oh-my-pi/pi-utils";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createCodexAutoRedeemCoordinator } from "@oh-my-pi/pi-coding-agent/session/codex-auto-reset";
import { startResetSalvage } from "@oh-my-pi/pi-coding-agent/session/reset-salvage";

const DAY = 24 * 3_600_000;

test("sweeps on its timer, and drains toward one salvage horizon before a reset is lost, until stopped", async () => {
	using dir = TempDir.createSync("@pi-salvage-timer-");
	const now = Date.now();
	const week: UsageLimit = {
		id: "anthropic:7d",
		label: "Claude 7 Day",
		scope: { provider: "anthropic" },
		window: { id: "7d", label: "7 Day", durationMs: 7 * DAY, resetsAt: now + 5 * DAY },
		amount: { usedFraction: 1, unit: "percent" },
	};
	const report: UsageReport = {
		provider: "anthropic",
		fetchedAt: now,
		limits: [week],
		resetCredits: {
			availableCount: 1,
			redeemableCount: 1,
			eligible: true,
			nextCreditId: "full-reset",
			credits: [
				{
					id: "full-reset",
					program: "cedar_ember",
					remainingCount: 1,
					usable: true,
					requiresLimit: false,
					clears: ["anthropic:7d"],
					blocking: [],
					status: "available",
					expiresAt: new Date(now + 2 * DAY).toISOString(),
				},
			],
		},
		metadata: { email: "a@example.com" },
	};
	const spent = Promise.withResolvers<number>();
	const storage = {
		usage: { reports: async () => [report] },
		resets: {
			list: async () => [],
			redeem: async ({ target }: { target: { credentialId: number } }) => {
				spent.resolve(target.credentialId);
				return { ok: true, code: "reset", provider: "anthropic" };
			},
		},
		oauth: { accounts: () => [{ credentialId: 7, email: "a@example.com", active: false }] },
	} as unknown as AuthStorage;
	const coordinator = createCodexAutoRedeemCoordinator();
	coordinator.resetLockPath = `${dir.path()}/agent.db`;
	const lostBy = lapsingResetDeadline(report, week, now);
	expect(lostBy).toBeCloseTo(now + 2 * DAY, -2);

	const settings = Settings.isolated({ "claudeResets.autoRedeemWeekly": "yes" });
	const salvage = startResetSalvage({ storage, settings, coordinator }, 10);
	try {
		expect(lapsingResetDeadline(report, week, now)).toBeLessThan(lostBy!);
		expect(await Promise.race([spent.promise, Bun.sleep(3_000)])).toBe(7);
	} finally {
		salvage?.stop();
	}
	expect(lapsingResetDeadline(report, week, now)).toBe(lostBy);
});
