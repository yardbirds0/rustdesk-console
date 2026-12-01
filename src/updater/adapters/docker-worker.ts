import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import { Installation, InstalledComponent } from '../contracts';
import { assert, UpdateError } from '../errors';
import { terminal, UpdateStore, UUID } from '../store';
import {
  DockerContainer,
  DockerCreate,
  DockerEndpoint,
  DockerEngine,
  DockerMount,
  networkEndpoint,
} from './docker-engine';
import {
  findCoveringMount,
  findDockerSocketMount,
  ManagedRole,
  normalizePosixPath,
  parseEnvList,
  reconstructWorkerMount,
} from './docker-state';

export function workerContainerName(jobId: string): string {
  assert(UUID.test(jobId), 'INVALID_ID', 'Invalid update job identifier.');
  return `rustdesk-console-update-${jobId}`;
}

export async function isDockerWorkerAlive(
  engine: DockerEngine,
  installationId: string,
  jobId: string,
): Promise<boolean> {
  const info = await engine.find(workerContainerName(jobId));
  if (!info) return false;
  assert(
    info.Config.Labels?.['io.rustdesk-console.update-job'] === jobId &&
      info.Config.Labels?.['io.rustdesk-console.installation'] ===
        installationId,
    'OWNERSHIP_UNCERTAIN',
    'The worker container name is occupied by an unrelated container.',
  );
  return info.State.Running;
}

export async function verifyInContainerDaemon(params: {
  engine: DockerEngine;
  installation: Installation;
  settings: NonNullable<Installation['docker']>;
  expected: InstalledComponent;
}): Promise<void> {
  const { engine, installation, settings, expected } = params;
  const defaultSocket = normalizePosixPath(
    join(installation.ipcDir, 'control.sock'),
  );
  const probeScript = `
    const http = require('node:http');
    const req = http.request(
      { socketPath: process.argv[1], method: 'POST', path: '/', timeout: 3000 },
      (res) => {
        let raw = '';
        res.on('data', (c) => (raw += c.toString('utf8')));
        res.on('end', () => {
          if (res.statusCode !== 200) process.exit(2);
          process.stdout.write(raw);
        });
      },
    );
    req.on('error', () => process.exit(3));
    req.on('timeout', () => { req.destroy(); process.exit(4); });
    req.end(JSON.stringify({ operation: 'health', body: {} }));
  `;
  for (let attempt = 0; attempt < 30; attempt++) {
    try {
      const backend = await engine.inspect(settings.backendName);
      assert(
        backend.State.Running,
        'HELPER_VERIFY_FAILED',
        'The backend container hosting the updater daemon is not running.',
      );
      const backendEnv = parseEnvList(backend.Config.Env);
      const socketInsideBackend = normalizePosixPath(
        backendEnv.SYSTEM_UPDATE_SOCKET || defaultSocket,
      );
      const result = await engine.execCommand(
        settings.backendName,
        ['node', '-e', probeScript, socketInsideBackend],
        5_000,
        '1000',
      );
      if (result.exitCode === 0 && result.stdout.trim()) {
        const value = JSON.parse(result.stdout.trim()) as {
          protocolVersion: number;
          installationId: string;
          activeJobId: string | null;
          version: string;
          sourceCommit: string;
          ready: boolean;
        };
        assert(
          value.protocolVersion === 1 &&
            value.installationId === installation.installationId &&
            Boolean(value.activeJobId) &&
            value.ready === true &&
            value.version === expected.version &&
            value.sourceCommit === expected.sourceCommit,
          'HELPER_VERIFY_FAILED',
          'The in-container updater daemon did not match the target release.',
        );
        return;
      }
    } catch {
      // Retry while docker-daemon finishes startup inside the recreated backend container.
    }
    await new Promise((resolveSleep) => setTimeout(resolveSleep, 1_000));
  }
  throw new UpdateError(
    'HELPER_VERIFY_FAILED',
    'The updated in-container updater daemon did not become ready.',
  );
}

function buildWorkerSpec(params: {
  installation: Installation;
  settings: NonNullable<Installation['docker']>;
  isThreeContainer: boolean;
  jobId: string;
  referenceControl: DockerContainer;
  workerImage: string;
  endpoints: Record<string, ReturnType<typeof networkEndpoint>>;
  hostMode: boolean;
}): DockerCreate {
  const {
    installation,
    settings,
    isThreeContainer,
    jobId,
    referenceControl,
    workerImage,
    endpoints,
    hostMode,
  } = params;
  const mounts = referenceControl.Mounts ?? [];
  const socketMount = findDockerSocketMount(mounts, settings.socketPath);
  assert(
    socketMount,
    'DOCKER_SOCKET_MOUNT_MISSING',
    isThreeContainer
      ? 'Cannot spawn update worker without a mounted Docker socket on the updater container.'
      : 'Cannot spawn update worker without a mounted Docker socket on the backend container.',
  );
  const dataMount = findCoveringMount(mounts, installation.dataDir);
  assert(
    dataMount,
    'DATA_DIR_EPHEMERAL',
    'Cannot spawn update worker without a persistent data mount.',
  );
  const stateMount = findCoveringMount(mounts, installation.stateDir);
  assert(
    stateMount && stateMount.RW,
    'DEPLOYMENT_UPDATER_STATE_UNMOUNTED',
    'Cannot spawn update worker without a shared persistent mount covering updater state.',
  );

  const workerMounts: DockerMount[] = [
    {
      Type: 'bind',
      Source: socketMount.source,
      Target: '/var/run/docker.sock',
      ReadOnly: false,
    },
    reconstructWorkerMount(referenceControl, dataMount, false),
  ];
  if (
    normalizePosixPath(stateMount.Destination) !==
    normalizePosixPath(dataMount.Destination)
  ) {
    workerMounts.push(
      reconstructWorkerMount(referenceControl, stateMount, false),
    );
  }
  const mountedTargets = new Set(
    workerMounts.map((m) => normalizePosixPath(m.Target)),
  );
  for (const extra of mounts) {
    const extraDest = normalizePosixPath(extra.Destination);
    if (mountedTargets.has(extraDest)) continue;
    if (
      (extra.Type === 'bind' && extra.Source) ||
      (extra.Type === 'volume' && (extra.Name || extra.Source))
    ) {
      mountedTargets.add(extraDest);
      workerMounts.push(
        reconstructWorkerMount(referenceControl, extra, !extra.RW),
      );
    }
  }

  const controlEnv = parseEnvList(referenceControl.Config.Env);
  const proxyEnv: string[] = [];
  for (const key of [
    'HTTPS_PROXY',
    'https_proxy',
    'NO_PROXY',
    'no_proxy',
    'NODE_EXTRA_CA_CERTS',
    'GITHUB_TOKEN',
  ]) {
    const val = controlEnv[key] || process.env[key];
    if (val) proxyEnv.push(`${key}=${val}`);
  }
  if (proxyEnv.some((e) => /^https_proxy=/i.test(e))) {
    proxyEnv.push('NODE_USE_ENV_PROXY=1');
  }
  const workerSocket =
    process.env.SYSTEM_UPDATE_SOCKET ||
    controlEnv.SYSTEM_UPDATE_SOCKET ||
    join(installation.ipcDir, 'control.sock');
  const hc = referenceControl.HostConfig;

  return {
    Image: workerImage,
    Healthcheck: { Test: ['NONE'] },
    Cmd: ['--system-update-mode=worker', `--job-id=${jobId}`],
    Env: [
      'SYSTEM_UPDATE_DEPLOYMENT=managed-compose',
      `SYSTEM_UPDATE_STATE_DIR=${installation.stateDir}`,
      `SYSTEM_UPDATE_MAINTENANCE_FILE=${installation.maintenanceFile}`,
      ...(isThreeContainer ? [`SYSTEM_UPDATE_SOCKET=${workerSocket}`] : []),
      'DOCKER_SOCKET=/var/run/docker.sock',
      `DATA_DIR=${installation.dataDir}`,
      ...proxyEnv,
    ],
    Labels: {
      'io.rustdesk-console.update-job': jobId,
      'io.rustdesk-console.installation': installation.installationId,
    },
    HostConfig: {
      Mounts: workerMounts,
      RestartPolicy: { Name: 'on-failure', MaximumRetryCount: 10 },
      ...(hc?.ExtraHosts?.length
        ? { ExtraHosts: structuredClone(hc.ExtraHosts) }
        : {}),
      ...(hc?.Dns?.length ? { Dns: structuredClone(hc.Dns) } : {}),
      ...(hc?.DnsSearch?.length
        ? { DnsSearch: structuredClone(hc.DnsSearch) }
        : {}),
      ...(hc?.DnsOptions?.length
        ? { DnsOptions: structuredClone(hc.DnsOptions) }
        : {}),
      ...(hostMode ? { NetworkMode: 'host' } : {}),
    },
    ...(hostMode || Object.keys(endpoints).length === 0
      ? {}
      : { NetworkingConfig: { EndpointsConfig: endpoints } }),
  };
}

export async function startDockerWorker(params: {
  engine: DockerEngine;
  installation: Installation;
  settings: NonNullable<Installation['docker']>;
  jobId: string;
}): Promise<void> {
  const { engine, installation, settings, jobId } = params;
  const isThreeContainer = Boolean(settings.updaterName);
  const name = workerContainerName(jobId);
  const record = await new UpdateStore(installation.stateDir)
    .job(jobId)
    .catch(() => null);
  const controlRole: ManagedRole = isThreeContainer ? 'updater' : 'backend';
  const controlName = isThreeContainer
    ? settings.updaterName!
    : settings.backendName;
  const fallbackPrevName = record
    ? `${controlName}-previous-${record.plan.view.planId.slice(0, 12)}`
    : undefined;

  const liveControl = await engine.find(controlName);
  const prevControl = fallbackPrevName
    ? await engine.find(fallbackPrevName)
    : null;
  const referenceControl = liveControl ?? prevControl;

  const origDocker = record?.originalInstallation.docker;
  const recordedNetworks: Record<string, DockerEndpoint> | undefined =
    controlRole === 'updater'
      ? origDocker?.updaterNetworks
      : origDocker?.backendNetworks;
  const networkSource =
    recordedNetworks ?? referenceControl?.NetworkSettings?.Networks ?? {};
  const endpoints: Record<string, ReturnType<typeof networkEndpoint>> = {};
  for (const [netName, endpoint] of Object.entries(networkSource)) {
    if (netName === 'host' || netName === 'none') continue;
    endpoints[netName] = {
      IPAMConfig: undefined,
      Aliases: [],
      DriverOpts: endpoint.DriverOpts ?? undefined,
    };
  }

  const hostMode = referenceControl?.HostConfig?.NetworkMode === 'host';
  const ensureWorkerNetworks = async (worker: DockerContainer) => {
    if (hostMode) return;
    const attached = worker.NetworkSettings?.Networks ?? {};
    for (const [netName, endpoint] of Object.entries(endpoints)) {
      if (!attached[netName]) {
        await engine.call(
          'POST',
          `/networks/${encodeURIComponent(netName)}/connect`,
          { Container: worker.Id, EndpointConfig: endpoint },
        );
      }
    }
  };

  const existing = await engine.find(name);
  if (existing) {
    if (
      !(await isDockerWorkerAlive(engine, installation.installationId, jobId))
    ) {
      await ensureWorkerNetworks(existing);
      await engine.start(existing.Id);
    }
    return;
  }

  assert(
    referenceControl,
    'DOCKER_NOT_FOUND',
    isThreeContainer
      ? 'Could not locate the updater or backup container to derive worker mounts.'
      : 'Could not locate the backend or backup container to derive worker mounts.',
  );
  const workerImage =
    (isThreeContainer
      ? origDocker?.updaterImageId || settings.updaterImageId
      : origDocker?.backendImageId || settings.backendImageId) ||
    prevControl?.Image ||
    referenceControl.Image;

  const workerSpec = buildWorkerSpec({
    installation,
    settings,
    isThreeContainer,
    jobId,
    referenceControl,
    workerImage,
    endpoints,
    hostMode,
  });

  let workerId: string;
  try {
    workerId = await engine.create(name, workerSpec);
  } catch (error) {
    const raced = await engine.find(name);
    if (
      raced &&
      raced.Config.Labels?.['io.rustdesk-console.update-job'] === jobId &&
      raced.Config.Labels?.['io.rustdesk-console.installation'] ===
        installation.installationId
    ) {
      if (!raced.State.Running) {
        await ensureWorkerNetworks(raced);
        await engine.start(raced.Id);
      }
      return;
    }
    throw error;
  }
  await engine.start(workerId);
}

/**
 * Best-effort cleanup of exited ephemeral helper containers and obsolete
 * `-previous-` rollback containers once their job has reached a terminal state.
 */
export async function cleanupFinishedDockerWorkers(
  engine: DockerEngine,
  store: UpdateStore,
  installationId: string,
  cleanedJobs?: Set<string>,
): Promise<void> {
  const jobs = await store.jobs();
  for (const record of jobs) {
    if (!terminal(record)) continue;
    const jobId = record.view.jobId;
    if (cleanedJobs?.has(jobId)) continue;
    let complete = true;
    const worker = await engine.find(`rustdesk-console-update-${jobId}`);
    if (worker) {
      if (
        !worker.State.Running &&
        worker.Config.Labels?.['io.rustdesk-console.installation'] ===
          installationId
      ) {
        const removed = await engine
          .remove(worker.Id)
          .then(() => true)
          .catch(() => false);
        if (!removed) complete = false;
      } else {
        complete = false;
      }
    }
    const origDocker = record.originalInstallation.docker;
    if (record.view.status === 'succeeded' && origDocker) {
      const planPrefix = record.plan.view.planId.slice(0, 12);
      const targets: readonly (readonly [string, string | undefined])[] = [
        [origDocker.backendName, origDocker.backendId],
        [origDocker.webName, origDocker.webId],
        ...(origDocker.updaterName
          ? ([[origDocker.updaterName, origDocker.updaterId]] as const)
          : []),
      ];
      for (const [base, expectedOrigId] of targets) {
        const prev = await engine.find(`${base}-previous-${planPrefix}`);
        if (!prev) continue;
        if (expectedOrigId && prev.Id !== expectedOrigId) continue;
        if (!prev.State.Running) {
          const removed = await engine
            .remove(prev.Id)
            .then(() => true)
            .catch(() => false);
          if (!removed) complete = false;
        } else {
          complete = false;
        }
      }
      for (const fileName of [
        `docker-prepared-${planPrefix}.json`,
        `docker-created-${planPrefix}.json`,
        `docker-tags-${planPrefix}.json`,
        `docker-override-${planPrefix}.json`,
      ]) {
        const removedFile = await fs
          .rm(join(record.originalInstallation.stateDir, fileName), {
            force: true,
          })
          .then(() => true)
          .catch(() => false);
        if (!removedFile) complete = false;
      }
    }
    if (complete) cleanedJobs?.add(jobId);
  }
}
