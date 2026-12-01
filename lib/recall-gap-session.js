import { redactText } from './redaction.js';

// Keep the current human turn and the six preceding ones. Scheduled turns and
// tool results never enter this window. Nothing here is written to the store.
export class RecallGapSession {
  turns = [];

  observe(turn, message) {
    if (turn == null) return;
    let current = this.turns.at(-1);
    if (current?.turn !== turn) {
      if (message.role !== 'user') return;
      current = { turn, messages: new Map(), terms: new Set() };
      this.turns.push(current);
      if (this.turns.length > 7) this.turns.shift();
      // The two oldest turns are only needed for the cooldown.
      this.turns.at(-6)?.messages.clear();
    }
    if (!current.messages.has(message.id)) {
      const text = (message.content ?? []).filter(part => part?.type === 'text' && typeof part.text === 'string')
        .map(part => redactText(part.text).text).join('\n');
      current.messages.set(message.id, text);
    }
  }

  recentText(turn) {
    return this.turns.filter(row => row.turn !== turn).slice(-4).map(row => [...row.messages.values()]);
  }

  cooldown(turn) {
    return new Set(this.turns.filter(row => row.turn !== turn).slice(-6).flatMap(row => [...row.terms]));
  }

  delivered(turn, term) {
    if (term && this.turns.at(-1)?.turn === turn) this.turns.at(-1).terms.add(term);
  }
}

// The host already scans event envelopes when resuming. It collects just the
// starts of the latest human turns so we only read their conversational text.
export function restoreGapWindow(window, session, starts, isHuman) {
  for (const start of starts) {
    for (let n = start.seq + 1; n < session.seq; n++) {
      const event = session.eventAt(n);
      if (!event || event.type === 'turn/start' || event.type === 'turn/end') break;
      if (event.surfaceOp !== 'append') continue;
      if (event.type === 'user/message' && isHuman(event.data)) window.observe(start.data.turn, event.data);
      if (event.type === 'assistant/message' && event.data?.turn === start.data.turn && event.data.message?.role === 'assistant') {
        window.observe(start.data.turn, event.data.message);
      }
    }
  }
}
