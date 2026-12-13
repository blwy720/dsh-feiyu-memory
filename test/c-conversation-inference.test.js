import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryStore } from '../lib/store.js';
import { createTools } from '../lib/tools.js';
import { buildCoreData } from '../lib/lifecycle.js';
import { toolSchemas } from '../lib/index.js';

// Every test opens a new empty directory. The observations and names below are invented.
function fixture(t) {
  const dataDir = mkdtempSync(join(tmpdir(), 'feiyu-c-inference-'));
  const store = new MemoryStore({ dataDir, instanceId: 'c-inference-synthetic', timezone: 'Asia/Shanghai',
    now: () => new Date('2026-10-01T04:00:00Z') });
  t.after(() => { store.close(); rmSync(dataDir, { recursive: true, force: true }); });
  return { store, api: createTools(store) };
}

const person = {
  requestId: 'suggest-watcher', id: 'watcher', expectedVersion: 0, kind: 'entity', category: 'identity',
  text: '可能是负责星图排班的人', displayName: '星图员', aliases: ['值班员'], statementType: 'inference',
  inference: { reasoning: '聊天时反复提到替人换班', uncertainty: '也可能只是临时帮忙' }, reason: '记录肥鱼对这段对话的理解',
};
const relation = {
  requestId: 'suggest-peer', id: 'chart-peer', expectedVersion: 0, kind: 'relation', category: 'relationship',
  from: 'self', to: 'watcher', rel: '协作伙伴', text: '肥鱼觉得对方可能是协作伙伴', statementType: 'inference',
  inference: { reasoning: '对方主动分配了两项工作', uncertainty: '尚不清楚是否长期合作' }, reason: '暂记称谓',
};
function checkInference(result, expected) {
  assert.equal(result.statementType, 'inference');
  assert.equal(result.evidenceStatus, 'inference');
  assert.equal(result.inference.uncertainty, expected.inference.uncertainty);
}

test('omitting the speaker cannot silently turn a guessed relationship into the fish’s own', t => {
  const { api, store } = fixture(t);
  api.memory_core_write(person);
  const { from, ...partial } = relation;
  assert.throws(() => api.memory_core_write(partial), /from/);
  assert.equal(store.getEntry(partial.id), null);
  assert.equal(api.memory_core_write({ ...partial, from }).committed, true);
});

test('the fish can infer a relationship between the speaker and someone else, then withdraw it after clarification', t => {
  const { api, store } = fixture(t);
  const conversation = ['小时候我和小明是在同一条街上长大的。', '我们放学常去河边捞鱼。'];
  for (const [id, name] of [['speaker', '讲述者'], ['ming', '小明']]) {
    api.memory_core_write({ requestId: 'identify-' + id, id, expectedVersion: 0,
      kind: 'entity', category: 'identity', text: name, statementType: 'self_report', reason: '合成对话中提到的人物' });
  }
  // The fish supplies its interpretation. The conversation itself contains no explicit friendship statement.
  const proposal = { requestId: 'childhood-guess', id: 'speaker-ming', expectedVersion: 0,
    kind: 'relation', category: 'relationship', from: 'speaker', to: 'ming', rel: '朋友',
    text: '我推测讲述者和小明可能是朋友。', statementType: 'inference', reason: '暂记我的关系判断',
    inference: { reasoning: '讲述者说两人从小一起长大，放学后也常一起玩。', uncertainty: '也可能是亲戚或邻居，尚未说明。' } };
  assert.ok(conversation.every(line => !line.includes('朋友')));
  api.memory_core_write(proposal);
  const belief = api.memory_read({ id: proposal.id, version: 1 });
  assert.deepEqual(belief.sources, []);
  assert.deepEqual(belief.inference, proposal.inference);
  assert.deepEqual(api.memory_graph({ center: 'speaker' }).edges.map(e => [e.from, e.to, e.statementType]), [['speaker', 'ming', 'inference']]);
  assert.deepEqual(api.memory_graph({ center: 'self' }).edges, []);
  api.memory_core_write({ requestId: 'record-clarification', id: 'speaker-ming-family', expectedVersion: 0,
    kind: 'relation', category: 'relationship', from: 'speaker', to: 'ming', rel: '表兄弟',
    text: '小明是我表兄弟。', statementType: 'self_report', reason: '记录讲述者后来的说法' });
  // Kinship alone does not settle friendship. Consulting a guess cannot confirm it.
  for (let i = 0; i < 3; i++) {
    const peer = api.memory_graph({ center: 'speaker' }).edges.find(e => e.id === proposal.id);
    assert.equal(peer.statementType, 'inference');
    assert.equal(peer.version, 1);
    assert.equal(api.memory_read(peer.read.arguments).currentValidity, 'unknown');
  }
  api.memory_core({ requestId: 'withdraw-guess', id: proposal.id, expectedVersion: 1, action: 'revoke',
    reason: '后来讲述者明确说：我不把这层关系称为朋友。' });
  const [current] = api.memory_graph({ center: 'speaker' }).edges;
  assert.equal(current.rel, '表兄弟');
  assert.equal(api.memory_read({ id: current.id }).statementType, 'self_report');
  assert.equal(api.memory_read({ id: proposal.id, version: 1 }).statementType, 'inference');
  assert.equal(store.listEntries({ pool: 'a2' }).length, 0);
});

test('a conversation can establish inferred C nodes and one directed edge without originals', t => {
  const { store, api } = fixture(t);
  api.memory_core_write(person); api.memory_core_write(relation);
  assert.equal(store.listRaw().length, 0);
  const graph = api.memory_graph({ depth: 2 });
  checkInference(graph.nodes.find(node => node.id === 'watcher'), person);
  checkInference(graph.edges[0], relation);
  assert.deepEqual(graph.edges.map(({ from, to }) => [from, to]), [['self', 'watcher']]);
  assert.equal(Object.hasOwn(graph.nodes.find(node => node.id === 'self'), 'inference'), false);
  const original = api.memory_read(graph.edges[0].read.arguments);
  assert.equal(original.inference.reasoning, relation.inference.reasoning);
  assert.deepEqual(original.sources, []);
  assert.equal(store.listEntries({ pool: 'a2' }).length, 0);
});

test('a reason and uncertainty are both required; a supplied false quote is still rejected', t => {
  const { api, store } = fixture(t);
  for (const inference of [{}, { reasoning: '一条观察' }, { uncertainty: '未知' }]) {
    assert.throws(() => api.memory_core_write({ ...person, inference }), /inference/u);
  }
  assert.throws(() => api.memory_core_write({ ...person, sources: [{ rawId: 'missing', quote: '杜撰引文', support: 'supports' }] }));
  assert.throws(() => api.memory_core_write(relation), /entit|endpoint/i);
  assert.throws(() => api.memory_write({ kind: 'memory', text: person.text, statementType: 'inference' }), /statementType/);
  assert.throws(() => api.memory_a3_write({ action: 'write', statementType: 'inference' }), /statementType/);
  assert.equal(store.listEntries({ pool: 'c' }).length, 0);
});

test('reconsidering the dialogue creates a new C version and revocation preserves the old inference', t => {
  const { api } = fixture(t);
  api.memory_core_write(person); api.memory_core_write(relation);
  const revision = { ...relation, requestId: 'rethink-peer', expectedVersion: 1,
    inference: { reasoning: '提到只是一次换班', uncertainty: '长期关系仍未知' } };
  assert.equal(api.memory_core_write(revision).version, 2);
  assert.equal(api.memory_core_write(revision).duplicate, true);
  assert.throws(() => api.memory_core_write({ ...revision, requestId: 'stale-peer' }), /version/i);
  checkInference(api.memory_read({ id: relation.id, version: 1 }), relation);
  checkInference(api.memory_read({ id: relation.id, version: 2 }), revision);
  api.memory_core({ action: 'revoke', id: relation.id, expectedVersion: 2, requestId: 'withdraw-peer', reason: '撤回早先判断' });
  assert.deepEqual(api.memory_graph({}).edges, []);
  checkInference(api.memory_read({ id: relation.id, version: 1 }), relation);
});

test('prepare distinguishes inferred entities from same-name alternatives and never demands a quotation for C', t => {
  const { api } = fixture(t);
  api.memory_core_write(person);
  const { inference, ...other } = person;
  api.memory_core_write({ ...other, id: 'another-person', requestId: 'another-person', text: '另一位值班员', statementType: 'self_report' });
  const result = api.memory_prepare({ text: '星图排班', entity: '值班员', pool: 'c' });
  assert.equal(result.ambiguousEntity, true);
  assert.equal(result.written, false);
  assert.deepEqual(result.sources, []);
  assert.match(result.note, /省略原文引文/);
  checkInference(result.entities.find(item => item.id === person.id), person);
  checkInference(result.related.find(item => item.id === person.id), person);
  assert.equal(Object.hasOwn(result.entities.find(item => item.id === 'another-person'), 'inference'), false);
  assert.doesNotMatch(api.memory_prepare({ text: '星图排班', pool: 'a2' }).note, /省略原文/);
});

test('search, list, field-selected reads and budgeted fetch keep the C inference with its uncertainty', t => {
  const { api } = fixture(t);
  const long = { ...person, inference: { reasoning: '讨论排班', uncertainty: '尚'.repeat(499) + '否' } };
  api.memory_core_write(long);
  const ref = { id: long.id, version: 1 };
  checkInference(api.memory_search({ q: '星图排班', pool: 'c' }).candidates[0], long);
  checkInference(api.memory_list({ pool: 'c' }).candidates[0], long);
  checkInference(api.memory_read({ ...ref, fields: ['text'] }), long);
  checkInference(api.memory_read({ ...ref, view: 'evidence' }), long);
  const first = api.memory_fetch({ ids: [ref], fields: ['text'], budget: 800 });
  assert.equal(first.items.length, 0);
  const resumed = api.memory_fetch({ cursor: first.cursor, budget: 5000 });
  checkInference(resumed.items[0], long);
  checkInference(api.memory_fetch({ ids: [ref], fields: ['recordedAt'], budget: 5000 }).items[0], long);
});

test('on-demand guidance distinguishes optional sources from inference details and injected cards carry the caveat', t => {
  const { store, api } = fixture(t);
  assert.equal(toolSchemas.memory_core_write.required.includes('sources'), false);
  assert.deepEqual(toolSchemas.memory_core_write.properties.inference.required, ['reasoning', 'uncertainty']);
  assert.match(api.memory_prepare({ text: '星图排班', pool: 'c' }).note, /可以省略原文引文/);
  api.memory_core_write(person); api.memory_core_write(relation);
  const cards = buildCoreData(store, { selectedIds: [person.id, relation.id], maxChars: 2400 });
  assert.ok(cards.includes(person.inference.uncertainty));
  assert.ok(cards.includes(relation.inference.uncertainty));
});
