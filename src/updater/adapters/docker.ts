import { randomUUID } from 'node:crypto';
import { promises as fs, readFileSync } from 'node:fs';
import {
  dirname,
  isAbsolute,
  join,
  posix,
  relative,
  resolve,
  sep,
} from 'node:path';
import {
  Blocker,
  Component,
  DatabaseConfig,
  DeploymentAdapter,
  Installation,
  InstalledComponent,
  JobRecord,
  PersistedPlan,
  Platform,
  ReleaseArtifact,
  ReleaseManifest,
  OFFICIAL_REPOSITORIES,
} from '../contracts';
import { readBuildInfo } from '../build-info';
import { assert, safeError, UpdateError } from '../errors';
import { assertProtectedStateDir, validateInstallation } from '../installation';
import { atomicWrite, atomicWriteText, digest, missing, readJson } from '../io';
import { STABLE_VERSION } from '../manifest';
import { terminal, UpdateStore, UUID } from '../store';
import {
  canonical,
  HealthReader,
  readHealth,
  verifyHealth,
  verifyHelper,
} from './common';
import {
  containerFingerprint,
  DockerContainer,
  DockerCreate,
  DockerEngine,
  DockerMount,
  networkEndpoint,
  parseOfficialImage,
  PlatformDigestResolver,
  replacementConfig,
  targetImageReference,
  usesLatestTag,
} from './docker-engine';

export interface DiscoveredDockerContext {
  installation: Installation;
  discoveryBlockers: Blocker[];
}

function parseEnvList(entries?: string[] | null): Record<string, string> {
  const map: Record<string, string> = {};
  for (const item of entries ?? []) {
    const idx = item.indexOf('=');
    if (idx < 0) map[item] = '';
    else map[item.slice(0, idx)] = item.slice(idx + 1);
  }
  return map;
}

function normalizePosixPath(value: string): string {
  const forward = value.replace(/\\/g, '/');
  // Strip Windows drive prefix (`D:/foo` -> `/foo`) only for container mount comparison.
  const withoutDrive = /^[A-Za-z]:\//.test(forward)
    ? forward.slice(2)
    : forward;
  return posix.resolve('/', withoutDrive);
}

function reconstructWorkerMount(
  container: DockerContainer,
  liveMount: DockerContainer['Mounts'][number],
  readOnly: boolean,
): DockerMount {
  const dest = normalizePosixPath(liveMount.Destination);
  const configured = (container.HostConfig?.Mounts ?? []).find(
    (item) => normalizePosixPath(item.Target) === dest,
  );
  if (liveMount.Type === 'volume') {
    const source = liveMount.Name ?? configured?.Source ?? liveMount.Source;
    assert(
      source,
      'DEPLOYMENT_MOUNT_UNSUPPORTED',
      'Cannot reproduce a container volume mount without a volume name.',
    );
    const volumeOptions = configured?.VolumeOptions
      ? { ...structuredClone(configured.VolumeOptions), NoCopy: true }
      : { NoCopy: true };
    return {
      Type: 'volume',
      Source: source,
      Target: liveMount.Destination,
      ReadOnly: readOnly,
      VolumeOptions: volumeOptions,
    };
  }
  assert(
    liveMount.Source,
    'DEPLOYMENT_MOUNT_UNSUPPORTED',
    'Cannot reproduce a container bind mount without a host source path.',
  );
  return {
    Type: 'bind',
    Source: liveMount.Source,
    Target: liveMount.Destination,
    ReadOnly: readOnly,
    ...(configured?.BindOptions
      ? { BindOptions: structuredClone(configured.BindOptions) }
      : {}),
  };
}

export function findDockerSocketMount(
  mounts: DockerContainer['Mounts'] = [],
  configuredSocket: string,
): { source: string } | null {
  const normalizedSocket = configuredSocket.startsWith('/')
    ? posix.normalize(configuredSocket)
    : '/var/run/docker.sock';
  const candidates = Array.from(
    new Set<string>([
      normalizedSocket,
      '/var/run/docker.sock',
      '/run/docker.sock',
    ]),
  );
  for (const target of candidates) {
    for (const m of mounts) {
      if (m.Type !== 'bind' || !m.Source) continue;
      if (normalizePosixPath(m.Destination) === target) {
        return { source: m.Source };
      }
    }
    const covering = findCoveringMount(mounts, target);
    if (covering && covering.Type === 'bind' && covering.Source) {
      const dest = normalizePosixPath(covering.Destination);
      const rel = posix.relative(dest, target);
      return {
        source: rel ? posix.join(covering.Source, rel) : covering.Source,
      };
    }
  }
  return null;
}

function findCoveringMount(
  mounts: DockerContainer['Mounts'] = [],
  targetPath: string,
): DockerContainer['Mounts'][number] | undefined {
  const target = normalizePosixPath(targetPath);
  let best: DockerContainer['Mounts'][number] | undefined;
  let bestLen = 0;
  for (const mount of mounts) {
    if (!['bind', 'volume'].includes(mount.Type)) continue;
    const dest = normalizePosixPath(mount.Destination);
    if (dest === '/') continue;
    if (target === dest || target.startsWith(`${dest}/`)) {
      if (dest.length > bestLen) {
        best = mount;
        bestLen = dest.length;
      }
    }
  }
  return best;
}

export function detectSelfContainerId(
  mountinfoReader: () => string = () =>
    readFileSync('/proc/self/mountinfo', 'utf8'),
  cgroupReader: () => string = () => readFileSync('/proc/self/cgroup', 'utf8'),
): string {
  if (process.env.DOCKER_CONTAINER_ID?.trim()) {
    return process.env.DOCKER_CONTAINER_ID.trim();
  }
  try {
    const text = mountinfoReader();
    for (const line of text.split('\n')) {
      const fields = line.trim().split(' ');
      const mountPoint = fields[4];
      if (
        mountPoint === '/etc/hostname' ||
        mountPoint === '/etc/hosts' ||
        mountPoint === '/etc/resolv.conf'
      ) {
        const match = /\/([a-f0-9]{64})(?:\/|$)/.exec(line);
        if (match) return match[1];
      }
    }
  } catch {
    // Fall through to cgroup / container short ID check.
  }
  try {
    const cgroup = cgroupReader();
    const match = /([a-f0-9]{64})(?:\.scope)?$/m.exec(cgroup);
    if (match) return match[1];
  } catch {
    // Fall through to HOSTNAME check.
  }
  const host = process.env.HOSTNAME?.trim();
  assert(
    host && /^[a-f0-9]{12,64}$/.test(host),
    'DEPLOYMENT_SELF_UNKNOWN',
    'Could not determine the running backend container identity.',
  );
  return host;
}

function stripLeadingSlash(name: string): string {
  return name.replace(/^\/+/, '');
}

function formatHostForUrl(host: string): string {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}

function inferContainerPort(
  container: DockerContainer,
  fallbackPort: number,
): number {
  const env = parseEnvList(container.Config.Env);
  if (env.PORT && /^\d+$/.test(env.PORT.trim())) {
    const parsed = Number(env.PORT.trim());
    if (parsed >= 1 && parsed <= 65535) return parsed;
  }
  const exposed = Object.keys(container.Config.ExposedPorts ?? {});
  if (exposed.some((key) => key.toLowerCase() === `${fallbackPort}/tcp`)) {
    return fallbackPort;
  }
  for (const key of exposed) {
    const match = /^(\d+)\/tcp$/i.exec(key);
    if (match) {
      const parsed = Number(match[1]);
      if (parsed >= 1 && parsed <= 65535) return parsed;
    }
  }
  return fallbackPort;
}

/**
 * Resolve an internal HTTP base URL from `observer` (either backend or worker)
 * to `target` over a shared Docker network or host network.
 */
export function resolvePeerHttpOrigin(
  observer: DockerContainer,
  target: DockerContainer,
  defaultPort: number,
): string {
  const port = inferContainerPort(target, defaultPort);
  if (
    observer.HostConfig?.NetworkMode === 'host' &&
    target.HostConfig?.NetworkMode === 'host'
  ) {
    return `http://127.0.0.1:${port}`;
  }
  const observerNets = observer.NetworkSettings?.Networks ?? {};
  const targetNets = target.NetworkSettings?.Networks ?? {};
  for (const [netName, targetEndpoint] of Object.entries(targetNets)) {
    if (!observerNets[netName]) continue;
    const ip = targetEndpoint?.IPAddress || targetEndpoint?.GlobalIPv6Address;
    if (ip) {
      return `http://${formatHostForUrl(ip)}:${port}`;
    }
    if (netName !== 'bridge') {
      return `http://${stripLeadingSlash(target.Name)}:${port}`;
    }
  }
  if (observer.HostConfig?.NetworkMode === 'host') {
    for (const targetEndpoint of Object.values(targetNets)) {
      const ip = targetEndpoint?.IPAddress || targetEndpoint?.GlobalIPv6Address;
      if (ip) {
        return `http://${formatHostForUrl(ip)}:${port}`;
      }
    }
  }
  throw new UpdateError(
    'DEPLOYMENT_NETWORK_ISOLATED',
    'The backend and web containers do not share a reachable Docker network.',
  );
}

function syntheticComponent(
  component: Component,
  version: string,
  sourceCommit: string,
  platform: Platform,
): InstalledComponent {
  const safeVersion = STABLE_VERSION.test(version) ? version : '0.0.0';
  const safeCommit = /^[a-f0-9]{40}$/.test(sourceCommit)
    ? sourceCommit
    : '0'.repeat(40);
  const repository = OFFICIAL_REPOSITORIES[component];
  const sha256 = '0'.repeat(64);
  const artifact: ReleaseArtifact = {
    kind: 'oci',
    platform,
    name: `${component}-linux-${platform.arch}`,
    url: `ghcr.io/${repository}@sha256:${sha256}`,
    sha256,
    size: 1,
  };
  const manifest: ReleaseManifest = {
    schemaVersion: 1,
    repository,
    component,
    version: safeVersion,
    releaseId: 0,
    tag: safeVersion,
    sourceCommit: safeCommit,
    publishedAt: '1970-01-01T00:00:00.000Z',
    peerVersionRange: '>=0.0.0',
    updaterProtocol: 1,
    maintenanceProtocol: 1,
    bundleFormat: 1,
    artifacts: [artifact],
  };
  return { version: safeVersion, sourceCommit: safeCommit, artifact, manifest };
}

function isHelperOrBackupContainer(
  labels: Record<string, string> | null | undefined,
  names?: string[] | null,
): boolean {
  if (labels?.['io.rustdesk-console.update-job']) return true;
  if (labels?.['com.docker.compose.oneoff'] === 'True') return true;
  return (names ?? []).some((n) => /-previous-[0-9a-f-]{8,}$/i.test(n));
}

function selectUniqueContainerMatch(
  matches: DockerContainer[],
  ambiguousCode: string,
  ambiguousMessage: string,
): DockerContainer | null {
  if (matches.length === 0) return null;
  if (matches.length === 1) return matches[0];
  const running = matches.filter((c) => c.State.Running);
  if (running.length === 1) return running[0];
  throw new UpdateError(ambiguousCode, ambiguousMessage);
}

const LEGACY_OVERRIDE_NAMES = [
  'compose.override.yml',
  'compose.override.yaml',
  'docker-compose.override.yml',
  'docker-compose.override.yaml',
];

async function isRegularFile(filePath: string): Promise<boolean> {
  try {
    const stat = await fs.lstat(filePath);
    return stat.isFile() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

async function isManagedImageOnlyOverride(
  filePath: string,
  requiredServices: readonly string[],
): Promise<boolean> {
  if (!(await isRegularFile(filePath))) return false;
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return false;
    }
    const topKeys = Object.keys(parsed);
    if (topKeys.length !== 1 || topKeys[0] !== 'services') return false;
    const services = (parsed as { services: unknown }).services;
    if (!services || typeof services !== 'object' || Array.isArray(services)) {
      return false;
    }
    const entries = Object.entries(services as Record<string, unknown>);
    const requiredSet = new Set(requiredServices);
    if (entries.length !== requiredSet.size) return false;
    return entries.every(([svcName, svcDef]) => {
      if (!requiredSet.has(svcName)) return false;
      if (!svcDef || typeof svcDef !== 'object' || Array.isArray(svcDef)) {
        return false;
      }
      const svcKeys = Object.keys(svcDef);
      const image = (svcDef as { image?: unknown }).image;
      return (
        svcKeys.length === 1 &&
        svcKeys[0] === 'image' &&
        typeof image === 'string' &&
        image.trim().length > 0
      );
    });
  } catch {
    return false;
  }
}

async function detectLegacyOverrideFile(
  control: DockerContainer,
  composeRoot: string,
  requiredServices: readonly string[],
  recordedOverrideFile?: string,
): Promise<string | undefined> {
  const normalizedRoot = normalizePosixPath(composeRoot);
  const matchesRecordedOwnership = (candidate: string): boolean =>
    !recordedOverrideFile ||
    resolve(candidate) === resolve(recordedOverrideFile);
  const recorded =
    control.Config.Labels?.['com.docker.compose.project.config_files'];
  if (recorded && recorded.trim().length > 0) {
    const files = recorded
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean);
    for (const entry of [...files].reverse()) {
      const normalizedEntry = normalizePosixPath(entry);
      const base = posix.basename(normalizedEntry);
      if (!LEGACY_OVERRIDE_NAMES.includes(base)) continue;
      if (
        posix.isAbsolute(entry) &&
        posix.dirname(normalizedEntry) !== normalizedRoot
      ) {
        continue;
      }
      const candidate = join(composeRoot, base);
      if (
        matchesRecordedOwnership(candidate) &&
        (await isManagedImageOnlyOverride(candidate, requiredServices))
      ) {
        return candidate;
      }
    }
    // When Compose recorded explicit config_files without a managed override,
    // do not adopt an unrelated override file from the directory.
    return undefined;
  }
  for (const name of LEGACY_OVERRIDE_NAMES) {
    const candidate = join(composeRoot, name);
    if (
      matchesRecordedOwnership(candidate) &&
      (await isManagedImageOnlyOverride(candidate, requiredServices))
    ) {
      return candidate;
    }
  }
  return undefined;
}

function resolveVolumeSubpath(
  container: DockerContainer,
  destination: string,
): string {
  const normDest = normalizePosixPath(destination);
  const configured = (container.HostConfig?.Mounts ?? []).find(
    (item) => normalizePosixPath(item.Target) === normDest,
  );
  const raw = configured?.VolumeOptions?.Subpath?.trim() ?? '';
  if (!raw) return '';
  return posix.normalize(raw.replace(/\\/g, '/')).replace(/^\/+/, '');
}

function resolveDataDirInControl(
  control: DockerContainer,
  backend: DockerContainer,
  backendDataDir: string,
  composeRoot: string,
): string | null {
  const backendMount = findCoveringMount(backend.Mounts ?? [], backendDataDir);
  if (!backendMount || !backendMount.RW) return null;
  const subRel = posix.relative(
    normalizePosixPath(backendMount.Destination),
    normalizePosixPath(backendDataDir),
  );
  if (backendMount.Type === 'bind' && backendMount.Source) {
    const hostDataPath = subRel
      ? posix.join(normalizePosixPath(backendMount.Source), subRel)
      : normalizePosixPath(backendMount.Source);
    const normalizedRoot = normalizePosixPath(composeRoot);
    let best: DockerContainer['Mounts'][number] | undefined;
    let bestPreferred = false;
    let bestLen = 0;
    for (const mount of control.Mounts ?? []) {
      if (mount.Type !== 'bind' || !mount.RW || !mount.Source) continue;
      const src = normalizePosixPath(mount.Source);
      if (hostDataPath !== src && !hostDataPath.startsWith(`${src}/`)) continue;
      const dest = normalizePosixPath(mount.Destination);
      const preferred =
        dest === normalizedRoot || dest.startsWith(`${normalizedRoot}/`);
      if (
        !best ||
        (preferred && !bestPreferred) ||
        (preferred === bestPreferred && src.length > bestLen)
      ) {
        best = mount;
        bestPreferred = preferred;
        bestLen = src.length;
      }
    }
    if (!best) return null;
    const controlRel = posix.relative(
      normalizePosixPath(best.Source),
      hostDataPath,
    );
    return controlRel
      ? resolve(best.Destination, ...controlRel.split('/'))
      : resolve(best.Destination);
  }
  if (backendMount.Type === 'volume' && backendMount.Name) {
    const backendSubpath = resolveVolumeSubpath(
      backend,
      backendMount.Destination,
    );
    const backendVolPath = posix.resolve('/', backendSubpath, subRel || '.');
    for (const mount of control.Mounts ?? []) {
      if (
        mount.Type !== 'volume' ||
        !mount.RW ||
        mount.Name !== backendMount.Name
      ) {
        continue;
      }
      const controlSubpath = resolveVolumeSubpath(control, mount.Destination);
      const controlVolRoot = posix.resolve('/', controlSubpath || '.');
      if (
        backendVolPath !== controlVolRoot &&
        !backendVolPath.startsWith(
          controlVolRoot === '/' ? '/' : `${controlVolRoot}/`,
        )
      ) {
        continue;
      }
      const relFromControl = posix.relative(controlVolRoot, backendVolPath);
      return relFromControl
        ? resolve(mount.Destination, ...relFromControl.split('/'))
        : resolve(mount.Destination);
    }
    return null;
  }
  return null;
}

export async function findPairedBackendContainer(
  engine: DockerEngine,
  control: DockerContainer,
): Promise<DockerContainer> {
  const all = await engine.list(true);
  const candidates = all.filter(
    (item) =>
      item.Id !== control.Id &&
      !isHelperOrBackupContainer(item.Labels, item.Names),
  );

  const safeInspect = async (id: string): Promise<DockerContainer | null> => {
    try {
      return await engine.inspect(id);
    } catch (error) {
      if (safeError(error).code === 'DOCKER_NOT_FOUND') return null;
      throw error;
    }
  };

  const project = control.Config.Labels?.['com.docker.compose.project'];
  if (project) {
    const inProject: DockerContainer[] = [];
    for (const item of candidates) {
      if (item.Labels?.['com.docker.compose.project'] !== project) continue;
      const inspected = await safeInspect(item.Id);
      if (!inspected) continue;
      const svc = inspected.Config.Labels?.['com.docker.compose.service'];
      if (
        svc === 'rustdesk-console' ||
        (svc !== 'updater' &&
          Boolean(parseOfficialImage(inspected.Config.Image ?? '', 'backend')))
      ) {
        inProject.push(inspected);
      }
    }
    const selected = selectUniqueContainerMatch(
      inProject,
      'DEPLOYMENT_BACKEND_AMBIGUOUS',
      'Multiple backend containers were found in the same Compose project.',
    );
    assert(
      selected,
      'DEPLOYMENT_BACKEND_NOT_FOUND',
      'Could not locate the paired rustdesk-console container in this Compose project.',
    );
    return selected;
  }

  const controlNets = new Set(
    Object.keys(control.NetworkSettings?.Networks ?? {}),
  );
  const controlHostMode = control.HostConfig?.NetworkMode === 'host';
  const sharedMatches: DockerContainer[] = [];
  for (const item of candidates) {
    const inspected = await safeInspect(item.Id);
    if (!inspected) continue;
    const svc = inspected.Config.Labels?.['com.docker.compose.service'];
    if (svc === 'updater') continue;
    if (!parseOfficialImage(inspected.Config.Image ?? '', 'backend')) continue;
    const targetNets = inspected.NetworkSettings?.Networks ?? {};
    const sharesNet =
      (controlHostMode &&
        (inspected.HostConfig?.NetworkMode === 'host' ||
          Object.values(targetNets).some((ep) =>
            Boolean(ep?.IPAddress || ep?.GlobalIPv6Address),
          ))) ||
      Object.keys(targetNets).some((net) => controlNets.has(net));
    if (sharesNet) sharedMatches.push(inspected);
  }
  const selected = selectUniqueContainerMatch(
    sharedMatches,
    'DEPLOYMENT_BACKEND_AMBIGUOUS',
    'Multiple rustdesk-console containers share the network; deploy each stack on its own network.',
  );
  assert(
    selected,
    'DEPLOYMENT_BACKEND_NOT_FOUND',
    'Could not locate the paired rustdesk-console container.',
  );
  return selected;
}

export async function findPairedWebContainer(
  engine: DockerEngine,
  backend: DockerContainer,
): Promise<DockerContainer> {
  const all = await engine.list(true);
  const candidates = all.filter(
    (item) =>
      item.Id !== backend.Id &&
      !isHelperOrBackupContainer(item.Labels, item.Names),
  );

  const safeInspect = async (id: string): Promise<DockerContainer | null> => {
    try {
      return await engine.inspect(id);
    } catch (error) {
      if (safeError(error).code === 'DOCKER_NOT_FOUND') return null;
      throw error;
    }
  };

  const project = backend.Config.Labels?.['com.docker.compose.project'];
  if (project) {
    const inProject: DockerContainer[] = [];
    for (const item of candidates) {
      if (item.Labels?.['com.docker.compose.project'] !== project) continue;
      const inspected = await safeInspect(item.Id);
      if (!inspected) continue;
      const svc = inspected.Config.Labels?.['com.docker.compose.service'];
      if (
        svc === 'rustdesk-console-web' ||
        Boolean(parseOfficialImage(inspected.Config.Image ?? '', 'web'))
      ) {
        inProject.push(inspected);
      }
    }
    const selected = selectUniqueContainerMatch(
      inProject,
      'DEPLOYMENT_WEB_AMBIGUOUS',
      'Multiple web containers were found in the same Compose project.',
    );
    assert(
      selected,
      'DEPLOYMENT_WEB_NOT_FOUND',
      'Could not locate the paired rustdesk-console-web container in this Compose project.',
    );
    return selected;
  }

  const backendNets = new Set(
    Object.keys(backend.NetworkSettings?.Networks ?? {}),
  );
  const backendHostMode = backend.HostConfig?.NetworkMode === 'host';
  const sharedMatches: DockerContainer[] = [];
  for (const item of candidates) {
    const inspected = await safeInspect(item.Id);
    if (!inspected) continue;
    if (!parseOfficialImage(inspected.Config.Image ?? '', 'web')) continue;
    const targetNets = inspected.NetworkSettings?.Networks ?? {};
    const sharesNet =
      (backendHostMode &&
        (inspected.HostConfig?.NetworkMode === 'host' ||
          Object.values(targetNets).some((ep) =>
            Boolean(ep?.IPAddress || ep?.GlobalIPv6Address),
          ))) ||
      Object.keys(targetNets).some((net) => backendNets.has(net));
    if (sharesNet) sharedMatches.push(inspected);
  }
  const selected = selectUniqueContainerMatch(
    sharedMatches,
    'DEPLOYMENT_WEB_AMBIGUOUS',
    'Multiple rustdesk-console-web containers share the network; deploy each stack on its own network.',
  );
  assert(
    selected,
    'DEPLOYMENT_WEB_NOT_FOUND',
    'Could not locate the paired rustdesk-console-web container.',
  );
  return selected;
}

const ephemeralInstallationIds = new Map<string, string>();

function isPathWithinOrEqual(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return (
    rel === '' ||
    (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
  );
}

function pathsOverlap(left: string, right: string): boolean {
  const a = resolve(left);
  const b = resolve(right);
  return isPathWithinOrEqual(a, b) || isPathWithinOrEqual(b, a);
}

async function resolveFallbackInstallationId(
  stateDir: string,
  allowRead: boolean,
): Promise<string> {
  if (allowRead) {
    for (const file of ['installation-id.json', 'installation.json']) {
      try {
        const existing = await readJson<{ installationId: string }>(
          join(stateDir, file),
        );
        if (existing?.installationId && UUID.test(existing.installationId)) {
          return existing.installationId;
        }
      } catch {
        /* Try next persisted identity file or fall back to an ephemeral ID. */
      }
    }
  }
  let cached = ephemeralInstallationIds.get(stateDir);
  if (!cached) {
    cached = randomUUID();
    ephemeralInstallationIds.set(stateDir, cached);
  }
  return cached;
}

async function ensureInstallationId(stateDir: string): Promise<string> {
  await fs.mkdir(stateDir, { recursive: true, mode: 0o700 });
  await assertProtectedStateDir(stateDir);
  const idFile = join(stateDir, 'installation-id.json');
  try {
    const existing = await readJson<{ installationId: string }>(idFile);
    if (existing?.installationId && UUID.test(existing.installationId)) {
      return existing.installationId;
    }
  } catch (error) {
    if (!missing(error)) throw error;
  }
  let legacyId: string | undefined;
  try {
    const persisted = await readJson<{ installationId: string }>(
      join(stateDir, 'installation.json'),
    );
    if (persisted?.installationId && UUID.test(persisted.installationId)) {
      legacyId = persisted.installationId;
    }
  } catch {
    /* Ignore absent or unreadable legacy installation.json and mint a new ID. */
  }
  if (legacyId) {
    await atomicWrite(idFile, { installationId: legacyId });
    return legacyId;
  }
  const created = randomUUID();
  await atomicWrite(idFile, { installationId: created });
  return created;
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

/**
 * Inspect live Docker containers via `/var/run/docker.sock` without requiring
 * `CONSOLE_INSTALL_DIR`, `docker-compose.override.yml`, or static file hashes.
 * Also supports legacy 3-container Compose layouts where the dedicated `updater`
 * container hosts the control daemon.
 */
export async function discoverDockerInstallation(options?: {
  socketPath?: string;
  stateDir?: string;
  ipcDir?: string;
  maintenanceFile?: string;
  selfContainerId?: string;
  composeRoot?: string;
  healthReader?: HealthReader;
}): Promise<DiscoveredDockerContext> {
  const socketPath =
    options?.socketPath ?? process.env.DOCKER_SOCKET ?? '/var/run/docker.sock';
  const envComposeRoot =
    options?.composeRoot ?? process.env.SYSTEM_UPDATE_COMPOSE_ROOT;
  const envLegacyRole =
    Boolean(envComposeRoot) && process.env.SYSTEM_UPDATE_ROLE === 'updater';
  let dataDir = resolve(
    envLegacyRole && envComposeRoot
      ? join(envComposeRoot, 'data')
      : process.env.DATA_DIR || '/data',
  );
  const updateRoot = resolve(
    process.env.SYSTEM_UPDATE_ROOT || '/var/lib/rustdesk-console-updater',
  );
  let stateDir = resolve(
    options?.stateDir ??
      process.env.SYSTEM_UPDATE_STATE_DIR ??
      (envLegacyRole && envComposeRoot
        ? process.env.SYSTEM_UPDATE_INSTALLATION
          ? dirname(resolve(process.env.SYSTEM_UPDATE_INSTALLATION))
          : join(envComposeRoot, 'updater-state')
        : join(updateRoot, 'state')),
  );
  let ipcDir = resolve(
    options?.ipcDir ??
      process.env.SYSTEM_UPDATE_IPC_DIR ??
      (envLegacyRole && envComposeRoot
        ? process.env.SYSTEM_UPDATE_SOCKET
          ? dirname(resolve(process.env.SYSTEM_UPDATE_SOCKET))
          : join(envComposeRoot, 'updater-ipc')
        : '/run/rustdesk-console-updater'),
  );
  let maintenanceFile = resolve(
    options?.maintenanceFile ??
      process.env.SYSTEM_UPDATE_MAINTENANCE_FILE ??
      (envLegacyRole && envComposeRoot
        ? join(envComposeRoot, 'updater-maintenance', 'maintenance.json')
        : join(updateRoot, 'maintenance.json')),
  );
  const healthReader = options?.healthReader ?? readHealth;
  let stateIsolated =
    !pathsOverlap(stateDir, dataDir) && !pathsOverlap(maintenanceFile, dataDir);

  const engine = new DockerEngine(socketPath);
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
    const selfId = options?.selfContainerId ?? detectSelfContainerId();
    self = await engine.inspect(selfId);
  } catch (error) {
    const fallbackInstallationId = await resolveFallbackInstallationId(
      stateDir,
      stateIsolated,
    );
    const build = readBuildInfo();
    return {
      discoveryBlockers: [safeError(error).blocker()],
      installation: {
        schemaVersion: 1,
        installationId: fallbackInstallationId,
        deployment: 'managed-compose',
        platform: fallbackPlatform,
        stateDir,
        ipcDir,
        maintenanceFile,
        dataDir,
        backendHealthUrl: 'http://127.0.0.1:3000/api/system-update/health',
        webHealthUrl: 'http://rustdesk-console-web/system-update-health.json',
        current: {
          backend: syntheticComponent(
            'backend',
            build.version,
            build.sourceCommit,
            fallbackPlatform,
          ),
          web: syntheticComponent(
            'web',
            '0.0.0',
            '0'.repeat(40),
            fallbackPlatform,
          ),
        },
        database: {
          kind: 'sqlite',
          path: join(dataDir, 'rustdesk-console.db'),
        },
        docker: {
          socketPath,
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

  if (daemonInfo.OSType && daemonInfo.OSType.toLowerCase() !== 'linux') {
    discoveryBlockers.push({
      code: 'DOCKER_UNSUPPORTED',
      message: 'Automatic Docker updates require a Linux Docker daemon.',
    });
  }
  let detectedArch: 'x64' | 'arm64' = fallbackPlatform.arch;
  try {
    detectedArch = mapDockerArch(daemonInfo.Architecture);
  } catch (error) {
    discoveryBlockers.push(safeError(error).blocker());
  }
  const platform: Platform = {
    os: 'linux',
    arch: detectedArch,
    libc: 'musl',
  };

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
    const installFile =
      process.env.SYSTEM_UPDATE_INSTALLATION ??
      selfEnv.SYSTEM_UPDATE_INSTALLATION;
    const socketFile =
      process.env.SYSTEM_UPDATE_SOCKET ??
      selfEnv.SYSTEM_UPDATE_SOCKET ??
      join(composeRoot, 'updater-ipc', 'control.sock');
    stateDir = resolve(
      options?.stateDir ??
        process.env.SYSTEM_UPDATE_STATE_DIR ??
        selfEnv.SYSTEM_UPDATE_STATE_DIR ??
        (installFile
          ? dirname(resolve(installFile))
          : join(composeRoot, 'updater-state')),
    );
    ipcDir = resolve(
      options?.ipcDir ??
        process.env.SYSTEM_UPDATE_IPC_DIR ??
        dirname(resolve(socketFile)),
    );
    maintenanceFile = resolve(
      options?.maintenanceFile ??
        process.env.SYSTEM_UPDATE_MAINTENANCE_FILE ??
        selfEnv.SYSTEM_UPDATE_MAINTENANCE_FILE ??
        join(composeRoot, 'updater-maintenance', 'maintenance.json'),
    );
    try {
      backend = await findPairedBackendContainer(engine, control);
    } catch (error) {
      discoveryBlockers.push(safeError(error).blocker());
    }
    if (backend) {
      const backendEnvForData = parseEnvList(backend.Config.Env);
      const mappedDataDir = resolveDataDirInControl(
        control,
        backend,
        backendEnvForData.DATA_DIR || '/data',
        composeRoot,
      );
      if (mappedDataDir) {
        dataDir = mappedDataDir;
      } else {
        dataDir = join(composeRoot, 'data');
        discoveryBlockers.push({
          code: 'DATA_DIR_EPHEMERAL',
          message:
            'Mount a writable persistent volume or host directory at DATA_DIR accessible to the updater container before updating.',
        });
      }
    } else {
      dataDir = join(composeRoot, 'data');
    }
    stateIsolated =
      !pathsOverlap(stateDir, dataDir) &&
      !pathsOverlap(maintenanceFile, dataDir);
  }

  const env = backend ? parseEnvList(backend.Config.Env) : {};

  if (!findDockerSocketMount(control.Mounts ?? [], socketPath)) {
    discoveryBlockers.push({
      code: 'DOCKER_SOCKET_MOUNT_MISSING',
      message: isLegacyUpdater
        ? 'Mount the host Docker socket (e.g. /var/run/docker.sock:/var/run/docker.sock) on updater before updating.'
        : 'Mount the host Docker socket (e.g. /var/run/docker.sock:/var/run/docker.sock) on rustdesk-console before updating.',
    });
  }

  if (!isLegacyUpdater) {
    const dataMount = findCoveringMount(control.Mounts ?? [], dataDir);
    if (!dataMount || !dataMount.RW) {
      discoveryBlockers.push({
        code: 'DATA_DIR_EPHEMERAL',
        message:
          'Mount a writable persistent volume or host directory at DATA_DIR before updating.',
      });
    }
  }

  const stateMount = findCoveringMount(control.Mounts ?? [], stateDir);
  const maintenanceMount = findCoveringMount(
    control.Mounts ?? [],
    maintenanceFile,
  );
  const ipcMount = isLegacyUpdater
    ? findCoveringMount(control.Mounts ?? [], ipcDir)
    : undefined;
  const stateWritableMount = Boolean(
    stateMount?.RW &&
    maintenanceMount?.RW &&
    (!isLegacyUpdater || ipcMount?.RW),
  );
  if (!stateWritableMount) {
    discoveryBlockers.push({
      code: 'DEPLOYMENT_UPDATER_STATE_UNMOUNTED',
      message: isLegacyUpdater
        ? 'Mount the Compose project directory read-write on updater so updater-state, updater-ipc, and updater-maintenance are persistent.'
        : 'Mount a writable persistent volume at /var/lib/rustdesk-console-updater (e.g. updater-state:/var/lib/rustdesk-console-updater) before updating.',
    });
  }
  const canPersistState = stateIsolated && stateWritableMount;
  const installationId = canPersistState
    ? await ensureInstallationId(stateDir)
    : await resolveFallbackInstallationId(stateDir, stateIsolated);

  if (isLegacyUpdater && backend && !backend.State.Running) {
    discoveryBlockers.push({
      code: 'DEPLOYMENT_CONTAINER_STOPPED',
      message: 'Start the rustdesk-console container before updating.',
    });
  }

  let web: DockerContainer | null = null;
  if (backend) {
    try {
      web = await findPairedWebContainer(engine, backend);
    } catch (error) {
      discoveryBlockers.push(safeError(error).blocker());
    }
  }

  if (web && !web.State.Running) {
    discoveryBlockers.push({
      code: 'DEPLOYMENT_WEB_STOPPED',
      message: 'Start the rustdesk-console-web container before updating.',
    });
  }

  if (
    isLegacyUpdater &&
    !parseOfficialImage(control.Config.Image ?? '', 'backend')
  ) {
    discoveryBlockers.push({
      code: 'UNTRUSTED_SOURCE',
      message:
        'The updater container does not use an official Docker Hub, GHCR, or ACR image.',
    });
  }
  const backendSource = backend
    ? parseOfficialImage(backend.Config.Image ?? '', 'backend')
    : null;
  if (backend && !backendSource) {
    discoveryBlockers.push({
      code: 'UNTRUSTED_SOURCE',
      message:
        'The backend container does not use an official Docker Hub, GHCR, or ACR image.',
    });
  }
  if (web && !parseOfficialImage(web.Config.Image ?? '', 'web')) {
    discoveryBlockers.push({
      code: 'UNTRUSTED_SOURCE',
      message:
        'The web container does not use an official Docker Hub, GHCR, or ACR image.',
    });
  }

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
  } else if (backend && backend.State.Running) {
    try {
      const backendOrigin = resolvePeerHttpOrigin(control, backend, 3000);
      backendHealthUrl = `${backendOrigin}/api/system-update/health`;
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
  if (web && web.State.Running) {
    try {
      const webOrigin = resolvePeerHttpOrigin(control, web, 80);
      webHealthUrl = `${webOrigin}/system-update-health.json`;
      const webHealth = await healthReader(webHealthUrl);
      webVersion = webHealth.version;
      webCommit = webHealth.sourceCommit;
    } catch (error) {
      discoveryBlockers.push(safeError(error).blocker());
    }
  }

  if (
    (!isLegacyUpdater || (backend?.State.Running && !backendHealthFailed)) &&
    (!STABLE_VERSION.test(backendVersion) ||
      !/^[a-f0-9]{40}$/.test(backendCommit))
  ) {
    discoveryBlockers.push({
      code: 'INSTALLATION_VERSION_UNSUPPORTED',
      message:
        'Automatic updates require an official stable backend release (not nightly or dev).',
    });
  } else if (
    web &&
    web.State.Running &&
    (!STABLE_VERSION.test(webVersion) || !/^[a-f0-9]{40}$/.test(webCommit))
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
      !STABLE_VERSION.test(updaterBuild.version) ||
      !/^[a-f0-9]{40}$/.test(updaterBuild.sourceCommit)
    ) {
      discoveryBlockers.push({
        code: 'INSTALLATION_VERSION_UNSUPPORTED',
        message:
          'Automatic updates require an official stable updater release (not nightly or dev).',
      });
    } else if (
      backend?.State.Running &&
      !backendHealthFailed &&
      STABLE_VERSION.test(backendVersion) &&
      /^[a-f0-9]{40}$/.test(backendCommit) &&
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

  const readDbEnv = (key: string): string | undefined =>
    isLegacyUpdater ? env[key] : (env[key] ?? process.env[key]);
  const readDbEnvTrimmed = (key: string): string | undefined =>
    isLegacyUpdater
      ? env[key]?.trim()
      : env[key]?.trim() || process.env[key]?.trim();

  const rawDbType = (readDbEnvTrimmed('DB_TYPE') || 'sqlite').toLowerCase();
  let database: DatabaseConfig;
  if (rawDbType === 'mysql' || rawDbType === 'mariadb') {
    const rawPort = (readDbEnvTrimmed('DB_PORT') || '3306').trim();
    const parsedPort = /^\d+$/.test(rawPort) ? Number(rawPort) : Number.NaN;
    const validPort =
      Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535;
    if (!validPort) {
      discoveryBlockers.push({
        code: 'MYSQL_CONFIGURATION_INVALID',
        message: 'The managed database port configuration is invalid.',
      });
    }
    const passwordFile = join(stateDir, 'mysql.password');
    const password = readDbEnv('DB_PASSWORD') ?? '';
    const storedPassword = `${password}\n`;
    if (validPort && canPersistState) {
      await fs.mkdir(stateDir, { recursive: true, mode: 0o700 });
      await assertProtectedStateDir(stateDir);
      let shouldWritePassword = true;
      try {
        const existingPwd = await fs.readFile(passwordFile, 'utf8');
        if (existingPwd === storedPassword) shouldWritePassword = false;
      } catch {
        shouldWritePassword = true;
      }
      if (shouldWritePassword) {
        await atomicWriteText(passwordFile, storedPassword, 0o600);
      }
    }
    database = {
      kind: 'mysql',
      host: readDbEnvTrimmed('DB_HOST') || 'localhost',
      port: validPort ? parsedPort : 3306,
      username: readDbEnvTrimmed('DB_USERNAME') || 'root',
      database: readDbEnv('DB_DATABASE') || 'rustdesk_console',
      passwordFile,
      exclusiveSchema:
        readDbEnv('SYSTEM_UPDATE_MYSQL_EXCLUSIVE_SCHEMA') === 'true',
    };
  } else {
    if (rawDbType !== 'sqlite') {
      discoveryBlockers.push({
        code: 'DATABASE_UNSUPPORTED',
        message: 'Automatic updates support SQLite, MySQL, and MariaDB only.',
      });
    }
    database = {
      kind: 'sqlite',
      path: join(dataDir, 'rustdesk-console.db'),
    };
  }

  let persisted:
    (Installation & { compose?: { overrideFile?: string } }) | null = null;
  try {
    persisted = await readJson<
      Installation & { compose?: { overrideFile?: string } }
    >(join(stateDir, 'installation.json'));
  } catch {
    persisted = null;
  }

  const buildCurrent = (
    component: Component,
    version: string,
    commit: string,
  ): InstalledComponent => {
    const prev = persisted?.current?.[component];
    if (
      prev &&
      prev.version === version &&
      prev.sourceCommit === commit &&
      prev.manifest?.releaseId > 0
    ) {
      return prev;
    }
    return syntheticComponent(component, version, commit, platform);
  };

  const backendName = backend
    ? stripLeadingSlash(backend.Name)
    : 'rustdesk-console';
  const backendImage = backend?.Config.Image ?? '';
  const webImage = web?.Config.Image ?? '';
  const backendUsesLatest =
    usesLatestTag(backendImage) ||
    Boolean(
      persisted?.docker?.backendUsesLatest &&
      persisted.docker.backendImage === backendImage,
    );
  const webUsesLatest =
    usesLatestTag(webImage) ||
    Boolean(
      persisted?.docker?.webUsesLatest &&
      persisted.docker.webImage === webImage,
    );

  let legacyDockerFields: Partial<NonNullable<Installation['docker']>> = {};
  if (isLegacyUpdater && composeRoot) {
    const updaterImage = control.Config.Image ?? '';
    const updaterUsesLatest =
      usesLatestTag(updaterImage) ||
      Boolean(
        persisted?.docker?.updaterUsesLatest &&
        persisted.docker.updaterImage === updaterImage,
      );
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
              control.Config.Labels?.['com.docker.compose.service'] ||
              'updater',
          }
        : undefined;
    const requiredOverrideServices = composeServices
      ? [composeServices.backend, composeServices.web, composeServices.updater]
      : ['rustdesk-console', 'rustdesk-console-web', 'updater'];
    const recordedOverrideFile =
      persisted?.docker?.overrideFile ?? persisted?.compose?.overrideFile;
    const overrideFile = await detectLegacyOverrideFile(
      control,
      composeRoot,
      requiredOverrideServices,
      recordedOverrideFile,
    );
    legacyDockerFields = {
      updaterId: control.Id,
      updaterName: stripLeadingSlash(control.Name),
      updaterImage,
      updaterImageId: control.Image,
      updaterUsesLatest,
      updaterNetworks: structuredClone(control.NetworkSettings?.Networks ?? {}),
      ...(overrideFile ? { overrideFile } : {}),
      ...(composeServices ? { composeServices } : {}),
    };
  }

  const installation: Installation = {
    schemaVersion: 1,
    installationId,
    deployment: 'managed-compose',
    platform,
    stateDir,
    ipcDir,
    maintenanceFile,
    dataDir,
    backendHealthUrl,
    webHealthUrl,
    current: {
      backend: buildCurrent('backend', backendVersion, backendCommit),
      web: buildCurrent('web', webVersion, webCommit),
    },
    database,
    docker: {
      socketPath,
      backendId: backend?.Id ?? '',
      backendName,
      backendImage,
      backendImageId: backend?.Image ?? '',
      backendUsesLatest,
      backendNetworks: structuredClone(
        backend?.NetworkSettings?.Networks ?? {},
      ),
      webId: web?.Id ?? '',
      webName: web ? stripLeadingSlash(web.Name) : 'rustdesk-console-web',
      webImage,
      webImageId: web?.Image ?? '',
      webUsesLatest,
      webNetworks: structuredClone(web?.NetworkSettings?.Networks ?? {}),
      ...legacyDockerFields,
    },
  };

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

export class DockerDeployment implements DeploymentAdapter {
  private readonly settings: NonNullable<Installation['docker']>;
  private readonly engine: DockerEngine;

  constructor(
    private readonly installation: Installation,
    private readonly discoveryBlockers: Blocker[] = [],
    engine?: DockerEngine,
    private readonly health: HealthReader = readHealth,
    private readonly digestResolver?: PlatformDigestResolver,
    private readonly helperVerifier: (
      installation: Installation,
      expected?: InstalledComponent,
    ) => Promise<void> = verifyHelper,
  ) {
    assert(
      installation.docker,
      'DOCKER_LAYOUT_UNSUPPORTED',
      'The Docker installation metadata is missing.',
    );
    this.settings = installation.docker;
    this.engine =
      engine ??
      new DockerEngine(process.env.DOCKER_SOCKET || this.settings.socketPath);
  }

  private isThreeContainer(): boolean {
    return Boolean(this.settings.updaterName);
  }

  private containerName(component: Component): string {
    return component === 'backend'
      ? this.settings.backendName
      : this.settings.webName;
  }

  private configuredImage(component: Component): string {
    return component === 'backend'
      ? this.settings.backendImage
      : this.settings.webImage;
  }

  private tracksLatestTag(component: Component): boolean {
    if (component === 'backend') {
      return (
        this.settings.backendUsesLatest ??
        usesLatestTag(this.settings.backendImage)
      );
    }
    return this.settings.webUsesLatest ?? usesLatestTag(this.settings.webImage);
  }

  private tracksLatestUpdaterTag(): boolean {
    return (
      this.settings.updaterUsesLatest ??
      usesLatestTag(this.settings.updaterImage ?? '')
    );
  }

  private preparedStatePath(planId: string): string {
    return join(
      this.installation.stateDir,
      `docker-prepared-${planId.slice(0, 12)}.json`,
    );
  }

  private createdContainersPath(planId: string): string {
    return join(
      this.installation.stateDir,
      `docker-created-${planId.slice(0, 12)}.json`,
    );
  }

  private tagMutationsPath(planId: string): string {
    return join(
      this.installation.stateDir,
      `docker-tags-${planId.slice(0, 12)}.json`,
    );
  }

  private overrideBackupPath(planId: string): string {
    return join(
      this.installation.stateDir,
      `docker-override-${planId.slice(0, 12)}.json`,
    );
  }

  private savedPortsPath(): string {
    return join(this.installation.stateDir, 'docker-ports.json');
  }

  private async readPreparedImages(
    planId: string,
  ): Promise<Partial<Record<Component, string>>> {
    try {
      return await readJson<Partial<Record<Component, string>>>(
        this.preparedStatePath(planId),
      );
    } catch {
      return {};
    }
  }

  private async readCreatedContainers(
    planId: string,
  ): Promise<Partial<Record<Component | 'updater', string>>> {
    try {
      return await readJson<Partial<Record<Component | 'updater', string>>>(
        this.createdContainersPath(planId),
      );
    } catch {
      return {};
    }
  }

  private async readTagMutations(planId: string): Promise<
    {
      repository: string;
      tag: string;
      previousId: string | null;
      nextId: string;
    }[]
  > {
    try {
      return await readJson<
        {
          repository: string;
          tag: string;
          previousId: string | null;
          nextId: string;
        }[]
      >(this.tagMutationsPath(planId));
    } catch {
      return [];
    }
  }

  private async readOverrideBackup(planId: string): Promise<{
    existed: boolean;
    content: string | null;
    writtenContent?: string;
  } | null> {
    try {
      return await readJson<{
        existed: boolean;
        content: string | null;
        writtenContent?: string;
      }>(this.overrideBackupPath(planId));
    } catch (error: unknown) {
      if (missing(error)) return null;
      throw error;
    }
  }

  private assertRecordedIdentity(
    component: Component,
    container: DockerContainer,
    code: 'INSTALLATION_DRIFT' | 'CONFIGURATION_DRIFT',
  ): void {
    const expectedId =
      component === 'backend' ? this.settings.backendId : this.settings.webId;
    const expectedImageId =
      component === 'backend'
        ? this.settings.backendImageId
        : this.settings.webImageId;
    if (expectedId) {
      assert(
        container.Id === expectedId,
        code,
        `The ${component} container changed after discovery. Preview the update again.`,
      );
    }
    if (expectedImageId) {
      assert(
        container.Image === expectedImageId,
        code,
        `The ${component} container image changed after discovery. Preview the update again.`,
      );
    }
  }

  private assertRecordedUpdaterIdentity(
    container: DockerContainer,
    code: 'INSTALLATION_DRIFT' | 'CONFIGURATION_DRIFT',
  ): void {
    if (this.settings.updaterId) {
      assert(
        container.Id === this.settings.updaterId,
        code,
        'The updater container changed after discovery. Preview the update again.',
      );
    }
    if (this.settings.updaterImageId) {
      assert(
        container.Image === this.settings.updaterImageId,
        code,
        'The updater container image changed after discovery. Preview the update again.',
      );
    }
  }

  private async readSavedPorts(): Promise<
    Record<string, NonNullable<DockerContainer['NetworkSettings']['Ports']>>
  > {
    try {
      return await readJson<
        Record<string, NonNullable<DockerContainer['NetworkSettings']['Ports']>>
      >(this.savedPortsPath());
    } catch {
      return {};
    }
  }

  private backupContainerName(
    role: Component | 'updater',
    planId: string,
  ): string {
    const base =
      role === 'updater'
        ? (this.settings.updaterName ?? 'updater')
        : this.containerName(role);
    return `${base}-previous-${planId.slice(0, 12)}`;
  }

  private workerContainerName(jobId: string): string {
    assert(UUID.test(jobId), 'INVALID_ID', 'Invalid update job identifier.');
    return `rustdesk-console-update-${jobId}`;
  }

  async fingerprint(): Promise<string> {
    if (this.discoveryBlockers.length > 0) {
      return digest(
        canonical({
          installationId: this.installation.installationId,
          blockers: this.discoveryBlockers,
        }),
      );
    }
    const backend = await this.engine.inspect(this.settings.backendName);
    const web = await this.engine.inspect(this.settings.webName);
    this.assertRecordedIdentity('backend', backend, 'INSTALLATION_DRIFT');
    this.assertRecordedIdentity('web', web, 'INSTALLATION_DRIFT');
    const payload: Record<string, unknown> = {
      installationId: this.installation.installationId,
      backend: containerFingerprint(backend),
      web: containerFingerprint(web),
    };
    if (this.isThreeContainer()) {
      const updater = await this.engine.inspect(this.settings.updaterName!);
      this.assertRecordedUpdaterIdentity(updater, 'INSTALLATION_DRIFT');
      payload.updater = containerFingerprint(updater);
    }
    return digest(canonical(payload));
  }

  async preflight(): Promise<Blocker[]> {
    if (this.discoveryBlockers.length > 0) {
      return [...this.discoveryBlockers];
    }
    try {
      for (const component of ['backend', 'web'] as const) {
        const container = await this.engine.inspect(
          this.containerName(component),
        );
        assert(
          container.State.Running,
          'DEPLOYMENT_CONTAINER_STOPPED',
          `The ${component} container must be running before starting an update.`,
        );
        const source = parseOfficialImage(
          container.Config.Image ?? '',
          component,
        );
        assert(
          source,
          'UNTRUSTED_SOURCE',
          'Only official Docker Hub, GHCR, and Alibaba Cloud ACR images can be updated automatically.',
        );
      }
      if (this.isThreeContainer()) {
        const updater = await this.engine.inspect(this.settings.updaterName!);
        assert(
          updater.State.Running,
          'DEPLOYMENT_CONTAINER_STOPPED',
          'The updater container must be running before starting an update.',
        );
        assert(
          parseOfficialImage(updater.Config.Image ?? '', 'backend'),
          'UNTRUSTED_SOURCE',
          'Only official Docker Hub, GHCR, and Alibaba Cloud ACR images can be updated automatically.',
        );
      }
      return [];
    } catch (error: unknown) {
      return [safeError(error).blocker()];
    }
  }

  async prepare(plan: PersistedPlan): Promise<void> {
    const prepared: Partial<Record<Component, string>> = {};
    for (const change of plan.view.components.filter(
      (item) => item.action === 'update',
    )) {
      const source = parseOfficialImage(
        this.configuredImage(change.component),
        change.component,
      );
      assert(
        source,
        'UNTRUSTED_SOURCE',
        'Only official Docker Hub, GHCR, and Alibaba Cloud ACR images are supported.',
      );
      const target = plan.targets[change.component];
      const pulled = await this.engine.pullAndVerify({
        source,
        component: change.component,
        version: target.version,
        manifestSha256: target.artifact.sha256,
        acrSha256: target.artifact.acrSha256,
        arch: this.installation.platform.arch,
        digestResolver: this.digestResolver,
      });
      prepared[change.component] = pulled.Id;
    }
    if (Object.keys(prepared).length > 0) {
      await atomicWrite(this.preparedStatePath(plan.view.planId), prepared);
    }
    // Re-verify live container identities right after potentially long image pulls,
    // before the worker writes the maintenance fence or stops any container.
    for (const component of ['backend', 'web'] as const) {
      const live = await this.engine.inspect(this.containerName(component));
      this.assertRecordedIdentity(component, live, 'CONFIGURATION_DRIFT');
    }
    if (this.isThreeContainer()) {
      const liveUpdater = await this.engine.inspect(this.settings.updaterName!);
      this.assertRecordedUpdaterIdentity(liveUpdater, 'CONFIGURATION_DRIFT');
    }
  }

  async stopApplications(): Promise<void> {
    const activeJob = await new UpdateStore(this.installation.stateDir)
      .current()
      .catch(() => null);
    const createdIds = activeJob
      ? await this.readCreatedContainers(activeJob.plan.view.planId)
      : {};
    const inspected: { component: Component; container: DockerContainer }[] =
      [];
    // Verify managed container identities before stopping any container so an
    // external recreation can never be stopped by an in-flight update job.
    for (const component of ['web', 'backend'] as const) {
      const existing = await this.engine.find(this.containerName(component));
      if (!existing) continue;
      const expectedOrigId =
        component === 'backend' ? this.settings.backendId : this.settings.webId;
      const allowedIds = new Set<string>(
        [expectedOrigId, createdIds[component]].filter((id): id is string =>
          Boolean(id),
        ),
      );
      if (allowedIds.size > 0) {
        assert(
          allowedIds.has(existing.Id),
          'CONFIGURATION_DRIFT',
          `The ${component} container changed before shutdown and will not be stopped.`,
        );
      }
      inspected.push({ component, container: existing });
    }
    if (this.isThreeContainer()) {
      const existingUpdater = await this.engine.find(
        this.settings.updaterName!,
      );
      if (existingUpdater) {
        const allowedUpdaterIds = new Set<string>(
          [this.settings.updaterId, createdIds.updater].filter(
            (id): id is string => Boolean(id),
          ),
        );
        if (allowedUpdaterIds.size > 0) {
          assert(
            allowedUpdaterIds.has(existingUpdater.Id),
            'CONFIGURATION_DRIFT',
            'The updater container changed before shutdown and applications will not be stopped.',
          );
        }
      }
    }

    const savedPorts = await this.readSavedPorts();
    for (const { container: existing } of inspected) {
      if (existing.State.Running && existing.NetworkSettings?.Ports) {
        const activePorts: NonNullable<
          DockerContainer['NetworkSettings']['Ports']
        > = {};
        for (const [port, bindings] of Object.entries(
          existing.NetworkSettings.Ports,
        )) {
          if (Array.isArray(bindings) && bindings.length > 0) {
            activePorts[port] = structuredClone(bindings);
          }
        }
        if (Object.keys(activePorts).length > 0) {
          savedPorts[existing.Id] = activePorts;
          // Flush BEFORE stopping so a failure on the next container cannot lose dynamic ports.
          await atomicWrite(this.savedPortsPath(), savedPorts);
        }
      }
      await this.engine.stop(existing.Id);
    }
  }

  async switchApplications(plan: PersistedPlan): Promise<void> {
    const prepared = await this.readPreparedImages(plan.view.planId);
    const createdIds = await this.readCreatedContainers(plan.view.planId);
    const savedPorts = await this.readSavedPorts();
    for (const change of plan.view.components.filter(
      (item) => item.action === 'update',
    )) {
      const component = change.component;
      const liveName = this.containerName(component);
      const prevName = this.backupContainerName(component, plan.view.planId);
      const target = plan.targets[component];
      const originalConfiguredImage = this.configuredImage(component);
      const source = parseOfficialImage(originalConfiguredImage, component);
      assert(
        source,
        'UNTRUSTED_SOURCE',
        'Cannot switch an untrusted container image.',
      );
      const nextImageRef = targetImageReference(source, target.version);
      const verifiedImageId =
        prepared[component] ?? (await this.engine.image(nextImageRef)).Id;
      const nextImage = await this.engine.image(verifiedImageId);

      // Re-assert version tag against the verified immutable image ID.
      // Local `:latest` is updated only in `commit()` after health verification succeeds.
      await this.engine.tagImage(
        verifiedImageId,
        source.repository,
        target.version,
      );

      const current = await this.engine.inspect(liveName);
      this.assertRecordedIdentity(component, current, 'CONFIGURATION_DRIFT');
      const oldImage = await this.engine
        .image(current.Image)
        .catch(() => ({ Id: current.Image, Config: {} }));
      const createSpec = replacementConfig(
        current,
        oldImage.Config ?? {},
        nextImage.Config ?? {},
        nextImageRef,
        savedPorts[current.Id],
      );

      const stalePrev = await this.engine.find(prevName);
      if (stalePrev) {
        assert(
          stalePrev.Id === current.Id,
          'OWNERSHIP_UNCERTAIN',
          'The backup container name is already occupied by an unrelated container.',
        );
      }
      // Rename BEFORE detaching networks so `restoreDeployment` always finds `prevName`.
      await this.engine.rename(current.Id, prevName);
      await this.engine.detachNetworks(current);
      const createdId = await this.engine.create(liveName, createSpec);
      createdIds[component] = createdId;
      await atomicWrite(
        this.createdContainersPath(plan.view.planId),
        createdIds,
      );
      const created = await this.engine.inspect(createdId);
      assert(
        created.Image === verifiedImageId,
        'IMAGE_IDENTITY_MISMATCH',
        'The created container did not match the verified target image.',
      );
    }
  }

  async startApplications(): Promise<void> {
    await this.engine.start(this.settings.backendName);
    await this.engine.start(this.settings.webName);
  }

  async verify(plan: PersistedPlan, restored = false): Promise<void> {
    const targets = restored ? this.installation.current : plan.targets;
    let backend = await this.engine.inspect(this.settings.backendName);
    let web = await this.engine.inspect(this.settings.webName);
    for (let attempt = 0; attempt < 10; attempt++) {
      if (backend.State.Running && web.State.Running) break;
      await new Promise((r) => setTimeout(r, 1_000));
      backend = await this.engine.inspect(this.settings.backendName);
      web = await this.engine.inspect(this.settings.webName);
    }
    assert(
      backend.State.Running && web.State.Running,
      'DEPLOYMENT_CONTAINER_STOPPED',
      'Updated containers failed to stay running.',
    );

    if (!restored) {
      const prepared = await this.readPreparedImages(plan.view.planId);
      for (const change of plan.view.components.filter(
        (c) => c.action === 'update',
      )) {
        const container = change.component === 'backend' ? backend : web;
        const source = parseOfficialImage(
          this.configuredImage(change.component),
          change.component,
        )!;
        const expectedRef = targetImageReference(source, change.target);
        const expectedId =
          prepared[change.component] ??
          (await this.engine.image(expectedRef)).Id;
        assert(
          container.Image === expectedId,
          'IMAGE_IDENTITY_MISMATCH',
          'The running container does not match the verified target image.',
        );
      }
    }

    let observer = backend;
    try {
      const selfId = detectSelfContainerId();
      const foundSelf = await this.engine.find(selfId);
      if (foundSelf?.State.Running) observer = foundSelf;
    } catch {
      observer = backend;
    }

    const liveInstallation: Installation = {
      ...this.installation,
      backendHealthUrl: `${resolvePeerHttpOrigin(observer, backend, 3000)}/api/system-update/health`,
      webHealthUrl: `${resolvePeerHttpOrigin(observer, web, 80)}/system-update-health.json`,
    };
    await verifyHealth(liveInstallation, targets, this.health);
  }

  async updateHelper(plan: PersistedPlan): Promise<void> {
    const expected = plan.targets.backend;
    if (this.isThreeContainer()) {
      const backendUpdated = plan.view.components.some(
        (component) =>
          component.component === 'backend' && component.action === 'update',
      );
      if (backendUpdated) {
        const updaterName = this.settings.updaterName!;
        const prevName = this.backupContainerName('updater', plan.view.planId);
        const prepared = await this.readPreparedImages(plan.view.planId);
        const createdIds = await this.readCreatedContainers(plan.view.planId);
        const backendSource = parseOfficialImage(
          this.settings.backendImage,
          'backend',
        );
        const updaterSource = parseOfficialImage(
          this.settings.updaterImage ?? this.settings.backendImage,
          'backend',
        );
        assert(
          backendSource && updaterSource,
          'UNTRUSTED_SOURCE',
          'Cannot switch an untrusted updater container image.',
        );
        const nextBackendRef = targetImageReference(
          backendSource,
          expected.version,
        );
        const verifiedImageId =
          prepared.backend ?? (await this.engine.image(nextBackendRef)).Id;
        const nextUpdaterRef = targetImageReference(
          updaterSource,
          expected.version,
        );
        await this.engine.tagImage(
          verifiedImageId,
          updaterSource.repository,
          expected.version,
        );
        const nextImage = await this.engine.image(verifiedImageId);

        const current = await this.engine.inspect(updaterName);
        this.assertRecordedUpdaterIdentity(current, 'CONFIGURATION_DRIFT');
        await this.engine.stop(current.Id);
        const oldImage = await this.engine
          .image(current.Image)
          .catch(() => ({ Id: current.Image, Config: {} }));
        const createSpec = replacementConfig(
          current,
          oldImage.Config ?? {},
          nextImage.Config ?? {},
          nextUpdaterRef,
        );

        const stalePrev = await this.engine.find(prevName);
        if (stalePrev) {
          assert(
            stalePrev.Id === current.Id,
            'OWNERSHIP_UNCERTAIN',
            'The backup updater container name is already occupied by an unrelated container.',
          );
        }
        await this.engine.rename(current.Id, prevName);
        await this.engine.detachNetworks(current);
        const createdId = await this.engine.create(updaterName, createSpec);
        createdIds.updater = createdId;
        await atomicWrite(
          this.createdContainersPath(plan.view.planId),
          createdIds,
        );
        const created = await this.engine.inspect(createdId);
        assert(
          created.Image === verifiedImageId,
          'IMAGE_IDENTITY_MISMATCH',
          'The created updater container did not match the verified target image.',
        );
        await this.engine.start(createdId);
      }
      await this.helperVerifier(this.installation, expected);
      return;
    }

    const defaultSocket = normalizePosixPath(
      join(this.installation.ipcDir, 'control.sock'),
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
        const backend = await this.engine.inspect(this.settings.backendName);
        assert(
          backend.State.Running,
          'HELPER_VERIFY_FAILED',
          'The backend container hosting the updater daemon is not running.',
        );
        const backendEnv = parseEnvList(backend.Config.Env);
        const socketInsideBackend = normalizePosixPath(
          backendEnv.SYSTEM_UPDATE_SOCKET || defaultSocket,
        );
        const result = await this.engine.execCommand(
          this.settings.backendName,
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
              value.installationId === this.installation.installationId &&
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

  private async findImageByRef(ref: string): Promise<{ Id: string } | null> {
    try {
      return await this.engine.image(ref);
    } catch (error: unknown) {
      if (safeError(error).code === 'DOCKER_NOT_FOUND') return null;
      throw error;
    }
  }

  async restoreDeployment(record: JobRecord): Promise<void> {
    const planId = record.plan.view.planId;
    const origDocker = record.originalInstallation.docker;
    const createdIds = await this.readCreatedContainers(planId);
    const tagMutations = await this.readTagMutations(planId);
    const overrideBackup = await this.readOverrideBackup(planId);

    // Only restore `:latest` tags that THIS job actually modified, and only if
    // they still point to the image written by this job.
    for (const mutation of tagMutations) {
      if (!mutation.previousId) continue;
      const currentTag = await this.findImageByRef(
        `${mutation.repository}:${mutation.tag}`,
      );
      if (currentTag?.Id === mutation.nextId) {
        await this.engine.tagImage(
          mutation.previousId,
          mutation.repository,
          mutation.tag,
        );
      }
    }

    if (overrideBackup && origDocker?.overrideFile) {
      let currentContent: string | null = null;
      try {
        const stat = await fs.lstat(origDocker.overrideFile);
        assert(
          stat.isFile() && !stat.isSymbolicLink(),
          'INSTALLATION_PERMISSIONS',
          'The Compose override file must be a regular non-symlink file.',
        );
        currentContent = await fs.readFile(origDocker.overrideFile, 'utf8');
      } catch (error: unknown) {
        if (!missing(error)) throw error;
      }
      if (
        overrideBackup.writtenContent !== undefined &&
        currentContent !== null &&
        currentContent !== overrideBackup.writtenContent &&
        currentContent !== overrideBackup.content
      ) {
        throw new UpdateError(
          'CONFIGURATION_DRIFT',
          'The Compose override file was modified externally after commit and will not be overwritten during rollback.',
        );
      }
      if (
        overrideBackup.existed &&
        typeof overrideBackup.content === 'string'
      ) {
        await atomicWriteText(
          origDocker.overrideFile,
          overrideBackup.content,
          0o644,
        );
      } else if (!overrideBackup.existed) {
        await fs.rm(origDocker.overrideFile, { force: true });
      }
    }

    for (const component of ['web', 'backend'] as const) {
      const liveName = this.containerName(component);
      const prevName = this.backupContainerName(component, planId);
      const savedNetworks =
        component === 'backend'
          ? origDocker?.backendNetworks
          : origDocker?.webNetworks;
      const origId =
        component === 'backend' ? origDocker?.backendId : origDocker?.webId;
      const origImageId =
        component === 'backend'
          ? origDocker?.backendImageId
          : origDocker?.webImageId;

      const previous = await this.engine.find(prevName);
      if (previous) {
        if (origId) {
          assert(
            previous.Id === origId,
            'OWNERSHIP_UNCERTAIN',
            `The backup ${component} container does not match the original container identity.`,
          );
        }
        const current = await this.engine.find(liveName);
        if (current) {
          assert(
            createdIds[component] === current.Id,
            'OWNERSHIP_UNCERTAIN',
            `The live ${component} container was not created by this update job and will not be removed.`,
          );
          await this.engine.stop(current.Id).catch(() => undefined);
          await this.engine.remove(current.Id);
        }
        await this.engine.rename(previous.Id, liveName);
        await this.engine.restoreNetworks(
          previous,
          savedNetworks ?? previous.NetworkSettings?.Networks,
        );
      } else {
        const current = await this.engine.find(liveName);
        assert(
          current,
          'DOCKER_NOT_FOUND',
          'The original container is missing and cannot be restored automatically.',
        );
        if (origId) {
          assert(
            current.Id === origId,
            'OWNERSHIP_UNCERTAIN',
            `The live ${component} container does not match the original container identity.`,
          );
        }
        if (origImageId) {
          assert(
            current.Image === origImageId,
            'IMAGE_IDENTITY_MISMATCH',
            'Cannot restore previous data against a container running a different image.',
          );
        }
        await this.engine.restoreNetworks(
          current,
          savedNetworks ?? current.NetworkSettings?.Networks,
        );
      }
    }

    if (origDocker?.updaterName) {
      const liveName = origDocker.updaterName;
      const prevName = `${liveName}-previous-${planId.slice(0, 12)}`;
      const previous = await this.engine.find(prevName);
      if (previous) {
        if (origDocker.updaterId) {
          assert(
            previous.Id === origDocker.updaterId,
            'OWNERSHIP_UNCERTAIN',
            'The backup updater container does not match the original container identity.',
          );
        }
        const current = await this.engine.find(liveName);
        if (current) {
          assert(
            createdIds.updater === current.Id,
            'OWNERSHIP_UNCERTAIN',
            'The live updater container was not created by this update job and will not be removed.',
          );
          await this.engine.stop(current.Id).catch(() => undefined);
          await this.engine.remove(current.Id);
        }
        await this.engine.rename(previous.Id, liveName);
        await this.engine.restoreNetworks(
          previous,
          origDocker.updaterNetworks ?? previous.NetworkSettings?.Networks,
        );
        await this.engine.start(previous.Id);
        await this.helperVerifier(
          record.originalInstallation,
          record.originalInstallation.current.backend,
        );
      } else {
        const current = await this.engine.find(liveName);
        assert(
          current,
          'DOCKER_NOT_FOUND',
          'The original updater container is missing and cannot be restored automatically.',
        );
        if (origDocker.updaterId) {
          assert(
            current.Id === origDocker.updaterId,
            'OWNERSHIP_UNCERTAIN',
            'The live updater container does not match the original container identity.',
          );
        }
        if (origDocker.updaterImageId) {
          assert(
            current.Image === origDocker.updaterImageId,
            'IMAGE_IDENTITY_MISMATCH',
            'Cannot restore previous data against an updater container running a different image.',
          );
        }
        await this.engine.restoreNetworks(
          current,
          origDocker.updaterNetworks ?? current.NetworkSettings?.Networks,
        );
        if (!current.State.Running) {
          await this.engine.start(current.Id);
        }
      }
    }

    await atomicWrite(
      join(this.installation.stateDir, 'installation.json'),
      record.originalInstallation,
    );
  }

  private overrideImageRef(
    component: Component,
    plan: PersistedPlan,
    liveContainer: DockerContainer,
    configuredImage: string,
  ): string {
    const changed = plan.view.components.some(
      (c) => c.component === component && c.action === 'update',
    );
    const liveImage = liveContainer.Config.Image ?? '';
    const target = plan.targets[component];
    if (!changed) {
      if (liveImage.includes('@sha256:')) return liveImage;
      if (target.manifest.releaseId > 0) {
        const source = parseOfficialImage(
          liveImage || configuredImage,
          component,
        );
        if (source) {
          if (source.registry === 'acr') {
            return target.artifact.acrSha256
              ? `${source.repository}@sha256:${target.artifact.acrSha256}`
              : targetImageReference(source, target.version);
          }
          return `${source.repository}@sha256:${target.artifact.sha256}`;
        }
        return target.artifact.url;
      }
      return liveImage || configuredImage;
    }
    const source = parseOfficialImage(configuredImage, component);
    if (!source) return target.artifact.url;
    if (source.registry === 'acr') {
      return target.artifact.acrSha256
        ? `${source.repository}@sha256:${target.artifact.acrSha256}`
        : targetImageReference(source, target.version);
    }
    return `${source.repository}@sha256:${target.artifact.sha256}`;
  }

  async commit(plan: PersistedPlan): Promise<void> {
    // Keep `-previous-` rollback containers intact until `commit_decided` and
    // `status = 'succeeded'` are durably persisted; `cleanupFinishedDockerWorkers`
    // retires them safely once the job reaches terminal `succeeded`.
    const backend = await this.engine.inspect(this.settings.backendName);
    const web = await this.engine.inspect(this.settings.webName);
    const updater = this.isThreeContainer()
      ? await this.engine.inspect(this.settings.updaterName!)
      : null;
    const mutations = await this.readTagMutations(plan.view.planId);
    const recordAndRetagLatest = async (
      repository: string,
      imageId: string,
    ) => {
      const existingTag = await this.findImageByRef(`${repository}:latest`);
      const previousId = existingTag?.Id ?? null;
      if (previousId === imageId) return;
      if (
        !mutations.some(
          (m) => m.repository === repository && m.tag === 'latest',
        )
      ) {
        mutations.push({
          repository,
          tag: 'latest',
          previousId,
          nextId: imageId,
        });
        await atomicWrite(this.tagMutationsPath(plan.view.planId), mutations);
      }
      await this.engine.tagImage(imageId, repository, 'latest');
    };
    for (const change of plan.view.components.filter(
      (c) => c.action === 'update',
    )) {
      if (!this.tracksLatestTag(change.component)) continue;
      const source = parseOfficialImage(
        this.configuredImage(change.component),
        change.component,
      );
      if (!source) continue;
      const live = change.component === 'backend' ? backend : web;
      await recordAndRetagLatest(source.repository, live.Image);
    }
    if (
      updater &&
      plan.view.components.some(
        (c) => c.component === 'backend' && c.action === 'update',
      ) &&
      this.tracksLatestUpdaterTag()
    ) {
      const updaterSource = parseOfficialImage(
        this.settings.updaterImage ?? this.settings.backendImage,
        'backend',
      );
      if (updaterSource) {
        await recordAndRetagLatest(updaterSource.repository, updater.Image);
      }
    }

    if (
      updater &&
      this.settings.overrideFile &&
      this.settings.composeServices
    ) {
      const requiredServices = [
        this.settings.composeServices.backend,
        this.settings.composeServices.web,
        this.settings.composeServices.updater,
      ];
      const backendOverride = this.overrideImageRef(
        'backend',
        plan,
        backend,
        this.settings.backendImage,
      );
      const webOverride = this.overrideImageRef(
        'web',
        plan,
        web,
        this.settings.webImage,
      );
      const backendChanged = plan.view.components.some(
        (c) => c.component === 'backend' && c.action === 'update',
      );
      const updaterOverride = backendChanged
        ? backendOverride
        : updater.Config.Image?.includes('@sha256:')
          ? updater.Config.Image
          : backendOverride;
      const nextOverrideContent = `${JSON.stringify(
        {
          services: {
            [this.settings.composeServices.backend]: {
              image: backendOverride,
            },
            [this.settings.composeServices.web]: { image: webOverride },
            [this.settings.composeServices.updater]: {
              image: updaterOverride,
            },
          },
        },
        null,
        2,
      )}\n`;
      const existingBackup = await this.readOverrideBackup(plan.view.planId);
      if (!existingBackup) {
        let existed = false;
        let content: string | null = null;
        try {
          const stat = await fs.lstat(this.settings.overrideFile);
          assert(
            stat.isFile() && !stat.isSymbolicLink(),
            'INSTALLATION_PERMISSIONS',
            'The Compose override file must be a regular non-symlink file.',
          );
          assert(
            await isManagedImageOnlyOverride(
              this.settings.overrideFile,
              requiredServices,
            ),
            'CONFIGURATION_DRIFT',
            'The Compose override file contains custom non-image settings and will not be overwritten automatically.',
          );
          existed = true;
          content = await fs.readFile(this.settings.overrideFile, 'utf8');
        } catch (error: unknown) {
          if (!missing(error)) throw error;
        }
        await atomicWrite(this.overrideBackupPath(plan.view.planId), {
          existed,
          content,
          writtenContent: nextOverrideContent,
        });
      }
      await atomicWriteText(
        this.settings.overrideFile,
        nextOverrideContent,
        0o644,
      );
    }

    const next: Installation = {
      ...structuredClone(this.installation),
      current: structuredClone(plan.targets),
      docker: {
        ...this.settings,
        backendId: backend.Id,
        backendImage: backend.Config.Image ?? this.settings.backendImage,
        backendImageId: backend.Image,
        backendUsesLatest: this.tracksLatestTag('backend'),
        backendNetworks: structuredClone(
          backend.NetworkSettings?.Networks ?? {},
        ),
        webId: web.Id,
        webImage: web.Config.Image ?? this.settings.webImage,
        webImageId: web.Image,
        webUsesLatest: this.tracksLatestTag('web'),
        webNetworks: structuredClone(web.NetworkSettings?.Networks ?? {}),
        ...(updater
          ? {
              updaterId: updater.Id,
              updaterImage: updater.Config.Image ?? this.settings.updaterImage,
              updaterImageId: updater.Image,
              updaterUsesLatest: this.tracksLatestUpdaterTag(),
              updaterNetworks: structuredClone(
                updater.NetworkSettings?.Networks ?? {},
              ),
            }
          : {}),
      },
    };
    await atomicWrite(
      join(this.installation.stateDir, 'installation.json'),
      next,
    );
  }

  async workerAlive(jobId: string): Promise<boolean> {
    const name = this.workerContainerName(jobId);
    const info = await this.engine.find(name);
    if (!info) return false;
    assert(
      info.Config.Labels?.['io.rustdesk-console.update-job'] === jobId &&
        info.Config.Labels?.['io.rustdesk-console.installation'] ===
          this.installation.installationId,
      'OWNERSHIP_UNCERTAIN',
      'The worker container name is occupied by an unrelated container.',
    );
    return info.State.Running;
  }

  async startWorker(jobId: string): Promise<void> {
    const name = this.workerContainerName(jobId);
    const record = await new UpdateStore(this.installation.stateDir)
      .job(jobId)
      .catch(() => null);
    const controlRole = this.isThreeContainer() ? 'updater' : 'backend';
    const controlName = this.isThreeContainer()
      ? this.settings.updaterName!
      : this.settings.backendName;
    const fallbackPrevName = record
      ? this.backupContainerName(controlRole, record.plan.view.planId)
      : undefined;

    // Prefer the original control container (`prevName`) during post-switch crash
    // recovery if `liveName` is missing or broken, and always pin the worker
    // image to the immutable original control image ID.
    const liveControl = await this.engine.find(controlName);
    const prevControl = fallbackPrevName
      ? await this.engine.find(fallbackPrevName)
      : null;
    const referenceControl = liveControl ?? prevControl;

    const networkSource =
      (this.isThreeContainer()
        ? record?.originalInstallation.docker?.updaterNetworks
        : record?.originalInstallation.docker?.backendNetworks) ??
      referenceControl?.NetworkSettings?.Networks ??
      {};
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
          await this.engine.call(
            'POST',
            `/networks/${encodeURIComponent(netName)}/connect`,
            {
              Container: worker.Id,
              EndpointConfig: endpoint,
            },
          );
        }
      }
    };

    const existing = await this.engine.find(name);
    if (existing) {
      if (!(await this.workerAlive(jobId))) {
        await ensureWorkerNetworks(existing);
        await this.engine.start(existing.Id);
      }
      return;
    }

    assert(
      referenceControl,
      'DOCKER_NOT_FOUND',
      this.isThreeContainer()
        ? 'Could not locate the updater or backup container to derive worker mounts.'
        : 'Could not locate the backend or backup container to derive worker mounts.',
    );

    const workerImage =
      (this.isThreeContainer()
        ? record?.originalInstallation.docker?.updaterImageId ||
          this.settings.updaterImageId
        : record?.originalInstallation.docker?.backendImageId ||
          this.settings.backendImageId) ||
      prevControl?.Image ||
      referenceControl.Image;

    const socketMount = findDockerSocketMount(
      referenceControl.Mounts ?? [],
      this.settings.socketPath,
    );
    assert(
      socketMount,
      'DOCKER_SOCKET_MOUNT_MISSING',
      this.isThreeContainer()
        ? 'Cannot spawn update worker without a mounted Docker socket on the updater container.'
        : 'Cannot spawn update worker without a mounted Docker socket on the backend container.',
    );

    const dataMount = findCoveringMount(
      referenceControl.Mounts ?? [],
      this.installation.dataDir,
    );
    assert(
      dataMount,
      'DATA_DIR_EPHEMERAL',
      'Cannot spawn update worker without a persistent data mount.',
    );

    const stateMount = findCoveringMount(
      referenceControl.Mounts ?? [],
      this.installation.stateDir,
    );
    assert(
      stateMount && stateMount.RW,
      'DEPLOYMENT_UPDATER_STATE_UNMOUNTED',
      'Cannot spawn update worker without a shared persistent mount covering updater state.',
    );

    const stateWorkerMount = reconstructWorkerMount(
      referenceControl,
      stateMount,
      false,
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
      workerMounts.push(stateWorkerMount);
    }

    const mountedTargets = new Set(
      workerMounts.map((m) => normalizePosixPath(m.Target)),
    );
    for (const extra of referenceControl.Mounts ?? []) {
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
      join(this.installation.ipcDir, 'control.sock');
    const workerSpec: DockerCreate = {
      Image: workerImage,
      Healthcheck: { Test: ['NONE'] },
      Cmd: ['--system-update-mode=worker', `--job-id=${jobId}`],
      Env: [
        'SYSTEM_UPDATE_DEPLOYMENT=managed-compose',
        `SYSTEM_UPDATE_STATE_DIR=${this.installation.stateDir}`,
        `SYSTEM_UPDATE_MAINTENANCE_FILE=${this.installation.maintenanceFile}`,
        ...(this.isThreeContainer()
          ? [`SYSTEM_UPDATE_SOCKET=${workerSocket}`]
          : []),
        'DOCKER_SOCKET=/var/run/docker.sock',
        `DATA_DIR=${this.installation.dataDir}`,
        ...proxyEnv,
      ],
      Labels: {
        'io.rustdesk-console.update-job': jobId,
        'io.rustdesk-console.installation': this.installation.installationId,
      },
      HostConfig: {
        Mounts: workerMounts,
        RestartPolicy: { Name: 'on-failure', MaximumRetryCount: 10 },
        ...(referenceControl.HostConfig?.ExtraHosts?.length
          ? {
              ExtraHosts: structuredClone(
                referenceControl.HostConfig.ExtraHosts,
              ),
            }
          : {}),
        ...(referenceControl.HostConfig?.Dns?.length
          ? { Dns: structuredClone(referenceControl.HostConfig.Dns) }
          : {}),
        ...(referenceControl.HostConfig?.DnsSearch?.length
          ? {
              DnsSearch: structuredClone(referenceControl.HostConfig.DnsSearch),
            }
          : {}),
        ...(referenceControl.HostConfig?.DnsOptions?.length
          ? {
              DnsOptions: structuredClone(
                referenceControl.HostConfig.DnsOptions,
              ),
            }
          : {}),
        ...(hostMode ? { NetworkMode: 'host' } : {}),
      },
      ...(hostMode || Object.keys(endpoints).length === 0
        ? {}
        : { NetworkingConfig: { EndpointsConfig: endpoints } }),
    };

    let workerId: string;
    try {
      workerId = await this.engine.create(name, workerSpec);
    } catch (error) {
      const raced = await this.engine.find(name);
      if (
        raced &&
        raced.Config.Labels?.['io.rustdesk-console.update-job'] === jobId &&
        raced.Config.Labels?.['io.rustdesk-console.installation'] ===
          this.installation.installationId
      ) {
        if (!raced.State.Running) {
          await ensureWorkerNetworks(raced);
          await this.engine.start(raced.Id);
        }
        return;
      }
      throw error;
    }
    await this.engine.start(workerId);
  }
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
    const workerName = `rustdesk-console-update-${jobId}`;
    const worker = await engine.find(workerName);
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
    if (
      record.view.status === 'succeeded' &&
      record.originalInstallation.docker
    ) {
      const planPrefix = record.plan.view.planId.slice(0, 12);
      const targets: readonly (readonly [string, string | undefined])[] = [
        [
          record.originalInstallation.docker.backendName,
          record.originalInstallation.docker.backendId,
        ],
        [
          record.originalInstallation.docker.webName,
          record.originalInstallation.docker.webId,
        ],
        ...(record.originalInstallation.docker.updaterName
          ? ([
              [
                record.originalInstallation.docker.updaterName,
                record.originalInstallation.docker.updaterId,
              ],
            ] as const)
          : []),
      ];
      for (const [base, expectedOrigId] of targets) {
        const prev = await engine.find(`${base}-previous-${planPrefix}`);
        if (prev) {
          if (expectedOrigId && prev.Id !== expectedOrigId) {
            continue;
          }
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
    if (complete) {
      cleanedJobs?.add(jobId);
    }
  }
}
