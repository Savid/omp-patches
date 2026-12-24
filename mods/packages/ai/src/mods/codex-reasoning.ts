/**
 * Codex reasoning through the gateway. A Codex target replays its own
 * encrypted reasoning items and nothing else: other reasoning would reach the
 * model as its own `<think>`-tagged output. The backend also refuses an item
 * without the output it led to, or one minted for another account, and fails
 * the whole request, so the first kind is left out and the second is dropped
 * and remembered when it is refused.
 */
import { logger } from "@oh-my-pi/pi-utils";
import type { ResponseInput } from "../providers/openai-responses-wire";
import type { InputItem, RequestBody } from "../providers/openai-codex/request-transformer";
import type { Api, AssistantMessage, Message, Model } from "../types";

/** Reasoning as message transforms see it. */
interface Reasoning {
	thinkingSignature?: string;
}

/**
 * The OpenAI Responses `reasoning` item a thinking signature serializes, if it
 * is one, reduced to its `encrypted_content`. Responses providers and the
 * auth-gateway Responses route keep the whole item there; every other
 * signature is an opaque string.
 */
function responsesReasoning(signature: string | undefined): { encrypted: unknown } | undefined {
	if (!signature?.startsWith("{")) return undefined;
	try {
		const parsed: unknown = JSON.parse(signature);
		if (typeof parsed !== "object" || parsed === null || !("type" in parsed) || parsed.type !== "reasoning") {
			return undefined;
		}
		return { encrypted: "encrypted_content" in parsed ? parsed.encrypted_content : undefined };
	} catch {
		return undefined;
	}
}

/**
 * Auth-gateway routes label each turn a client replays with the route's own
 * wire format and the model id the client requested, which may be a short name
 * (`gpt-6-luna`, `openai/gpt-6-luna`, `@smol`). For a Codex target, name the
 * model that serves the request instead, so {@link isGatewayReplay} knows the
 * turn by any name. Other targets keep the label: on the Messages route a bare
 * Claude id is what makes a turn count as Claude's own.
 */
export function labelReplayedTurns(messages: Message[], requested: string, model: Model<Api>): void {
	if (model.api !== "openai-codex-responses") return;
	for (const message of messages) {
		if (message.role === "assistant" && message.model === requested) message.model = `${model.provider}/${model.id}`;
	}
}

/**
 * True for a turn the target produced through the gateway. It may not count as
 * the same model's, as it carries the route's wire format, but its label is the
 * target's `<provider>/<id>`.
 */
const isGatewayReplay = (turn: AssistantMessage, model: Model<Api>): boolean =>
	turn.model === `${model.provider}/${model.id}`;

/**
 * True for a Codex target's own reasoning item, replayed by a gateway client:
 * it still carries the `encrypted_content` Codex decrypts, so it replays
 * natively, as the target's own turns do.
 */
export function replaysNatively(block: Reasoning, turn: AssistantMessage, model: Model<Api>): boolean {
	if (model.api !== "openai-codex-responses" || !isGatewayReplay(turn, model)) return false;
	const encrypted = responsesReasoning(block.thinkingSignature)?.encrypted;
	return typeof encrypted === "string" && encrypted.length > 0;
}

/**
 * True for foreign reasoning to drop rather than demote to text. Codex reads
 * prior reasoning only from its own encrypted items. A gateway client's
 * replayed Responses item is, for any other target, the summary the gateway
 * streamed of that target's own reasoning, without the signature it needs.
 */
export function dropsReasoning(block: Reasoning, turn: AssistantMessage, model: Model<Api>): boolean {
	if (model.api === "openai-codex-responses") return true;
	return isGatewayReplay(turn, model) && responsesReasoning(block.thinkingSignature) !== undefined;
}

/**
 * One response's output items (reasoning, messages, calls) form one assistant
 * turn, so the message just parsed joins the turn its reasoning opened.
 */
export function joinAssistantTurn(messages: Message[]): void {
	const message = messages.at(-1);
	const turn = messages.at(-2);
	if (message?.role !== "assistant" || turn?.role !== "assistant") return;
	turn.content.push(...message.content);
	messages.pop();
}

/**
 * The Responses wire carries no stop reason, but tool calls answered by their
 * outputs did request execution. A constant "stop" reads as an abandoned
 * tool-use turn and strips the turn's reasoning signatures.
 */
export function markToolTurns(messages: Message[]): void {
	for (const message of messages) {
		if (message.role === "assistant" && message.content.some(block => block.type === "toolCall")) {
			message.stopReason = "toolUse";
		}
	}
}

/**
 * Drop each reasoning item that no output item of its own turn follows; the
 * Responses API rejects a replayed one ("Item 'rs_…' of type 'reasoning' was
 * provided without its required following item"). A turn cut after its
 * reasoning, or whose call was never delivered, leaves exactly that. Item ids
 * play no part: Codex strips them from every input item it sends.
 */
export function dropUnfollowedReasoning(items: ResponseInput): ResponseInput {
	const kept: ResponseInput = [];
	let followed = false;
	for (let index = items.length - 1; index >= 0; index--) {
		const item = items[index];
		if (item.type === "reasoning") {
			if (followed) kept.push(item);
			continue;
		}
		const endsTurn =
			item.type?.endsWith("_call_output") ||
			item.type === "compaction" ||
			("role" in item && item.role !== "assistant");
		followed = item.type !== "item_reference" && !endsTurn;
		kept.push(item);
	}
	return kept.length === items.length ? items : kept.reverse();
}

/** What an item is remembered by: a hash of its `encrypted_content`. */
function encryptedKey(item: InputItem): string | undefined {
	if (item.type !== "reasoning" || !("encrypted_content" in item)) return undefined;
	const encrypted = item.encrypted_content;
	return typeof encrypted === "string" && encrypted.length > 0 ? Bun.hash(encrypted).toString(36) : undefined;
}

/**
 * Reasoning some account refused, per provider session. It outlives a switch
 * of account, since sending it again risks another failed request.
 */
const refused = new WeakMap<object, Set<string>>();

/** Leave out of `body` the reasoning an earlier request of this session had refused. */
export function dropRefusedReasoning(body: RequestBody, session: object | undefined): void {
	const keys = session && refused.get(session);
	if (!keys || !body.input) return;
	body.input = body.input.filter(item => {
		const key = encryptedKey(item);
		return key === undefined || !keys.has(key);
	});
}

/** "The encrypted content for item rs_… could not be verified." and the missing-following-item rejection. */
const REFUSAL = /\bencrypted content\b.*\bcould not be\b|\bwithout its required following item\b/i;

function isReasoningRefusal(error: unknown): error is Error {
	if (!(error instanceof Error)) return false;
	return ("code" in error && error.code === "invalid_encrypted_content") || REFUSAL.test(error.message);
}

/** What a request needs to drop its reasoning: its body, and the session that remembers. */
interface ReasoningRequest {
	transformedBody: RequestBody;
	providerSessionState?: object;
}

/**
 * When `error` is the backend refusing replayed reasoning, strip every
 * reasoning item from its body and remember them for the session: nothing in the
 * history says which account minted one. Returns whether to send the request
 * again; at most once per body, since no reasoning is left to strip.
 */
export function stripRefusedReasoning(context: ReasoningRequest, error: unknown): boolean {
	const { transformedBody: body, providerSessionState: session } = context;
	if (!body.input?.some(item => item.type === "reasoning") || !isReasoningRefusal(error)) return false;
	if (session) {
		const keys = refused.get(session) ?? new Set();
		for (const item of body.input) {
			const key = encryptedKey(item);
			if (key !== undefined) keys.add(key);
		}
		refused.set(session, keys);
	}
	body.input = body.input.filter(item => item.type !== "reasoning");
	logger.warn("Codex rejected the replayed reasoning; retrying without it", {
		model: body.model,
		error: error.message,
	});
	return true;
}

/** Send a request, and once more without its reasoning when the backend refuses that. */
export async function sendReasoning<C extends ReasoningRequest, T>(
	context: C,
	send: (context: C) => Promise<T>,
): Promise<T> {
	try {
		return await send(context);
	} catch (error) {
		if (!stripRefusedReasoning(context, error)) throw error;
		return send(context);
	}
}
