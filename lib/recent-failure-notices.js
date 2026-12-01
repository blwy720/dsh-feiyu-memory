import { createHash } from 'node:crypto';

const messages = {
  history: count => `当前会话历史读取不完整（${count} 次），依赖这段历史的衔接已跳过。`,
  live_round: count => `本会话核验最近一轮的完成证据时有 ${count} 次失败，未核验的轮次未登记为已完成。`,
  legacy: (count, state) => count === state.legacyReadFailures
    ? `当前宿主有 ${count} 次未能读取旧会话记录，未核验的旧轮没有预注入。`
    : `本会话核验旧会话证据时有 ${count} 次失败，未核验的旧轮没有预注入。`,
  recent_select: (count, state) => state.bridgeUnreadable?.size
    ? `新会话首轮选取或读取衔接内容失败 ${count} 次，只展示能够核验的轮次。`
    : `新会话首轮选取或读取衔接内容失败 ${count} 次，该次预注入已跳过。`,
};

function receiptKey(sessionId) {
  return 'preinject-notices:' + createHash('sha256').update(sessionId).digest('hex');
}

export function pendingRecentFailureNotices(store, sessionId, state) {
  const pending = Object.entries(state.recentFailures).filter(([kind]) => !state.notifiedRecentFailures.has(kind));
  if (!pending.length) return [];
  // A resumed session may already have received these notices in an earlier process.
  try {
    const row = store.db.prepare('SELECT value FROM meta WHERE key = ?').get(receiptKey(sessionId));
    if (row) {
      const saved = JSON.parse(row.value);
      for (const kind of Object.keys(messages)) if (saved[kind] === true) state.notifiedRecentFailures.add(kind);
    }
  } catch { /* An unavailable receipt cannot prove delivery. */ }
  return pending.filter(([kind]) => !state.notifiedRecentFailures.has(kind))
    .map(([kind, count]) => [kind, messages[kind](count, state)]);
}

export function markRecentFailureNoticesDelivered(store, sessionId, state, kinds) {
  const newKinds = kinds.filter(kind => !state.notifiedRecentFailures.has(kind));
  if (!newKinds.length) return;
  for (const kind of newKinds) state.notifiedRecentFailures.add(kind);
  // Merge distinct deliveries atomically. Only four boolean flags can enter this session's row.
  const flags = Object.fromEntries(newKinds.map(kind => [kind, true]));
  try {
    store.db.prepare(`INSERT INTO meta (key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = json_patch(meta.value, excluded.value)`)
      .run(receiptKey(sessionId), JSON.stringify(flags));
  } catch { /* Keep delivery deduplicated for this run when the store cannot write. */ }
}
