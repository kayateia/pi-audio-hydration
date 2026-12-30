/**
 * pi-audio-hydration: let audio-capable models actually HEAR audio attachments.
 *
 * Pi sends audio uploads as `<file path="..." size="..." />` path references and its
 * provider serializers only speak text + image content, so audio never reaches the
 * model. Models like MiMo 2.6 Pro accept OpenAI-style `input_audio` content parts
 * natively. This extension hydrates audio file references into `input_audio` parts
 * right before the provider request goes out, using the documented
 * `before_provider_request` seam (see pi docs: extensions.md, custom-provider.md).
 *
 * Gate: only fires for models listed in ~/.pi/agent/pi-audio-hydration.json (see
 * loadConfig/modelShouldHydrate), or whose catalog input includes "audio".
 * Fail-open: any error leaves the payload untouched, so the model still sees the
 * ordinary file reference. Audio decoding needs ffmpeg (PATH, PI_AUDIO_FFMPEG, or
 * the ffmpeg-static npm dep); without it, .wav/.mp3 still pass through untouched.
 *
 * Built 2026-11-19.
 */

import { execFile, execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { appendFileSync, existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, resolve } from "node:path";
import { homedir, tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const execFileAsync = promisify(execFile);

/** Debug trace goes to /tmp/pi-audio-hydration.log only while this flag file exists. */
const DEBUG_FLAG = join(dirname(fileURLToPath(import.meta.url)), ".debug-log");
function debugLog(msg: string): void {
	try {
		if (existsSync(DEBUG_FLAG)) appendFileSync(join(tmpdir(), "pi-audio-hydration.log"), `${new Date().toISOString()} ${msg}\n`);
	} catch {
		// debugging must never break the request
	}
}

// ---- configuration -------------------------------------------------------

const AUDIO_EXT = new Set([
	".mp3", ".wav", ".flac", ".m4a", ".aac", ".ogg", ".oga", ".opus", ".aiff", ".aif", ".webm", ".wma",
]);
/** Max source file size we will read/transcode. */
const MAX_SOURCE_BYTES = 32 * 1024 * 1024;
/** WAV passthrough only when small enough; bigger WAVs are transcoded to mp3. */
const WAV_PASSTHROUGH_MAX_BYTES = 12 * 1024 * 1024;
/**
 * How many clips one request may carry as audio before we stop hydrating, default.
 * Kept small on purpose: prompt caches are prefix-based, so when the newest clip
 * pushes an older one out of the window, the message that changes is the one that
 * was un-hydrated. With a big window that edit lands near the start of the history
 * and busts a large cached prefix; with 1 it lands on the previous audio message
 * near the tail. Configurable via `maxClipsPerRequest` in the config file.
 */
const DEFAULT_MAX_CLIPS_PER_REQUEST = 1;
/** Bounded memo cache so turn replays do not re-transcode. */
const CACHE_MAX = 6;
const TRANSCODE_BITRATE = "160k";

// ---- per-model gate config ------------------------------------------------

/**
 * A small config file listing which models should be hydrated. Needed because pi's
 * models.json schema refuses `input: [..., "audio"]`, so the model catalog can't be
 * the (only) source of truth. Shape: `{ "models": ["provider/modelId", "modelId"] }`.
 * Absent or malformed file simply means "no models listed" (no hard failure).
 */
export function configPath(): string {
	return process.env.PI_AUDIO_HYDRATION_CONFIG
		?? join(homedir(), ".pi", "agent", "pi-audio-hydration.json");
}

export interface HydrationConfig {
	models: string[];
	/** How many audio clips one request may carry (newest first). */
	maxClipsPerRequest: number;
}

function parseMaxClips(value: unknown): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_MAX_CLIPS_PER_REQUEST;
	const n = Math.floor(value);
	return n >= 1 ? n : DEFAULT_MAX_CLIPS_PER_REQUEST;
}

export function loadConfig(path: string = configPath()): HydrationConfig {
	try {
		const raw = JSON.parse(readFileSync(path, "utf8"));
		const models = Array.isArray(raw?.models)
			? raw.models.filter((m: unknown): m is string => typeof m === "string" && m.length > 0)
			: [];
		return { models, maxClipsPerRequest: parseMaxClips(raw?.maxClipsPerRequest) };
	} catch {
		return { models: [], maxClipsPerRequest: DEFAULT_MAX_CLIPS_PER_REQUEST };
	}
}

/**
 * True when this model should be hydrated: either the catalog already declares
 * `audio` input, or the config file names it (as `provider/modelId` or bare `modelId`).
 */
export function modelShouldHydrate(
	model: { provider?: string; id?: string; input?: readonly string[] } | undefined,
	config: HydrationConfig = loadConfig(),
): boolean {
	if (!model) return false;
	if (Array.isArray(model.input) && model.input.includes("audio")) return true;
	const keys = [model.provider && model.id ? `${model.provider}/${model.id}` : null, model.id ?? null];
	return keys.some((k) => k !== null && config.models.includes(k));
}

// ---- audio sniffing ------------------------------------------------------

export type AudioFormat = "mp3" | "wav" | "other-audio";

/** Cheap magic-byte check: is this plausibly an audio file at all? */
export function sniffAudio(head: Buffer): AudioFormat | null {
	if (head.length >= 12 && head.subarray(0, 4).toString("latin1") === "RIFF"
		&& head.subarray(8, 12).toString("latin1") === "WAVE") return "wav";
	if (head.length >= 3 && head.subarray(0, 3).toString("latin1") === "ID3") return "mp3";
	if (head.length >= 2 && head[0] === 0xff && (head[1] & 0xe0) === 0xe0) return "mp3"; // MPEG frame sync
	if (head.length >= 4 && head.subarray(0, 4).toString("latin1") === "OggS") return "other-audio"; // ogg/opus/vorbis
	if (head.length >= 4 && head.subarray(0, 4).toString("latin1") === "fLaC") return "other-audio";
	if (head.length >= 4 && head.subarray(0, 4).toString("latin1") === "FORM") return "other-audio"; // aiff
	if (head.length >= 12 && head.subarray(4, 8).toString("latin1") === "ftyp") return "other-audio"; // mp4/m4a
	if (head.length >= 4 && head.readUInt32BE(0) === 0x1a45dfa3) return "other-audio"; // ebml/webm
	return null;
}

// ---- file reference matching --------------------------------------------

export interface FileRef {
	raw: string;
	path: string;
	start: number;
	end: number;
}

/** Find `<file path="..." ... />` references in a text chunk. */
export function matchFileRefs(text: string): FileRef[] {
	const out: FileRef[] = [];
	const re = /<file\s[^>]*?path="([^"]+)"[^>]*?\/>/g;
	let m: RegExpExecArray | null;
	while ((m = re.exec(text)) !== null) {
		out.push({ raw: m[0], path: m[1], start: m.index, end: m.index + m[0].length });
	}
	return out;
}

// ---- ffmpeg --------------------------------------------------------------

let ffmpegCache: string | null | undefined;

function resolveFfmpeg(): string | null {
	if (ffmpegCache !== undefined) return ffmpegCache;
	const candidates: string[] = [];
	if (process.env.PI_AUDIO_FFMPEG) candidates.push(process.env.PI_AUDIO_FFMPEG);
	try {
		const require2 = createRequire(import.meta.url);
		const fromDep = require2("ffmpeg-static");
		if (typeof fromDep === "string" && fromDep) candidates.push(fromDep);
	} catch {
		// ffmpeg-static not installed; fine
	}
	candidates.push("ffmpeg");
	for (const candidate of candidates) {
		try {
			execFileSync(candidate, ["-version"], { timeout: 5000, stdio: "ignore" });
			ffmpegCache = candidate;
			return candidate;
		} catch {
			// try next
		}
	}
	ffmpegCache = null;
	return null;
}

async function transcodeToMp3(src: string): Promise<Buffer> {
	const ffmpeg = resolveFfmpeg();
	if (!ffmpeg) throw new Error("no ffmpeg available for transcoding");
	const dst = join(tmpdir(), `pi-audio-hydrate-${Date.now()}-${Math.random().toString(36).slice(2)}.mp3`);
	try {
		await execFileAsync(ffmpeg, [
			"-hide_banner", "-loglevel", "error", "-y",
			"-i", src, "-vn", "-ac", "2", "-ar", "44100", "-b:a", TRANSCODE_BITRATE,
			dst,
		], { timeout: 60_000, maxBuffer: 8 * 1024 * 1024 });
		return readFileSync(dst);
	} finally {
		rmSync(dst, { force: true });
	}
}

// ---- hydration -----------------------------------------------------------

export interface AudioPart {
	type: "input_audio";
	input_audio: { data: string; format: string };
}

type TextPart = { type: "text"; text: string };
type WirePart = TextPart | AudioPart | Record<string, unknown>;

interface CacheEntry {
	mtimeMs: number;
	size: number;
	part: AudioPart;
}

const cache = new Map<string, CacheEntry>();

function cacheGet(key: string): AudioPart | null {
	const hit = cache.get(key);
	if (!hit) return null;
	const st = statSync(key);
	if (st.mtimeMs !== hit.mtimeMs || st.size !== hit.size) {
		cache.delete(key);
		return null;
	}
	return hit.part;
}

function cachePut(key: string, entry: CacheEntry): void {
	if (cache.size >= CACHE_MAX) {
		const oldest = cache.keys().next().value;
		if (oldest !== undefined) cache.delete(oldest);
	}
	cache.set(key, entry);
}

/**
 * Read an audio file and produce an `input_audio` wire part.
 * mp3 passes through, small wav passes through, everything else is transcoded to mp3.
 * Returns null when the file should not be hydrated (not audio, too big, unreadable).
 */
export async function loadAudioPart(absPath: string): Promise<AudioPart | null> {
	if (!isAbsolute(absPath) || !existsSync(absPath)) return null;
	const st = statSync(absPath);
	if (!st.isFile() || st.size === 0 || st.size > MAX_SOURCE_BYTES) return null;

	const head = readFileSync(absPath).subarray(0, 32);
	const sniffed = sniffAudio(head);
	if (!sniffed) return null;
	const ext = extname(absPath).toLowerCase();

	const cached = cacheGet(absPath);
	if (cached) return cached;

	let data: Buffer;
	let format: string;
	if (sniffed === "mp3" && ext === ".mp3") {
		data = readFileSync(absPath);
		format = "mp3";
	} else if (sniffed === "wav" && ext === ".wav" && st.size <= WAV_PASSTHROUGH_MAX_BYTES) {
		data = readFileSync(absPath);
		format = "wav";
	} else {
		try {
			data = await transcodeToMp3(absPath);
		} catch (err) {
			console.error("[pi-audio-hydration] transcode failed:", err);
			return null;
		}
		format = "mp3";
	}

	const part: AudioPart = {
		type: "input_audio",
		input_audio: { data: data.toString("base64"), format },
	};
	cachePut(absPath, { mtimeMs: st.mtimeMs, size: st.size, part });
	return part;
}

/** True when a file reference points at something we might hydrate. */
export function refLooksAudio(ref: FileRef): boolean {
	return AUDIO_EXT.has(extname(ref.path).toLowerCase());
}

interface Budget {
	clips: number;
	maxClips: number;
}

/**
 * Hydrate audio file refs inside one text chunk.
 * Returns the original string when nothing was hydrated, else a parts array with
 * `input_audio` parts in place of the refs and a small marker in the text.
 */
export async function hydrateTextChunk(
	text: string,
	budget: Budget,
	load: (absPath: string) => Promise<AudioPart | null>,
): Promise<string | WirePart[]> {
	const refs = matchFileRefs(text).filter(refLooksAudio);
	if (refs.length === 0) return text;

	// Prefer the newest refs in the chunk: the per-request clip budget must not be
	// permanently consumed by old clips earlier in the conversation history.
	const chosen: { ref: FileRef; part: AudioPart }[] = [];
	for (let i = refs.length - 1; i >= 0; i--) {
		if (budget.clips >= budget.maxClips) break;
		const ref = refs[i];
		let part: AudioPart | null = null;
		try {
			part = await load(ref.path);
		} catch {
			part = null;
		}
		if (!part) continue;
		chosen.push({ ref, part });
		budget.clips++;
	}
	if (chosen.length === 0) return text;
	chosen.sort((a, b) => a.ref.start - b.ref.start);

	const segments: WirePart[] = [];
	let cursor = 0;
	for (const { ref, part } of chosen) {
		const before = text.slice(cursor, ref.start);
		if (before) segments.push({ type: "text", text: before });
		segments.push(part);
		segments.push({ type: "text", text: `[attached as audio: ${basename(ref.path)}]` });
		cursor = ref.end;
	}
	const tail = text.slice(cursor);
	if (tail) segments.push({ type: "text", text: tail });
	// merge adjacent text segments for tidiness
	const merged: WirePart[] = [];
	for (const seg of segments) {
		const last = merged[merged.length - 1];
		if (seg.type === "text" && last && last.type === "text") {
			(last as TextPart).text += (seg as TextPart).text;
		} else {
			merged.push(seg);
		}
	}
	return merged;
}

/**
 * Transform an OpenAI-style chat completions payload in place-ish (returns a new
 * object when anything changed). Non-audio refs and non-user messages pass through.
 */
export interface TransformOptions {
	/** Max clips to hydrate in one request (newest first). Default 1. */
	maxClipsPerRequest?: number;
}

export async function transformChatPayload(
	payload: unknown,
	load: (absPath: string) => Promise<AudioPart | null> = loadAudioPart,
	options: TransformOptions = {},
): Promise<unknown | undefined> {
	if (!payload || typeof payload !== "object") return undefined;
	const p = payload as { messages?: unknown[]; model?: unknown };
	if (!Array.isArray(p.messages) || typeof p.model !== "string") return undefined;

	const budget: Budget = { clips: 0, maxClips: parseMaxClips(options.maxClipsPerRequest) };
	let changed = false;
	const messages: unknown[] = new Array(p.messages.length);

	// Walk messages newest first so the clip budget goes to the most recent audio.
	for (let idx = p.messages.length - 1; idx >= 0; idx--) {
		const msg = p.messages[idx];
		const m = msg as { role?: string; content?: unknown };
		if (!m || m.role !== "user" || typeof m.content === "undefined" || m.content === null) {
			messages[idx] = msg;
			continue;
		}
		if (typeof m.content === "string") {
			const next = await hydrateTextChunk(m.content, budget, load);
			if (typeof next === "string") {
				messages[idx] = msg;
			} else {
				changed = true;
				messages[idx] = { ...m, content: next };
			}
			continue;
		}
		if (Array.isArray(m.content)) {
			let msgChanged = false;
			const parts = m.content as WirePart[];
			const replaced: (WirePart[] | null)[] = new Array(parts.length).fill(null);
			for (let j = parts.length - 1; j >= 0; j--) {
				const rawPart = parts[j];
				if (rawPart && rawPart.type === "text" && typeof (rawPart as TextPart).text === "string") {
					const next = await hydrateTextChunk((rawPart as TextPart).text, budget, load);
					if (typeof next !== "string") {
						msgChanged = true;
						replaced[j] = next;
					}
				}
			}
			if (msgChanged) {
				changed = true;
				const out: WirePart[] = [];
				for (let j = 0; j < parts.length; j++) {
					const r = replaced[j];
					if (r) out.push(...r);
					else out.push(parts[j]);
				}
				messages[idx] = { ...m, content: out };
			} else {
				messages[idx] = msg;
			}
			continue;
		}
		messages[idx] = msg;
	}

	if (!changed) return undefined;
	return { ...p, messages };
}

/**
 * Appended to the system prompt's rules section for the models this extension hydrates.
 * MiMo (and possibly others) sometimes reasons "I'm a text model, I can't hear this"
 * even when the request carried a real input_audio part, then confabulates or refuses.
 * Stating plainly that audio is supported gives it the right prior.
 */
export const AUDIO_PROMPT_GUIDELINE =
	"Audio attachments are supported for this model: a plugin converts audio file references in user messages into real audio input, shown as `[attached as audio: filename]`. You can hear and analyze attached audio. Do not claim you are text-only or cannot process audio.";

type ModelLike = { provider?: string; id?: string; input?: readonly string[] };

/** ExtensionContext exposes `model` as a property; older builds had getModel(). */
function modelFromContext(ctx: unknown): ModelLike | undefined {
	const c = ctx as { model?: ModelLike; getModel?: () => ModelLike | undefined } | null | undefined;
	if (!c) return undefined;
	return typeof c.getModel === "function" ? c.getModel() : c.model;
}

// ---- extension entry -----------------------------------------------------

export default function (pi: ExtensionAPI) {
	pi.on("before_agent_start", (event, ctx) => {
		try {
			const model = modelFromContext(ctx);
			if (!modelShouldHydrate(model)) return;
			const options = (event as {
				systemPromptOptions?: {
					promptGuidelines?: unknown;
					sections?: Record<string, unknown>;
				};
			}).systemPromptOptions;
			if (!options) return;
			const guidelines = options.promptGuidelines;
			if (Array.isArray(guidelines) && !guidelines.includes(AUDIO_PROMPT_GUIDELINE)) {
				guidelines.push(AUDIO_PROMPT_GUIDELINE);
			}
			// A custom preamble (e.g. pi-friend-prompt) makes pi freeze the stock
			// `rules` section into options.sections before later extensions run, and
			// promptGuidelines stop being rendered. Append the bullet there as well.
			const sections = options.sections;
			if (sections && typeof sections.rules === "string" && !sections.rules.includes(AUDIO_PROMPT_GUIDELINE)) {
				sections.rules = `${sections.rules.replace(/\s*$/, "")}\n- ${AUDIO_PROMPT_GUIDELINE}`;
			}
			debugLog(`prompt guideline added model=${model?.provider}/${model?.id}`);
		} catch (err) {
			// Fail open: a prompt tweak must never break a run.
			debugLog(`prompt guideline error ${err instanceof Error ? err.message : String(err)}`);
		}
	});

	pi.on("before_provider_request", async (event, ctx) => {
		try {
			const model = modelFromContext(ctx);
			debugLog(`event model=${model?.provider}/${model?.id} input=${JSON.stringify(model?.input)} hydrate=${modelShouldHydrate(model)}`);
			if (process.env.PI_AUDIO_HYDRATION_DEBUG) {
				const p = event.payload as { model?: unknown; messages?: unknown } | null;
				console.error("[pi-audio-hydration] debug:", {
					model: model?.id, provider: model?.provider,
					payloadKeys: p && typeof p === "object" ? Object.keys(p) : typeof p,
					payloadModel: p?.model, hasMessages: Array.isArray(p?.messages),
				});
				const msgs = (p as { messages?: Array<{ role?: string; content?: unknown }> } | null)?.messages;
				if (Array.isArray(msgs)) {
					const lastUser = [...msgs].reverse().find((m) => m?.role === "user");
					const c = lastUser?.content;
					console.error("[pi-audio-hydration] debug last user content:",
						typeof c === "string" ? c.slice(-500) : JSON.stringify(c)?.slice(-700));
				}
			}
			const config = loadConfig();
			if (!modelShouldHydrate(model, config)) return;
			const next = await transformChatPayload(event.payload, loadAudioPart, {
				maxClipsPerRequest: config.maxClipsPerRequest,
			});
			debugLog(`transform ${next === undefined ? "no change" : "CHANGED"}`);
			if (process.env.PI_AUDIO_HYDRATION_DEBUG) {
				console.error("[pi-audio-hydration] debug transform:", next === undefined ? "no change" : `changed, has input_audio=${JSON.stringify(next).includes("input_audio")}`);
			}
			return next;
		} catch (err) {
			// Fail open: never break a request because hydration misbehaved.
			debugLog(`error ${err instanceof Error ? `${err.message}\n${err.stack}` : String(err)}`);
			console.error("[pi-audio-hydration] hydration failed:", err);
			return;
		}
	});
}
