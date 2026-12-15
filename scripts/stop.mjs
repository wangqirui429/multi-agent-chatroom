import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const PROJECT_ROOT = resolve(fileURLToPath(import.meta.url), '../..');
const PORT = Number(process.env.PORT ?? 3210);
const HOST = process.env.HOST ?? '127.0.0.1';
const BASE_URL = `http://${HOST}:${PORT}`;

async function main() {
  let stoppedViaApi = false;
  try {
    const res = await fetch(`${BASE_URL}/api/shutdown`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
      signal: AbortSignal.timeout(2000),
    });
    stoppedViaApi = res.ok;
  } catch {
    stoppedViaApi = false;
  }

  const pidPath = join(PROJECT_ROOT, 'data', 'server.pid');
  if (!stoppedViaApi && existsSync(pidPath)) {
    const pid = Number(readFileSync(pidPath, 'utf8').trim());
    if (Number.isInteger(pid) && pid > 0) {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        // Process already exited.
      }
    }
  }
  if (existsSync(pidPath)) {
    rmSync(pidPath, { force: true });
  }
  console.log(stoppedViaApi ? '后台服务已优雅关闭。' : '未检测到运行中的服务或已清理进程记录。');
}

void main();
