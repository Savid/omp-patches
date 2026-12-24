/**
 * The gateway reports upstream usage and cost: cache writes and their TTL
 * split, the upstream's own USD charge when it sent one, and otherwise the
 * catalog price as `estimated_cost`.
 */
import type { Usage } from "@oh-my-pi/pi-catalog/types";

/**
 * What the upstream said beyond omp's own `Usage`, kept on the usage object
 * under a symbol key: copied along with it, never serialized, and no change
 * to a type that omp's session and RPC formats are generated from.
 */
const kReport = Symbol("mods.usageReport");
interface Report {
	/** The provider reported a cache-write count, even zero: a reported 0 is forwarded, an unknown count is not. */
	cacheWrite?: boolean;
	/**
	 * The upstream's own USD charge for this call (OpenRouter `usage.cost`, plus
	 * `cost_details.upstream_inference_cost` for bring-your-own-key routes).
	 */
	charge?: number;
	/** The upstream reported only a bring-your-own-key fee: neither the charge nor a catalog price. */
	byokFee?: boolean;
}

/** What the upstream reported with `usage`. */
export function usageReport(usage: object): Report {
	return (usage as { [kReport]?: Report })[kReport] ?? {};
}

/** Add to what the upstream reported with `usage`. Returns it. */
export function report<U extends object>(usage: U, more: Report): U {
	return Object.assign(usage, { [kReport]: { ...usageReport(usage), ...more } });
}

const isCharge = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;

/** A BYOK fee without the upstream inference cost is neither the charge nor a catalog price: mark it as the fee. */
export function markByokFee(usage: Usage, rawUsage: object, mode: string): void {
	if (mode !== "credits" || Reflect.get(rawUsage, "is_byok") !== true || !isCharge(Reflect.get(rawUsage, "cost")))
		return;
	const details: unknown = Reflect.get(rawUsage, "cost_details");
	if (typeof details === "object" && details !== null && isCharge(Reflect.get(details, "upstream_inference_cost")))
		return;
	report(usage, { charge: undefined, byokFee: true });
}

/** The catalog price of a call with no reported upstream charge, when the catalog prices it. */
export function catalogCostEstimate(usage: Usage): number | undefined {
	const { charge, byokFee } = usageReport(usage);
	if (charge !== undefined || byokFee) return undefined;
	const total = usage.cost.total;
	return Number.isFinite(total) && total > 0 ? total : undefined;
}

/** What every route adds to its own usage object: the cache-write TTL split and the cost. */
export function chargeFields(usage: Usage): Record<string, unknown> {
	const { charge } = usageReport(usage);
	const estimate = catalogCostEstimate(usage);
	return {
		// Anthropic's cache-write TTL split; both members come from one upstream object.
		...(usage.cttl
			? {
					cache_creation: {
						ephemeral_5m_input_tokens: usage.cttl.ephemeral5m ?? 0,
						ephemeral_1h_input_tokens: usage.cttl.ephemeral1h ?? 0,
					},
				}
			: {}),
		// OpenRouter's field for the USD charge, sent only when the upstream reported one.
		...(charge !== undefined ? { cost: charge } : {}),
		// The gateway's catalog price, sent only when no upstream charge was reported.
		...(estimate !== undefined ? { estimated_cost: estimate } : {}),
	};
}

/**
 * Cached prompt tokens. `cache_write_tokens` is OpenRouter's field name; a
 * reported zero is sent, an unreported count is left out.
 */
function cacheTokens(usage: Usage): Record<string, number> {
	return {
		cached_tokens: usage.cacheRead,
		...(usageReport(usage).cacheWrite || usage.cacheWrite > 0 ? { cache_write_tokens: usage.cacheWrite } : {}),
	};
}

/** Chat Completions usage fields that replace or add to omp's own. */
export function chatUsageFields(usage: Usage): Record<string, unknown> {
	return { prompt_tokens_details: cacheTokens(usage), ...chargeFields(usage) };
}

/** Responses usage fields that replace or add to omp's own. */
export function responsesUsageFields(usage: Usage): Record<string, unknown> {
	return {
		input_tokens_details: cacheTokens(usage),
		// Unknown reasoning stays absent rather than reading as zero.
		...(usage.reasoningTokens === undefined ? { output_tokens_details: undefined } : {}),
		...chargeFields(usage),
	};
}
