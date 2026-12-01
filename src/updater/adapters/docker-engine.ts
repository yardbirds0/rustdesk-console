import { request as httpRequest } from 'node:http';
import { Component } from '../contracts';
import { assert, UpdateError } from '../errors';
import {
  containerFingerprint,
  networkEndpoint,
  replacementConfig,
} from './docker-container-config';
import {
  buildPullPath,
  DEFAULT_ACR_DOMAIN,
  type OfficialImageSource,
  parseOfficialImage,
  type PlatformDigestResolver,
  resolvePlatformDigestFromGhcrIndex,
  targetImageReference,
  usesLatestTag,
} from './docker-registry';

export {
  buildPullPath,
  containerFingerprint,
  DEFAULT_ACR_DOMAIN,
  networkEndpoint,
  parseOfficialImage,
  replacementConfig,
  resolvePlatformDigestFromGhcrIndex,
  targetImageReference,
  usesLatestTag,
};
export type { OfficialImageSource, PlatformDigestResolver };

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
