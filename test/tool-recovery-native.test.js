import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import plugin from '../lib/index.js';

const modules = process.env.FEIYU_DSH_MODULES_ROOT;
test('native DSH renders actionable missing-endpoint errors and then an exact successful inference read',
  { skip: !modules }, async t => {
    const load = name => import(pathToFileURL(join(modules, name, 'lib/index.js')).href);
    const [{ Context }, { SessionStore }, { AgentRegistry }, { SystemPrompt }, tools] = await Promise.all([
      load('cordis'), load('dsh-session'), load('dsh-agent'), load('dsh-system-prompt'), load('dsh-tools')]);
    const splitExecutor = Boolean(tools.ToolsService);
    const dataDir = mkdtempSync(join(tmpdir(), 'feiyu-native-recovery-'));
    const ctx = new Context();
    let pluginFiber, detach;
    t.after(async () => {
      try { await pluginFiber?.dispose(); detach?.(); await ctx.fiber.dispose(); }
      finally { rmSync(dataDir, { recursive: true, force: true }); }
    });
    if (splitExecutor) await ctx.plugin((await load('dsh-session-projection')).SessionProjectionRegistry);
    await ctx.plugin(SystemPrompt, { includeHarnessIdentity: false });
    await ctx.plugin(SessionStore);
    await ctx.plugin(AgentRegistry);
    await ctx.plugin(tools.ToolRuntime, splitExecutor ? {} : { mode: 'native' });
    if (splitExecutor) await ctx.plugin(await load('dsh-tool-executor-native'));
    const sessionId = 'synthetic-root';
    pluginFiber = await ctx.plugin(plugin, { dataDir, instanceId: 'native-recovery', sessionScope: 'owner',
      ownerSessionId: sessionId, toolMode: 'compact', backupEnabled: false });
    const session = ctx.sessions.create(sessionId), agent = { id: sessionId, session, ctx, options: {} };
    detach = ctx.agents.enter(agent);
    let count = 0;
    async function call(name, args, expectError = false) {
      const callId = 'call-' + ++count, signal = new AbortController().signal;
      let result;
      if (splitExecutor) {
        const batch = await ctx.tools.execute({ calls: [{ type: 'tool-call', id: callId, name, arguments: JSON.stringify(args) }],
          agent, signal, log: { turn: 1, step: count } });
        result = batch.results[0].result;
        const message = session.deriveMessages().at(-1);
        assert.equal(message.toolCallId, callId);
        assert.equal(message.isError, expectError);
        assert.deepEqual(message.content, result.content);
      } else {
        result = await ctx.tools.execute({ callId, name, arguments: args, agent, signal });
      }
      assert.equal(result.isError, expectError, JSON.stringify(result));
      const text = result.content.filter(item => item.type === 'text').map(item => item.text).join('\n');
      return expectError ? text : JSON.parse(text);
    }

    await call('memory_tools', { names: ['memory_core_write', 'memory_read'] });
    const edge = { requestId: 'add-link', id: 'night-link', expectedVersion: 0, kind: 'relation', category: 'relationship',
      from: 'self', to: 'watcher', rel: '搭档', text: '我觉得值班员可能是搭档', reason: '合成对话讨论排班',
      statementType: 'inference', inference: { reasoning: '对方协调过一次换班', uncertainty: '长期关系仍未知' } };
    const errorText = await call('memory_core_write', edge, true);
    for (const action of ['memory_search', 'memory_core_write', 'entity']) assert.ok(errorText.includes(action), errorText);
    const search = await call('memory_search', { pool: 'c', type: 'entity', q: '值班员' });
    assert.equal(search.candidates.length, 0);
    const node = await call('memory_core_write', { requestId: 'add-watcher', id: 'watcher', expectedVersion: 0,
      kind: 'entity', category: 'identity', text: '可能负责换班的人', reason: '合成对话出现换班线索',
      statementType: 'inference', inference: { reasoning: '对方提出换班', uncertainty: '尚待核对职责' } });
    assert.equal(node.committed, true);
    const saved = await call('memory_core_write', edge);
    const read = await call('memory_read', saved.read.arguments);
    assert.equal(saved.version, 1);
    assert.equal(read.id, edge.id);
    assert.equal(read.statementType, 'inference');
    assert.equal(read.inference.uncertainty, edge.inference.uncertainty);
    assert.deepEqual(read.sources, []);
  });
