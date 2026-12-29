# pi-audio-hydration

A Pi extension that lets audio-capable models (MiMo 2.6 Pro, anything whose `input`
includes `audio`) **hear** audio attachments instead of getting a `<file>` path
placeholder.

Pi sends audio uploads as `<file path="..." size="..." />` references and its provider
serializers only speak text + image content, so audio never reaches the model. This
extension hooks the documented `before_provider_request` event (see pi docs:
`extensions.md`, `custom-provider.md`), finds audio file references in the outgoing
payload, transcodes as needed, and injects OpenAI-style `input_audio` content parts
right before the request goes out. No patches to pi or pi-web-ui.

## Install

```bash
# from this repo (node_modules included after npm install)
ln -s ~/git/pi-audio-hydration ~/.pi/agent/extensions/pi-audio-hydration
# or copy the folder there. pi auto-discovers subdirectories with an index.ts.
```

Takes effect on the next session load (new conversation, or pi-web-ui restart).

Gate: only fires for models the config file enables, or whose `input` includes `"audio"`.

```json
{ "models": ["@preset/mimo-26-pro", "@preset/mimo-26-flash"] }
```

(lives at `~/.pi/agent/pi-audio-hydration.json`)

Entries match either `provider/modelId` or the bare `modelId`. The config path can be
overridden with `PI_AUDIO_HYDRATION_CONFIG`. A missing or malformed config just means
no models are listed (the `input: [..., "audio"]` check still applies; pi's models.json
schema currently rejects `audio`, so in practice the config is the way to enable it).

Fail-open: any error leaves the payload untouched, so the model just sees the ordinary
file reference.

## Behavior

- Matches `<file path="..." ... />` refs to audio files (mp3, wav, flac, m4a, ogg,
  opus, ...) with a magic-byte sniff as a sanity check.
- mp3 passes through; small wav passes through; everything else is transcoded to
  mp3 160k via `ffmpeg-static` (override binary with `PI_AUDIO_FFMPEG`).
- Caps: 32MB source, 4 clips per request, bounded transcode cache so turn replays
  are free.
- Replaces the file ref with `[attached as audio: name]` text so the model knows
  the sound arrived as sound.

## Test

```bash
npm install
node test.ts
```

## Debugging

- `touch .debug-log` in this repo: the extension appends one line per provider request
  to `/tmp/pi-audio-hydration.log` (model, gate verdict, transform result, errors).
  Remove the flag file to stop.
- `PI_AUDIO_HYDRATION_DEBUG=1 node scripts/sdk-listen-test.mjs [model] [file]` runs a
  fresh in-process session against the real SDK, prints the loaded extension list,
  gates, and what the model says it hears. Useful when the running server's extension
  set is stale (a reload is needed after code edits or installs).
- Note: an edited extension file is not picked up by a process that already imported
  it (module cache); reload the session or restart the server.

## Example config

`pi-audio-hydration.example.json` in this repo is the file to drop in at
`~/.pi/agent/pi-audio-hydration.json`.

## Story

Built 2026-11-19 during the "get audio to Lime" experiment. Context lives in the
Eyrie: `processes/audio-ingestion.md`.
