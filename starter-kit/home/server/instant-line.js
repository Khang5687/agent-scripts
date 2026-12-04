/* The instant line: when the owner ticks a card done, deletes it, or moves it to another
   status or project, every agent linked to the card that is running right now gets one short line in
   its chat, sent like a Home note (steer: it joins the running turn, never stops it). Idle agents get
   nothing; they learn on the owner's next message (the board-changes hook).

   Linked = its project/task labels match the card, or its chat is in the card's Links block, before
   or after the change. Only the owner's writes count (the board, and the Paseo Tasks plugin's owner
   token); agent and voice-assistant tokens never do. A burst (a drag through several columns, a delete and
   its Undo) waits until the card has been still for WAIT_MS and sends only the net change, or
   nothing when the card is back where it was. */
import { STATUS_NAMES } from './data.js';
import { chatLinks } from './notes.js';

const WAIT_MS = 5000;

const name = s => STATUS_NAMES[s] || s;
// The parts of a card the line is about.
const same = (a, b) => a.status === b.status && a.project === b.project;

export class InstantLine {
  constructor({ agents, log, waitMs = WAIT_MS }) {
    Object.assign(this, { agents, log, waitMs });
    this.pending = new Map(); // task id -> {before, after, timer}
  }

  /* One write to a card. `before`/`after`: {task, project} (project = the project object, for the
     agents' labels), `after` null = deleted. Never throws and never waits: the save goes on. */
  changed(caller, before, after) {
    if (!caller?.owner) return;
    const id = (before || after)?.task.id;
    const p = this.pending.get(id);
    if (p) {
      // A card deleted and put back (Undo) arrives as a new card: `before` is null then.
      clearTimeout(p.timer);
      p.after = after;
    } else {
      if (!before || (after && same(after.task, before.task))) return;
      this.pending.set(id, { before, after });
    }
    const timer = setTimeout(() => this.flush(id).catch(e => this.log(`instant line: ${e?.message || e}`)), this.waitMs);
    timer.unref?.();
    this.pending.get(id).timer = timer;
  }

  /* The line for the net change, or null when there is none. */
  text(before, after) {
    const b = before.task;
    const card = `[Home] ${b.key} "${b.title}"`;
    if (!after) return `${card} was deleted by the owner; do not re-create it.`;
    const a = after.task;
    if (a.status === 'done' && b.status !== 'done') return `${card} was marked done by the owner.`;
    if (a.project !== b.project) {
      const from = before.project?.name || b.project;
      const to = after.project?.name || a.project;
      const status = a.status !== b.status ? ` (${name(b.status)} to ${name(a.status)})` : '';
      const key = a.key && a.key !== b.key ? ` Its key is now ${a.key}.` : '';
      return `${card} was moved from project ${from} to project ${to}${status} by the owner.${key}`;
    }
    if (a.status !== b.status) return `${card} was moved from ${name(b.status)} to ${name(a.status)} by the owner.`;
    return null;
  }

  /* {agentId: serverId} of the card's linked agents that are running now. */
  targets(before, after) {
    const ids = new Set();
    for (const s of [before, after]) {
      if (!s) continue;
      for (const a of this.agents.forTask(s.task, s.project)) ids.add(a.agentId);
      for (const c of chatLinks(s.task)) ids.add(c.agentId);
    }
    const out = {};
    for (const id of ids) {
      const serverId = this.agents.runningOn(id);
      if (serverId) out[id] = serverId;
    }
    return out;
  }

  async flush(id) {
    const p = this.pending.get(id);
    if (!p) return;
    this.pending.delete(id);
    const text = this.text(p.before, p.after);
    if (!text) return;
    const key = p.before.task.key;
    for (const [agentId, serverId] of Object.entries(this.targets(p.before, p.after))) {
      if (!this.agents.canSend(serverId)) {
        this.log(`instant line: ${key} to ${agentId.slice(0, 8)} skipped (no direct route to ${serverId})`);
        continue;
      }
      try {
        await this.agents.send(serverId, agentId, text);
        this.log(`instant line: ${key} sent to ${agentId.slice(0, 8)}`);
      } catch (e) {
        this.log(`instant line: ${key} to ${agentId.slice(0, 8)} failed: ${e?.message || e}`);
      }
    }
  }
}
