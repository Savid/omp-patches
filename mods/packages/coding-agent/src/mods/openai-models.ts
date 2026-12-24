/**
 * `openai/<id>` always means the Codex subscription. The gateway holds no
 * `openai` login, and OpenRouter's own ids start with `openai/`, so without
 * this such a request is answered by OpenRouter, for money. It covers the names
 * clients send; a role in the gateway's own config names `openai-codex/<id>`.
 */
import type { Api, Model } from "@oh-my-pi/pi-ai";

const OPENAI = "openai/";

export function isOpenAIName(id: string): boolean {
	return id.startsWith(OPENAI);
}

/**
 * Codex's model for a client's `openai/<id>`, or nothing: a model Codex lacks,
 * or one the client may not use, fails instead of going to another provider.
 */
export function codexModel(
	id: string,
	qualified: ReadonlyMap<string, Model<Api>>,
	accepts: (model: Model<Api>) => boolean = () => true,
): Model<Api> | undefined {
	const model = qualified.get(`openai-codex/${id.slice(OPENAI.length)}`);
	return model && accepts(model) ? model : undefined;
}
