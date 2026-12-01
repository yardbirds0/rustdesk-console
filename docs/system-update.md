# Managed system updates

Administrators use **Update system** to update the backend and web to one
compatible official stable release pair. Components already at their target
version remain unchanged. The updater resumes interrupted jobs and never
initiates an upgrade without an administrator request.

## Docker installations

Place `docker-compose.yml` and a protected `.env` in a directory on the Linux
Docker host, set unique `JWT_SECRET` and `ADMIN_PASSWORD` values, and run
`docker compose up -d`. No `CONSOLE_INSTALL_DIR`, `docker-compose.override.yml`,
or permanent third `updater` container is required — projects started with
`docker compose -f <file>`, Synology Container Manager, Portainer, FnOS, or
`docker run` work identically when `/var/run/docker.sock` is mounted on
`rustdesk-console`, a writable persistent directory or volume is mounted at
`DATA_DIR` (default `/data`), and a writable persistent volume is mounted at
`/var/lib/rustdesk-console-updater` (for example,
`updater-state:/var/lib/rustdesk-console-updater`, which is already configured
in the shipped `docker-compose.yml`).

When `/var/run/docker.sock` is **not** mounted, `rustdesk-console` runs without
the updater daemon, shows version checks and release notes normally, and uses
manual `docker compose pull && docker compose up -d` updates (which still
recreate affected containers when images change, as expected for manual Docker
Compose updates).

When `/var/run/docker.sock` **is** mounted:

1. `console-entrypoint` initializes a root-owned private directory at
   `/var/lib/rustdesk-console-updater/state` (`0700`, backed by the
   `updater-state` Docker volume mounted in `docker-compose.yml`) and
   starts an internal root control listener bound to
   `/run/rustdesk-console-updater/control.sock` (`0600`, owned by UID `1000`)
   before dropping the NestJS API process to UID `1000`.
2. When an administrator confirms an update, the control listener spawns a
   short-lived helper container (`rustdesk-console-update-<jobId>`) via the
   Docker Engine socket, inheriting the live `/data`, updater state volume, and
   Docker socket mounts.
3. Official images on Docker Hub (`databk/...`), GitHub Container Registry
   (`ghcr.io/databk/...`), and Alibaba Cloud ACR
   (`crpi-8wc5qc1w5xy96oh3.cn-hangzhou.personal.cr.aliyuncs.com/databk/...`)
   are supported automatically, pulling by verified SHA-256 digest from
   whichever official registry each running container uses.
4. During switching, the helper stops `web` and `backend`, backs up SQLite (via
   the bundled SQLite online backup API) or MySQL plus business files in
   `DATA_DIR` (leaving co-deployed `hbbs`/`hbbr` `data/server` and
   `data/server-relay` untouched), renames old containers to
   `<name>-previous-<planPrefix>`, creates replacement containers directly from
   the verified immutable repo digest while preserving user environment
   overrides, port bindings, mounts, Compose labels, and networks, verifies live
   health, static assets, and helper IPC, synchronizes local `:latest` tags on
   commit, and removes the backup and helper containers on completion (or rolls
   back containers, `:latest` tags, and data on failure).

Because the 2-container layout intentionally does not mount host Compose files
or orchestrator databases (such as Portainer or Synology Container Manager),
in-container automatic updates require both `rustdesk-console` and
`rustdesk-console-web` to track `:latest` as the sole deployment using that
official repository on the Docker host. Deployments that pin explicit version
tags or digests (for example, `:1.12.2` or `@sha256:...`) without a managed
Compose override file, or multiple Console stacks sharing the same official
repository on one host without per-project override files, are blocked in
preflight so a later `docker compose up -d` or Portainer redeploy cannot
silently downgrade back to the older definition. Update pinned tags/digests (or
stacks managed with external `--pull always` / GitOps workflows) directly in
your Compose or orchestrator configuration.

| Path                                             | Purpose                                                       |
| ------------------------------------------------ | ------------------------------------------------------------- |
| `data/`                                          | SQLite and business files, owned by application UID/GID 1000  |
| `/var/lib/rustdesk-console-updater/state/`       | Root-only (`0700`) plans, jobs, and recovery snapshots        |
| `/var/lib/rustdesk-console-updater/maintenance.json` | Root-owned persistent maintenance fence, read-only to UID 1000 |
| `/run/rustdesk-console-updater/control.sock`     | In-container tmpfs Unix socket (`0600`, UID `1000`)           |

Mounting `/var/run/docker.sock` grants host container control even without
`privileged: true`; protect `.env` and host mounts accordingly, or omit the
socket mount if you prefer manual image updates.

### Existing 3-container Compose installations (`1.12.x`)

Existing deployments using the older 3-container `docker-compose.yml`
(`rustdesk-console`, `rustdesk-console-web`, and `updater` with
`CONSOLE_INSTALL_DIR`) do **not** need to edit their Compose configuration to
keep using WebUI one-click updates:

- Upgrading from `1.12.x` completes with the original `1.12.x` worker while the
  new `updater` container provides handover compatibility on `control.sock`.
- Once the legacy upgrade reaches a terminal state, `updater` hands over to the
  unified Docker Engine updater daemon and continues managing future one-click
  updates for `rustdesk-console`, `rustdesk-console-web`, and `updater`, while
  keeping `docker-compose.override.yml` synchronized (and rolled back on
  failure) so subsequent `docker compose up -d` invocations do not downgrade.
- If a legacy `1.12.x` job is interrupted (including `running` or
  `recovery_required` states) before handover completes, the `updater` container
  stays in read-only standby; resume or recover that legacy job using the
  original `1.12.x` release image before handing over.
- If you later want to simplify down to the 2-container layout, **keep the
  exact running image version and registry unchanged during layout migration**
  (do not switch from GHCR/ACR digests to a potentially stale local Docker Hub
  `:latest` cache):
  1. First finish or recover any active or failed job in the 3-container layout
     (retaining its journal and backups until recovery completes) and confirm
     maintenance is clear.
  2. Record the currently running image references and exact image IDs for both
     components:
     ```bash
     docker inspect -f '{{.Name}} {{.Config.Image}} -> {{.Image}}' \
       rustdesk-console rustdesk-console-web
     ```
  3. Update `docker-compose.yml` to the 2-container layout (mount
     `/var/run/docker.sock` and `updater-state:/var/lib/rustdesk-console-updater`
     on `rustdesk-console`, remove the `updater` service and the `updater-ipc`
     mount from `rustdesk-console`, and remove `docker-compose.override.yml`),
     preserving the exact currently running images:
     - **To continue using WebUI one-click updates**: tag each currently running
       image ID onto `:latest` of its **same** official repository (for example,
       `ghcr.io/databk/...:latest` if `docker-compose.override.yml` ran GHCR)
       and set those exact `<same-repo>:latest` references in
       `docker-compose.yml`:
       ```bash
       docker tag "$(docker inspect -f '{{.Image}}' rustdesk-console)" <same-backend-repo>:latest
       docker tag "$(docker inspect -f '{{.Image}}' rustdesk-console-web)" <same-web-repo>:latest
       ```
     - **To stay on pinned digests (manual updates)**: copy the exact
       `<repo>@sha256:...` image digests from `docker-compose.override.yml` into
       `docker-compose.yml` (and omit `/var/run/docker.sock` if you manage
       updates manually).
  4. Recreate containers without pulling so Docker Compose cannot fetch or fall
     back to a different version or cached tag:
     ```bash
     docker compose up -d --pull never --remove-orphans
     ```
  5. Confirm `docker inspect -f '{{.Name}} {{.Image}}' rustdesk-console rustdesk-console-web`
     matches the exact image IDs recorded in step 2.

## Standard Linux installation

Download the complete official backend archive matching the host CPU and libc,
verify its SHA-256, extract it, and run `sudo ./deployment/install-linux.sh`.
Optional arguments are `--backend-tag`, `--web-tag` and `--config` with a protected
initial `KEY=value` file. Releases must be stable, complete and mutually compatible.

The installer requires a fresh Linux host layout booted with systemd. It prepares
Python, CA certificates, `flock`, and (when `DB_TYPE=mysql` or `mariadb`)
MySQL/MariaDB backup clients through `apt-get`, `dnf` or `apk`; verifies both
bundles; creates the application account; and installs backend, web, updater
and job services. SQLite backups use the bundled SQLite native backup API and do
not require the `sqlite3` CLI. Initial credentials remain in root-only
`/etc/rustdesk-console/backend.env`.

| Path                                                   | Purpose                                          |
| ------------------------------------------------------ | ------------------------------------------------ |
| `/opt/rustdesk-console/releases/{backend,web}/VERSION` | Complete immutable release bundles               |
| `/opt/rustdesk-console/current-{backend,web,updater}`  | Managed release links                            |
| `/etc/rustdesk-console/`                               | Protected configuration and installation record  |
| `/var/lib/rustdesk-console/`                           | Business data                                    |
| `/var/lib/rustdesk-console-updater/`                   | Private journal, backups and immutable job links |
| `/var/lib/rustdesk-console-maintenance/`               | Persistent maintenance fence                     |
| `/run/rustdesk-console-updater/`                       | Restricted updater socket                        |

Fixed units are `rustdesk-console-backend.service`, `rustdesk-console-web.service`,
`rustdesk-console-updater.service` and `rustdesk-console-update-job@.service`.
Business services run as `rustdesk-console`. Each job executes the old complete
backend release through an immutable per-job link and runs `self-test` on newly
extracted backend bundles before stopping live services. Direct executable/source
deployments and Windows/macOS use manual updates; see
[database migrations](database-migrations.md) for manual CLI migration commands.

## Data protection and recovery

SQLite uses a consistent database backup including committed WAL data and associated
business files. MySQL uses a logical backup of the application schema plus business
files. Set `DB_TYPE`, `DB_HOST`, `DB_PORT`, `DB_USERNAME`, `DB_PASSWORD` and
`DB_DATABASE` as appropriate, and explicitly confirm a dedicated schema with
`SYSTEM_UPDATE_MYSQL_EXCLUSIVE_SCHEMA=true`.

The MySQL account needs PROCESS visibility and restore/inspection rights on its
schema, but not global CREATE DATABASE or SUPER. The adapter accepts the application's
InnoDB base-table layout. External writers, unsafe objects, inadequate permissions,
mismatched clients or insufficient storage block execution. Passwords are passed
through protected option files, never command-line arguments.

Preparation downloads and validates targets before downtime. Maintenance blocks
public business requests and background writes. The old services finish pending
work and stop before backup. Target migrations and startup verification run behind
the fence. Failed switching restores the old release and matching data only before
a durable commit decision. After `commit_decided` or `restore_decided`, recovery
never replays an old snapshot over newly accepted writes.

An unprovable recovery (or a graceful host reboot that stops the Docker worker
while `rustdesk-console` is stopped during switching) remains in recovery mode
with maintenance active. On Linux, run `sudo rustdesk-console-recover JOB_UUID`;
on Docker (2-container layout), run the backend image with its `/data`, updater
state volume (`/var/lib/rustdesk-console-updater`), and Docker socket mounts plus
`-e SYSTEM_UPDATE_STATE_DIR=/var/lib/rustdesk-console-updater/state --system-update-mode=recover --job-id=JOB_UUID`
(for a 3-container compatibility deployment, mount `-v ${CONSOLE_INSTALL_DIR}:${CONSOLE_INSTALL_DIR}` and the Docker socket with `-e SYSTEM_UPDATE_STATE_DIR=${CONSOLE_INSTALL_DIR}/updater-state --system-update-mode=recover --job-id=JOB_UUID`; if the installation uses a custom Docker socket path instead of the default
`/var/run/docker.sock`, mount that socket at its in-container path or pass
`-e DOCKER_SOCKET=<in-container-socket-path>`).
Do not start another job, delete locks, clear maintenance or replace data to hide
an unresolved state.

## Storage and release requirements

The installer budgets block-rounded archive staging and final copies per filesystem,
with 64 MiB headroom. Native preparation validates all archive paths, rejects links
and checks expanded allocation before extraction, retaining 16 MiB release headroom.
Backup/restore capacity depends on database and business-file size. Later I/O errors
use the normal protected recovery path; estimates do not reserve space.

Current releases, backups and unresolved recovery materials are retained. This
version does not automatically prune them. Remove retained materials only after
confirming that no active or unresolved job needs them.

Maintainers supply a tested `peer_version_range` on release dispatch. Docker and
native bundles share a fixed version and source commit. `update-manifest.json` is
published only after all release artifacts are complete and verified. Both manifests
must declare mutual compatibility and matching update/maintenance protocols; a tag
alone cannot authorize an update.

Complete bundles contain build identity, native modules and templates. Linux glibc
SEA builds use the Node 24 Debian Bookworm baseline, rebuild sqlite3 there, and verify
native modules load. Packaging converts internal links to regular files because
installers reject archive links. Release qualification must exercise Docker/Linux
with SQLite/MySQL, recovery, helper replacement, reboot and post-decision writes;
unit tests or unpublished local fixtures do not prove official release execution.
