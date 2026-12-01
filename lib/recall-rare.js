import { documentIdf, scoreSeedDocument, seedTokens } from './recall-v2-seeds.js';
import { readPointerLine, readReference } from './recall-read-pointer.js';
import { isSmalltalk } from './smalltalk.js';

// No tested threshold met the card 13 tune constraints. Explicit opt-in uses
// the smallest tested cutoff; the feature itself remains off by default.
export const DEFAULT_RARE_MAX_DF = 3;
export const rareMatches = Symbol('v2 rare matches');

// DF is measured on the existing unfiltered turn/entry index, before current-turn
// or time exclusions. Only eligible members that actually contain a rare token
// can supply the pointer. A match on one member cannot nominate its sibling.
export function scoreRareMatches(index, query, allowed, policy, now, maxDf = DEFAULT_RARE_MAX_DF) {
  if (!Number.isSafeInteger(maxDf) || maxDf < 1) throw new RangeError('rareMaxDf must be a positive integer');
  const documents = new Map(), queryTerms = [], rareTokens = new Set();
  if (isSmalltalk(query, policy)) return { termCount: 0, rows: [] };
  const n = index.documents.size;
  for (const token of new Set(seedTokens(query))) {
    const postings = index.postings.get(token);
    if (!postings?.size) continue;
    const rare = postings.size <= maxDf && !policy.smalltalk.includes(token);
    if (rare) {
      rareTokens.add(token);
      for (const document of postings) documents.set(document, []);
    }
    if (rare || postings.size <= n * policy.maxDfRatio) {
      queryTerms.push({ token, postings, idf: documentIdf(n, postings.size, policy.idfSmoothing),
        unigram: /^\p{Script=Han}$/u.test(token), bigram: /^\p{Script=Han}{2}$/u.test(token) });
    }
  }
  if (!documents.size) return { termCount: 0, rows: [] };
  for (const term of queryTerms) {
    for (const document of term.postings) documents.get(document)?.push(term);
  }
  const ranked = [];
  for (const [document, terms] of documents) {
    const members = document.members.filter(member => allowed(member.record));
    const matchingTokens = terms.filter(term => rareTokens.has(term.token));
    const direct = members.filter(member => matchingTokens.some(term => member.counts.has(term.token)));
    if (!direct.length) continue;
    const { scores, documentScore } = scoreSeedDocument(members, terms, index.totalLength / n, policy);
    direct.sort((a, b) => scores.get(b.record) - scores.get(a.record) || a.record.id.localeCompare(b.record.id));
    ranked.push({ record: direct[0].record, score: documentScore });
  }
  ranked.sort((a, b) => b.score - a.score || a.record.id.localeCompare(b.record.id));
  const rows = ranked.map(({ record }) => ({ ...readReference(record),
    line: readPointerLine(record, now, [...(record.text ?? record.method ?? '')].length) }));
  return { termCount: rareTokens.size, rows };
}

// The cached metadata survives host object spreads without exposing candidate
// IDs, original text, or query terms to JSON diagnostics.
export function attachRareMatches(result, rare) {
  if (rare) {
    result[rareMatches] = rare;
    if (result.diagnostics) Object.assign(result.diagnostics, { rareTerms: rare.termCount, rareDocs: rare.rows.length });
  }
  return result;
}
