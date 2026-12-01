import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { startLegacyCompatServer } from './compose-bootstrap.mjs';

function postUnix(socketPath, payload) {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { socketPath, method: 'POST', path: '/', timeout: 3000 },
      (res) => {
        let raw = '';
        res.on('data', (chunk) => {
          raw += chunk.toString('utf8');
        });
        res.on('end', () => {
          resolve({
            status: res.statusCode,
            body: JSON.parse(raw),
          });
        });
      },
    );
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.end(JSON.stringify(payload));
  });
}

test('legacy compose-bootstrap compatibility shim serves read-only health/current/job and degrades capabilities without mutating state', async (t) => {
  const root = await fs.mkdtemp(join(tmpdir(), 'console-legacy-compat-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const stateDir = join(root, 'updater-state');
  const jobsDir = join(stateDir, 'jobs');
  await fs.mkdir(jobsDir, { recursive: true });
  const installationId = randomUUID();
  const jobId = randomUUID();
  const installFile = join(stateDir, 'installation.json');
  await fs.writeFile(
    installFile,
    JSON.stringify({ installationId, stateDir }),
  );
  const jobView = {
    protocolVersion: 1,
    installationId,
    jobId,
    planId: randomUUID(),
    status: 'running',
    phase: 'updating_helper',
    components: [],
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:01.000Z',
    finishedAt: null,
    resultCode: null,
    safeMessage: 'Verifying helper.',
    recoveryGuidance: null,
  };
  await fs.writeFile(
    join(jobsDir, `${jobId}.json`),
    JSON.stringify({ view: jobView }),
  );
  const metaFile = join(root, 'release-metadata.json');
  const sourceCommit = 'a'.repeat(40);
  await fs.writeFile(
    metaFile,
    JSON.stringify({ version: '1.13.0', sourceCommit }),
  );

  const socketPath =
    process.platform === 'win32'
      ? `\\\\.\\pipe\\console-legacy-compat-${randomUUID()}`
      : join(root, 'control.sock');
  const server = await startLegacyCompatServer({
    socketPath,
    installationFile: installFile,
    metadataPath: metaFile,
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const health = await postUnix(socketPath, { operation: 'health', body: {} });
  assert.equal(health.status, 200);
  assert.deepEqual(health.body, {
    protocolVersion: 1,
    installationId,
    activeJobId: jobId,
    version: '1.13.0',
    sourceCommit,
    ready: true,
  });

  const current = await postUnix(socketPath, { operation: 'current', body: {} });
  assert.equal(current.status, 200);
  assert.equal(current.body.installationId, installationId);
  assert.equal(current.body.job.jobId, jobId);

  const job = await postUnix(socketPath, {
    operation: 'job',
    body: { id: jobId },
  });
  assert.equal(job.status, 200);
  assert.equal(job.body.phase, 'updating_helper');

  const capabilities = await postUnix(socketPath, {
    operation: 'capabilities',
    body: {},
  });
  assert.equal(capabilities.status, 200);
  assert.deepEqual(capabilities.body, {
    protocolVersion: 1,
    installationId,
    deployment: 'managed-compose',
    database: null,
    current: null,
    supported: false,
    ready: false,
    blockers: capabilities.body.blockers,
    activeJobId: jobId,
  });
  assert.equal(capabilities.body.blockers[0].code, 'COMPOSE_LAYOUT_UNSUPPORTED');

  const plan = await postUnix(socketPath, { operation: 'plans', body: {} });
  assert.equal(plan.status, 409);
  assert.equal(plan.body.code, 'COMPOSE_LAYOUT_UNSUPPORTED');
});
