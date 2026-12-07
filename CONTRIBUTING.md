# Contributing

Thanks for taking a look at Guide dog.

## Development

```sh
pnpm install
pnpm build        # strict TypeScript -> lib/
pnpm test         # build + node:test behaviour tests
npm pack --dry-run
```

Requirements: Node.js 24.9+ and pnpm 11.

`lib/` is committed so the repository can be installed directly from GitHub. Always run `pnpm build` before committing source changes; CI fails when `lib/` differs from a fresh build.

## Layout

| Path | Purpose |
|---|---|
| `src/index.ts` | The whole Host plugin: variant adapter, `llm/stream` bridge, config parsing |
| `lib/` | Committed TypeScript output (ESM, no runtime dependencies) |
| `cordis.patch.yml` | Bundle patch that inserts the `guidedog` row and its default config |
| `locale/` | Plugin Manager title/description (en, zh) |
| `test/` | Small fake-`LlmRuntime` harness plus behaviour tests |
| `icon.svg`, `assets/icon-512.png` | Plugin icon and marketplace tile |

## Design constraints

- **Never mutate a loop-built request.** Rebuild a fresh `GenerateOptions`, dispatch it through `llm.stream()`, and mark it in the `own` WeakSet so the waterfall passes it through on re-entry.
- **Fail open.** Any missing route, failed description, or cap breach must fall back to `next()`; the runtime then projects images to text placeholders.
- **No runtime dependencies.** DSH types are imported with `import type`; the emitted plugin imports nothing.
- **Only bridge positively text-only models.** A model with unknown modality is left alone.
- **Keep the variant catalog honest.** A variant declares `[text, image]` only so the client admits the attachment; the adapter delegates the real request back to the original provider.

## Pull requests

- Keep changes focused and describe the user-visible behaviour.
- Add or update a test for behaviour changes. The harness is in `test/bridge.test.js`.
- Update `CHANGELOG.md` for user-visible changes.
- If you change configuration keys or defaults, update `cordis.patch.yml`, both READMEs, and the config table.
