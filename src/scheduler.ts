import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { ChatDatabase } from './db.ts';
import { buildAgentPrompt, parseMentions } from './mentions.ts';
import type { AgentId, AgentRunner, Job, Message, Room } from './types.ts';

export type RoomEventListener = (event: {
  type: string;
  roomId: string;
  data: unknown;
}) => void;

function normalizeWorkspaceKey(workspacePath: string): string {
  return resolve(workspacePath).toLowerCase();
}

/**
 * Coordinates sequential FIFO execution per room and per workspace directory,
 * enforcing anti-loop hop caps and live cancellation.
 */
export class RoomScheduler {
  private readonly db: ChatDatabase;
  private readonly runner: AgentRunner;
  private readonly listeners = new Set<RoomEventListener>();
  private readonly activeControllers = new Map<string, AbortController>();
  private readonly activeRooms = new Set<string>();
  private readonly activeWorkspaces = new Set<string>();

  constructor(db: ChatDatabase, runner: AgentRunner) {
    this.db = db;
    this.runner = runner;
    this.db.recoverStaleRunningJobs();
  }

  subscribe(listener: RoomEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(roomId: string, type: string, data: unknown): void {
    for (const listener of this.listeners) {
      try {
        listener({ type, roomId, data });
      } catch {
        // Ignore broken SSE client listeners.
      }
    }
  }

  sendHumanMessage(roomId: string, content: string): {
    message: Message;
    enqueued: Job[];
  } {
    const trimmed = content.trim();
    if (!trimmed) {
      throw new Error('消息内容不能为空');
    }
    const room = this.db.getRoom(roomId);
    if (!room) {
      throw new Error('房间不存在');
    }

    const updatedRoom = this.db.updateRoom(roomId, {
      paused: false,
      autoHopCount: 0,
    })!;
    this.emit(roomId, 'room_updated', updatedRoom);

    const parsed = parseMentions(trimmed);
    const configs = this.db.getAgentConfigs(roomId);
    const defaultAgent = configs.find((c) => c.isDefault)?.agent ?? 'agy';
    const targets: AgentId[] = parsed.length > 0 ? parsed : [defaultAgent];

    const message = this.db.addMessage({
      roomId,
      sender: 'human',
      content: trimmed,
      mentions: targets,
    });
    this.emit(roomId, 'message_created', message);

    const enqueued = targets.map((agent) =>
      this.db.enqueueJob({
        roomId,
        targetAgent: agent,
        triggerMessageId: message.id,
        hopCount: 0,
      }),
    );
    this.emit(roomId, 'jobs_updated', this.db.listJobs(roomId));
    this.kick(roomId);

    return { message, enqueued };
  }

  pauseRoom(roomId: string): { room: Room; cancelledQueued: number } {
    const room = this.db.updateRoom(roomId, { paused: true });
    if (!room) throw new Error('房间不存在');

    const active = this.activeControllers.get(roomId);
    if (active) {
      active.abort();
    }
    const cancelledQueued = this.db.cancelQueuedJobs(roomId);
    const sysMsg = this.db.addMessage({
      roomId,
      sender: 'system',
      content: '已暂停自动接力并停止当前排队任务。',
    });

    this.emit(roomId, 'room_updated', room);
    this.emit(roomId, 'message_created', sysMsg);
    this.emit(roomId, 'jobs_updated', this.db.listJobs(roomId));
    return { room, cancelledQueued };
  }

  resumeRoom(roomId: string): Room {
    const room = this.db.updateRoom(roomId, { paused: false, autoHopCount: 0 });
    if (!room) throw new Error('房间不存在');
    this.emit(roomId, 'room_updated', room);
    this.kick(roomId);
    return room;
  }

  notifyAgentConfigsChanged(roomId: string, noticeText: string): void {
    const configs = this.db.getAgentConfigs(roomId);
    const sysMsg = this.db.addMessage({
      roomId,
      sender: 'system',
      content: noticeText,
    });
    this.emit(roomId, 'agent_configs_updated', configs);
    this.emit(roomId, 'message_created', sysMsg);
  }

  kick(roomId: string): void {
    if (this.activeRooms.has(roomId)) return;
    void this.processLoop(roomId);
  }

  private async processLoop(roomId: string): Promise<void> {
    if (this.activeRooms.has(roomId)) return;
    this.activeRooms.add(roomId);
    try {
      while (true) {
        const room = this.db.getRoom(roomId);
        if (!room || room.paused) break;

        const wsKey = normalizeWorkspaceKey(room.workspacePath);
        if (this.activeWorkspaces.has(wsKey)) {
          await new Promise((r) => setTimeout(r, 250));
          continue;
        }

        const job = this.db.claimNextJob(roomId);
        if (!job) break;

        this.activeWorkspaces.add(wsKey);
        try {
          await this.executeJob(room, job);
        } finally {
          this.activeWorkspaces.delete(wsKey);
        }
      }
    } finally {
      this.activeRooms.delete(roomId);
      // Re-check once in case a new job arrived just as we exited.
      const latest = this.db.getRoom(roomId);
      const pending = this.db
        .listJobs(roomId, 20)
        .some((j) => j.status === 'queued');
      if (latest && !latest.paused && pending) {
        this.kick(roomId);
      }
    }
  }

  private async executeJob(room: Room, job: Job): Promise<void> {
    this.emit(room.id, 'jobs_updated', this.db.listJobs(room.id));
    this.emit(room.id, 'stream_start', {
      jobId: job.id,
      agent: job.targetAgent,
    });

    if (!existsSync(room.workspacePath)) {
      const msg = `工作目录不存在：${room.workspacePath}`;
      this.db.finishJob(job.id, 'failed', msg);
      const errEvent = this.db.appendJobEvent({
        jobId: job.id,
        roomId: room.id,
        agent: job.targetAgent,
        eventType: 'error',
        payload: { message: msg },
      });
      this.emit(room.id, 'job_event', errEvent);
      const sysMsg = this.db.addMessage({
        roomId: room.id,
        sender: 'system',
        content: `@${job.targetAgent} 启动失败：${msg}`,
        jobId: job.id,
      });
      this.emit(room.id, 'message_created', sysMsg);
      this.emit(room.id, 'jobs_updated', this.db.listJobs(room.id));
      this.emit(room.id, 'stream_end', { jobId: job.id, agent: job.targetAgent });
      return;
    }

    const controller = new AbortController();
    this.activeControllers.set(room.id, controller);

    try {
      const recentMessages = this.db.listMessages(room.id, 30);
      const agentConfigs = this.db.getAgentConfigs(room.id);
      const myConfig = agentConfigs.find((c) => c.agent === job.targetAgent);
      const triggerMessage =
        recentMessages.find((m) => m.id === job.triggerMessageId) ??
        recentMessages[recentMessages.length - 1];
      const existingSessionId = this.db.getSessionId(room.id, job.targetAgent);

      const prompt = buildAgentPrompt({
        agent: job.targetAgent,
        room,
        agentConfigs,
        recentMessages,
        triggerMessage,
        hasExistingSession: Boolean(existingSessionId),
      });

      const result = await this.runner.run(
        {
          agent: job.targetAgent,
          prompt,
          cwd: room.workspacePath,
          permissionMode: room.permissionMode,
          sessionId: existingSessionId,
          model: myConfig?.model ?? null,
          signal: controller.signal,
        },
        {
          onSessionId: (sessionId) => {
            this.db.upsertSession(room.id, job.targetAgent, sessionId);
            this.emit(room.id, 'sessions_updated', this.db.getSessions(room.id));
          },
          onStatus: (message) => {
            const ev = this.db.appendJobEvent({
              jobId: job.id,
              roomId: room.id,
              agent: job.targetAgent,
              eventType: 'status',
              payload: { message },
            });
            this.emit(room.id, 'job_event', ev);
          },
          onTool: (toolName, info) => {
            const ev = this.db.appendJobEvent({
              jobId: job.id,
              roomId: room.id,
              agent: job.targetAgent,
              eventType: 'tool',
              payload: { toolName, ...info },
            });
            this.emit(room.id, 'job_event', ev);
          },
          onTextDelta: (delta, fullText) => {
            this.emit(room.id, 'stream_delta', {
              jobId: job.id,
              agent: job.targetAgent,
              delta,
              fullText,
            });
          },
        },
      );

      if (result.sessionId) {
        this.db.upsertSession(room.id, job.targetAgent, result.sessionId);
        this.emit(room.id, 'sessions_updated', this.db.getSessions(room.id));
      }
      if (result.usage) {
        const usageEv = this.db.appendJobEvent({
          jobId: job.id,
          roomId: room.id,
          agent: job.targetAgent,
          eventType: 'usage',
          payload: result.usage,
        });
        this.emit(room.id, 'job_event', usageEv);
      }

      this.db.finishJob(job.id, 'done');

      const mentions = parseMentions(result.text, job.targetAgent);
      const replyMessage = this.db.addMessage({
        roomId: room.id,
        sender: job.targetAgent,
        content: result.text,
        mentions,
        jobId: job.id,
        usage: result.usage,
      });
      this.emit(room.id, 'message_created', replyMessage);

      this.handleFollowupMentions(room.id, replyMessage, mentions, job.hopCount);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const isCancelled = controller.signal.aborted;
      this.db.finishJob(job.id, isCancelled ? 'cancelled' : 'failed', msg);
      const ev = this.db.appendJobEvent({
        jobId: job.id,
        roomId: room.id,
        agent: job.targetAgent,
        eventType: 'error',
        payload: { message: msg },
      });
      this.emit(room.id, 'job_event', ev);
      const sysMsg = this.db.addMessage({
        roomId: room.id,
        sender: 'system',
        content: isCancelled
          ? `@${job.targetAgent} 的当前执行已被手动终止。`
          : `@${job.targetAgent} 执行出错：${msg}`,
        jobId: job.id,
      });
      this.emit(room.id, 'message_created', sysMsg);
    } finally {
      this.activeControllers.delete(room.id);
      this.emit(room.id, 'jobs_updated', this.db.listJobs(room.id));
      this.emit(room.id, 'stream_end', { jobId: job.id, agent: job.targetAgent });
    }
  }

  private handleFollowupMentions(
    roomId: string,
    replyMessage: Message,
    mentions: AgentId[],
    currentHop: number,
  ): void {
    if (mentions.length === 0) return;

    const latestRoom = this.db.getRoom(roomId);
    if (!latestRoom || latestRoom.paused) return;

    const nextHop = currentHop + 1;
    if (nextHop > latestRoom.maxAutoHops) {
      const pausedRoom = this.db.updateRoom(roomId, {
        paused: true,
        autoHopCount: currentHop,
      })!;
      const notice = this.db.addMessage({
        roomId,
        sender: 'system',
        content: `已达到连续自动接力上限 ${latestRoom.maxAutoHops} 轮，系统自动暂停等待你拍板。你可以直接发消息继续，或调整上限。`,
      });
      this.emit(roomId, 'room_updated', pausedRoom);
      this.emit(roomId, 'message_created', notice);
      return;
    }

    const updatedRoom = this.db.updateRoom(roomId, { autoHopCount: nextHop })!;
    this.emit(roomId, 'room_updated', updatedRoom);

    for (const target of mentions) {
      this.db.enqueueJob({
        roomId,
        targetAgent: target,
        triggerMessageId: replyMessage.id,
        hopCount: nextHop,
      });
    }
    this.emit(roomId, 'jobs_updated', this.db.listJobs(roomId));
  }
}
