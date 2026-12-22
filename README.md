<div align="center">

<img src="icon.svg" width="96" alt="Guide dog logo">

# Guide dog

**A guide dog for text-only models in [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH) — and it tells you it did the seeing.**

[English](README.md) · [简体中文](README.zh.md)

[![npm](https://img.shields.io/npm/v/dsh-guidedog)](https://www.npmjs.com/package/dsh-guidedog)
[![license](https://img.shields.io/npm/l/dsh-guidedog)](LICENSE)
[![DSH](https://img.shields.io/badge/DSH-0.2.2--rc.5%2B-4f9cf9)](https://github.com/deepseek-ai/deepseek-harness)

</div>

## The problem

You love your text model — it is fast, cheap, and great at reasoning. Then you paste a screenshot and it goes blind: either the backend rejects the image outright, or the image quietly degrades into `[image omitted …]`. The usual answers are all compromises:

- **Switch models manually** for every image turn, then switch back.
- **Buy a multimodal subscription** you did not want.
- **Send your screenshots to someone else's cloud** vision service.

## What Guide dog does

Pick the **guide-dog variant** of your text model once, paste an image, and ask. An image-capable model describes each image first; the text model then answers from the descriptions. Every bridged answer opens with one honest line:

> 注：GLM-5.3 不支持图片，图片内容由 DeepSeek-V4.1-Flash 识别。

Then the answer continues as if nothing happened:

```
you paste an image + ask a question (the guide-dog variant stays selected)
        │
        ▼   llm/stream waterfall interception
┌──────────────────────────────────────────────┐
│ 1. selected model positively declares       │
│    text-only AND the request carries images │
│ 2. your image-capable model describes each  │
│    image first (your provider, your route)  │
│ 3. image blocks → [image description] text  │
│ 4. a disclosure note joins the system prompt│
│ 5. the rewritten request continues to your  │
│    selected model                           │
└──────────────────────────────────────────────┘
        │
        ▼
your text model answers using the descriptions — and says who saw what
```

- **No model switching per message.** Pick the guide-dog variant once; the picker remembers it, and later turns stay on it.
- **No extra service.** The vision route is *your* configured provider — a local proxy, a self-hosted endpoint, or any OpenAI-compatible backend. Images never go anywhere you did not already configure.
- **Honest by default.** The selected model is instructed to disclose the two-model split once per bridged answer (`disclose: true`). Silence is a config flip away, but the default is transparency — the answer never pretends the text model saw the picture itself.
- **The session log keeps your images.** Thumbnails, history, and attachments are untouched; only the wire request carries description text.
- **One description per image.** The same attachment is described once per vision route for the plugin's lifetime, even though it reappears in the conversation history on later turns.
- **Graceful degradation.** No image-capable model found, vision call failed, over the image cap — Guide dog falls back to DSH's built-in text-only projection. Nothing breaks.

## Why a model variant?

DSH clients reject image attachments for a model whose catalog entry declares text only, before a request ever reaches a plugin. Guide dog therefore registers a **variant provider** next to each provider that owns text-only models:

- The variant lists the same models, but declares `input: [text, image]`, so the client lets you paste an image.
- Selecting a model in the variant only changes which catalog entry the client uses; the request is delegated back to the original provider.
- The variant's model names carry the suffix **`（导盲犬）`**. In the model picker, choose e.g. `deepseek-flash（导盲犬）` instead of `deepseek-flash`.

This is the one-time step. The picker remembers the selection for the session.

## Requirements

1. **A text-only declaration for the models you want bridged.** Guide dog activates only for models the host *positively* declares text-only — unknown modality routes pass through untouched (the safe default). In your pi-ai provider config:

   ```yaml
   - id: my-text-model
     input: [text]
   ```

2. **At least one image-capable model** in any registered provider's catalog:

   ```yaml
   - id: my-vision-model
     input: [text, image]
   ```

   Leave `visionProvider`/`visionModel` empty and Guide dog auto-picks the first declared-image model, or pin the route explicitly.

3. **DSH 0.2.2-rc.5 or newer, up to and including 0.3.0** and **Node.js 24.9+**. Both kernel lines are built and tested: 0.3.0-rc.4 as the development baseline, 0.2.2-rc.5 for compatibility.

## Install

From the DSH **Plugins** page → **Add plugin**, enter `dsh-guidedog`; or use the CLI:

```sh
dsh plugin --profile <profile> add dsh-guidedog
```

Then restart the profile if your host asks you to.

## Configuration

Edit the `guidedog` row in your profile's `cordis.patch.yml`:

```yaml
- insert:
    - id: guidedog
      name: dsh-guidedog
      config:
        enabled: true
        visionProvider: ''
        visionModel: ''
        maxImages: 16
        concurrency: 4
        maxTokens: 4096
        disclose: true
```

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Master switch |
| `visionProvider` | *(auto)* | Provider route for the vision model |
| `visionModel` | *(auto)* | Image-capable model id; auto-picks the first declared-image model |
| `maxImages` | `16` | Image cap per request; above it the request falls back |
| `concurrency` | `4` | Parallel vision description calls |
| `maxTokens` | `4096` | maxTokens for one description call |
| `describePrompt` | built-in | Recognition prompt; `{index}`/`{total}` substituted per image |
| `disclose` | `true` | Bridged answers disclose who saw the images |
| `discloseTemplate` | built-in | Disclosure instruction; `{textModel}`/`{visionModel}`/`{visionProvider}` substituted |

The bundled defaults are Chinese because the plugin was written for a Chinese-first setup. Set `describePrompt` / `discloseTemplate` to English prompts if your model answers in English.

## Privacy, cost, and limits

- **Images are sent to the configured vision provider.** If that route is a third-party API, the image leaves your machine for that API. Guide dog adds no service of its own.
- **Vision calls are billable model calls.** Each unique image causes one description call to the vision route; the selected text model then receives text only. The description cache prevents repeated charges for the same attachment in later turns, but a plugin restart clears it.
- **Descriptions are best-effort.** OCR and UI details depend on the vision model. If a description fails, the whole request falls back to `[image omitted …]` placeholders rather than sending the image to the text model.
- **Bridging is conservative.** Only models with an explicit text-only declaration are bridged. A model with unknown modality is left alone.
- **Tool calls and history are preserved.** Only image blocks are replaced; the original transcript is not modified.

## How it works (for the curious)

Guide dog listens on the `llm/stream` waterfall — the official DSH extension point that wraps every streaming model call. Loop-built requests are deep-frozen by design (reconstructability from the session log), so the bridge never mutates anything: it reads the frozen request, builds a fresh copy with image blocks replaced by description text and the disclosure note appended to the system prompt, then re-dispatches through the public `LlmRuntime.stream()` entry — the documented short-circuit pattern. Re-issued requests are marked (WeakSet) and passed through on re-entry, so the waterfall never recurses. Vision calls inherit the original request's `AbortSignal` and session identity.

The variant adapter is a structural `LlmAdapter` implementation with no runtime dependency: all DSH types are imported with `import type` and erased at build time.

## Development

```sh
pnpm install
pnpm build                 # strict TypeScript, emits lib/
pnpm test                  # builds, then runs node:test
npm pack --dry-run         # inspect the published file list
```

`lib/` is committed so the repository is installable directly from GitHub. Run `pnpm build` before committing source changes; CI also verifies that the committed build matches `src/`.

## License

MIT © 2026 Li Xifan
