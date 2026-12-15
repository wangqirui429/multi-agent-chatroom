import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { AGENT_IDS, AGENTS, ROLE_PRESETS } from './types.ts';
import type {
  AgentId,
  Job,
  JobEvent,
  JobStatus,
  Message,
  PermissionMode,
  RolePresetId,
  Room,
  RoomAgentConfig,
  RoomSession,
  SenderId,
} from './types.ts';

interface RoomRow {
  id: string;
  name: string;
  workspace_path: string;
  permission_mode: string;
  max_auto_hops: number;
  auto_hop_count: number;
  paused: number;
  created_at: string;
  updated_at: string;
}

interface MessageRow {
  id: string;
  room_id: string;
  sender: string;
  content: string;
  mentions_json: string;
  job_id: string | null;
  usage_json: string | null;
  created_at: string;
}

interface JobRow {
  id: string;
  room_id: string;
  target_agent: string;
  trigger_message_id: string;
  hop_count: number;
  status: string;
  error: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
}

interface JobEventRow {
  id: number;
  job_id: string;
  room_id: string;
  agent: string;
  event_type: string;
  payload_json: string;
  created_at: string;
}

interface SessionRow {
  room_id: string;
  agent: string;
  session_id: string;
  updated_at: string;
}

interface AgentConfigRow {
  room_id: string;
  agent: string;
  role_preset: string;
  role_title: string;
  role_prompt: string;
  model: string | null;
  is_default: number;
  updated_at: string;
}

function defaultAgentConfig(roomId: string, agent: AgentId): RoomAgentConfig {
  const presetId = AGENTS[agent].defaultPreset;
  const preset = ROLE_PRESETS.find((p) => p.id === presetId) ?? ROLE_PRESETS[0];
  return {
    roomId,
    agent,
    rolePreset: preset.id,
    roleTitle: preset.label,
    rolePrompt: preset.prompt,
    model: null,
    isDefault: agent === 'agy',
    updatedAt: nowIso(),
  };
}

function mapAgentConfig(row: AgentConfigRow): RoomAgentConfig {
  return {
    roomId: row.room_id,
    agent: row.agent as AgentId,
    rolePreset: row.role_preset as RolePresetId,
    roleTitle: row.role_title,
    rolePrompt: row.role_prompt,
    model: row.model ?? null,
    isDefault: Boolean(row.is_default),
    updatedAt: row.updated_at,
  };
}

function nowIso(): string {
  return new Date().toISOString();
}

function mapRoom(row: RoomRow): Room {
  return {
    id: row.id,
    name: row.name,
    workspacePath: row.workspace_path,
    permissionMode: row.permission_mode === 'edit' ? 'edit' : 'readonly',
    maxAutoHops: row.max_auto_hops,
    autoHopCount: row.auto_hop_count,
    paused: Boolean(row.paused),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapMessage(row: MessageRow): Message {
  return {
    id: row.id,
    roomId: row.room_id,
    sender: row.sender as SenderId,
    content: row.content,
    mentions: JSON.parse(row.mentions_json) as AgentId[],
    jobId: row.job_id,
    usage: row.usage_json ? (JSON.parse(row.usage_json) as Record<string, unknown>) : null,
    createdAt: row.created_at,
  };
}

function mapJob(row: JobRow): Job {
  return {
    id: row.id,
    roomId: row.room_id,
    targetAgent: row.target_agent as AgentId,
    triggerMessageId: row.trigger_message_id,
    hopCount: row.hop_count,
    status: row.status as JobStatus,
    error: row.error,
    createdAt: row.created_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  };
}

function mapJobEvent(row: JobEventRow): JobEvent {
  return {
    id: row.id,
    jobId: row.job_id,
    roomId: row.room_id,
    agent: row.agent as AgentId,
    eventType: row.event_type as JobEvent['eventType'],
    payload: JSON.parse(row.payload_json) as Record<string, unknown>,
    createdAt: row.created_at,
  };
}

/**
 * Single-file SQLite persistence for chatrooms, messages, execution logs,
 * session IDs, and FIFO task queue state.
 */
export class ChatDatabase {
  private readonly db: DatabaseSync;

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS rooms (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        workspace_path TEXT NOT NULL,
        permission_mode TEXT NOT NULL DEFAULT 'readonly',
        max_auto_hops INTEGER NOT NULL DEFAULT 4,
        auto_hop_count INTEGER NOT NULL DEFAULT 0,
        paused INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
        sender TEXT NOT NULL,
        content TEXT NOT NULL,
        mentions_json TEXT NOT NULL DEFAULT '[]',
        job_id TEXT,
        usage_json TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_messages_room_created
        ON messages(room_id, created_at);

      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY,
        room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
        target_agent TEXT NOT NULL,
        trigger_message_id TEXT NOT NULL,
        hop_count INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'queued',
        error TEXT,
        created_at TEXT NOT NULL,
        started_at TEXT,
        finished_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_jobs_room_status_created
        ON jobs(room_id, status, created_at);

      CREATE TABLE IF NOT EXISTS job_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
        room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
        agent TEXT NOT NULL,
        event_type TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_job_events_room_id
        ON job_events(room_id, id);

      CREATE TABLE IF NOT EXISTS room_sessions (
        room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
        agent TEXT NOT NULL,
        session_id TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (room_id, agent)
      );

      CREATE TABLE IF NOT EXISTS room_agent_configs (
        room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
        agent TEXT NOT NULL,
        role_preset TEXT NOT NULL,
        role_title TEXT NOT NULL,
        role_prompt TEXT NOT NULL,
        model TEXT,
        is_default INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (room_id, agent)
      );
    `);
  }

  close(): void {
    this.db.close();
  }

  listRooms(): Room[] {
    const rows = this.db
      .prepare('SELECT * FROM rooms ORDER BY updated_at DESC, created_at DESC')
      .all() as unknown as RoomRow[];
    return rows.map(mapRoom);
  }

  getRoom(id: string): Room | null {
    const row = this.db
      .prepare('SELECT * FROM rooms WHERE id = ?')
      .get(id) as unknown as RoomRow | undefined;
    return row ? mapRoom(row) : null;
  }

  createRoom(input: {
    name: string;
    workspacePath: string;
    permissionMode?: PermissionMode;
    maxAutoHops?: number;
  }): Room {
    const id = randomUUID();
    const ts = nowIso();
    const permissionMode = input.permissionMode ?? 'readonly';
    const maxAutoHops = input.maxAutoHops ?? 4;
    this.db
      .prepare(
        `INSERT INTO rooms (id, name, workspace_path, permission_mode, max_auto_hops, auto_hop_count, paused, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 0, 0, ?, ?)`,
      )
      .run(id, input.name, input.workspacePath, permissionMode, maxAutoHops, ts, ts);
    return this.getRoom(id)!;
  }

  updateRoom(
    id: string,
    patch: {
      name?: string;
      workspacePath?: string;
      permissionMode?: PermissionMode;
      maxAutoHops?: number;
      autoHopCount?: number;
      paused?: boolean;
    },
  ): Room | null {
    const existing = this.getRoom(id);
    if (!existing) return null;
    const ts = nowIso();
    this.db
      .prepare(
        `UPDATE rooms
         SET name = ?, workspace_path = ?, permission_mode = ?, max_auto_hops = ?, auto_hop_count = ?, paused = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.name ?? existing.name,
        patch.workspacePath ?? existing.workspacePath,
        patch.permissionMode ?? existing.permissionMode,
        patch.maxAutoHops ?? existing.maxAutoHops,
        patch.autoHopCount ?? existing.autoHopCount,
        (patch.paused ?? existing.paused) ? 1 : 0,
        ts,
        id,
      );
    return this.getRoom(id);
  }

  touchRoom(id: string): void {
    this.db.prepare('UPDATE rooms SET updated_at = ? WHERE id = ?').run(nowIso(), id);
  }

  addMessage(input: {
    roomId: string;
    sender: SenderId;
    content: string;
    mentions?: AgentId[];
    jobId?: string | null;
    usage?: Record<string, unknown> | null;
  }): Message {
    const id = randomUUID();
    const ts = nowIso();
    this.db
      .prepare(
        `INSERT INTO messages (id, room_id, sender, content, mentions_json, job_id, usage_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.roomId,
        input.sender,
        input.content,
        JSON.stringify(input.mentions ?? []),
        input.jobId ?? null,
        input.usage ? JSON.stringify(input.usage) : null,
        ts,
      );
    this.touchRoom(input.roomId);
    const row = this.db
      .prepare('SELECT * FROM messages WHERE id = ?')
      .get(id) as unknown as MessageRow;
    return mapMessage(row);
  }

  listMessages(roomId: string, limit = 200): Message[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM (
           SELECT * FROM messages WHERE room_id = ? ORDER BY created_at DESC LIMIT ?
         ) ORDER BY created_at ASC`,
      )
      .all(roomId, limit) as unknown as MessageRow[];
    return rows.map(mapMessage);
  }

  enqueueJob(input: {
    roomId: string;
    targetAgent: AgentId;
    triggerMessageId: string;
    hopCount: number;
  }): Job {
    const id = randomUUID();
    const ts = nowIso();
    this.db
      .prepare(
        `INSERT INTO jobs (id, room_id, target_agent, trigger_message_id, hop_count, status, created_at)
         VALUES (?, ?, ?, ?, ?, 'queued', ?)`,
      )
      .run(id, input.roomId, input.targetAgent, input.triggerMessageId, input.hopCount, ts);
    return this.getJob(id)!;
  }

  getJob(id: string): Job | null {
    const row = this.db
      .prepare('SELECT * FROM jobs WHERE id = ?')
      .get(id) as unknown as JobRow | undefined;
    return row ? mapJob(row) : null;
  }

  listJobs(roomId: string, limit = 100): Job[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM (
           SELECT * FROM jobs WHERE room_id = ? ORDER BY created_at DESC LIMIT ?
         ) ORDER BY created_at ASC`,
      )
      .all(roomId, limit) as unknown as JobRow[];
    return rows.map(mapJob);
  }

  /**
   * Atomically claims the next queued job for a room only when no other job
   * in that room is currently running (anti-collision serialization).
   */
  claimNextJob(roomId: string): Job | null {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const running = this.db
        .prepare("SELECT id FROM jobs WHERE room_id = ? AND status = 'running' LIMIT 1")
        .get(roomId) as { id: string } | undefined;
      if (running) {
        this.db.exec('COMMIT');
        return null;
      }
      const next = this.db
        .prepare(
          "SELECT * FROM jobs WHERE room_id = ? AND status = 'queued' ORDER BY created_at ASC, rowid ASC LIMIT 1",
        )
        .get(roomId) as unknown as JobRow | undefined;
      if (!next) {
        this.db.exec('COMMIT');
        return null;
      }
      const ts = nowIso();
      this.db
        .prepare("UPDATE jobs SET status = 'running', started_at = ? WHERE id = ?")
        .run(ts, next.id);
      const claimed = this.db
        .prepare('SELECT * FROM jobs WHERE id = ?')
        .get(next.id) as unknown as JobRow;
      this.db.exec('COMMIT');
      return mapJob(claimed);
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  finishJob(jobId: string, status: 'done' | 'failed' | 'cancelled', error?: string): Job | null {
    this.db
      .prepare('UPDATE jobs SET status = ?, error = ?, finished_at = ? WHERE id = ?')
      .run(status, error ?? null, nowIso(), jobId);
    return this.getJob(jobId);
  }

  cancelQueuedJobs(roomId: string): number {
    const res = this.db
      .prepare(
        "UPDATE jobs SET status = 'cancelled', error = '用户暂停取消排队', finished_at = ? WHERE room_id = ? AND status = 'queued'",
      )
      .run(nowIso(), roomId);
    return Number(res.changes);
  }

  recoverStaleRunningJobs(): number {
    const res = this.db
      .prepare(
        "UPDATE jobs SET status = 'cancelled', error = '服务重启中断执行', finished_at = ? WHERE status = 'running'",
      )
      .run(nowIso());
    return Number(res.changes);
  }

  appendJobEvent(input: {
    jobId: string;
    roomId: string;
    agent: AgentId;
    eventType: JobEvent['eventType'];
    payload: Record<string, unknown>;
  }): JobEvent {
    const ts = nowIso();
    const res = this.db
      .prepare(
        `INSERT INTO job_events (job_id, room_id, agent, event_type, payload_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(input.jobId, input.roomId, input.agent, input.eventType, JSON.stringify(input.payload), ts);
    const row = this.db
      .prepare('SELECT * FROM job_events WHERE id = ?')
      .get(res.lastInsertRowid) as unknown as JobEventRow;
    return mapJobEvent(row);
  }

  listJobEvents(roomId: string, limit = 300): JobEvent[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM (
           SELECT * FROM job_events WHERE room_id = ? AND event_type != 'text_delta' ORDER BY id DESC LIMIT ?
         ) ORDER BY id ASC`,
      )
      .all(roomId, limit) as unknown as JobEventRow[];
    return rows.map(mapJobEvent);
  }

  getSessions(roomId: string): RoomSession[] {
    const rows = this.db
      .prepare('SELECT * FROM room_sessions WHERE room_id = ?')
      .all(roomId) as unknown as SessionRow[];
    return rows.map((r) => ({
      roomId: r.room_id,
      agent: r.agent as AgentId,
      sessionId: r.session_id,
      updatedAt: r.updated_at,
    }));
  }

  getSessionId(roomId: string, agent: AgentId): string | null {
    const row = this.db
      .prepare('SELECT session_id FROM room_sessions WHERE room_id = ? AND agent = ?')
      .get(roomId, agent) as { session_id: string } | undefined;
    return row?.session_id ?? null;
  }

  upsertSession(roomId: string, agent: AgentId, sessionId: string): void {
    this.db
      .prepare(
        `INSERT INTO room_sessions (room_id, agent, session_id, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(room_id, agent) DO UPDATE SET
           session_id = excluded.session_id,
           updated_at = excluded.updated_at`,
      )
      .run(roomId, agent, sessionId, nowIso());
  }

  deleteSession(roomId: string, agent: AgentId): void {
    this.db
      .prepare('DELETE FROM room_sessions WHERE room_id = ? AND agent = ?')
      .run(roomId, agent);
  }

  getAgentConfigs(roomId: string): RoomAgentConfig[] {
    const rows = this.db
      .prepare('SELECT * FROM room_agent_configs WHERE room_id = ?')
      .all(roomId) as unknown as AgentConfigRow[];
    const byAgent = new Map(rows.map((r) => [r.agent as AgentId, mapAgentConfig(r)]));
    return AGENT_IDS.map((agent) => byAgent.get(agent) ?? defaultAgentConfig(roomId, agent));
  }

  updateAgentConfig(
    roomId: string,
    agent: AgentId,
    patch: {
      rolePreset?: RolePresetId;
      roleTitle?: string;
      rolePrompt?: string;
      model?: string | null;
      isDefault?: boolean;
    },
  ): RoomAgentConfig[] {
    const existingList = this.getAgentConfigs(roomId);
    const ts = nowIso();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const cfg of existingList) {
        const isTarget = cfg.agent === agent;
        let nextPreset = cfg.rolePreset;
        let nextTitle = cfg.roleTitle;
        let nextPrompt = cfg.rolePrompt;
        let nextModel = cfg.model;
        let nextDefault = cfg.isDefault;

        if (isTarget) {
          if (patch.rolePreset !== undefined) {
            nextPreset = patch.rolePreset;
            if (patch.rolePreset !== 'custom') {
              const preset = ROLE_PRESETS.find((p) => p.id === patch.rolePreset);
              if (preset) {
                if (patch.roleTitle === undefined) nextTitle = preset.label;
                if (patch.rolePrompt === undefined) nextPrompt = preset.prompt;
              }
            }
          }
          if (patch.roleTitle !== undefined) {
            nextTitle = patch.roleTitle.trim() || nextTitle;
          }
          if (patch.rolePrompt !== undefined) {
            nextPrompt = patch.rolePrompt.trim();
          }
          if (patch.model !== undefined) {
            nextModel = patch.model && patch.model.trim() ? patch.model.trim() : null;
          }
          if (patch.isDefault === true) {
            nextDefault = true;
          }
        } else if (patch.isDefault === true) {
          nextDefault = false;
        }

        this.db
          .prepare(
            `INSERT INTO room_agent_configs (room_id, agent, role_preset, role_title, role_prompt, model, is_default, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(room_id, agent) DO UPDATE SET
               role_preset = excluded.role_preset,
               role_title = excluded.role_title,
               role_prompt = excluded.role_prompt,
               model = excluded.model,
               is_default = excluded.is_default,
               updated_at = excluded.updated_at`,
          )
          .run(roomId, cfg.agent, nextPreset, nextTitle, nextPrompt, nextModel, nextDefault ? 1 : 0, ts);
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    this.touchRoom(roomId);
    return this.getAgentConfigs(roomId);
  }

  searchRoom(roomId: string, query: string, limit = 40): { messages: Message[]; events: JobEvent[] } {
    const like = `%${query.trim()}%`;
    const msgRows = this.db
      .prepare(
        `SELECT * FROM messages WHERE room_id = ? AND content LIKE ?
         ORDER BY created_at DESC LIMIT ?`,
      )
      .all(roomId, like, limit) as unknown as MessageRow[];
    const eventRows = this.db
      .prepare(
        `SELECT * FROM job_events WHERE room_id = ? AND event_type != 'text_delta' AND payload_json LIKE ?
         ORDER BY id DESC LIMIT ?`,
      )
      .all(roomId, like, limit) as unknown as JobEventRow[];
    return {
      messages: msgRows.map(mapMessage),
      events: eventRows.map(mapJobEvent),
    };
  }
}
