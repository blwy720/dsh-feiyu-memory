import { createHash } from 'node:crypto';
import { dueRawIdsForTurns, HIPPOCAMPUS_LIMITS } from './hippocampus.js';
import { assertSafeMemoryPayload } from './redaction.js';
import { reviewQueue, wfId } from './workflow.js';

export function validateReflectionNavigation(input) {
  const navigation = {};
  if (input.title !== undefined) {
    const title = typeof input.title === 'string' ? input.title.trim() : '';
    if (!title || title.length > HIPPOCAMPUS_LIMITS.titleChars || /[\u0000-\u001f\u007f\u2028\u2029]/u.test(title)) {
      throw new TypeError('DREAM_NOTE_TITLE');
    }
    assertSafeMemoryPayload(title);
    navigation.title = title;
  }
  if (input.revisesNoteSeq !== undefined) {
    if (!Number.isSafeInteger(input.revisesNoteSeq) || input.revisesNoteSeq < 1) throw new TypeError('DREAM_NOTE_REVISION');
    navigation.revisesNoteSeq = input.revisesNoteSeq;
  }
  return navigation;
}

// Resolve in the same write transaction as the append. A replay only resolves the
// immutable predecessor's title; that predecessor naturally stopped being current.
export function resolveReflectionNavigation(store, navigation, { replaying = false } = {}) {
  const seq = navigation.revisesNoteSeq;
  if (seq === undefined) return navigation;
  const parent = store.db.prepare(`SELECT json_extract(json,'$.title') AS title FROM episode_notes
    WHERE seq=? AND kind='reflection' AND json_extract(json,'$.nature')='recollection'`).get(seq);
  if (typeof parent?.title !== 'string' || !parent.title.trim()) throw new Error('DREAM_NOTE_REVISION');
  if (!replaying) {
    const stale = store.db.prepare(`SELECT 1 FROM episode_note_retractions WHERE note_seq=?
      UNION ALL SELECT 1 FROM episode_notes WHERE seq>? AND
        (json_extract(json,'$.movedFrom')=? OR json_extract(json,'$.revisesNoteSeq')=?) LIMIT 1`).get(seq, seq, seq, seq);
    if (stale) throw new Error('DREAM_NOTE_REVISION');
  }
  return validateReflectionNavigation({ title: navigation.title ?? parent.title, revisesNoteSeq: seq });
}

// Only an actually delivered page can anchor a dream reflection. Its text lives in
// episode_notes; the receipt stores just the pointer, and never completes a review.
export function writeDreamReflection(store, input) {
  const dreamId = wfId(input.dreamId);
  const rawId = input.rawId;
  if (typeof rawId !== 'string' || !rawId.length || rawId.length > 200 ||
      Object.keys(input).some(key => !['action', 'dreamId', 'rawId', 'text', 'requestId', 'title', 'revisesNoteSeq'].includes(key))) {
    throw new TypeError('DREAM_NOTE_ARGUMENTS');
  }
  const text = typeof input.text === 'string' ? input.text.trim() : '';
  if (!text || text.length > HIPPOCAMPUS_LIMITS.noteChars) throw new TypeError('DREAM_NOTE_ARGUMENTS');
  const navigation = validateReflectionNavigation(input);
  const requestKey = [dreamId, rawId];
  if (navigation.revisesNoteSeq !== undefined) requestKey.push(navigation.revisesNoteSeq);
  const requestId = input.requestId === undefined
    ? 'dream-note:' + createHash('sha256').update(JSON.stringify(requestKey)).digest('hex') : wfId(input.requestId);
  assertSafeMemoryPayload(text);
  return store._transaction(() => {
    const page = store.db.prepare("SELECT * FROM dream_log WHERE dream_id=? AND json_extract(json,'$.action')='dream'").get(dreamId);
    if (!page || !JSON.parse(page.json).rounds.some(round => round.rawIds.includes(rawId))) throw new Error('DREAM_NOTE_ANCHOR');
    const prior = store.db.prepare('SELECT seq,anchor_raw_id,kind,json FROM episode_notes WHERE request_id=?').get(requestId);
    if (prior && (prior.anchor_raw_id !== rawId || prior.kind !== 'reflection' ||
        JSON.parse(prior.json).revisesNoteSeq !== navigation.revisesNoteSeq)) throw new Error('DREAM_NOTE_CONFLICT: requestId');
    if (!prior) {
      if (store.db.prepare('SELECT 1 FROM dream_log WHERE request_id=?').get(requestId)) throw new Error('DREAM_NOTE_CONFLICT: requestId');
      const closed = store.db.prepare("SELECT 1 FROM dream_log WHERE dream_id=? AND json_extract(json,'$.action')='dream_done' AND json_extract(json,'$.extracted')=0").get(dreamId);
      if (closed) throw new Error('DREAM_NOTE_CLOSED');
      const author = store.db.prepare("SELECT json_extract(json,'$.role') AS role FROM raw WHERE id=? UNION ALL SELECT json_extract(json,'$.role') AS role FROM originals WHERE id=? LIMIT 1").get(rawId, rawId);
      if (!['user', 'assistant'].includes(author?.role)) throw new Error('DREAM_NOTE_ANCHOR');
    }
    const resolved = resolveReflectionNavigation(store, navigation, { replaying: Boolean(prior) });
    const payload = JSON.stringify({ text, nature: 'recollection', dreamId, dreamRawId: rawId, ...resolved });
    const receipt = { dreamId, anchorRawId: rawId, nature: 'recollection', ...resolved };
    if (prior) {
      if (prior.json !== payload) throw new Error('DREAM_NOTE_CONFLICT: requestId');
      return { committed: false, duplicate: true, ...receipt, noteSeq: prior.seq };
    }
    const at = store.now();
    const saved = store.db.prepare("INSERT INTO episode_notes(request_id,anchor_raw_id,kind,at,json) VALUES(?,?,'reflection',?,?)")
      .run(requestId, rawId, at, payload);
    const noteSeq = Number(saved.lastInsertRowid);
    store.db.prepare('INSERT INTO dream_log(request_id,dream_id,episode_start_raw_id,from_round,to_round,at,json) VALUES(?,?,?,?,?,?,?)')
      .run(requestId, dreamId, page.episode_start_raw_id, page.from_round, page.to_round, at, JSON.stringify({ action: 'dream_note', noteSeq }));
    return { committed: true, duplicate: false, ...receipt, noteSeq };
  });
}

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
      if (store.db.prepare("SELECT 1 FROM dream_log WHERE dream_id=? AND json_extract(json,'$.action')='dream_note' LIMIT 1").get(dreamId)) {
        throw new Error('DREAM_NOTE_KEEP_PENDING');
      }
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
