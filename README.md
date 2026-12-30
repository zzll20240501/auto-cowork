# auto-cowork

[中文说明](README.zh-CN.md) ｜ English

**One sentence, and your agent gets a second opinion.**

The main agent drafts a solution on its own. A *different* model reviews it **without seeing the draft**. The main agent then adjudicates every point and delivers.

The point is not "ask one more model". The point is making review **auditable** — with gates, state, deliverables and a ledger.

## What it runs on

| Environment | Supported | How |
|---|---|---|
| **DeepSeek Harness (DSH)** | ✅ primary target | install as a skill, then trigger with one sentence |
| Any other agent harness | ✅ | reimplement from `PROTOCOL.md`, or call `cowork.mjs` directly |
| Plain shell | ✅ | `cowork.mjs` is a single file, zero dependencies |
| Requirements | Node ≥ 18, one API key for the second model | No GPU, no build step, no package install |
| Out of scope | model hosting, retrieval, multi-machine coordination | see *Known limits* |

Nothing here is bound to a vendor: `providers.json` lists ten aliases (`kimi`, `gpt`, `claude`, `deepseek`, `qwen`, `glm`, `doubao`, `hunyuan`, `grok`, `gemini`) with each one's endpoint and where its key is read from. Only `kimi` is verified end-to-end by the author; the rest are registered from vendor docs and should be smoke-tested with a small `--max-spend` first.

**Default model:** `kimi-k3.2-flash` (since 2026-12-30; previously `kimi-k3.1-pro`). We have verified it is callable and passes the regression suite, but have **not** compared its review quality with k3.1-pro on the same questions. To go back: `--model kimi-k3.1-pro` (highest priority) or `KIMI_MODEL=kimi-k3.1-pro`.

## Install — let your agent do it

Paste this to your agent (any harness that can run shell commands):

> Install `https://github.com/zzll20240501/auto-cowork` as a DSH skill: clone it to `~/.dsh/skills/auto-cowork`,
> write my Kimi key to `~/.dsh/secrets/kimi.key` (mode 600), then run `node selftest.mjs` in that directory
> and confirm it reports `pass=126 fail=0`. Do not commit the key anywhere.

### Same thing by hand (DSH + Kimi)

```bash
# 1) install
git clone https://github.com/zzll20240501/auto-cowork.git ~/.dsh/skills/auto-cowork

# 2) give it the second model's key — this is the only secret involved
mkdir -p ~/.dsh/secrets
printf '%s' "$KIMI_API_KEY" > ~/.dsh/secrets/kimi.key && chmod 600 ~/.dsh/secrets/kimi.key

# 3) verify without spending anything
cd ~/.dsh/skills/auto-cowork && node selftest.mjs        # expect: pass=126 fail=0
```

The key is never stored in this repository and never appears in the pack. `cowork.mjs --list-providers` shows what is registered and where each key is looked up (`COWORK_KEY_<VENDOR>` env → `keyFile` → default path).

## Use it — you talk, you do not type flags

Once installed, invoke it by **saying so**. Every option is a phrase:

| You say | What happens |
|---|---|
| `开启kimi协作：<task>`<br>`启动kimi协作：…`<br>`开始kimi协同：…`<br>`调用kimi协同：…` | Chinese trigger → Chinese delivery |
| `start kimi cowork: <task>` | English trigger → English delivery, pack written in English |
| `调用自我协同：<task>`<br>`start self cowork: <task>` | Free mode: same model, fresh context, anonymised draft — no external call, no cost |

**Vendor word:** replace `kimi` with any registered alias — `gpt`, `deepseek`, `qwen`, `glm`, `doubao`, `hunyuan`, `grok`, `gemini`. The alias picks the endpoint and the key. (`claude` is registered but refused: the Anthropic Messages protocol is not OpenAI-compatible, so this engine cannot call it — `--list-providers` says so explicitly.)

**Verb:** 开启 / 启动 / 开始 / 调用 are interchangeable; 协作 and 协同 are interchangeable. English is case-, space- and full-width-colon-insensitive.

**Language:** follows the trigger. Chinese in → all Chinese out. English in → all English out (including the pack sent to the second model).

## If you do not use DSH

Nothing depends on it. `SKILL.md` is the workflow description, `PROTOCOL.md` is the vendor- and harness-agnostic spec you can reimplement, and `cowork.mjs` is a working reference implementation.

### The engine (for implementers)

```bash
# 1) What would this call cost? Prints an estimate, sends nothing.
node cowork.mjs --file pack.md --ask "review this evidence chain" --dry-run

# 2) Make the call. The state file is what makes the gates enforceable.
node cowork.mjs --file pack.md --ask "review this evidence chain" --session s.json --out memo.md

# 3) What did it actually cost?
node cowork.mjs --session-report s.json
```

Pack size picks the tier automatically (`light` / `normal` / `heavy`); oversized packs are refused rather than truncated. Run `node cowork.mjs --help` for the full flag list.

## Cost

We do not publish a price per call, because it would be wrong for most readers: it depends on your provider's unit prices, your reasoning-effort setting, and how big your pack is.

Measure your own instead — `--dry-run` prints the estimate for your exact call and sends nothing.

Three facts that hold regardless of vendor:

1. **The output cap is a ceiling, not a purchase** — unused tokens are not billed; a cap set too low only buys you "cap hit + empty body + full charge".
2. **A timeout is paid waiting** — the model keeps reasoning and billing until the deadline, so raising the cap is safer than raising the timeout.
3. **Reasoning effort is the biggest lever** — it dominates the bill; everything else is rounding.

## What is in here

| File | Role |
|---|---|
| [PROTOCOL.md](PROTOCOL.md) | The spec, decoupled from any implementation — read this one file to understand the design |
| `SKILL.md` | Skill entry point: triggers, workflow, gates, delivery format |
| `cowork.mjs` | Reference engine: single file, zero dependencies, Node ≥ 18 |
| `selftest.mjs` | Regression suite (126 assertions, zero API cost) + `mock-server.mjs` |
| `providers.json` / `prices.json` | Vendor registry (endpoints and key locations only — never keys) and price table |
| [AUTHORS.md](AUTHORS.md) | Author and citation |

## Known limits

Single machine, single directory — no cross-machine mutual exclusion. The second model has **no retrieval**, so **factual questions are not outsourced to it**; it reviews logic only. No incremental streaming to disk.

## License

**Apache License 2.0** — full text in [LICENSE](LICENSE). Apache-2.0 rather than MIT because this repository contains method-level protocol design (gate table, state machine, failure dispatch); Section 3 grants an explicit patent license.

Copyright 2026 Zhang Liang (张亮) · ORCID [0000-0003-4396-9199](https://orcid.org/0000-0003-4396-9199)

## Project status

This is the author's **personal, independent project**. It is not affiliated with, endorsed by, or supported by any institution; the views expressed are the author's own. Copyright in the code and the protocol is held by the author personally and licensed under Apache-2.0.
