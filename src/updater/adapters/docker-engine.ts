import { createHash } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { posix } from 'node:path';
import { Component, OFFICIAL_REPOSITORIES } from '../contracts';
import { assert, UpdateError } from '../errors';

const MAX_REGISTRY_RESPONSE_BYTES = 4 * 1024 * 1024;

async function readBoundedResponse(
  res: Response,
  maxBytes = MAX_REGISTRY_RESPONSE_BYTES,
): Promise<Buffer> {
  const length = Number(res.headers.get('content-length'));
  if (Number.isFinite(length) && length > maxBytes) {
    throw new UpdateError(
      'RELEASE_CATALOG_UNAVAILABLE',
      'Registry verification response exceeded size limit.',
    );
  }
  if (!res.body) {
    const buf = Buffer.from(await res.arrayBuffer());
    assert(
      buf.byteLength <= maxBytes,
      'RELEASE_CATALOG_UNAVAILABLE',
      'Registry verification response exceeded size limit.',
    );
    return buf;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new UpdateError(
        'RELEASE_CATALOG_UNAVAILABLE',
        'Registry verification response exceeded size limit.',
      );
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

export const DEFAULT_ACR_DOMAIN =
  'crpi-8wc5qc1w5xy96oh3.cn-hangzhou.personal.cr.aliyuncs.com';

const BUILD_IDENTITY_ENV = new Set(['APP_VERSION', 'SOURCE_COMMIT']);
const BUILD_IDENTITY_LABELS = new Set([
  'org.opencontainers.image.version',
  'org.opencontainers.image.revision',
]);

export interface DockerConfig extends Record<string, unknown> {
  Env?: string[];
  Labels?: Record<string, string>;
  Hostname?: string;
  Image?: string;
  Cmd?: string[] | null;
  Entrypoint?: string[] | null;
  Healthcheck?: { Test?: string[] };
  ExposedPorts?: Record<string, Record<string, never>>;
  Volumes?: Record<string, Record<string, never>>;
  MacAddress?: string;
}

export interface DockerMount extends Record<string, unknown> {
  Type: string;
  Source?: string;
  Target: string;
  ReadOnly?: boolean;
  BindOptions?: Record<string, unknown>;
  VolumeOptions?: {
    NoCopy?: boolean;
    Subpath?: string;
    [key: string]: unknown;
  };
}

export interface DockerHostConfig extends Record<string, unknown> {
  Mounts?: DockerMount[];
  Binds?: string[];
  Links?: string[] | null;
  VolumesFrom?: string[] | null;
  ExtraHosts?: string[] | null;
  Dns?: string[] | null;
  DnsSearch?: string[] | null;
  DnsOptions?: string[] | null;
  NetworkMode?: string;
  UTSMode?: string;
  RestartPolicy?: { Name: string; MaximumRetryCount?: number };
  PublishAllPorts?: boolean;
  PortBindings?: Record<string, { HostIp: string; HostPort: string }[]>;
}

export interface DockerEndpoint {
  IPAMConfig?: Record<string, unknown> | null;
  Aliases?: string[] | null;
  DriverOpts?: Record<string, string> | null;
  IPAddress?: string;
  GlobalIPv6Address?: string;
  GwPriority?: number;
}

export interface DockerCreate extends DockerConfig {
  HostConfig: DockerHostConfig;
  NetworkingConfig?: { EndpointsConfig: Record<string, DockerEndpoint> };
}

export interface DockerContainerSummary {
  Id: string;
  Names?: string[];
  Image: string;
  ImageID?: string;
  State?: string;
  Labels?: Record<string, string>;
}

export interface DockerContainer {
  Id: string;
  Name: string;
  Image: string;
  Config: DockerConfig;
  HostConfig: DockerHostConfig;
  State: { Running: boolean; Status?: string };
  Mounts: {
    Type: string;
    Name?: string;
    Source: string;
    Destination: string;
    RW: boolean;
    Propagation?: string;
  }[];
  NetworkSettings: {
    Networks: Record<string, DockerEndpoint>;
    Ports?: Record<string, { HostIp: string; HostPort: string }[] | null>;
  };
}

export interface DockerImage {
  Id: string;
  Config: DockerConfig;
  RepoDigests?: string[];
  RepoTags?: string[];
}

export interface OfficialImageSource {
  registry: 'dockerhub' | 'ghcr' | 'acr';
  repository: string;
}

export type PlatformDigestResolver = (
  component: Component,
  indexSha256: string,
  arch: 'x64' | 'arm64',
) => Promise<string>;

/**
 * Parse a container's configured image string and verify it belongs to one of
 * the official registries (Docker Hub, GHCR, or Alibaba Cloud ACR).
 */
export function parseOfficialImage(
  imageRef: string,
  component: Component,
): OfficialImageSource | null {
  const trimmed = imageRef.trim();
  if (!trimmed || /[\s\0]/.test(trimmed)) return null;
  const withoutDigest = trimmed.split('@')[0];
  const lastSlash = withoutDigest.lastIndexOf('/');
  const lastColon = withoutDigest.lastIndexOf(':');
  const repoPath =
    lastColon > lastSlash ? withoutDigest.slice(0, lastColon) : withoutDigest;

  const officialRepo = OFFICIAL_REPOSITORIES[component];
  if (repoPath === officialRepo || repoPath === `docker.io/${officialRepo}`) {
    return { registry: 'dockerhub', repository: officialRepo };
  }
  if (repoPath === `ghcr.io/${officialRepo}`) {
    return { registry: 'ghcr', repository: `ghcr.io/${officialRepo}` };
  }
  const acrPrefix = `${DEFAULT_ACR_DOMAIN}/${officialRepo}`;
  if (repoPath === acrPrefix) {
    return { registry: 'acr', repository: acrPrefix };
  }
  return null;
}

export function usesLatestTag(imageRef: string): boolean {
  const trimmed = imageRef.trim();
  if (!trimmed || trimmed.includes('@')) return false;
  const lastSlash = trimmed.lastIndexOf('/');
  const lastColon = trimmed.lastIndexOf(':');
  if (lastColon <= lastSlash) return true;
  return trimmed.slice(lastColon + 1) === 'latest';
}

export function targetImageReference(
  source: OfficialImageSource,
  version: string,
): string {
  return `${source.repository}:${version}`;
}

export function buildPullPath(
  imageRefOrRepo: string,
  explicitTagOrDigest?: string,
): string {
  if (explicitTagOrDigest !== undefined) {
    return `/images/create?fromImage=${encodeURIComponent(imageRefOrRepo)}&tag=${encodeURIComponent(explicitTagOrDigest)}`;
  }
  const atIndex = imageRefOrRepo.indexOf('@');
  if (atIndex > 0) {
    const fromImage = imageRefOrRepo.slice(0, atIndex);
    const digest = imageRefOrRepo.slice(atIndex + 1);
    return `/images/create?fromImage=${encodeURIComponent(fromImage)}&tag=${encodeURIComponent(digest)}`;
  }
  const lastSlash = imageRefOrRepo.lastIndexOf('/');
  const lastColon = imageRefOrRepo.lastIndexOf(':');
  if (lastColon > lastSlash) {
    const fromImage = imageRefOrRepo.slice(0, lastColon);
    const tag = imageRefOrRepo.slice(lastColon + 1);
    return `/images/create?fromImage=${encodeURIComponent(fromImage)}&tag=${encodeURIComponent(tag)}`;
  }
  return `/images/create?fromImage=${encodeURIComponent(imageRefOrRepo)}&tag=latest`;
}

/**
 * Resolve the immutable per-platform OCI manifest SHA-256 from the GHCR
 * multi-arch index pinned in `update-manifest.json` (`indexSha256`), verifying
 * the SHA-256 of the index payload itself so ACR pulls remain cryptographically
 * bound to the official GitHub release even when `acrSha256` is absent.
 */
export const resolvePlatformDigestFromGhcrIndex: PlatformDigestResolver =
  async (component, indexSha256, arch) => {
    const repository = OFFICIAL_REPOSITORIES[component];
    const targetArch = arch === 'arm64' ? 'arm64' : 'amd64';
    let rawIndex: Buffer | undefined;
    let lastError: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const tokenRes = await fetch(
          `https://ghcr.io/token?scope=repository:${repository}:pull`,
          {
            redirect: 'error',
            signal: AbortSignal.timeout(15_000),
          },
        );
        assert(
          tokenRes.ok,
          'RELEASE_CATALOG_UNAVAILABLE',
          'Could not obtain GHCR manifest verification token.',
        );
        const tokenRaw = await readBoundedResponse(tokenRes);
        const tokenJson = JSON.parse(tokenRaw.toString('utf8')) as {
          token?: string;
        };
        assert(
          typeof tokenJson.token === 'string' && tokenJson.token.length > 0,
          'RELEASE_CATALOG_UNAVAILABLE',
          'GHCR manifest verification token was empty.',
        );

        const indexRes = await fetch(
          `https://ghcr.io/v2/${repository}/manifests/sha256:${indexSha256}`,
          {
            redirect: 'error',
            signal: AbortSignal.timeout(15_000),
            headers: {
              Authorization: `Bearer ${tokenJson.token}`,
              Accept:
                'application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json',
            },
          },
        );
        assert(
          indexRes.ok,
          'RELEASE_CATALOG_UNAVAILABLE',
          'Could not fetch the official OCI index descriptor for digest verification.',
        );
        rawIndex = await readBoundedResponse(indexRes);
        break;
      } catch (error) {
        lastError = error;
        if (attempt < 2) {
          await new Promise((resolveSleep) => setTimeout(resolveSleep, 1_000));
        }
      }
    }
    if (!rawIndex) {
      if (lastError instanceof UpdateError) throw lastError;
      throw new UpdateError(
        'RELEASE_CATALOG_NETWORK_ERROR',
        'Could not verify the ACR platform digest against GHCR.',
      );
    }

    const actualIndexHash = createHash('sha256').update(rawIndex).digest('hex');
    assert(
      actualIndexHash === indexSha256,
      'ARTIFACT_DIGEST_MISMATCH',
      'The GHCR OCI index payload did not match the release manifest digest.',
    );

    const parsed = JSON.parse(rawIndex.toString('utf8')) as {
      manifests?: {
        digest?: string;
        platform?: { os?: string; architecture?: string };
      }[];
    };
    const matched = parsed.manifests?.find(
      (entry) =>
        entry.platform?.os === 'linux' &&
        entry.platform?.architecture === targetArch &&
        typeof entry.digest === 'string' &&
        /^sha256:[a-f0-9]{64}$/.test(entry.digest),
    );
    assert(
      matched?.digest,
      'ARTIFACT_DIGEST_MISMATCH',
      'The official OCI index did not contain a digest for this Linux architecture.',
    );
    return matched.digest.slice(7);
  };

function demuxDockerExecStdout(raw: Buffer): string {
  if (
    raw.length >= 8 &&
    (raw[0] === 0 || raw[0] === 1 || raw[0] === 2) &&
    raw[1] === 0 &&
    raw[2] === 0 &&
    raw[3] === 0
  ) {
    const stdoutChunks: Buffer[] = [];
    let offset = 0;
    while (offset + 8 <= raw.length) {
      const streamType = raw[offset];
      const frameLen = raw.readUInt32BE(offset + 4);
      offset += 8;
      const end = Math.min(offset + frameLen, raw.length);
      if (streamType === 1) {
        stdoutChunks.push(raw.subarray(offset, end));
      }
      offset = end;
    }
    return Buffer.concat(stdoutChunks).toString('utf8');
  }
  return raw.toString('utf8');
}

export class DockerEngine {
  constructor(readonly socket: string) {}

  async requestRaw(
    method: string,
    path: string,
    body?: Buffer | string,
    contentType?: string,
    timeout = 120_000,
    maxBytes = 64 * 1024 * 1024,
  ): Promise<Buffer> {
    return new Promise((resolveCall, rejectCall) => {
      const payload =
        body === undefined
          ? undefined
          : Buffer.isBuffer(body)
            ? body
            : Buffer.from(body, 'utf8');
      const headers: Record<string, string | number> = payload
        ? {
            'Content-Type': contentType ?? 'application/json',
            'Content-Length': payload.byteLength,
          }
        : {};
      const isHttpLoopback = /^http:\/\/127\.0\.0\.1:\d+$/.test(this.socket);
      const options = isHttpLoopback
        ? (() => {
            const url = new URL(path, this.socket);
            return {
              hostname: url.hostname,
              port: Number(url.port),
              path: url.pathname + url.search,
              method,
              timeout,
              headers,
            };
          })()
        : {
            socketPath: this.socket,
            path,
            method,
            timeout,
            headers,
          };

      const req = httpRequest(options, (response) => {
        const chunks: Buffer[] = [];
        let size = 0;
        response.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > maxBytes) {
            req.destroy(
              new UpdateError(
                'DOCKER_RESPONSE_TOO_LARGE',
                'The Docker daemon response exceeded the maximum allowed size.',
                503,
              ),
            );
          } else {
            chunks.push(chunk);
          }
        });
        response.on('error', (error) =>
          rejectCall(
            error instanceof UpdateError
              ? error
              : new UpdateError(
                  'DOCKER_OPERATION_FAILED',
                  'The Docker daemon stream terminated unexpectedly.',
                  503,
                ),
          ),
        );
        response.on('end', () => {
          const buf = Buffer.concat(chunks);
          if ((response.statusCode ?? 500) >= 400) {
            rejectCall(
              new UpdateError(
                response.statusCode === 404
                  ? 'DOCKER_NOT_FOUND'
                  : 'DOCKER_OPERATION_FAILED',
                'Docker could not complete the requested operation; check container state and daemon access.',
                503,
              ),
            );
            return;
          }
          resolveCall(buf);
        });
      });
      req.on('timeout', () =>
        req.destroy(
          new UpdateError(
            'DOCKER_SOCKET_TIMEOUT',
            'The Docker operation timed out.',
            503,
          ),
        ),
      );
      req.on('error', (error) =>
        rejectCall(
          error instanceof UpdateError
            ? error
            : new UpdateError(
                'DOCKER_SOCKET_UNAVAILABLE',
                'Cannot connect to the configured Docker socket.',
                503,
              ),
        ),
      );
      req.end(payload);
    });
  }

  async call<T = unknown>(
    method: string,
    path: string,
    body?: unknown,
    timeout = 120_000,
  ): Promise<T> {
    const serialized = body === undefined ? undefined : JSON.stringify(body);
    const buf = await this.requestRaw(
      method,
      path,
      serialized,
      'application/json',
      timeout,
      32 * 1024 * 1024,
    );
    const text = buf.toString('utf8');
    if (!text) return undefined as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      return text as T;
    }
  }

  info(): Promise<{
    OSType: string;
    Architecture?: string;
    SecurityOptions?: string[];
  }> {
    return this.call('GET', '/info');
  }

  list(all = false): Promise<DockerContainerSummary[]> {
    return this.call('GET', `/containers/json?all=${all ? 'true' : 'false'}`);
  }

  inspect(name: string): Promise<DockerContainer> {
    return this.call(
      'GET',
      '/containers/' + encodeURIComponent(name) + '/json',
    );
  }

  async find(name: string): Promise<DockerContainer | null> {
    try {
      return await this.inspect(name);
    } catch (error) {
      if (error instanceof UpdateError && error.code === 'DOCKER_NOT_FOUND')
        return null;
      throw error;
    }
  }

  image(name: string): Promise<DockerImage> {
    return this.call('GET', '/images/' + encodeURIComponent(name) + '/json');
  }

  async tagImage(imageId: string, repo: string, tag: string): Promise<void> {
    await this.call(
      'POST',
      `/images/${encodeURIComponent(imageId)}/tag?repo=${encodeURIComponent(repo)}&tag=${encodeURIComponent(tag)}`,
    );
  }

  async execCommand(
    containerName: string,
    cmd: string[],
    timeout = 10_000,
    user?: string,
  ): Promise<{ exitCode: number; stdout: string }> {
    const created = await this.call<{ Id: string }>(
      'POST',
      `/containers/${encodeURIComponent(containerName)}/exec`,
      {
        AttachStdout: true,
        AttachStderr: true,
        Tty: false,
        Cmd: cmd,
        ...(user ? { User: user } : {}),
      },
      timeout,
    );
    const raw = await this.requestRaw(
      'POST',
      `/exec/${encodeURIComponent(created.Id)}/start`,
      JSON.stringify({ Detach: false, Tty: false }),
      'application/json',
      timeout,
    );
    let inspected: { Running?: boolean; ExitCode?: number | null } = {
      Running: true,
      ExitCode: null,
    };
    for (let attempt = 0; attempt < 20; attempt++) {
      inspected = await this.call<{
        Running?: boolean;
        ExitCode?: number | null;
      }>(
        'GET',
        `/exec/${encodeURIComponent(created.Id)}/json`,
        undefined,
        timeout,
      );
      if (
        inspected.Running !== true &&
        typeof inspected.ExitCode === 'number'
      ) {
        break;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    return {
      exitCode:
        typeof inspected.ExitCode === 'number' ? inspected.ExitCode : -1,
      stdout: demuxDockerExecStdout(raw),
    };
  }

  async pullAndVerify(options: {
    source: OfficialImageSource;
    component: Component;
    version: string;
    manifestSha256: string;
    acrSha256?: string;
    arch?: 'x64' | 'arm64';
    digestResolver?: PlatformDigestResolver;
  }): Promise<DockerImage> {
    const {
      source,
      component,
      version,
      manifestSha256,
      acrSha256,
      arch = 'x64',
      digestResolver = resolvePlatformDigestFromGhcrIndex,
    } = options;

    const expectedSha256 =
      source.registry === 'acr'
        ? (acrSha256 ?? (await digestResolver(component, manifestSha256, arch)))
        : manifestSha256;

    const digestTag = `sha256:${expectedSha256}`;
    const output = await this.call<unknown>(
      'POST',
      buildPullPath(source.repository, digestTag),
      undefined,
      600_000,
    );
    let rows: { error?: unknown; errorDetail?: unknown }[];
    try {
      rows = (
        typeof output === 'string'
          ? output
              .split('\n')
              .filter((line) => line.trim().length > 0)
              .map((line) => JSON.parse(line) as unknown)
          : output
            ? [output]
            : []
      ) as { error?: unknown; errorDetail?: unknown }[];
    } catch {
      throw new UpdateError(
        'IMAGE_PULL_FAILED',
        'Docker returned an unreadable image pull stream.',
      );
    }
    assert(
      !rows.some((row) => row?.error || row?.errorDetail),
      'IMAGE_PULL_FAILED',
      'Docker could not download the target image. Check registry connectivity and mirror settings.',
    );

    const inspected = await this.image(`${source.repository}@${digestTag}`);
    const expectedDigestSuffix = `@${digestTag}`;
    const matchedDigest = (inspected.RepoDigests ?? []).some((digestRef) =>
      digestRef.endsWith(expectedDigestSuffix),
    );
    assert(
      matchedDigest,
      'ARTIFACT_DIGEST_MISMATCH',
      'The downloaded image digest did not match the official release manifest.',
    );

    await this.tagImage(inspected.Id, source.repository, version);
    return inspected;
  }

  async stop(name: string, timeoutSeconds = 60): Promise<void> {
    const current = await this.inspect(name);
    if (current.State.Running || current.State.Status === 'restarting') {
      await this.call(
        'POST',
        `/containers/${encodeURIComponent(name)}/stop?t=${timeoutSeconds}`,
      );
    }
    const after = await this.inspect(name);
    assert(
      !after.State.Running && after.State.Status !== 'restarting',
      'SERVICES_STILL_WRITING',
      'The Docker container did not stop within the shutdown window.',
    );
  }

  async start(name: string): Promise<void> {
    await this.call('POST', `/containers/${encodeURIComponent(name)}/start`);
  }

  async remove(name: string): Promise<void> {
    await this.call(
      'DELETE',
      `/containers/${encodeURIComponent(name)}?force=true&v=false`,
    );
  }

  async rename(name: string, target: string): Promise<void> {
    await this.call(
      'POST',
      `/containers/${encodeURIComponent(name)}/rename?name=${encodeURIComponent(target)}`,
    );
  }

  /**
   * Create a container compatibly across older (Synology DSM API 1.41 / Moby <= 24)
   * and modern Docker daemons by aligning `HostConfig.NetworkMode` with the
   * single initial network in `EndpointsConfig`, then attaching remaining
   * networks via `/networks/<net>/connect`.
   */
  async create(name: string, config: DockerCreate): Promise<string> {
    const payload = structuredClone(config);
    const existingMode = payload.HostConfig?.NetworkMode;
    const specialNetworkMode =
      existingMode === 'host' ||
      existingMode === 'none' ||
      Boolean(existingMode?.startsWith('container:'));
    const allEndpoints = specialNetworkMode
      ? []
      : Object.entries(payload.NetworkingConfig?.EndpointsConfig ?? {}).filter(
          ([net]) => net !== 'host' && net !== 'none',
        );

    let orderedEndpoints = allEndpoints;
    if (allEndpoints.length >= 1) {
      let preferredName = existingMode;
      if (
        preferredName &&
        !allEndpoints.some(([net]) => net === preferredName) &&
        /^[a-f0-9]{12,64}$/i.test(preferredName)
      ) {
        const inspectedNet = await this.call<{ Name?: string }>(
          'GET',
          `/networks/${encodeURIComponent(preferredName)}`,
        ).catch(() => null);
        if (inspectedNet?.Name) preferredName = inspectedNet.Name;
      }
      const primaryIndex = preferredName
        ? allEndpoints.findIndex(([net]) => net === preferredName)
        : -1;
      if (primaryIndex > 0) {
        orderedEndpoints = [
          allEndpoints[primaryIndex],
          ...allEndpoints.slice(0, primaryIndex),
          ...allEndpoints.slice(primaryIndex + 1),
        ];
      }
      const [firstNet, firstEndpoint] = orderedEndpoints[0];
      payload.HostConfig = {
        ...payload.HostConfig,
        NetworkMode: firstNet,
      };
      payload.NetworkingConfig = {
        EndpointsConfig: { [firstNet]: firstEndpoint },
      };
    } else if (specialNetworkMode || payload.NetworkingConfig) {
      delete payload.NetworkingConfig;
    }

    const created = await this.call<{ Id: string }>(
      'POST',
      `/containers/create?name=${encodeURIComponent(name)}`,
      payload,
    );

    try {
      for (const [extraNet, endpoint] of orderedEndpoints.slice(1)) {
        await this.call(
          'POST',
          `/networks/${encodeURIComponent(extraNet)}/connect`,
          {
            Container: created.Id,
            EndpointConfig: endpoint,
          },
        );
      }
    } catch (error) {
      await this.remove(created.Id).catch(() => undefined);
      throw error;
    }
    return created.Id;
  }

  async detachNetworks(container: DockerContainer): Promise<void> {
    const actual = await this.inspect(container.Id);
    const actualNetworks = actual.NetworkSettings?.Networks ?? {};
    for (const network of Object.keys(
      container.NetworkSettings?.Networks ?? {},
    )) {
      if (network === 'host' || network === 'none') continue;
      if (!actualNetworks[network]) continue;
      await this.call(
        'POST',
        `/networks/${encodeURIComponent(network)}/disconnect`,
        { Container: container.Id, Force: true },
      );
    }
  }

  async restoreNetworks(
    container: DockerContainer,
    savedNetworks?: Record<string, DockerEndpoint> | null,
  ): Promise<void> {
    const actual = await this.inspect(container.Id);
    const actualNetworks = actual.NetworkSettings?.Networks ?? {};
    const desiredNetworks =
      savedNetworks ?? container.NetworkSettings?.Networks ?? {};
    for (const [network, endpoint] of Object.entries(desiredNetworks)) {
      if (network === 'host' || network === 'none') continue;
      if (actualNetworks[network]) continue;
      await this.call(
        'POST',
        `/networks/${encodeURIComponent(network)}/connect`,
        {
          Container: container.Id,
          EndpointConfig: networkEndpoint(container, endpoint),
        },
      );
    }
  }
}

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
