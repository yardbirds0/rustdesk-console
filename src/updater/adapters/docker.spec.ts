import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { createServer, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sqlite3 from 'sqlite3';
import * as buildInfoModule from '../build-info';
import { Catalog } from '../catalog';
import { UpdateControl } from '../control';
import { validateInstallation } from '../installation';
import { Planner } from '../planner';
import { UpdateStore } from '../store';
import { UpdateWorker } from '../worker';
import { createBackupAdapter } from '../backups';
import { testRelease } from '../../../test/system-update/helpers';
import {
  DEFAULT_ACR_DOMAIN,
  DockerContainer,
  DockerCreate,
  DockerEngine,
  DockerImage,
} from './docker-engine';
import { Health } from './common';
import {
  cleanupFinishedDockerWorkers,
  discoverDockerInstallation,
  DockerDeployment,
  findDockerSocketMount,
  resolvePeerHttpOrigin,
} from './docker';

function execSql(file: string, sql: string): Promise<void> {
  return new Promise((resolveExec, rejectExec) => {
    const db = new sqlite3.Database(file, (err) => {
      if (err) return rejectExec(err);
      db.exec(sql, (err2) => {
        db.close((err3) => {
          if (err2) rejectExec(err2);
          else if (err3) rejectExec(err3);
          else resolveExec();
        });
      });
    });
  });
}

function queryVal(file: string, sql: string): Promise<string> {
  return new Promise((resolveQ, rejectQ) => {
    const db = new sqlite3.Database(file, sqlite3.OPEN_READONLY, (err) => {
      if (err) return rejectQ(err);
      db.get<{ v: string }>(sql, (err2, row) => {
        db.close((err3) => {
          if (err2) rejectQ(err2);
          else if (err3) rejectQ(err3);
          else resolveQ(row?.v ?? '');
        });
      });
    });
  });
}

describe('DockerDeployment end-to-end discovery, ACR update, and rollback', () => {
  let root: string;
  let dataDir: string;
  let updaterRoot: string;
  let daemonServer: Server | null = null;
  let appServer: Server | null = null;
  let appPort = 0;
  let failNewHealth = false;
  let daemonArch = 'x86_64';
  const savedEnv = { ...process.env };

  const containers = new Map<string, DockerContainer>();
  const images = new Map<string, DockerImage>();
  const latestTags = new Map<string, string>();
  let activeStoreRef: UpdateStore | null = null;
  let activeInstallationId = '';
  let lastExecCreateBody: Record<string, unknown> | null = null;

  function findByRef(ref: string): DockerContainer | undefined {
    const clean = decodeURIComponent(ref).replace(/^\/+/, '');
    for (const c of containers.values()) {
      if (c.Id === clean || c.Name.replace(/^\/+/, '') === clean) return c;
    }
    return undefined;
  }

  const commitV1 = 'a'.repeat(40);
  const commitV2 = 'f'.repeat(40);
  const shaV2 = 'b'.repeat(64);
  const acrPlatformShaBackend = '8'.repeat(64);
  const acrPlatformShaWeb = '9'.repeat(64);

  beforeEach(async () => {
    root = await fs.mkdtemp(join(tmpdir(), 'console-docker-updater-'));
    dataDir = join(root, 'data');
    updaterRoot = join(root, 'updater-vol');
    await fs.mkdir(dataDir, { recursive: true, mode: 0o755 });
    await fs.mkdir(join(updaterRoot, 'state'), {
      recursive: true,
      mode: 0o700,
    });
    await fs.mkdir(join(dataDir, 'avatars'), { recursive: true, mode: 0o750 });
    await fs.writeFile(join(dataDir, 'avatars', 'logo.png'), 'logo-v1', {
      mode: 0o640,
    });
    await execSql(
      join(dataDir, 'rustdesk-console.db'),
      "PRAGMA journal_mode=WAL; CREATE TABLE kv(k TEXT PRIMARY KEY, v TEXT); INSERT INTO kv VALUES ('state', 'v1.0.0');",
    );

    failNewHealth = false;
    daemonArch = 'x86_64';
    containers.clear();
    images.clear();
    latestTags.clear();
    activeStoreRef = null;
    activeInstallationId = '';
    lastExecCreateBody = null;

    images.set('sha256:backend-1.0.0', {
      Id: 'sha256:backend-1.0.0',
      Config: {
        Env: ['APP_VERSION=1.0.0', 'LOG_LEVEL=log'],
        Labels: { 'org.opencontainers.image.revision': commitV1 },
      },
      RepoDigests: [],
    });
    images.set('sha256:web-1.0.0', {
      Id: 'sha256:web-1.0.0',
      Config: {
        Labels: { 'org.opencontainers.image.revision': commitV1 },
      },
      RepoDigests: [],
    });
    const backendV2Img: DockerImage = {
      Id: 'sha256:backend-1.1.0',
      Config: {
        Env: [
          'APP_VERSION=1.1.0',
          `SOURCE_COMMIT=${commitV2}`,
          'LOG_LEVEL=log',
        ],
        Labels: { 'org.opencontainers.image.revision': commitV2 },
      },
      RepoDigests: [
        `${DEFAULT_ACR_DOMAIN}/databk/rustdesk-console@sha256:${acrPlatformShaBackend}`,
      ],
    };
    const webV2Img: DockerImage = {
      Id: 'sha256:web-1.1.0',
      Config: {
        Labels: { 'org.opencontainers.image.revision': commitV2 },
      },
      RepoDigests: [
        `${DEFAULT_ACR_DOMAIN}/databk/rustdesk-console-web@sha256:${acrPlatformShaWeb}`,
      ],
    };
    images.set(
      `${DEFAULT_ACR_DOMAIN}/databk/rustdesk-console@sha256:${acrPlatformShaBackend}`,
      backendV2Img,
    );
    images.set(
      `${DEFAULT_ACR_DOMAIN}/databk/rustdesk-console-web@sha256:${acrPlatformShaWeb}`,
      webV2Img,
    );
    latestTags.set(
      `${DEFAULT_ACR_DOMAIN}/databk/rustdesk-console`,
      'sha256:backend-1.0.0',
    );
    latestTags.set(
      `${DEFAULT_ACR_DOMAIN}/databk/rustdesk-console-web`,
      'sha256:web-1.0.0',
    );

    appServer = createServer((req, res) => {
      const backendNow = findByRef('synology-rustdesk-console-1');
      const webNow = findByRef('synology-rustdesk-console-web-1');
      const backendVer =
        backendNow?.Image === 'sha256:backend-1.1.0' ? '1.1.0' : '1.0.0';
      const backendSha = backendVer === '1.1.0' ? commitV2 : commitV1;
      const webVer = webNow?.Image === 'sha256:web-1.1.0' ? '1.1.0' : '1.0.0';
      const webSha = webVer === '1.1.0' ? commitV2 : commitV1;

      if (req.url === '/api/system-update/health') {
        if (failNewHealth && backendVer === '1.1.0') {
          res.statusCode = 500;
          res.end('broken migration');
          return;
        }
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            component: 'backend',
            version: backendVer,
            sourceCommit: backendSha,
            ready: Boolean(backendNow?.State.Running),
            maintenanceProtocol: 1,
          }),
        );
        return;
      }
      if (req.url === '/system-update-health.json') {
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            component: 'web',
            version: webVer,
            sourceCommit: webSha,
            ready: Boolean(webNow?.State.Running),
            maintenanceProtocol: 1,
          }),
        );
        return;
      }
      if (req.url === '/') {
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.end(
          '<html><head><script src="/umi.12345678.js"></script></head></html>',
        );
        return;
      }
      if (req.url === '/umi.12345678.js') {
        res.statusCode = 200;
        res.end('');
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    await new Promise<void>((r) => appServer!.listen(0, '127.0.0.1', r));
    appPort = (appServer.address() as AddressInfo).port;

    const backendId = '1'.repeat(64);
    const webId = '2'.repeat(64);
    containers.set(backendId, {
      Id: backendId,
      Name: '/synology-rustdesk-console-1',
      Image: 'sha256:backend-1.0.0',
      State: { Running: true },
      Config: {
        Hostname: backendId.slice(0, 12),
        Image: `${DEFAULT_ACR_DOMAIN}/databk/rustdesk-console:latest`,
        Env: [
          `PORT=${appPort}`,
          `DATA_DIR=${dataDir}`,
          'DB_TYPE=sqlite',
          'JWT_SECRET=synology-secret',
        ],
        ExposedPorts: { [`${appPort}/tcp`]: {} },
        Labels: {
          'com.docker.compose.project': 'synology',
          'com.docker.compose.service': 'rustdesk-console',
        },
      },
      HostConfig: {
        Binds: [
          `/volume1/docker/console/data:${dataDir}`,
          '/var/packages/ContainerManager/var/run/docker.sock:/var/run/docker.sock',
        ],
      },
      Mounts: [
        {
          Type: 'bind',
          Source: '/volume1/docker/console/data',
          Destination: dataDir,
          RW: true,
        },
        {
          Type: 'volume',
          Name: 'synology_updater-state',
          Source: '/var/lib/docker/volumes/synology_updater-state/_data',
          Destination: updaterRoot,
          RW: true,
        },
        {
          Type: 'bind',
          Source: '/var/packages/ContainerManager/var/run/docker.sock',
          Destination: '/var/run/docker.sock',
          RW: true,
        },
      ],
      NetworkSettings: {
        Networks: {
          synology_default: {
            IPAddress: '127.0.0.1',
            Aliases: ['rustdesk-console', backendId.slice(0, 12)],
          },
          synology_rustdesk: {
            IPAddress: '127.0.0.1',
            Aliases: ['rustdesk-console', backendId.slice(0, 12)],
          },
        },
      },
    });

    containers.set(webId, {
      Id: webId,
      Name: '/synology-rustdesk-console-web-1',
      Image: 'sha256:web-1.0.0',
      State: { Running: true },
      Config: {
        Hostname: webId.slice(0, 12),
        Image: `${DEFAULT_ACR_DOMAIN}/databk/rustdesk-console-web:latest`,
        Env: [`PORT=${appPort}`],
        ExposedPorts: { [`${appPort}/tcp`]: {} },
        Labels: {
          'com.docker.compose.project': 'synology',
          'com.docker.compose.service': 'rustdesk-console-web',
        },
      },
      HostConfig: {
        PortBindings: {
          [`${appPort}/tcp`]: [{ HostIp: '0.0.0.0', HostPort: '21114' }],
        },
      },
      Mounts: [],
      NetworkSettings: {
        Ports: {
          [`${appPort}/tcp`]: [{ HostIp: '0.0.0.0', HostPort: '21114' }],
        },
        Networks: {
          synology_default: {
            IPAddress: '127.0.0.1',
            Aliases: ['rustdesk-console-web', webId.slice(0, 12)],
          },
        },
      },
    });

    daemonServer = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        void (async () => {
          res.setHeader('Content-Type', 'application/json');
          const url = new URL(req.url ?? '/', 'http://127.0.0.1');
          const rawBuf = Buffer.concat(chunks);
          const contentType = req.headers['content-type'] ?? '';
          const bodyRaw = contentType.includes('application/x-tar')
            ? ''
            : rawBuf.toString('utf8');
          const body = bodyRaw
            ? (JSON.parse(bodyRaw) as Record<string, unknown>)
            : {};

          if (req.method === 'GET' && url.pathname === '/info') {
            res.end(
              JSON.stringify({ OSType: 'linux', Architecture: daemonArch }),
            );
            return;
          }
          if (req.method === 'POST' && url.pathname === '/volumes/create') {
            res.statusCode = 201;
            res.end(JSON.stringify({ Name: body.Name }));
            return;
          }
          const archiveMatch = /^\/containers\/([^/]+)\/archive$/.exec(
            url.pathname,
          );
          if (archiveMatch && req.method === 'GET') {
            res.setHeader('Content-Type', 'application/x-tar');
            res.end(Buffer.from('mock-tar-archive'));
            return;
          }
          if (archiveMatch && req.method === 'PUT') {
            res.statusCode = 200;
            res.end();
            return;
          }
          const execCreateMatch = /^\/containers\/([^/]+)\/exec$/.exec(
            url.pathname,
          );
          if (req.method === 'POST' && execCreateMatch) {
            lastExecCreateBody = body;
            res.statusCode = 201;
            res.end(JSON.stringify({ Id: 'exec-health-1' }));
            return;
          }
          if (
            req.method === 'POST' &&
            url.pathname === '/exec/exec-health-1/start'
          ) {
            const backendNow = findByRef('synology-rustdesk-console-1');
            const ver =
              backendNow?.Image === 'sha256:backend-1.1.0' ? '1.1.0' : '1.0.0';
            const sha = ver === '1.1.0' ? commitV2 : commitV1;
            const curJob = activeStoreRef
              ? await activeStoreRef.current()
              : null;
            const payload = Buffer.from(
              JSON.stringify({
                protocolVersion: 1,
                installationId: activeInstallationId,
                activeJobId: curJob?.view.jobId ?? null,
                version: ver,
                sourceCommit: sha,
                ready: true,
              }),
              'utf8',
            );
            // Frame with real Docker Engine 8-byte multiplexed stdout header!
            const header = Buffer.alloc(8);
            header[0] = 1;
            header.writeUInt32BE(payload.byteLength, 4);
            res.setHeader('Content-Type', 'application/vnd.docker.raw-stream');
            res.end(Buffer.concat([header, payload]));
            return;
          }
          if (
            req.method === 'GET' &&
            url.pathname === '/exec/exec-health-1/json'
          ) {
            res.end(JSON.stringify({ ExitCode: 0 }));
            return;
          }
          if (req.method === 'GET' && url.pathname === '/containers/json') {
            const list = [...containers.values()].map((c) => ({
              Id: c.Id,
              Names: [c.Name],
              Image: c.Config.Image ?? '',
              ImageID: c.Image,
              State: c.State.Running ? 'running' : 'exited',
              Labels: c.Config.Labels ?? {},
            }));
            res.end(JSON.stringify(list));
            return;
          }
          const inspectMatch = /^\/containers\/([^/]+)\/json$/.exec(
            url.pathname,
          );
          if (req.method === 'GET' && inspectMatch) {
            const found = findByRef(inspectMatch[1]);
            if (!found) {
              res.statusCode = 404;
              res.end(JSON.stringify({ message: 'No such container' }));
              return;
            }
            res.end(JSON.stringify(found));
            return;
          }
          const imgTagMatch = /^\/images\/([^/]+)\/tag$/.exec(url.pathname);
          if (req.method === 'POST' && imgTagMatch) {
            const imageId = decodeURIComponent(imgTagMatch[1]);
            const repo = url.searchParams.get('repo') ?? '';
            const tag = url.searchParams.get('tag') ?? '';
            const found = [...images.values()].find((i) => i.Id === imageId);
            if (found && repo && tag) {
              images.set(`${repo}:${tag}`, found);
              if (tag === 'latest') latestTags.set(repo, found.Id);
            }
            res.statusCode = 201;
            res.end();
            return;
          }
          const imgMatch = /^\/images\/([^/]+)\/json$/.exec(url.pathname);
          if (req.method === 'GET' && imgMatch) {
            const imgKey = decodeURIComponent(imgMatch[1]);
            const found =
              images.get(imgKey) ??
              [...images.values()].find((i) => i.Id === imgKey);
            if (!found) {
              res.statusCode = 404;
              res.end(JSON.stringify({ message: 'No such image' }));
              return;
            }
            res.end(JSON.stringify(found));
            return;
          }
          if (req.method === 'POST' && url.pathname === '/images/create') {
            res.end('{"status":"Pull complete"}\n');
            return;
          }
          const stopMatch = /^\/containers\/([^/]+)\/stop$/.exec(url.pathname);
          if (req.method === 'POST' && stopMatch) {
            const found = findByRef(stopMatch[1]);
            if (found) found.State.Running = false;
            res.statusCode = 204;
            res.end();
            return;
          }
          const startMatch = /^\/containers\/([^/]+)\/start$/.exec(
            url.pathname,
          );
          if (req.method === 'POST' && startMatch) {
            const found = findByRef(startMatch[1]);
            if (found) found.State.Running = true;
            res.statusCode = 204;
            res.end();
            return;
          }
          const renameMatch = /^\/containers\/([^/]+)\/rename$/.exec(
            url.pathname,
          );
          if (req.method === 'POST' && renameMatch) {
            const found = findByRef(renameMatch[1]);
            const nextName = url.searchParams.get('name') ?? '';
            if (found) found.Name = `/${nextName.replace(/^\/+/, '')}`;
            res.statusCode = 204;
            res.end();
            return;
          }
          const delMatch = /^\/containers\/([^/]+)$/.exec(url.pathname);
          if (req.method === 'DELETE' && delMatch) {
            const found = findByRef(delMatch[1]);
            if (found) containers.delete(found.Id);
            res.statusCode = 204;
            res.end();
            return;
          }
          if (req.method === 'POST' && url.pathname === '/containers/create') {
            const name = url.searchParams.get('name') ?? randomUUID();
            const createBody = body as unknown as DockerCreate;
            const newId = randomUUID().replace(/-/g, '').repeat(2);
            const resolvedImg =
              images.get(createBody.Image ?? '') ??
              [...images.values()].find((i) => i.Id === createBody.Image);
            const nets: DockerContainer['NetworkSettings']['Networks'] = {};
            for (const [netName, ep] of Object.entries(
              createBody.NetworkingConfig?.EndpointsConfig ?? {},
            )) {
              nets[netName] = { ...ep, IPAddress: '127.0.0.1' };
            }
            const mounts = (createBody.HostConfig?.Mounts ?? []).map((m) => ({
              Type: m.Type,
              Name: m.Type === 'volume' ? m.Source : undefined,
              Source: m.Source ?? '',
              Destination: m.Target,
              RW: !m.ReadOnly,
            }));
            containers.set(newId, {
              Id: newId,
              Name: `/${name.replace(/^\/+/, '')}`,
              Image: resolvedImg?.Id ?? String(createBody.Image),
              State: { Running: false },
              Config: {
                ...createBody,
                Image: createBody.Image,
              },
              HostConfig: createBody.HostConfig ?? {},
              Mounts: mounts,
              NetworkSettings: { Networks: nets },
            });
            res.statusCode = 201;
            res.end(JSON.stringify({ Id: newId }));
            return;
          }
          const netMatch = /^\/networks\/([^/]+)\/(connect|disconnect)$/.exec(
            url.pathname,
          );
          if (req.method === 'POST' && netMatch) {
            const netName = decodeURIComponent(netMatch[1]);
            const action = netMatch[2];
            const containerId =
              typeof body.Container === 'string' ? body.Container : '';
            const target = findByRef(containerId);
            if (target) {
              if (action === 'disconnect') {
                delete target.NetworkSettings.Networks[netName];
              } else {
                target.NetworkSettings.Networks[netName] = {
                  ...(body.EndpointConfig as object),
                  IPAddress: '127.0.0.1',
                };
              }
            }
            res.statusCode = 200;
            res.end(JSON.stringify({}));
            return;
          }
          res.statusCode = 404;
          res.end(
            JSON.stringify({ message: `Unhandled ${req.method} ${req.url}` }),
          );
        })();
      });
    });
    await new Promise<void>((r) => daemonServer!.listen(0, '127.0.0.1', r));
    const daemonPort = (daemonServer.address() as AddressInfo).port;

    process.env.DOCKER_SOCKET = `http://127.0.0.1:${daemonPort}`;
    process.env.DATA_DIR = dataDir;
    process.env.SYSTEM_UPDATE_ROOT = updaterRoot;
    process.env.DOCKER_CONTAINER_ID = backendId;
    jest.spyOn(buildInfoModule, 'readBuildInfo').mockReturnValue({
      version: '1.0.0',
      sourceCommit: commitV1,
      ready: true,
    });
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    process.env = { ...savedEnv };
    for (const srv of [daemonServer, appServer]) {
      if (srv) {
        await new Promise<void>((r) => srv.close(() => r()));
      }
    }
    daemonServer = null;
    appServer = null;
    await fs.rm(root, { recursive: true, force: true });
  });

  function mockCatalog(arch: 'x64' | 'arm64' = 'x64'): Catalog {
    const mk = (component: 'backend' | 'web', version: string) => {
      const rel = testRelease(component, version);
      rel.sourceCommit = version === '1.1.0' ? commitV2 : commitV1;
      rel.manifest.sourceCommit = rel.sourceCommit;
      rel.manifest.artifacts[0].platform.arch = arch;
      rel.manifest.artifacts[0].name = `${component}-linux-${arch}`;
      if (version === '1.1.0') {
        rel.manifest.artifacts[0].sha256 = shaV2;
        rel.manifest.artifacts[0].url = `ghcr.io/${rel.manifest.repository}@sha256:${shaV2}`;
      }
      return rel.manifest;
    };
    return {
      latest: jest.fn((c) => Promise.resolve(mk(c, '1.1.0'))),
      exact: jest.fn((c, id) =>
        Promise.resolve(mk(c, id === 1 ? '1.0.0' : '1.1.0')),
      ),
    };
  }

  test('completes full ACR update on Synology custom socket path without override files, verifies helper, updates :latest, and cleans up worker', async () => {
    const discovered = await discoverDockerInstallation();
    expect(discovered.discoveryBlockers).toEqual([]);
    expect(discovered.installation.deployment).toBe('managed-compose');
    expect(() => validateInstallation(discovered.installation)).not.toThrow();

    const store = new UpdateStore(discovered.installation.stateDir);
    await store.initialize();
    activeStoreRef = store;
    activeInstallationId = discovered.installation.installationId;

    const deployment = new DockerDeployment(
      discovered.installation,
      discovered.discoveryBlockers,
      undefined,
      undefined,
      (component) =>
        Promise.resolve(
          component === 'backend' ? acrPlatformShaBackend : acrPlatformShaWeb,
        ),
    );
    const planner = new Planner(
      discovered.installation,
      deployment,
      createBackupAdapter(discovered.installation.database),
      mockCatalog(),
      store,
    );
    const control = new UpdateControl(planner);

    const caps = await planner.capabilities();
    expect(caps.supported).toBe(true);
    expect(caps.ready).toBe(true);
    expect(caps.blockers).toEqual([]);

    const plan = await planner.create();
    expect(plan.executable).toBe(true);

    const accepted = await control.accept(
      {
        planId: plan.planId,
        idempotencyKey: randomUUID(),
        acknowledgeDowntime: true,
      },
      'admin-1',
    );

    const workerContainer = findByRef(
      `rustdesk-console-update-${accepted.jobId}`,
    );
    expect(workerContainer).toBeDefined();
    expect(workerContainer!.State.Running).toBe(true);
    expect(workerContainer!.Image).toBe('sha256:backend-1.0.0');
    expect(workerContainer!.Config.Healthcheck).toEqual({ Test: ['NONE'] });
    expect(workerContainer!.Mounts).toContainEqual(
      expect.objectContaining({
        Type: 'bind',
        Source: '/var/packages/ContainerManager/var/run/docker.sock',
        Destination: '/var/run/docker.sock',
      }),
    );

    process.env.DOCKER_CONTAINER_ID = workerContainer!.Id;
    await new UpdateWorker(planner).run(accepted.jobId);
    workerContainer!.State.Running = false;

    const finished = await store.job(accepted.jobId);
    expect(finished.view.status).toBe('succeeded');

    const updatedBackend = findByRef('synology-rustdesk-console-1')!;
    const updatedWeb = findByRef('synology-rustdesk-console-web-1')!;
    expect(updatedBackend.Image).toBe('sha256:backend-1.1.0');
    expect(updatedWeb.Image).toBe('sha256:web-1.1.0');
    // Local `:latest` tags were updated so future `docker compose up -d` never downgrades!
    expect(lastExecCreateBody?.User).toBe('1000');
    expect(
      latestTags.get(`${DEFAULT_ACR_DOMAIN}/databk/rustdesk-console`),
    ).toBe('sha256:backend-1.1.0');
    expect(
      latestTags.get(`${DEFAULT_ACR_DOMAIN}/databk/rustdesk-console-web`),
    ).toBe('sha256:web-1.1.0');
    // Recreated backend container preserves the isolated updater-state named volume!
    expect(
      updatedBackend.Mounts.some(
        (m) => m.Type === 'volume' && m.Name === 'synology_updater-state',
      ),
    ).toBe(true);
    expect(Object.keys(updatedBackend.NetworkSettings.Networks).sort()).toEqual(
      ['synology_default', 'synology_rustdesk'],
    );
    // Rollback `-previous-` containers stay intact until terminal `succeeded` cleanup runs.
    expect(
      [...containers.values()].some((c) => c.Name.includes('-previous-')),
    ).toBe(true);

    await cleanupFinishedDockerWorkers(
      new DockerEngine(process.env.DOCKER_SOCKET!),
      store,
      discovered.installation.installationId,
    );
    expect(
      findByRef(`rustdesk-console-update-${accepted.jobId}`),
    ).toBeUndefined();
    expect(
      [...containers.values()].some((c) => c.Name.includes('-previous-')),
    ).toBe(false);

    // Next discovery preserves `usesLatest` even though live containers now carry versioned tags.
    jest.spyOn(buildInfoModule, 'readBuildInfo').mockReturnValue({
      version: '1.1.0',
      sourceCommit: commitV2,
      ready: true,
    });
    process.env.DOCKER_CONTAINER_ID = updatedBackend.Id;
    const rediscovered = await discoverDockerInstallation();
    expect(rediscovered.installation.docker?.backendImage).toBe(
      `${DEFAULT_ACR_DOMAIN}/databk/rustdesk-console:1.1.0`,
    );
    expect(rediscovered.installation.docker?.backendUsesLatest).toBe(true);
    expect(rediscovered.installation.docker?.webUsesLatest).toBe(true);
  });

  test('rolls back containers, networks, :latest tags, SQLite DB, and files when updated container fails health verification', async () => {
    failNewHealth = true;
    const discovered = await discoverDockerInstallation();
    const store = new UpdateStore(discovered.installation.stateDir);
    await store.initialize();
    activeStoreRef = store;
    activeInstallationId = discovered.installation.installationId;

    const fastDeployment = new DockerDeployment(
      discovered.installation,
      discovered.discoveryBlockers,
      undefined,
      async (url) => {
        const res = await fetch(url);
        if (!res.ok) {
          throw new Error('500 broken');
        }
        return (await res.json()) as Health;
      },
      (component) =>
        Promise.resolve(
          component === 'backend' ? acrPlatformShaBackend : acrPlatformShaWeb,
        ),
    );
    const realSetTimeout = global.setTimeout;
    jest
      .spyOn(global, 'setTimeout')
      .mockImplementation((fn: (...args: unknown[]) => void, ms?: number) => {
        return realSetTimeout(fn, ms === 2000 ? 5 : ms);
      });

    const planner = new Planner(
      discovered.installation,
      fastDeployment,
      createBackupAdapter(discovered.installation.database),
      mockCatalog(),
      store,
    );
    const control = new UpdateControl(planner);
    const plan = await planner.create();
    const accepted = await control.accept(
      {
        planId: plan.planId,
        idempotencyKey: randomUUID(),
        acknowledgeDowntime: true,
      },
      'admin-1',
    );

    const origSwitch = fastDeployment.switchApplications.bind(fastDeployment);
    jest
      .spyOn(fastDeployment, 'switchApplications')
      .mockImplementation(async (p) => {
        await origSwitch(p);
        await execSql(
          join(dataDir, 'rustdesk-console.db'),
          "UPDATE kv SET v = 'corrupted-by-1.1.0' WHERE k = 'state';",
        );
        await fs.writeFile(join(dataDir, 'avatars', 'logo.png'), 'corrupted');
      });

    const rollbackWorker = findByRef(
      `rustdesk-console-update-${accepted.jobId}`,
    );
    if (rollbackWorker) process.env.DOCKER_CONTAINER_ID = rollbackWorker.Id;
    await new UpdateWorker(planner).run(accepted.jobId);

    const rolledBack = await store.job(accepted.jobId);
    expect(rolledBack.view.status).toBe('rolled_back');

    const restoredBackend = findByRef('synology-rustdesk-console-1')!;
    const restoredWeb = findByRef('synology-rustdesk-console-web-1')!;
    expect(restoredBackend.Image).toBe('sha256:backend-1.0.0');
    expect(restoredBackend.State.Running).toBe(true);
    expect(
      Object.keys(restoredBackend.NetworkSettings.Networks).sort(),
    ).toEqual(['synology_default', 'synology_rustdesk']);
    expect(restoredWeb.Image).toBe('sha256:web-1.0.0');
    expect(restoredWeb.State.Running).toBe(true);
    expect(
      latestTags.get(`${DEFAULT_ACR_DOMAIN}/databk/rustdesk-console`),
    ).toBe('sha256:backend-1.0.0');

    expect(
      await queryVal(
        join(dataDir, 'rustdesk-console.db'),
        "SELECT v FROM kv WHERE k = 'state'",
      ),
    ).toBe('v1.0.0');
    expect(
      await fs.readFile(join(dataDir, 'avatars', 'logo.png'), 'utf8'),
    ).toBe('logo-v1');
  });

  test('reports INSTALLATION_VERSION_UNSUPPORTED blocker on :nightly and DEPLOYMENT_NETWORK_ISOLATED on disjoint bridge networks', async () => {
    jest.spyOn(buildInfoModule, 'readBuildInfo').mockReturnValue({
      version: '0.0.0-nightly.20261130',
      sourceCommit: commitV1,
      ready: true,
    });
    const discovered = await discoverDockerInstallation();
    expect(discovered.discoveryBlockers).toContainEqual(
      expect.objectContaining({ code: 'INSTALLATION_VERSION_UNSUPPORTED' }),
    );

    const backend = findByRef('synology-rustdesk-console-1')!;
    const isolatedWeb: DockerContainer = {
      ...findByRef('synology-rustdesk-console-web-1')!,
      HostConfig: { NetworkMode: 'other_net' },
      NetworkSettings: {
        Networks: { other_net: { IPAddress: '172.30.0.9' } },
      },
    };
    expect(() => resolvePeerHttpOrigin(backend, isolatedWeb, 80)).toThrow(
      expect.objectContaining({ code: 'DEPLOYMENT_NETWORK_ISOLATED' }),
    );
  });

  test('writes raw MySQL password without JSON quotes and preserves VolumeOptions.Subpath, dynamic ports, and missing worker networks', async () => {
    const backend = findByRef('synology-rustdesk-console-1')!;
    const web = findByRef('synology-rustdesk-console-web-1')!;
    backend.Config.Env = [
      `PORT=${appPort}`,
      `DATA_DIR=${dataDir}`,
      'DB_TYPE=mysql',
      'DB_HOST=mysql-host',
      'DB_USERNAME=console',
      'DB_PASSWORD=p@ss"word',
      'DB_DATABASE=console_db',
      'SYSTEM_UPDATE_MYSQL_EXCLUSIVE_SCHEMA=true',
      'SYSTEM_UPDATE_SOCKET=/run/rustdesk-console-updater/custom.sock',
      'NODE_EXTRA_CA_CERTS=/etc/ssl/corp-ca.pem',
    ];
    backend.HostConfig.Mounts = [
      {
        Type: 'volume',
        Source: 'synology_updater-state',
        Target: updaterRoot,
        ReadOnly: false,
        VolumeOptions: { Subpath: 'prod-state' },
      },
    ];
    web.HostConfig.PortBindings = {
      [`${appPort}/tcp`]: [{ HostIp: '0.0.0.0', HostPort: '0' }],
    };
    web.NetworkSettings.Ports = {
      [`${appPort}/tcp`]: [{ HostIp: '0.0.0.0', HostPort: '49152' }],
    };

    const discovered = await discoverDockerInstallation();
    expect(discovered.installation.database.kind).toBe('mysql');
    if (discovered.installation.database.kind === 'mysql') {
      expect(
        await fs.readFile(
          discovered.installation.database.passwordFile,
          'utf8',
        ),
      ).toBe('p@ss"word\n');
    }

    const deployment = new DockerDeployment(
      discovered.installation,
      discovered.discoveryBlockers,
    );
    await deployment.stopApplications();
    // Simulate Moby returning null bindings on already-stopped container and re-calling stopApplications().
    web.NetworkSettings.Ports = { [`${appPort}/tcp`]: null };
    await deployment.stopApplications();
    const savedPorts = JSON.parse(
      await fs.readFile(
        join(discovered.installation.stateDir, 'docker-ports.json'),
        'utf8',
      ),
    ) as Record<string, Record<string, { HostIp: string; HostPort: string }[]>>;
    expect(savedPorts[web.Id][`${appPort}/tcp`][0].HostPort).toBe('49152');

    // Start worker and verify Subpath is preserved; then simulate partial-create stopped worker missing a network.
    const jobId = randomUUID();
    await deployment.startWorker(jobId);
    const worker = findByRef(`rustdesk-console-update-${jobId}`)!;
    expect(worker.Config.Env).toContain(
      'NODE_EXTRA_CA_CERTS=/etc/ssl/corp-ca.pem',
    );
    expect(worker.HostConfig.Mounts).toContainEqual(
      expect.objectContaining({
        Type: 'volume',
        Source: 'synology_updater-state',
        Target: updaterRoot,
        VolumeOptions: expect.objectContaining({
          Subpath: 'prod-state',
          NoCopy: true,
        }),
      }),
    );
    worker.State.Running = false;
    delete worker.NetworkSettings.Networks.synology_rustdesk;
    await deployment.startWorker(jobId);
    expect(worker.State.Running).toBe(true);
    expect(worker.NetworkSettings.Networks.synology_rustdesk).toBeDefined();
  });

  test('blocks unsupported DB_TYPE and overlapping maintenance path at discovery, while accepting /run/docker.sock', async () => {
    const backend = findByRef('synology-rustdesk-console-1')!;
    backend.Mounts = backend.Mounts.map((m) =>
      m.Destination === '/var/run/docker.sock'
        ? { ...m, Destination: '/run/docker.sock', Source: '/run/docker.sock' }
        : m,
    );
    const okRunSock = await discoverDockerInstallation();
    expect(okRunSock.discoveryBlockers).toEqual([]);

    // Configured DOCKER_SOCKET covered by a directory bind must win over a co-mounted default /var/run/docker.sock.
    const resolvedSocket = findDockerSocketMount(
      [
        {
          Type: 'bind',
          Source: '/var/run/docker.sock',
          Destination: '/var/run/docker.sock',
          RW: true,
        },
        {
          Type: 'bind',
          Source: '/srv/custom-docker-run',
          Destination: '/custom/run',
          RW: true,
        },
      ],
      '/custom/run/docker.sock',
    );
    expect(resolvedSocket?.source).toBe('/srv/custom-docker-run/docker.sock');

    // Leading spaces in DB_DATABASE must be preserved so discovery never diverges from TypeORM.
    backend.Config.Env = [
      `PORT=${appPort}`,
      `DATA_DIR=${dataDir}`,
      'DB_TYPE=mysql',
      'DB_HOST=mysql-host',
      'DB_USERNAME=console',
      'DB_DATABASE= tenant',
      'SYSTEM_UPDATE_MYSQL_EXCLUSIVE_SCHEMA=true',
    ];
    const spacedDb = await discoverDockerInstallation();
    expect(spacedDb.installation.database).toMatchObject({
      kind: 'mysql',
      database: ' tenant',
    });

    backend.Config.Env = [
      `PORT=${appPort}`,
      `DATA_DIR=${dataDir}`,
      'DB_TYPE=postgres',
    ];
    const badDb = await discoverDockerInstallation({
      maintenanceFile: join(dataDir, 'maintenance.json'),
    });
    expect(badDb.discoveryBlockers.map((b) => b.code)).toEqual(
      expect.arrayContaining(['DATABASE_UNSUPPORTED', 'STATE_NOT_ISOLATED']),
    );

    // Overlapping stateDir inside dataDir (including dot-prefixed `..updater`) must NEVER write installation-id.json or mysql.password into dataDir.
    const nestedStateDir = join(dataDir, '..updater-state');
    backend.Config.Env = [
      `PORT=${appPort}`,
      `DATA_DIR=${dataDir}`,
      'DB_TYPE=mysql',
      'DB_HOST=host.docker.internal',
      'DB_USERNAME=console',
      'DB_PASSWORD=top-secret-password',
      'DB_DATABASE=rustdesk_console',
      'SYSTEM_UPDATE_MYSQL_EXCLUSIVE_SCHEMA=true',
    ];
    const webContainer = findByRef('synology-rustdesk-console-web-1')!;
    webContainer.Config.Env = null as unknown as string[];
    const unisolated = await discoverDockerInstallation({
      stateDir: nestedStateDir,
    });
    expect(unisolated.discoveryBlockers.map((b) => b.code)).toContain(
      'STATE_NOT_ISOLATED',
    );
    await expect(
      fs.stat(join(nestedStateDir, 'installation-id.json')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(
      fs.stat(join(nestedStateDir, 'mysql.password')),
    ).rejects.toMatchObject({ code: 'ENOENT' });

    // Compose-labeled backend must NEVER fall back to a web container belonging to a different Compose project on a shared network.
    const originalWebProject =
      webContainer.Config.Labels?.['com.docker.compose.project'];
    webContainer.Config.Labels = {
      ...(webContainer.Config.Labels ?? {}),
      'com.docker.compose.project': 'other-stack',
    };
    const crossProject = await discoverDockerInstallation();
    expect(crossProject.discoveryBlockers.map((b) => b.code)).toContain(
      'DEPLOYMENT_WEB_NOT_FOUND',
    );
    webContainer.Config.Labels['com.docker.compose.project'] =
      originalWebProject!;

    // Worker container must inherit ExtraHosts / DNS settings from backend for host-MySQL / custom DNS.
    backend.Config.Env = [`PORT=${appPort}`, `DATA_DIR=${dataDir}`];
    backend.HostConfig.ExtraHosts = ['host.docker.internal:host-gateway'];
    backend.HostConfig.Dns = ['10.0.0.53'];
    backend.HostConfig.DnsSearch = ['corp.internal'];
    backend.HostConfig.DnsOptions = ['ndots:2'];
    const dnsDiscovered = await discoverDockerInstallation();
    expect(dnsDiscovered.discoveryBlockers).toEqual([]);
    const dnsDeployment = new DockerDeployment(dnsDiscovered.installation);
    const workerJobId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    await dnsDeployment.startWorker(workerJobId);
    const workerContainer = findByRef(
      `rustdesk-console-update-${workerJobId}`,
    )!;
    expect(workerContainer.HostConfig.ExtraHosts).toEqual([
      'host.docker.internal:host-gateway',
    ]);
    expect(workerContainer.HostConfig.Dns).toEqual(['10.0.0.53']);
    expect(workerContainer.HostConfig.DnsSearch).toEqual(['corp.internal']);
    expect(workerContainer.HostConfig.DnsOptions).toEqual(['ndots:2']);
    expect(workerContainer.HostConfig.RestartPolicy).toEqual({
      Name: 'on-failure',
      MaximumRetryCount: 10,
    });
  });

  test('guards pre-shutdown identity, snapshot-consistent fingerprinting, and only restores :latest tags mutated by this job', async () => {
    // 1. Fingerprint must reject if container ID/image changed after discovery (prevents old-version + new-fingerprint plans).
    const discovered = await discoverDockerInstallation();
    const deployment = new DockerDeployment(discovered.installation);
    const liveWeb = findByRef('synology-rustdesk-console-web-1')!;
    const origWebId = liveWeb.Id;
    containers.delete(origWebId);
    const recreatedWeb: DockerContainer = {
      ...structuredClone(liveWeb),
      Id: '9'.repeat(64),
      Image: 'sha256:web-2.0.0',
    };
    containers.set(recreatedWeb.Id, recreatedWeb);
    await expect(deployment.fingerprint()).rejects.toMatchObject({
      code: 'INSTALLATION_DRIFT',
    });

    // 2. stopApplications must verify BOTH container IDs before stopping EITHER container.
    const liveBackend = findByRef('synology-rustdesk-console-1')!;
    await expect(deployment.stopApplications()).rejects.toMatchObject({
      code: 'CONFIGURATION_DRIFT',
    });
    expect(liveBackend.State.Running).toBe(true);
    expect(recreatedWeb.State.Running).toBe(true);

    // Restore original web container for rollback :latest preservation test.
    containers.delete(recreatedWeb.Id);
    containers.set(origWebId, liveWeb);

    // 3. Admin pre-pulled `:latest -> sha256:admin-prepulled` BEFORE an update that fails prior to commit().
    //    Rollback must NOT overwrite the untouched `:latest` tag!
    const backendRepo = `${DEFAULT_ACR_DOMAIN}/databk/rustdesk-console`;
    const webRepo = `${DEFAULT_ACR_DOMAIN}/databk/rustdesk-console-web`;
    const prepulledImg: DockerImage = {
      Id: 'sha256:admin-prepulled',
      RepoTags: [`${backendRepo}:latest`],
      RepoDigests: [],
      Config: {},
    };
    images.set('sha256:admin-prepulled', prepulledImg);
    images.set(`${backendRepo}:latest`, prepulledImg);
    latestTags.set(backendRepo, 'sha256:admin-prepulled');

    failNewHealth = true;
    const store = new UpdateStore(discovered.installation.stateDir);
    await store.initialize();
    activeStoreRef = store;
    activeInstallationId = discovered.installation.installationId;
    const fastDeployment = new DockerDeployment(
      discovered.installation,
      discovered.discoveryBlockers,
      undefined,
      async (url) => {
        const res = await fetch(url);
        if (!res.ok) throw new Error('500 broken');
        return (await res.json()) as Health;
      },
      (component) =>
        Promise.resolve(
          component === 'backend' ? acrPlatformShaBackend : acrPlatformShaWeb,
        ),
    );
    const realSetTimeout = global.setTimeout;
    jest
      .spyOn(global, 'setTimeout')
      .mockImplementation((fn: (...args: unknown[]) => void, ms?: number) => {
        return realSetTimeout(fn, ms === 2000 ? 5 : ms);
      });
    const planner = new Planner(
      discovered.installation,
      fastDeployment,
      createBackupAdapter(discovered.installation.database),
      mockCatalog(),
      store,
    );
    const control = new UpdateControl(planner);
    const planView = await planner.create();
    const accepted = await control.accept(
      {
        planId: planView.planId,
        idempotencyKey: 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff',
        acknowledgeDowntime: true,
      },
      'admin',
    );
    await new UpdateWorker(planner).run(accepted.jobId);
    const rolledBack = await store.job(accepted.jobId);
    expect(rolledBack.view.status).toBe('rolled_back');
    // Untouched admin pre-pulled `:latest` was preserved!
    expect(latestTags.get(backendRepo)).toBe('sha256:admin-prepulled');

    // 4. When commit() DOES mutate `:latest` from pre-pulled -> 1.1.0, rollback restores the true previous binding (pre-pulled),
    //    NOT origImageId (1.0.0); and if an operator moves `:latest` afterward, rollback preserves the operator's move!
    failNewHealth = false;
    const preCommitPlan = await store.plan(planView.planId);
    // Simulate commit() mutating backend :latest from admin-prepulled -> backend-1.1.0 (while live container is updated).
    const backendLive = findByRef('synology-rustdesk-console-1')!;
    const savedImg = backendLive.Image;
    backendLive.Image = 'sha256:backend-1.1.0';
    await fastDeployment.commit(preCommitPlan);
    expect(latestTags.get(backendRepo)).toBe('sha256:backend-1.1.0');
    backendLive.Image = savedImg;

    // Restoring while `:latest` still points to backend-1.1.0 reverts it back to admin-prepulled (NOT backend-1.0.0)!
    await fastDeployment.restoreDeployment(rolledBack);
    expect(latestTags.get(backendRepo)).toBe('sha256:admin-prepulled');

    // Now re-run commit() on backend (writing backend-1.1.0 to the tag journal) and have an operator move
    // backend `:latest` to sha256:operator-custom; restoreDeployment must preserve the operator's tag!
    backendLive.Image = 'sha256:backend-1.1.0';
    await fastDeployment.commit(preCommitPlan);
    expect(latestTags.get(backendRepo)).toBe('sha256:backend-1.1.0');
    backendLive.Image = savedImg;

    const customImg: DockerImage = {
      Id: 'sha256:operator-custom',
      RepoTags: [`${backendRepo}:latest`],
      RepoDigests: [],
      Config: {},
    };
    images.set('sha256:operator-custom', customImg);
    images.set(`${backendRepo}:latest`, customImg);
    latestTags.set(backendRepo, 'sha256:operator-custom');
    await fastDeployment.restoreDeployment(rolledBack);
    expect(latestTags.get(backendRepo)).toBe('sha256:operator-custom');
    expect(webRepo).toBeTruthy();
  });

  test.each(['x64', 'arm64'] as const)(
    'legacy 3-container Compose deployment (%s): discovers control vs backend, preserves installationId, emits LEGACY_UPDATER_CONTAINER notice, updates all 3 containers + override, and cleans up',
    async (arch) => {
      daemonArch = arch === 'arm64' ? 'aarch64' : 'x86_64';
      const projectDir = join(root, `legacy-stack-${arch}`);
      const legacyDataDir = join(projectDir, 'data');
      const legacyStateDir = join(projectDir, 'updater-state');
      const legacyIpcDir = join(projectDir, 'updater-ipc');
      const legacyMaintDir = join(projectDir, 'updater-maintenance');
      await fs.mkdir(join(legacyDataDir, 'avatars'), { recursive: true });
      await fs.mkdir(legacyStateDir, { recursive: true, mode: 0o700 });
      await fs.mkdir(legacyIpcDir, { recursive: true });
      await fs.mkdir(legacyMaintDir, { recursive: true });
      await fs.writeFile(
        join(legacyDataDir, 'avatars', 'logo.png'),
        'legacy-v1',
      );
      await execSql(
        join(legacyDataDir, 'rustdesk-console.db'),
        "PRAGMA journal_mode=WAL; CREATE TABLE kv(k TEXT PRIMARY KEY, v TEXT); INSERT INTO kv VALUES ('state', 'v1.0.0');",
      );

      const legacyInstallationId = randomUUID();
      await fs.writeFile(
        join(legacyStateDir, 'installation.json'),
        JSON.stringify({
          schemaVersion: 1,
          installationId: legacyInstallationId,
          stateDir: legacyStateDir,
        }),
      );
      const overrideFile = join(projectDir, 'docker-compose.override.yml');
      const initialOverride = JSON.stringify(
        {
          services: {
            'rustdesk-console': {
              image: `ghcr.io/databk/rustdesk-console@sha256:${'1'.repeat(64)}`,
            },
            'rustdesk-console-web': {
              image: `ghcr.io/databk/rustdesk-console-web@sha256:${'2'.repeat(64)}`,
            },
            updater: {
              image: `ghcr.io/databk/rustdesk-console@sha256:${'1'.repeat(64)}`,
            },
          },
        },
        null,
        2,
      );
      await fs.writeFile(overrideFile, initialOverride, 'utf8');

      // Register GHCR v2 images matching shaV2.
      const ghcrBackendV2: DockerImage = {
        Id: 'sha256:backend-1.1.0',
        Config: {
          Env: ['APP_VERSION=1.1.0', `SOURCE_COMMIT=${commitV2}`],
          Labels: { 'org.opencontainers.image.revision': commitV2 },
        },
        RepoDigests: [`ghcr.io/databk/rustdesk-console@sha256:${shaV2}`],
      };
      const ghcrWebV2: DockerImage = {
        Id: 'sha256:web-1.1.0',
        Config: { Labels: { 'org.opencontainers.image.revision': commitV2 } },
        RepoDigests: [`ghcr.io/databk/rustdesk-console-web@sha256:${shaV2}`],
      };
      images.set(
        `ghcr.io/databk/rustdesk-console@sha256:${shaV2}`,
        ghcrBackendV2,
      );
      images.set(
        `ghcr.io/databk/rustdesk-console-web@sha256:${shaV2}`,
        ghcrWebV2,
      );

      // Reconfigure backend & web to 1.12.x 3-container layout (backend does NOT mount docker.sock!).
      const backend = findByRef('synology-rustdesk-console-1')!;
      const web = findByRef('synology-rustdesk-console-web-1')!;
      backend.Config.Image = `ghcr.io/databk/rustdesk-console@sha256:${'1'.repeat(64)}`;
      backend.Config.Env = [
        `PORT=${appPort}`,
        'DATA_DIR=/data',
        'DB_TYPE=sqlite',
        'SYSTEM_UPDATE_SOCKET=/run/rustdesk-console-updater/control.sock',
        'SYSTEM_UPDATE_MAINTENANCE_FILE=/var/lib/rustdesk-console-maintenance/maintenance.json',
      ];
      backend.Mounts = [
        {
          Type: 'bind',
          Source: legacyDataDir,
          Destination: '/data',
          RW: true,
        },
        {
          Type: 'bind',
          Source: legacyIpcDir,
          Destination: '/run/rustdesk-console-updater',
          RW: false,
        },
        {
          Type: 'bind',
          Source: legacyMaintDir,
          Destination: '/var/lib/rustdesk-console-maintenance',
          RW: false,
        },
      ];
      web.Config.Image = `ghcr.io/databk/rustdesk-console-web@sha256:${'2'.repeat(64)}`;

      const updaterId = '3'.repeat(64);
      const helperSocketPath =
        process.platform === 'win32'
          ? `\\\\.\\pipe\\console-3c-helper-${randomUUID()}`
          : join(legacyIpcDir, 'control.sock');
      containers.set(updaterId, {
        Id: updaterId,
        Name: '/synology-updater-1',
        Image: 'sha256:backend-1.0.0',
        State: { Running: true },
        Config: {
          Hostname: updaterId.slice(0, 12),
          Image: `ghcr.io/databk/rustdesk-console@sha256:${'1'.repeat(64)}`,
          Cmd: ['node', '/app/deployment/compose-bootstrap.mjs'],
          Env: [
            'SYSTEM_UPDATE_ROLE=updater',
            `SYSTEM_UPDATE_COMPOSE_ROOT=${projectDir}`,
            `SYSTEM_UPDATE_INSTALLATION=${join(legacyStateDir, 'installation.json')}`,
            `SYSTEM_UPDATE_SOCKET=${helperSocketPath}`,
            `SYSTEM_UPDATE_MAINTENANCE_FILE=${join(legacyMaintDir, 'maintenance.json')}`,
            'SYSTEM_UPDATE_SOCKET_GID=1000',
          ],
          Labels: {
            'com.docker.compose.project': 'synology',
            'com.docker.compose.service': 'updater',
            'com.docker.compose.project.working_dir': projectDir,
            'com.docker.compose.project.config_files': `${join(projectDir, 'docker-compose.yml')},${overrideFile}`,
          },
        },
        HostConfig: { RestartPolicy: { Name: 'unless-stopped' } },
        Mounts: [
          {
            Type: 'bind',
            Source: '/var/run/docker.sock',
            Destination: '/var/run/docker.sock',
            RW: true,
          },
          {
            Type: 'bind',
            Source: projectDir,
            Destination: '/install',
            RW: true,
          },
          {
            Type: 'bind',
            Source: projectDir,
            Destination: projectDir,
            RW: true,
          },
        ],
        NetworkSettings: {
          Networks: {
            synology_default: {
              IPAddress: '127.0.0.1',
              Aliases: ['updater', updaterId.slice(0, 12)],
            },
          },
        },
      });

      // Real control.sock IPC server reflecting live updater container's image version!
      let activeJobIdRef: string | null = null;
      const helperServer = createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          const liveUpdater = findByRef('synology-updater-1');
          const ver =
            liveUpdater?.Image === 'sha256:backend-1.1.0' ? '1.1.0' : '1.0.0';
          const sha = ver === '1.1.0' ? commitV2 : commitV1;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              protocolVersion: 1,
              installationId: legacyInstallationId,
              activeJobId: activeJobIdRef,
              version: ver,
              sourceCommit: sha,
              ready: Boolean(liveUpdater?.State.Running),
            }),
          );
        });
      });
      await new Promise<void>((r) => helperServer.listen(helperSocketPath, r));

      try {
        process.env.DOCKER_CONTAINER_ID = updaterId;
        process.env.SYSTEM_UPDATE_ROLE = 'updater';
        process.env.SYSTEM_UPDATE_COMPOSE_ROOT = projectDir;
        process.env.SYSTEM_UPDATE_SOCKET = helperSocketPath;
        delete process.env.SYSTEM_UPDATE_ROOT;
        delete process.env.DATA_DIR;

        const discovered = await discoverDockerInstallation({
          ipcDir: legacyIpcDir,
        });
        expect(discovered.discoveryBlockers).toEqual([]);
        expect(discovered.installation.installationId).toBe(
          legacyInstallationId,
        );
        expect(discovered.installation.platform.arch).toBe(arch);
        expect(discovered.installation.dataDir).toBe(legacyDataDir);
        expect(discovered.installation.stateDir).toBe(legacyStateDir);
        expect(discovered.installation.docker?.updaterName).toBe(
          'synology-updater-1',
        );
        expect(discovered.installation.docker?.overrideFile).toBe(overrideFile);
        expect(discovered.installation.docker?.composeServices).toEqual({
          backend: 'rustdesk-console',
          web: 'rustdesk-console-web',
          updater: 'updater',
        });
        expect(() =>
          validateInstallation(discovered.installation),
        ).not.toThrow();

        const store = new UpdateStore(discovered.installation.stateDir);
        await store.initialize();
        const deployment = new DockerDeployment(
          discovered.installation,
          discovered.discoveryBlockers,
        );
        const planner = new Planner(
          discovered.installation,
          deployment,
          createBackupAdapter(discovered.installation.database),
          mockCatalog(arch),
          store,
        );
        const caps = await planner.capabilities();
        expect(caps.supported).toBe(true);
        expect(caps.ready).toBe(true);
        expect(caps.notices).toEqual([
          expect.objectContaining({ code: 'LEGACY_UPDATER_CONTAINER' }),
        ]);

        const control = new UpdateControl(planner);
        const plan = await planner.create();
        expect(plan.executable).toBe(true);
        const accepted = await control.accept(
          {
            planId: plan.planId,
            idempotencyKey: randomUUID(),
            acknowledgeDowntime: true,
          },
          'admin-legacy',
        );
        activeJobIdRef = accepted.jobId;

        const worker = findByRef(`rustdesk-console-update-${accepted.jobId}`)!;
        expect(worker).toBeDefined();
        expect(worker.Image).toBe('sha256:backend-1.0.0');
        expect(worker.Config.Env).toContain(
          `SYSTEM_UPDATE_SOCKET=${helperSocketPath}`,
        );
        expect(worker.Config.Env).toContain(`DATA_DIR=${legacyDataDir}`);
        expect(worker.HostConfig.Mounts).toContainEqual(
          expect.objectContaining({
            Type: 'bind',
            Source: projectDir,
            Target: projectDir,
            ReadOnly: false,
          }),
        );

        process.env.DOCKER_CONTAINER_ID = worker.Id;
        await new UpdateWorker(planner).run(accepted.jobId);

        const done = await store.job(accepted.jobId);
        expect(done.view.status).toBe('succeeded');

        // All 3 containers upgraded to verified 1.1.0 image!
        expect(findByRef('synology-rustdesk-console-1')?.Image).toBe(
          'sha256:backend-1.1.0',
        );
        expect(findByRef('synology-rustdesk-console-web-1')?.Image).toBe(
          'sha256:web-1.1.0',
        );
        expect(findByRef('synology-updater-1')?.Image).toBe(
          'sha256:backend-1.1.0',
        );
        expect(findByRef('synology-updater-1')?.State.Running).toBe(true);

        // docker-compose.override.yml updated with verified digests for all 3 services so `docker compose up -d` never downgrades!
        const updatedOverride = JSON.parse(
          await fs.readFile(overrideFile, 'utf8'),
        ) as { services: Record<string, { image: string }> };
        expect(updatedOverride).toEqual({
          services: {
            'rustdesk-console': {
              image: `ghcr.io/databk/rustdesk-console@sha256:${shaV2}`,
            },
            'rustdesk-console-web': {
              image: `ghcr.io/databk/rustdesk-console-web@sha256:${shaV2}`,
            },
            updater: {
              image: `ghcr.io/databk/rustdesk-console@sha256:${shaV2}`,
            },
          },
        });

        // Cleanup removes worker, all 3 `-previous-` containers, and override backup journal!
        worker.State.Running = false;
        const planPrefix = plan.planId.slice(0, 12);
        expect(
          findByRef(`synology-updater-1-previous-${planPrefix}`),
        ).toBeDefined();
        const cleaned = new Set<string>();
        await cleanupFinishedDockerWorkers(
          new DockerEngine(process.env.DOCKER_SOCKET!),
          store,
          legacyInstallationId,
          cleaned,
        );
        expect(cleaned.has(accepted.jobId)).toBe(true);
        expect(
          findByRef(`rustdesk-console-update-${accepted.jobId}`),
        ).toBeUndefined();
        expect(
          findByRef(`synology-rustdesk-console-1-previous-${planPrefix}`),
        ).toBeUndefined();
        expect(
          findByRef(`synology-rustdesk-console-web-1-previous-${planPrefix}`),
        ).toBeUndefined();
        expect(
          findByRef(`synology-updater-1-previous-${planPrefix}`),
        ).toBeUndefined();
        await expect(
          fs.stat(join(legacyStateDir, `docker-override-${planPrefix}.json`)),
        ).rejects.toMatchObject({ code: 'ENOENT' });
      } finally {
        await new Promise<void>((r) => helperServer.close(() => r()));
      }
    },
  );

  test('legacy 3-container Compose deployment rolls back backend, web, updater, data, and docker-compose.override.yml on failure after helper/override update', async () => {
    const projectDir = join(root, 'legacy-rollback');
    const legacyDataDir = join(projectDir, 'data');
    const legacyStateDir = join(projectDir, 'updater-state');
    const legacyIpcDir = join(projectDir, 'updater-ipc');
    const legacyMaintDir = join(projectDir, 'updater-maintenance');
    await fs.mkdir(join(legacyDataDir, 'avatars'), { recursive: true });
    await fs.mkdir(legacyStateDir, { recursive: true, mode: 0o700 });
    await fs.mkdir(legacyIpcDir, { recursive: true });
    await fs.mkdir(legacyMaintDir, { recursive: true });
    await fs.writeFile(join(legacyDataDir, 'avatars', 'logo.png'), 'legacy-v1');
    await execSql(
      join(legacyDataDir, 'rustdesk-console.db'),
      "PRAGMA journal_mode=WAL; CREATE TABLE kv(k TEXT PRIMARY KEY, v TEXT); INSERT INTO kv VALUES ('state', 'v1.0.0');",
    );

    const legacyInstallationId = randomUUID();
    await fs.writeFile(
      join(legacyStateDir, 'installation.json'),
      JSON.stringify({
        schemaVersion: 1,
        installationId: legacyInstallationId,
        stateDir: legacyStateDir,
      }),
    );
    const overrideFile = join(projectDir, 'docker-compose.override.yml');
    const initialOverride = JSON.stringify(
      {
        services: {
          'rustdesk-console': {
            image: `ghcr.io/databk/rustdesk-console@sha256:${'1'.repeat(64)}`,
          },
          'rustdesk-console-web': {
            image: `ghcr.io/databk/rustdesk-console-web@sha256:${'2'.repeat(64)}`,
          },
          updater: {
            image: `ghcr.io/databk/rustdesk-console@sha256:${'1'.repeat(64)}`,
          },
        },
      },
      null,
      2,
    );
    await fs.writeFile(overrideFile, initialOverride, 'utf8');

    images.set(`ghcr.io/databk/rustdesk-console@sha256:${shaV2}`, {
      Id: 'sha256:backend-1.1.0',
      Config: { Env: ['APP_VERSION=1.1.0', `SOURCE_COMMIT=${commitV2}`] },
      RepoDigests: [`ghcr.io/databk/rustdesk-console@sha256:${shaV2}`],
    });
    images.set(`ghcr.io/databk/rustdesk-console-web@sha256:${shaV2}`, {
      Id: 'sha256:web-1.1.0',
      Config: {},
      RepoDigests: [`ghcr.io/databk/rustdesk-console-web@sha256:${shaV2}`],
    });

    const backend = findByRef('synology-rustdesk-console-1')!;
    const web = findByRef('synology-rustdesk-console-web-1')!;
    const origBackendId = backend.Id;
    const origWebId = web.Id;
    backend.Config.Image = `ghcr.io/databk/rustdesk-console@sha256:${'1'.repeat(64)}`;
    backend.Config.Env = [
      `PORT=${appPort}`,
      'DATA_DIR=/data',
      'DB_TYPE=sqlite',
    ];
    backend.Mounts = [
      { Type: 'bind', Source: legacyDataDir, Destination: '/data', RW: true },
    ];
    web.Config.Image = `ghcr.io/databk/rustdesk-console-web@sha256:${'2'.repeat(64)}`;

    const updaterId = '4'.repeat(64);
    const helperSocketPath =
      process.platform === 'win32'
        ? `\\\\.\\pipe\\console-3c-rb-${randomUUID()}`
        : join(legacyIpcDir, 'control.sock');
    containers.set(updaterId, {
      Id: updaterId,
      Name: '/synology-updater-1',
      Image: 'sha256:backend-1.0.0',
      State: { Running: true },
      Config: {
        Hostname: updaterId.slice(0, 12),
        Image: `ghcr.io/databk/rustdesk-console@sha256:${'1'.repeat(64)}`,
        Cmd: ['node', '/app/deployment/compose-bootstrap.mjs'],
        Env: [
          'SYSTEM_UPDATE_ROLE=updater',
          `SYSTEM_UPDATE_COMPOSE_ROOT=${projectDir}`,
          `SYSTEM_UPDATE_SOCKET=${helperSocketPath}`,
          `SYSTEM_UPDATE_MAINTENANCE_FILE=${join(legacyMaintDir, 'maintenance.json')}`,
        ],
        Labels: {
          'com.docker.compose.project': 'synology',
          'com.docker.compose.service': 'updater',
          'com.docker.compose.project.config_files': `${join(projectDir, 'docker-compose.yml')},${overrideFile}`,
        },
      },
      HostConfig: {},
      Mounts: [
        {
          Type: 'bind',
          Source: '/var/run/docker.sock',
          Destination: '/var/run/docker.sock',
          RW: true,
        },
        { Type: 'bind', Source: projectDir, Destination: projectDir, RW: true },
      ],
      NetworkSettings: {
        Networks: {
          synology_default: {
            IPAddress: '127.0.0.1',
            Aliases: ['updater'],
          },
        },
      },
    });

    let activeJobIdRef: string | null = null;
    const helperServer = createServer((_req, res) => {
      const liveUpdater = findByRef('synology-updater-1');
      const ver =
        liveUpdater?.Image === 'sha256:backend-1.1.0' ? '1.1.0' : '1.0.0';
      const sha = ver === '1.1.0' ? commitV2 : commitV1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          protocolVersion: 1,
          installationId: legacyInstallationId,
          activeJobId: activeJobIdRef,
          version: ver,
          sourceCommit: sha,
          ready: Boolean(liveUpdater?.State.Running),
        }),
      );
    });
    await new Promise<void>((r) => helperServer.listen(helperSocketPath, r));

    try {
      process.env.DOCKER_CONTAINER_ID = updaterId;
      process.env.SYSTEM_UPDATE_ROLE = 'updater';
      process.env.SYSTEM_UPDATE_COMPOSE_ROOT = projectDir;
      process.env.SYSTEM_UPDATE_SOCKET = helperSocketPath;
      delete process.env.SYSTEM_UPDATE_ROOT;
      delete process.env.DATA_DIR;

      const discovered = await discoverDockerInstallation({
        ipcDir: legacyIpcDir,
      });
      expect(discovered.discoveryBlockers).toEqual([]);

      const store = new UpdateStore(discovered.installation.stateDir);
      await store.initialize();
      const deployment = new DockerDeployment(
        discovered.installation,
        discovered.discoveryBlockers,
      );
      // Simulate failure right after commit() writes docker-compose.override.yml (before commit_decided).
      const origCommit = deployment.commit.bind(deployment);
      let overrideAfterCommit = '';
      jest.spyOn(deployment, 'commit').mockImplementation(async (p) => {
        await origCommit(p);
        overrideAfterCommit = await fs.readFile(overrideFile, 'utf8');
        await execSql(
          join(legacyDataDir, 'rustdesk-console.db'),
          "UPDATE kv SET v = 'mutated-by-1.1.0' WHERE k = 'state';",
        );
        throw new Error('simulated failure before commit_decided');
      });

      const planner = new Planner(
        discovered.installation,
        deployment,
        createBackupAdapter(discovered.installation.database),
        mockCatalog('x64'),
        store,
      );
      const control = new UpdateControl(planner);
      const plan = await planner.create();
      const accepted = await control.accept(
        {
          planId: plan.planId,
          idempotencyKey: randomUUID(),
          acknowledgeDowntime: true,
        },
        'admin-legacy',
      );
      activeJobIdRef = accepted.jobId;

      const worker = findByRef(`rustdesk-console-update-${accepted.jobId}`)!;
      process.env.DOCKER_CONTAINER_ID = worker.Id;
      await new UpdateWorker(planner).run(accepted.jobId);

      const done = await store.job(accepted.jobId);
      expect(done.view.status).toBe('rolled_back');
      // Confirm commit() actually wrote target digests to override before rollback reverted it.
      expect(overrideAfterCommit).toContain(
        `ghcr.io/databk/rustdesk-console@sha256:${shaV2}`,
      );
      expect(overrideAfterCommit).toContain(
        `ghcr.io/databk/rustdesk-console-web@sha256:${shaV2}`,
      );

      // All 3 original containers restored & running!
      expect(findByRef('synology-rustdesk-console-1')?.Id).toBe(origBackendId);
      expect(findByRef('synology-rustdesk-console-1')?.Image).toBe(
        'sha256:backend-1.0.0',
      );
      expect(findByRef('synology-rustdesk-console-web-1')?.Id).toBe(origWebId);
      expect(findByRef('synology-rustdesk-console-web-1')?.Image).toBe(
        'sha256:web-1.0.0',
      );
      expect(findByRef('synology-updater-1')?.Id).toBe(updaterId);
      expect(findByRef('synology-updater-1')?.Image).toBe(
        'sha256:backend-1.0.0',
      );
      expect(findByRef('synology-updater-1')?.State.Running).toBe(true);

      // Database and docker-compose.override.yml restored byte-for-byte!
      expect(
        await queryVal(
          join(legacyDataDir, 'rustdesk-console.db'),
          "SELECT v FROM kv WHERE k = 'state'",
        ),
      ).toBe('v1.0.0');
      expect(await fs.readFile(overrideFile, 'utf8')).toBe(initialOverride);
    } finally {
      await new Promise<void>((r) => helperServer.close(() => r()));
    }
  });

  test('legacy 3-container discovery blocks diverged/nightly updater builds and refuses to overwrite user-authored or unlisted override files', async () => {
    const projectDir = join(root, 'legacy-guards');
    const legacyDataDir = join(projectDir, 'data');
    const legacyStateDir = join(projectDir, 'updater-state');
    const legacyIpcDir = join(projectDir, 'updater-ipc');
    const legacyMaintDir = join(projectDir, 'updater-maintenance');
    await fs.mkdir(legacyDataDir, { recursive: true });
    await fs.mkdir(legacyStateDir, { recursive: true, mode: 0o700 });
    await fs.mkdir(legacyIpcDir, { recursive: true });
    await fs.mkdir(legacyMaintDir, { recursive: true });
    const overrideFile = join(projectDir, 'docker-compose.override.yml');
    // User-authored override with custom ports must NEVER be adopted as managed.
    await fs.writeFile(
      overrideFile,
      JSON.stringify({
        services: {
          'rustdesk-console-web': {
            image: `ghcr.io/databk/rustdesk-console-web@sha256:${'2'.repeat(64)}`,
            ports: ['8080:80'],
          },
        },
      }),
      'utf8',
    );

    const backend = findByRef('synology-rustdesk-console-1')!;
    const web = findByRef('synology-rustdesk-console-web-1')!;
    backend.Config.Image = `ghcr.io/databk/rustdesk-console@sha256:${'1'.repeat(64)}`;
    backend.Config.Env = [
      `PORT=${appPort}`,
      'DATA_DIR=/data',
      'DB_TYPE=sqlite',
    ];
    backend.Mounts = [
      { Type: 'bind', Source: legacyDataDir, Destination: '/data', RW: true },
    ];
    web.Config.Image = `ghcr.io/databk/rustdesk-console-web@sha256:${'2'.repeat(64)}`;

    const updaterId = '5'.repeat(64);
    const updaterContainer: DockerContainer = {
      Id: updaterId,
      Name: '/synology-updater-1',
      Image: 'sha256:backend-1.0.0',
      State: { Running: true },
      Config: {
        Hostname: updaterId.slice(0, 12),
        Image: `ghcr.io/databk/rustdesk-console@sha256:${'1'.repeat(64)}`,
        Env: [
          'SYSTEM_UPDATE_ROLE=updater',
          `SYSTEM_UPDATE_COMPOSE_ROOT=${projectDir}`,
        ],
        Labels: {
          'com.docker.compose.project': 'synology',
          'com.docker.compose.service': 'updater',
          'com.docker.compose.project.config_files': `${join(projectDir, 'docker-compose.yml')},${overrideFile}`,
        },
      },
      HostConfig: {},
      Mounts: [
        {
          Type: 'bind',
          Source: '/var/run/docker.sock',
          Destination: '/var/run/docker.sock',
          RW: true,
        },
        { Type: 'bind', Source: projectDir, Destination: projectDir, RW: true },
      ],
      NetworkSettings: {
        Networks: {
          synology_default: { IPAddress: '127.0.0.1' },
        },
      },
    };
    containers.set(updaterId, updaterContainer);

    process.env.DOCKER_CONTAINER_ID = updaterId;
    process.env.SYSTEM_UPDATE_ROLE = 'updater';
    process.env.SYSTEM_UPDATE_COMPOSE_ROOT = projectDir;
    delete process.env.SYSTEM_UPDATE_ROOT;
    delete process.env.DATA_DIR;

    // 1. User-authored override with extra keys is NOT adopted (`overrideFile === undefined`).
    const userOverrideDisc = await discoverDockerInstallation({
      ipcDir: legacyIpcDir,
    });
    expect(userOverrideDisc.discoveryBlockers).toEqual([]);
    expect(userOverrideDisc.installation.docker?.overrideFile).toBeUndefined();

    // 2. Managed image-only override NOT listed in explicit config_files is also NOT adopted.
    await fs.writeFile(
      overrideFile,
      JSON.stringify({
        services: {
          'rustdesk-console': {
            image: `ghcr.io/databk/rustdesk-console@sha256:${'1'.repeat(64)}`,
          },
          'rustdesk-console-web': {
            image: `ghcr.io/databk/rustdesk-console-web@sha256:${'2'.repeat(64)}`,
          },
          updater: {
            image: `ghcr.io/databk/rustdesk-console@sha256:${'1'.repeat(64)}`,
          },
        },
      }),
      'utf8',
    );
    updaterContainer.Config.Labels!['com.docker.compose.project.config_files'] =
      join(projectDir, 'docker-compose.yml');
    const unlistedDisc = await discoverDockerInstallation({
      ipcDir: legacyIpcDir,
    });
    expect(unlistedDisc.installation.docker?.overrideFile).toBeUndefined();

    // 3. Diverged updater release (1.0.1 vs backend 1.0.0) blocks with INSTALLATION_DRIFT.
    jest.spyOn(buildInfoModule, 'readBuildInfo').mockReturnValue({
      version: '1.0.1',
      sourceCommit: commitV2,
      ready: true,
    });
    const diverged = await discoverDockerInstallation({ ipcDir: legacyIpcDir });
    expect(diverged.discoveryBlockers.map((b) => b.code)).toContain(
      'INSTALLATION_DRIFT',
    );

    // 4. Nightly/dev updater build blocks with INSTALLATION_VERSION_UNSUPPORTED.
    jest.spyOn(buildInfoModule, 'readBuildInfo').mockReturnValue({
      version: '0.0.0-nightly.20261201',
      sourceCommit: commitV1,
      ready: false,
    });
    const nightly = await discoverDockerInstallation({ ipcDir: legacyIpcDir });
    expect(nightly.discoveryBlockers.map((b) => b.code)).toContain(
      'INSTALLATION_VERSION_UNSUPPORTED',
    );
  });
});
