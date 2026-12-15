import { spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const PROJECT_ROOT = resolve(fileURLToPath(import.meta.url), '../..');
const PORT = Number(process.env.PORT ?? 3210);
const HOST = process.env.HOST ?? '127.0.0.1';
const BASE_URL = `http://${HOST}:${PORT}`;

function computeBuildId() {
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

async function getRunningHealth() {
  try {
    const res = await fetch(`${BASE_URL}/api/health`, {
      signal: AbortSignal.timeout(1000),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

async function stopOutdatedServer() {
  try {
    await fetch(`${BASE_URL}/api/shutdown`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
      signal: AbortSignal.timeout(2000),
    });
  } catch {
    // Ignore shutdown errors and poll until port clears.
  }
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    if (!(await getRunningHealth())) return;
    await new Promise((r) => setTimeout(r, 150));
  }
}

async function ensureServerRunning() {
  const currentBuildId = computeBuildId();
  const health = await getRunningHealth();
  if (health && health.ok) {
    if (health.buildId === currentBuildId) return;
    await stopOutdatedServer();
  }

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
    if (await getRunningHealth()) return;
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
