# pi-audio-hydration

A Pi extension that lets audio-capable models **hear** audio attachments instead of
getting a `<file>` path placeholder.

Pi sends audio uploads as `<file path="..." size="..." />` references and its provider
serializers only speak text + image content, so audio never reaches the model. This
extension hooks the documented `before_provider_request` event, finds audio file
references in the outgoing OpenAI-completions payload, transcodes as needed, and
injects OpenAI-style `input_audio` content parts right before the request goes out.
No patches to pi or pi-web-ui.

## Requirements

- Node >= 22.19 (pi runs on it; `node test.ts` uses native TypeScript type stripping)
- `ffmpeg` is only needed for transcoding: the `ffmpeg-static` dependency supplies one,
  or set `PI_AUDIO_FFMPEG` to a binary on PATH. mp3 and small wav pass through
  without it.
- An audio-capable model behind an OpenAI-completions-compatible API (e.g.
  Xiaomi MiMo 2.6 Pro on OpenRouter).

## Install

```bash
npm install
pi install /path/to/pi-audio-hydration
```

(or `pi install git:github.com/<you>/pi-audio-hydration` once published). For local
development, `pi install` with a directory path is picked up from `settings.json`
`packages`; a symlink in `~/.pi/agent/extensions/pi-audio-hydration` also works, since
pi discovers `index.ts` subdirectories there.

Takes effect on the next session load (new conversation, or a reload/restart of the
pi-web-ui server).

## Configuration (which models get hydrated)

This extension needs a small config file, because pi's `models.json` schema currently
only accepts `input: ["text", "image"]` (no `"audio"`), so the catalog can't be the
source of truth. Put this at `~/.pi/agent/pi-audio-hydration.json`:

```json
{
  "models": ["@preset/mimo-26-pro", "@preset/mimo-26-flash"],
  "maxClipsPerRequest": 1
}
```

- Entries match either `provider/modelId` or the bare `modelId`.
- `maxClipsPerRequest` (optional, default `1`): how many audio clips a single
  request may carry, counted newest-first over the conversation. Why the default
  is 1: prompt caches are prefix-based, and when the window is full a new clip
  pushes the oldest hydrated message back to plain text. That edit invalidates
  the cached prefix from that message onward. With a window of 1 the edit lands
  on the previous audio message near the end of the history (a small cache miss);
  with a larger window it lands deeper in history and re-reads more of the
  conversation at full price. It also keeps the base64 audio in the request
  small. Raise it if you want the model to keep several recent clips audible.
- `PI_AUDIO_HYDRATION_CONFIG` overrides the config path.
- A missing or malformed config just means no models are listed (it never throws).
- Models that do declare `"audio"` in their catalog `input` are hydrated regardless,
  so this gate can eventually go away once pi's schema accepts it.

`pi-audio-hydration.example.json` in this repo is the file to drop in.

Fail-open: any error leaves the payload untouched, so the model just sees the ordinary
file reference.

## Behavior

- Matches `<file path="..." ... />` refs to audio files (mp3, wav, flac, m4a, ogg,
  opus, ...) with a magic-byte sniff as a sanity check.
- mp3 passes through; small wav passes through; everything else is transcoded to
  mp3 160k via `ffmpeg-static` (override binary with `PI_AUDIO_FFMPEG`).
- Caps: 32MB source, `maxClipsPerRequest` clips per request (default 1, newest
  first), bounded transcode cache so turn replays are free.
- Replaces the file ref with `[attached as audio: name]` text so the model knows the
  sound arrived as sound.
- Adds one line to the system prompt's `<rules>` section for hydrated models: audio
  attachments are converted to real audio input and the model can hear them. This is
  a nudge against models (MiMo 2.6 Pro in particular) that sometimes reason "I'm a
  text model, I can't hear this" even when the request carried `input_audio`, and
  then refuse or invent a description.

## Limitations / notes

- Only rewrites OpenAI chat-completions payloads (`{ model, messages: [...] }` with
  string or text-part content), which is what Pi's OpenRouter provider sends.
- Whether a model actually *hears* the `input_audio` part is up to the model and its
  upstream provider. In testing on MiMo 2.6 Pro, the same payload was described
  correctly on most attempts and occasionally answered "no sound" — treat that as
  provider/model variability, not a hydration failure (use the debug trace below to
  confirm the part was sent).
- Re-importing an edited extension needs a session reload or server restart; a
  process that already imported the module keeps the old code.

## Test

```bash
npm install
node test.ts
```

`test.opus` in the repo root (gitignored; any .opus clip works) enables the extra
real-clip transcode and end-to-end transform tests; without it they are skipped.

For an end-to-end listen check through the real SDK (fresh in-process session, no
server involved):

```bash
PI_SDK_PATH=/path/to/pi-coding-agent/dist/index.js \
  node scripts/sdk-listen-test.mjs [modelId] [audioFile]
```

Defaults to `@preset/mimo-26-pro` and `test.opus`; prints the loaded extension list,
then what the model says it hears.

## Debugging

- `touch .debug-log` in this repo: the extension appends one line per provider request
  to `/tmp/pi-audio-hydration.log` (model, gate verdict, transform result, errors).
  Remove the flag file to stop.
- `PI_AUDIO_HYDRATION_DEBUG=1` on the SDK harness prints the outgoing payload shape
  (input_audio present or not) and writes the last request body to
  `/tmp/hydration-request.json`.

## Story

Built 2026-11-19 to get audio from a Pi conversation into a model that can actually
hear it. Verification used a short voice memo and then a lyricless instrumental, with
a no-audio control run that correctly reported hearing nothing.
