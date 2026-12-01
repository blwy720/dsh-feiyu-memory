import { readPointerLine, readReference } from './recall-read-pointer.js';
import { redactText } from './redaction.js';
import { attachRareMatches, rareMatches } from './recall-rare.js';

const bodyHeader = '本轮相关记忆（历史参考；请按来源与当前状态核对）：';
const width = (text, channel) => channel === 'context' ?
  text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').length : text.length;

function bodyRow(item) {
  if (typeof item.text !== 'string' || !item.text || redactText(item.text).changed) return null;
  const row = { ...readReference(item), pool: item.pool, role: item.role, recordedAt: item.recordedAt,
    statementType: item.statementType, sourceNature: item.sourceNature, evidenceStatus: item.evidenceStatus,
    currentValidity: item.currentValidity, ...(item.currentStateChanged && { currentStateChanged: true }),
    ...(item.reviewDue !== undefined && { reviewDue: item.reviewDue, checkedAt: item.checkedAt, reviewAfter: item.reviewAfter }),
    validationStatus: item.validationStatus, ...(item.derivedFromMemory?.length && { derivedFromMemory: item.derivedFromMemory }),
    text: item.text };
  return JSON.stringify(row).replaceAll('\u2028', '\\u2028').replaceAll('\u2029', '\\u2029');
}

export function renderTierBodies(items) {
  const rows = items.map(bodyRow).filter(Boolean);
  return rows.length ? [bodyHeader, ...rows].join('\n') : '';
}

export function tierBlockChars(result, recallChannel = 'section') {
  return width([result.tierText, result.tierPointers.map(pointer => pointer.line).join('\n')].filter(Boolean).join('\n\n'), recallChannel);
}

// Precompute precisely the body and pointer lines whose costs recur across threshold settings.
export function tierCandidate(node, item, features, now) {
  const row = bodyRow(item);
  const line = readPointerLine(item, now, [...(item.text ?? '')].length, node.via);
  const hitLabel = node.via === 'spread' ? '扩散来源命中：' : '命中：';
  const pointer = { ...readReference(item), line: line + '｜' + hitLabel + features.words.join('、') };
  return { item, row, rowChars: row?.length, contextChars: row && width(row, 'context'), pointer, ...features };
}

export function selectTierRecall(prepared, overrides, options = {}) {
  const policy = { ...prepared.policy, ...overrides };
  const { cue, fixedGate, matches, diagnostics, recentSkipped, episodeCount, spreadCount, gap } = prepared;
  const channel = options.recallChannel ?? prepared.recallChannel;
  const bridgeRawIds = options.bridgeRawIds ?? prepared.bridgeRawIds;
  const items = [], rows = [], tierPointers = [];
  const cueScale = cue ? policy.cueRelax : 1;
  let fullChars = bodyHeader.length, downgradedCount = 0, candidates = 0;
  for (const candidate of prepared.candidates) {
    let { item, row } = candidate;
    const { pointer } = candidate;
    if (item.kind === 'raw' && bridgeRawIds?.has(item.id)) continue;
    candidates++;
    if (fixedGate) continue;
    const bodyEligible = item.via === 'seed' && candidate.strictBm25 >= policy.tier1MinBm25 * cueScale &&
      candidate.strictIdf >= policy.tier1MinIdf * cueScale;
    const scale = cueScale * (candidate.recentUser ? policy.recentUserRelax : 1);
    const pointerEligible = candidate.bm25 >= policy.tier2MinBm25 * scale && candidate.idf >= policy.tier2MinIdf * scale;
    if (!bodyEligible && !pointerEligible) continue;
    const bodySlot = bodyEligible && items.length < policy.tier1MaxDocs;
    if (!bodySlot && tierPointers.length >= policy.tier2MaxPointers) continue;
    let rowChars = channel === 'context' ? candidate.contextChars : candidate.rowChars;
    if (options.refreshItem) {
      const current = options.refreshItem(item);
      if (!current || current.kind !== item.kind || current.id !== item.id || current.version !== item.version) {
        candidates--;
        continue;
      }
      item = current;
      if (bodySlot) {
        row = bodyRow(item);
        rowChars = row && width(row, channel);
      }
    }
    let reason;
    if (bodyEligible) {
      if (row && bodySlot && fullChars + 1 + rowChars <= policy.tier1MaxChars) {
        items.push(item);
        rows.push(row);
        fullChars += 1 + rowChars;
        continue;
      }
      reason = row ? '超预算' : '原文不可完整展示';
    }
    if (tierPointers.length < policy.tier2MaxPointers) {
      if (reason) downgradedCount++;
      tierPointers.push(reason ? { ...pointer, line: pointer.line + '｜' + reason, reason } : pointer);
    }
  }
  const tierText = rows.length ? [bodyHeader, ...rows].join('\n') : '';
  const result = { items, tierPointers, tierText, ambiguities: [], indexed: matches.documentCount, method: matches.queryTermCount ?
    'bm25_clause_tiers' : 'no_substantive_query', resolvedTime: prepared.resolvedTime, timeZone: prepared.timeZone,
    elapsedMs: prepared.elapsedMs, recentSkipped, ...(gap && { gap }) };
  if (diagnostics) {
    const passed = items.length > 0 || tierPointers.length > 0;
    const outcome = passed ? 'hits' : matches.candidateCount ? 'filtered' : matches.queryTermCount ? 'no_hits' : 'no_substantive_query';
    result.diagnostics = { engine: 'v2', base: { outcome, queryTokens: matches.effectiveQueryTerms, contextBased: false,
      candidates: matches.candidateCount, scored: matches.candidateCount, accepted: matches.acceptedDocuments,
      returned: items.length, filteredTotal: matches.candidateCount - matches.acceptedDocuments, overLimit: 0, filtered: [], elapsedMs: prepared.elapsedMs },
      borrowed: [], recentSkipped, echoesDropped: 0, elapsedMs: prepared.elapsedMs, cue,
      gate: passed ? 'passed' : 'blocked', gateReason: fixedGate === 'low_content' && prepared[rareMatches]?.termCount ?
        'below_score' : fixedGate ?? (passed ? null : 'below_score'), ...(gap && { gap }),
      documentCount: matches.documentCount, effectiveQueryTerms: matches.effectiveQueryTerms,
      contentChars: matches.contentChars, topBm25: matches.topBm25, matchedIdfSum: matches.matchedIdfSum,
      gateHits: matches.gateHits, clauseCount: matches.clauseCount, beforeGate: candidates, episodeCount, spreadCount,
      tier1Count: items.length, tier2Count: tierPointers.length, tier3Count: candidates - items.length - tierPointers.length, downgradedCount,
      nudgeBlocked: 0, returnedBySource: { seed: items.length, spread: 0 } };
  }
  return attachRareMatches(result, prepared[rareMatches]);
}
