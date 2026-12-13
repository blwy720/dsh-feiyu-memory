import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import plugin, { createHostAdapter, DREAM_SECTION, WAKE_SECTION } from '../lib/index.js';

// Point this at the extracted rc.1 node_modules/@deepseek-ai. No desktop,
// persistence provider, user profile, model client or agent loop is started.
const root = process.env.FEIYU_DSH_030_MODULES_ROOT;
const load = name => import(pathToFileURL(join(root, name, 'lib/index.js')).href);

async function fixture(t, options, capture = false) {
  const [{ Context }, { SessionDataService, ArraySessionData }, { SessionStore }, { SessionProjectionRegistry },
    { buildSessionHeader, checkSessionLog }, { SystemPrompt }, { AgentRegistry }, { ToolsService }, native] =
    await Promise.all(['cordis', 'dsh-session-data', 'dsh-session-store', 'dsh-session-projection',
      'dsh-session', 'dsh-system-prompt', 'dsh-agent', 'dsh-tools', 'dsh-tool-registry-native'].map(load));
  const ctx = new Context();
  const dataDir = mkdtempSync(join(tmpdir(), 'feiyu-message-'));
  let leaveAgent, leaveSession;
  t.after(async () => {
    try { leaveAgent?.(); leaveSession?.(); await ctx.fiber.dispose(); }
    finally { rmSync(dataDir, { recursive: true, force: true }); }
  });
  for (const service of [SessionDataService, SessionProjectionRegistry, SessionStore,
    SystemPrompt, AgentRegistry, ToolsService, native]) {
    assert.equal((await ctx.plugin(service)).state, 2, service.name);
  }
  const id = 'synthetic-root';
  // Only root identity is stubbed. The prompt, event and tool paths are real.
  ctx.provide('subagents', { rootOf: agent => agent.id === id ? agent : undefined });
  let adapter;
  const subject = capture ? { ...plugin, apply: (context, config) => {
    adapter = createHostAdapter(context, config);
    return adapter.close;
  } } : plugin;
  const fiber = await ctx.plugin(subject, { instanceId: 'fixture', dataDir, backupEnabled: false,
    sessionScope: 'profile', ...options });
  assert.equal(fiber.state, 2);
  const log = checkSessionLog(id, buildSessionHeader(id), undefined, 0, 'snapshot');
  const session = ctx.sessions.prepare(new ArraySessionData(log, ctx.sessionData), { mode: 'create' });
  leaveSession = ctx.sessions.enter(session);
  ctx.sessions.announce(session);
  const agent = { id, session, ctx, options: {} };
  leaveAgent = ctx.agents.enter(agent);
  session.append('turn/start', { turn: 1 });
  session.append('user/message', { id: 'synthetic-input', role: 'user', source: { kind: 'user' },
    content: [{ type: 'text', text: '上次合成天文台的测绘做到哪了？' }] }, { surfaceOp: 'append' });

  const assemble = () => ctx.systemPrompt.assemble({ agent, scope: agent, session });
  return { ctx, agent, session, adapter, assemble };
}

for (const participation of ['interactive', 'solitude']) for (const recallChannel of ['section', 'context']) {
  test(`DSH 0.3 system/message accepts ${participation} + ${recallChannel} and keeps tools available`,
    { skip: !root }, async t => {
      const { ctx, agent, session, assemble } = await fixture(t, { participation, recallChannel });
      const assembly = await assemble();
      assert.ok(assembly.tools.some(tool => tool.name === 'memory_search'));
      const updates = assembly.systemUpdates(false);
      const contributed = updates.flatMap(({ message }) => message.source.sections)
        .filter(section => section.name.startsWith('feiyu-memory:'));
      assert.ok(contributed.some(section => section.name === WAKE_SECTION), 'must exercise a real plugin write');
      const before = session.seq;
      for (const { message, intent } of updates) {
        session.append('system/message', { turn: 1, step: 1, message }, intent);
      }
      assert.equal(session.seq, before + updates.length);
      assert.ok(contributed.every(section => Number.isFinite(section.order)));
      assert.deepEqual((await assemble()).systemUpdates(true), [], 'retry must not replay committed messages');
      for (const name of ['memory_list', 'memory_search']) assert.ok(ctx.tools.get(name, agent));
      const batch = await ctx.tools.execute({ agent, signal: new AbortController().signal,
        calls: [{ type: 'tool-call', id: 'synthetic-query', name: 'memory_search', arguments: '{"q":"合成天文台"}' }] });
      assert.equal(batch.results.length, 1);
      assert.equal(batch.results[0].result.isError, false);
    });
}

for (const toolMode of ['compact', 'compatible']) {
  test(`DSH 0.3 honors suppressed first-turn dreams and admits one exact ${toolMode} note`, { skip: !root }, async t => {
    const { ctx, agent, session, adapter, assemble } = await fixture(t, {
      participation: 'interactive', recallChannel: 'section', reviewDream: 'first_turn',
      toolMode, toolRegistration: 'static', autoRecall: false,
    }, true);
    adapter.store.appendRaw({ id: 'past', pool: 'a', role: 'user', sessionId: 'earlier', turnId: '1',
      recordedAt: new Date(Date.now() - 86400000).toISOString(), text: '合成旧记录，昨天观测了一颗彗星。' });
    const receipts = () => adapter.store.db.prepare('SELECT COUNT(*) n FROM episode_reads').get().n;
    const submit = assembly => {
      const updates = assembly.systemUpdates(false);
      assert.ok(updates.length);
      for (const { message, intent } of updates) session.append('system/message', { turn: 1, step: 1, message }, intent);
    };
    const dispose = ctx.systemPrompt.section({ name: 'fixture:override', order: 50, complete: true, text: 'Synthetic override' });
    const suppressed = await assemble();
    assert.ok(!suppressed.sections.some(s => s.name === DREAM_SECTION));
    submit(suppressed);
    assert.equal(receipts(), 0);
    await dispose();
    const visible = await assemble();
    assert.ok(visible.sections.some(s => s.name === DREAM_SECTION));
    assert.equal(receipts(), 0);
    submit(visible);
    assert.equal(receipts(), 1);
    const { dreamId } = adapter.store.db.prepare('SELECT dream_id AS dreamId FROM dream_log').get();
    const args = { dreamId, rawId: 'past', title: '彗星和夜空', text: '我对观测的回想。',
      ...(toolMode === 'compatible' ? { action: 'note', nature: 'recollection' } : { action: 'dream_note' }) };
    const batch = await ctx.tools.execute({ agent, signal: new AbortController().signal,
      calls: [{ type: 'tool-call', id: 'remember', name: 'memory_episode', arguments: JSON.stringify(args) }] });
    assert.equal(batch.results[0].result.isError, false);
    assert.equal(adapter.store.db.prepare('SELECT COUNT(*) n FROM episode_notes').get().n, 1);
  });
}
