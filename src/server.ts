import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { extname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { ChatDatabase } from './db.ts';
import { cliAgentRunner, resolveAgyExecutable } from './runners.ts';
import { RoomScheduler } from './scheduler.ts';
import { AGENTS, ROLE_PRESETS } from './types.ts';
import type {
  AgentId,
  AgentModelCatalog,
  AgentRunner,
  ModelOption,
  PermissionMode,
  RolePresetId,
} from './types.ts';

const execFileAsync = promisify(execFile);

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

let agyModelsCache: ModelOption[] = [
  { value: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
  { value: 'gemini-4-neon-xhigh', label: 'Gemini 4 Neon (XHigh)' },
  { value: 'gemini-4-neon-medium', label: 'Gemini 4 Neon (Medium)' },
  { value: 'gemini-4-neon-low', label: 'Gemini 4 Neon (Low)' },
  { value: 'gemini-4-carbon-high', label: 'Gemini 4 Carbon (High)' },
  { value: 'gemini-4-carbon-medium', label: 'Gemini 4 Carbon (Medium)' },
  { value: 'gemini-4-carbon-low', label: 'Gemini 4 Carbon (Low)' },
  { value: 'gemini-4-hydrogen-high', label: 'Gemini 4 Hydrogen (High)' },
  { value: 'gemini-4-hydrogen-xhigh', label: 'Gemini 4 Hydrogen (XHigh)' },
  { value: 'gemini-4-hydrogen-medium', label: 'Gemini 4 Hydrogen (Medium)' },
  { value: 'gemini-4-hydrogen-low', label: 'Gemini 4 Hydrogen (Low)' },
  { value: 'gemini-pro-orchestrator-neon', label: 'Orchestrator (Neon)' },
  { value: 'gemini-pro-orchestrator', label: 'Orchestrator (Carbon)' },
  { value: 'gemini-pro-orchestrator-argon', label: 'Orchestrator (Argon)' },
  { value: 'claude-opus-5-5-high', label: 'Claude Opus 5.5 (High)' },
  { value: 'claude-opus-5-5-medium', label: 'Claude Opus 5.5 (Medium)' },
  { value: 'claude-opus-5-5-low', label: 'Claude Opus 5.5 (Low)' },
  { value: 'claude-sonnet-5-5-high', label: 'Claude Sonnet 5.5 (High)' },
  { value: 'claude-sonnet-5-5-medium', label: 'Claude Sonnet 5.5 (Medium)' },
  { value: 'claude-sonnet-5-5-low', label: 'Claude Sonnet 5.5 (Low)' },
];

async function refreshAgyModelsAsync(): Promise<ModelOption[]> {
  try {
    const { stdout, stderr } = await execFileAsync(resolveAgyExecutable(), ['models'], {
      timeout: 15000,
      windowsHide: true,
    });
    const parsed: ModelOption[] = [];
    for (const line of `${stdout ?? ''}\n${stderr ?? ''}`.split(/\r?\n/)) {
      const m = line.trim().match(/^([A-Za-z0-9._-]+)\t(.+)$/);
      if (m) {
        parsed.push({ value: m[1], label: m[2].trim() });
      }
    }
    if (parsed.length > 0) {
      agyModelsCache = parsed;
    }
  } catch {
    // Keep existing cache when offline or agy CLI unavailable.
  }
  return agyModelsCache;
}

const DEEPSEEK_ACCOUNT_MODELS: ReadonlyArray<readonly [string, string]> = [
  ['deepseek-flash', 'DeepSeek-V4.1-Flash'],
  ['deepseek-v4-pro', 'DeepSeek-V4-Pro'],
];

const QODER_CN_MODELS: ReadonlyArray<readonly [string, string]> = [
  ['qmodel_38max', 'Qwen3.8-Max'],
  ['qfmodel', 'Qwen3.8-Flash'],
  ['dmodel', 'DeepSeek-V4-Pro'],
  ['dfmodel', 'DeepSeek-Flash'],
  ['gmodel', 'GLM-5.3'],
  ['gfmodel', 'GLM-5.3-Flash'],
  ['kmodel_latest', 'Kimi-K3.1-Pro'],
  ['kmodel', 'Kimi-K2.8-Preview'],
  ['mmodel', 'MiniMax-M3.1-Flash'],
  ['fast', 'Fast'],
  ['ultimate', 'Ultimate'],
  ['efficient', 'Efficient'],
  ['smodel', 'Sonus'],
  ['cmodel', 'Cantus'],
];

function detectModelCatalog(): Record<AgentId, AgentModelCatalog> {
  let agyDefault = 'CLI 默认';
  try {
    const agySettingsPath = join(homedir(), '.gemini', 'antigravity-cli', 'settings.json');
    if (existsSync(agySettingsPath)) {
      const parsed = JSON.parse(readFileSync(agySettingsPath, 'utf8')) as { model?: unknown };
      if (typeof parsed.model === 'string' && parsed.model.trim()) {
        agyDefault = parsed.model.trim();
      }
    }
  } catch {
    // Ignore optional agy settings read failures.
  }

  let codexDefault = 'CLI 默认';
  const codexOptions: ModelOption[] = [];
  const codexSeen = new Set<string>();
  const addCodexOption = (value: string, label: string, group?: string) => {
    if (codexSeen.has(value)) return;
    codexSeen.add(value);
    codexOptions.push({ value, label, group });
  };
  try {
    const codexDir = join(homedir(), '.codex');
    const codexConfigPath = join(codexDir, 'config.toml');
    if (existsSync(codexConfigPath)) {
      const text = readFileSync(codexConfigPath, 'utf8');
      const modelMatch = text.match(/^\s*model\s*=\s*"([^"]+)"/m);
      const providerMatch = text.match(/^\s*model_provider\s*=\s*"([^"]+)"/m);
      if (modelMatch) {
        codexDefault = providerMatch ? `${providerMatch[1]}:${modelMatch[1]}` : modelMatch[1];
      }
    }
    const officialCachePath = join(codexDir, 'models_cache.json');
    if (existsSync(officialCachePath)) {
      const parsed = JSON.parse(readFileSync(officialCachePath, 'utf8')) as {
        models?: Array<{ slug?: string; id?: string; display_name?: string; name?: string; visibility?: string }>;
      };
      for (const m of parsed.models ?? []) {
        if (m.visibility !== 'list') continue;
        const slug = m.slug ?? m.id;
        if (!slug) continue;
        const display = m.display_name || m.name;
        const label = display && display !== slug ? `openai · ${display} (${slug})` : `openai · ${slug}`;
        addCodexOption(`openai:${slug}`, label, 'Codex 官方账号');
      }
    }
    const catalogPath = join(codexDir, 'bailian-catalog.json');
    if (existsSync(catalogPath)) {
      const parsed = JSON.parse(readFileSync(catalogPath, 'utf8')) as {
        models?: Array<{ slug?: string; id?: string }>;
      };
      for (const m of parsed.models ?? []) {
        const slug = m.slug ?? m.id;
        if (slug) {
          addCodexOption(`bailian:${slug}`, `bailian · ${slug}`, 'Bailian');
        }
      }
    }
  } catch {
    // Ignore optional codex catalog read failures.
  }

  let dshDefault = 'CLI 默认';
  const dshOptions: ModelOption[] = [];
  const dshSeen = new Set<string>();
  const dshHome = join(homedir(), '.dsh');

  const addDshOption = (value: string, label: string, group: string) => {
    if (dshSeen.has(value)) return;
    dshSeen.add(value);
    dshOptions.push({ value, label, group });
  };

  if (existsSync(dshHome)) {
    for (const [modelId, displayName] of DEEPSEEK_ACCOUNT_MODELS) {
      addDshOption(
        `deepseek-account:${modelId}`,
        `deepseek-account · ${displayName} (${modelId})`,
        'DeepSeek 官方账号',
      );
    }
  }

  for (const [filename, providerId, groupName] of [
    ['.workbuddy-catalog.json', 'workbuddy', 'WorkBuddy'],
    ['.workbuddy-ai-catalog.json', 'workbuddy-ai', 'WorkBuddy AI'],
  ] as const) {
    try {
      const wbPath = join(dshHome, filename);
      if (existsSync(wbPath)) {
        const parsed = JSON.parse(readFileSync(wbPath, 'utf8')) as {
          entries?: Record<string, { models?: Array<{ id?: string; name?: string }> }>;
        };
        for (const entry of Object.values(parsed.entries ?? {})) {
          for (const m of entry.models ?? []) {
            if (!m.id) continue;
            const display = m.name && m.name !== m.id ? `${m.name} (${m.id})` : m.id;
            addDshOption(`${providerId}:${m.id}`, `${providerId} · ${display}`, groupName);
          }
        }
      }
    } catch {
      // Ignore optional WorkBuddy catalog read failures.
    }
  }

  try {
    const headlessPkgPath = join(dshHome, 'profiles', 'headless', 'package.json');
    const qoderEnabled =
      (existsSync(headlessPkgPath) &&
        readFileSync(headlessPkgPath, 'utf8').includes('@dmh2002/dsh-connect-qoder')) ||
      existsSync(join(dshHome, '.qoder-accounts.cn.json'));
    if (qoderEnabled) {
      for (const [key, displayName] of QODER_CN_MODELS) {
        addDshOption(`qoder:${key}`, `qoder · ${displayName} (${key})`, 'Qoder');
      }
    }
  } catch {
    // Ignore optional Qoder catalog check failures.
  }

  try {
    const dshPatchPath = join(dshHome, 'profiles', 'headless', 'cordis.patch.yml');
    if (existsSync(dshPatchPath)) {
      const lines = readFileSync(dshPatchPath, 'utf8').split(/\r?\n/);
      let section = '';
      let defaultProvider = '';
      let defaultModel = '';
      let piProvider = 'bailian';
      for (const line of lines) {
        const topMatch = line.match(/^-\s+id:\s*'?([A-Za-z0-9._-]+)'?/);
        if (topMatch) {
          section = topMatch[1];
          continue;
        }
        if (section === 'agent-default-model') {
          const pm = line.match(/^\s+provider:\s*'?([A-Za-z0-9._-]+)'?/);
          const mm = line.match(/^\s+model:\s*'?([A-Za-z0-9._/-]+)'?/);
          if (pm) defaultProvider = pm[1];
          if (mm) defaultModel = mm[1];
          continue;
        }
        if (section === 'llm-pi-ai') {
          const provMatch = line.match(/^      ([A-Za-z0-9._-]+):\s*$/);
          if (provMatch) {
            piProvider = provMatch[1];
            continue;
          }
          const idMatch = line.match(/^\s+-\s+id:\s*'?([A-Za-z0-9._/-]+)'?/);
          if (idMatch) {
            addDshOption(`${piProvider}:${idMatch[1]}`, `${piProvider} · ${idMatch[1]}`, 'Bailian');
          }
          continue;
        }
        if (section === 'dsh-connect-trae') {
          const idMatch = line.match(/^\s+-\s+id:\s*'?([A-Za-z0-9._/-]+)'?/);
          if (idMatch) {
            addDshOption(`trae:${idMatch[1]}`, `trae · ${idMatch[1]}`, 'Trae');
          }
        }
      }
      if (defaultModel) {
        dshDefault = defaultProvider ? `${defaultProvider}:${defaultModel}` : defaultModel;
      }
    }
  } catch {
    // Ignore optional dsh catalog read failures.
  }

  return {
    agy: { defaultLabel: agyDefault, options: agyModelsCache },
    codex: { defaultLabel: codexDefault, options: codexOptions },
    dsh: { defaultLabel: dshDefault, options: dshOptions },
  };
}

function computeBuildId(): string {
  let maxMtime = 0;
  for (const dirName of ['src', 'public']) {
    const dirPath = join(PROJECT_ROOT, dirName);
    if (!existsSync(dirPath)) continue;
    for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      if (!/\.(ts|html|css|js)$/i.test(entry.name)) continue;
      const mtime = Math.floor(statSync(join(dirPath, entry.name)).mtimeMs);
      if (mtime > maxMtime) maxMtime = mtime;
    }
  }
  return String(maxMtime);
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
  const serverBuildId = computeBuildId();
  if (!options.runner) {
    void refreshAgyModelsAsync();
  }

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
      const pathname = url.pathname;
      const method = req.method ?? 'GET';

      if (method === 'GET' && pathname === '/api/health') {
        const modelCatalog = detectModelCatalog();
        sendJson(res, 200, {
          ok: true,
          buildId: serverBuildId,
          agents: AGENTS,
          rolePresets: ROLE_PRESETS,
          modelCatalog,
          modelSuggestions: {
            agy: modelCatalog.agy.options.map((o) => o.value),
            codex: modelCatalog.codex.options.map((o) => o.value),
            dsh: modelCatalog.dsh.options.map((o) => o.value),
          },
          defaultBrowseRoot: PROJECT_ROOT,
        });
        return;
      }

      if (method === 'GET' && pathname === '/api/models') {
        if (url.searchParams.get('refresh') === '1') {
          await refreshAgyModelsAsync();
        }
        sendJson(res, 200, { modelCatalog: detectModelCatalog() });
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
          const prevCfg = db.getAgentConfigs(roomId).find((c) => c.agent === agent);
          const agentConfigs = db.updateAgentConfig(roomId, agent, {
            rolePreset,
            roleTitle: body.roleTitle !== undefined ? String(body.roleTitle) : undefined,
            rolePrompt: body.rolePrompt !== undefined ? String(body.rolePrompt) : undefined,
            model: body.model !== undefined ? (body.model ? String(body.model) : null) : undefined,
            isDefault: body.isDefault === true,
          });
          const updated = agentConfigs.find((c) => c.agent === agent)!;
          const parts: string[] = [];
          if (
            body.rolePreset !== undefined ||
            body.roleTitle !== undefined ||
            body.rolePrompt !== undefined
          ) {
            parts.push(`分工已切换为「${updated.roleTitle}」`);
          }
          if (body.model !== undefined) {
            parts.push(updated.model ? `模型已切换为 ${updated.model}` : '已恢复本机默认模型');
            if (agent === 'dsh' && prevCfg && prevCfg.model !== updated.model && db.getSessionId(roomId, 'dsh')) {
              db.deleteSession(roomId, 'dsh');
              parts.push('已自动重置 dsh 会话以启用新模型');
            }
          }
          if (body.isDefault === true) {
            parts.push('已设为默认响应成员');
          }
          scheduler.notifyAgentConfigsChanged(
            roomId,
            `@${agent} ${parts.join('，') || '配置已更新'}`,
          );
          sendJson(res, 200, { agentConfigs, sessions: db.getSessions(roomId) });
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
