import { buildCoreData, buildPreferenceData } from './lifecycle.js';
import { redactText } from './redaction.js';
import { skeletonEpisodes } from './recall-skeleton-episodes.js';
import { skeletonExperience } from './recall-skeleton-experience.js';
import { readPointerLine, readReference } from './recall-read-pointer.js';

function relatedRow(item, limit, now) {
  const ref = readReference(item);
  const body = item.text ?? '';
  const chars = [...body].length;
  const pointer = readPointerLine(item, now, chars, item.via);
  // Redacting immutable legacy text would turn a partial statement into a purported full quote.
  if (chars > limit || redactText(body).changed) return { id: item.id, pointer };
  const status = [item.role ?? item.statementType ?? item.kind, item.sourceNature, item.evidenceStatus,
    item.currentValidity, item.reviewDue && '待复核', item.currentStateChanged && '后来有变',
    item.derivedFromMemory?.length && '记忆派生'].filter(Boolean).join('，');
  const label = item.kind === 'raw' ? '原话' : '条目';
  return { id: item.id, pointer, full: `${label}（${status}）：${JSON.stringify(body)} memory_read(${JSON.stringify(ref)})`, evidence: ref };
}

function poolRows(text) {
  if (!text) return { header: '', residents: [], rows: [] };
  const [header, ...rows] = text.split('\n');
  const pool = { header, residents: [], rows: [] };
  for (const text of rows) {
    const row = JSON.parse(text);
    (row.resident ? pool.residents : pool.rows).push({ text, row });
  }
  return pool;
}

// Reserve whole episode pointers first. All other additions compete for the
// same budget, including inter-section separators and context XML escaping.
export function assembleRecallSkeleton(store, items, { query, currentSessionId, toolActive, config }) {
  const episodes = skeletonEpisodes(store, items, { query, currentSessionId });
  const experience = items.length > 0 && query && skeletonExperience(store, query, { toolActive });
  const now = store.now();
  // The tier renderer already delivered these whole in the related-data section.
  const related = config.recallTiers ? [] : items.filter(item => !['b3', 'c', 'd'].includes(item.pool) && item.kind !== 'knowledge')
    .map(item => relatedRow(item, config.skeletonExcerptChars, now));
  const excerpts = [], shown = [], core = [], preferences = [];
  const evidence = [];
  let standaloneExperience = '';
  function render() {
    return {
      related: excerpts.map(row => row.text).join('\n'),
      episodes: [...shown.map(row => [row.person, row.event, row.feeling, row.experience, row.pointer].filter(Boolean).join('\n')), standaloneExperience].filter(Boolean).join('\n'),
      core: core.join('\n'), preferences: preferences.join('\n'),
    };
  }
  function fits() {
    let text = Object.values(render()).filter(Boolean).join('\n\n');
    if (config.recallChannel === 'context') text = text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
    return text.length <= config.skeletonMaxChars;
  }
  function setLine(row, key, text) {
    if (!text) return false;
    const old = row[key];
    row[key] = text;
    if (fits()) return true;
    row[key] = old;
    return false;
  }
  for (const source of episodes) {
    shown.push({ source, event: source.baseEventLine, pointer: `memory_episode({action:"expand",episodeId:${JSON.stringify(source.episodeId)}})` });
    if (!fits()) shown.pop();
  }
  const personIds = new Set(shown.flatMap(row => row.source.personIds));
  const selectedIds = [...items.filter(item => item.kind !== 'raw'), ...shown.flatMap(row => row.source.preferenceIds)];
  const options = { relevantOnly: true, query, personIds, selectedIds };
  const corePool = poolRows(buildCoreData(store, { ...options, maxChars: config.skeletonCoreMaxChars }));
  const preferencePool = poolRows(buildPreferenceData(store, { ...options, maxChars: config.skeletonPreferenceMaxChars }));
  function addPoolRow(target, pool, item) {
    if (!item) return;
    const count = target.length;
    if (!count) target.push(pool.header);
    target.push(item.text);
    if (!fits()) target.length = count;
    else evidence.push({ id: item.row.id, version: item.row.version });
  }
  function reserveRelated(row) {
    row.text = row.pointer;
    excerpts.push(row);
    if (fits()) return;
    // A very short full line can cost less than its mechanical pointer.
    if (row.full) {
      row.text = row.full;
      if (fits()) return;
    }
    excerpts.pop();
  }
  for (let i = 0; i < Math.max(corePool.residents.length, preferencePool.residents.length); i++) {
    addPoolRow(core, corePool, corePool.residents[i]);
    addPoolRow(preferences, preferencePool, preferencePool.residents[i]);
  }
  for (const row of shown) {
    const data = row.source;
    setLine(row, 'event', data.eventLine);
    if (setLine(row, 'person', data.personLine)) evidence.push(...data.personEvidence);
    if (setLine(row, 'feeling', data.feelingLine)) evidence.push(...data.feelingEvidence);
  }
  if (experience && shown.length) {
    if (setLine(shown[0], 'experience', experience.line)) evidence.push(experience.evidence);
  } else if (experience) {
    standaloneExperience = experience.line;
    if (!fits()) standaloneExperience = '';
    else evidence.push(experience.evidence);
  }
  // Interleave pools and excerpts so that spare capacity in one section cannot
  // crowd out every record of another. No identifier or claim is cut to fit.
  for (let i = 0; i < Math.max(related.length, corePool.rows.length, preferencePool.rows.length); i++) {
    if (related[i]) reserveRelated(related[i]);
    addPoolRow(core, corePool, corePool.rows[i]);
    addPoolRow(preferences, preferencePool, preferencePool.rows[i]);
  }
  // Spend the remaining space in the original ranking order. A pointer alone
  // exposes no body and must not be registered as delivered evidence.
  for (const row of excerpts) {
    if (!row.full) continue;
    row.text = row.full;
    if (fits()) evidence.push(row.evidence);
    else row.text = row.pointer;
  }
  const pointerIds = excerpts.filter(row => row.text === row.pointer).map(row => row.id);
  const shownIds = [...new Set([...excerpts, ...evidence].map(row => row.id))];
  return { ...render(), evidence, recallDisplay: { bodies: excerpts.length - pointerIds.length, pointerIds, shownIds } };
}
