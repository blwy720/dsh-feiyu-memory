import { effectiveEpisodes, latestEpisodeNotes, matchedEpisodeHits } from './hippocampus.js';
import { coreNodeName, eligibleCoreRows, eligiblePreferenceRows } from './lifecycle.js';
import { isOwnerRelation } from './recall-v2-spread.js';
import { redactText } from './redaction.js';
import { formatMemoryTime } from './time-display.js';

const normalize = value => value.normalize('NFKC').trim().toLowerCase();
const oneLine = value => redactText(String(value)).text.replace(/[\r\n\u2028\u2029]+/gu, ' ');

function personIndex(store) {
  const { allEntries, eligible, nodes } = eligibleCoreRows(store);
  const labels = new Map(), direct = new Map(), excluded = new Set(['self']);
  // Include all active labels when testing uniqueness. A failed evidence check on a
  // second person cannot make a shared title unambiguous.
  for (const person of allEntries.filter(row => row.kind === 'entity')) {
    for (const value of [coreNodeName(person), person.displayName, person.name, ...(person.aliases ?? [])]) {
      if (typeof value !== 'string' || !value.trim()) continue;
      const label = normalize(value);
      if (!labels.has(label)) labels.set(label, new Set());
      labels.get(label).add(person.id);
    }
  }
  for (const entry of eligible) {
    if (isOwnerRelation(entry)) excluded.add(entry.to);
    if (entry.kind !== 'relation' || entry.from !== 'self') continue;
    if (!direct.has(entry.to)) direct.set(entry.to, []);
    direct.get(entry.to).push(entry);
  }
  return { labels, direct, nodes, excluded };
}

function episodeEvidence(store, episode, people) {
  const peopleSeen = new Set(), lines = [];
  let unresolved = false;
  const resolve = ids => {
    if (!ids) return;
    if (ids.size === 1 && people.nodes.has(ids.values().next().value)) peopleSeen.add(ids.values().next().value);
    else unresolved = true;
  };
  for (const rawId of episode.members) {
    const raw = store.getRaw(rawId);
    if (!raw || !['user', 'assistant'].includes(raw.role)) continue;
    const body = normalize(raw.text ?? '');
    lines.push(body);
    for (const id of raw.entities ?? []) {
      if (id === 'self' || people.nodes.has(id)) peopleSeen.add(id);
      else if (people.labels.has(normalize(id))) resolve(people.labels.get(normalize(id)));
      else unresolved = true;
    }
    for (const [label, ids] of people.labels) if (body.includes(label)) resolve(ids);
  }
  return { peopleSeen, unresolved, lines };
}

function qualifications(entry) {
  const words = [];
  if (entry.statementType === 'inference') words.push('推断，' + entry.inference.uncertainty);
  if (entry.reviewDue) words.push('到期待复核');
  if (entry.currentStateChanged) words.push('状态有变化');
  return words.length ? '（' + words.join('；') + '）' : '';
}

function describePerson(id, people) {
  const entity = people.nodes.get(id), name = coreNodeName(entity) ?? `未命名人物（${id.slice(0, 8)}）`;
  // As for a C card, do not extract a relationship label from an index-only record.
  const relations = (people.direct.get(id) ?? []).filter(edge => edge.text.length <= 360 && String(edge.inference?.uncertainty ?? '').length <= 240);
  const labels = relations.map(edge => edge.rel + qualifications(edge));
  return { line: oneLine(name + qualifications(entity) + (labels.length ? `（肥鱼认为对方是${labels.join('、')}）` : '')),
    evidence: [entity, ...relations].map(({ id, version }) => ({ id, version })) };
}

function episodePreference(rows, people, ids, episode, topics, query) {
  const matched = [];
  for (const pref of rows.eligible) {
    const self = pref.subject === 'self';
    if (!self && (!people.nodes.has(pref.subject) || pref.declaration?.subject !== pref.subject
      || !pref.sources?.some(source => source.rawId === pref.declaration.rawId && source.quote === pref.declaration.quote))) continue;
    if (pref.target && pref.target !== 'self' && !people.nodes.has(pref.target)) continue;
    const topic = normalize(pref.topic ?? '');
    const personMatch = ids.includes(pref.subject) || ids.includes(pref.target);
    const inQuery = Boolean(topic && query.includes(topic));
    const sourceInEpisode = inQuery && pref.sources?.some(source => episode.members.includes(source.rawId));
    const topicMatch = Boolean(topic && topics.some(value => value.includes(topic))) || sourceInEpisode;
    if (personMatch || topicMatch) matched.push({ pref, score: Number(inQuery) * 4 + Number(topicMatch) * 2 + Number(personMatch) });
  }
  matched.sort((a, b) => b.score - a.score || a.pref.id.localeCompare(b.pref.id));
  const entry = matched[0]?.pref;
  if (!entry) return null;
  const name = id => id === 'self' ? '肥鱼' : coreNodeName(people.nodes.get(id)) ?? `未命名人物（${id.slice(0, 8)}）`;
  const owner = name(entry.subject) + (entry.subject === 'self' ? '自述' : '表达（按记录归属）');
  const target = entry.target ? `，对象是${name(entry.target)}` : '';
  const caveat = rows.contextInvalid(entry) ? '（所引上下文待核）' : '';
  const stance = { like: '喜欢', dislike: '不喜欢', neutral: '中性', mixed: '看法复杂' }[entry.stance];
  return { id: entry.id, version: entry.version,
    line: oneLine(`感受：${owner}${target}，「${entry.topic}」${stance ? '（' + stance + '）' : ''}：${entry.text}${qualifications(entry)}${caveat}`) };
}

/** The same final hits as classic. Only the returned strings are prompt content. */
export function skeletonEpisodes(store, items, { query = '' } = {}) {
  if (!items?.length) return [];
  const view = effectiveEpisodes(store);
  const indexes = [...matchedEpisodeHits(store, view, items).keys()].slice(0, 2);
  if (!indexes.length) return [];
  const people = personIndex(store), preferences = eligiblePreferenceRows(store);
  const notes = latestEpisodeNotes(store, view, indexes), evidence = new Map();
  const read = episode => {
    if (!evidence.has(episode.episodeId)) evidence.set(episode.episodeId, episodeEvidence(store, episode, people));
    return evidence.get(episode.episodeId);
  };
  return indexes.map(index => {
    const episode = view.episodes[index], own = notes.get(index);
    const now = read(episode), previous = view.episodes[index - 1];
    let ids = [...now.peopleSeen], inherited = false;
    if (!ids.length && !now.unresolved && previous?.episodeId === episode.prev && previous.next === episode.episodeId) {
      const prior = read(previous);
      if (!prior.unresolved && prior.peopleSeen.size === 1) { ids = [...prior.peopleSeen]; inherited = true; }
    }
    const personIds = ids.filter(id => !people.excluded.has(id));
    const persons = personIds.map(id => describePerson(id, people));
    const personLine = persons.length ? '人：' + (inherited ? '（可能）' : '') + persons.map(person => person.line).join('；') : null;
    const date = formatMemoryTime(episode.startAt, store.timezone).slice(0, 10);
    const when = `${date}，${episode.rounds} 轮`;
    const baseEventLine = '事：' + when;
    const name = own.name ? `「${oneLine(own.name)}」 ` : '';
    const reflection = own.reflection && [...own.reflection].length <= 60 ? '；她的体会：' + oneLine(own.reflection) : '';
    // A possible inherited identity is not evidence for asserting someone's preference
    // about this episode. Independent topic matches can still supply the line.
    const topics = [...now.lines, normalize(own.name ?? ''), normalize(own.reflection ?? '')];
    const preference = episodePreference(preferences, people, inherited ? [] : personIds, episode, topics, normalize(query));
    return { episodeId: episode.episodeId, personIds, preferenceIds: preference ? [preference.id] : [], personLine,
      personEvidence: persons.flatMap(person => person.evidence),
      feelingEvidence: preference ? [{ id: preference.id, version: preference.version }] : [],
      baseEventLine, eventLine: '事：' + name + when + reflection, feelingLine: preference?.line ?? null };
  });
}
