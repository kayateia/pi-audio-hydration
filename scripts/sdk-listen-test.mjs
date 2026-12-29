/**
 * One-shot SDK harness: create a fresh session (fresh extension load, in-memory
 * storage), send a prompt containing a `<file path="..." />` audio reference to
 * an audio-capable model, and print what the model says it heard.
 *
 * Usage: node scripts/sdk-listen-test.mjs [modelId] [audioFile]
 * Defaults: @preset/mimo-26-pro, test.opus next to the repo root.
 *
 * Not part of the extension; used to verify the hydration path end-to-end
 * without relying on the running pi-web-ui server's loaded extension set.
 */
import { readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SDK = "/home/node/.pi/pi-web-ui/node_modules/@earendil-works/pi-coding-agent/dist/index.js";
const { createAgentSessionServices, createAgentSessionFromServices, SessionManager } = await import(SDK);

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const modelId = process.argv[2] ?? "@preset/mimo-26-pro";
const audioFile = resolve(process.argv[3] ?? join(root, "test.opus"));
const size = statSync(audioFile).size;

if (process.env.PI_AUDIO_HYDRATION_DEBUG) {
	const origFetch = globalThis.fetch;
	globalThis.fetch = async (input, init) => {
		const url = typeof input === "string" ? input : input?.url;
		const body = typeof init?.body === "string" ? init.body : init?.body?.toString?.();
		try {
			const json = body ? JSON.parse(body) : null;
			const hasAudio = body?.includes("input_audio") ?? false;
			console.error("[fetch]", url, "bytes:", body?.length, "input_audio:", hasAudio);
			if (json) console.error("[fetch] body model:", json.model, "stream:", json.stream);
			if (body) (await import("node:fs")).writeFileSync("/tmp/hydration-request.json", body);
			if (hasAudio && json?.messages) {
				const lastUser = [...json.messages].reverse().find((m) => m.role === "user");
				const c = lastUser?.content;
				console.error("[fetch] last user content types:", Array.isArray(c) ? c.map((p) => p.type) : typeof c);
			}
		} catch { /* not JSON */ }
		const res = await origFetch(input, init);
		if (!res.ok) console.error("[fetch] HTTP", res.status, (await res.clone().text()).slice(0, 2000));
		return res;
	};
}

const services = await createAgentSessionServices({ cwd: root, agentDir: "/home/node/.pi/agent" });
const ext = services.resourceLoader.getExtensions();
console.log("extensions:", ext.extensions.map((e) => e.path));
console.log("load errors:", JSON.stringify(ext.errors ?? []));

const model = services.modelRuntime.getModel("openrouter", modelId);
if (!model) throw new Error(`model not found: ${modelId}`);
console.log("model:", model.provider, model.id, "input:", JSON.stringify(model.input));

const { session } = await createAgentSessionFromServices({
	services,
	sessionManager: SessionManager.inMemory(),
	model,
	thinkingLevel: "low",
	noTools: "all",
});

try {
	const prompt = [
		"Listen to the audio clip referenced in this message.",
		"In 1-2 sentences, describe what you actually hear: instruments or voices, what happens",
		"over time. If you hear nothing at all, say exactly 'no sound'.",
		`<file path="${audioFile}" size="${size}" />`,
	].join("\n");
	await session.prompt(prompt);
	console.log("--- reply ---");
	console.log(session.getLastAssistantText());
} finally {
	session.dispose();
}
