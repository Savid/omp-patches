/**
 * Signed Anthropic thinking over Chat Completions, which has no native slot
 * for a thinking signature. The gateway emits it as OpenRouter-style
 * `reasoning_details` and reads those entries back on replay, so thinking
 * stays on, and signed, across a tool loop.
 */
import type { AssistantMessage, Message, RedactedThinkingContent, ThinkingContent } from "../types";

/** OpenRouter's `reasoning_details` format tag for Anthropic thinking. */
const FORMAT = "anthropic-claude-v1";

/** Signed thinking among `details`. Entries in other formats, and unsigned text, are not Anthropic replay material. */
function signedThinking(details: unknown): (ThinkingContent | RedactedThinkingContent)[] {
	const blocks: (ThinkingContent | RedactedThinkingContent)[] = [];
	for (const detail of Array.isArray(details) ? details : []) {
		if (typeof detail !== "object" || detail === null) continue;
		const entry = detail as Record<string, unknown>;
		if (entry.format !== FORMAT) continue;
		if (
			entry.type === "reasoning.text" &&
			typeof entry.text === "string" &&
			typeof entry.signature === "string" &&
			entry.signature.length > 0
		) {
			blocks.push({ type: "thinking", thinking: entry.text, thinkingSignature: entry.signature });
		} else if (entry.type === "reasoning.encrypted" && typeof entry.data === "string" && entry.data.length > 0) {
			blocks.push({ type: "redactedThinking", data: entry.data });
		}
	}
	return blocks;
}

/**
 * Put the signed thinking a client replayed into the assistant turn just
 * parsed from `wire`, the last of `messages`.
 */
export function replayAnthropicReasoning(messages: Message[], wire: object): void {
	const message = messages.at(-1);
	const signed = signedThinking(Reflect.get(wire, "reasoning_details"));
	if (message?.role !== "assistant" || signed.length === 0) return;
	// It supersedes the unsigned reasoning channel, which carries the same text without the signature.
	const rest = message.content.filter(
		part => part.type !== "thinking" || part.thinkingSignature !== "reasoning_content",
	);
	message.content = [...signed, ...rest];
	// Label the turn as Anthropic's own, as the Messages route does, so the
	// thinking replays signed. Tool calls answered by tool results did request
	// execution; "stop" would read as an abandoned tool-use turn and strip the
	// signatures.
	message.api = "anthropic-messages";
	message.provider = "anthropic";
	message.model = message.model.replace(/^anthropic\//, "");
	message.stopReason = rest.some(part => part.type === "toolCall") ? "toolUse" : "stop";
}

/**
 * Anthropic thinking as a message or delta with `reasoning_details`, one entry
 * per block, for the client to keep and replay; nothing without any.
 */
export function reasoningDetails(message: AssistantMessage): [] | [{ reasoning_details: Record<string, unknown>[] }] {
	if (message.api !== "anthropic-messages") return [];
	const details: Record<string, unknown>[] = [];
	const add = (entry: Record<string, unknown>) => details.push({ ...entry, format: FORMAT, index: details.length });
	for (const part of message.content) {
		if (part.type === "thinking" && part.thinkingSignature) {
			add({ type: "reasoning.text", text: part.thinking, signature: part.thinkingSignature });
		} else if (part.type === "redactedThinking") {
			add({ type: "reasoning.encrypted", data: part.data });
		}
	}
	return details.length > 0 ? [{ reasoning_details: details }] : [];
}
