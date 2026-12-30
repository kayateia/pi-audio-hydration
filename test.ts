/**
 * Offline tests for pi-audio-hydration (run: node test.ts).
 * Uses test.opus in this repo where available (gitignored; drop any .opus clip there).
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import extension, {
	matchFileRefs, sniffAudio, refLooksAudio, loadAudioPart, transformChatPayload,
	modelShouldHydrate, loadConfig, AUDIO_PROMPT_GUIDELINE,
} from "./index.ts";

const CLIP = fileURLToPath(new URL("./test.opus", import.meta.url));

// ---- matchFileRefs ------------------------------------------------------
{
	const text = `before <file path="/x/y.opus" size="10" /> middle <file path="/a/b.txt" size="3" /> end`;
	const refs = matchFileRefs(text);
	assert.equal(refs.length, 2);
	assert.equal(refs[0].path, "/x/y.opus");
	assert.equal(refs[1].path, "/a/b.txt");
	assert.equal(refLooksAudio(refs[0]), true);
	assert.equal(refLooksAudio(refs[1]), false);
	// lines-mode ref also matches
	assert.equal(matchFileRefs(`<file path="/a/b.wav" lines="2-3" size="3" />`).length, 1);
	console.log("ok: matchFileRefs");
}

// ---- sniffAudio ---------------------------------------------------------
{
	assert.equal(sniffAudio(Buffer.from("RIFF....WAVE....")), "wav");
	assert.equal(sniffAudio(Buffer.from("ID3\x03\x00")), "mp3");
	assert.equal(sniffAudio(Buffer.from("OggS\x00\x02")), "other-audio");
	assert.equal(sniffAudio(Buffer.from("MZ\x90\x00 not audio")), null);
	console.log("ok: sniffAudio");
}

// ---- real clip: loadAudioPart (opus -> transcode to mp3) -----------------
if (statSync(CLIP, { throwIfNoEntry: false })) {
	const part = await loadAudioPart(CLIP);
	assert.ok(part, "loadAudioPart returned a part for the opus clip");
	assert.equal(part!.type, "input_audio");
	assert.equal(part!.input_audio.format, "mp3");
	const decoded = Buffer.from(part!.input_audio.data, "base64");
	assert.ok(decoded.length > 1000, "mp3 payload is substantial");
	const magic = decoded.subarray(0, 3).toString("latin1");
	const isFrame = decoded[0] === 0xff && (decoded[1] & 0xe0) === 0xe0;
	assert.ok(magic === "ID3" || isFrame, `decoded payload looks like an mp3 (got ${JSON.stringify(magic)})`);
	console.log(`ok: loadAudioPart (opus -> mp3, ${decoded.length} bytes)`);

	// ---- end-to-end payload transform ------------------------------------
	const payload = {
		model: "@preset/mimo-26-pro",
		stream: true,
		messages: [
			{ role: "system", content: "be nice" },
			{ role: "user", content: `Listen: <file path="${CLIP}" size="${statSync(CLIP).size}" /> what does it feel like?` },
		],
	};
	const out = await transformChatPayload(payload) as typeof payload;
	assert.ok(out, "transform returned a changed payload");
	const content = out.messages[1].content as Array<{ type: string; text?: string; input_audio?: unknown }>;
	assert.ok(Array.isArray(content), "string content became a parts array");
	const audioParts = content.filter(p => p.type === "input_audio");
	assert.equal(audioParts.length, 1, "one input_audio part");
	assert.deepEqual(Object.keys((audioParts[0] as any).input_audio).sort(), ["data", "format"]);
	const texts = content.filter(p => p.type === "text").map(p => p.text).join("");
	assert.ok(!texts.includes("<file"), "file reference replaced");
	assert.ok(texts.includes("[attached as audio:"), "marker text present");
	assert.ok(texts.includes("what does it feel like?"), "user text preserved");
	assert.equal(out.messages[0].content, "be nice", "system message untouched");
	assert.equal(out.model, "@preset/mimo-26-pro");
	console.log("ok: transformChatPayload end-to-end");

	// ---- non-audio refs pass through ------------------------------------
	const plain = {
		model: "@preset/mimo-26-pro",
		messages: [{ role: "user", content: `read <file path="/x/notes.md" size="5" /> please` }],
	};
	assert.equal(await transformChatPayload(plain), undefined, "no change when refs are not audio");
	console.log("ok: non-audio refs untouched");

	// ---- budget cap -----------------------------------------------------
	const many = {
		model: "@preset/mimo-26-pro",
		messages: [{ role: "user", content: Array.from({ length: 6 }, (_, i) => `<file path="${CLIP}" size="1" />`).join(" ") }],
	};
	const manyDefault = await transformChatPayload(many) as typeof many;
	const defaultAudio = (manyDefault.messages[0].content as Array<{ type: string }>).filter(p => p.type === "input_audio");
	assert.equal(defaultAudio.length, 1, "default window is 1 clip per request");
	const manyOut = await transformChatPayload(many, undefined, { maxClipsPerRequest: 4 }) as typeof many;
	const manyContent = manyOut.messages[0].content as Array<{ type: string }>;
	assert.equal(manyContent.filter(p => p.type === "input_audio").length, 4, "clips capped at maxClipsPerRequest");
	console.log("ok: per-request clip cap");
} else {
	console.log("skip: real clip not present");
}

// ---- model gate ---------------------------------------------------------
{
	const cfg = { models: ["@preset/mimo-26-pro", "openrouter/@preset/mimo-26-flash"] };
	// config lists bare modelId
	assert.equal(modelShouldHydrate({ provider: "openrouter", id: "@preset/mimo-26-pro", input: ["text", "image"] }, cfg), true);
	// config lists provider/modelId
	assert.equal(modelShouldHydrate({ provider: "openrouter", id: "@preset/mimo-26-flash", input: ["text", "image"] }, cfg), true);
	// catalog declares audio -> hydrated even without config
	assert.equal(modelShouldHydrate({ provider: "openrouter", id: "some/model", input: ["text", "audio"] }, { models: [] }), true);
	// unlisted model with no audio -> no hydration
	assert.equal(modelShouldHydrate({ provider: "openrouter", id: "@preset/deep-seek-flash", input: ["text", "image"] }, cfg), false);
	// undefined model -> false
	assert.equal(modelShouldHydrate(undefined, cfg), false);
	// missing config file -> no models, no throw
	assert.deepEqual(loadConfig("/nonexistent/pi-audio-hydration.json"), { models: [], maxClipsPerRequest: 1 });
	// maxClipsPerRequest parsing
	{
		const dir = mkdtempSync(join(tmpdir(), "pi-audio-cfg-"));
		try {
			const f = join(dir, "cfg.json");
			writeFileSync(f, JSON.stringify({ models: ["m"], maxClipsPerRequest: 3 }));
			assert.equal(loadConfig(f).maxClipsPerRequest, 3);
			writeFileSync(f, JSON.stringify({ models: ["m"], maxClipsPerRequest: 0 }));
			assert.equal(loadConfig(f).maxClipsPerRequest, 1, "non-positive falls back to default");
			writeFileSync(f, JSON.stringify({ models: ["m"], maxClipsPerRequest: "2" }));
			assert.equal(loadConfig(f).maxClipsPerRequest, 1, "string rejected");
			writeFileSync(f, JSON.stringify({ models: ["m"] }));
			assert.equal(loadConfig(f).maxClipsPerRequest, 1, "omitted defaults to 1");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}
	console.log("ok: model gate + config");
}

// ---- handler wiring (ExtensionContext.model property) -------------------
{
	let handler: ((event: unknown, ctx: unknown) => Promise<unknown>) | undefined;
	extension({ on: (name: string, fn: never) => { if (name === "before_provider_request") handler = fn; } } as never);
	assert.ok(handler, "handler registered");

	// Gate closed: ctx has `model` (not getModel) and an unlisted model. Must not throw.
	const closed = await handler!({ type: "before_provider_request", payload: {} }, {
		model: { provider: "openrouter", id: "@preset/deep-seek-flash", input: ["text", "image"] },
	});
	assert.equal(closed, undefined);

	// Gate open: ctx.model is the listed model; a tiny WAV ref gets hydrated.
	const dir = mkdtempSync(join(tmpdir(), "pi-audio-test-"));
	try {
		const wav = join(dir, "clip.wav");
		writeFileSync(wav, Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4), Buffer.from("WAVEfmt "), Buffer.alloc(16)]));
		const payload = { model: "@preset/mimo-26-pro", messages: [{ role: "user", content: `hear <file path="${wav}" size="1" />` }] };
		const out = await handler!({ type: "before_provider_request", payload }, {
			model: { provider: "openrouter", id: "@preset/mimo-26-pro", input: ["text", "image"] },
		}) as typeof payload | undefined;
		assert.ok(out, "payload transformed");
		assert.ok(JSON.stringify(out).includes("input_audio"), "input_audio part present");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
	console.log("ok: handler uses ctx.model and hydrates registered models");
}

// ---- clip budget prefers the newest messages ----------------------------
{
	const fakeLoad = async (absPath: string) => ({
		type: "input_audio" as const,
		input_audio: { data: absPath, format: "mp3" },
	});
	const payload = {
		model: "@preset/mimo-26-pro",
		messages: [
			{ role: "user", content: `<file path="/a/one.mp3" size="1" />` },
			{ role: "user", content: `<file path="/a/two.mp3" size="1" />` },
			{ role: "user", content: `<file path="/a/three.mp3" size="1" />` },
			{ role: "user", content: `<file path="/a/four.mp3" size="1" />` },
			{ role: "user", content: `<file path="/a/five.mp3" size="1" />` },
		],
	};
	const out = (await transformChatPayload(payload, fakeLoad)) as typeof payload | undefined;
	assert.ok(out, "payload transformed");
	for (const i of [0, 1, 2, 3]) {
		assert.equal(JSON.stringify(out.messages[i]).includes("input_audio"), false, `older clip ${i} not hydrated (window 1)`);
	}
	assert.equal(JSON.stringify(out.messages[4]).includes("input_audio"), true, "newest clip hydrated");

	const wide = (await transformChatPayload(payload, fakeLoad, { maxClipsPerRequest: 4 })) as typeof payload | undefined;
	assert.ok(wide, "payload transformed (window 4)");
	assert.equal(JSON.stringify(wide.messages[0]).includes("input_audio"), false, "oldest clip skipped");
	for (const i of [1, 2, 3, 4]) {
		assert.equal(JSON.stringify(wide.messages[i]).includes("input_audio"), true, `clip ${i} hydrated (window 4)`);
	}
	console.log("ok: clip budget prefers newest messages");
}

// ---- system prompt guideline (before_agent_start) -----------------------
{
	const handlers: Record<string, (event: unknown, ctx: unknown) => unknown> = {};
	extension({ on: (name: string, fn: never) => { handlers[name] = fn; } } as never);
	const beforeStart = handlers["before_agent_start"] as ((event: unknown, ctx: unknown) => void) | undefined;
	assert.ok(beforeStart, "before_agent_start handler registered");

	const makeEvent = () => ({ systemPromptOptions: { promptGuidelines: ["existing rule"] } });

	// Listed model: guideline appended once.
	const listedCtx = { model: { provider: "openrouter", id: "@preset/mimo-26-pro", input: ["text", "image"] } };
	const ev1 = makeEvent();
	beforeStart!(ev1, listedCtx);
	assert.deepEqual(ev1.systemPromptOptions.promptGuidelines, ["existing rule", AUDIO_PROMPT_GUIDELINE]);
	// Idempotent if fired again on the same options.
	beforeStart!(ev1, listedCtx);
	assert.equal(ev1.systemPromptOptions.promptGuidelines.length, 2, "no duplicate guideline");

	// Unlisted model: untouched.
	const ev2 = makeEvent();
	beforeStart!(ev2, { model: { provider: "openrouter", id: "@preset/deep-seek-flash", input: ["text", "image"] } });
	assert.deepEqual(ev2.systemPromptOptions.promptGuidelines, ["existing rule"]);

	// Frozen custom-preamble path: pi copied the stock rules section into options.sections,
	// so the bullet has to land there too.
	const ev3 = { systemPromptOptions: { promptGuidelines: [], sections: { rules: "- Be concise in your responses" } } };
	beforeStart!(ev3, listedCtx);
	assert.ok(ev3.systemPromptOptions.sections.rules.includes(AUDIO_PROMPT_GUIDELINE), "rule appended to frozen rules section");
	assert.ok(ev3.systemPromptOptions.sections.rules.startsWith("- Be concise in your responses\n- "), "existing bullet preserved");
	const frozen = ev3.systemPromptOptions.sections.rules;
	beforeStart!(ev3, listedCtx);
	assert.equal(ev3.systemPromptOptions.sections.rules, frozen, "frozen rules not duplicated");

	// Malformed event/ctx: no throw.
	beforeStart!(undefined, listedCtx);
	beforeStart!({ systemPromptOptions: {} }, listedCtx);
	beforeStart!(makeEvent(), undefined);
	console.log("ok: system prompt audio guideline");
}

console.log("ALL TESTS PASSED");
