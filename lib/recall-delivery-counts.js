import { createHash } from 'node:crypto';

// Keep only two human turns so reassembling or restarting the current turn can
// still report its predecessor. No message, reference or query enters the receipt.
export class RecallDeliveryCounts {
  constructor(store, sessionId) {
    this.store = store;
    this.key = 'recall-delivery-counts:' + createHash('sha256').update(sessionId).digest('hex');
    this.rows = this.read();
    this.humanTurns = this.rows.map(row => row.turn);
  }

  read() {
    try {
      const row = this.store.db.prepare('SELECT value FROM meta WHERE key=?').get(this.key);
      if (!row) return [];
      const values = JSON.parse(row.value);
      return values.filter(r => [r.turn, r.bodies, r.pointers, r.bridge].every(n => Number.isSafeInteger(n) && n >= 0)).slice(-2);
    } catch { return this.rows ?? []; }
  }

  previous(turn) {
    const preceding = this.humanTurns.findLast(number => number < turn);
    return this.rows.find(row => row.turn === preceding);
  }

  observeHuman(turn) {
    if (!Number.isSafeInteger(turn) || this.humanTurns.includes(turn)) return;
    this.humanTurns = [...this.humanTurns, turn].sort((a, b) => a - b).slice(-2);
  }

  has(turn) {
    return this.rows.some(row => row.turn === turn);
  }

  record(turn, counts) {
    if (!Number.isSafeInteger(turn) || !counts) return;
    const row = { turn, bodies: counts.bodies, pointers: counts.pointers, bridge: counts.bridge };
    const same = this.rows.find(r => r.turn === turn);
    if (same && same.bodies === row.bodies && same.pointers === row.pointers && same.bridge === row.bridge) return;
    const merge = rows => [...rows.filter(r => r.turn !== turn), row].sort((a, b) => a.turn - b.turn).slice(-2);
    try {
      this.store._transaction(() => {
        this.rows = merge(this.read());
        this.store.db.prepare('INSERT INTO meta (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
          .run(this.key, JSON.stringify(this.rows));
      });
    } catch { this.rows = merge(this.rows); }
  }
}
