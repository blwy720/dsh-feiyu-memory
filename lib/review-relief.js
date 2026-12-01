import { randomUUID } from 'node:crypto';
import { isSmalltalk } from './smalltalk.js';

export const DEFAULT_SMALLTALK_REPLY_MAX = 80;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

// These expressions only accept source-controlled SQL aliases, never user input.
export function isCitedSql(rawId) {
  return `EXISTS (SELECT 1 FROM evidence WHERE raw_id=${rawId}
    UNION ALL SELECT 1 FROM workflow_sources WHERE raw_id=${rawId})`;
}

export function currentExemptionSql(rawId) {
  return `(SELECT rx.action FROM review_exemptions rx WHERE rx.raw_id=${rawId} ORDER BY rx.seq DESC LIMIT 1)`;
}

export function visibleForReviewSql(rawId) {
  return `(COALESCE(${currentExemptionSql(rawId)},'restore') <> 'exempt' OR ${isCitedSql(rawId)})`;
}

export function initReviewRelief(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS review_exemptions (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, raw_id TEXT NOT NULL,
      reason TEXT NOT NULL CHECK(reason IN ('tool_output','smalltalk','archived_backlog')),
      action TEXT NOT NULL CHECK(action IN ('exempt','restore')),
      at TEXT NOT NULL, request_id TEXT NOT NULL, json TEXT NOT NULL,
      UNIQUE(request_id,raw_id,action)
    );
    CREATE INDEX IF NOT EXISTS review_exemptions_latest ON review_exemptions(raw_id,seq DESC);
    CREATE TRIGGER IF NOT EXISTS immutable_review_exemptions_replace BEFORE INSERT ON review_exemptions
      WHEN EXISTS(SELECT 1 FROM review_exemptions WHERE seq=NEW.seq)
        OR EXISTS(SELECT 1 FROM review_exemptions WHERE request_id=NEW.request_id AND raw_id=NEW.raw_id AND action=NEW.action)
      BEGIN SELECT RAISE(ABORT,'review exemptions are immutable'); END;
    CREATE TRIGGER IF NOT EXISTS immutable_review_exemptions_update BEFORE UPDATE ON review_exemptions
      BEGIN SELECT RAISE(ABORT,'review exemptions are immutable'); END;
    CREATE TRIGGER IF NOT EXISTS immutable_review_exemptions_delete BEFORE DELETE ON review_exemptions
      BEGIN SELECT RAISE(ABORT,'review exemptions are immutable'); END;
  `);
}

const STORED = `stored AS NOT MATERIALIZED (
  SELECT id,json FROM raw
  UNION ALL
  SELECT o.id,o.json FROM originals o WHERE NOT EXISTS (SELECT 1 FROM raw a WHERE a.id=o.id)
)`;
const UNREVIEWED = 'NOT EXISTS (SELECT 1 FROM self_review_completed c WHERE c.raw_id=r.id)';
const NEW_AUTOMATIC = `${UNREVIEWED} AND ${currentExemptionSql('r.id')} IS NULL AND NOT ${isCitedSql('r.id')}`;

function writeBatch(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    initReviewRelief(db);
    const append = db.prepare('INSERT INTO review_exemptions(raw_id,reason,action,at,request_id,json) VALUES(?,?,?,?,?,?)');
    const result = fn(record => append.run(record.rawId, record.reason, record.action, record.at, record.requestId, JSON.stringify(record)));
    db.exec('COMMIT');
    return result;
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function turnKey(row) {
  // A legacy original without turn metadata forms its own group.
  return JSON.stringify(row.sessionId && row.turnId ? [row.sessionId, row.turnId] : [row.rawId]);
}

function counts(rows) {
  return { rawCount: rows.length, turnCount: new Set(rows.map(turnKey)).size };
}

function cutoff(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)
      || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== value) {
    throw new TypeError('before must be a canonical UTC timestamp');
  }
  return value;
}

function archiveCandidates(db, before, hasLedger) {
  const current = hasLedger ? `AND COALESCE(${currentExemptionSql('r.id')},'restore') <> 'exempt'` : '';
  return db.prepare(`WITH ${STORED}
    SELECT r.id AS rawId,json_extract(r.json,'$.sessionId') AS sessionId,json_extract(r.json,'$.turnId') AS turnId
    FROM stored r WHERE json_extract(r.json,'$.recordedAt') < ?
    AND ${UNREVIEWED} ${current}`).all(before);
}

export function previewReviewArchive(db, before) {
  const hasLedger = Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='review_exemptions'").get());
  return counts(archiveCandidates(db, cutoff(before), hasLedger));
}

export function archiveReview(store, { before, requestId, restore = false } = {}) {
  if (requestId === undefined && !restore) requestId = randomUUID();
  if (typeof requestId !== 'string' || requestId.length > 200 || !/^[\p{L}\p{N}][\p{L}\p{N}._:@-]*$/u.test(requestId)) {
    throw new TypeError('Invalid archive requestId');
  }
  if (restore && before !== undefined) throw new TypeError('restore accepts requestId only');
  if (!restore) before = cutoff(before);
  const { db } = store;
  return writeBatch(db, append => {
    const previous = db.prepare('SELECT reason,json FROM review_exemptions WHERE request_id=? ORDER BY seq').all(requestId);
    if (previous.some(row => row.reason !== 'archived_backlog')) throw new Error('Archive requestId already used');
    const records = previous.map(row => JSON.parse(row.json));
    const originals = records.filter(row => row.action === 'exempt');
    if (restore && !originals.length) throw new Error('Unknown archive requestId');
    if (!restore && originals.length && originals[0].before !== before) throw new Error('Archive requestId has a different before');
    const action = restore ? 'restore' : 'exempt';
    const prior = records.filter(row => row.action === action);
    if (prior.length) return { requestId, ...counts(prior), duplicate: true };

    const rows = restore ? db.prepare(`SELECT x.json FROM review_exemptions x
      WHERE x.request_id=? AND x.action='exempt' AND x.seq=(
        SELECT latest.seq FROM review_exemptions latest WHERE latest.raw_id=x.raw_id ORDER BY latest.seq DESC LIMIT 1
      ) ORDER BY x.seq`).all(requestId).map(row => JSON.parse(row.json)) : archiveCandidates(db, before, true);
    const at = store.now();
    for (const row of rows) {
      append({ rawId: row.rawId, sessionId: row.sessionId, turnId: row.turnId,
        reason: 'archived_backlog', action, at, requestId, before: restore ? row.before : before });
    }
    return { requestId, ...counts(rows), duplicate: false };
  });
}

// SQLite narrows the scan to short, finished turns with pending uncited members before reading user text
// into JS. All the turn's users/replies contribute, including previously reviewed or cited members.
const SHORT_TURN_MEMBERS = `WITH ${STORED},
  members AS MATERIALIZED (
    SELECT r.id AS rawId,json_extract(r.json,'$.sessionId') AS sessionId,json_extract(r.json,'$.turnId') AS turnId,
      json_extract(r.json,'$.role') AS role,json_extract(r.json,'$.recordedAt') AS recordedAt,
      CASE WHEN json_extract(r.json,'$.role')='assistant' THEN length(json_extract(r.json,'$.text')) ELSE 0 END AS replyChars,
      CASE WHEN ${NEW_AUTOMATIC} THEN 1 ELSE 0 END AS pending
    FROM stored r WHERE json_extract(r.json,'$.turnId') IS NOT NULL
  ), short_turns AS (
    SELECT m.sessionId,m.turnId FROM members m WHERE m.sessionId IS NOT NULL GROUP BY m.sessionId,m.turnId
    HAVING MAX(m.pending)=1 AND SUM(m.role='user')>0 AND SUM(m.role='assistant')>0 AND SUM(m.replyChars)<=?
      AND (MAX(m.recordedAt)<=? OR MAX(m.recordedAt)<=(
        SELECT completed_at FROM completed_rounds c WHERE c.session_id=m.sessionId AND c.turn_id=m.turnId
      ))
      AND NOT EXISTS (SELECT 1 FROM completed_rounds c WHERE c.session_id=m.sessionId AND c.turn_id=m.turnId
        AND json_extract(c.json,'$.omittedNonText')=1)
      AND NOT EXISTS (SELECT 1 FROM completed_round_parts p WHERE p.session_id=m.sessionId AND p.turn_id=m.turnId
        AND NOT EXISTS (SELECT 1 FROM raw a WHERE a.id=p.raw_id)
        AND NOT EXISTS (SELECT 1 FROM originals o WHERE o.id=p.raw_id))
  )
  SELECT m.rawId,m.sessionId,m.turnId,m.pending,m.role,CASE WHEN m.role='user' THEN coalesce(
    (SELECT json_extract(a.json,'$.text') FROM raw a WHERE a.id=m.rawId),
    (SELECT json_extract(o.json,'$.text') FROM originals o WHERE o.id=m.rawId)
  ) END AS userText FROM short_turns q JOIN members m USING(sessionId,turnId) ORDER BY m.sessionId,m.turnId`;

export function applyAutomaticExemptions(store, { smalltalkReplyMax = DEFAULT_SMALLTALK_REPLY_MAX, activeTurnIds = new Map() } = {}) {
  if (store.reviewRelief !== true) return { toolOutput: 0, smalltalk: 0 };
  if (!Number.isSafeInteger(smalltalkReplyMax) || smalltalkReplyMax < 0) throw new TypeError('Invalid smalltalkReplyMax');
  if (!(activeTurnIds instanceof Map)) throw new TypeError('Invalid activeTurnIds');
  const { db } = store;
  return writeBatch(db, append => {
    const requestId = randomUUID();
    const at = store.now();
    const result = { toolOutput: 0, smalltalk: 0 };
    // Finish selecting IDs before appending to the same ledger used in the selection predicate.
    const tools = db.prepare(`WITH ${STORED} SELECT r.id FROM stored r
      WHERE json_extract(r.json,'$.role')='tool' AND ${NEW_AUTOMATIC}`).all();
    for (const row of tools) {
      append({ rawId: row.id, action: 'exempt', reason: 'tool_output', at, requestId });
    }
    result.toolOutput = tools.length;
    const oldThrough = new Date(Date.parse(at) - WEEK_MS).toISOString();
    const accepted = [];
    let group;
    for (const row of db.prepare(SHORT_TURN_MEMBERS).iterate(smalltalkReplyMax, oldThrough)) {
      if (activeTurnIds.get(row.sessionId) === row.turnId) continue;
      const key = turnKey(row);
      if (group?.key !== key) {
        if (group?.allSmalltalk) accepted.push(group.ids);
        group = { key, allSmalltalk: true, ids: [] };
      }
      if (row.role === 'user' && group.allSmalltalk) group.allSmalltalk = isSmalltalk(row.userText);
      if (row.pending) group.ids.push(row.rawId);
    }
    if (group?.allSmalltalk) accepted.push(group.ids);
    for (const ids of accepted) {
      for (const rawId of ids) append({ rawId, action: 'exempt', reason: 'smalltalk', at, requestId });
      result.smalltalk += ids.length;
    }
    return result;
  });
}
