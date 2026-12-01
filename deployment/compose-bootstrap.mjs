import { randomUUID } from 'node:crypto';
import { promises as fs, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const UUID =
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const STABLE_VERSION =
  /^(?:[1-9]\d*\.\d+\.\d+|0\.[1-9]\d*\.\d+|0\.0\.[1-9]\d*)$/;
const TERMINAL_STATUSES = new Set(['succeeded', 'failed', 'rolled_back']);
const LEGACY_BLOCKER = {
  code: 'COMPOSE_LAYOUT_UNSUPPORTED',
  message:
    'The legacy 3-container Compose updater is retired. Continue updating manually with docker compose pull && docker compose up -d, or switch to the 2-container docker-compose.yml for one-click updates.',
};

export function readBuildMetadata(
  metadataPath = fileURLToPath(
    new URL('../release-metadata.json', import.meta.url),
  ),
) {
  try {
    const parsed = JSON.parse(readFileSync(metadataPath, 'utf8'));
    if (
      typeof parsed?.version === 'string' &&
      STABLE_VERSION.test(parsed.version) &&
      typeof parsed?.sourceCommit === 'string' &&
      /^[a-f0-9]{40}$/.test(parsed.sourceCommit)
    ) {
      return {
        version: parsed.version,
        sourceCommit: parsed.sourceCommit,
        ready: true,
      };
    }
  } catch {
    /* Missing release-metadata.json in local/dev builds. */
  }
  return { version: 'unknown', sourceCommit: 'unknown', ready: false };
}

async function readJsonSafe(path) {
  try {
    return JSON.parse(await fs.readFile(path, 'utf8'));
  } catch {
    return null;
  }
}

async function loadCurrentJob(stateDir) {
  try {
    const entries = await fs.readdir(join(stateDir, 'jobs'));
    const records = (
      await Promise.all(
        entries
          .filter(
            (name) =>
              name.endsWith('.json') && UUID.test(name.replace(/\.json$/, '')),
          )
          .map((name) => readJsonSafe(join(stateDir, 'jobs', name))),
      )
    ).filter((record) => record?.view?.jobId && record?.view?.createdAt);
    records.sort((a, b) =>
      String(b.view.createdAt).localeCompare(String(a.view.createdAt)),
    );
    const active = records.find(
      (record) => !TERMINAL_STATUSES.has(record.view.status),
    );
    return active ?? records[0] ?? null;
  } catch {
    return null;
  }
}

async function resolveContext(options = {}) {
  const installationFile =
    options.installationFile ??
    process.env.SYSTEM_UPDATE_INSTALLATION ??
    '/etc/rustdesk-console/installation.json';
  const persisted = await readJsonSafe(installationFile);
  const stateDir =
    options.stateDir ??
    (typeof persisted?.stateDir === 'string' && persisted.stateDir
      ? persisted.stateDir
      : dirname(resolve(installationFile)));
  const idRecord = await readJsonSafe(join(stateDir, 'installation-id.json'));
  const installationId =
    (typeof persisted?.installationId === 'string' &&
      UUID.test(persisted.installationId) &&
      persisted.installationId) ||
    (typeof idRecord?.installationId === 'string' &&
      UUID.test(idRecord.installationId) &&
      idRecord.installationId) ||
    options.fallbackInstallationId ||
    randomUUID();
  const database =
    persisted?.database?.kind === 'sqlite' ||
    persisted?.database?.kind === 'mysql'
      ? persisted.database.kind
      : null;
  const current =
    typeof persisted?.current?.backend?.version === 'string' &&
    typeof persisted?.current?.web?.version === 'string'
      ? {
          backend: persisted.current.backend.version,
          web: persisted.current.web.version,
        }
      : null;
  return { installationId, stateDir, database, current };
}

export async function startLegacyCompatServer(options = {}) {
  const socketPath =
    options.socketPath ??
    process.env.SYSTEM_UPDATE_SOCKET ??
    '/run/rustdesk-console-updater/control.sock';
  const gidRaw =
    options.socketGid ?? process.env.SYSTEM_UPDATE_SOCKET_GID ?? '1000';
  const gid = Number(gidRaw);
  const fallbackInstallationId = randomUUID();
  const build = options.buildInfo ?? readBuildMetadata(options.metadataPath);

  const parent = dirname(resolve(socketPath));
  let parentExisted = false;
  try {
    await fs.lstat(parent);
    parentExisted = true;
  } catch {
    parentExisted = false;
  }
  await fs.mkdir(parent, { recursive: true, mode: 0o750 });
  if (
    !parentExisted &&
    typeof process.getuid === 'function' &&
    process.getuid() === 0 &&
    Number.isSafeInteger(gid) &&
    gid > 0
  ) {
    await fs.chown(parent, 0, gid).catch(() => undefined);
    await fs.chmod(parent, 0o750).catch(() => undefined);
  }
  await fs.unlink(socketPath).catch(() => undefined);

  const server = createServer((request, response) => {
    void (async () => {
      const send = (status, payload) => {
        response.writeHead(status, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify(payload));
      };
      try {
        if (request.method !== 'POST' || request.url !== '/') {
          send(400, {
            code: 'INVALID_REQUEST',
            message: 'The updater transport request is invalid.',
          });
          return;
        }
        let raw = '';
        for await (const chunk of request) {
          raw += chunk.toString('utf8');
          if (raw.length > 4096) {
            send(400, {
              code: 'INVALID_REQUEST',
              message: 'The updater request is too large.',
            });
            return;
          }
        }
        const parsed = JSON.parse(raw);
        const context = await resolveContext({
          ...options,
          fallbackInstallationId,
        });
        switch (parsed?.operation) {
          case 'health': {
            const current = await loadCurrentJob(context.stateDir);
            send(200, {
              protocolVersion: 1,
              installationId: context.installationId,
              activeJobId: current?.view?.jobId ?? null,
              ...build,
            });
            return;
          }
          case 'current': {
            const current = await loadCurrentJob(context.stateDir);
            send(200, {
              installationId: context.installationId,
              job: current?.view ?? null,
            });
            return;
          }
          case 'job': {
            const id = parsed?.body?.id;
            if (typeof id !== 'string' || !UUID.test(id)) {
              send(400, {
                code: 'INVALID_REQUEST',
                message: 'The task identifier is required.',
              });
              return;
            }
            const record = await readJsonSafe(
              join(context.stateDir, 'jobs', `${id}.json`),
            );
            if (!record?.view) {
              send(404, {
                code: 'RESOURCE_NOT_FOUND',
                message: 'The update resource was not found.',
              });
              return;
            }
            send(200, record.view);
            return;
          }
          case 'capabilities': {
            const current = await loadCurrentJob(context.stateDir);
            send(200, {
              protocolVersion: 1,
              installationId: context.installationId,
              deployment: 'managed-compose',
              database: context.database,
              current: context.current,
              supported: false,
              ready: false,
              blockers: [LEGACY_BLOCKER],
              activeJobId: current?.view?.jobId ?? null,
            });
            return;
          }
          case 'plans':
          case 'jobs':
            send(409, LEGACY_BLOCKER);
            return;
          default:
            send(400, {
              code: 'INVALID_REQUEST',
              message: 'The updater operation is unsupported.',
            });
        }
      } catch {
        send(400, {
          code: 'INVALID_REQUEST',
          message: 'The updater request could not be processed.',
        });
      }
    })();
  });
  server.requestTimeout = 30_000;
  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(socketPath, resolveListen);
  });
  if (
    typeof process.getuid === 'function' &&
    process.getuid() === 0 &&
    Number.isSafeInteger(gid) &&
    gid > 0
  ) {
    try {
      await fs.chown(socketPath, 0, gid);
      await fs.chmod(socketPath, 0o660);
    } catch (error) {
      await new Promise((closeResolve) => server.close(() => closeResolve()));
      throw error;
    }
  }
  return server;
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))
) {
  startLegacyCompatServer()
    .then((server) => {
      process.stdout.write(
        'Legacy Compose updater compatibility standby active; one-click updates now run inside rustdesk-console.\n',
      );
      const stop = () => server.close(() => process.exit(0));
      process.once('SIGTERM', stop);
      process.once('SIGINT', stop);
    })
    .catch((error) => {
      process.stderr.write(
        `Legacy updater standby failed: ${error instanceof Error ? error.message : String(error)}\n`,
      );
      process.exit(1);
    });
}
