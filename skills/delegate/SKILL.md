---
name: delegate
description: "Hand work to other agents: Paseo agents, in-harness subagents, or CLI executors; pick tiers and effort. Use when the user says delegate, spawn/parallelize agents, hand this to Codex/Claude, or asks which model should do a task."
---

# Delegate

## Rules (durable)

1. **Parallel only with no shared files.** Lanes run in parallel only when no two touch the same file, none consumes another's output, and none needs a convention another establishes. Otherwise serialize.
2. **Pilot one, then fan out.** For N similar tasks, run one lane, review it fully, freeze it as the template, then fan out the rest.
3. **Helpers never commit or push.** Workers leave changes uncommitted; the orchestrator reviews, verifies, and lands.
4. **Reviewer tier ≥ worker tier.** Never let a weaker model sign off on a stronger model's diff.
5. **Cheapest model that fits.** Default for every helper (Paseo agent or subagent), unless the user names a model:

| Job | Model |
|---|---|
| Search, read, summarize, extract, explore | Haiku 5.5 |
| Scoped coding from a clear spec, standard review, routine research | Sonnet 5.5 |
| Design, security/adversarial review, messy debugging, planning, orchestration | Opus 5.5 high |

Before spawning, state the job type and the pick in one line. A helper that fails its job reruns one tier up. Reviews follow rule 4.

## How to delegate today

Prefer the first that fits:

- **Paseo agents** — when Paseo is available (`paseo` skill): `create_agent` for a new agent in a workspace, `send_agent_prompt` to continue it, `ask_agent` for a quick question. Best for long runs, other machines, or other providers. Read the `paseo` skill for exact usage.
- **In-harness subagents** — same session, shared tools/MCP: Claude Code `Agent` tool (`model: opus|sonnet|fable|haiku`; follow up with SendMessage); OMP `task` (per item `model: "anthropic/claude-opus-5-5:xhigh"`; follow up via `write agent://<id>`).
- **CLI executors** (`codex exec`, `grok -p`) — only when the above are unavailable or a flat-rate lane is explicitly wanted. Prompt from a file, redirect stdin, record the session id for resume. Old command reference: `skills-archive/delegate-to-other-agents/references/executors.md`.

Every handoff: goal, exact files/areas, non-goals, verification commands, and "leave changes uncommitted". Verify the diff yourself; worker claims are advisory.

## Model facts

Auto-maintained; edit only between the markers (see `UPDATING.md`).

<!-- model-facts:start -->
| Model | Role | Effort ceiling | Notes | Last verified |
|---|---|---|---|---|
| Claude Opus 5.6 (`opus`) | Default orchestrator; adversarial review, architecture, hardest work | `xhigh` | Beats Fable 5.2 on FrontierCode 2.0 (57.6% vs 50.2%) and Terminal-Bench 4.1 (73% vs 68%) at half the token price. Artificial Analysis coding score is flat from `low` to `max` (51-54%): raise effort for reasoning, not routine code. Needs Claude Code ≥ 2.1.354 and 30-day data retention. Safeguard flag re-runs on Opus 4.8 (cyber), Opus 5 (bio) or Opus 5.5 (cryptanalysis, LLM research). local: 1,545/1,614 ok, 57 cancelled, nearly all in parallel batches stopped together Dec 22 (14 of 15 `low` runs in one batch; cause unknown). | 2026-12-28 |
| Claude Fable 5.2 (`fable`) | Long-horizon work where Opus 5.6 at higher effort still falls short | `xhigh` | Try Opus 5.6 first: it leads on coding benchmarks at half the token price. Needs Claude Code ≥ 2.1.321 (5.1 by ID only). Safeguard flag re-runs on Opus 4.8 (cyber), Opus 5 (bio, LLM research) or Fable 5.1 (cryptanalysis): stop, keep that work in main session. `-p`/SDK runs can bill usage credits without asking. local: 79/79 ok (30 days). | 2026-12-28 |
| Claude Sonnet 5.6 (`sonnet`) | Default implementer from a clear spec; standard review | `high` | Half the token price of Opus 5.6; FrontierCode 2.0 52.1% vs 57.6%. Default effort is `medium` (~10% dearer than 5.5 at defaults); `low` is the cost saver. Long coding tasks can hit the output cap at `high`/`xhigh`. Needs Claude Code ≥ 2.1.354. Safeguard flag re-runs on Sonnet 5 (cyber, LLM research) or Sonnet 5.5 (bio, cryptanalysis). local: 70/71 ok (59/60 `high`, 11/11 `medium`). | 2026-12-28 |
| Claude Haiku 5.5 (`haiku`) | Narrow subagent: lookups, summaries, extraction, explore | `high` | Terminal-Bench 4.0 39% vs Sonnet 5.5 71%: never give it multi-step implement. `haiku` is still 4.5 on every provider except the Anthropic API. local: 35/35 ok (30 days). | 2026-12-28 |
| Claude Opus 5.5 (`claude-opus-5-5`) | Fallback when Opus 5.6 is unavailable (zero data retention, old Claude Code) | `xhigh` | Same price as 5.6 and behind it on all 11 launch-table benchmarks, but ahead on ProgramBench (91% vs 79%). Still the Claude Code default on Enterprise plans. `max` over-thinks to the output cap on trivial prompts. local: 1,536/1,549 ok (30 days). | 2026-12-28 |
| Claude Sonnet 5.5 (`claude-sonnet-5-5`) | Fallback when Sonnet 5.6 is unavailable | `high` | Same price as 5.6. Cyber flag re-runs on Sonnet 5; bio flag ends in refusal (no fallback). local: 226/231 ok (30 days). | 2026-12-28 |
| GPT-6.3 Astra (`gpt-6.3-astra`) | Escalation for hardest cross-service/multi-file work; audio/video review; 1.05M ctx API, 272K default in Codex | `high` | $8/$40 per 1M tokens, 4x Sol. Needs Codex CLI ≥ 0.177.3: older CLIs miss it in the catalog, fall back to a 258K window and loop on compaction. Codex CLI ≥ 0.178.0 makes it the default for new chats with no `model` set: pin `model` to keep Sol as executor. Persistent mode (∞) runs for hours and burns tokens: never in subagents. No Ultrafast mode. local: 38/40 ok; both fails at `high`, same minute (Dec 21); 20/20 ok at `low`. | 2026-12-28 |
| GPT-6.2 Sol (`gpt-6.2-sol`) | Default Codex executor; 1.05M ctx API, 500K default in Codex | `high` | $2/$10 per 1M tokens. Not for security review (tighter cyber safeguards). Hides blockers (missing file/tool) more than 6.1: demand a blockers line in its report. local: 1 run in 30 days (ok). | 2026-12-28 |
| GPT-6.2 Astra (`gpt-6.2-astra`) | Fallback when `gpt-6.3-astra` is unavailable (old Codex CLI) | `high` | 4x Sol token price; same blocker-hiding and cyber limits as 6.2 Sol. local: 25/30 ok; all 5 fails at `low` (4 in one minute Dec 10, 1 on Dec 11). | 2026-12-28 |
| GPT-6.1 Sol (`gpt-6.1-sol`) | Fallback when `gpt-6.2-sol` is unavailable; 500K default in Codex | `high` | Not for security review (safeguards). local: no runs in 30 days. | 2026-12-28 |
| GPT-6 Sol (`gpt-6-sol`) | — | — | Regression vs `gpt-6.1-sol`; never route to it. | 2026-10-05 |
| GPT-6 Luna (`gpt-6-luna`) | Cheap single-step lane; 272k ctx | `high` | OpenAI says start at `high`; no `ultra`. Leaves multi-step chains incomplete; `xhigh`/`max` can trip a Codex compaction loop. | 2026-12-28 |
| GPT-6 Astra (`gpt-6-astra`) | — | — | Superseded by `gpt-6.3-astra` / `gpt-6.2-astra`; never route to it. | 2026-12-28 |
| GPT-6.1 Terra (`gpt-6.1-terra`) | Screens/images, computer use, plain writing; 500K default in Codex | `high` | Not a coding lane: route code to `gpt-6.2-sol`. Needs Codex CLI ≥ 0.159.0. local: 30/31 ok (1 cancelled). | 2026-12-28 |
| Grok 4.7 (`grok-4.7`) | Overflow only | — | Slowest and costliest per task on long agentic work. local: 14/14 ok via Kiro, median 175s (8 review, 6 implement). | 2026-10-05 |

Safeguards apply to all Claude 5.x tiers; spawning a higher tier does not escape them.
<!-- model-facts:end -->

## Personal picks

Read `~/.agents/delegation-notes.md` if present; it overrides the defaults above for this user.

## Keeping this current

- After each delegated task settles, if `~/git/agent-home` exists, its stats hooks record an `agent_run` line (model, effort, job, outcome, duration — never task text) in `stats/<host>.jsonl`. Don't log manually unless asked.
- A weekly updater agent refreshes the model-facts block from those records plus provider release notes: follow `scripts/update-model-facts.md`. Details: `UPDATING.md`.
