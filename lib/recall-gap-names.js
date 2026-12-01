import { currentEpisodeNames, effectiveEpisodes } from './hippocampus.js';
import { eligible } from './recall.js';
import { getSeedIndex } from './recall-v2-seeds.js';
import { isOwnerRelation } from './recall-v2-spread.js';
import { formatMemoryTime } from './time-display.js';

const cache = new WeakMap();
const isTerm = value => typeof value === 'string' && [...value].length >= 2;

function addToSet(map, key, value) {
  if (!map.has(key)) map.set(key, new Set());
  map.get(key).add(value);
}

function buildVocabulary(store, index, view) {
  const entries = index.entries.filter(entry => (entry.pool === 'c' || entry.project || entry.entities?.length)
    && eligible(store, entry, {}));
  const core = entries.filter(entry => entry.pool === 'c' && entry.status === 'active');
  const people = new Map(core.filter(entry => entry.kind === 'entity').map(entry => [entry.id, entry]));
  const owners = new Set(core.filter(edge => isOwnerRelation(edge) && edge.to !== 'self' && people.has(edge.to)).map(edge => edge.to));
  const labels = new Map(), personEpisodes = new Map(), projectEpisodes = new Map();
  for (const person of people.values()) {
    for (const label of [person.displayName, ...(person.aliases ?? [])].filter(isTerm)) addToSet(labels, label, person.id);
    personEpisodes.set(person.id, new Set());
  }
  for (const entry of entries) {
    if (isTerm(entry.project)) projectEpisodes.set(entry.project, new Set());
  }

  // Only explicit raw metadata and exact source pointers connect a person/project to an episode.
  // Equal-looking prose does not establish a member; ambiguous metadata never chooses a person.
  function link(episode, project, mentions) {
    if (episode === undefined) return;
    projectEpisodes.get(project)?.add(episode);
    for (const mention of mentions) {
      const ids = labels.get(mention);
      const id = people.has(mention) ? mention : ids?.size === 1 ? ids.values().next().value : null;
      personEpisodes.get(id)?.add(episode);
    }
  }
  for (const raw of index.raws) link(view.byRaw.get(raw.id), raw.project, raw.entities ?? []);
  for (const entry of entries) {
    const mentions = [...(entry.entities ?? [])];
    if (people.has(entry.id)) mentions.push(entry.id);
    if (entry.kind === 'relation') mentions.push(entry.from, entry.to);
    for (const source of entry.sources ?? []) link(view.byRaw.get(source.rawId), entry.project, mentions);
  }

  const terms = new Map();
  function term(name) {
    if (!terms.has(name)) terms.set(name, { episodes: new Set(), named: new Set(), generic: false });
    return terms.get(name);
  }
  function addGeneric(name, episodes) {
    const item = term(name);
    item.generic = true;
    for (const episode of episodes) item.episodes.add(episode);
  }
  for (const [label, ids] of labels) {
    if (ids.has('self') || [...ids].some(id => owners.has(id))) continue;
    for (const id of ids) addGeneric(label, personEpisodes.get(id));
  }
  for (const [project, episodes] of projectEpisodes) addGeneric(project, episodes);
  for (const [index, name] of currentEpisodeNames(store, view)) {
    if (!isTerm(name)) continue;
    const item = term(name);
    item.named.add(index);
    item.episodes.add(index);
  }
  return { terms, ownerUnresolved: owners.size === 0 };
}

function vocabulary(store) {
  const index = getSeedIndex(store), view = effectiveEpisodes(store);
  const { names, retractions } = store.db.prepare(`SELECT
    (SELECT max(seq) FROM episode_notes) AS names,
    (SELECT max(seq) FROM episode_note_retractions) AS retractions`).get();
  const cached = cache.get(store);
  if (cached?.index === index && cached.view === view && cached.names === names && cached.retractions === retractions) return cached;
  const next = { index, view, names, retractions, ...buildVocabulary(store, index, view) };
  cache.set(store, next);
  return next;
}

export function findGapSkeleton(store, query, { cooldown = new Set() } = {}) {
  const { terms, ownerUnresolved, view } = vocabulary(store);
  // First literal mention wins. At the same position prefer the longest matching name.
  let term = null, position = Infinity;
  for (const name of terms.keys()) {
    if (cooldown.has(name)) continue;
    const at = query.indexOf(name);
    if (at >= 0 && (at < position || (at === position && name.length > term.length))) {
      term = name;
      position = at;
    }
  }
  if (term === null) return { term, text: null, ownerUnresolved };
  const item = terms.get(term);
  // Preserve the exact term for matching and cooldown. Serialize control characters in the one-line clue.
  const label = JSON.stringify(term).slice(1, -1).replace(/[\u2028\u2029]/gu, c => c === '\u2028' ? '\\u2028' : '\\u2029');
  let text = `库里有「${label}」相关的经历 ${item.episodes.size} 段；要查用 memory_search。`;
  if (!item.generic && item.named.size === 1) {
    const episode = view.episodes[item.named.values().next().value];
    const date = formatMemoryTime(episode.startAt, store.timezone).slice(0, 10);
    text = `你给一段经历起过名「${label}」（${date}，${episode.rounds} 轮）；要看用 memory_episode({action:"expand",episodeId:${JSON.stringify(episode.episodeId)}})。`;
  }
  return { term, text, ownerUnresolved };
}
