import { createHash } from 'node:crypto';
import {
  createServer,
  IncomingMessage,
  Server,
  ServerResponse,
} from 'node:http';
import { AddressInfo } from 'node:net';
import {
  buildPullPath,
  DEFAULT_ACR_DOMAIN,
  DockerContainer,
  DockerEngine,
  parseOfficialImage,
  replacementConfig,
  resolvePlatformDigestFromGhcrIndex,
  usesLatestTag,
} from './docker-engine';

describe('DockerEngine API client and container replacement config', () => {
  let server: Server | null = null;
  const requests: { method: string; url: string; body: unknown }[] = [];

  async function startMockDaemon(
    handler: (req: IncomingMessage, body: unknown, res: ServerResponse) => void,
  ): Promise<DockerEngine> {
    requests.length = 0;
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        const parsed: unknown = raw ? JSON.parse(raw) : undefined;
        requests.push({
          method: req.method ?? 'GET',
          url: req.url ?? '/',
          body: parsed,
        });
        handler(req, parsed, res);
      });
    });
    await new Promise<void>((resolveListen) =>
      server!.listen(0, '127.0.0.1', resolveListen),
    );
    const port = (server.address() as AddressInfo).port;
    return new DockerEngine(`http://127.0.0.1:${port}`);
  }

  afterEach(async () => {
    if (server) {
      await new Promise<void>((resolveClose) =>
        server!.close(() => resolveClose()),
      );
      server = null;
    }
  });

  test('recognizes official Docker Hub, GHCR, and Alibaba Cloud ACR images while rejecting untrusted ones', () => {
    expect(
      parseOfficialImage('databk/rustdesk-console:latest', 'backend'),
    ).toEqual({
      registry: 'dockerhub',
      repository: 'databk/rustdesk-console',
    });
    expect(
      parseOfficialImage('docker.io/databk/rustdesk-console-web:1.8.0', 'web'),
    ).toEqual({
      registry: 'dockerhub',
      repository: 'databk/rustdesk-console-web',
    });
    expect(
      parseOfficialImage(
        `ghcr.io/databk/rustdesk-console@sha256:${'a'.repeat(64)}`,
        'backend',
      ),
    ).toEqual({
      registry: 'ghcr',
      repository: 'ghcr.io/databk/rustdesk-console',
    });
    expect(
      parseOfficialImage(
        `${DEFAULT_ACR_DOMAIN}/databk/rustdesk-console:1.12.0`,
        'backend',
      ),
    ).toEqual({
      registry: 'acr',
      repository: `${DEFAULT_ACR_DOMAIN}/databk/rustdesk-console`,
    });
    expect(
      parseOfficialImage('evil/rustdesk-console:latest', 'backend'),
    ).toBeNull();
    expect(parseOfficialImage('rustdesk-console:local', 'backend')).toBeNull();
    expect(usesLatestTag('databk/rustdesk-console:latest')).toBe(true);
    expect(usesLatestTag('databk/rustdesk-console')).toBe(true);
    expect(usesLatestTag('databk/rustdesk-console:1.12.0')).toBe(false);
    expect(
      usesLatestTag(`databk/rustdesk-console@sha256:${'a'.repeat(64)}`),
    ).toBe(false);
  });

  test('splits fromImage and tag/digest so older Synology Docker daemons pull cleanly', () => {
    expect(buildPullPath('databk/rustdesk-console:1.12.0')).toBe(
      '/images/create?fromImage=databk%2Frustdesk-console&tag=1.12.0',
    );
    expect(
      buildPullPath(`${DEFAULT_ACR_DOMAIN}/databk/rustdesk-console-web:1.8.0`),
    ).toBe(
      `/images/create?fromImage=${encodeURIComponent(`${DEFAULT_ACR_DOMAIN}/databk/rustdesk-console-web`)}&tag=1.8.0`,
    );
    expect(buildPullPath('ghcr.io/databk/rustdesk-console@sha256:1234')).toBe(
      '/images/create?fromImage=ghcr.io%2Fdatabk%2Frustdesk-console&tag=sha256%3A1234',
    );
  });

  test('preserves HostConfig.NetworkMode as the primary network in /containers/create and connects extra networks afterward', async () => {
    const engine = await startMockDaemon((req, _body, res) => {
      res.setHeader('Content-Type', 'application/json');
      if (req.url?.startsWith('/containers/create')) {
        res.end(JSON.stringify({ Id: 'new-container-id' }));
      } else {
        res.end(JSON.stringify({}));
      }
    });

    const id = await engine.create('console-backend', {
      Image: 'databk/rustdesk-console:1.13.0',
      HostConfig: { NetworkMode: 'proj_rustdesk' },
      NetworkingConfig: {
        EndpointsConfig: {
          proj_default: { Aliases: ['rustdesk-console'] },
          proj_rustdesk: { Aliases: ['rustdesk-console'] },
        },
      },
    });

    expect(id).toBe('new-container-id');
    expect(requests).toHaveLength(2);
    expect(requests[0].url).toBe('/containers/create?name=console-backend');
    expect(requests[0].body).toMatchObject({
      HostConfig: { NetworkMode: 'proj_rustdesk' },
      NetworkingConfig: {
        EndpointsConfig: {
          proj_rustdesk: { Aliases: ['rustdesk-console'] },
        },
      },
    });
    expect(
      Object.keys(
        (
          requests[0].body as {
            NetworkingConfig: { EndpointsConfig: Record<string, unknown> };
          }
        ).NetworkingConfig.EndpointsConfig,
      ),
    ).toEqual(['proj_rustdesk']);
    expect(requests[1].url).toBe('/networks/proj_default/connect');
    expect(requests[1].body).toEqual({
      Container: 'new-container-id',
      EndpointConfig: { Aliases: ['rustdesk-console'] },
    });
  });

  test('pulls by cryptographic SHA-256 digest across Docker Hub, GHCR, and ACR and tags local version', async () => {
    const hubSha = 'b'.repeat(64);
    const acrPlatformSha = 'd'.repeat(64);
    let tamperAcrDigest = false;
    const engine = await startMockDaemon((req, _body, res) => {
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'POST' && req.url?.startsWith('/images/create')) {
        res.end('{"status":"Pull complete"}\n');
        return;
      }
      if (req.method === 'POST' && req.url?.includes('/tag?')) {
        res.statusCode = 201;
        res.end();
        return;
      }
      if (req.url?.includes(encodeURIComponent(DEFAULT_ACR_DOMAIN))) {
        res.end(
          JSON.stringify({
            Id: 'sha256:acr-image',
            RepoDigests: [
              `${DEFAULT_ACR_DOMAIN}/databk/rustdesk-console@sha256:${tamperAcrDigest ? 'e'.repeat(64) : acrPlatformSha}`,
            ],
            Config: {},
          }),
        );
        return;
      }
      res.end(
        JSON.stringify({
          Id: 'sha256:hub-image',
          RepoDigests: [`databk/rustdesk-console@sha256:${hubSha}`],
          Config: {},
        }),
      );
    });

    const hubImg = await engine.pullAndVerify({
      source: { registry: 'dockerhub', repository: 'databk/rustdesk-console' },
      component: 'backend',
      version: '1.13.0',
      manifestSha256: hubSha,
    });
    expect(hubImg.Id).toBe('sha256:hub-image');
    expect(requests.some((r) => r.url.includes(`tag=sha256%3A${hubSha}`))).toBe(
      true,
    );
    expect(
      requests.some((r) =>
        r.url.includes(
          '/images/sha256%3Ahub-image/tag?repo=databk%2Frustdesk-console&tag=1.13.0',
        ),
      ),
    ).toBe(true);

    const acrImg = await engine.pullAndVerify({
      source: {
        registry: 'acr',
        repository: `${DEFAULT_ACR_DOMAIN}/databk/rustdesk-console`,
      },
      component: 'backend',
      version: '1.13.0',
      manifestSha256: hubSha,
      arch: 'x64',
      digestResolver: () => Promise.resolve(acrPlatformSha),
    });
    expect(acrImg.Id).toBe('sha256:acr-image');

    tamperAcrDigest = true;
    await expect(
      engine.pullAndVerify({
        source: {
          registry: 'acr',
          repository: `${DEFAULT_ACR_DOMAIN}/databk/rustdesk-console`,
        },
        component: 'backend',
        version: '1.13.0',
        manifestSha256: hubSha,
        acrSha256: acrPlatformSha,
      }),
    ).rejects.toMatchObject({ code: 'ARTIFACT_DIGEST_MISMATCH' });
  });

  test('replacementConfig strips legacy MacAddress and stale APP_VERSION/SOURCE_COMMIT while preserving user overrides, ports, and volumes', () => {
    const container: DockerContainer = {
      Id: 'abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890',
      Name: '/proj-rustdesk-console-1',
      Image: 'sha256:old',
      State: { Running: true },
      Config: {
        Hostname: 'abcdef123456',
        MacAddress: '02:42:ac:11:00:02',
        Image: 'databk/rustdesk-console:latest',
        Cmd: ['old-default-cmd'],
        Env: [
          'APP_VERSION=1.11.0',
          'SOURCE_COMMIT=stale-gui-copied-commit',
          'JWT_SECRET=my-secret',
          'LOG_LEVEL=debug',
        ],
        Labels: {
          'org.opencontainers.image.version': '1.11.0',
          'org.opencontainers.image.revision': 'stale-gui-copied-commit',
          'com.docker.compose.project': 'proj',
          'com.docker.compose.service': 'rustdesk-console',
        },
      },
      HostConfig: {
        PortBindings: { '3000/tcp': [{ HostIp: '127.0.0.1', HostPort: '0' }] },
        Binds: ['/volume1/docker/console/data:/data'],
      },
      Mounts: [
        {
          Type: 'bind',
          Source: '/volume1/docker/console/data',
          Destination: '/data',
          RW: true,
        },
        {
          Type: 'volume',
          Name: 'anon-vol-1',
          Source: '/var/lib/docker/volumes/anon-vol-1/_data',
          Destination: '/cache',
          RW: true,
        },
      ],
      NetworkSettings: {
        Ports: { '3000/tcp': [{ HostIp: '127.0.0.1', HostPort: '49155' }] },
        Networks: {
          proj_default: {
            Aliases: ['rustdesk-console', 'abcdef123456'],
          },
        },
      },
    };

    const next = replacementConfig(
      container,
      {
        Cmd: ['old-default-cmd'],
        Env: ['APP_VERSION=1.12.0', 'LOG_LEVEL=log'],
        Labels: { 'org.opencontainers.image.version': '1.12.0' },
      },
      {
        Cmd: ['new-default-cmd'],
        Env: [
          'APP_VERSION=1.13.0',
          'SOURCE_COMMIT=new-commit-sha',
          'LOG_LEVEL=log',
        ],
        Labels: {
          'org.opencontainers.image.version': '1.13.0',
          'org.opencontainers.image.revision': 'new-commit-sha',
        },
      },
      'databk/rustdesk-console:1.13.0',
    );

    expect(next.Image).toBe('databk/rustdesk-console:1.13.0');
    expect(next.Hostname).toBeUndefined();
    expect(next.MacAddress).toBeUndefined();
    expect(next.Cmd).toEqual(['new-default-cmd']);
    expect(next.Env).toEqual(
      expect.arrayContaining([
        'APP_VERSION=1.13.0',
        'SOURCE_COMMIT=new-commit-sha',
        'JWT_SECRET=my-secret',
        'LOG_LEVEL=debug',
      ]),
    );
    expect(next.Env).not.toContain('APP_VERSION=1.11.0');
    expect(next.Labels).toEqual({
      'org.opencontainers.image.version': '1.13.0',
      'org.opencontainers.image.revision': 'new-commit-sha',
      'com.docker.compose.project': 'proj',
      'com.docker.compose.service': 'rustdesk-console',
    });
    expect(next.HostConfig.PortBindings).toEqual({
      '3000/tcp': [{ HostIp: '127.0.0.1', HostPort: '49155' }],
    });
    expect(next.HostConfig.Mounts).toContainEqual({
      Type: 'volume',
      Source: 'anon-vol-1',
      Target: '/cache',
      ReadOnly: false,
      VolumeOptions: { NoCopy: true },
    });
    expect(next.NetworkingConfig?.EndpointsConfig.proj_default.Aliases).toEqual(
      ['rustdesk-console'],
    );
  });

  test('replacementConfig avoids duplicate mounts on trailing slashes/colon binds, normalizes Links, and omits NetworkingConfig in host mode', () => {
    const container: DockerContainer = {
      Id: '1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef',
      Name: '/host-console',
      Image: 'sha256:old',
      State: { Running: true },
      Config: {
        Hostname: 'vps-host',
        Image: 'databk/rustdesk-console:latest',
      },
      HostConfig: {
        NetworkMode: 'host',
        UTSMode: 'host',
        Links: ['/db:/host-console/db-alias'],
        Binds: [
          'C:\\Users\\demo\\data:/data/:rw',
          'updater-state:/var/lib/rustdesk-console-updater/:rw',
        ],
      },
      Mounts: [
        {
          Type: 'bind',
          Source: 'C:\\Users\\demo\\data',
          Destination: '/data',
          RW: true,
        },
        {
          Type: 'volume',
          Name: 'updater-state',
          Source: '/var/lib/docker/volumes/updater-state/_data',
          Destination: '/var/lib/rustdesk-console-updater',
          RW: true,
        },
      ],
      NetworkSettings: {
        Networks: { host: {} },
      },
    };
    const next = replacementConfig(
      container,
      {},
      {},
      'databk/rustdesk-console:1.13.0',
    );
    expect(next.Hostname).toBeUndefined();
    expect(next.NetworkingConfig).toBeUndefined();
    expect(next.HostConfig.Links).toEqual(['db:db-alias']);
    expect(next.HostConfig.Mounts).toEqual([]);
  });

  test('replacementConfig keeps short custom hostname matching ID prefix and reuses allocated anonymous volume names', () => {
    const container: DockerContainer = {
      Id: 'abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890',
      Name: '/anon-console',
      Image: 'sha256:old',
      State: { Running: true },
      Config: {
        Hostname: 'a',
        Image: 'databk/rustdesk-console:latest',
      },
      HostConfig: {
        Binds: ['/cache'],
        Mounts: [{ Type: 'volume', Target: '/data', ReadOnly: false }],
      },
      Mounts: [
        {
          Type: 'volume',
          Name: 'allocated-data-vol',
          Source: '/var/lib/docker/volumes/allocated-data-vol/_data',
          Destination: '/data',
          RW: true,
        },
        {
          Type: 'volume',
          Name: 'allocated-cache-vol',
          Source: '/var/lib/docker/volumes/allocated-cache-vol/_data',
          Destination: '/cache',
          RW: true,
        },
      ],
      NetworkSettings: { Networks: { bridge: {} } },
    };
    const next = replacementConfig(
      container,
      {},
      {},
      'databk/rustdesk-console:1.13.0',
    );
    expect(next.Hostname).toBe('a');
    expect(next.HostConfig.Binds).toEqual([]);
    expect(next.HostConfig.Mounts).toEqual([
      {
        Type: 'volume',
        Source: 'allocated-data-vol',
        Target: '/data',
        ReadOnly: false,
        VolumeOptions: { NoCopy: true },
      },
      {
        Type: 'volume',
        Source: 'allocated-cache-vol',
        Target: '/cache',
        ReadOnly: false,
        VolumeOptions: { NoCopy: true },
      },
    ]);
  });

  test('replacementConfig handles JSON null Env, container: network mode ExposedPorts, copy/unbindable bind options, and empty live port array fallback', () => {
    const container: DockerContainer = {
      Id: 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210',
      Name: '/sidecar-net-console',
      Image: 'sha256:old',
      State: { Running: false, Status: 'exited' },
      Config: {
        Hostname: 'fedcba987654',
        Image: 'databk/rustdesk-console:latest',
        Env: null as unknown as string[],
        ExposedPorts: { '3000/tcp': {} },
      },
      HostConfig: {
        NetworkMode: 'container:shared-net-1',
        Binds: [
          'updater-state:/var/lib/rustdesk-console-updater:rw,copy',
          '/srv/ro-dir:/mnt/ro:ro,runbindable',
        ],
        Mounts: [],
      },
      Mounts: [
        {
          Type: 'volume',
          Name: 'updater-state',
          Source: '/var/lib/docker/volumes/updater-state/_data',
          Destination: '/var/lib/rustdesk-console-updater',
          RW: true,
        },
        {
          Type: 'bind',
          Source: '/srv/ro-dir',
          Destination: '/mnt/ro',
          RW: false,
        },
      ],
      NetworkSettings: {
        Networks: null as unknown as Record<string, never>,
        Ports: {},
      },
    };
    const next = replacementConfig(
      container,
      { Env: null as unknown as string[], ExposedPorts: { '3000/tcp': {} } },
      { Env: ['NODE_ENV=production'], ExposedPorts: { '3000/tcp': {} } },
      'databk/rustdesk-console:1.13.0',
    );
    expect(next.Env).toEqual(['NODE_ENV=production']);
    expect(next.ExposedPorts).toBeUndefined();
    expect(next.Hostname).toBeUndefined();
    // Both bind targets recognized despite copy/runbindable options -> no duplicate HostConfig.Mounts.
    expect(next.HostConfig.Mounts).toEqual([]);

    // Empty `[]` live Ports entry must fall back to savedPorts.
    const bridgeContainer: DockerContainer = {
      ...container,
      HostConfig: {
        NetworkMode: 'bridge',
        PortBindings: { '3000/tcp': [{ HostIp: '0.0.0.0', HostPort: '' }] },
      },
      NetworkSettings: {
        Networks: { bridge: {} },
        Ports: { '3000/tcp': [] },
      },
    };
    const withPorts = replacementConfig(
      bridgeContainer,
      {},
      {},
      'databk/rustdesk-console:1.13.0',
      { '3000/tcp': [{ HostIp: '0.0.0.0', HostPort: '32788' }] },
    );
    expect(withPorts.HostConfig.PortBindings?.['3000/tcp']).toEqual([
      { HostIp: '0.0.0.0', HostPort: '32788' },
    ]);

    // docker run -P (PublishAllPorts) with empty PortBindings must materialize captured ports while preserving explicit fixed bindings.
    const publishAllContainer: DockerContainer = {
      ...bridgeContainer,
      HostConfig: {
        NetworkMode: 'bridge',
        PublishAllPorts: true,
        PortBindings: {
          '21114/tcp': [{ HostIp: '127.0.0.1', HostPort: '21114' }],
        },
      },
      NetworkSettings: {
        Networks: { bridge: {} },
        Ports: {},
      },
    };
    const withPublishAll = replacementConfig(
      publishAllContainer,
      {},
      {},
      'databk/rustdesk-console:1.13.0',
      {
        '3000/tcp': [{ HostIp: '0.0.0.0', HostPort: '49152' }],
        '21114/tcp': [{ HostIp: '127.0.0.1', HostPort: '21114' }],
      },
    );
    expect(withPublishAll.HostConfig.PortBindings?.['3000/tcp']).toEqual([
      { HostIp: '0.0.0.0', HostPort: '49152' },
    ]);
    expect(withPublishAll.HostConfig.PortBindings?.['21114/tcp']).toEqual([
      { HostIp: '127.0.0.1', HostPort: '21114' },
    ]);
    expect(withPublishAll.ExposedPorts?.['3000/tcp']).toEqual({});
  });

  test('resolvePlatformDigestFromGhcrIndex verifies index SHA-256 and selects amd64/arm64 digests', async () => {
    const amd64Digest = 'a'.repeat(64);
    const arm64Digest = 'b'.repeat(64);
    const indexPayload = Buffer.from(
      JSON.stringify({
        manifests: [
          {
            digest: `sha256:${amd64Digest}`,
            platform: { os: 'linux', architecture: 'amd64' },
          },
          {
            digest: `sha256:${arm64Digest}`,
            platform: { os: 'linux', architecture: 'arm64' },
          },
        ],
      }),
      'utf8',
    );
    const indexSha = createHash('sha256').update(indexPayload).digest('hex');

    const fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockImplementation((input) => {
        const url =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        if (url.startsWith('https://ghcr.io/token')) {
          return Promise.resolve(
            new Response(JSON.stringify({ token: 'ghcr-test-token' }), {
              status: 200,
            }),
          );
        }
        return Promise.resolve(new Response(indexPayload, { status: 200 }));
      });
    try {
      expect(
        await resolvePlatformDigestFromGhcrIndex('backend', indexSha, 'x64'),
      ).toBe(amd64Digest);
      expect(
        await resolvePlatformDigestFromGhcrIndex('backend', indexSha, 'arm64'),
      ).toBe(arm64Digest);
      await expect(
        resolvePlatformDigestFromGhcrIndex('backend', 'f'.repeat(64), 'x64'),
      ).rejects.toMatchObject({ code: 'ARTIFACT_DIGEST_MISMATCH' });
    } finally {
      fetchSpy.mockRestore();
    }
  });

  test('execCommand demuxes multi-frame stdout and stderr Docker attach streams', async () => {
    const frame = (type: number, text: string) => {
      const data = Buffer.from(text, 'utf8');
      const header = Buffer.alloc(8);
      header[0] = type;
      header.writeUInt32BE(data.length, 4);
      return Buffer.concat([header, data]);
    };
    const multiplexed = Buffer.concat([
      frame(2, 'ignored-stderr'),
      frame(1, '{"ready":'),
      frame(2, 'more-stderr'),
      frame(1, 'true}'),
    ]);
    const engine = await startMockDaemon((req, _body, res) => {
      if (req.method === 'POST' && req.url === '/containers/backend/exec') {
        res.end(JSON.stringify({ Id: 'exec-1' }));
        return;
      }
      if (req.method === 'POST' && req.url === '/exec/exec-1/start') {
        res.end(multiplexed);
        return;
      }
      if (req.method === 'GET' && req.url === '/exec/exec-1/json') {
        res.end(JSON.stringify({ Running: false, ExitCode: 0 }));
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    const res = await engine.execCommand(
      'backend',
      ['node', '-v'],
      5000,
      '1000',
    );
    expect(res).toEqual({ exitCode: 0, stdout: '{"ready":true}' });
  });
});
