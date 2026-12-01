import { documentIdf, scoreSeedDocument, seedTokens } from './recall-v2-seeds.js';

const han = /^\p{Script=Han}$/u;
const hanPair = /^\p{Script=Han}{2}$/u;

export function isRecentUserRaw(record, now) {
  const age = now - Date.parse(record.recordedAt);
  return record.kind === 'raw' && record.role === 'user' && age >= 0 && age <= 86400000;
}

function effectiveTerms(index, text, policy) {
  const terms = [];
  for (const token of new Set(seedTokens(text))) {
    const postings = index.postings.get(token);
    if (!postings || postings.size > policy.maxDfRatio * index.documents.size) continue;
    terms.push({ token, postings, idf: documentIdf(index.documents.size, postings.size, policy.idfSmoothing),
      unigram: han.test(token), bigram: hanPair.test(token) });
  }
  return terms;
}

// Split before NFKC so full-width Chinese punctuation keeps its original boundaries.
export function tierClauses(index, text, policy) {
  const clauses = [];
  for (const sentence of text.split(/[。！？\n]+/u)) {
    const terms = effectiveTerms(index, sentence, policy);
    if (terms.length < 3) continue;
    if (terms.length <= 20 || !/[，；、]/u.test(sentence)) {
      clauses.push(terms);
    } else {
      for (const part of sentence.split(/[，；、]+/u)) {
        const partTerms = effectiveTerms(index, part, policy);
        if (partTerms.length >= 3) clauses.push(partTerms);
      }
    }
  }
  return clauses;
}

function querySpellings(query) {
  const spellings = new Map();
  for (const [run] of query.matchAll(/[a-zA-Z0-9Ａ-Ｚａ-ｚ０-９]+|\p{Script=Han}+/gu)) {
    if (/^\p{Script=Han}/u.test(run)) {
      let previous = '';
      for (const char of run) {
        spellings.set(char.normalize('NFKC'), char);
        if (previous) spellings.set((previous + char).normalize('NFKC'), previous + char);
        previous = char;
      }
    } else {
      spellings.set(run.normalize('NFKC').toLowerCase(), run);
    }
  }
  return spellings;
}

function stronger(candidate, best) {
  return !best || candidate.documentScore > best.documentScore ||
    (candidate.documentScore === best.documentScore && candidate.matchedIdf > best.matchedIdf);
}

function matchedWords(match, counts, spellings) {
  return match.hits.filter(term => counts.has(term.token) && spellings.has(term.token))
    .sort((a, b) => Number(b.bigram) - Number(a.bigram) || b.idf - a.idf)
    .slice(0, 3).map(term => spellings.get(term.token));
}

export function scoreTierSeeds(index, query, isEligible, now, policy) {
  const clauses = tierClauses(index, query, policy);
  const spellings = querySpellings(query);
  const eligibleMembers = new Map(), winners = new Map(), positive = new Set(), effective = new Set();
  const n = index.documents.size, averageLength = index.totalLength / n;
  const tokens = [...seedTokens(query)];
  const contentChars = tokens.filter(token => han.test(token) && (index.postings.get(token)?.size ?? 0) <= n * policy.maxDfRatio).length;
  for (const terms of clauses) {
    const bigrams = terms.filter(term => term.bigram);
    const coverageBasis = (bigrams.length >= 2 ? bigrams : terms).slice().sort((a, b) => b.idf - a.idf).slice(0, policy.clauseTopK);
    const denominator = coverageBasis.reduce((sum, term) => sum + term.idf, 0);
    const candidates = new Map();
    for (const term of terms) {
      effective.add(term.token);
      for (const document of term.postings) {
        if (!candidates.has(document)) candidates.set(document, []);
        candidates.get(document).push(term);
      }
    }
    for (const [document, termsHere] of candidates) {
      if (!eligibleMembers.has(document)) eligibleMembers.set(document, document.members.filter(member => isEligible(member.record)));
      const members = eligibleMembers.get(document);
      if (!members.length) continue;
      const score = scoreSeedDocument(members, termsHere, averageLength, policy, true);
      if (score.documentScore <= 0) continue;
      positive.add(document);
      const hits = new Set(score.hits);
      const coverage = coverageBasis.reduce((sum, term) => sum + (hits.has(term) ? term.idf : 0), 0) / denominator;
      const standard = coverage >= policy.idfCoverage;
      const recent = coverage >= policy.recentUserCoverage && members.some(member =>
        score.scores.has(member.record) && isRecentUserRaw(member.record, now));
      if (!standard && !recent) continue;
      const best = winners.get(document) ?? {};
      if (standard && stronger(score, best.standard)) best.standard = score;
      if (recent && stronger(score, best.recent)) best.recent = score;
      winners.set(document, best);
    }
  }
  // A recent user's relaxed clause can enter Tier 2. Retain the independently
  // winning standard clause for Tier 1; never mix BM25 and IDF from two clauses.
  const seeds = [], features = new Map();
  let topBm25 = 0, matchedIdfSum = 0;
  for (const [document, best] of winners) {
    for (const { record, counts } of eligibleMembers.get(document)) {
      const strict = best.standard?.scores.has(record) ? best.standard : null;
      let match = strict;
      if (isRecentUserRaw(record, now) && best.recent?.scores.has(record) && stronger(best.recent, match)) match = best.recent;
      if (!match) continue;
      seeds.push({ record, score: match.scores.get(record), seedKind: 'bm25' });
      const words = matchedWords(match, counts, spellings);
      features.set(record, { bm25: match.documentScore, idf: match.matchedIdf, recentUser: isRecentUserRaw(record, now),
        strictBm25: strict?.documentScore, strictIdf: strict?.matchedIdf, words,
        strictWords: strict && strict !== match ? matchedWords(strict, counts, spellings) : words });
      if (match.documentScore > topBm25 || (match.documentScore === topBm25 && match.matchedIdf > matchedIdfSum)) {
        topBm25 = match.documentScore;
        matchedIdfSum = match.matchedIdf;
      }
    }
  }
  return { seeds, features, documentCount: n, queryTermCount: new Set(tokens).size, effectiveQueryTerms: effective.size, clauseCount: clauses.length,
    candidateCount: eligibleMembers.size, acceptedDocuments: winners.size, gateHits: { positiveBm25: positive.size, coverage: winners.size },
    contentChars, topBm25, matchedIdfSum };
}
