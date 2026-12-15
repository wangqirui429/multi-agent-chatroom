export type AgentId = 'agy' | 'codex' | 'dsh';
export type SenderId = 'human' | 'system' | AgentId;
export type PermissionMode = 'readonly' | 'edit';
export type JobStatus = 'queued' | 'running' | 'done' | 'failed' | 'cancelled';
export type RolePresetId =
  | 'coordinator'
  | 'coder'
  | 'reviewer'
  | 'researcher'
  | 'general'
  | 'custom';

export const AGENT_IDS: readonly AgentId[] = ['agy', 'codex', 'dsh'];

export interface RolePreset {
  id: RolePresetId;
  label: string;
  description: string;
  prompt: string;
}

export const ROLE_PRESETS: readonly RolePreset[] = [
  {
    id: 'coordinator',
    label: '主控统筹',
    description: '需求拆解、任务分派与最终验收',
    prompt: '你的分工是主控统筹、方案拆解与最终验收。优先梳理需求边界、决定由谁先做谁后做，并在最后检查整体一致性。',
  },
  {
    id: 'coder',
    label: '主力编码',
    description: '编写代码、重构与测试修复',
    prompt: '你的分工是主力编码、重构与测试修复。改动代码后尽量给出实际验证命令结果和涉及文件路径。',
  },
  {
    id: 'reviewer',
    label: '深度审查',
    description: '推理顾问、挑刺查漏与边界检查',
    prompt: '你的分工是深度推理顾问与代码审查员。重点排查逻辑漏洞、边界条件与潜在风险，直接给出具体缺陷清单。',
  },
  {
    id: 'researcher',
    label: '调研文档',
    description: '代码摸底、资料检索与文档梳理',
    prompt: '你的分工是调研与文档整理。先摸清现有代码结构、接口约束或相关资料，给出清晰结论和引用路径。',
  },
  {
    id: 'general',
    label: '自由全能',
    description: '不限定固定岗位，按群聊上下文协同',
    prompt: '你作为通用协作成员参与群聊讨论，根据当前上下文直接提供最有价值的判断、代码或建议。',
  },
  {
    id: 'custom',
    label: '自定义职责',
    description: '按你自定义的职责描述执行',
    prompt: '',
  },
];

export interface AgentMeta {
  id: AgentId;
  name: string;
  defaultPreset: RolePresetId;
  cli: string;
}

export const AGENTS: Record<AgentId, AgentMeta> = {
  agy: {
    id: 'agy',
    name: 'Antigravity',
    defaultPreset: 'coordinator',
    cli: 'agy',
  },
  codex: {
    id: 'codex',
    name: 'Codex',
    defaultPreset: 'coder',
    cli: 'codex',
  },
  dsh: {
    id: 'dsh',
    name: 'DeepSeek Harness',
    defaultPreset: 'reviewer',
    cli: 'dsh',
  },
};

export interface ModelOption {
  value: string;
  label: string;
  group?: string;
}

export interface AgentModelCatalog {
  defaultLabel: string;
  options: ModelOption[];
}

export interface RoomAgentConfig {
  roomId: string;
  agent: AgentId;
  rolePreset: RolePresetId;
  roleTitle: string;
  rolePrompt: string;
  model: string | null;
  isDefault: boolean;
  updatedAt: string;
}

export interface Room {
  id: string;
  name: string;
  workspacePath: string;
  permissionMode: PermissionMode;
  maxAutoHops: number;
  autoHopCount: number;
  paused: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface Message {
  id: string;
  roomId: string;
  sender: SenderId;
  content: string;
  mentions: AgentId[];
  jobId: string | null;
  usage: Record<string, unknown> | null;
  createdAt: string;
}

export interface Job {
  id: string;
  roomId: string;
  targetAgent: AgentId;
  triggerMessageId: string;
  hopCount: number;
  status: JobStatus;
  error: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface JobEvent {
  id: number;
  jobId: string;
  roomId: string;
  agent: AgentId;
  eventType: 'status' | 'text_delta' | 'tool' | 'error' | 'usage';
  payload: Record<string, unknown>;
  createdAt: string;
}

export interface RoomSession {
  roomId: string;
  agent: AgentId;
  sessionId: string;
  updatedAt: string;
}

export interface RunnerCallbacks {
  onStatus?: (message: string) => void;
  onTextDelta?: (delta: string, fullText: string) => void;
  onTool?: (toolName: string, info: Record<string, unknown>) => void;
  onSessionId?: (sessionId: string) => void;
}

export interface RunnerResult {
  text: string;
  sessionId: string | null;
  usage: Record<string, unknown> | null;
}

export interface AgentRunner {
  run: (
    params: {
      agent: AgentId;
      prompt: string;
      cwd: string;
      permissionMode: PermissionMode;
      sessionId: string | null;
      model?: string | null;
      signal: AbortSignal;
    },
    callbacks: RunnerCallbacks,
  ) => Promise<RunnerResult>;
}
