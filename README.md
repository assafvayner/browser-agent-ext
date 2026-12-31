# Browser Agent Ext

[![License](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)

An open browser agent for Chrome: a Gemini/Claude-style assistant with real browser
control, powered by **open models** — Hugging Face Inference Providers, OpenRouter, or
any OpenAI-compatible API (Ollama, vLLM, llama.cpp, …). No closed-source model APIs
required. All state stays local; no server, no telemetry.

**Status: M0 (skeleton).** Streaming chat works; browser-control tools, the in-page
agent overlay, and MCP support land in M1+.

- Repository: https://github.com/assafvayner/browser-agent-ext
- Design: [`DESIGN.md`](DESIGN.md)
- Decision log: [`DECISIONS.md`](DECISIONS.md)
- HF OAuth setup: [`docs/hf-oauth-setup.md`](docs/hf-oauth-setup.md)

## Features (current)

- Side-panel chat UI (Svelte) with streaming responses.
- Providers: Hugging Face Inference Providers, OpenRouter, custom
  OpenAI-compatible endpoints (type the URL; e.g. `http://localhost:11434/v1`).
- Model picker driven by the live provider catalog; default = last-used model if
  still available, else first catalog model.
- "Sign in with Hugging Face" OAuth device flow (needs a client id — see
  `docs/hf-oauth-setup.md`) or paste an HF token.

## Development

```sh
pnpm install
pnpm dev          # watch mode; loads into Chrome via WXT
```

Then load the unpacked extension from `.output/chrome-mv3/` at
`chrome://extensions` (Load unpacked), or use `pnpm dev` with Chrome launch
configured in `wxt.config.ts`.

```sh
pnpm test         # vitest unit tests
pnpm build        # production build → .output/chrome-mv3
```

## Roadmap

M0 chat skeleton → M1 page eyes (snapshots, webfetch) → M2 hands (click/type tools,
target tabs, in-page overlay, E2E) → M3 vision + model UX → M4 MCP + polish →
M5 permissions v2 → M6 local/in-browser models. See `DESIGN.md` §11.

## License

Apache License 2.0 — see [LICENSE](LICENSE).