import { performance } from 'node:perf_hooks';
import { eligible, recallCue, refreshRecall } from './recall.js';
import { readPointerLine, readReference } from './recall-read-pointer.js';
import { isRecentOriginal } from './hippocampus.js';
import { matchTime, mentionedTimes, resolveTimeQuery } from './retrieval.js';
import { redactText } from './redaction.js';
import { getSeedIndex, scoreSeeds, seedTokens } from './recall-v2-seeds.js';
import { entityNames, selectRecallNodes } from './recall-v2-spread.js';
import { SMALLTALK, isSmalltalk } from './smalltalk.js';
import { isRecentUserRaw, scoreTierSeeds } from './recall-tier-seeds.js';
import { tierCandidate, selectTierRecall } from './recall-tiers.js';
import { attachRareMatches, rareMatches, scoreRareMatches } from './recall-rare.js';
export { DEFAULT_RARE_MAX_DF } from './recall-rare.js';
export { renderTierBodies, selectTierRecall, tierBlockChars } from './recall-tiers.js';

export const RECALL_V2_POLICY = Object.freeze({
  userWeight: 1, assistantWeight: 0.6, entryWeight: 1,
  bm25K1: 1.2, bm25B: 0.75, idfSmoothing: 0.5, maxDfRatio: 0.2,
  unigramWeight: 0.5, bigramWeight: 1.7, minCoverageTerms: 4, idfCoverage: 0.35,
  minContentChars: 3, ...SMALLTALK, cueRelax: 0.6,
  // Independent nearest-rank p95 values from the card 3b tune negatives.
  minBm25: 35.370484760624606, minMatchedIdf: 21.37586207465683,
  // 卡 08 于 2026-11-26 用 51 条 tune 负样本校准并冻结，5/51 轮保留门外提示。
  grayLow: 0.6346608407834232,
  // Card 9: smallest positive integer above the strongest imperative-only tune negative.
  dMinBm25: 2,
  danglingTerms: Object.freeze(['那个', '那件', '那次', '那家', '后来', '怎么样了', '搞定了吗', '弄好了吗', '结果呢', '有消息了吗']),
  secondarySeedWeight: 0.2, eventWeight: 0.8, temporalWeight: 0.6,
  temporalGapMs: 24 * 60 * 60 * 1000, longGapWeight: 0.5, personWeight: 0.5,
  relationForwardWeight: 0.5, relationReverseWeight: 0.3, legacyEntityNameChars: 40,
  hopDecay: 0.5, maxHops: 2, frontierLimit: 12, minSpreadRatio: 0.15,
  reservedSeeds: 2, maxSpreadResults: 1, defaultLimit: 5,
});

// Card 11c tune selection, frozen before the holdout evaluation (2026-11-28).
export const RECALL_TIER_POLICY = Object.freeze({ ...RECALL_V2_POLICY,
  bm25B: 0.3, unigramWeight: 0.3, clauseTopK: 6, recentUserCoverage: 0.22, recentUserRelax: 0.8,
  tier1MinBm25: 35.370484760624606, tier1MinIdf: 25.651034489588195,
  tier2MinBm25: 28.296387808499688, tier2MinIdf: 17.100689659725465,
  tier1MaxDocs: 3, tier1MaxChars: 1800, tier2MaxPointers: 3,
});

// Both score thresholds apply to the same eligible turn/entry before spreading.
export function injectionGate(query, { contentChars, topBm25, matchedIdfSum }, knownPerson, policy = RECALL_V2_POLICY, dangling = false) {
  const cue = dangling || recallCue.test(query);
  const scale = cue ? policy.cueRelax : 1;
  let gateReason = null;
  if (isSmalltalk(query, policy)) gateReason = 'smalltalk';
  else if (contentChars <= policy.minContentChars && !knownPerson && !cue) gateReason = 'low_content';
  else if (topBm25 <= 0 || topBm25 < policy.minBm25 * scale || matchedIdfSum < policy.minMatchedIdf * scale) gateReason = 'below_score';
  return { gate: gateReason ? 'blocked' : 'passed', gateReason, cue };
}

function hasDanglingReference(index, query, recentHumanRounds, policy) {
  if (!policy.danglingTerms.some(term => query.includes(term))) return false;
  let remainder = query;
  for (const term of policy.danglingTerms) remainder = remainder.replaceAll(term, ' ');
  // Sentence-final particles are not referents, even when absent from a small index.
  remainder = remainder.replace(/[呢吗呀啊吧]+(?=[\s\p{P}]*$)/u, ' ');
  const terms = new Set();
  for (const token of seedTokens(remainder)) {
    if ((index.postings.get(token)?.size ?? 0) <= policy.maxDfRatio * index.documents.size) terms.add(token);
  }
  if (!terms.size) return false;
  for (const round of recentHumanRounds.slice(-4)) {
    for (const segment of round) {
      for (const token of seedTokens(segment)) if (terms.has(token)) return false;
    }
  }
  return true;
}

// Only used on below_score results with candidates. Calibration uses the identical inclusive floor.
export function inNudgeGrayBand({ topBm25, matchedIdfSum }, cue, policy = RECALL_V2_POLICY) {
  const scale = cue ? policy.cueRelax : 1;
  return topBm25 >= policy.grayLow * policy.minBm25 * scale
    && matchedIdfSum >= policy.grayLow * policy.minMatchedIdf * scale;
}

function recallItem({ record, score, seedKind, via, episodeId, path }) {
  return {
    id: record.id, version: record.version ?? null, pool: record.pool ?? 'a2', kind: record.kind,
    text: record.text ?? record.method, role: record.role, sessionId: record.sessionId, turnId: record.turnId,
    recordedAt: record.recordedAt, occurredAt: record.occurredAt, evidenceStatus: record.evidenceStatus ?? 'unverified',
    statementType: record.statementType, currentValidity: record.currentValidity ?? 'unknown', reviewDue: record.reviewDue,
    checkedAt: record.checkedAt, reviewAfter: record.reviewAfter, validationStatus: record.validationStatus,
    sourceNature: record.sourceNature, derivedFromMemory: record.derivedFromMemory,
    ...(record.threads?.length ? { threadIds: record.threads.map(thread => thread.threadId) } : {}),
    score, reasons: [via], via, seedKind, episodeId, ...(path ? { path } : {}),
  };
}

// Keep identities local to the cached result. Object spread preserves the symbol through
// fusion and refresh, while serializing a result or its diagnostics cannot log this metadata.
const nudgeMatches = Symbol('v2 nudge matches');
const matchKey = record => JSON.stringify([record.kind === 'raw' ? 'raw' : 'entry', record.id, record.version ?? null]);

export function v2NudgeStats(result, store, bridgeRawIds) {
  const matches = result?.[nudgeMatches], items = result?.items ?? [];
  if (!matches) return { allWeak: false, belowGateCount: 0 };
  const shown = new Set(items.map(matchKey));
  const blocked = [...matches.blocked].filter(([key, row]) =>
    !shown.has(key) && !(row.kind === 'raw' && bridgeRawIds?.has(row.id))).map(([, row]) => row);
  // Cached scoring can outlive a same-turn correction. Never publish a stale version or a released original.
  const current = store ? refreshRecall(store, blocked) : blocked;
  return {
    allWeak: items.length > 0 && items.every(item => !Number.isFinite(item.semanticScore) && matches.weak.has(matchKey(item))),
    belowGateCount: current.length, ...(store && { pointers: current.slice(0, 3).map(row => row.line) }),
  };
}

// Preserve the old gray ordering for remaining slots. Count the entire union,
// but emit at most three distinct readable pointers, with literal matches first.
export function v2PointerStats(result, store, exclusions = {}) {
  const { bridgeRawIds, excludeIds, includeGray = true } = exclusions instanceof Set ? { bridgeRawIds: exclusions } : exclusions;
  const rare = result?.[rareMatches], gray = result?.[nudgeMatches], items = result?.items ?? [];
  // A complete display receipt supersedes the pre-budget list of proposed bodies.
  const presumedBodies = excludeIds === undefined ? items : [];
  const seen = new Set([...presumedBodies, ...(result?.tierPointers ?? [])].map(matchKey));
  const pointers = [], rarePointers = [];
  let total = 0;
  function add(rows, isRare) {
    for (const row of rows) {
      const key = matchKey(row);
      if (seen.has(key) || excludeIds?.has(row.id) || (row.kind === 'raw' && bridgeRawIds?.has(row.id))) continue;
      seen.add(key);
      if (store && !refreshRecall(store, [row]).length) continue;
      total++;
      if (pointers.length < 3) {
        pointers.push(row);
        if (isRare) rarePointers.push(row);
      }
    }
  }
  if (rare) add(rare.rows, true);
  if (includeGray && gray) add(gray.blocked.values(), false);
  return { allWeak: Boolean(gray && items.length && items.every(item => !Number.isFinite(item.semanticScore) && gray.weak.has(matchKey(item)))),
    total, pointers, rareDocs: rare?.rows.length ?? 0, rarePointers };
}

function recallInputs(store, options, now, policy) {
  const { query = '', limit = policy.defaultLimit, pools, timeAxis = 'mentioned', from, to } = options;
  if (typeof query !== 'string' || query.length > 16000) throw new TypeError('Recall query must be text <= 16000 chars');
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 20) throw new TypeError('Recall limit must be 1..20');
  const started = performance.now();
  const timeWindow = options.timeWindow ?? (/上星期|上周/u.test(query) ? { preset: 'last_week' } : undefined);
  const time = resolveTimeQuery({ timeWindow, timeAxis, from, to }, { timeZone: store.timezone, now: store.now() });
  // A missing session is not a real session shared by all legacy originals.
  const scope = { pools, excludeRawIds: new Set(options.excludeRawIds), excludeSessionId: options.excludeSessionId ?? Symbol(),
    excludeTurnId: options.excludeTurnId ?? Symbol() };
  const skipped = new Set();
  const source = { getRaw: id => store.getRaw(id), getEntry: (id, opt) => store.getEntry(id, opt) };
  const allowed = (record, countRecent = false) => {
    if (!eligible(store, record, scope)) return false;
    if (isRecentOriginal(record, scope.excludeSessionId, now)) {
      if (countRecent) skipped.add(record.id);
      return false;
    }
    return !time.hasTimeFilter || matchTime(record, time, mentionedTimes(record, source)).matches;
  };
  const index = getSeedIndex(store);
  const clean = redactText(query).text;
  const text = clean.normalize('NFKC').toLowerCase();
  const eligibleEntry = record => eligible(store, record, {});
  return { text, clean, limit, time, started, skipped, allowed, index, eligibleEntry };
}

// Heavy work shared by the live adapter and offline calibration. Threshold-only
// settings are applied later without rereading the store or rebuilding its graph.
export function prepareTierRecall(store, options = {}, { now = Date.now(), policy: overrides } = {}) {
  const policy = { ...RECALL_TIER_POLICY, ...overrides };
  const { text, clean, time, started, skipped, allowed, index, eligibleEntry } = recallInputs(store, options, now, policy);
  const matches = scoreTierSeeds(index, clean, record => allowed(record, true), now, policy);
  const rare = options.recallRareTerms === true ? scoreRareMatches(index, text, allowed, policy, now, options.rareMaxDf) : undefined;
  const gap = options.recallGapSignals === true && hasDanglingReference(index, text, options.recentHumanRounds ?? [], policy) ? 'dangling' : null;
  const cue = Boolean(gap) || recallCue.test(text);
  let fixedGate = null;
  if (isSmalltalk(text, policy)) fixedGate = 'smalltalk';
  else if (!matches.acceptedDocuments && matches.contentChars < policy.minContentChars && !cue &&
    !index.entries.some(entry => entry.pool === 'c' && entry.kind === 'entity' && entry.status === 'active' &&
      eligibleEntry(entry) && entityNames(entry, policy).some(name => text.includes(name)))) fixedGate = 'low_content';
  // Output limits apply to actual bodies and pointer lines after scoring. An
  // early recallLimit here would lose qualifying lower-ranked representatives.
  const nodes = selectRecallNodes(store, { seeds: matches.seeds, raws: index.raws, entries: index.entries,
    allowed, eligibleEntry, limit: Number.MAX_SAFE_INTEGER, policy, includeSpreadSeed: true });
  const sourceByKey = new Map(nodes.selected.filter(node => node.via === 'seed').map(node => [node.key, node.record]));
  const candidates = nodes.selected.map(node => {
    // Spread has no lexical score of its own. Gate on its actual strongest
    // source and constrain spread to pointers; never fabricate target hits.
    const features = matches.features.get(node.via === 'spread' ? sourceByKey.get(node.spreadSeedKey) : node.record);
    const item = recallItem(node);
    if (node.record.currentStateChanged) item.currentStateChanged = true;
    if (node.via !== 'spread') return tierCandidate(node, item, features, now);
    // A neighbour cannot borrow another record's recent-user privilege.
    const recentUser = isRecentUserRaw(node.record, now);
    return tierCandidate(node, item, { ...features, recentUser,
      bm25: recentUser ? features.bm25 : features.strictBm25,
      idf: recentUser ? features.idf : features.strictIdf, words: recentUser ? features.words : features.strictWords }, now);
  });
  const { seeds, features, ...counts } = matches;
  return { candidates, cue, gap, fixedGate, matches: counts, policy, diagnostics: options.diagnostics === true, ...(rare && { [rareMatches]: rare }),
    recallChannel: options.recallChannel, bridgeRawIds: options.bridgeRawIds, episodeCount: nodes.episodeCount, spreadCount: nodes.spreadCount,
    recentSkipped: skipped.size, resolvedTime: time.resolvedTime, timeZone: store.timezone, elapsedMs: Math.round(performance.now() - started) };
}

export function recallV2(store, options = {}, { now = Date.now(), policy = options.recallTiers ? RECALL_TIER_POLICY : RECALL_V2_POLICY } = {}) {
  if (options.recallTiers === true) return selectTierRecall(prepareTierRecall(store, options, { now, policy }), policy);
  const { text, time, limit, started, skipped, allowed, index, eligibleEntry } = recallInputs(store, options, now, policy);
  const matches = scoreSeeds(index, text, record => allowed(record, true), policy, options.recallNudge === true);
  const rare = options.recallRareTerms === true ? scoreRareMatches(index, text, allowed, policy, now, options.rareMaxDf) : undefined;
  const knownPerson = matches.contentChars <= policy.minContentChars && index.entries.some(entry =>
    entry.pool === 'c' && entry.kind === 'entity' && entry.status === 'active' && eligibleEntry(entry)
      && entityNames(entry, policy).some(name => text.includes(name)));
  const dangling = options.recallGapSignals === true && hasDanglingReference(index, text, options.recentHumanRounds ?? [], policy);
  const gate = injectionGate(text, matches, knownPerson, policy, dangling);
  const nodes = selectRecallNodes(store, { seeds: matches.seeds, raws: index.raws, entries: index.entries,
    allowed, eligibleEntry, limit, policy });
  const items = gate.gate === 'passed' ? nodes.selected.map(recallItem) : [];
  const elapsedMs = Math.round(performance.now() - started);
  const result = { items, ambiguities: [], indexed: matches.documentCount,
    method: matches.queryTermCount ? 'bm25_episode_spread' : 'no_substantive_query',
    resolvedTime: time.resolvedTime, timeZone: store.timezone, elapsedMs, recentSkipped: skipped.size };
  if (dangling) result.gap = 'dangling';
  const inGrayBand = gate.gateReason === 'below_score' && inNudgeGrayBand(matches, gate.cue, policy);
  if (options.recallNudge === true) {
    // Only a score miss on an otherwise eligible query warrants a possible-match count.
    const weak = new Set(), blocked = new Map();
    for (const node of nodes.selected) {
      if (inGrayBand) {
        const record = node.record;
        const chars = [...(record.text ?? record.method ?? '')].length;
        blocked.set(matchKey(record), { ...readReference(record), line: readPointerLine(record, now, chars, node.via) });
      }
      else if (gate.gate === 'passed' && (node.via === 'spread' || node.unigramOnly)) weak.add(matchKey(node.record));
    }
    result[nudgeMatches] = { weak, blocked };
  }
  if (options.diagnostics === true) {
    const outcome = items.length ? 'hits' : matches.candidateCount ? 'filtered' : matches.queryTermCount ? 'no_hits' : 'no_substantive_query';
    // The base fields feed the existing Card 1 log unchanged. V2-specific counts use document/episode units.
    // The rare channel bypasses low_content for pointers only. Even a high
    // numeric score cannot promote a body blocked by the original gate above.
    const pointerGate = rare?.termCount && gate.gateReason === 'low_content' ? injectionGate(text, matches, true, policy, dangling) : gate;
    result.diagnostics = {
      engine: 'v2', nudgeBlocked: inGrayBand ? nodes.selected.length : 0,
      base: { outcome, queryTokens: matches.effectiveQueryTerms, contextBased: false,
        candidates: matches.candidateCount, scored: matches.candidateCount, accepted: matches.acceptedDocuments,
        returned: items.length, filteredTotal: matches.candidateCount - matches.acceptedDocuments,
        overLimit: 0, filtered: [], elapsedMs },
      borrowed: [], recentSkipped: skipped.size, echoesDropped: 0,
      documentCount: matches.documentCount, effectiveQueryTerms: matches.effectiveQueryTerms, gateHits: matches.gateHits,
      ...pointerGate, ...(dangling ? { gap: 'dangling' } : {}), contentChars: matches.contentChars, topBm25: matches.topBm25, matchedIdfSum: matches.matchedIdfSum,
      beforeGate: nodes.selected.length,
      episodeCount: nodes.episodeCount, spreadCount: nodes.spreadCount,
      returnedBySource: { seed: items.filter(item => item.via === 'seed').length,
        spread: items.filter(item => item.via === 'spread').length }, elapsedMs,
    };
  }
  return attachRareMatches(result, rare);
}
