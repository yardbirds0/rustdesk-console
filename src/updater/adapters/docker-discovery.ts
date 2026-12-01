import { dirname, join, resolve } from 'node:path';
import {
  Blocker,
  Component,
  Installation,
  InstalledComponent,
  Platform,
} from '../contracts';
import { readBuildInfo } from '../build-info';
import { safeError, UpdateError } from '../errors';
import { validateInstallation } from '../installation';
import { readJson } from '../io';
import { STABLE_VERSION } from '../manifest';
import { HealthReader, readHealth } from './common';
import {
  DockerContainer,
  DockerEngine,
  parseOfficialImage,
} from './docker-engine';
import {
  detectLegacyOverrideFile,
  ensureInstallationId,
  findCoveringMount,
  findDockerSocketMount,
  parseEnvList,
  pathsOverlap,
  resolveDatabaseConfig,
  resolveFallbackInstallationId,
  stripLeadingSlash,
  syntheticComponent,
} from './docker-state';
import {
  detectSelfContainerId,
  findPairedBackendContainer,
  findPairedWebContainer,
  inferContainerPort,
  resolveDataDirInControl,
  resolvePeerHttpOrigin,
  tracksContainerLatestTag,
  validateDeploymentDefinitionSync,
} from './docker-topology';

export interface DiscoveredDockerContext {
  installation: Installation;
  discoveryBlockers: Blocker[];
}

export interface DiscoverDockerOptions {
  socketPath?: string;
  stateDir?: string;
  ipcDir?: string;
  maintenanceFile?: string;
  selfContainerId?: string;
  composeRoot?: string;
  healthReader?: HealthReader;
}

type PersistedDockerInstallation = Installation & {
  compose?: { overrideFile?: string };
};

interface ResolvedDockerPaths {
  socketPath: string;
  dataDir: string;
  stateDir: string;
  ipcDir: string;
  maintenanceFile: string;
  stateIsolated: boolean;
}

function mapDockerArch(daemonArch: string | undefined): 'x64' | 'arm64' {
  const normalized = (daemonArch || process.arch).toLowerCase();
  if (normalized === 'x86_64' || normalized === 'amd64' || normalized === 'x64')
    return 'x64';
  if (normalized === 'aarch64' || normalized === 'arm64') return 'arm64';
  throw new UpdateError(
    'PLATFORM_UNSUPPORTED',
    'Automatic Docker updates support x64 and arm64 Linux hosts.',
  );
}

function resolveInitialPaths(
  options?: DiscoverDockerOptions,
): ResolvedDockerPaths {
  const socketPath =
    options?.socketPath ?? process.env.DOCKER_SOCKET ?? '/var/run/docker.sock';
  const envComposeRoot =
    options?.composeRoot ?? process.env.SYSTEM_UPDATE_COMPOSE_ROOT;
  const envLegacyRole =
    Boolean(envComposeRoot) && process.env.SYSTEM_UPDATE_ROLE === 'updater';
  const dataDir = resolve(
    envLegacyRole && envComposeRoot
      ? join(envComposeRoot, 'data')
      : process.env.DATA_DIR || '/data',
  );
  const updateRoot = resolve(
    process.env.SYSTEM_UPDATE_ROOT || '/var/lib/rustdesk-console-updater',
  );
  const stateDir = resolve(
    options?.stateDir ??
      process.env.SYSTEM_UPDATE_STATE_DIR ??
      (envLegacyRole && envComposeRoot
        ? process.env.SYSTEM_UPDATE_INSTALLATION
          ? dirname(resolve(process.env.SYSTEM_UPDATE_INSTALLATION))
          : join(envComposeRoot, 'updater-state')
        : join(updateRoot, 'state')),
  );
  const ipcDir = resolve(
    options?.ipcDir ??
      process.env.SYSTEM_UPDATE_IPC_DIR ??
      (envLegacyRole && envComposeRoot
        ? process.env.SYSTEM_UPDATE_SOCKET
          ? dirname(resolve(process.env.SYSTEM_UPDATE_SOCKET))
          : join(envComposeRoot, 'updater-ipc')
        : '/run/rustdesk-console-updater'),
  );
  const maintenanceFile = resolve(
    options?.maintenanceFile ??
      process.env.SYSTEM_UPDATE_MAINTENANCE_FILE ??
      (envLegacyRole && envComposeRoot
        ? join(envComposeRoot, 'updater-maintenance', 'maintenance.json')
        : join(updateRoot, 'maintenance.json')),
  );
  return {
    socketPath,
    dataDir,
    stateDir,
    ipcDir,
    maintenanceFile,
    stateIsolated:
      !pathsOverlap(stateDir, dataDir) &&
      !pathsOverlap(maintenanceFile, dataDir),
  };
}

async function resolveLegacyPathsAndBackend(params: {
  engine: DockerEngine;
  control: DockerContainer;
  selfEnv: Record<string, string>;
  composeRoot: string;
  options: DiscoverDockerOptions | undefined;
  paths: ResolvedDockerPaths;
  discoveryBlockers: Blocker[];
}): Promise<{ paths: ResolvedDockerPaths; backend: DockerContainer | null }> {
  const {
    engine,
    control,
    selfEnv,
    composeRoot,
    options,
    paths,
    discoveryBlockers,
  } = params;
  const installFile =
    process.env.SYSTEM_UPDATE_INSTALLATION ??
    selfEnv.SYSTEM_UPDATE_INSTALLATION;
  const socketFile =
    process.env.SYSTEM_UPDATE_SOCKET ??
    selfEnv.SYSTEM_UPDATE_SOCKET ??
    join(composeRoot, 'updater-ipc', 'control.sock');
  const stateDir = resolve(
    options?.stateDir ??
      process.env.SYSTEM_UPDATE_STATE_DIR ??
      selfEnv.SYSTEM_UPDATE_STATE_DIR ??
      (installFile
        ? dirname(resolve(installFile))
        : join(composeRoot, 'updater-state')),
  );
  const ipcDir = resolve(
    options?.ipcDir ??
      process.env.SYSTEM_UPDATE_IPC_DIR ??
      dirname(resolve(socketFile)),
  );
  const maintenanceFile = resolve(
    options?.maintenanceFile ??
      process.env.SYSTEM_UPDATE_MAINTENANCE_FILE ??
      selfEnv.SYSTEM_UPDATE_MAINTENANCE_FILE ??
      join(composeRoot, 'updater-maintenance', 'maintenance.json'),
  );
  let backend: DockerContainer | null = null;
  try {
    backend = await findPairedBackendContainer(engine, control);
  } catch (error) {
    discoveryBlockers.push(safeError(error).blocker());
  }
  let dataDir = join(composeRoot, 'data');
  if (backend) {
    const backendDataDir = parseEnvList(backend.Config.Env).DATA_DIR || '/data';
    const mapped = resolveDataDirInControl(
      control,
      backend,
      backendDataDir,
      composeRoot,
    );
    if (mapped) {
      dataDir = mapped;
    } else {
      discoveryBlockers.push({
        code: 'DATA_DIR_EPHEMERAL',
        message:
          'Mount a writable persistent volume or host directory at DATA_DIR accessible to the updater container before updating.',
      });
    }
  }
  return {
    backend,
    paths: {
      ...paths,
      dataDir,
      stateDir,
      ipcDir,
      maintenanceFile,
      stateIsolated:
        !pathsOverlap(stateDir, dataDir) &&
        !pathsOverlap(maintenanceFile, dataDir),
    },
  };
}

function validateControlMounts(params: {
  control: DockerContainer;
  paths: ResolvedDockerPaths;
  isLegacyUpdater: boolean;
  discoveryBlockers: Blocker[];
}): boolean {
  const { control, paths, isLegacyUpdater, discoveryBlockers } = params;
  const mounts = control.Mounts ?? [];
  if (!findDockerSocketMount(mounts, paths.socketPath)) {
    discoveryBlockers.push({
      code: 'DOCKER_SOCKET_MOUNT_MISSING',
      message: isLegacyUpdater
        ? 'Mount the host Docker socket (e.g. /var/run/docker.sock:/var/run/docker.sock) on updater before updating.'
        : 'Mount the host Docker socket (e.g. /var/run/docker.sock:/var/run/docker.sock) on rustdesk-console before updating.',
    });
  }
  if (!isLegacyUpdater && !findCoveringMount(mounts, paths.dataDir)?.RW) {
    discoveryBlockers.push({
      code: 'DATA_DIR_EPHEMERAL',
      message:
        'Mount a writable persistent volume or host directory at DATA_DIR before updating.',
    });
  }
  const stateWritableMount = Boolean(
    findCoveringMount(mounts, paths.stateDir)?.RW &&
    findCoveringMount(mounts, paths.maintenanceFile)?.RW &&
    (!isLegacyUpdater || findCoveringMount(mounts, paths.ipcDir)?.RW),
  );
  if (!stateWritableMount) {
    discoveryBlockers.push({
      code: 'DEPLOYMENT_UPDATER_STATE_UNMOUNTED',
      message: isLegacyUpdater
        ? 'Mount the Compose project directory read-write on updater so updater-state, updater-ipc, and updater-maintenance are persistent.'
        : 'Mount a writable persistent volume at /var/lib/rustdesk-console-updater (e.g. updater-state:/var/lib/rustdesk-console-updater) before updating.',
    });
  }
  return stateWritableMount;
}

function validateContainerStatesAndImages(params: {
  control: DockerContainer;
  backend: DockerContainer | null;
  web: DockerContainer | null;
  isLegacyUpdater: boolean;
  discoveryBlockers: Blocker[];
}): void {
  const { control, backend, web, isLegacyUpdater, discoveryBlockers } = params;
  if (isLegacyUpdater && backend && !backend.State.Running) {
    discoveryBlockers.push({
      code: 'DEPLOYMENT_CONTAINER_STOPPED',
      message: 'Start the rustdesk-console container before updating.',
    });
  }
  if (web && !web.State.Running) {
    discoveryBlockers.push({
      code: 'DEPLOYMENT_WEB_STOPPED',
      message: 'Start the rustdesk-console-web container before updating.',
    });
  }
  const imageChecks: readonly [
    boolean,
    DockerContainer | null,
    Component,
    string,
  ][] = [
    [isLegacyUpdater, control, 'backend', 'updater'],
    [Boolean(backend), backend, 'backend', 'backend'],
    [Boolean(web), web, 'web', 'web'],
  ];
  for (const [enabled, container, role, label] of imageChecks) {
    if (
      enabled &&
      container &&
      !parseOfficialImage(container.Config.Image ?? '', role)
    ) {
      discoveryBlockers.push({
        code: 'UNTRUSTED_SOURCE',
        message: `The ${label} container does not use an official Docker Hub, GHCR, or ACR image.`,
      });
    }
  }
}

async function probeDiscoveredVersions(params: {
  control: DockerContainer;
  backend: DockerContainer | null;
  web: DockerContainer | null;
  isLegacyUpdater: boolean;
  healthReader: HealthReader;
  discoveryBlockers: Blocker[];
}): Promise<{
  backendVersion: string;
  backendCommit: string;
  backendHealthUrl: string;
  webVersion: string;
  webCommit: string;
  webHealthUrl: string;
}> {
  const {
    control,
    backend,
    web,
    isLegacyUpdater,
    healthReader,
    discoveryBlockers,
  } = params;
  let backendVersion = '0.0.0';
  let backendCommit = '0'.repeat(40);
  let backendHealthUrl = 'http://127.0.0.1:3000/api/system-update/health';
  let backendHealthFailed = false;

  if (!isLegacyUpdater && backend) {
    const backendBuild = readBuildInfo();
    backendVersion = backendBuild.version;
    backendCommit = backendBuild.sourceCommit;
    const backendPort = inferContainerPort(backend, 3000);
    backendHealthUrl = `http://127.0.0.1:${backendPort}/api/system-update/health`;
  } else if (backend?.State.Running) {
    try {
      backendHealthUrl = `${resolvePeerHttpOrigin(control, backend, 3000)}/api/system-update/health`;
      const backendHealth = await healthReader(backendHealthUrl);
      backendVersion = backendHealth.version;
      backendCommit = backendHealth.sourceCommit;
    } catch (error) {
      backendHealthFailed = true;
      discoveryBlockers.push(safeError(error).blocker());
    }
  }

  let webVersion = '0.0.0';
  let webCommit = '0'.repeat(40);
  let webHealthUrl = 'http://rustdesk-console-web/system-update-health.json';
  let webHealthFailed = false;
  if (web?.State.Running) {
    try {
      webHealthUrl = `${resolvePeerHttpOrigin(control, web, 80)}/system-update-health.json`;
      const webHealth = await healthReader(webHealthUrl);
      webVersion = webHealth.version;
      webCommit = webHealth.sourceCommit;
    } catch (error) {
      webHealthFailed = true;
      discoveryBlockers.push(safeError(error).blocker());
    }
  }

  const validRelease = (v: string, c: string) =>
    v !== '0.0.0' &&
    c !== '0'.repeat(40) &&
    STABLE_VERSION.test(v) &&
    /^[a-f0-9]{40}$/.test(c);

  if (
    (!isLegacyUpdater || (backend?.State.Running && !backendHealthFailed)) &&
    !validRelease(backendVersion, backendCommit)
  ) {
    discoveryBlockers.push({
      code: 'INSTALLATION_VERSION_UNSUPPORTED',
      message:
        'Automatic updates require an official stable backend release (not nightly or dev).',
    });
  } else if (
    web?.State.Running &&
    !webHealthFailed &&
    !validRelease(webVersion, webCommit)
  ) {
    discoveryBlockers.push({
      code: 'INSTALLATION_VERSION_UNSUPPORTED',
      message:
        'Automatic updates require an official stable web release (not nightly or dev).',
    });
  }

  if (isLegacyUpdater) {
    const updaterBuild = readBuildInfo();
    if (
      !updaterBuild.ready ||
      !validRelease(updaterBuild.version, updaterBuild.sourceCommit)
    ) {
      discoveryBlockers.push({
        code: 'INSTALLATION_VERSION_UNSUPPORTED',
        message:
          'Automatic updates require an official stable updater release (not nightly or dev).',
      });
    } else if (
      backend?.State.Running &&
      !backendHealthFailed &&
      validRelease(backendVersion, backendCommit) &&
      (updaterBuild.version !== backendVersion ||
        updaterBuild.sourceCommit !== backendCommit)
    ) {
      discoveryBlockers.push({
        code: 'INSTALLATION_DRIFT',
        message:
          'The updater container release differs from the running rustdesk-console backend. Align both containers to the same release before updating.',
      });
    }
  }

  return {
    backendVersion,
    backendCommit,
    backendHealthUrl,
    webVersion,
    webCommit,
    webHealthUrl,
  };
}

async function buildLegacyDockerFields(params: {
  control: DockerContainer;
  backend: DockerContainer | null;
  web: DockerContainer | null;
  composeRoot: string;
  persisted: PersistedDockerInstallation | null;
}): Promise<Partial<NonNullable<Installation['docker']>>> {
  const { control, backend, web, composeRoot, persisted } = params;
  const updaterImage = control.Config.Image ?? '';
  const composeServices =
    backend && web
      ? {
          backend:
            backend.Config.Labels?.['com.docker.compose.service'] ||
            'rustdesk-console',
          web:
            web.Config.Labels?.['com.docker.compose.service'] ||
            'rustdesk-console-web',
          updater:
            control.Config.Labels?.['com.docker.compose.service'] || 'updater',
        }
      : undefined;
  const requiredServices = composeServices
    ? [composeServices.backend, composeServices.web, composeServices.updater]
    : ['rustdesk-console', 'rustdesk-console-web', 'updater'];
  const overrideFile = await detectLegacyOverrideFile(
    control,
    composeRoot,
    requiredServices,
    persisted?.docker?.overrideFile ?? persisted?.compose?.overrideFile,
  );
  return {
    updaterId: control.Id,
    updaterName: stripLeadingSlash(control.Name),
    updaterImage,
    updaterImageId: control.Image,
    updaterUsesLatest: tracksContainerLatestTag(control, {
      id: persisted?.docker?.updaterId,
      image: persisted?.docker?.updaterImage,
      imageId: persisted?.docker?.updaterImageId,
      usesLatest: persisted?.docker?.updaterUsesLatest,
    }),
    updaterNetworks: structuredClone(control.NetworkSettings?.Networks ?? {}),
    ...(overrideFile ? { overrideFile } : {}),
    ...(composeServices ? { composeServices } : {}),
  };
}

function buildFallbackContext(
  error: unknown,
  installationId: string,
  platform: Platform,
  paths: ResolvedDockerPaths,
): DiscoveredDockerContext {
  const build = readBuildInfo();
  return {
    discoveryBlockers: [safeError(error).blocker()],
    installation: {
      schemaVersion: 1,
      installationId,
      deployment: 'managed-compose',
      platform,
      stateDir: paths.stateDir,
      ipcDir: paths.ipcDir,
      maintenanceFile: paths.maintenanceFile,
      dataDir: paths.dataDir,
      backendHealthUrl: 'http://127.0.0.1:3000/api/system-update/health',
      webHealthUrl: 'http://rustdesk-console-web/system-update-health.json',
      current: {
        backend: syntheticComponent(
          'backend',
          build.version,
          build.sourceCommit,
          platform,
        ),
        web: syntheticComponent('web', '0.0.0', '0'.repeat(40), platform),
      },
      database: {
        kind: 'sqlite',
        path: join(paths.dataDir, 'rustdesk-console.db'),
      },
      docker: {
        socketPath: paths.socketPath,
        backendId: '',
        backendName: 'rustdesk-console',
        backendImage: '',
        webId: '',
        webName: 'rustdesk-console-web',
        webImage: '',
      },
    },
  };
}

function assembleDiscoveredInstallation(params: {
  installationId: string;
  platform: Platform;
  paths: ResolvedDockerPaths;
  backend: DockerContainer | null;
  web: DockerContainer | null;
  health: Awaited<ReturnType<typeof probeDiscoveredVersions>>;
  database: Installation['database'];
  persisted: PersistedDockerInstallation | null;
  legacyDockerFields: Partial<NonNullable<Installation['docker']>>;
}): Installation {
  const {
    installationId,
    platform,
    paths,
    backend,
    web,
    health,
    database,
    persisted,
    legacyDockerFields,
  } = params;
  const buildCurrent = (
    component: Component,
    version: string,
    commit: string,
  ): InstalledComponent => {
    const prev = persisted?.current?.[component];
    return prev &&
      prev.version === version &&
      prev.sourceCommit === commit &&
      prev.manifest?.releaseId > 0
      ? prev
      : syntheticComponent(component, version, commit, platform);
  };
  const backendImage = backend?.Config.Image ?? '';
  const webImage = web?.Config.Image ?? '';
  return {
    schemaVersion: 1,
    installationId,
    deployment: 'managed-compose',
    platform,
    stateDir: paths.stateDir,
    ipcDir: paths.ipcDir,
    maintenanceFile: paths.maintenanceFile,
    dataDir: paths.dataDir,
    backendHealthUrl: health.backendHealthUrl,
    webHealthUrl: health.webHealthUrl,
    current: {
      backend: buildCurrent(
        'backend',
        health.backendVersion,
        health.backendCommit,
      ),
      web: buildCurrent('web', health.webVersion, health.webCommit),
    },
    database,
    docker: {
      socketPath: paths.socketPath,
      backendId: backend?.Id ?? '',
      backendName: backend
        ? stripLeadingSlash(backend.Name)
        : 'rustdesk-console',
      backendImage,
      backendImageId: backend?.Image ?? '',
      backendUsesLatest: tracksContainerLatestTag(backend, {
        id: persisted?.docker?.backendId,
        image: persisted?.docker?.backendImage,
        imageId: persisted?.docker?.backendImageId,
        usesLatest: persisted?.docker?.backendUsesLatest,
      }),
      backendNetworks: structuredClone(
        backend?.NetworkSettings?.Networks ?? {},
      ),
      webId: web?.Id ?? '',
      webName: web ? stripLeadingSlash(web.Name) : 'rustdesk-console-web',
      webImage,
      webImageId: web?.Image ?? '',
      webUsesLatest: tracksContainerLatestTag(web, {
        id: persisted?.docker?.webId,
        image: persisted?.docker?.webImage,
        imageId: persisted?.docker?.webImageId,
        usesLatest: persisted?.docker?.webUsesLatest,
      }),
      webNetworks: structuredClone(web?.NetworkSettings?.Networks ?? {}),
      ...legacyDockerFields,
    },
  };
}

function resolveDaemonPlatform(
  daemonInfo: { OSType: string; Architecture?: string },
  fallbackArch: 'x64' | 'arm64',
  discoveryBlockers: Blocker[],
): Platform {
  if (daemonInfo.OSType && daemonInfo.OSType.toLowerCase() !== 'linux') {
    discoveryBlockers.push({
      code: 'DOCKER_UNSUPPORTED',
      message: 'Automatic Docker updates require a Linux Docker daemon.',
    });
  }
  let arch: 'x64' | 'arm64' = fallbackArch;
  try {
    arch = mapDockerArch(daemonInfo.Architecture);
  } catch (error) {
    discoveryBlockers.push(safeError(error).blocker());
  }
  return { os: 'linux', arch, libc: 'musl' };
}

/**
 * Inspect live Docker containers via `/var/run/docker.sock` without requiring
 * `CONSOLE_INSTALL_DIR`, `docker-compose.override.yml`, or static file hashes.
 * Also supports legacy 3-container Compose layouts where the dedicated `updater`
 * container hosts the control daemon.
 */
export async function discoverDockerInstallation(
  options?: DiscoverDockerOptions,
): Promise<DiscoveredDockerContext> {
  let paths = resolveInitialPaths(options);
  const engine = new DockerEngine(paths.socketPath);
  const discoveryBlockers: Blocker[] = [];
  const fallbackPlatform: Platform = {
    os: 'linux',
    arch: process.arch === 'arm64' ? 'arm64' : 'x64',
    libc: 'musl',
  };

  let daemonInfo: { OSType: string; Architecture?: string };
  let self: DockerContainer;
  try {
    daemonInfo = await engine.info();
    self = await engine.inspect(
      options?.selfContainerId ?? detectSelfContainerId(),
    );
  } catch (error) {
    const id = await resolveFallbackInstallationId(
      paths.stateDir,
      paths.stateIsolated,
    );
    return buildFallbackContext(error, id, fallbackPlatform, paths);
  }

  const platform = resolveDaemonPlatform(
    daemonInfo,
    fallbackPlatform.arch,
    discoveryBlockers,
  );

  const selfEnv = parseEnvList(self.Config.Env);
  const composeRootRaw =
    options?.composeRoot ??
    process.env.SYSTEM_UPDATE_COMPOSE_ROOT ??
    selfEnv.SYSTEM_UPDATE_COMPOSE_ROOT;
  const isLegacyUpdater = Boolean(
    composeRootRaw &&
    (process.env.SYSTEM_UPDATE_ROLE === 'updater' ||
      selfEnv.SYSTEM_UPDATE_ROLE === 'updater' ||
      self.Config.Labels?.['com.docker.compose.service'] === 'updater'),
  );
  const composeRoot = isLegacyUpdater ? resolve(composeRootRaw) : undefined;
  const control = self;
  let backend: DockerContainer | null = isLegacyUpdater ? null : self;

  if (isLegacyUpdater && composeRoot) {
    const legacy = await resolveLegacyPathsAndBackend({
      engine,
      control,
      selfEnv,
      composeRoot,
      options,
      paths,
      discoveryBlockers,
    });
    paths = legacy.paths;
    backend = legacy.backend;
  }

  const stateWritableMount = validateControlMounts({
    control,
    paths,
    isLegacyUpdater,
    discoveryBlockers,
  });
  const canPersistState = paths.stateIsolated && stateWritableMount;
  const installationId = canPersistState
    ? await ensureInstallationId(paths.stateDir)
    : await resolveFallbackInstallationId(paths.stateDir, paths.stateIsolated);

  let web: DockerContainer | null = null;
  if (backend) {
    try {
      web = await findPairedWebContainer(engine, backend);
    } catch (error) {
      discoveryBlockers.push(safeError(error).blocker());
    }
  }
  validateContainerStatesAndImages({
    control,
    backend,
    web,
    isLegacyUpdater,
    discoveryBlockers,
  });

  const health = await probeDiscoveredVersions({
    control,
    backend,
    web,
    isLegacyUpdater,
    healthReader: options?.healthReader ?? readHealth,
    discoveryBlockers,
  });
  const database = await resolveDatabaseConfig({
    env: backend ? parseEnvList(backend.Config.Env) : {},
    isLegacyUpdater,
    stateDir: paths.stateDir,
    dataDir: paths.dataDir,
    canPersistState,
    discoveryBlockers,
  });
  const persisted = paths.stateIsolated
    ? await readJson<PersistedDockerInstallation>(
        join(paths.stateDir, 'installation.json'),
      ).catch(() => null)
    : null;
  const legacyDockerFields =
    isLegacyUpdater && composeRoot
      ? await buildLegacyDockerFields({
          control,
          backend,
          web,
          composeRoot,
          persisted,
        })
      : {};
  const installation = assembleDiscoveredInstallation({
    installationId,
    platform,
    paths,
    backend,
    web,
    health,
    database,
    persisted,
    legacyDockerFields,
  });
  await validateDeploymentDefinitionSync({
    engine,
    installation,
    control,
    backend,
    web,
    discoveryBlockers,
  });
  try {
    validateInstallation(installation);
  } catch (error) {
    const blocker = safeError(error).blocker();
    if (!discoveryBlockers.some((b) => b.code === blocker.code)) {
      discoveryBlockers.push(blocker);
    }
  }
  return { installation, discoveryBlockers };
}
