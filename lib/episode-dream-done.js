import { dueRawIdsForTurns } from './hippocampus.js';
import { reviewQueue, wfId } from './workflow.js';

/** The shown page, never caller-supplied references, determines the scope of a review. */
export function finishEpisodeDream(store, input) {
  const dreamId = wfId(input.dreamId);
  const requestId = wfId(input.requestId ?? `dream-done:${dreamId}`);
  if (typeof input.extracted !== 'boolean') throw new TypeError('extracted 需要明确填写 true 或 false');
  if (Object.keys(input).some(key => !['action', 'dreamId', 'requestId', 'extracted'].includes(key))) {
    throw new TypeError('dream_done 的回看范围由 dreamId 决定');
  }

  const result = store._transaction(() => {
    const prior = store.db.prepare('SELECT dream_id,json FROM dream_log WHERE request_id=?').get(requestId);
    if (prior) {
      const saved = JSON.parse(prior.json);
      if (prior.dream_id !== dreamId || saved.action !== 'dream_done' || saved.extracted !== input.extracted) {
        throw new Error('requestId 已用于不同的回看请求');
      }
      return { requestId, dreamId, extracted: saved.extracted, completed: saved.completed, duplicate: true };
    }
    const shown = store.db.prepare("SELECT * FROM dream_log WHERE dream_id=? AND json_extract(json,'$.action')='dream'").get(dreamId);
    if (!shown) throw new Error('找不到这次实际展示过的 dreamId');
    const done = store.db.prepare("SELECT request_id FROM dream_log WHERE dream_id=? AND json_extract(json,'$.action')='dream_done'").get(dreamId);
    if (done) throw new Error(`这次回看已完成，用原 requestId ${done.request_id} 重放`);

    let completed = 0;
    if (!input.extracted) {
      const { rounds } = JSON.parse(shown.json);
      const turnRefs = rounds.map(({ sessionId, turnId }) => ({ sessionId, turnId }));
      const shownIds = new Set(rounds.flatMap(round => round.rawIds));
      const due = dueRawIdsForTurns(store, reviewQueue, turnRefs, undefined, shownIds).flatMap(round => round.rawIds);
      for (let offset = 0; offset < due.length; offset += 20) {
        const partId = `episode-dream:${dreamId}:part${offset / 20 + 1}`;
        completed += store._commitDreamOmissions(partId, due.slice(offset, offset + 20)).completed;
      }
    }
    const receipt = { action: 'dream_done', extracted: input.extracted, completed };
    store.db.prepare('INSERT INTO dream_log(request_id,dream_id,episode_start_raw_id,from_round,to_round,at,json) VALUES(?,?,?,?,?,?,?)')
      .run(requestId, dreamId, shown.episode_start_raw_id, shown.from_round, shown.to_round, store.now(), JSON.stringify(receipt));
    return { requestId, dreamId, extracted: input.extracted, completed, duplicate: false };
  });
  if (result.completed) store._projectDecisions();
  return store._writeResult(result);
}
