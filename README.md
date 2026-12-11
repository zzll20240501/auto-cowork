# auto-cowork

[中文说明](README.zh-CN.md) ｜ English

A **second opinion for your agent**: the main agent drafts a solution on its own, a *different* model
reviews it **without seeing the draft**, and the main agent then adjudicates every point and delivers.

The point is not "ask one more model". The point is making review **auditable** — with gates,
state, deliverables, and a cost ledger.

- **Protocol spec** (decoupled from any implementation): [PROTOCOL.md](PROTOCOL.md) — read this one file to understand the design
- **Reference implementation**: `cowork.mjs` (single file, zero dependencies, Node ≥ 18)
- **Regression suite**: `selftest.mjs` (cross-platform, zero API cost)
- **DSH skill description**: `SKILL.md` (frontmatter + workflow for installing it as a DeepSeek Harness skill; ignore if you do not use DSH)
- **Author**: [AUTHORS.md](AUTHORS.md)

## Quick start (30 seconds)

```bash
export KIMI_API_KEY=sk-...            # or write it to ~/.dsh/secrets/kimi.key

# 1) See what the call would cost — no request is sent
node cowork.mjs --file pack.md --ask "review this evidence chain" --tier light \
  --session s.json --dry-run

# 2) Make the real call
node cowork.mjs --file pack.md --ask "review this evidence chain" --tier light \
  --session s.json --out memo.md

# 3) Run report (calls / tokens / spend)
node cowork.mjs --session-report s.json
```

## Cost scale

Measured, per call (CNY): short question ≈ 0.006; 1.3k-character pack at low reasoning effort ≈ 0.11;
large pack at default reasoning effort ≈ 0.6. When the token cap truncates the answer you **still pay**
(the worst case observed: 1.04 with empty output).

Three counter-intuitive facts:

1. **The output cap is a ceiling, not a purchase** — unused tokens are free; setting it too low only
   produces "cap hit + empty body + full charge".
2. **A timeout is paid waiting** — the model keeps reasoning and billing until the deadline, so raising
   the token cap is safer than raising the timeout.
3. **Reasoning effort is the biggest cost lever**, accounting for >95% of spend.

Details and measured anchors: [NOTES.md](NOTES.md) (Chinese, engineering notes).

## Swapping providers

Nothing is hard-wired: endpoint, model and price table are all replaceable.

```bash
node cowork.mjs --base-url https://api.deepseek.com/v1 --model deepseek-chat ...
```

After switching, the balance query degrades to "unsupported" instead of querying the wrong endpoint;
models without a registered price are reported as "unknown" rather than borrowing another vendor's rate.

## Design highlights (see PROTOCOL.md)

- **Information independence**: the first-round pack must not contain the main agent's conclusion;
  "no conflict found" means exactly that — it is not support.
- **Gates are evaluated over (event × ordered state × result)**, not by counting calls — any rule that
  says "in this order", "per kind", or "a failure still consumes the slot" breaks under naive counting.
- **Ledger before request**: an intent record is written before the request goes out, covering the
  crash window where money is spent but nothing is recorded.
- **Failures are dispatched by cause**: cap hit / timeout / server error / broken stream / not accepted
  each get their own handling rather than a shared "retry once".

## Known limits

Single machine, single directory; no cross-machine mutual exclusion; hard links cannot be identified
per path; the second model has **no retrieval**, so **factual questions are not outsourced to it**;
no incremental streaming to disk.

## License

**Apache License 2.0** — full text in [LICENSE](LICENSE).

Apache-2.0 rather than MIT because this repository contains **method-level protocol design** (gate
table, state machine, failure dispatch). Section 3 grants an explicit patent license, which is friendlier
to users; the cost is that redistributors must keep the copyright and change notices (Section 4).

Copyright 2026 Zhang Liang (张亮) · ORCID [0000-0003-4396-9199](https://orcid.org/0000-0003-4396-9199)

## Project status

This is the author's **personal, independent project**. It is not affiliated with, endorsed by, or
supported by any institution; the views expressed are the author's own. Copyright in the code and the
protocol is held by the author personally and licensed under Apache-2.0.
