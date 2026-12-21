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
| Claude Fable 5.2 (`fable`) | Top tier: multi-day, research-grade, ambiguous work | `xhigh` | `high` matches Opus 5.5 `max` on FrontierCode at ~half cost; needs Claude Code ≥ 2.1.321 (5.1 by ID only). Safeguard flag re-runs on Opus 5 (bio) / Opus 4.8 (cyber) and the session stays there: stop, keep that work in main session. `-p`/SDK runs bill usage credits without asking. local: 53/53 ok (30 days). | 2026-12-21 |
| Claude Opus 5.5 (`opus`) | Default orchestrator; adversarial review, architecture | `xhigh` | `max` over-thinks to the output cap on trivial prompts. Safeguard flag re-runs on Opus 5 (bio) / Opus 4.8 (cyber). local: 1,851/1,870 ok (30 days). | 2026-12-21 |
| Claude Sonnet 5.5 (`sonnet`) | Near-Opus implementer; standard review | `high` | Edges Opus 5.5 on Vals Index (69.5% vs 68.7%) at ~2/3 cost; strong design/taste. Cyber flag re-runs on Sonnet 5; bio flag ends in refusal (no fallback). local: 333/338 ok (30 days). | 2026-12-21 |
| Claude Haiku 5.5 (`haiku`) | Narrow subagent: lookups, summaries, extraction, explore | `high` | Terminal-Bench 4.0 39% vs Sonnet 5.5 71%: never give it multi-step implement. `haiku` is still 4.5 on every provider except the Anthropic API. local: 46/46 ok (30 days). | 2026-12-21 |
| GPT-6.3 Astra (`gpt-6.3-astra`) | Escalation for hardest cross-service/multi-file work; audio/video review; 1.05M ctx API | `high` | Same token price as 6.2 Astra ($8/$40). Needs Codex CLI ≥ 0.177.3: older CLIs miss it in the catalog, fall back to a 258K window and loop on compaction. Codex CLI ≥ 0.178.0 makes it the default for new chats with no `model` set: pin `model` to keep Sol as executor. Persistent mode (∞) runs for hours and burns tokens: never in subagents. No Pro/Ultrafast mode. local: 25/25 ok (18 at `low`). | 2026-12-21 |
| GPT-6.2 Sol (`gpt-6.2-sol`) | Default Codex executor; 1M ctx API, 500K default in Codex | `high` | Not for security review (tighter cyber safeguards). Hides blockers (missing file/tool) more than 6.1: demand a blockers line in its report. local: 18/21 ok; all 3 fails at `high` (Nov 21-22). | 2026-12-21 |
| GPT-6.2 Astra (`gpt-6.2-astra`) | Fallback when `gpt-6.3-astra` is unavailable (old Codex CLI) | `high` | 4x Sol token price; same blocker-hiding and cyber limits as 6.2 Sol. local: 42/50 ok; all 8 fails at `low` (Nov 24-25, Dec 10-11); 5/5 ok at `medium`+. | 2026-12-21 |
| GPT-6.1 Sol (`gpt-6.1-sol`) | Fallback when `gpt-6.2-sol` is unavailable; 1M ctx API, 500K default in Codex | `high` | Not for security review (safeguards). local: 1 run in 30 days (ok). | 2026-12-21 |
| GPT-6 Sol (`gpt-6-sol`) | — | — | Regression vs `gpt-6.1-sol`; never route to it. | 2026-10-05 |
| GPT-6 Luna (`gpt-6-luna`) | Cheap single-step lane; 272k ctx | `medium` | Leaves multi-step chains incomplete; `xhigh`/`max` can trip a Codex compaction loop. | 2026-10-05 |
| GPT-6 Astra (`gpt-6-astra`) | — | — | Superseded by `gpt-6.3-astra` / `gpt-6.2-astra`; never route to it. | 2026-12-21 |
| GPT-6.1 Terra (`gpt-6.1-terra`) | Screens/images, computer use, plain writing; 1M ctx | `high` | Not a coding lane: route code to `gpt-6.2-sol`. Needs Codex CLI ≥ 0.159.0. local: 30/31 ok (1 cancelled). | 2026-12-21 |
| Grok 4.7 (`grok-4.7`) | Overflow only | — | Slowest and costliest per task on long agentic work. local: 14/14 ok via Kiro, median 175s (8 review, 6 implement). | 2026-10-05 |

Safeguards apply to all Claude 5.x tiers; spawning a higher tier does not escape them.
<!-- model-facts:end -->

## Personal picks

Read `~/.agents/delegation-notes.md` if present; it overrides the defaults above for this user.

## Keeping this current

- After each delegated task settles, if `~/git/agent-home` exists, its stats hooks record an `agent_run` line (model, effort, job, outcome, duration — never task text) in `stats/<host>.jsonl`. Don't log manually unless asked.
- A weekly updater agent refreshes the model-facts block from those records plus provider release notes: follow `scripts/update-model-facts.md`. Details: `UPDATING.md`.
