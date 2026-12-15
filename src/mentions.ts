import { AGENT_IDS, AGENTS } from './types.ts';
import type {
  AgentId,
  Message,
  PermissionMode,
  Room,
  RoomAgentConfig,
} from './types.ts';

const MENTION_REGEX = /@(agy|codex|dsh|all)\b/gi;

/**
 * Extracts ordered, deduplicated agent targets from `@agy`, `@codex`, `@dsh`, or `@all`.
 * Optionally excludes the speaking agent so an AI cannot self-trigger.
 */
export function parseMentions(text: string, excludeAgent?: AgentId): AgentId[] {
  const result: AgentId[] = [];
  const seen = new Set<AgentId>();
  for (const match of text.matchAll(MENTION_REGEX)) {
    const token = match[1].toLowerCase();
    const candidates: readonly AgentId[] =
      token === 'all' ? AGENT_IDS : [token as AgentId];
    for (const id of candidates) {
      if (id === excludeAgent || seen.has(id)) continue;
      seen.add(id);
      result.push(id);
    }
  }
  return result;
}

/**
 * Builds the turn prompt sent to an agent CLI, including live team roles,
 * room context, recent messages, and handoff conventions.
 */
export function buildAgentPrompt(params: {
  agent: AgentId;
  room: Room;
  agentConfigs: RoomAgentConfig[];
  recentMessages: Message[];
  triggerMessage: Message;
  hasExistingSession: boolean;
}): string {
  const meta = AGENTS[params.agent];
  const myConfig = params.agentConfigs.find((c) => c.agent === params.agent);
  const myTitle = myConfig?.roleTitle ?? '自由协作';
  const myGuideline =
    myConfig?.rolePrompt || '根据群聊上下文协同完成用户安排的任务。';

  const rosterLines = params.agentConfigs.map((c) => {
    const who = `${AGENTS[c.agent].name}(@${c.agent})`;
    return `- ${who}：${c.roleTitle}${c.rolePrompt ? `（${c.rolePrompt}）` : ''}`;
  });

  const modeNote =
    params.room.permissionMode === 'edit'
      ? '当前房间允许你在工作目录内读写文件与执行验证命令。'
      : '当前房间处于只读模式，请不要修改工作目录里的文件，只做分析、讨论、方案拆解或代码审查。';

  const historyLines = params.recentMessages.slice(-16).map((m) => {
    const who =
      m.sender === 'human'
        ? '用户'
        : m.sender === 'system'
          ? '系统'
          : `${AGENTS[m.sender].name}(@${m.sender})`;
    return `[${who}] ${m.content}`;
  });

  const sessionHint = params.hasExistingSession
    ? '（本轮已接入你在此房间的历史会话，下面是自上次以来群里的最新发言。）'
    : '（这是你在此房间的新会话，下面是当前群聊上下文。）';

  const permissionInstruction = formatPermissionGuidance(params.room.permissionMode);

  return [
    `你正在参与一个本地多智能体群聊室，房间名称「${params.room.name}」。`,
    `你的身份是 ${meta.name}（@${meta.id}），当前担任岗位：【${myTitle}】。`,
    `你的职责要求：${myGuideline}`,
    `当前协作工作目录：${params.room.workspacePath}`,
    `${modeNote}${permissionInstruction}`,
    sessionHint,
    '',
    '当前群成员最新岗位分工（用户可随时动态调整，请严格按当前分工点名交接）：',
    ...rosterLines,
    '',
    '群聊协作规范：',
    '1. 发言简洁直接，优先给出结论、涉及文件路径、命令或验证结果。',
    '2. 只有在确实需要另一位成员按其当前岗位接力处理下一步时，才在回复末尾明确写出 @codex、@dsh 或 @agy；如果问题已经完结或需要等用户拍板，请不要 @ 其他智能体。',
    '3. 不要伪造未执行的命令输出或未读取的文件内容。',
    '',
    '--- 最近群聊记录 ---',
    ...historyLines,
    '--- 最新触发消息 ---',
    `[${params.triggerMessage.sender === 'human' ? '用户' : params.triggerMessage.sender}] ${params.triggerMessage.content}`,
    '',
    `现在轮到你（@${params.agent}）回复：`,
  ].join('\n');
}

function formatPermissionGuidance(mode: PermissionMode): string {
  return mode === 'edit'
    ? '修改文件前请确认范围在当前工作目录内。'
    : '如需修改代码，请向用户或当前负责编码的成员提出具体修改建议，由用户切换权限或确认后执行。';
}
