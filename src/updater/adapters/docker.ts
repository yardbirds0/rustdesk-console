import { join } from 'node:path';
import {
  Blocker,
  Component,
  DeploymentAdapter,
  Installation,
  InstalledComponent,
  JobRecord,
  PersistedPlan,
} from '../contracts';
import { assert, safeError } from '../errors';
import { atomicWrite, digest } from '../io';
import { UpdateStore } from '../store';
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
  DockerEndpoint,
  DockerEngine,
  parseOfficialImage,
  type PlatformDigestResolver,
  replacementConfig,
  targetImageReference,
  usesLatestTag,
} from './docker-engine';
import {
  type DiscoveredDockerContext,
  discoverDockerInstallation,
} from './docker-discovery';
import {
  buildCommittedInstallation,
  extractActivePorts,
  findDockerSocketMount,
  type ManagedRole,
  normalizePreparedEntry,
  type OverrideBackup,
  type PreparedImageEntry,
  type PreparedImageRecord,
  readOptionalJson,
  resolveVerifiedDigestRef,
  restoreManagedOverride,
  restoreTagMutations,
  type SavedPortsMap,
  syncLatestTags,
  syncManagedOverride,
  type TagMutation,
} from './docker-state';
import {
  collectLatestTagTargets,
  detectSelfContainerId,
  findPairedBackendContainer,
  findPairedWebContainer,
  resolvePeerHttpOrigin,
  validateDeploymentDefinitionSync,
} from './docker-topology';
import {
  cleanupFinishedDockerWorkers,
  isDockerWorkerAlive,
  startDockerWorker,
  verifyInContainerDaemon,
} from './docker-worker';

export {
  cleanupFinishedDockerWorkers,
  detectSelfContainerId,
  discoverDockerInstallation,
  findDockerSocketMount,
  findPairedBackendContainer,
  findPairedWebContainer,
  resolvePeerHttpOrigin,
};
export type { DiscoveredDockerContext };

export class DockerDeployment implements DeploymentAdapter {
  private readonly engine: DockerEngine;
  private readonly settings: NonNullable<Installation['docker']>;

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

  private managedRoles(): ManagedRole[] {
    return this.isThreeContainer()
      ? ['backend', 'web', 'updater']
      : ['backend', 'web'];
  }

  private roleContainerName(role: ManagedRole): string {
    return role === 'backend'
      ? this.settings.backendName
      : role === 'web'
        ? this.settings.webName
        : this.settings.updaterName!;
  }

  private roleConfiguredImage(role: ManagedRole): string {
    return role === 'backend'
      ? this.settings.backendImage
      : role === 'web'
        ? this.settings.webImage
        : (this.settings.updaterImage ?? this.settings.backendImage);
  }

  private roleRecordedIds(
    role: ManagedRole,
    source: NonNullable<Installation['docker']> = this.settings,
  ): {
    id?: string;
    imageId?: string;
    networks?: Record<string, DockerEndpoint>;
  } {
    if (role === 'backend') {
      return {
        id: source.backendId,
        imageId: source.backendImageId,
        networks: source.backendNetworks,
      };
    }
    if (role === 'web') {
      return {
        id: source.webId,
        imageId: source.webImageId,
        networks: source.webNetworks,
      };
    }
    return {
      id: source.updaterId,
      imageId: source.updaterImageId,
      networks: source.updaterNetworks,
    };
  }

  private tracksLatestTag(role: ManagedRole): boolean {
    if (role === 'backend') {
      return (
        this.settings.backendUsesLatest ??
        usesLatestTag(this.settings.backendImage)
      );
    }
    if (role === 'web') {
      return (
        this.settings.webUsesLatest ?? usesLatestTag(this.settings.webImage)
      );
    }
    return (
      this.settings.updaterUsesLatest ??
      usesLatestTag(this.settings.updaterImage ?? '')
    );
  }

  private planStatePath(prefix: string, planId: string): string {
    return join(
      this.installation.stateDir,
      `${prefix}-${planId.slice(0, 12)}.json`,
    );
  }

  private backupContainerName(role: ManagedRole, planId: string): string {
    return `${this.roleContainerName(role)}-previous-${planId.slice(0, 12)}`;
  }

  private assertRecordedIdentity(
    role: ManagedRole,
    container: DockerContainer,
    code: 'INSTALLATION_DRIFT' | 'CONFIGURATION_DRIFT',
  ): void {
    const { id, imageId } = this.roleRecordedIds(role);
    if (id) {
      assert(
        container.Id === id,
        code,
        `The ${role} container changed after discovery. Preview the update again.`,
      );
    }
    if (imageId) {
      assert(
        container.Image === imageId,
        code,
        `The ${role} container image changed after discovery. Preview the update again.`,
      );
    }
  }

  private async replaceManagedContainer(params: {
    role: ManagedRole;
    planId: string;
    imageComponent: Component;
    version: string;
    preparedImage: PreparedImageEntry;
    createdIds: Partial<Record<ManagedRole, string>>;
    savedPorts?: SavedPortsMap;
    stopBeforeRename?: boolean;
  }): Promise<string> {
    const {
      role,
      planId,
      imageComponent,
      version,
      preparedImage,
      createdIds,
      savedPorts,
      stopBeforeRename = false,
    } = params;
    const liveName = this.roleContainerName(role);
    const prevName = this.backupContainerName(role, planId);
    const source = parseOfficialImage(
      this.roleConfiguredImage(role),
      imageComponent,
    );
    assert(
      source,
      'UNTRUSTED_SOURCE',
      `Cannot switch an untrusted ${role} container image.`,
    );
    const verifiedImageId = preparedImage.imageId;
    const nextImage = await this.engine.image(verifiedImageId);
    // Prefer creating directly from the verified immutable repo digest saved by
    // `prepare()`. Fall back to tagging `<repo>:<version>` only when resuming an
    // older prepared record that stored only an image ID.
    let nextImageRef = preparedImage.imageRef;
    if (!nextImageRef) {
      nextImageRef = targetImageReference(source, version);
      await this.engine.tagImage(verifiedImageId, source.repository, version);
    }

    const current = await this.engine.inspect(liveName);
    this.assertRecordedIdentity(role, current, 'CONFIGURATION_DRIFT');
    if (stopBeforeRename) await this.engine.stop(current.Id);
    const oldImage = await this.engine
      .image(current.Image)
      .catch(() => ({ Id: current.Image, Config: {} }));
    const createSpec = replacementConfig(
      current,
      oldImage.Config ?? {},
      nextImage.Config ?? {},
      nextImageRef,
      savedPorts?.[current.Id],
    );

    const stalePrev = await this.engine.find(prevName);
    if (stalePrev) {
      assert(
        stalePrev.Id === current.Id,
        'OWNERSHIP_UNCERTAIN',
        `The backup ${role} container name is already occupied by an unrelated container.`,
      );
    }
    // Rename BEFORE detaching networks so `restoreDeployment` always finds `prevName`.
    await this.engine.rename(current.Id, prevName);
    await this.engine.detachNetworks(current);
    const createdId = await this.engine.create(liveName, createSpec);
    createdIds[role] = createdId;
    await atomicWrite(this.planStatePath('docker-created', planId), createdIds);
    const created = await this.engine.inspect(createdId);
    assert(
      created.Image === verifiedImageId,
      'IMAGE_IDENTITY_MISMATCH',
      `The created ${role} container did not match the verified target image.`,
    );
    return createdId;
  }

  private async restoreManagedContainer(params: {
    role: ManagedRole;
    liveName: string;
    planId: string;
    origDocker: NonNullable<Installation['docker']> | undefined;
    createdId: string | undefined;
    startAfterRestore?: boolean;
  }): Promise<boolean> {
    const {
      role,
      liveName,
      planId,
      origDocker,
      createdId,
      startAfterRestore = false,
    } = params;
    const prevName = `${liveName}-previous-${planId.slice(0, 12)}`;
    const recorded = origDocker ? this.roleRecordedIds(role, origDocker) : {};
    const previous = await this.engine.find(prevName);
    if (previous) {
      if (recorded.id) {
        assert(
          previous.Id === recorded.id,
          'OWNERSHIP_UNCERTAIN',
          `The backup ${role} container does not match the original container identity.`,
        );
      }
      const current = await this.engine.find(liveName);
      if (current) {
        assert(
          createdId === current.Id,
          'OWNERSHIP_UNCERTAIN',
          `The live ${role} container was not created by this update job and will not be removed.`,
        );
        await this.engine.stop(current.Id).catch(() => undefined);
        await this.engine.remove(current.Id);
      }
      await this.engine.rename(previous.Id, liveName);
      await this.engine.restoreNetworks(
        previous,
        recorded.networks ?? previous.NetworkSettings?.Networks,
      );
      if (startAfterRestore) await this.engine.start(previous.Id);
      return true;
    }

    const current = await this.engine.find(liveName);
    assert(
      current,
      'DOCKER_NOT_FOUND',
      `The original ${role} container is missing and cannot be restored automatically.`,
    );
    if (recorded.id) {
      assert(
        current.Id === recorded.id,
        'OWNERSHIP_UNCERTAIN',
        `The live ${role} container does not match the original container identity.`,
      );
    }
    if (recorded.imageId) {
      assert(
        current.Image === recorded.imageId,
        'IMAGE_IDENTITY_MISMATCH',
        `Cannot restore previous data against a ${role} container running a different image.`,
      );
    }
    await this.engine.restoreNetworks(
      current,
      recorded.networks ?? current.NetworkSettings?.Networks,
    );
    if (startAfterRestore && !current.State.Running) {
      await this.engine.start(current.Id);
    }
    return false;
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
    const payload: Record<string, unknown> = {
      installationId: this.installation.installationId,
    };
    for (const role of this.managedRoles()) {
      const container = await this.engine.inspect(this.roleContainerName(role));
      this.assertRecordedIdentity(role, container, 'INSTALLATION_DRIFT');
      payload[role] = containerFingerprint(container);
    }
    return digest(canonical(payload));
  }

  async preflight(): Promise<Blocker[]> {
    if (this.discoveryBlockers.length > 0) {
      return [...this.discoveryBlockers];
    }
    try {
      const inspected: Partial<Record<ManagedRole, DockerContainer>> = {};
      for (const role of this.managedRoles()) {
        const container = await this.engine.inspect(
          this.roleContainerName(role),
        );
        inspected[role] = container;
        assert(
          container.State.Running,
          'DEPLOYMENT_CONTAINER_STOPPED',
          `The ${role} container must be running before starting an update.`,
        );
        const component: Component = role === 'web' ? 'web' : 'backend';
        assert(
          parseOfficialImage(container.Config.Image ?? '', component),
          'UNTRUSTED_SOURCE',
          'Only official Docker Hub, GHCR, and Alibaba Cloud ACR images can be updated automatically.',
        );
      }
      const syncBlockers: Blocker[] = [];
      const control = inspected.updater ?? inspected.backend;
      if (control) {
        await validateDeploymentDefinitionSync({
          engine: this.engine,
          installation: this.installation,
          control,
          backend: inspected.backend ?? null,
          web: inspected.web ?? null,
          discoveryBlockers: syncBlockers,
        });
      }
      return syncBlockers;
    } catch (error: unknown) {
      return [safeError(error).blocker()];
    }
  }

  async prepare(plan: PersistedPlan): Promise<void> {
    const prepared: Partial<Record<Component, PreparedImageEntry>> = {};
    for (const change of plan.view.components.filter(
      (item) => item.action === 'update',
    )) {
      const source = parseOfficialImage(
        this.roleConfiguredImage(change.component),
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
      prepared[change.component] = {
        imageId: pulled.Id,
        imageRef: resolveVerifiedDigestRef(pulled, source, target),
      };
    }
    if (Object.keys(prepared).length > 0) {
      await atomicWrite(
        this.planStatePath('docker-prepared', plan.view.planId),
        prepared,
      );
    }
    // Re-verify live container identities right after potentially long image pulls,
    // before the worker writes the maintenance fence or stops any container.
    for (const role of this.managedRoles()) {
      const live = await this.engine.inspect(this.roleContainerName(role));
      this.assertRecordedIdentity(role, live, 'CONFIGURATION_DRIFT');
    }
  }

  async stopApplications(): Promise<void> {
    const activeJob = await new UpdateStore(this.installation.stateDir)
      .current()
      .catch(() => null);
    const createdIds = activeJob
      ? await readOptionalJson<Partial<Record<ManagedRole, string>>>(
          this.planStatePath('docker-created', activeJob.plan.view.planId),
          {},
        )
      : {};
    const inspected: DockerContainer[] = [];
    const rolesToCheck: ManagedRole[] = this.isThreeContainer()
      ? ['web', 'backend', 'updater']
      : ['web', 'backend'];

    for (const role of rolesToCheck) {
      const existing = await this.engine.find(this.roleContainerName(role));
      if (!existing) continue;
      const allowedIds = new Set<string>(
        [this.roleRecordedIds(role).id, createdIds[role]].filter(
          (id): id is string => Boolean(id),
        ),
      );
      if (allowedIds.size > 0) {
        assert(
          allowedIds.has(existing.Id),
          'CONFIGURATION_DRIFT',
          role === 'updater'
            ? 'The updater container changed before shutdown and applications will not be stopped.'
            : `The ${role} container changed before shutdown and will not be stopped.`,
        );
      }
      if (role !== 'updater') inspected.push(existing);
    }

    const portsPath = join(this.installation.stateDir, 'docker-ports.json');
    const savedPorts = await readOptionalJson<SavedPortsMap>(portsPath, {});
    for (const existing of inspected) {
      const activePorts = extractActivePorts(existing);
      if (activePorts) {
        savedPorts[existing.Id] = activePorts;
        // Flush BEFORE stopping so a failure on the next container cannot lose dynamic ports.
        await atomicWrite(portsPath, savedPorts);
      }
      await this.engine.stop(existing.Id);
    }
  }

  private async resolvePreparedImage(
    component: Component,
    version: string,
    prepared: Partial<Record<Component, PreparedImageRecord>>,
  ): Promise<PreparedImageEntry> {
    const entry = normalizePreparedEntry(prepared[component]);
    if (entry) return entry;
    const source = parseOfficialImage(
      this.roleConfiguredImage(component),
      component,
    );
    assert(
      source,
      'UNTRUSTED_SOURCE',
      'Cannot switch an untrusted container image.',
    );
    const inspected = await this.engine.image(
      targetImageReference(source, version),
    );
    return { imageId: inspected.Id };
  }

  async switchApplications(plan: PersistedPlan): Promise<void> {
    const prepared = await readOptionalJson<
      Partial<Record<Component, PreparedImageRecord>>
    >(this.planStatePath('docker-prepared', plan.view.planId), {});
    const createdIds = await readOptionalJson<
      Partial<Record<ManagedRole, string>>
    >(this.planStatePath('docker-created', plan.view.planId), {});
    const savedPorts = await readOptionalJson<SavedPortsMap>(
      join(this.installation.stateDir, 'docker-ports.json'),
      {},
    );
    for (const change of plan.view.components.filter(
      (item) => item.action === 'update',
    )) {
      const target = plan.targets[change.component];
      const preparedImage = await this.resolvePreparedImage(
        change.component,
        target.version,
        prepared,
      );
      await this.replaceManagedContainer({
        role: change.component,
        planId: plan.view.planId,
        imageComponent: change.component,
        version: target.version,
        preparedImage,
        createdIds,
        savedPorts,
      });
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
      const prepared = await readOptionalJson<
        Partial<Record<Component, PreparedImageRecord>>
      >(this.planStatePath('docker-prepared', plan.view.planId), {});
      for (const change of plan.view.components.filter(
        (c) => c.action === 'update',
      )) {
        const container = change.component === 'backend' ? backend : web;
        const expected = await this.resolvePreparedImage(
          change.component,
          change.target,
          prepared,
        );
        assert(
          container.Image === expected.imageId,
          'IMAGE_IDENTITY_MISMATCH',
          'The running container does not match the verified target image.',
        );
      }
    }

    let observer = backend;
    try {
      const foundSelf = await this.engine.find(detectSelfContainerId());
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
    if (!this.isThreeContainer()) {
      await verifyInContainerDaemon({
        engine: this.engine,
        installation: this.installation,
        settings: this.settings,
        expected,
      });
      return;
    }
    const backendUpdated = plan.view.components.some(
      (c) => c.component === 'backend' && c.action === 'update',
    );
    if (backendUpdated) {
      const prepared = await readOptionalJson<
        Partial<Record<Component, PreparedImageRecord>>
      >(this.planStatePath('docker-prepared', plan.view.planId), {});
      const createdIds = await readOptionalJson<
        Partial<Record<ManagedRole, string>>
      >(this.planStatePath('docker-created', plan.view.planId), {});
      const preparedImage = await this.resolvePreparedImage(
        'backend',
        expected.version,
        prepared,
      );
      const createdId = await this.replaceManagedContainer({
        role: 'updater',
        planId: plan.view.planId,
        imageComponent: 'backend',
        version: expected.version,
        preparedImage,
        createdIds,
        stopBeforeRename: true,
      });
      await this.engine.start(createdId);
    }
    await this.helperVerifier(this.installation, expected);
  }

  async restoreDeployment(record: JobRecord): Promise<void> {
    const planId = record.plan.view.planId;
    const origDocker = record.originalInstallation.docker;
    const createdIds = await readOptionalJson<
      Partial<Record<ManagedRole, string>>
    >(this.planStatePath('docker-created', planId), {});
    const tagMutations = await readOptionalJson<TagMutation[]>(
      this.planStatePath('docker-tags', planId),
      [],
    );
    const overrideBackup = await readOptionalJson<OverrideBackup | null>(
      this.planStatePath('docker-override', planId),
      null,
    );

    await restoreTagMutations(this.engine, tagMutations);

    if (overrideBackup && origDocker?.overrideFile) {
      await restoreManagedOverride(origDocker.overrideFile, overrideBackup);
    }

    for (const component of ['web', 'backend'] as const) {
      await this.restoreManagedContainer({
        role: component,
        liveName: this.roleContainerName(component),
        planId,
        origDocker,
        createdId: createdIds[component],
      });
    }

    // Persist original installation metadata BEFORE restarting the restored
    // updater container so it boots with the rolled-back metadata immediately.
    await atomicWrite(
      join(this.installation.stateDir, 'installation.json'),
      record.originalInstallation,
    );

    if (origDocker?.updaterName) {
      const restoredFromBackup = await this.restoreManagedContainer({
        role: 'updater',
        liveName: origDocker.updaterName,
        planId,
        origDocker,
        createdId: createdIds.updater,
        startAfterRestore: true,
      });
      if (restoredFromBackup || Boolean(record.operations.helper)) {
        await this.helperVerifier(
          record.originalInstallation,
          record.originalInstallation.current.backend,
        );
      }
    }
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
    await syncLatestTags({
      engine: this.engine,
      mutationsPath: this.planStatePath('docker-tags', plan.view.planId),
      targets: collectLatestTagTargets({
        plan,
        backend,
        web,
        updater,
        tracksLatestTag: (role) => this.tracksLatestTag(role),
        configuredImage: (role) => this.roleConfiguredImage(role),
      }),
    });

    if (updater) {
      await syncManagedOverride({
        plan,
        settings: this.settings,
        overrideBackupPath: this.planStatePath(
          'docker-override',
          plan.view.planId,
        ),
        backend,
        web,
        updater,
      });
    }

    const next = buildCommittedInstallation({
      installation: this.installation,
      settings: this.settings,
      plan,
      backend,
      web,
      updater,
      tracksLatestTag: (role) => this.tracksLatestTag(role),
    });
    await atomicWrite(
      join(this.installation.stateDir, 'installation.json'),
      next,
    );
  }

  async workerAlive(jobId: string): Promise<boolean> {
    return isDockerWorkerAlive(
      this.engine,
      this.installation.installationId,
      jobId,
    );
  }

  async startWorker(jobId: string): Promise<void> {
    await startDockerWorker({
      engine: this.engine,
      installation: this.installation,
      settings: this.settings,
      jobId,
    });
  }
}
