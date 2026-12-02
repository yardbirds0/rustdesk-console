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
  hasDynamicPublishedPorts,
  parseOfficialImage,
  type PlatformDigestResolver,
  replacementConfig,
  targetImageReference,
  usesLatestTag,
  validateContainerApiCompatibility,
} from './docker-engine';
import {
  type DiscoveredDockerContext,
  discoverDockerInstallation,
} from './docker-discovery';
import {
  buildCommittedInstallation,
  type CreateIntentEntry,
  findDockerSocketMount,
  type ManagedRole,
  type OverrideBackup,
  parseEnvList,
  type PreparedImageEntry,
  readOptionalJson,
  resolveVerifiedDigestRef,
  restoreManagedOverride,
  restoreTagMutations,
  syncLatestTags,
  syncManagedOverride,
  type TagMutation,
} from './docker-state';
import {
  validateBusinessStorageAndFences,
  validateCrossContainerReferences,
} from './docker-mounts';
import {
  collectLatestTagTargets,
  detectSelfContainerId,
  detectUnsupportedOrchestrator,
  INSTALLATION_LABEL,
  isContainerRunning,
  MANAGED_ROLE_LABEL,
  resolvePeerHttpOrigin,
  TRACKS_LATEST_LABEL,
  UPDATE_PLAN_LABEL,
  validateDeploymentDefinitionSync,
} from './docker-topology';
import {
  cleanupFinishedDockerWorkers,
  disarmDockerWorkerRestart,
  isDockerWorkerAlive,
  startDockerWorker,
} from './docker-worker';

export {
  cleanupFinishedDockerWorkers,
  disarmDockerWorkerRestart,
  discoverDockerInstallation,
  findDockerSocketMount,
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

  private assertMutationAllowed(): void {
    if (this.discoveryBlockers.length > 0) {
      assert(
        false,
        this.discoveryBlockers[0].code,
        this.discoveryBlockers[0].message,
      );
    }
    assert(
      this.settings.updaterName && this.settings.updaterId,
      'DOCKER_LAYOUT_UNSUPPORTED',
      'Automatic Docker updates require a verified dedicated updater container.',
    );
  }

  private managedRoles(): ManagedRole[] {
    return ['backend', 'web', 'updater'];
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

  private async claimUncertainCreatedContainer(params: {
    role: ManagedRole;
    planId: string;
    liveName: string;
    origDocker?: NonNullable<Installation['docker']>;
    createdIds: Partial<Record<ManagedRole, string>>;
    candidate?: DockerContainer | null;
  }): Promise<string | undefined> {
    const { role, planId, liveName, origDocker, createdIds, candidate } =
      params;
    const intents = await readOptionalJson<
      Partial<Record<ManagedRole, CreateIntentEntry>>
    >(this.planStatePath('docker-create-intent', planId), {});
    const intent = intents[role];
    if (
      !intent ||
      intent.installationId !== this.installation.installationId ||
      intent.planId !== planId ||
      intent.role !== role ||
      intent.liveName !== liveName
    ) {
      return undefined;
    }
    const recordedOrigId = this.roleRecordedIds(
      role,
      origDocker ?? this.settings,
    ).id;
    if (recordedOrigId && intent.originalId !== recordedOrigId) {
      return undefined;
    }
    const previous = await this.engine.find(intent.prevName);
    if (!previous || previous.Id !== intent.originalId) {
      return undefined;
    }
    const live = candidate ?? (await this.engine.find(liveName));
    if (!live || live.Id === previous.Id) {
      return undefined;
    }
    const labels = live.Config.Labels ?? {};
    if (
      labels[INSTALLATION_LABEL] !== intent.installationId ||
      labels[UPDATE_PLAN_LABEL] !== intent.planId ||
      labels[MANAGED_ROLE_LABEL] !== role ||
      live.Image !== intent.expectedImageId
    ) {
      return undefined;
    }
    createdIds[role] = live.Id;
    await atomicWrite(this.planStatePath('docker-created', planId), createdIds);
    return live.Id;
  }

  private async replaceManagedContainer(params: {
    role: ManagedRole;
    planId: string;
    imageComponent: Component;
    version: string;
    preparedImage: PreparedImageEntry;
    createdIds: Partial<Record<ManagedRole, string>>;
    stopBeforeRename?: boolean;
  }): Promise<string> {
    const {
      role,
      planId,
      imageComponent,
      version,
      preparedImage,
      createdIds,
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
    let nextImageRef = preparedImage.imageRef;
    if (!nextImageRef) {
      nextImageRef = targetImageReference(source, version);
      await this.engine.tagImage(verifiedImageId, source.repository, version);
    }

    let current = await this.engine.inspect(liveName);
    this.assertRecordedIdentity(role, current, 'CONFIGURATION_DRIFT');
    const apiVersion = await this.engine.apiVersion();
    const oldImage = await this.engine.image(current.Image);

    const stalePrev = await this.engine.find(prevName);
    if (stalePrev) {
      assert(
        stalePrev.Id === current.Id,
        'OWNERSHIP_UNCERTAIN',
        `The backup ${role} container name is already occupied by an unrelated container.`,
      );
    }
    // Persist creation intent (including original RestartPolicy and networks)
    // BEFORE mutating/renaming so response loss or a crash remains recoverable.
    const createIntents = await readOptionalJson<
      Partial<Record<ManagedRole, CreateIntentEntry>>
    >(this.planStatePath('docker-create-intent', planId), {});
    const originalRestartPolicy = current.HostConfig?.RestartPolicy
      ? structuredClone(current.HostConfig.RestartPolicy)
      : undefined;
    createIntents[role] = {
      installationId: this.installation.installationId,
      planId,
      role,
      liveName,
      prevName,
      originalId: current.Id,
      expectedImageId: verifiedImageId,
      ...(originalRestartPolicy ? { originalRestartPolicy } : {}),
      originalNetworks: structuredClone(
        current.NetworkSettings?.Networks ?? {},
      ),
    };
    await atomicWrite(
      this.planStatePath('docker-create-intent', planId),
      createIntents,
    );
    if (stopBeforeRename) {
      await this.engine.stop(current.Id);
      // Re-inspect after stop so endpoint-only static MACs (which remain set
      // on stopped containers while ephemeral MACs are cleared) are preserved
      // in both replacementConfig() and rollback originalNetworks.
      current = await this.engine.inspect(current.Id);
      createIntents[role].originalNetworks = structuredClone(
        current.NetworkSettings?.Networks ?? {},
      );
      await atomicWrite(
        this.planStatePath('docker-create-intent', planId),
        createIntents,
      );
    }
    const createSpec = replacementConfig(
      current,
      oldImage.Config ?? {},
      nextImage.Config ?? {},
      nextImageRef,
      {
        nextImageId: verifiedImageId,
        apiVersion,
        extraLabels: {
          [INSTALLATION_LABEL]: this.installation.installationId,
          [UPDATE_PLAN_LABEL]: planId,
          [MANAGED_ROLE_LABEL]: role,
          ...(!this.settings.overrideFile && this.tracksLatestTag(role)
            ? { [TRACKS_LATEST_LABEL]: source.repository }
            : {}),
        },
      },
    );
    // Disable automatic restart on the retained `-previous-` container so a
    // daemon or host reboot cannot revive `restart: always` containers alongside
    // the new deployment; rollback restores `originalRestartPolicy`.
    if (originalRestartPolicy?.Name && originalRestartPolicy.Name !== 'no') {
      await this.engine.updateRestartPolicy(current.Id, { Name: 'no' });
    }
    // Rename BEFORE detaching networks so `restoreDeployment` always finds `prevName`.
    await this.engine.rename(current.Id, prevName);
    await this.engine.detachNetworks(current);
    let createdId: string;
    try {
      createdId = await this.engine.create(liveName, createSpec);
    } catch (createError) {
      await this.claimUncertainCreatedContainer({
        role,
        planId,
        liveName,
        createdIds,
      }).catch(() => undefined);
      throw createError;
    }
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
    createdIds: Partial<Record<ManagedRole, string>>;
    startAfterRestore?: boolean;
  }): Promise<boolean> {
    const {
      role,
      liveName,
      planId,
      origDocker,
      createdIds,
      startAfterRestore = false,
    } = params;
    const prevName = `${liveName}-previous-${planId.slice(0, 12)}`;
    const recorded = origDocker ? this.roleRecordedIds(role, origDocker) : {};
    const intents = await readOptionalJson<
      Partial<Record<ManagedRole, CreateIntentEntry>>
    >(this.planStatePath('docker-create-intent', planId), {});
    const intent = intents[role];
    const restoreRestartPolicyIfNeeded = async (
      containerId: string,
    ): Promise<void> => {
      if (
        intent?.originalRestartPolicy?.Name &&
        intent.originalRestartPolicy.Name !== 'no'
      ) {
        await this.engine.updateRestartPolicy(
          containerId,
          intent.originalRestartPolicy,
        );
      }
    };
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
        let verifiedCreatedId = createdIds[role];
        if (verifiedCreatedId !== current.Id) {
          verifiedCreatedId = await this.claimUncertainCreatedContainer({
            role,
            planId,
            liveName,
            origDocker,
            createdIds,
            candidate: current,
          });
        }
        assert(
          verifiedCreatedId === current.Id,
          'OWNERSHIP_UNCERTAIN',
          `The live ${role} container was not created by this update job and will not be removed.`,
        );
        await this.engine.stop(current.Id).catch(() => undefined);
        await this.engine.remove(current.Id);
      }
      await this.engine.rename(previous.Id, liveName);
      await restoreRestartPolicyIfNeeded(previous.Id);
      await this.engine.restoreNetworks(
        previous,
        recorded.networks ??
          intent?.originalNetworks ??
          previous.NetworkSettings?.Networks,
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
    await restoreRestartPolicyIfNeeded(current.Id);
    await this.engine.restoreNetworks(
      current,
      recorded.networks ??
        intent?.originalNetworks ??
        current.NetworkSettings?.Networks,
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
    this.assertMutationAllowed();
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
      this.assertMutationAllowed();
      const apiVersion = await this.engine.apiVersion();
      const inspected: Partial<Record<ManagedRole, DockerContainer>> = {};
      for (const role of this.managedRoles()) {
        const container = await this.engine.inspect(
          this.roleContainerName(role),
        );
        inspected[role] = container;
        const apiIncompat = validateContainerApiCompatibility(
          container,
          apiVersion,
        );
        assert(
          !apiIncompat,
          'DOCKER_API_FEATURE_UNSUPPORTED',
          `The ${role} container configuration is incompatible with the host Docker daemon: ${apiIncompat}`,
        );
        const orchestrator = detectUnsupportedOrchestrator(container);
        assert(
          !orchestrator,
          'DEPLOYMENT_ORCHESTRATOR_UNSUPPORTED',
          `Automatic updates are not supported for ${orchestrator}-managed containers; update through your orchestrator instead.`,
        );
        assert(
          container.HostConfig?.AutoRemove !== true,
          'DEPLOYMENT_AUTOREMOVE_UNSUPPORTED',
          `The ${role} container has AutoRemove (--rm) enabled and cannot be stopped or rolled back safely. Recreate it without --rm before updating.`,
        );
        assert(
          !hasDynamicPublishedPorts(container),
          'DEPLOYMENT_DYNAMIC_PORTS_UNSUPPORTED',
          `The ${role} container uses dynamically allocated host ports. Switch to fixed host port bindings before using automatic updates.`,
        );
        assert(
          isContainerRunning(container),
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
      if (inspected.updater && inspected.backend) {
        const backendSource = parseOfficialImage(
          inspected.backend.Config.Image ?? '',
          'backend',
        );
        const updaterSource = parseOfficialImage(
          inspected.updater.Config.Image ?? '',
          'backend',
        );
        if (
          backendSource &&
          updaterSource &&
          backendSource.repository !== updaterSource.repository
        ) {
          syncBlockers.push({
            code: 'DEPLOYMENT_REGISTRY_MISMATCH',
            message: `The updater and rustdesk-console containers use different official image repositories (${updaterSource.repository} vs ${backendSource.repository}). Align both containers to the same official registry before updating.`,
          });
        }
      }
      if (inspected.updater) {
        const updaterEnv = parseEnvList(inspected.updater.Config.Env);
        const rawUpdaterSocket = updaterEnv.SYSTEM_UPDATE_SOCKET;
        validateBusinessStorageAndFences({
          control: inspected.updater,
          backend: inspected.backend ?? null,
          web: inspected.web ?? null,
          paths: {
            socketPath: this.settings.socketPath,
            dataDir: this.installation.dataDir,
            stateDir: this.installation.stateDir,
            ipcDir: this.installation.ipcDir,
            socketFile:
              rawUpdaterSocket && !rawUpdaterSocket.startsWith('\\\\.\\pipe\\')
                ? rawUpdaterSocket
                : join(this.installation.ipcDir, 'control.sock'),
            maintenanceFile: this.installation.maintenanceFile,
          },
          discoveryBlockers: syncBlockers,
        });
        await validateDeploymentDefinitionSync({
          engine: this.engine,
          installation: this.installation,
          control: inspected.updater,
          backend: inspected.backend ?? null,
          web: inspected.web ?? null,
          discoveryBlockers: syncBlockers,
        });
        await validateCrossContainerReferences({
          engine: this.engine,
          control: inspected.updater,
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
    this.assertMutationAllowed();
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
    this.assertMutationAllowed();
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
    for (const role of ['web', 'backend', 'updater'] as const) {
      const existing = await this.engine.find(this.roleContainerName(role));
      if (!existing) continue;
      assert(
        existing.HostConfig?.AutoRemove !== true,
        'DEPLOYMENT_AUTOREMOVE_UNSUPPORTED',
        `The ${role} container has AutoRemove (--rm) enabled and will not be stopped automatically.`,
      );
      const allowedIds = new Set<string>(
        [this.roleRecordedIds(role).id, createdIds[role]].filter(
          (id): id is string => Boolean(id),
        ),
      );
      if (activeJob && !allowedIds.has(existing.Id)) {
        const claimed = await this.claimUncertainCreatedContainer({
          role,
          planId: activeJob.plan.view.planId,
          liveName: this.roleContainerName(role),
          origDocker: activeJob.originalInstallation.docker,
          createdIds,
          candidate: existing,
        });
        if (claimed) allowedIds.add(claimed);
      }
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

    for (const existing of inspected) {
      await this.engine.stop(existing.Id);
    }
  }

  private async resolvePreparedImage(
    component: Component,
    version: string,
    prepared: Partial<Record<Component, PreparedImageEntry>>,
  ): Promise<PreparedImageEntry> {
    const entry = prepared[component];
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
    this.assertMutationAllowed();
    const prepared = await readOptionalJson<
      Partial<Record<Component, PreparedImageEntry>>
    >(this.planStatePath('docker-prepared', plan.view.planId), {});
    const createdIds = await readOptionalJson<
      Partial<Record<ManagedRole, string>>
    >(this.planStatePath('docker-created', plan.view.planId), {});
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
      });
    }
  }

  async startApplications(): Promise<void> {
    this.assertMutationAllowed();
    await this.engine.start(this.settings.backendName);
    await this.engine.start(this.settings.webName);
  }

  async verify(plan: PersistedPlan, restored = false): Promise<void> {
    const targets = restored ? this.installation.current : plan.targets;
    let backend = await this.engine.inspect(this.settings.backendName);
    let web = await this.engine.inspect(this.settings.webName);
    for (let attempt = 0; attempt < 10; attempt++) {
      if (isContainerRunning(backend) && isContainerRunning(web)) break;
      await new Promise((r) => setTimeout(r, 1_000));
      backend = await this.engine.inspect(this.settings.backendName);
      web = await this.engine.inspect(this.settings.webName);
    }
    assert(
      isContainerRunning(backend) && isContainerRunning(web),
      'DEPLOYMENT_CONTAINER_STOPPED',
      'Updated containers failed to stay running.',
    );

    if (!restored) {
      const prepared = await readOptionalJson<
        Partial<Record<Component, PreparedImageEntry>>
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
      if (foundSelf && isContainerRunning(foundSelf)) observer = foundSelf;
    } catch {
      observer = backend;
    }

    const liveInstallation: Installation = {
      ...this.installation,
      backendHealthUrl: `${resolvePeerHttpOrigin(observer, backend, 3000)}/api/system-update/health`,
      webHealthUrl: `${resolvePeerHttpOrigin(observer, web, 80)}/system-update-health.json`,
    };
    let consecutiveStopped = 0;
    await verifyHealth(liveInstallation, targets, this.health, {
      checkLiveness: async (attempt) => {
        if (attempt < 2) return;
        const [liveBackend, liveWeb] = await Promise.all([
          this.engine.inspect(this.settings.backendName),
          this.engine.inspect(this.settings.webName),
        ]);
        if (isContainerRunning(liveBackend) && isContainerRunning(liveWeb)) {
          consecutiveStopped = 0;
          return;
        }
        consecutiveStopped += 1;
        assert(
          consecutiveStopped < 2,
          'DEPLOYMENT_CONTAINER_STOPPED',
          'Updated containers failed to stay running.',
        );
      },
    });
  }

  async updateHelper(plan: PersistedPlan): Promise<void> {
    this.assertMutationAllowed();
    const expected = plan.targets.backend;
    const backendUpdated = plan.view.components.some(
      (c) => c.component === 'backend' && c.action === 'update',
    );
    if (backendUpdated) {
      const backendSource = parseOfficialImage(
        this.roleConfiguredImage('backend'),
        'backend',
      );
      const updaterSource = parseOfficialImage(
        this.roleConfiguredImage('updater'),
        'backend',
      );
      assert(
        backendSource &&
          updaterSource &&
          backendSource.repository === updaterSource.repository,
        'DEPLOYMENT_REGISTRY_MISMATCH',
        'The updater and rustdesk-console containers must use the same official image repository.',
      );
      const prepared = await readOptionalJson<
        Partial<Record<Component, PreparedImageEntry>>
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
    this.assertMutationAllowed();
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
        createdIds,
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
        createdIds,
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
    this.assertMutationAllowed();
    // Keep `-previous-` rollback containers intact until `commit_decided` and
    // `status = 'succeeded'` are durably persisted; `cleanupFinishedDockerWorkers`
    // retires them safely once the job reaches terminal `succeeded`.
    const backend = await this.engine.inspect(this.settings.backendName);
    const web = await this.engine.inspect(this.settings.webName);
    const updater = await this.engine.inspect(this.settings.updaterName!);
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
    this.assertMutationAllowed();
    await startDockerWorker({
      engine: this.engine,
      installation: this.installation,
      settings: this.settings,
      jobId,
    });
  }
}
