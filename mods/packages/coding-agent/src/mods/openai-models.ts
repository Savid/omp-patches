/**
 * `openai/<id>` always means the Codex subscription. The gateway holds no
 * `openai` login, and OpenRouter's own ids start with `openai/`, so without
 * this such a request is answered by OpenRouter, for money.
 */

const OPENAI = "openai/";

/**
 * The model id to look up for the one a client sent: `openai/<id>` becomes
 * `openai-codex/<id>`, also when Codex has no such model, so the request fails
 * instead of going elsewhere. `openrouter/openai/<id>` still names OpenRouter.
 */
export function servedModelId(id: string): string {
	return id.startsWith(OPENAI) ? `openai-codex/${id.slice(OPENAI.length)}` : id;
}
