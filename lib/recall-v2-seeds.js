import { recallRecordBody, revision } from './recall.js';

const indexes = new WeakMap();

// Iterate code points so a supplementary-plane Han character is still one unigram.
export function* seedTokens(text) {
  const normalized = text.normalize('NFKC').toLowerCase();
  for (const [run] of normalized.matchAll(/[a-z0-9]+|\p{Script=Han}+/gu)) {
    if (/^[a-z0-9]/u.test(run)) {
      yield run;
      continue;
    }
    let previous = '';
    for (const character of run) {
      yield character;
      if (previous) yield previous + character;
      previous = character;
    }
  }
}

function addMember(index, key, record, text) {
  let document = index.documents.get(key);
  if (!document) {
    document = { members: [] };
    index.documents.set(key, document);
  }
  const counts = new Map();
  let length = 0;
  for (const token of (index.tokenize ?? seedTokens)(text)) {
    counts.set(token, (counts.get(token) ?? 0) + 1);
    length++;
  }
  for (const token of counts.keys()) {
    if (!index.postings.has(token)) index.postings.set(token, new Set());
    index.postings.get(token).add(document);
  }
  document.members.push({ record, counts, length });
  index.totalLength += length;
}

function addOriginal(index, raw) {
  if ((raw.role !== 'user' && raw.role !== 'assistant') || index.rawIds.has(raw.id)) return;
  index.rawIds.add(raw.id);
  const record = { ...raw, kind: 'raw', pool: 'a1' };
  const hasTurn = raw.sessionId != null && raw.sessionId !== '' && raw.turnId != null && raw.turnId !== '';
  const key = hasTurn ? JSON.stringify(['turn', raw.sessionId, String(raw.turnId)]) : JSON.stringify(['raw', raw.id]);
  index.raws.push(record);
  addMember(index, key, record, record.text ?? '');
}

export function getSeedIndex(store) {
  const mark = revision(store);
  const rawState = store.db?.prepare('SELECT count(*) AS n, max(rowid) AS last FROM raw').get();
  const cached = indexes.get(store);
  if (cached && cached.mark === mark) {
    if (rawState.n === cached.rawState.n && rawState.last === cached.rawState.last) return cached;
    if (rawState.n > cached.rawState.n) {
      const additions = store.db.prepare('SELECT json FROM raw WHERE rowid > ? ORDER BY rowid').all(cached.rawState.last ?? 0);
      if (cached.rawState.n + additions.length === rawState.n) {
        const index = { ...cached, rawState };
        for (const row of additions) addOriginal(index, JSON.parse(row.json));
        indexes.set(store, index);
        return index;
      }
    }
  }
  const entries = store.listEntries({ includeHistory: false });
  const index = { mark, rawState, entries, raws: [], rawIds: new Set(), documents: new Map(), postings: new Map(), totalLength: 0 };
  for (const entry of entries) addMember(index, JSON.stringify(['entry', entry.id]), entry, recallRecordBody(entry));
  for (const raw of store.listRaw({ includeRetained: true })) addOriginal(index, raw);
  if (mark !== null) indexes.set(store, index);
  return index;
}

export function documentIdf(n, df, smoothing) {
  return Math.log1p((n - df + smoothing) / (df + smoothing));
}

// Optional, separate corpus for scoring only the entries eligible for a skeleton slot.
export function scoreEntrySeeds(entries, query, { tokenize, body, policy }) {
  const index = { documents: new Map(), postings: new Map(), totalLength: 0, tokenize };
  for (const entry of entries) addMember(index, entry.id, entry, body(entry));
  return scoreSeeds(index, query, () => true, policy).seeds;
}

function fieldWeight(record, policy) {
  if (record.kind !== 'raw') return policy.entryWeight;
  return record.role === 'user' ? policy.userWeight : policy.assistantWeight;
}

// The document is the complete eligible turn (or a single entry). Both recall
// modes use the same BM25 saturation and attribution to its matching members.
export function scoreSeedDocument(members, terms, averageLength, policy, collectHits = false) {
  const length = members.reduce((sum, member) => sum + member.length, 0);
  const normalizer = policy.bm25K1 * (1 - policy.bm25B + policy.bm25B * length / averageLength);
  const scores = new Map();
  const hits = collectHits ? [] : null;
  let matchedIdf = 0, documentScore = 0, unigramOnly = true;
  for (const term of terms) {
    const { token, idf, unigram, bigram } = term;
    const matches = [];
    let tf = 0;
    for (const member of members) {
      const count = member.counts.get(token);
      if (!count) continue;
      const weightedCount = count * fieldWeight(member.record, policy);
      matches.push({ record: member.record, weightedCount });
      tf += weightedCount;
    }
    if (!tf) continue;
    if (!unigram) unigramOnly = false;
    matchedIdf += idf;
    hits?.push(term);
    const boost = bigram ? policy.bigramWeight : unigram ? policy.unigramWeight : 1;
    const perCount = idf * boost * (policy.bm25K1 + 1) / (normalizer + tf);
    documentScore += perCount * tf;
    for (const { record, weightedCount } of matches) scores.set(record, (scores.get(record) ?? 0) + perCount * weightedCount);
  }
  return { scores, matchedIdf, documentScore, unigramOnly, hits };
}

export function scoreSeeds(index, query, isEligible, policy, trackUnigrams = false) {
  const n = index.documents.size;
  const candidates = new Map();
  let queryIdf = 0, effectiveQueryTerms = 0, contentChars = 0;
  const queryTerms = new Set();
  for (const token of (index.tokenize ?? seedTokens)(query)) {
    queryTerms.add(token);
    // Count occurrences, including Han characters that are new to the corpus (df = 0).
    if (/^\p{Script=Han}$/u.test(token) && (index.postings.get(token)?.size ?? 0) <= n * policy.maxDfRatio) contentChars++;
  }
  for (const token of queryTerms) {
    const postings = index.postings.get(token);
    // Only indexed, non-ubiquitous terms are effective in the query coverage denominator.
    if (!postings || postings.size / n > policy.maxDfRatio) continue;
    const idf = documentIdf(n, postings.size, policy.idfSmoothing);
    const unigram = /^\p{Script=Han}$/u.test(token);
    const bigram = /^\p{Script=Han}{2}$/u.test(token);
    const term = { token, idf, unigram, bigram };
    queryIdf += idf;
    effectiveQueryTerms++;
    for (const document of postings) {
      if (!candidates.has(document)) candidates.set(document, []);
      candidates.get(document).push(term);
    }
  }

  const seeds = [], gateHits = { positiveBm25: 0, coverage: 0 };
  const filterCoverage = effectiveQueryTerms >= policy.minCoverageTerms;
  let acceptedDocuments = 0, topBm25 = 0, matchedIdfSum = 0;
  const averageLength = index.totalLength / n;
  for (const [document, terms] of candidates) {
    // A withheld part of a shared turn must not contribute hits, admission or length.
    const members = document.members.filter(member => isEligible(member.record));
    if (!members.length) continue;
    const { scores, matchedIdf, documentScore, unigramOnly } = scoreSeedDocument(members, terms, averageLength, policy);
    if (documentScore <= 0) continue;
    gateHits.positiveBm25++;
    if (filterCoverage && matchedIdf / queryIdf < policy.idfCoverage) continue;
    if (filterCoverage) gateHits.coverage++;
    acceptedDocuments++;
    // The gate consumes both features of one winning document, before member attribution or spread.
    if (documentScore > topBm25 || (documentScore === topBm25 && matchedIdf > matchedIdfSum)) {
      topBm25 = documentScore;
      matchedIdfSum = matchedIdf;
    }
    for (const [record, score] of scores) seeds.push({ record, score, seedKind: 'bm25', ...(trackUnigrams ? { unigramOnly } : {}) });
  }
  return { seeds, documentCount: n, queryTermCount: queryTerms.size, effectiveQueryTerms,
    gateHits, candidateCount: candidates.size, acceptedDocuments, topBm25, matchedIdfSum, contentChars };
}
