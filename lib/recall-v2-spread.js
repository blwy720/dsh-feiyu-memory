import { effectiveEpisodes } from './hippocampus.js';

const normalize = value => value.normalize('NFKC').trim().toLowerCase();
const byScore = (a, b) => b.score - a.score || a.key.localeCompare(b.key);

function addToSet(map, key, value) {
  if (!map.has(key)) map.set(key, new Set());
  map.get(key).add(value);
}

export function entityNames(entry, policy) {
  const names = [entry.displayName, entry.name, ...(entry.aliases ?? [])].filter(name => typeof name === 'string' && name.trim());
  // Older entities could store their short name as the entire text.
  if (!names.length && entry.text?.length <= policy.legacyEntityNameChars && !/[\r\n]/u.test(entry.text)) names.push(entry.text);
  return names.map(normalize).filter(Boolean);
}

// Each episode competes once. The representative is the actual highest-scoring original,
// not the beginning of its round. Standalone originals and entries remain isolated.
function liftSeeds(seeds, view, policy) {
  const nodes = new Map();
  for (const seed of seeds) {
    const { record, score } = seed;
    const index = record.kind === 'raw' ? view?.byRaw.get(record.id) : undefined;
    const episodeId = index === undefined ? null : view.episodes[index].episodeId;
    const key = episodeId ?? `${record.kind === 'raw' ? 'raw' : 'entry'}:${record.id}`;
    let node = nodes.get(key);
    if (!node) {
      node = { key, record, episodeId, seedKind: seed.seedKind, via: 'seed', best: score, sum: 0,
        ...(seed.unigramOnly === undefined ? {} : { unigramOnly: seed.unigramOnly }) };
      nodes.set(key, node);
    }
    // Classify support for the whole episode, including seeds that did not become its representative.
    if (seed.unigramOnly === false) node.unigramOnly = false;
    node.sum += score;
    if (score > node.best || (score === node.best && record.id < node.record.id)) {
      node.best = score;
      node.record = record;
      node.seedKind = seed.seedKind;
    }
  }
  for (const node of nodes.values()) node.score = node.best + policy.secondarySeedWeight * (node.sum - node.best);
  return [...nodes.values()].sort(byScore);
}

export function isOwnerRelation(edge) {
  return edge.kind === 'relation' && edge.from === 'self' && /^(?:主人|用户|先生|owner|user)$/iu.test(edge.rel);
}

function graphFor(store, view, { raws, entries, allowed, eligibleEntry, policy }) {
  const episodes = new Map(view.episodes.map(episode => [episode.episodeId, episode]));
  const core = entries.filter(record => record.pool === 'c' && record.status === 'active'
    && (record.kind === 'entity' || record.kind === 'relation') && eligibleEntry(record));
  const people = new Set(core.filter(record => record.kind === 'entity').map(record => record.id));
  people.add('self');
  const terminals = new Set(['self']);
  const relations = new Map();
  function addRelation(source, target, type, weight) {
    if (!relations.has(source)) relations.set(source, []);
    relations.get(source).push({ target, type, weight });
  }
  for (const edge of core) {
    if (edge.kind !== 'relation' || !people.has(edge.from) || !people.has(edge.to)) continue;
    if (isOwnerRelation(edge)) terminals.add(edge.to);
    addRelation(edge.from, edge.to, 'relation-forward', policy.relationForwardWeight);
    addRelation(edge.to, edge.from, 'relation-reverse', policy.relationReverseWeight);
  }
  const aliases = new Map();
  for (const entry of core) {
    if (entry.kind !== 'entity' || terminals.has(entry.id)) continue;
    for (const name of entityNames(entry, policy)) addToSet(aliases, name, entry.id);
  }

  const representatives = new Map(), episodePeople = new Map(), personEpisodes = new Map();
  for (const raw of raws) {
    const index = view.byRaw.get(raw.id);
    if (index === undefined || !allowed(raw)) continue;
    const episodeId = view.episodes[index].episodeId;
    // No lexical match exists on a spread-only episode. Use its earliest eligible human
    // original, or its earliest eligible assistant original when no human one survives.
    const prior = representatives.get(episodeId);
    const roleWins = raw.role === 'user' && prior?.role !== 'user';
    const timeWins = prior?.role === raw.role && (raw.recordedAt < prior.recordedAt
      || (raw.recordedAt === prior.recordedAt && raw.id < prior.id));
    if (!prior || roleWins || timeWins) representatives.set(episodeId, raw);

    const mentions = new Set();
    for (const label of raw.entities ?? []) {
      if (people.has(label)) mentions.add(label);
      for (const person of aliases.get(normalize(label)) ?? []) mentions.add(person);
    }
    const body = normalize(raw.text ?? '');
    for (const [alias, ids] of aliases) {
      if (body.includes(alias)) for (const id of ids) mentions.add(id);
    }
    for (const person of mentions) {
      if (terminals.has(person)) continue;
      addToSet(episodePeople, episodeId, person);
      addToSet(personEpisodes, person, episodeId);
    }
  }

  // A link/unlink decision is keyed by its event and raw anchor; a later split or merge
  // moves the still-linked anchor to its current episode.
  const episodeEvents = new Map(), eventEpisodes = new Map();
  const linked = store.db.prepare(`SELECT event_id,anchor_raw_id FROM episode_events AS e
    WHERE action='link' AND NOT EXISTS (SELECT 1 FROM episode_events AS later
      WHERE later.event_id=e.event_id AND later.anchor_raw_id=e.anchor_raw_id AND later.seq>e.seq)`).all();
  for (const row of linked) {
    const index = view.byRaw.get(row.anchor_raw_id);
    if (index === undefined) continue;
    const episodeId = view.episodes[index].episodeId;
    if (representatives.has(episodeId)) {
      addToSet(episodeEvents, episodeId, row.event_id);
      addToSet(eventEpisodes, row.event_id, episodeId);
    }
  }

  const personKey = id => `person:${id}`;
  function outgoing(key) {
    const edges = [];
    const episode = episodes.get(key);
    if (!episode) {
      const person = key.slice('person:'.length);
      for (const relation of relations.get(person) ?? []) {
        for (const target of personEpisodes.get(relation.target) ?? []) {
          edges.push({ target, type: relation.type, weight: relation.weight });
        }
      }
      return edges;
    }
    for (const eventId of episodeEvents.get(key) ?? []) {
      for (const target of eventEpisodes.get(eventId)) {
        if (target !== key) edges.push({ target, type: 'event', weight: policy.eventWeight });
      }
    }
    for (const target of [episode.prev, episode.next]) {
      if (!representatives.has(target)) continue;
      const other = episodes.get(target);
      const gap = Math.max(Date.parse(other.startAt) - Date.parse(episode.endAt), Date.parse(episode.startAt) - Date.parse(other.endAt));
      const weight = gap > policy.temporalGapMs ? policy.temporalWeight * policy.longGapWeight : policy.temporalWeight;
      edges.push({ target, type: 'time', weight });
    }
    for (const person of episodePeople.get(key) ?? []) {
      for (const target of personEpisodes.get(person)) {
        if (target !== key) edges.push({ target, type: 'person', weight: policy.personWeight });
      }
      // A different person's episode requires a second hop along an actual C relation.
      if (relations.get(person)?.some(relation => personEpisodes.has(relation.target))) {
        edges.push({ target: personKey(person), type: 'person', weight: policy.personWeight });
      }
    }
    return edges;
  }
  return { representatives, outgoing };
}

// Keep strongest individual path for explanation, sum the energy of all paths. With two
// hops, tracking each previous node is enough to prevent immediate A → B → A echoes.
function spread(seeds, graph, ceiling, policy) {
  const reached = new Map();
  let frontier = seeds.map(node => ({ key: node.key, score: node.score,
    best: { from: null, score: node.score, path: [], seedKey: node.key } }));
  for (let hop = 0; hop < policy.maxHops && frontier.length; hop++) {
    const willRelay = hop + 1 < policy.maxHops;
    const incoming = new Map();
    for (const current of frontier) {
      const edges = graph.outgoing(current.key);
      const degreeFactor = policy.hopDecay / Math.sqrt(edges.length || 1);
      for (const edge of edges) {
        // A high-degree person/event can send many paths to the same frontier node.
        // Subtract all returns to their origin at once, without expanding path pairs.
        const previous = current.best.from === edge.target ? current.second : current.best;
        if (!previous) continue;
        const score = (current.score - (current.byOrigin?.get(edge.target)?.sum ?? 0)) * edge.weight * degreeFactor;
        if (score <= 0) continue;
        let node = incoming.get(edge.target);
        if (!node) {
          node = { key: edge.target, score: 0, ...(willRelay ? { byOrigin: new Map() } : {}) };
          incoming.set(edge.target, node);
        }
        const path = { from: current.key, score: previous.score * edge.weight * degreeFactor,
          path: [...previous.path, edge.type], seedKey: previous.seedKey };
        if (!node.best || path.score > node.best.score) node.best = path;
        node.score += score;
        if (willRelay) {
          const origin = node.byOrigin.get(current.key) ?? { sum: 0, best: path };
          origin.sum += score;
          if (path.score > origin.best.score) origin.best = path;
          node.byOrigin.set(current.key, origin);
        }
      }
    }
    frontier = [];
    for (const node of incoming.values()) {
      if (node.score < policy.minSpreadRatio * ceiling) continue;
      node.scale = Math.min(1, ceiling / node.score);
      node.score = Math.min(ceiling, node.score);
      if (willRelay) frontier.push(node);
      if (!graph.representatives.has(node.key)) continue;
      const strongest = { ...node.best, score: node.best.score * node.scale };
      const prior = reached.get(node.key);
      reached.set(node.key, { score: Math.min(ceiling, node.score + (prior?.score ?? 0)),
        strongest: prior && prior.strongest.score >= strongest.score ? prior.strongest : strongest });
    }
    frontier = frontier.sort(byScore).slice(0, policy.frontierLimit);
    for (const node of frontier) {
      for (const origin of node.byOrigin.values()) {
        origin.sum *= node.scale;
        origin.best.score *= node.scale;
        if (origin.best.from !== node.best.from && (!node.second || origin.best.score > node.second.score)) node.second = origin.best;
      }
    }
  }
  return reached;
}

export function selectRecallNodes(store, { seeds, raws, entries, allowed, eligibleEntry, limit, policy, includeSpreadSeed = false }) {
  const hasRaw = seeds.some(seed => seed.record.kind === 'raw');
  const view = hasRaw && store.db ? effectiveEpisodes(store) : null;
  const ranked = liftSeeds(seeds, view, policy);
  const episodeSeeds = ranked.filter(node => node.episodeId);
  const episodeCount = episodeSeeds.length;
  if (!episodeCount) return { selected: ranked.slice(0, limit), episodeCount, spreadCount: 0 };
  const graph = graphFor(store, view, { raws, entries, allowed, eligibleEntry, policy });
  const ceiling = ranked[0].score;
  const reached = spread(episodeSeeds, graph, ceiling, policy);
  const reserved = ranked.slice(0, Math.min(policy.reservedSeeds, limit));
  const seededKeys = new Set(episodeSeeds.map(node => node.key));
  const candidates = ranked.slice(reserved.length).map(node => ({ ...node,
    score: Math.min(ceiling, node.score + (reached.get(node.key)?.score ?? 0)) }));
  let spreadCount = 0;
  for (const [key, value] of reached) {
    if (seededKeys.has(key)) continue;
    spreadCount++;
    candidates.push({ key, record: graph.representatives.get(key), score: value.score,
      via: 'spread', episodeId: key, seedKind: null, path: value.strongest.path,
      ...(includeSpreadSeed && { spreadSeedKey: value.strongest.seedKey }) });
  }
  const selected = [...reserved];
  let spreadResults = 0;
  for (const node of candidates.sort(byScore)) {
    if (selected.length >= limit) break;
    if (node.via === 'spread' && spreadResults >= policy.maxSpreadResults) continue;
    selected.push(node);
    if (node.via === 'spread') spreadResults++;
  }
  return { selected, episodeCount, spreadCount };
}
