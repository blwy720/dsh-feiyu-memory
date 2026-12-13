import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryStore } from '../lib/store.js';
import { createTools } from '../lib/tools.js';

function fixture(t) {
  const dataDir = mkdtempSync(join(tmpdir(), 'feiyu-dream-title-'));
  const store = new MemoryStore({ dataDir, instanceId: 'synthetic-dream-title',
    now: () => '2026-12-08T04:00:00Z', timezone: 'Asia/Shanghai' });
  t.after(() => { store.close(); rmSync(dataDir, { recursive: true, force: true }); });
  const api = createTools(store);
  const originals = [
    ['garden', '2026-11-11', '我和阿樾小时候住在同一个院子。'],
    ['letter', '2026-11-20', '我们那时是邻居。最近搬家才交换地址。'],
    ['workshop', '2026-11-29', '同组的另一位也叫阿樾，负责调试望远镜。'],
  ];
  for (const [id, day, text] of originals) {
    store.appendRaw({ id, pool: 'a', role: 'user', text, turnId: id, sessionId: id, recordedAt: day + 'T05:00:00Z' });
  }

  function dream(rawId) {
    const { episodeId } = api.memory_episode({ action: 'locate', rawId });
    const page = api.memory_episode({ action: 'dream', episodeId, rounds: 1, requestId: 'page-' + rawId });
    assert.equal(page.rounds[0].parts[0].rawId, rawId);
    return page.dreamId;
  }
  function reflect(rawId, fields) {
    return api.memory_episode({ action: 'dream_note', dreamId: dream(rawId), rawId, ...fields });
  }
  function matches(q, options) {
    const tool = options ? createTools(store, options) : api;
    return (tool.memory_search({ q }).episodeNotes ?? []).flatMap(group => group.matches);
  }
  return { store, api, dream, reflect, matches, originals };
}

test('a title alone retrieves a dream pointer; opening it distinguishes her interpretation from the original', t => {
  const { store, api, reflect, originals } = fixture(t);
  const title = '石榴树的年轮';
  const text = '也许他们是朋友，这只是我对儿时交情的猜测。';
  const before = api.memory_search({ q: title });
  const saved = reflect('garden', { title, text, requestId: 'first-thought' });
  const result = api.memory_search({ q: title });
  assert.deepEqual(result.candidates, before.candidates);
  assert.equal(result.episodeNotes.length, 1);
  const [group] = result.episodeNotes;
  assert.deepEqual(group.matches.map(m => [m.title, m.noteSeq, m.nature]), [[title, saved.noteSeq, 'recollection']]);
  assert.ok(!JSON.stringify(group).includes(text));
  assert.ok(!JSON.stringify(group).includes(originals[0][2]));
  const { read } = group.matches[0];
  const pinned = api[read.tool](read.arguments);
  assert.deepEqual([pinned.status, pinned.noteSeq, pinned.text, pinned.anchorRawId], ['current', saved.noteSeq, text, 'garden']);
  const expanded = api[group.expand.tool](group.expand.arguments);
  assert.equal(expanded.rounds[0].parts[0].rawId, 'garden');
  const own = api.memory_episode({ action: 'locate', rawId: 'garden' }).reflections.find(n => n.seq === saved.noteSeq);
  assert.deepEqual([own.title, own.text, own.nature], [title, text, 'recollection']);
  assert.equal(store.getRaw('garden').text, originals[0][2]);
  assert.deepEqual(store.listEntries({ pool: 'c' }), []);
  assert.deepEqual(store.listEntries({ pool: 'a2' }), []);
});

test('a subsequent episode can correct a titled reflection by sequence, inherit its title, and later rename it', t => {
  const { api, dream, reflect, matches } = fixture(t);
  const original = '旧院来往';
  const updated = '搬家通信';
  const first = reflect('garden', { title: original, text: '我猜是朋友。', requestId: 'v1' });
  const correction = { action: 'dream_note', rawId: 'letter', dreamId: dream('letter'),
    revisesNoteSeq: first.noteSeq, text: '他说是邻居，亲近程度还不清楚。', requestId: 'v2' };
  const second = api.memory_episode(correction);
  assert.deepEqual(matches(original).map(n => n.noteSeq), [second.noteSeq]);
  const revised = api.memory_episode({ ...correction, title: updated, text: '只确定搬家后交换地址。',
    revisesNoteSeq: second.noteSeq, requestId: 'v3' });
  assert.deepEqual(matches(original), []);
  assert.deepEqual(matches(updated).map(n => n.noteSeq), [revised.noteSeq]);
  assert.equal(api.memory_episode(correction).duplicate, true);
  const oldPointer = { action: 'locate', noteSeq: first.noteSeq };
  assert.deepEqual(api.memory_episode(oldPointer), { noteSeq: first.noteSeq, status: 'superseded', nextNoteSeq: second.noteSeq, timeZone: 'Asia/Shanghai' });
  const historical = api.memory_episode({ ...oldPointer, includeRetracted: true });
  assert.deepEqual([historical.status, historical.text, historical.anchorRawId], ['superseded', '我猜是朋友。', 'garden']);
  assert.throws(() => api.memory_episode({ ...correction, requestId: 'stale' }));
  assert.deepEqual(matches(updated).map(n => n.noteSeq), [revised.noteSeq]);
  const [hit] = api.memory_search({ q: updated }).episodeNotes;
  assert.equal(api[hit.expand.tool](hit.expand.arguments).rounds[0].parts[0].rawId, 'letter');
  api.memory_episode({ action: 'retract_note', noteSeq: revised.noteSeq, reason: '这份认识暂时收回。' });
  assert.deepEqual(api.memory_episode({ action: 'locate', noteSeq: revised.noteSeq }), { noteSeq: revised.noteSeq, status: 'retracted', timeZone: 'Asia/Shanghai' });
  assert.deepEqual(matches(updated), []);
  assert.deepEqual(matches(original), []);
});

test('the optional hint permits a short original phrase and a title-free reflection on the same dream', t => {
  const { api, dream, matches, store } = fixture(t);
  const dreamId = dream('garden');
  const page = api.memory_episode({ action: 'dream', episodeId: api.memory_episode({ action: 'locate', rawId: 'garden' }).episodeId,
    rounds: 1, requestId: 'page-garden' });
  assert.match(page.note, /原话.*不写标题/u);
  const args = { action: 'dream_note', dreamId, rawId: 'garden', text: '同住过，关系还有待了解。' };
  const saved = api.memory_episode({ ...args, title: '阿樾和“同一个院子”', requestId: 'with-phrase' });
  assert.deepEqual(matches('同一个院子').map(n => n.noteSeq), [saved.noteSeq]);
  const other = api.memory_episode({ ...args, requestId: 'without-title' });
  assert.equal(Object.hasOwn(other, 'title'), false);
  assert.equal(store.getRaw('garden').text, '我和阿樾小时候住在同一个院子。');
});

test('unrelated same-title notes keep distinct pointers, and retracting one preserves the other', t => {
  const { api, reflect, matches } = fixture(t);
  const title = '阿樾近况';
  const first = reflect('garden', { title, text: '这里指老家的邻居。' });
  const second = reflect('workshop', { title, text: '这里指调镜的同事。' });
  const groups = api.memory_search({ q: title }).episodeNotes;
  assert.equal(groups.length, 2);
  const origins = groups.map(group => {
    const expanded = api[group.expand.tool](group.expand.arguments);
    return [group.matches[0].noteSeq, expanded.rounds[0].parts[0].rawId];
  });
  assert.deepEqual(new Map(origins), new Map([[first.noteSeq, 'garden'], [second.noteSeq, 'workshop']]));
  api.memory_episode({ action: 'retract_note', noteSeq: first.noteSeq, reason: '人物尚待确认。' });
  assert.deepEqual(matches(title).map(m => m.noteSeq), [second.noteSeq]);
});

test('title lookup leaves untitled notes and body-only queries under the existing episode search switch', t => {
  const { api, reflect, matches, store } = fixture(t);
  reflect('garden', { text: '青铜铃铛' });
  reflect('letter', { title: '信纸折痕', text: '蓝色信封' });
  api.memory_episode({ action: 'name', rawId: 'workshop', text: '陶瓷转盘' });
  for (const q of ['青铜铃铛', '蓝色信封', '陶瓷转盘', '北极光谱']) {
    assert.ok(!Object.hasOwn(api.memory_search({ q }), 'episodeNotes'));
  }
  for (const q of ['青铜铃铛', '蓝色信封', '陶瓷转盘']) {
    assert.equal(matches(q, { searchEpisodeNotes: true }).length, 1);
  }
  assert.equal(matches('信纸折痕', { searchEpisodeNotes: true }).length, 1);
  assert.deepEqual(api.memory_search({ q: '信纸折痕' }), createTools(store, { searchEpisodeNotes: false }).memory_search({ q: '信纸折痕' }));
});

test('an ordinary reflection may carry a title without manufacturing a delivered dream', t => {
  const { api, matches } = fixture(t);
  const title = '镜筒的平衡';
  api.memory_episode({ action: 'note', rawId: 'workshop', title, text: '这里想到的是另一个人。', nature: 'recollection' });
  const [hit] = matches(title);
  assert.equal(hit.title, title);
  assert.equal(hit.nature, 'recollection');
  assert.ok(Number.isSafeInteger(hit.noteSeq));
  assert.equal(hit.dreamId, undefined);
});

test('invalid titles and undelivered sources cannot leave a searchable note or revision', t => {
  const { api, dream, matches, store } = fixture(t);
  const dreamId = dream('garden');
  const write = { action: 'dream_note', rawId: 'garden', dreamId, text: '这是我自己的看法。', title: '院中旧景' };
  const credential = 'Bearer syntheticTestCredential123';
  for (const fields of [{ title: credential }, { dreamId: 'not-a-delivered-page' }, { rawId: 'letter' }, { revisesNoteSeq: 12345 }]) {
    assert.throws(() => api.memory_episode({ ...write, ...fields }));
  }
  assert.throws(() => api.memory_episode({ action: 'note', rawId: 'workshop', title: credential, text: '合成体会。', nature: 'recollection' }));
  assert.deepEqual(matches(write.title), []);
  assert.deepEqual(store.listEntries({ pool: 'c' }), []);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM episode_notes').get().n, 0);
});
