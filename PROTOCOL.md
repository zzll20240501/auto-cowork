# Two-Call Review Protocol v0.1

> Status: draft (2026-12-10) ｜ Implementation-agnostic: this specification binds no model, harness or language
> Author: Zhang Liang (ORCID 0000-0003-4396-9199)
> Reference implementation: `cowork.mjs` (DSH skill `auto-cowork`)

## 0. What this specification solves

It lets a **paid, tool-less, text-only** second model perform an **independent review** of the main
agent's judgement — and makes it auditable whether that review actually happened.

It does **not** solve: retrieval, fact-checking, multi-turn dialogue, or multi-file engineering.
**The second model does not fetch data**; fetching is the main agent's job.

## 1. Roles

| Role | Responsibility | Prohibited |
|---|---|---|
| Main agent | fetch data, read files, draft, adjudicate, deliver | putting its conclusion into the first-round pack |
| Second model | read the pack only, return structured comments | retrieval, reading raw files, rewriting the whole text |
| State file | record call count / spend / first-pack hash; serve as gate and audit trail | storing payload text |

## 2. Activation

- One activation = one task = one state file = **at most 2 formal requests**.
- Started by an **explicit trigger phrase**; later turns MUST NOT auto-continue it; stop when the user says stop.
- Exit immediately after delivery: no persistent mode, no scheduled task, no background polling.

## 3. Information independence (the core of this protocol)

**Rule I1**: the first-round pack MUST NOT contain any conclusion or draft from the main agent.
- Rationale: the value of independent review lies in *not seeing the answer*. Once a draft is visible,
  the second model tends to rationalise rather than find faults.
- Violation smells: the pack contains "I think…", "draft below", or "please confirm my judgement".

**Rule I2**: "no conflict" means only that **no conflict was found**; it does **not** mean support.
Both sides may share the same blind spot.
- Therefore "agreement" MUST NOT be used to raise confidence.

**Rule I3**: everything the second model returns is an **unverified lead**; facts MUST be checked by
the main agent.

## 4. The pack

**Rule P1**: the pack has exactly four sections — objective, known background, constraints, and the
specific questions to check (3–5 closed questions).
**Rule P2**: the pack MUST state explicitly that this round has no retrieval ability and that tool calls
are forbidden; when no source exists, write "no source" or "model inference".
**Rule P3**: the pack has a hard size ceiling. Over the limit the implementation MUST **refuse to send**
rather than truncate — a truncated pack makes the model review the wrong object.
**Rule P4**: the pack structure SHOULD be machine-checkable (e.g. requiring a number of structural
markers), otherwise it drifts with use.

## 5. The two rounds

### Round one: independent analysis

- Fixed output sections: alternative paths / new information / counter-examples / hidden assumptions /
  items to verify / items that cannot be verified.
- Return only those sections; do not rewrite the full text, do not restate the background.

### Round two: targeted review (optional, at most once)

**Rule R1**: start it only when one of four conditions holds, and record in the state which one was hit:
1. a disagreement could overturn the core conclusion;
2. a verifiable, material counter-example appeared;
3. a key fact is still in conflict;
4. the premises differ and would materially change the plan.

**Rule R2**: the first-round pack MUST be preserved **verbatim**, with the disputed points appended at
the end (this also keeps the prefix cache warm).
**Rule R3**: review happens only once — **a failure also consumes the slot**, so repeated review cannot
burn budget.

## 6. State machine (an executable gate table)

The unit of decision is not "total calls" but **event type × ordered state × result**. Counting totals
alone always misses something.

| # | Condition | Decision | Rationale |
|---|---|---|---|
| G1 | state file corrupt / unreadable / schema version mismatch | refuse | a bad state must never be treated as a new state (silently resets the budget) |
| G2 | required field missing (e.g. the call log is not an array) | refuse | version match ≠ structurally trustworthy |
| G3 | lock held by a live process | refuse | concurrent writers overwrite each other's counters |
| G4 | lock holder PID no longer exists | reclaim, then continue | otherwise a dead process blocks forever |
| G5 | state file belongs to a different pack | refuse | counters cross-contaminate |
| G6 | this activation is already closed | refuse | delivered means finished |
| G7 | completed formal requests ≥ 2 | refuse | cost ceiling |
| G8 | cumulative attempts (including failures) ≥ 4 | refuse | prevents unbounded retry |
| G9 | accumulated estimated spend ≥ budget | refuse | hard budget |
| G10 | identical parameters (same pack / effort / budget) failed last time | refuse; except when **provably not executed** (HTTP 400/401/402/403/404) | a resend that may have executed means paying twice |
| G11 | round-two review lacks a trigger reason / changed the pack path / altered the first-pack prefix | refuse | breaks comparability and the cache |
| G12 | a review record precedes completion of the independent analysis (including a back-filled "independent analysis") | refuse | illegal ordering, invisible to type-only counting |
| G13 | a completion record already exists yet the second call is still marked "independent" | refuse | the second call must be a review |
| G14 | a record exists that was "sent but not recorded" | refuse; release only after human confirmation | local failure to record ≠ remote non-execution |

**Atomicity**: state writes use "temp file + rename", so a reader never sees a half-written JSON.
**Ledger first**: an intent record (`sending`) is written **before** the request goes out, then updated in
place to its terminal state. This is the only way to cover the "charged but not recorded" window.
**Closing**: on completing the second formal request, write `closed_at`; the file MUST NOT be reused.

## 7. Deliverables and acceptance

Four artefacts, which MUST all exist, be non-empty, and prove they belong to this round:

| Artefact | Content | Acceptance |
|---|---|---|
| `*.package.md` | the pack | non-empty, structural markers present |
| `*.memo.md` | the second model's verbatim answer | non-empty, all sections present |
| `*.diff.md` | difference list (agree / complementary / conflict / unevidenced criticism) | non-empty, **first line states the session** |
| `*.session.json` | state record | contains call log and spend |

**Rule D1**: review status is three-valued — reviewed / partially reviewed / not reviewed. Empty body,
truncation, or mid-way failure MUST be recorded as "not reviewed" and **MUST NOT be written as "the
other side had no comments"**.
**Rule D2**: the difference list MUST be written to disk. When it is missing the pipeline still completes
and the run report is still produced — that silent failure is more dangerous than a crash.
**Rule D3**: path conflicts MUST be pre-checked. If `--out` points at the input or the state file, the
answer overwrites the evidence and leaves no trace.

## 8. Cost and budget

**Rule C1**: the output cap is a **ceiling**, not a purchase — billing follows actual generation, unused
tokens are free. Size the cap for the worst case; a small cap only buys "cap hit → empty body → full charge".
**Rule C2**: a timeout is **paid waiting** — the model keeps reasoning and billing until the deadline.
Raising the cap takes priority over raising the timeout.
**Rule C3**: levers to cut cost, in order: reasoning effort > closed questions > prefix cache > pack size
> lowering max-tokens (**the last one is not a saving**).
**Rule C4**: report the **estimate** (tokens × unit price) at delivery and note that the settled charge
may lag; when the two disagree, the settled charge wins.

## 9. Failure semantics (dispatch by cause, not by symptom)

| cause | Meaning | Handling |
|---|---|---|
| `length` | cap hit, output truncated | raise the cap or lower effort |
| `timeout` | client-side timeout | raise the timeout or shrink the pack |
| `stream_error` | server reported an error inside the stream | do not touch cap/timeout; check service status |
| `incomplete` | stream ended before a finish reason | check network and endpoint first |
| `http_4xx` | not accepted (not billed) | may retry with changed parameters |
| `http_5xx` | may have executed | retry with different parameters; do not resend identically |
| `crashed_while_sending` | crashed between charge and record | human reconciles balance and output before release |

**Rule F1**: on truncation or interruption, preserve the generated text and mark it "partial output ·
incomplete" with a non-zero exit code — **recovering half of it MUST NOT be treated as success**.

## 10. Known limits (explicitly out of scope)

- Single machine, single directory; **no cross-machine mutual exclusion**. Non-cooperating writers or
  processes on another machine can bypass the lock.
- Hard links cannot be identified by path; a path blacklist is not a security boundary (credential
  protection belongs at the file-permission layer).
- The second model has no retrieval: **factual questions are not outsourced**; it reviews logic only.
- No incremental streaming to disk (on a mid-way crash the body exists only in memory).
- This protocol does not cover multi-task parallelism, multi-model voting, or long-document generation.

## 11. Minimal implementation-independent interface

Any implementation satisfying the following signature may replace the reference one:

```
run(packPath, sessionPath, opts{
  kind, trigger?, maxSpend?, effort?, maxTokens?, timeout?,
  baseUrl?, model?          // provider-agnostic: defaults are used only when omitted
}) -> { exitCode, memoPath, usage{in,out}, costEst }
```

- `kind`: `independent` | `review`
- Exit codes: 0 success / 2 argument or gate refusal / 3 no credentials / 4 API error or partial output
- The state file is the single source of truth; implementations MUST NOT keep a separate counter
- **Provider-agnostic**: changing the endpoint changes the vendor; when the endpoint has no balance API,
  balance fields are recorded as "unsupported" and MUST NOT be faked or borrowed from another endpoint

---

**License**: Apache-2.0 (including the patent grant; full text in `LICENSE`). © 2026 Zhang Liang (ORCID 0000-0003-4396-9199).
