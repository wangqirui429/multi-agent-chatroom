import { spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const PROJECT_ROOT = resolve(fileURLToPath(import.meta.url), '../..');
const PORT = Number(process.env.PORT ?? 3210);
const HOST = process.env.HOST ?? '127.0.0.1';
const BASE_URL = `http://${HOST}:${PORT}`;

async function isHealthy() {
  try {
    const res = await fetch(`${BASE_URL}/api/health`, {
      signal: AbortSignal.timeout(1000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

async function ensureServerRunning() {
  if (await isHealthy()) return;

  const dataDir = join(PROJECT_ROOT, 'data');
  mkdirSync(dataDir, { recursive: true });
  const logPath = join(dataDir, 'server.log');
  const pidPath = join(dataDir, 'server.pid');
  const logFd = openSync(logPath, 'a');

  const child = spawn(process.execPath, [join(PROJECT_ROOT, 'src', 'server.ts')], {
    cwd: PROJECT_ROOT,
    detached: true,
    windowsHide: true,
    stdio: ['ignore', logFd, logFd],
  });
  child.unref();
  closeSync(logFd);

  if (child.pid) {
    writeFileSync(pidPath, String(child.pid), 'utf8');
  }

  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    if (await isHealthy()) return;
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`本地服务启动超时，请查看日志：${logPath}`);
}

function findAppBrowser() {
  const candidates = [
    join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Microsoft\\Edge\\Application\\msedge.exe'),
    join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Microsoft\\Edge\\Application\\msedge.exe'),
    join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Google\\Chrome\\Application\\chrome.exe'),
    join(process.env.LOCALAPPDATA ?? '', 'Google\\Chrome\\Application\\chrome.exe'),
  ];
  return candidates.find((p) => p && existsSync(p)) ?? null;
}

function openAppWindow() {
  const browser = findAppBrowser();
  if (browser) {
    const child = spawn(browser, [`--app=${BASE_URL}`, '--window-size=1360,880'], {
      detached: true,
      stdio: 'ignore',
    });
    child.unref();
    return;
  }
  const fallback = spawn('cmd.exe', ['/c', 'start', '', BASE_URL], {
    detached: true,
    windowsHide: true,
    stdio: 'ignore',
  });
  fallback.unref();
}

async function main() {
  await ensureServerRunning();
  if (!process.argv.includes('--no-open')) {
    openAppWindow();
  }
}

main().catch((err) => {
  const dataDir = join(PROJECT_ROOT, 'data');
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(
    join(dataDir, 'launcher-error.log'),
    `[${new Date().toISOString()}] ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`,
    { flag: 'a', encoding: 'utf8' },
  );
  process.exit(1);
});
