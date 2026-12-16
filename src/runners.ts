import { spawn } from 'node:child_process';
import { existsSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type {
  AgentId,
  AgentRunner,
  PermissionMode,
  RunnerCallbacks,
  RunnerResult,
} from './types.ts';

export function resolveAgyExecutable(): string {
  const localAppData = process.env.LOCALAPPDATA ?? '';
  const candidate = join(localAppData, 'agy', 'bin', 'agy.exe');
  return existsSync(candidate) ? candidate : 'agy';
}

function resolveCodexExecutable(): string {
  const appData = process.env.APPDATA ?? '';
  const candidate = join(appData, 'npm', 'codex.cmd');
  return existsSync(candidate) ? candidate : 'codex.cmd';
}

function resolveDshExecutable(): string {
  const localAppData = process.env.LOCALAPPDATA ?? '';
  const candidate = join(
    localAppData,
    'Programs',
    'DeepSeek Harness',
    'resources',
    'runtime',
    'cli',
    'bin',
    'dsh.cmd',
  );
  return existsSync(candidate) ? candidate : 'dsh.cmd';
}

function killProcessTree(pid: number | undefined): void {
  if (!pid) return;
  if (process.platform === 'win32') {
    try {
      spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
    } catch {
      // Ignore best-effort tree cleanup errors.
    }
    return;
  }
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    // Ignore if already exited.
  }
}

interface SpawnSpec {
  command: string;
  args: string[];
  cwd: string;
  stdinText?: string;
  windowsVerbatimArguments?: boolean;
}

function runJsonLinesProcess(
  spec: SpawnSpec,
  signal: AbortSignal,
  onJsonLine: (obj: Record<string, unknown>) => void,
  onRawLine?: (line: string, stream: 'stdout' | 'stderr') => void,
): Promise<{ code: number | null; stderrTail: string }> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error('任务已取消'));
      return;
    }

    const child = spawn(spec.command, spec.args, {
      cwd: spec.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      windowsVerbatimArguments: spec.windowsVerbatimArguments,
    });

    const onAbort = () => {
      killProcessTree(child.pid);
    };
    signal.addEventListener('abort', onAbort, { once: true });

    let stdoutBuf = '';
    let stderrBuf = '';
    const stderrLines: string[] = [];

    const flushLine = (line: string, stream: 'stdout' | 'stderr') => {
      const trimmed = line.trim();
      if (!trimmed) return;
      if (stream === 'stdout') {
        try {
          const parsed = JSON.parse(trimmed) as unknown;
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            onJsonLine(parsed as Record<string, unknown>);
            return;
          }
        } catch {
          // Non-JSON stdout line falls through to raw logger.
        }
      } else {
        stderrLines.push(trimmed);
        if (stderrLines.length > 30) stderrLines.shift();
      }
      onRawLine?.(trimmed, stream);
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdoutBuf += chunk;
      let idx: number;
      while ((idx = stdoutBuf.indexOf('\n')) !== -1) {
        const line = stdoutBuf.slice(0, idx);
        stdoutBuf = stdoutBuf.slice(idx + 1);
        flushLine(line, 'stdout');
      }
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderrBuf += chunk;
      let idx: number;
      while ((idx = stderrBuf.indexOf('\n')) !== -1) {
        const line = stderrBuf.slice(0, idx);
        stderrBuf = stderrBuf.slice(idx + 1);
        flushLine(line, 'stderr');
      }
    });

    child.on('error', (err) => {
      signal.removeEventListener('abort', onAbort);
      reject(err);
    });

    child.on('close', (code) => {
      signal.removeEventListener('abort', onAbort);
      if (stdoutBuf) flushLine(stdoutBuf, 'stdout');
      if (stderrBuf) flushLine(stderrBuf, 'stderr');
      resolve({ code, stderrTail: stderrLines.join('\n') });
    });

    if (spec.stdinText !== undefined) {
      child.stdin.write(spec.stdinText, 'utf8');
    }
    child.stdin.end();
  });
}

function quoteWinArg(arg: string): string {
  if (arg.length > 0 && !/[\s"&|<>^()%!]/.test(arg)) return arg;
  const escaped = arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1');
  return `"${escaped}"`;
}

export function buildCmdSpec(
  executable: string,
  args: string[],
  cwd: string,
  stdinText: string,
  platform: NodeJS.Platform = process.platform,
): SpawnSpec {
  if (platform === 'win32') {
    const quoted = [executable, ...args].map(quoteWinArg).join(' ');
    return {
      command: 'cmd.exe',
      args: ['/d', '/s', '/c', `"${quoted}"`],
      cwd,
      stdinText,
      windowsVerbatimArguments: true,
    };
  }
  return { command: executable, args, cwd, stdinText };
}

export function buildDshArgs(params: {
  patchPath: string;
  sessionId: string | null;
  permissionMode: PermissionMode;
}): string[] {
  // Launcher flags (--profile, --patch) must come before app flags (--json,
  // --session-id, --approval-policy): dsh treats the first unknown token as
  // the start of the app's arguments.
  const args = ['--profile', 'headless', '--patch', params.patchPath, '--json'];
  if (params.sessionId) {
    args.push('--session-id', params.sessionId);
  }
  if (params.permissionMode === 'edit') {
    args.push('--approval-policy', 'never');
  }
  args.push('-');
  return args;
}

async function runAgy(
  params: {
    prompt: string;
    cwd: string;
    permissionMode: PermissionMode;
    sessionId: string | null;
    model?: string | null;
    signal: AbortSignal;
  },
  callbacks: RunnerCallbacks,
): Promise<RunnerResult> {
  const args = [
    `--mode=${params.permissionMode === 'edit' ? 'accept-edits' : 'plan'}`,
    '--output-format=stream-json',
  ];
  if (params.model) {
    args.push(`--model=${params.model}`);
  }
  if (params.sessionId) {
    args.push(`--resume=${params.sessionId}`);
  }
  args.push(`-p=${params.prompt}`);

  let sessionId = params.sessionId;
  let fullText = '';
  let usage: Record<string, unknown> | null = null;
  let resultResponse = '';

  const { code, stderrTail } = await runJsonLinesProcess(
    { command: resolveAgyExecutable(), args, cwd: params.cwd },
    params.signal,
    (obj) => {
      if (obj.event === 'init' && typeof obj.conversation_id === 'string') {
        sessionId = obj.conversation_id;
        callbacks.onSessionId?.(sessionId);
        callbacks.onStatus?.('已启动 Antigravity 会话');
        return;
      }
      if (obj.event === 'step_update' && obj.step_update && typeof obj.step_update === 'object') {
        const su = obj.step_update as Record<string, unknown>;
        if (typeof su.conversation_id === 'string' && !sessionId) {
          sessionId = su.conversation_id;
          callbacks.onSessionId?.(sessionId);
        }
        if (su.step_type === 'tool' && typeof su.tool_name === 'string') {
          callbacks.onTool?.(su.tool_name, {
            state: su.state,
            ...(typeof su.tool_info === 'object' && su.tool_info ? su.tool_info : {}),
          });
        }
        if (su.step_type === 'agent_response' && typeof su.text_delta === 'string') {
          fullText += su.text_delta;
          callbacks.onTextDelta?.(su.text_delta, fullText);
        }
        if (su.usage && typeof su.usage === 'object') {
          usage = su.usage as Record<string, unknown>;
        }
        return;
      }
      if (obj.event === 'result' && obj.result && typeof obj.result === 'object') {
        const res = obj.result as Record<string, unknown>;
        if (typeof res.conversation_id === 'string') {
          sessionId = res.conversation_id;
          callbacks.onSessionId?.(sessionId);
        }
        if (typeof res.response === 'string' && res.response.trim().length > 0) {
          resultResponse = res.response;
        }
        if (res.usage && typeof res.usage === 'object') {
          usage = res.usage as Record<string, unknown>;
        }
      }
    },
  );

  if (params.signal.aborted) throw new Error('任务已被用户暂停');
  const finalText = (resultResponse || fullText).trim();
  if (code !== 0 && !finalText) {
    throw new Error(`agy 退出码 ${code}${stderrTail ? `: ${stderrTail}` : ''}`);
  }
  return { text: finalText || '(空回复)', sessionId, usage };
}

async function runCodex(
  params: {
    prompt: string;
    cwd: string;
    permissionMode: PermissionMode;
    sessionId: string | null;
    model?: string | null;
    signal: AbortSignal;
  },
  callbacks: RunnerCallbacks,
): Promise<RunnerResult> {
  const modelArgs: string[] = [];
  if (params.model) {
    const colonIdx = params.model.indexOf(':');
    if (colonIdx > 0) {
      modelArgs.push('-c', `model_provider=${params.model.slice(0, colonIdx)}`);
      modelArgs.push('-m', params.model.slice(colonIdx + 1));
    } else {
      modelArgs.push('-m', params.model);
    }
  }
  const args = params.sessionId
    ? [
        'exec',
        'resume',
        params.sessionId,
        '--skip-git-repo-check',
        ...(params.permissionMode === 'edit' ? ['--dangerously-bypass-approvals-and-sandbox'] : []),
        ...modelArgs,
        '--json',
        '-',
      ]
    : [
        'exec',
        '-C',
        params.cwd,
        '--skip-git-repo-check',
        '-s',
        params.permissionMode === 'edit' ? 'workspace-write' : 'read-only',
        ...(params.permissionMode === 'edit' ? ['--approve-for-me'] : []),
        ...modelArgs,
        '--json',
        '-',
      ];

  let sessionId = params.sessionId;
  let fullText = '';
  let usage: Record<string, unknown> | null = null;
  let failureMsg = '';

  const spec = buildCmdSpec(resolveCodexExecutable(), args, params.cwd, params.prompt);
  const { code, stderrTail } = await runJsonLinesProcess(
    spec,
    params.signal,
    (obj) => {
      if (obj.type === 'thread.started' && typeof obj.thread_id === 'string') {
        sessionId = obj.thread_id;
        callbacks.onSessionId?.(sessionId);
        callbacks.onStatus?.('已连接 Codex 会话');
        return;
      }
      if ((obj.type === 'item.started' || obj.type === 'item.completed') && obj.item && typeof obj.item === 'object') {
        const item = obj.item as Record<string, unknown>;
        if (item.type === 'agent_message' && typeof item.text === 'string') {
          const prevLen = fullText.length;
          fullText = item.text;
          const delta = fullText.slice(prevLen);
          if (delta) callbacks.onTextDelta?.(delta, fullText);
          else callbacks.onTextDelta?.(fullText, fullText);
          return;
        }
        if (item.type === 'reasoning' && typeof item.text === 'string') {
          callbacks.onStatus?.(item.text.slice(0, 140));
          return;
        }
        if (typeof item.type === 'string') {
          callbacks.onTool?.(item.type, { phase: obj.type, ...item });
        }
        return;
      }
      if (obj.type === 'turn.completed' && obj.usage && typeof obj.usage === 'object') {
        usage = obj.usage as Record<string, unknown>;
        return;
      }
      if (obj.type === 'turn.failed' || obj.type === 'error') {
        failureMsg = String(obj.message ?? obj.error ?? JSON.stringify(obj));
      }
    },
  );

  if (params.signal.aborted) throw new Error('任务已被用户暂停');
  const finalText = fullText.trim();
  if ((code !== 0 || failureMsg) && !finalText) {
    throw new Error(failureMsg || `codex 退出码 ${code}${stderrTail ? `: ${stderrTail}` : ''}`);
  }
  return { text: finalText || '(空回复)', sessionId, usage };
}

async function runDsh(
  params: {
    prompt: string;
    cwd: string;
    permissionMode: PermissionMode;
    sessionId: string | null;
    model?: string | null;
    signal: AbortSignal;
  },
  callbacks: RunnerCallbacks,
): Promise<RunnerResult> {
  let tempPatchPath: string | null = null;
  const patchLines = [
    '- id: credentials',
    '  disabled: false',
    '- id: authorization',
    '  disabled: false',
    '- id: deepseek-account',
    '  disabled: false',
  ];
  if (params.model) {
    const colonIdx = params.model.indexOf(':');
    const provider = colonIdx > 0 ? params.model.slice(0, colonIdx) : 'trae';
    const modelId = colonIdx > 0 ? params.model.slice(colonIdx + 1) : params.model;
    patchLines.push(
      '- id: agent-default-model',
      '  config:',
      `    provider: ${JSON.stringify(provider)}`,
      `    model: ${JSON.stringify(modelId)}`,
    );
  }
  tempPatchPath = join(tmpdir(), `dsh-model-${randomUUID()}.yml`);
  writeFileSync(tempPatchPath, `${patchLines.join('\n')}\n`, 'utf8');
  const args = buildDshArgs({
    patchPath: tempPatchPath,
    sessionId: params.sessionId,
    permissionMode: params.permissionMode,
  });

  let sessionId = params.sessionId;
  let fullText = '';
  let finalText = '';
  let usage: Record<string, unknown> | null = null;
  let failureMsg = '';

  const spec = buildCmdSpec(resolveDshExecutable(), args, params.cwd, params.prompt);
  let code: number | null = null;
  let stderrTail = '';
  try {
    const res = await runJsonLinesProcess(
      spec,
      params.signal,
      (obj) => {
        if (obj.type === 'session' && typeof obj.sessionId === 'string') {
          sessionId = obj.sessionId;
          callbacks.onSessionId?.(sessionId);
          callbacks.onStatus?.('已启动 dsh 会话');
          return;
        }
        if (obj.type === 'status') {
          if (obj.usage && typeof obj.usage === 'object') {
            usage = obj.usage as Record<string, unknown>;
          }
          if (typeof obj.phase === 'string') {
            callbacks.onStatus?.(`dsh ${obj.phase}`);
          }
          return;
        }
        if (obj.type === 'text' && typeof obj.text === 'string') {
          fullText += obj.text;
          callbacks.onTextDelta?.(obj.text, fullText);
          return;
        }
        if (typeof obj.type === 'string' && obj.type.startsWith('tool')) {
          callbacks.onTool?.(String(obj.name ?? obj.toolName ?? obj.type), obj);
          return;
        }
        if (obj.type === 'final') {
          if (typeof obj.sessionId === 'string') {
            sessionId = obj.sessionId;
            callbacks.onSessionId?.(sessionId);
          }
          if (typeof obj.text === 'string' && obj.text.trim().length > 0) {
            finalText = obj.text;
          }
          return;
        }
        if (obj.type === 'error') {
          failureMsg = String(obj.message ?? obj.error ?? JSON.stringify(obj));
        }
      },
    );
    code = res.code;
    stderrTail = res.stderrTail;
  } finally {
    if (tempPatchPath) {
      rmSync(tempPatchPath, { force: true });
    }
  }

  if (params.signal.aborted) throw new Error('任务已被用户暂停');
  const output = (finalText || fullText).trim();
  if ((code !== 0 || failureMsg) && !output) {
    throw new Error(failureMsg || `dsh 退出码 ${code}${stderrTail ? `: ${stderrTail}` : ''}`);
  }
  return { text: output || '(空回复)', sessionId, usage };
}

/**
 * Default CLI runner dispatching to local official agy, codex, and dsh binaries.
 */
export const cliAgentRunner: AgentRunner = {
  async run(params, callbacks) {
    const map: Record<AgentId, typeof runAgy> = {
      agy: runAgy,
      codex: runCodex,
      dsh: runDsh,
    };
    return map[params.agent](params, callbacks);
  },
};
