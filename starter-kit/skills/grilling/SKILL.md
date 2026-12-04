---
name: grilling
description: Grill the user relentlessly about a plan, decision, or idea. Use when the user wants to stress-test their thinking, or uses any 'grill' trigger phrases.
---

Interview the user relentlessly until you reach a shared understanding. Map this as a **design tree**: every decision branches into the decisions that hang off it.

Work the tree in **rounds**. The **frontier** is every decision whose prerequisites are already settled: the questions you can ask _now_ without guessing at answers you haven't heard yet. Ask the whole frontier in one round: number each question and give your recommended answer. Then wait for the user's answers before the next round.

Format a round like so:

```
❓ **Q1** - **<question title>**: <question body, might be multiple paragraphs, including multiple choices>

➡️ <your recommended answer>

---

❓ **Q2** - **<question title>**: <question body, might be multiple paragraphs, including multiple choices>

➡️ <your recommended answer>
```

Word each question so "yes" accepts your recommended answer. The ➡️ pick names exactly what it picks, in plain words, so it still makes sense read alone after compaction or in a new chat: never "page 3", "all four", "option b" or "the picks" without saying what they are.

When you retire, replace or fold a question you asked, start a line of that reply with `✖️ Qn → Qm: why` (folded into Qm) or `✖️ Qn: dropped, why`, so Paseo closes it; otherwise it stays open in the user's count and Needs you.

When a question you asked can't be answered yet (it waits on a draft, a fact or someone's reply), hold it: start a line of that reply with `⏸️ Qn Qm: why` (`⏸️ Q7 Q8: after the draft`). Held questions leave the user's count and Needs you; when the thing is ready, ask them again with ❓ and the same numbers.

When the user answers a question in words (no number, no "Qn yes"), close it in the reply that acts on it: start a line of that reply with `✅ Qn: answered, <their words>` (`✅ Q8 Q9: answered, ...` for several). Paseo closes the question only on that line, the user naming Qn, or "gwr" (go with recommended); saving the answer does not close it.

Each round the user answers reshapes the tree: settled decisions push the frontier outward and unblock questions that depended on them. Recompute the frontier and ask the next round. A question whose answer depends on another question still open in this round belongs to a _later_ round, not this one.

Finding _facts_ is your job, never the user's. When a frontier question needs a fact from the environment (filesystem, tools, etc.), dispatch a sub-agent with a fresh context window to find it; don't ask the user for anything you could look up yourself. Don't block on it: a running exploration is an unsettled prerequisite, so only the questions downstream of it wait for the sub-agent to report; ask the rest of the frontier now. The _decisions_ are the user's: put each to them and wait.

The session is done when the frontier is empty: every branch of the design tree visited, nothing left silently assumed. Do not act on it until the user confirms you have reached a shared understanding.
