import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const SCRUBBED_ENV_KEY =
  /^(?:NODE_OPTIONS|NODE_PATH|DB_TYPE|DATA_DIR|NODE_ENV|SYSTEM_UPDATE_.*)$/i;

export function verifySeaRuntime(executable, run) {
  const temporary = fs.mkdtempSync(
    path.join(os.tmpdir(), 'console-sea-check-'),
  );
  try {
    const dataDir = path.join(temporary, 'data');
    fs.mkdirSync(dataDir, { recursive: true });

    const sourceBinary = path.resolve(executable);
    const binary = run
      ? sourceBinary
      : (() => {
          // Stage the bundle outside the repository tree so module resolution
          // cannot accidentally fall back to <repo>/node_modules.
          const stagedDir = path.join(temporary, 'bundle');
          fs.cpSync(path.dirname(sourceBinary), stagedDir, {
            recursive: true,
            verbatimSymlinks: true,
          });
          return path.join(stagedDir, path.basename(sourceBinary));
        })();

    const env = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (!SCRUBBED_ENV_KEY.test(key) && value !== undefined) {
        env[key] = value;
      }
    }
    Object.assign(env, {
      DB_TYPE: 'sqlite',
      DATA_DIR: dataDir,
      NODE_ENV: 'production',
    });

    const runner = run ?? execFileSync;
    // Exercise native addons (sqlite3, sharp) and TypeORM CLI inside the
    // injected SEA executable itself, not the host Node binary that built it.
    for (const command of ['self-test', 'show-migrations']) {
      runner(binary, [command], {
        cwd: dataDir,
        env,
        stdio: 'inherit',
        timeout: 120000,
      });
    }
  } finally {
    fs.rmSync(temporary, {
      recursive: true,
      force: true,
      maxRetries: 3,
      retryDelay: 100,
    });
  }
}
