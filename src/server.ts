import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { extname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ChatDatabase } from './db.ts';
import { cliAgentRunner } from './runners.ts';
import { RoomScheduler } from './scheduler.ts';
import { AGENTS, ROLE_PRESETS } from './types.ts';
import type { AgentId, AgentRunner, PermissionMode, RolePresetId } from './types.ts';

const PROJECT_ROOT = resolve(fileURLToPath(import.meta.url), '../..');
const PUBLIC_DIR = join(PROJECT_ROOT, 'public');

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
};

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > 1024 * 1024) {
      throw new Error('请求体过大');
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('JSON 请求体必须是对象');
  }
  return parsed as Record<string, unknown>;
}

function resolveSafeDirectory(rawPath: string, createIfMissing: boolean): string {
  const trimmed = rawPath.trim();
  if (!trimmed) {
    throw new Error('工作目录不能为空');
  }
  if (!isAbsolute(trimmed)) {
    throw new Error('请提供绝对路径，例如 C:\\my-project');
  }
  const target = resolve(trimmed);
  if (!existsSync(target)) {
    if (!createIfMissing) {
      throw new Error(`目录不存在：${target}`);
    }
    mkdirSync(target, { recursive: true });
  }
  if (!statSync(target).isDirectory()) {
    throw new Error(`路径不是文件夹：${target}`);
  }
  return target;
}

function listSubdirectories(rawPath: string | null): {
  current: string;
  parent: string | null;
  dirs: Array<{ name: string; path: string }>;
} {
  const base = rawPath && rawPath.trim() ? resolve(rawPath.trim()) : homedir();
  if (!existsSync(base) || !statSync(base).isDirectory()) {
    throw new Error(`目录不可用：${base}`);
  }
  const parent = resolve(base, '..');
  const entries = readdirSync(base, { withFileTypes: true })
    .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
    .sort((a, b) => a.name.localeCompare(b.name))
    .slice(0, 120)
    .map((e) => ({
      name: e.name,
      path: join(base, e.name),
    }));

  return {
    current: base,
    parent: parent === base ? null : parent,
    dirs: entries,
  };
}

function detectModelSuggestions(): Record<AgentId, string[]> {
  const codexModels: string[] = [];
  const dshModels: string[] = [];
  try {
    const catalogPath = join(homedir(), '.codex', 'bailian-catalog.json');
    if (existsSync(catalogPath)) {
      const parsed = JSON.parse(readFileSync(catalogPath, 'utf8')) as {
        models?: Array<{ slug?: string; id?: string }>;
      };
      for (const m of parsed.models ?? []) {
        const slug = m.slug ?? m.id;
        if (slug) codexModels.push(`bailian:${slug}`);
      }
    }
  } catch {
    // Ignore optional catalog read failures.
  }
  try {
    const dshPatchPath = join(homedir(), '.dsh', 'profiles', 'headless', 'cordis.patch.yml');
    if (existsSync(dshPatchPath)) {
      const text = readFileSync(dshPatchPath, 'utf8');
      for (const m of text.matchAll(/^\s*-\s+id:\s*'?([A-Za-z0-9._/-]+)'?/gm)) {
        const id = m[1];
        if (!['agent-default-model', 'llm-pi-ai', 'dsh-connect-trae'].includes(id)) {
          const formatted = id.includes('/') ? `bailian:${id}` : `trae:${id}`;
          if (!dshModels.includes(formatted)) dshModels.push(formatted);
        }
      }
    }
  } catch {
    // Ignore optional dsh catalog read failures.
  }
  return {
    agy: [],
    codex: codexModels,
    dsh: dshModels.slice(0, 25),
  };
}

export interface AppServerOptions {
  dbPath?: string;
  runner?: AgentRunner;
}

/**
 * Creates the local multi-agent chatroom HTTP + SSE server and database.
 */
export function createAppServer(options: AppServerOptions = {}): {
  server: Server;
  db: ChatDatabase;
  scheduler: RoomScheduler;
} {
  const dbPath = options.dbPath ?? process.env.DB_PATH ?? join(PROJECT_ROOT, 'data', 'chatroom.db');
  const db = new ChatDatabase(dbPath);
  const scheduler = new RoomScheduler(db, options.runner ?? cliAgentRunner);

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
      const pathname = url.pathname;
      const method = req.method ?? 'GET';

      if (method === 'GET' && pathname === '/api/health') {
        sendJson(res, 200, {
          ok: true,
          agents: AGENTS,
          rolePresets: ROLE_PRESETS,
          modelSuggestions: detectModelSuggestions(),
          defaultBrowseRoot: PROJECT_ROOT,
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/shutdown') {
        for (const r of db.listRooms()) {
          if (!r.paused) {
            scheduler.pauseRoom(r.id);
          }
        }
        sendJson(res, 200, { ok: true });
        setTimeout(() => {
          server.close(() => {
            db.close();
            process.exit(0);
          });
          setTimeout(() => process.exit(0), 1000).unref();
        }, 50);
        return;
      }

      if (method === 'GET' && pathname === '/api/fs/list') {
        const result = listSubdirectories(url.searchParams.get('path'));
        sendJson(res, 200, result);
        return;
      }

      if (method === 'POST' && pathname === '/api/fs/mkdir') {
        const body = await readJsonBody(req);
        const parentPath = String(body.parentPath ?? '').trim();
        const folderName = String(body.folderName ?? '').trim();
        if (!parentPath || !folderName) {
          sendJson(res, 400, { error: '请填写父目录和新建文件夹名称' });
          return;
        }
        if (/[<>:"/\\|?*]/.test(folderName)) {
          sendJson(res, 400, { error: '文件夹名称包含非法字符' });
          return;
        }
        const created = resolveSafeDirectory(join(parentPath, folderName), true);
        sendJson(res, 201, { path: created });
        return;
      }

      if (method === 'GET' && pathname === '/api/rooms') {
        sendJson(res, 200, { rooms: db.listRooms() });
        return;
      }

      if (method === 'POST' && pathname === '/api/rooms') {
        const body = await readJsonBody(req);
        const name = String(body.name ?? '').trim();
        const rawPath = String(body.workspacePath ?? '').trim();
        const createIfMissing = Boolean(body.createIfMissing);
        const permissionMode: PermissionMode = body.permissionMode === 'edit' ? 'edit' : 'readonly';
        const maxAutoHops = Math.max(0, Math.min(20, Number(body.maxAutoHops ?? 4) || 4));
        if (!name) {
          sendJson(res, 400, { error: '房间名称不能为空' });
          return;
        }
        const workspacePath = resolveSafeDirectory(rawPath, createIfMissing);
        const room = db.createRoom({ name, workspacePath, permissionMode, maxAutoHops });
        db.addMessage({
          roomId: room.id,
          sender: 'system',
          content: `房间「${room.name}」已创建，当前工作目录：${room.workspacePath}`,
        });
        sendJson(res, 201, { room });
        return;
      }

      const roomMatch = pathname.match(/^\/api\/rooms\/([^/]+)(?:\/(.*))?$/);
      if (roomMatch) {
        const roomId = decodeURIComponent(roomMatch[1]);
        const sub = roomMatch[2] ?? '';
        const room = db.getRoom(roomId);
        if (!room) {
          sendJson(res, 404, { error: '房间不存在' });
          return;
        }

        if (method === 'PATCH' && sub === '') {
          const body = await readJsonBody(req);
          const nextPath =
            body.workspacePath !== undefined
              ? resolveSafeDirectory(String(body.workspacePath), Boolean(body.createIfMissing))
              : undefined;
          const updated = db.updateRoom(roomId, {
            name: body.name !== undefined ? String(body.name).trim() || room.name : undefined,
            workspacePath: nextPath,
            permissionMode:
              body.permissionMode === 'edit' || body.permissionMode === 'readonly'
                ? body.permissionMode
                : undefined,
            maxAutoHops:
              body.maxAutoHops !== undefined
                ? Math.max(0, Math.min(20, Number(body.maxAutoHops) || 0))
                : undefined,
          });
          if (nextPath && nextPath !== room.workspacePath) {
            db.addMessage({
              roomId,
              sender: 'system',
              content: `工作目录已切换为：${nextPath}`,
            });
          }
          sendJson(res, 200, { room: updated });
          return;
        }

        if (method === 'GET' && sub === 'state') {
          sendJson(res, 200, {
            room,
            messages: db.listMessages(roomId),
            jobs: db.listJobs(roomId),
            events: db.listJobEvents(roomId),
            sessions: db.getSessions(roomId),
            agentConfigs: db.getAgentConfigs(roomId),
          });
          return;
        }

        const agentConfigMatch = sub.match(/^agents\/(agy|codex|dsh)$/);
        if (method === 'PATCH' && agentConfigMatch) {
          const agent = agentConfigMatch[1] as AgentId;
          const body = await readJsonBody(req);
          const validPresets = new Set(ROLE_PRESETS.map((p) => p.id));
          const rolePreset =
            typeof body.rolePreset === 'string' && validPresets.has(body.rolePreset as RolePresetId)
              ? (body.rolePreset as RolePresetId)
              : undefined;
          const agentConfigs = db.updateAgentConfig(roomId, agent, {
            rolePreset,
            roleTitle: body.roleTitle !== undefined ? String(body.roleTitle) : undefined,
            rolePrompt: body.rolePrompt !== undefined ? String(body.rolePrompt) : undefined,
            model: body.model !== undefined ? (body.model ? String(body.model) : null) : undefined,
            isDefault: body.isDefault === true,
          });
          const updated = agentConfigs.find((c) => c.agent === agent)!;
          const parts = [`@${agent} 分工已切换为「${updated.roleTitle}」`];
          if (updated.model) parts.push(`模型：${updated.model}`);
          if (body.isDefault === true) parts.push('并设为默认响应成员');
          scheduler.notifyAgentConfigsChanged(roomId, parts.join('，'));
          sendJson(res, 200, { agentConfigs });
          return;
        }

        if (method === 'POST' && sub === 'agents/rotate') {
          const current = db.getAgentConfigs(roomId);
          const agyCfg = current.find((c) => c.agent === 'agy')!;
          const codexCfg = current.find((c) => c.agent === 'codex')!;
          const dshCfg = current.find((c) => c.agent === 'dsh')!;
          const assignments: Array<{ target: AgentId; source: typeof agyCfg }> = [
            { target: 'agy', source: dshCfg },
            { target: 'codex', source: agyCfg },
            { target: 'dsh', source: codexCfg },
          ];
          for (const { target, source } of assignments.filter((a) => !a.source.isDefault)) {
            db.updateAgentConfig(roomId, target, {
              rolePreset: source.rolePreset,
              roleTitle: source.roleTitle,
              rolePrompt: source.rolePrompt,
              isDefault: false,
            });
          }
          for (const { target, source } of assignments.filter((a) => a.source.isDefault)) {
            db.updateAgentConfig(roomId, target, {
              rolePreset: source.rolePreset,
              roleTitle: source.roleTitle,
              rolePrompt: source.rolePrompt,
              isDefault: true,
            });
          }
          const agentConfigs = db.getAgentConfigs(roomId);
          const summary = agentConfigs
            .map((c) => `@${c.agent}→${c.roleTitle}`)
            .join('，');
          scheduler.notifyAgentConfigsChanged(roomId, `已顺时针轮换分工：${summary}`);
          sendJson(res, 200, { agentConfigs });
          return;
        }

        if (method === 'GET' && sub === 'search') {
          const q = (url.searchParams.get('q') ?? '').trim();
          if (!q) {
            sendJson(res, 200, { messages: [], events: [] });
            return;
          }
          sendJson(res, 200, db.searchRoom(roomId, q));
          return;
        }

        if (method === 'POST' && sub === 'messages') {
          const body = await readJsonBody(req);
          const content = String(body.content ?? '');
          const result = scheduler.sendHumanMessage(roomId, content);
          sendJson(res, 201, result);
          return;
        }

        if (method === 'POST' && sub === 'pause') {
          const result = scheduler.pauseRoom(roomId);
          sendJson(res, 200, result);
          return;
        }

        if (method === 'POST' && sub === 'resume') {
          const updated = scheduler.resumeRoom(roomId);
          sendJson(res, 200, { room: updated });
          return;
        }

        const resetMatch = sub.match(/^sessions\/(agy|codex|dsh)\/reset$/);
        if (method === 'POST' && resetMatch) {
          const agent = resetMatch[1] as AgentId;
          db.deleteSession(roomId, agent);
          const msg = db.addMessage({
            roomId,
            sender: 'system',
            content: `已重置 @${agent} 在本房间的会话上下文，下次发言将开启新会话。`,
          });
          sendJson(res, 200, { sessions: db.getSessions(roomId), message: msg });
          return;
        }

        if (method === 'GET' && sub === 'events') {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive',
          });
          res.write(`event: ready\ndata: ${JSON.stringify({ roomId })}\n\n`);
          const unsubscribe = scheduler.subscribe((ev) => {
            if (ev.roomId !== roomId) return;
            res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev.data)}\n\n`);
          });
          const heartbeat = setInterval(() => {
            res.write(': ping\n\n');
          }, 15000);
          req.on('close', () => {
            clearInterval(heartbeat);
            unsubscribe();
          });
          return;
        }
      }

      if (method === 'GET') {
        const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
        const filePath = resolve(PUBLIC_DIR, rel);
        if (filePath.startsWith(PUBLIC_DIR) && existsSync(filePath) && statSync(filePath).isFile()) {
          const ext = extname(filePath);
          res.writeHead(200, {
            'Content-Type': MIME_TYPES[ext] ?? 'application/octet-stream',
            'Cache-Control': 'no-store',
          });
          res.end(readFileSync(filePath));
          return;
        }
      }

      sendJson(res, 404, { error: 'Not Found' });
    } catch (error) {
      const message = error instanceof Error ? error.message : '服务器内部错误';
      sendJson(res, 400, { error: message });
    }
  });

  return { server, db, scheduler };
}

const isEntrypoint =
  process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntrypoint) {
  const port = Number(process.env.PORT ?? 3210);
  const host = process.env.HOST ?? '127.0.0.1';
  const { server } = createAppServer();
  server.listen(port, host, () => {
    console.log(`本地多智能体群聊室已启动: http://${host}:${port}`);
  });
}
