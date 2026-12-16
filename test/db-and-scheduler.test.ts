import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ChatDatabase } from '../src/db.ts';
import { parseMentions } from '../src/mentions.ts';
import { RoomScheduler } from '../src/scheduler.ts';
import { createAppServer } from '../src/server.ts';
import { buildCmdSpec, buildDshArgs } from '../src/runners.ts';
import type { AgentRunner } from '../src/types.ts';

function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), 'multi-agent-chat-'));
}

test('parseMentions resolves ordered unique targets and excludes speaker', () => {
  assert.deepEqual(parseMentions('请 @codex 写完后找 @dsh 检查 @codex'), ['codex', 'dsh']);
  assert.deepEqual(parseMentions('@all 一起看下', 'agy'), ['codex', 'dsh']);
  assert.deepEqual(parseMentions('没有点名'), []);
});

test('SQLite persists rooms, messages, sessions, and search across reopen', () => {
  const dir = makeTempDir();
  const dbPath = join(dir, 'chat.db');
  try {
    const db1 = new ChatDatabase(dbPath);
    const room = db1.createRoom({ name: '测试房间', workspacePath: dir });
    const msg = db1.addMessage({
      roomId: room.id,
      sender: 'codex',
      content: '已完成登录模块单元测试',
      mentions: ['dsh'],
    });
    db1.upsertSession(room.id, 'codex', 'thread-123');
    db1.close();

    const db2 = new ChatDatabase(dbPath);
    const rooms = db2.listRooms();
    assert.equal(rooms.length, 1);
    assert.equal(rooms[0].name, '测试房间');
    assert.equal(db2.getSessionId(room.id, 'codex'), 'thread-123');
    const search = db2.searchRoom(room.id, '单元测试');
    assert.equal(search.messages.length, 1);
    assert.equal(search.messages[0].id, msg.id);
    db2.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('RoomScheduler serializes execution without overlapping and enforces maxAutoHops', async () => {
  const dir = makeTempDir();
  const db = new ChatDatabase(join(dir, 'queue.db'));
  try {
    let activeCount = 0;
    let maxConcurrent = 0;
    const callOrder: string[] = [];

    const mockRunner: AgentRunner = {
      async run(params, callbacks) {
        activeCount += 1;
        maxConcurrent = Math.max(maxConcurrent, activeCount);
        callOrder.push(params.agent);
        callbacks.onSessionId?.(`${params.agent}-sess-1`);
        callbacks.onTool?.('mock_tool', { state: 'DONE' });
        await new Promise((r) => setTimeout(r, 25));
        activeCount -= 1;

        if (params.agent === 'agy') {
          return { text: '收到，请 @codex 接力处理。', sessionId: 'agy-sess-1', usage: { total_tokens: 10 } };
        }
        if (params.agent === 'codex') {
          return { text: '编码完成，请 @dsh 审查。', sessionId: 'codex-sess-1', usage: { total_tokens: 20 } };
        }
        return { text: '审查发现问题，请 @agy 拍板。', sessionId: 'dsh-sess-1', usage: { total_tokens: 15 } };
      },
    };

    const scheduler = new RoomScheduler(db, mockRunner);
    const room = db.createRoom({
      name: '防撞车测试',
      workspacePath: dir,
      maxAutoHops: 2,
    });

    scheduler.sendHumanMessage(room.id, '@agy 开始干活');

    await new Promise<void>((resolve) => {
      const check = setInterval(() => {
        const latest = db.getRoom(room.id)!;
        const jobs = db.listJobs(room.id);
        const busy = jobs.some((j) => j.status === 'queued' || j.status === 'running');
        if (latest.paused && !busy) {
          clearInterval(check);
          resolve();
        }
      }, 20);
    });

    assert.equal(maxConcurrent, 1, '同一个房间同时只能运行一个智能体进程');
    assert.deepEqual(callOrder, ['agy', 'codex', 'dsh']);
    assert.equal(db.getRoom(room.id)?.paused, true);
    const msgs = db.listMessages(room.id);
    assert.ok(msgs.some((m) => m.sender === 'system' && m.content.includes('自动接力上限 2 轮')));
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('HTTP server creates folders, rooms, sends messages, and searches', async () => {
  const dir = makeTempDir();
  const app = createAppServer({
    dbPath: join(dir, 'http.db'),
    runner: {
      async run(params) {
        return { text: `来自 ${params.agent} 的回复`, sessionId: `${params.agent}-1`, usage: null };
      },
    },
  });

  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const addr = app.server.address();
  assert.ok(addr && typeof addr === 'object');
  const base = `http://127.0.0.1:${addr.port}`;

  try {
    const mkdirRes = await fetch(`${base}/api/fs/mkdir`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ parentPath: dir, folderName: 'new-proj' }),
    });
    assert.equal(mkdirRes.status, 201);
    const mkdirData = (await mkdirRes.json()) as { path: string };
    assert.ok(existsSync(mkdirData.path));

    const roomRes = await fetch(`${base}/api/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: '新项目房间',
        workspacePath: mkdirData.path,
        permissionMode: 'readonly',
      }),
    });
    assert.equal(roomRes.status, 201);
    const { room } = (await roomRes.json()) as { room: { id: string } };

    const msgRes = await fetch(`${base}/api/rooms/${room.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: '@dsh 帮忙检查一下目录' }),
    });
    assert.equal(msgRes.status, 201);

    await new Promise((r) => setTimeout(r, 80));

    const stateRes = await fetch(`${base}/api/rooms/${room.id}/state`);
    assert.equal(stateRes.status, 200);
    const stateData = (await stateRes.json()) as { messages: Array<{ sender: string; content: string }> };
    assert.ok(stateData.messages.some((m) => m.sender === 'dsh' && m.content.includes('来自 dsh 的回复')));

    const searchRes = await fetch(`${base}/api/rooms/${room.id}/search?q=${encodeURIComponent('来自 dsh')}`);
    const searchData = (await searchRes.json()) as { messages: Array<{ id: string }> };
    assert.equal(searchData.messages.length, 1);
  } finally {
    await new Promise<void>((resolve) => app.server.close(() => resolve()));
    app.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('dynamic role switching, custom prompts, model override, default responder, and role rotation', async () => {
  const dir = makeTempDir();
  const recorded: Array<{ agent: string; prompt: string; model: string | null | undefined }> = [];
  const app = createAppServer({
    dbPath: join(dir, 'roles.db'),
    runner: {
      async run(params) {
        recorded.push({ agent: params.agent, prompt: params.prompt, model: params.model });
        return { text: `ok from ${params.agent}`, sessionId: `${params.agent}-s1`, usage: null };
      },
    },
  });

  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const addr = app.server.address();
  assert.ok(addr && typeof addr === 'object');
  const base = `http://127.0.0.1:${addr.port}`;

  try {
    const healthRes = await fetch(`${base}/api/health`);
    assert.equal(healthRes.status, 200);
    const health = (await healthRes.json()) as {
      modelCatalog: Record<string, { defaultLabel: string; options: unknown[] }>;
    };
    assert.ok(Array.isArray(health.modelCatalog.agy.options));
    assert.ok(Array.isArray(health.modelCatalog.codex.options));
    assert.ok(Array.isArray(health.modelCatalog.dsh.options));

    const roomRes = await fetch(`${base}/api/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '角色切换测试', workspacePath: dir }),
    });
    assert.equal(roomRes.status, 201);
    const { room } = (await roomRes.json()) as { room: { id: string } };

    const patchDsh = await fetch(`${base}/api/rooms/${room.id}/agents/dsh`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rolePreset: 'coder', model: 'bailian:qwen4-max', isDefault: true }),
    });
    assert.equal(patchDsh.status, 200);

    const patchCodex = await fetch(`${base}/api/rooms/${room.id}/agents/codex`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        rolePreset: 'custom',
        roleTitle: '安全审计',
        rolePrompt: '重点检查命令注入与路径穿越',
      }),
    });
    assert.equal(patchCodex.status, 200);

    const msgRes = await fetch(`${base}/api/rooms/${room.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: '请检查当前项目结构' }),
    });
    assert.equal(msgRes.status, 201);

    await new Promise((r) => setTimeout(r, 80));

    assert.equal(recorded.length, 1);
    assert.equal(recorded[0].agent, 'dsh');
    assert.equal(recorded[0].model, 'bailian:qwen4-max');
    assert.ok(recorded[0].prompt.includes('主力编码'));
    assert.ok(recorded[0].prompt.includes('@codex)：安全审计（重点检查命令注入与路径穿越）'));

    const rotateRes = await fetch(`${base}/api/rooms/${room.id}/agents/rotate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(rotateRes.status, 200);
    const rotated = (await rotateRes.json()) as {
      agentConfigs: Array<{ agent: string; roleTitle: string; isDefault: boolean; model: string | null }>;
    };
    const byAgent = new Map(rotated.agentConfigs.map((c) => [c.agent, c]));
    assert.equal(byAgent.get('agy')?.roleTitle, '主力编码');
    assert.equal(byAgent.get('agy')?.isDefault, true);
    assert.equal(byAgent.get('codex')?.roleTitle, '主控统筹');
    assert.equal(byAgent.get('dsh')?.roleTitle, '安全审计');
    assert.equal(byAgent.get('dsh')?.model, 'bailian:qwen4-max');

    const resetModelRes = await fetch(`${base}/api/rooms/${room.id}/agents/dsh`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: null }),
    });
    assert.equal(resetModelRes.status, 200);
    const resetData = (await resetModelRes.json()) as {
      agentConfigs: Array<{ agent: string; model: string | null }>;
    };
    assert.equal(resetData.agentConfigs.find((c) => c.agent === 'dsh')?.model, null);
    const stateRes = await fetch(`${base}/api/rooms/${room.id}/state`);
    const stateData = (await stateRes.json()) as { messages: Array<{ content: string }> };
    assert.ok(stateData.messages.some((m) => m.content.includes('已恢复本机默认模型')));
  } finally {
    await new Promise<void>((resolve) => app.server.close(() => resolve()));
    app.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('buildCmdSpec quotes Windows paths with spaces/trailing backslashes and buildDshArgs orders --patch before --json', () => {
  const spec = buildCmdSpec(
    'C:\\Program Files\\dsh.cmd',
    ['--cwd', 'C:\\repo with space\\', '--msg', '100%'],
    'C:\\repo with space',
    'hi',
    'win32',
  );
  assert.equal(spec.command, 'cmd.exe');
  assert.equal(spec.windowsVerbatimArguments, true);
  assert.equal(
    spec.args[3],
    '""C:\\Program Files\\dsh.cmd" --cwd "C:\\repo with space\\\\" --msg "100%""',
  );

  const dshArgs = buildDshArgs({
    patchPath: 'C:\\tmp\\patch.yml',
    sessionId: 'session-abc',
    permissionMode: 'edit',
  });
  assert.ok(dshArgs.indexOf('--patch') > 0);
  assert.ok(dshArgs.indexOf('--patch') < dshArgs.indexOf('--json'));
  assert.ok(dshArgs.indexOf('--json') < dshArgs.indexOf('--session-id'));
  assert.ok(dshArgs.indexOf('--approval-policy') > dshArgs.indexOf('--json'));
  assert.equal(dshArgs.at(-1), '-');
});

test('switching dsh model preserves existing dsh session for continuity and exposes DeepSeek official catalog', async () => {
  const dir = makeTempDir();
  const app = createAppServer({
    dbPath: join(dir, 'dsh-reset.db'),
    runner: {
      async run(params) {
        return { text: `ok ${params.agent}`, sessionId: `${params.agent}-sess`, usage: null };
      },
    },
  });

  await new Promise<void>((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const addr = app.server.address();
  assert.ok(addr && typeof addr === 'object');
  const base = `http://127.0.0.1:${addr.port}`;

  try {
    const healthRes = await fetch(`${base}/api/health`);
    const health = (await healthRes.json()) as {
      modelCatalog: {
        dsh: { options: Array<{ value: string; group?: string }> };
      };
    };
    if (existsSync(join(process.env.USERPROFILE || process.env.HOME || '', '.dsh'))) {
      assert.ok(health.modelCatalog.dsh.options.some((o) => o.value === 'deepseek-account:deepseek-flash'));
      assert.ok(health.modelCatalog.dsh.options.some((o) => o.value === 'deepseek-account:deepseek-v4-pro'));
    }

    const roomRes = await fetch(`${base}/api/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'DSH切模型重置测试', workspacePath: dir }),
    });
    const { room } = (await roomRes.json()) as { room: { id: string } };

    app.db.upsertSession(room.id, 'dsh', 'session-old-dsh');
    app.db.upsertSession(room.id, 'codex', 'thread-keep-codex');

    const patchRes = await fetch(`${base}/api/rooms/${room.id}/agents/dsh`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'deepseek-account:deepseek-v4-pro' }),
    });
    assert.equal(patchRes.status, 200);
    const patched = (await patchRes.json()) as {
      sessions: Array<{ agent: string; sessionId: string }>;
    };
    assert.equal(patched.sessions.find((s) => s.agent === 'dsh')?.sessionId, 'session-old-dsh');
    assert.equal(patched.sessions.find((s) => s.agent === 'codex')?.sessionId, 'thread-keep-codex');
  } finally {
    await new Promise<void>((resolve) => app.server.close(() => resolve()));
    app.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
