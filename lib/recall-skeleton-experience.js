import { eligible } from './recall.js';
import { getSeedIndex, scoreEntrySeeds, seedTokens } from './recall-v2-seeds.js';
import { RECALL_V2_POLICY } from './recall-v2.js';
import { redactText } from './redaction.js';

const engineeringForms = [
  /https?:\/\/|\x60{3}|(?:^|[^a-z0-9_-])--[a-z][\w-]*/iu,
  /[a-z]:[\\/]|\\\\[^\\/\s]+\\|(?:\.{1,2}|~)\/|\/[\w.-]+\/[\w.-]+|(?:^|\s)\/[\w.-]+/iu,
  /[\p{L}\p{N}_-]+\.(?:adb|apk|bat|c|cfg|conf|cpp|cs|css|csv|db|dll|env|exe|go|h|html?|ini|java|js|json|jsx|kt|log|md|mjs|ps1|py|rs|sh|sql|sqlite|toml|tsx?|txt|xml|ya?ml)\b/iu,
  /\b(?:adb|git|npm|node|traceback|[a-z]*error)\b|报错/iu,
];
const imperativePhrases = /帮我|怎么|报错|连不上|改一下|修一下/u;
const requestWords = /帮我|怎么|帮忙|请问|看看|一下|改一下|修一下|连不上|报错/gu;
const filler = new Set(['这个', '那个', '今天', '现在', '一下', '可以', '需要', '我的', '我们', '你们']);
const validationLabels = new Map([['learned', '学过'], ['tried', '试过'], ['verified', '自记已验证']]);

// A two-entry D pool can still have a meaningful topic. Ordinary v2 recall keeps
// its global df and coverage gates. Here we want the top BM25 score itself.
const dScoring = { ...RECALL_V2_POLICY, maxDfRatio: 1, idfCoverage: 0 };

function* topicTokens(text) {
  for (const token of seedTokens(text.replace(requestWords, ' '))) {
    if (/^(?:\p{Script=Han}|[a-z0-9])$/u.test(token) || filler.has(token)) continue;
    yield token;
  }
}

function experienceBody(entry) {
  return [entry.purpose, ...(entry.conditions ?? []), entry.method, entry.project, ...(entry.tags ?? []),
    ...(entry.hooks ?? []), entry.environment?.name].filter(Boolean).join(' ');
}

function sourceLabel(entry) {
  if (!validationLabels.has(entry.validationStatus) || entry.auditDowngraded || !entry.purpose?.trim()) return null;
  switch (entry.evidenceStatus) {
    case 'external_reference': return entry.externalSources?.length ? '外部参考' : null;
    case 'quote_verified': {
      if (!entry.sources?.length) return null;
      if (entry.sources.some(s => s.independent === false)) return '含派生原话';
      return '原话依据';
    }
    case 'derived_only': return entry.dependencyEntries?.length || entry.sources?.some(s => s.independent === false) ? '派生依据' : null;
    default: return null;
  }
}

// Used by the card's calibration as well as the slot; it never returns method text or quotes.
export function skeletonDMatch(store, query, { toolActive = false } = {}) {
  const text = redactText(query).text.normalize('NFKC');
  const engineering = engineeringForms.some(form => form.test(text));
  if (!toolActive && !engineering && !imperativePhrases.test(text)) return null;
  if (topicTokens(text).next().done) return null;
  const entries = getSeedIndex(store).entries.filter(entry => entry.pool === 'd' && entry.kind === 'knowledge'
    && eligible(store, entry, {}) && sourceLabel(entry));
  const seeds = scoreEntrySeeds(entries, text, { tokenize: topicTokens, body: experienceBody, policy: dScoring });
  const best = seeds.reduce((winner, seed) => !winner || seed.score > winner.score ? seed : winner, null);
  if (!best) return null;
  const entry = best.record;
  const characters = Array.from(redactText(entry.purpose).text.trim().replace(/\s+/gu, ' '));
  const purpose = characters.length > 40 ? '用途摘录「' + characters.slice(0, 40).join('') + '…」' : characters.join('');
  const evidence = { id: entry.id, version: entry.version };
  const pointer = 'memory_read(' + JSON.stringify({ kind: 'knowledge', ...evidence }) + ')';
  const line = '经验：本轮可查 ' + purpose + '（' + validationLabels.get(entry.validationStatus) + '，' + sourceLabel(entry) + '） ' + pointer;
  return { evidence, score: best.score, needsThreshold: !toolActive && !engineering, line };
}

export function skeletonExperience(store, query, options) {
  const best = skeletonDMatch(store, query, options);
  return best && (!best.needsThreshold || best.score >= RECALL_V2_POLICY.dMinBm25)
    ? { line: best.line, evidence: best.evidence } : null;
}
