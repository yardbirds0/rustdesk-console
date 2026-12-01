import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { constants as fsConstants, promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const entrypoint = join(
  dirname(fileURLToPath(import.meta.url)),
  'docker-entrypoint.sh',
);
const requiresRootLinux =
  process.platform !== 'linux' || process.getuid() !== 0;

function run(command, args, env) {
  const result = spawnSync(command, args, { encoding: 'utf8', env });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

async function fixture(t) {
  const root = await fs.mkdtemp(join(tmpdir(), 'console-entrypoint-'));
  await fs.chmod(root, 0o755);
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const data = join(root, 'data');
  const updateRoot = join(root, 'updater');
  const state = join(root, 'state');
  await fs.mkdir(data, { mode: 0o755 });
  await fs.mkdir(state, { mode: 0o700 });
  await fs.chmod(state, 0o700);
  const env = {
    ...process.env,
    DATA_DIR: `${data}/`,
    SYSTEM_UPDATE_ROOT: updateRoot,
    TEST_STATE: state,
  };
  for (const key of Object.keys(env)) {
    if (key.startsWith('SYSTEM_UPDATE_') && key !== 'SYSTEM_UPDATE_ROOT') {
      delete env[key];
    }
  }
  return { root, data, updateRoot, state, env };
}

test(
  'managed backend uses UID 1000 without updater-state rename/write access and preserves hbbs/hbbr root directories even with trailing slash DATA_DIR',
  { skip: requiresRootLinux },
  async (t) => {
    const { root, data, updateRoot, state, env } = await fixture(t);
    await fs.mkdir(join(data, 'server'), { mode: 0o700 });
    await fs.writeFile(join(data, 'server', 'id_ed25519'), 'secret-key', {
      mode: 0o600,
    });
    await fs.mkdir(join(data, 'server-relay'), { mode: 0o700 });
    await fs.writeFile(join(data, 'server-relay', 'blacklist.txt'), 'none', {
      mode: 0o600,
    });

    const socket = join(root, 'docker.sock');
    const server = createServer();
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(socket, resolve);
    });
    t.after(() => new Promise((resolve) => server.close(resolve)));
    await fs.chmod(socket, 0o600);

    const output = run(
      'sh',
      [
        entrypoint,
        'sh',
        '-ec',
        `
    id -u
    id -g
    printf 'managed\\n' > "$DATA_DIR/business.txt"
    test ! -r "$SYSTEM_UPDATE_ROOT/state"
    test ! -w "$SYSTEM_UPDATE_ROOT/state"
    test ! -r "$TEST_STATE"
    if touch "$SYSTEM_UPDATE_ROOT/state/forbidden" 2>/dev/null; then exit 1; fi
    if mv "$SYSTEM_UPDATE_ROOT" "$SYSTEM_UPDATE_ROOT.hijack" 2>/dev/null; then exit 1; fi
    if touch "$SYSTEM_UPDATE_ROOT/maintenance.json" 2>/dev/null; then exit 1; fi
    test -z "\${GITHUB_TOKEN:-}"
  `,
      ],
      {
        ...env,
        DOCKER_SOCKET: socket,
        GITHUB_TOKEN: 'ghp_secret_must_not_reach_api',
        SYSTEM_UPDATE_IPC_DIR: join(root, 'ipc'),
        SYSTEM_UPDATE_SKIP_DAEMON: '1',
      },
    );
    assert.equal(output, '1000\n1000');
    const stat = await fs.stat(data);
    assert.equal(stat.uid, 1000);
    assert.equal(stat.gid, 1000);
    const isolatedState = await fs.stat(join(updateRoot, 'state'));
    assert.equal(isolatedState.uid, 0);
    assert.equal(isolatedState.mode & 0o777, 0o700);
    const hbbsKey = await fs.stat(join(data, 'server', 'id_ed25519'));
    assert.equal(hbbsKey.uid, 0);
    assert.equal(hbbsKey.gid, 0);
    const hbbrFile = await fs.stat(join(data, 'server-relay', 'blacklist.txt'));
    assert.equal(hbbrFile.uid, 0);
    assert.equal(hbbrFile.gid, 0);
    assert.equal((await fs.stat(state)).uid, 0);
  },
);

test(
  'explicit non-root invocation retains its configured identity',
  { skip: requiresRootLinux },
  async (t) => {
    const { env } = await fixture(t);
    const output = run(
      'su-exec',
      ['1234:1234', 'sh', entrypoint, 'id', '-u'],
      env,
    );
    assert.equal(output, '1234');
  },
);

test(
  'opt-in local management uses the mounted socket group without root or updater-state access',
  { skip: requiresRootLinux },
  async (t) => {
    const { root, env } = await fixture(t);
    const socket = join(root, 'docker.sock');
    const server = createServer();
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(socket, resolve);
    });
    t.after(() => new Promise((resolve) => server.close(resolve)));
    await fs.chown(socket, 0, 1234);
    await fs.chmod(socket, 0o660);
    const output = run(
      'sh',
      [
        entrypoint,
        'sh',
        '-ec',
        'id -u; id -g; test -w "$DOCKER_SOCKET"; test ! -r "$TEST_STATE"; test ! -w "$TEST_STATE"; test -x "$SYSTEM_UPDATE_IPC_DIR"',
      ],
      {
        ...env,
        SERVER_MANAGEMENT_LOCAL: '1',
        SYSTEM_UPDATE_IPC_DIR: join(root, 'ipc'),
        SYSTEM_UPDATE_SKIP_DAEMON: '1',
        DOCKER_SOCKET: socket,
      },
    );
    assert.equal(output, '1000\n1234');
  },
);

test(
  'opt-in local management fails before startup without a mounted socket',
  { skip: requiresRootLinux },
  async (t) => {
    const { root, env } = await fixture(t);
    const result = spawnSync('sh', [entrypoint, 'id', '-u'], {
      encoding: 'utf8',
      env: {
        ...env,
        SERVER_MANAGEMENT_LOCAL: '1',
        DOCKER_SOCKET: join(root, 'missing.sock'),
      },
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /requires a mounted Docker socket/);
  },
);

for (const mode of ['updater', 'docker-daemon', 'worker', 'recover']) {
  test(
    `${mode} command branch retains root`,
    { skip: requiresRootLinux },
    async (t) => {
      const { root, env } = await fixture(t);
      const output = run(
        'sh',
        [entrypoint, 'sh', '-c', 'id -u', `--system-update-mode=${mode}`],
        {
          ...env,
          SYSTEM_UPDATE_SOCKET: join(root, 'ipc/control.sock'),
          SYSTEM_UPDATE_MAINTENANCE_FILE: join(
            root,
            'maintenance/maintenance.json',
          ),
        },
      );
      assert.equal(output, '0');
    },
  );
}

test(
  'legacy compose-bootstrap.mjs passes through as root with umask 077 without touching DATA_DIR or spawning docker-daemon',
  { skip: requiresRootLinux },
  async (t) => {
    const { root, env } = await fixture(t);
    const probeScript = join(root, 'compose-bootstrap.mjs');
    await fs.writeFile(
      probeScript,
      'process.stdout.write(`${process.getuid()}:${process.umask().toString(8)}:${process.env.SYSTEM_UPDATE_SOCKET || ""}`);\n',
    );
    const result = spawnSync('sh', [entrypoint, 'node', probeScript], {
      encoding: 'utf8',
      env,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), '0:77:');
  },
);

test(
  'read-only legacy updater-ipc mount skips daemon instead of crashing backend startup',
  { skip: requiresRootLinux },
  async (t) => {
    const ipc = dirname(fileURLToPath(import.meta.url));
    let ipcWritable = true;
    try {
      await fs.access(ipc, fsConstants.W_OK);
    } catch {
      ipcWritable = false;
    }
    if (ipcWritable) {
      t.skip('requires read-only mounted deployment fixture');
      return;
    }
    const { root, env } = await fixture(t);
    const socket = join(root, 'docker.sock');
    const server = createServer();
    await new Promise((resolve) => server.listen(socket, resolve));
    t.after(() => server.close());
    const result = spawnSync('sh', [entrypoint, 'sh', '-c', 'id -u'], {
      encoding: 'utf8',
      env: {
        ...env,
        DOCKER_SOCKET: socket,
        SYSTEM_UPDATE_IPC_DIR: ipc,
        SYSTEM_UPDATE_SKIP_DAEMON: '1',
      },
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), '1000');
    assert.match(
      result.stderr,
      /Skipping in-container updater daemon: .* is read-only/,
    );
  },
);

test(
  'pre-existing shared maintenance parent directory keeps its permissions and root-equivalent DATA_DIR is skipped',
  { skip: requiresRootLinux },
  async (t) => {
    const { root, env } = await fixture(t);
    const socket = join(root, 'docker.sock');
    const server = createServer();
    await new Promise((resolve) => server.listen(socket, resolve));
    t.after(() => server.close());
    const sharedParent = join(root, 'shared-tmp');
    await fs.mkdir(sharedParent, { mode: 0o1777 });
    await fs.chmod(sharedParent, 0o1777);
    const rootStatBefore = await fs.stat('/');
    const output = run('sh', [entrypoint, 'sh', '-c', 'id -u'], {
      ...env,
      DATA_DIR: '/./',
      DOCKER_SOCKET: socket,
      SYSTEM_UPDATE_MAINTENANCE_FILE: join(sharedParent, 'maintenance.json'),
      SYSTEM_UPDATE_SKIP_DAEMON: '1',
    });
    assert.equal(output, '1000');
    assert.equal((await fs.stat(sharedParent)).mode & 0o7777, 0o1777);
    assert.equal((await fs.stat('/')).uid, rootStatBefore.uid);

    // Non-sticky world-writable parent must be rejected without changing its mode.
    const unsafeParent = join(root, 'unsafe-777');
    await fs.mkdir(unsafeParent, { mode: 0o777 });
    await fs.chmod(unsafeParent, 0o777);
    const unsafeResult = spawnSync('sh', [entrypoint, 'sh', '-c', 'id -u'], {
      encoding: 'utf8',
      env: {
        ...env,
        DOCKER_SOCKET: socket,
        SYSTEM_UPDATE_MAINTENANCE_FILE: join(unsafeParent, 'maintenance.json'),
        SYSTEM_UPDATE_SKIP_DAEMON: '1',
      },
    });
    assert.equal(unsafeResult.status, 0, unsafeResult.stderr);
    assert.equal(unsafeResult.stdout.trim(), '1000');
    assert.match(
      unsafeResult.stderr,
      /must be a root-owned, traversable protected or sticky directory/,
    );
    assert.equal((await fs.stat(unsafeParent)).mode & 0o7777, 0o777);

    // Root-owned 0700 parent (not traversable by UID 1000) must also be rejected without chmod.
    const privateParent = join(root, 'private-700');
    await fs.mkdir(privateParent, { mode: 0o700 });
    await fs.chmod(privateParent, 0o700);
    const privateResult = spawnSync('sh', [entrypoint, 'sh', '-c', 'id -u'], {
      encoding: 'utf8',
      env: {
        ...env,
        DOCKER_SOCKET: socket,
        SYSTEM_UPDATE_MAINTENANCE_FILE: join(privateParent, 'maintenance.json'),
        SYSTEM_UPDATE_SKIP_DAEMON: '1',
      },
    });
    assert.equal(privateResult.status, 0, privateResult.stderr);
    assert.match(
      privateResult.stderr,
      /must be a root-owned, traversable protected or sticky directory/,
    );
    assert.equal((await fs.stat(privateParent)).mode & 0o7777, 0o700);

    // Existing maintenance fence file is still exported even when Docker socket is absent.
    const fencedRoot = join(root, 'fenced-updater');
    await fs.mkdir(fencedRoot, { mode: 0o755 });
    const fencedFile = join(fencedRoot, 'maintenance.json');
    await fs.writeFile(fencedFile, '{"active":true,"allowStart":false}\n', {
      mode: 0o644,
    });
    const envWithoutMaint = { ...env };
    delete envWithoutMaint.SYSTEM_UPDATE_MAINTENANCE_FILE;
    const exportedMaint = run(
      'sh',
      [entrypoint, 'sh', '-c', 'printf %s "$SYSTEM_UPDATE_MAINTENANCE_FILE"'],
      {
        ...envWithoutMaint,
        SYSTEM_UPDATE_ROOT: fencedRoot,
        DOCKER_SOCKET: join(root, 'missing.sock'),
      },
    );
    assert.equal(exportedMaint, fencedFile);
  },
);

test(
  'reversed --job-id and --system-update-mode=recover flags retain root',
  { skip: requiresRootLinux },
  async (t) => {
    const { env } = await fixture(t);
    const output = run(
      'sh',
      [entrypoint, 'sh', '-c', 'id -u', '--job-id=test', '--system-update-mode=recover'],
      env,
    );
    assert.equal(output, '0');
  },
);

test(
  'unwritable updater root gracefully skips optional daemon instead of crashing API startup',
  { skip: requiresRootLinux },
  async (t) => {
    const { root, env } = await fixture(t);
    const socket = join(root, 'docker.sock');
    const server = createServer();
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(socket, resolve);
    });
    t.after(() => new Promise((resolve) => server.close(resolve)));
    await fs.chmod(socket, 0o600);

    // A regular file at SYSTEM_UPDATE_ROOT blocks mkdir -p "$state_dir", simulating read-only/unpreparable storage.
    const blockedRoot = join(root, 'blocked-updater-root');
    await fs.writeFile(blockedRoot, 'not-a-directory');
    const result = spawnSync(
      'sh',
      [entrypoint, 'sh', '-c', 'printf "%s:%s" "$(id -u)" "${SYSTEM_UPDATE_SOCKET:-}"'],
      {
        encoding: 'utf8',
        env: {
          ...env,
          DOCKER_SOCKET: socket,
          SYSTEM_UPDATE_ROOT: blockedRoot,
          SYSTEM_UPDATE_SKIP_DAEMON: '1',
        },
      },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), '1000:');
    assert.match(result.stderr, /unable to prepare root-owned updater state/);

    // Pre-existing sticky SYSTEM_UPDATE_IPC_DIR (1777) must keep its 1777 mode intact.
    const stickyIpc = join(root, 'sticky-ipc');
    await fs.mkdir(stickyIpc, { mode: 0o1777 });
    await fs.chmod(stickyIpc, 0o1777);
    const stickyResult = spawnSync(
      'sh',
      [entrypoint, 'sh', '-c', 'printf "%s:%s" "$(id -u)" "${SYSTEM_UPDATE_SOCKET:-}"'],
      {
        encoding: 'utf8',
        env: {
          ...env,
          DOCKER_SOCKET: socket,
          SYSTEM_UPDATE_IPC_DIR: stickyIpc,
          SYSTEM_UPDATE_SKIP_DAEMON: '1',
        },
      },
    );
    assert.equal(stickyResult.status, 0, stickyResult.stderr);
    assert.equal(stickyResult.stdout.trim(), `1000:${join(stickyIpc, 'control.sock')}`);
    assert.equal((await fs.stat(stickyIpc)).mode & 0o7777, 0o1777);

    // Symlinked SYSTEM_UPDATE_IPC_DIR must be rejected without mutating its target.
    const symlinkTarget = join(root, 'symlink-target');
    await fs.mkdir(symlinkTarget, { mode: 0o700 });
    await fs.chmod(symlinkTarget, 0o700);
    const symlinkIpc = join(root, 'symlink-ipc');
    await fs.symlink(symlinkTarget, symlinkIpc);
    const symlinkResult = spawnSync(
      'sh',
      [entrypoint, 'sh', '-c', 'printf "%s:%s" "$(id -u)" "${SYSTEM_UPDATE_SOCKET:-}"'],
      {
        encoding: 'utf8',
        env: {
          ...env,
          DOCKER_SOCKET: socket,
          SYSTEM_UPDATE_IPC_DIR: symlinkIpc,
          SYSTEM_UPDATE_SKIP_DAEMON: '1',
        },
      },
    );
    assert.equal(symlinkResult.status, 0, symlinkResult.stderr);
    assert.equal(symlinkResult.stdout.trim(), '1000:');
    assert.match(
      symlinkResult.stderr,
      /must be a root-owned, traversable protected or sticky directory/,
    );
    assert.equal((await fs.stat(symlinkTarget)).mode & 0o7777, 0o700);
  },
);
