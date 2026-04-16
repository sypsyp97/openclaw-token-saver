# Token Saver for OpenClaw

OpenClaw already has strong caching and compaction, but noisy tool loops still waste context when `exec`, `read`, or `web_fetch` dump huge blobs into the transcript. Token Saver targets that specific failure mode: it intercepts oversized tool results at persistence time, keeps a compact preview plus explicit partial-result hints in the transcript, spills the full payload into local artifact files, and later recalls only the most relevant summaries when a follow-up turn really needs them.

## Install in one line

```bash
openclaw plugins install token-saver --marketplace https://github.com/sypsyp97/openclaw-token-saver
```

This repository is also a remote OpenClaw marketplace, so the GitHub URL is enough. No dangerous-install flag is required.

## Scope of the public release

This public marketplace build ships the artifact spill + compact preview + prompt recall path only.

- it does not bundle RTK
- it does not enable RTK-backed command rewriting by default
- it stays installable through OpenClaw's normal safe-install path

That narrower scope is intentional. The RTK-assisted rewrite experiments existed in the internal version, but the public package keeps the safer, easier-to-audit core behavior.

## Give this repo to your OpenClaw

Paste this to your OpenClaw and let it do the install for you:

```text
Install the token-saver plugin from https://github.com/sypsyp97/openclaw-token-saver using:
openclaw plugins install token-saver --marketplace https://github.com/sypsyp97/openclaw-token-saver
Then verify it with `openclaw plugins inspect token-saver`.
```

## What it does

### 1. Spill oversized tool results into local artifacts

- targets `exec`, `read`, and `web_fetch`
- keeps small results inline
- stores oversized results as JSON artifacts on disk
- writes a searchable `index.jsonl`
- tracks savings in `stats.json`

### 2. Keep the transcript useful

Instead of dumping raw head and tail fragments, Token Saver writes a compact persisted preview with:

- artifact path
- summary text
- key lines
- partial-result warnings when a default `read` or `web_fetch` cap was auto-applied

### 3. Recall only what the next turn actually needs

On explicit follow-up requests like “show the error”, “give me the output”, or “open that file section”, the plugin searches same-session artifact metadata and injects a bounded recall block with the most relevant summaries.

## Installation modes

### Remote GitHub marketplace

```bash
openclaw plugins install token-saver --marketplace https://github.com/sypsyp97/openclaw-token-saver
```

### Local checkout

```bash
git clone https://github.com/sypsyp97/openclaw-token-saver.git
cd openclaw-token-saver
openclaw plugins install .
```

## Recommended config

```json5
{
  plugins: {
    entries: {
      "token-saver": {
        enabled: true,
        config: {
          enabled: true,
          defaultWebFetchChars: 12000,
          maxInlineChars: 12000,
          previewHeadChars: 1600,
          previewTailChars: 600,
          enablePromptRecall: true,
          recallLimit: 3,
          recallMinScore: 4,
          maxStoredArtifacts: 200,
          summaryLineBudget: 8,
          maxRecallChars: 5000
        }
      }
    }
  }
}
```

### Optional conservative read defaults

If you want the plugin to auto-cap bare `read` calls, turn this on explicitly:

```json5
{
  plugins: {
    entries: {
      "token-saver": {
        config: {
          autoLimitReadByDefault: true,
          defaultReadLimit: 400
        }
      }
    }
  }
}
```

The safer default is to leave `autoLimitReadByDefault` off and rely on artifact spill plus explicit follow-up reads.

## Files managed by the plugin

Inside `artifactDir` relative to the plugin root, Token Saver manages:

- one JSON payload per oversized tool result
- `index.jsonl` for searchable artifact metadata
- `stats.json` for savings counters

## Why this design

This plugin is deliberately narrow.

- It does not bypass the OpenClaw context engine.
- It does not hide that a tool result was partial.
- It does not silently invent missing lines beyond a cap.
- It does not auto-rehydrate huge blobs unless the follow-up request clearly asks for them.

That keeps the behavior legible, debuggable, and easy to remove.

## Develop locally

```bash
npm install
npm test
```

The test script runs:

- `node --check index.js`
- JSON manifest sanity checks
- `openclaw plugins marketplace list` smoke test when `openclaw` is available
- temp-home install + inspect smoke test when `openclaw` is available
- safe-install verification without `--dangerously-force-unsafe-install`

## Repository layout

```text
.
├── index.js
├── marketplace.json
├── openclaw.plugin.json
├── package.json
└── scripts/test.sh
```

## Credits

- Core inspiration for command-output compression experiments came from [RTK](https://github.com/rtk-ai/rtk), the CLI proxy by the `rtk-ai` team.
- Token Saver's public release focuses on OpenClaw-native artifact spill, transcript slimming, and prompt-time recall rather than bundling RTK itself.
- If you want RTK-style shell-output compression as well, install RTK separately and combine it with this plugin on your own machine.

## License

MIT
