import { posix } from 'node:path';
import { assert } from '../errors';
import type {
  DockerConfig,
  DockerContainer,
  DockerCreate,
  DockerEndpoint,
  DockerHostConfig,
} from './docker-engine';

const BUILD_IDENTITY_ENV = new Set(['APP_VERSION', 'SOURCE_COMMIT']);
const BUILD_IDENTITY_LABELS = new Set([
  'org.opencontainers.image.version',
  'org.opencontainers.image.revision',
]);

export function networkEndpoint(
  container: DockerContainer,
  endpoint: DockerEndpoint,
): DockerEndpoint {
  return {
    IPAMConfig: endpoint.IPAMConfig ?? undefined,
    Aliases: endpoint.Aliases?.filter(
      (alias) => alias !== container.Id && alias !== container.Id.slice(0, 12),
    ),
    DriverOpts: endpoint.DriverOpts ?? undefined,
    ...(typeof endpoint.GwPriority === 'number'
      ? { GwPriority: endpoint.GwPriority }
      : {}),
  };
}

export function containerFingerprint(container: DockerContainer): unknown {
  return {
    id: container.Id,
    image: container.Image,
    config: container.Config,
    host: container.HostConfig,
    mounts: [...(container.Mounts ?? [])].sort((left, right) =>
      left.Destination.localeCompare(right.Destination),
    ),
    networks: Object.fromEntries(
      Object.entries(container.NetworkSettings?.Networks ?? {})
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([name, endpoint]) => [
          name,
          networkEndpoint(container, endpoint),
        ]),
    ),
    ports: container.NetworkSettings?.Ports,
  };
}

function equal(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function normalizeMountTarget(value: string): string {
  return posix.resolve('/', value.replace(/\\/g, '/'));
}

function parseBindTarget(bind: string): string | undefined {
  // Parse from the right so Windows drive letters (`C:\data:/data:rw`) or colons in host paths work.
  const parts = bind.split(':');
  if (parts.length < 2) return undefined;
  const last = parts[parts.length - 1];
  const looksLikeOptions =
    parts.length >= 3 &&
    !last.startsWith('/') &&
    /^(ro|rw|z|Z|delegated|cached|consistent|copy|nocopy|r?(private|shared|slave|unbindable))(,(ro|rw|z|Z|delegated|cached|consistent|copy|nocopy|r?(private|shared|slave|unbindable)))*$/.test(
      last,
    );
  const rawTarget = looksLikeOptions ? parts[parts.length - 2] : last;
  return rawTarget ? normalizeMountTarget(rawTarget) : undefined;
}

function normalizeDockerLink(link: string): string {
  // Docker inspect expands `--link foo:bar` into `/foo:/this-container/bar`.
  const idx = link.indexOf(':');
  if (idx < 0) return link;
  const src = link.slice(0, idx).replace(/^\/+/, '');
  const dest = link.slice(idx + 1).replace(/^\/+/, '');
  const slash = dest.lastIndexOf('/');
  const alias = slash >= 0 ? dest.slice(slash + 1) : dest;
  return src && alias ? `${src}:${alias}` : link;
}

function preservePortBindings(
  container: DockerContainer,
  config: DockerConfig,
  host: DockerHostConfig,
  isContainerNetwork: boolean,
  savedPorts?: DockerContainer['NetworkSettings']['Ports'],
): void {
  for (const [port, bindings] of Object.entries(host.PortBindings ?? {})) {
    if (!isContainerNetwork) {
      config.ExposedPorts ??= {};
      if (!(port in config.ExposedPorts)) {
        config.ExposedPorts[port] = {};
      }
    }
    if (
      Array.isArray(bindings) &&
      bindings.some((binding) => !binding.HostPort || binding.HostPort === '0')
    ) {
      const livePorts = container.NetworkSettings?.Ports?.[port];
      const actual =
        livePorts && livePorts.length > 0 ? livePorts : savedPorts?.[port];
      assert(
        actual?.length,
        'DOCKER_PORT_UNRESOLVED',
        'Dynamically allocated host ports could not be resolved from the running container.',
      );
      host.PortBindings![port] = structuredClone(actual);
    }
  }
  if (!isContainerNetwork && host.PublishAllPorts) {
    const publishedKeys = new Set<string>([
      ...Object.keys(container.NetworkSettings?.Ports ?? {}),
      ...Object.keys(savedPorts ?? {}),
    ]);
    for (const port of publishedKeys) {
      const livePorts = container.NetworkSettings?.Ports?.[port];
      const captured =
        livePorts && livePorts.length > 0 ? livePorts : savedPorts?.[port];
      if (!captured?.length) continue;
      host.PortBindings ??= {};
      const existingBindings = host.PortBindings[port];
      const hasExplicitFixed =
        Array.isArray(existingBindings) &&
        existingBindings.length > 0 &&
        existingBindings.every(
          (binding) => Boolean(binding.HostPort) && binding.HostPort !== '0',
        );
      if (!hasExplicitFixed) {
        host.PortBindings[port] = structuredClone(captured);
      }
      config.ExposedPorts ??= {};
      if (!(port in config.ExposedPorts)) {
        config.ExposedPorts[port] = {};
      }
    }
  }
}

function preserveVolumeMounts(
  container: DockerContainer,
  host: DockerHostConfig,
): void {
  host.Mounts ??= [];
  const inspectedVolumesByDest = new Map<
    string,
    DockerContainer['Mounts'][number]
  >();
  for (const mount of container.Mounts ?? []) {
    if (mount.Type === 'volume' && mount.Name) {
      inspectedVolumesByDest.set(
        normalizeMountTarget(mount.Destination),
        mount,
      );
    }
  }
  for (const mount of host.Mounts) {
    if (mount.Type === 'volume' && !mount.Source && mount.Target) {
      const matched = inspectedVolumesByDest.get(
        normalizeMountTarget(mount.Target),
      );
      if (matched?.Name) {
        mount.Source = matched.Name;
        mount.VolumeOptions = {
          ...(mount.VolumeOptions ?? {}),
          NoCopy: true,
        };
      }
    }
  }
  if (Array.isArray(host.Binds) && host.Binds.length > 0) {
    host.Binds = host.Binds.filter((bind) => {
      if (bind.includes(':')) return true;
      return !inspectedVolumesByDest.has(normalizeMountTarget(bind));
    });
  }
  const destinations = new Set<string>([
    ...host.Mounts.filter((m) => Boolean(m.Target)).map((m) =>
      normalizeMountTarget(m.Target),
    ),
    ...(host.Binds ?? [])
      .map(parseBindTarget)
      .filter((t): t is string => Boolean(t)),
  ]);
  const hasVolumesFrom =
    Array.isArray(host.VolumesFrom) && host.VolumesFrom.length > 0;
  if (!hasVolumesFrom) {
    for (const mount of container.Mounts ?? []) {
      const normalizedDest = normalizeMountTarget(mount.Destination);
      if (
        mount.Type === 'volume' &&
        mount.Name &&
        !destinations.has(normalizedDest)
      ) {
        destinations.add(normalizedDest);
        host.Mounts.push({
          Type: 'volume',
          Source: mount.Name,
          Target: normalizedDest,
          ReadOnly: !mount.RW,
          VolumeOptions: { NoCopy: true },
        });
      }
    }
  }
}

export function replacementConfig(
  container: DockerContainer,
  oldDefaults: DockerConfig,
  nextDefaults: DockerConfig,
  image: string,
  savedPorts?: DockerContainer['NetworkSettings']['Ports'],
): DockerCreate {
  const config = structuredClone(container.Config);
  // Deprecated on Docker Engine 28+ (API v1.52+ returns 400 Bad Request).
  delete config.MacAddress;

  for (const field of [
    'Cmd',
    'Entrypoint',
    'WorkingDir',
    'User',
    'Healthcheck',
    'StopSignal',
    'Shell',
  ]) {
    if (equal(config[field], oldDefaults[field])) {
      if (nextDefaults[field] === undefined) delete config[field];
      else config[field] = structuredClone(nextDefaults[field]);
    }
  }

  const parseEnvMap = (items?: string[] | null) =>
    new Map(
      (items ?? []).map((entry) => {
        const idx = entry.indexOf('=');
        return idx < 0 ? [entry, entry] : [entry.slice(0, idx), entry];
      }),
    );
  const oldEnv = parseEnvMap(oldDefaults.Env);
  const nextEnv = parseEnvMap(nextDefaults.Env);
  for (const [key, fullEntry] of parseEnvMap(config.Env)) {
    if (BUILD_IDENTITY_ENV.has(key)) continue;
    if (oldEnv.get(key) !== fullEntry) nextEnv.set(key, fullEntry);
  }
  config.Env = [...nextEnv.values()];

  for (const field of ['Labels', 'ExposedPorts', 'Volumes'] as const) {
    const currentMap = (config[field] ?? {}) as Record<string, unknown>;
    const oldMap = (oldDefaults[field] ?? {}) as Record<string, unknown>;
    const nextMap = (nextDefaults[field] ?? {}) as Record<string, unknown>;
    const overrides = Object.fromEntries(
      Object.entries(currentMap).filter(
        ([key, value]) =>
          !(field === 'Labels' && BUILD_IDENTITY_LABELS.has(key)) &&
          !equal(oldMap[key], value),
      ),
    );
    config[field] = {
      ...structuredClone(nextMap),
      ...structuredClone(overrides),
    } as never;
  }

  config.Image = image;
  const host = structuredClone(container.HostConfig);
  const isContainerNetwork = Boolean(
    host.NetworkMode?.startsWith('container:'),
  );
  const specialNetworkMode =
    host.NetworkMode === 'host' ||
    host.NetworkMode === 'none' ||
    isContainerNetwork;
  if (isContainerNetwork) {
    delete config.ExposedPorts;
  }
  if (
    (config.Hostname && config.Hostname === container.Id.slice(0, 12)) ||
    isContainerNetwork ||
    host.UTSMode === 'host'
  ) {
    delete config.Hostname;
  }
  if (Array.isArray(host.Links) && host.Links.length > 0) {
    host.Links = host.Links.map(normalizeDockerLink);
  }

  preservePortBindings(container, config, host, isContainerNetwork, savedPorts);
  preserveVolumeMounts(container, host);

  const endpoints = specialNetworkMode
    ? {}
    : Object.fromEntries(
        Object.entries(container.NetworkSettings?.Networks ?? {})
          .filter(([name]) => name !== 'host' && name !== 'none')
          .map(([name, value]) => [name, networkEndpoint(container, value)]),
      );
  return {
    ...config,
    HostConfig: host,
    NetworkingConfig:
      Object.keys(endpoints).length > 0
        ? { EndpointsConfig: endpoints }
        : undefined,
  };
}
