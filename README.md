<h1 align="center">
  <br>
  <a href="https://github.com/databk/rustdesk-console"><img src="https://raw.githubusercontent.com/rustdesk/rustdesk/master/res/logo.svg" alt="RustDesk Console" width="128" /></a>
  <br>
  RustDesk Console
  <br>
</h1>
<div align="center">

**Enterprise-grade management platform for the RustDesk ecosystem**

[![License](https://img.shields.io/badge/License-AGPL%20v3-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D20-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![NestJS](https://img.shields.io/badge/NestJS-11-E0234E?logo=nestjs&logoColor=white)](https://nestjs.com/)
[![Docker Pulls](https://img.shields.io/docker/pulls/databk/rustdesk-console.svg?logo=docker&logoColor=white)](https://hub.docker.com/r/databk/rustdesk-console)

**English** · [简体中文](README.zh-CN.md)

[Discord](https://discord.gg/vrQSJfqpwD) · [Frontend Project](https://github.com/databk/rustdesk-console-web)

</div>

---

## ✨ Highlights

<table>
<tr>
<td width="50%">

### 🔐 Authentication & Security
JWT tokens · TOTP 2FA · OIDC SSO · Passkey · Email verification · Rate limiting

</td>
<td width="50%">

### 📱 Device Management
Grouping · Status tracking · Strategy assignment · Batch operations · Force disconnect

</td>
</tr>
<tr>
<td width="50%">

### 📋 Address Book
Personal & shared books · Tag organization · Peer management · Access rules

</td>
<td width="50%">

### 🎯 Strategy Configuration
Device / user / group assignment · Priority resolution · Heartbeat delivery

</td>
</tr>
<tr>
<td width="50%">

### 📊 Dashboard & Analytics
Overview statistics · Trend analysis · Real-time monitoring · Multi-metric support

</td>
<td width="50%">

### 🔍 Audit & Compliance
Connection · File transfer · Security alarm · Console operation logging

</td>
</tr>
</table>

## 🖼️ Screenshots

<table>
<tr>
<td><img src="docs/images/Dashboard.png" alt="Dashboard" /></td>
<td><img src="docs/images/Devices.png" alt="Device Management" /></td>
</tr>
<tr>
<td><img src="docs/images/Personal Adress Book.png" alt="Address Book" /></td>
<td><img src="docs/images/File Transfer Logs.png" alt="File Transfer Audit" /></td>
</tr>
</table>

## 🚀 Quick Start

> **Administrator account**: username `databk`. Standard installations use the configured or generated `ADMIN_PASSWORD`. Existing accounts retain their credentials. Manual installations without `ADMIN_PASSWORD` use the default `databk`; change it before production.

### Docker (Recommended)

Download [`docker-compose.yml`](docker-compose.yml) and [`.env.example`](.env.example) into a directory on the Linux Docker host. Create a protected configuration file:

```bash
cp .env.example .env
chmod 600 .env
```

In `.env`, set a unique `JWT_SECRET` and your initial `ADMIN_PASSWORD`. Then start the deployment:

```bash
docker compose up -d
```

The frontend is accessible at `http://localhost:21114`. By default, only the backend and web containers start — neither mounts `/var/run/docker.sock` — keeping version checks and release notes active while you update manually with `docker compose pull && docker compose up -d`. To enable WebUI one-click updates via the dedicated `updater` container (which mounts `/var/run/docker.sock`), set `COMPOSE_PROFILES=updater` in `.env` (or `COMPOSE_PROFILES=server,updater` to also run the RustDesk server `hbbs`/`hbbr`); see [Managed system updates](docs/system-update.md) and [Server management](docs/server-management.md). Startup never initiates an upgrade.

> **Upgrading from a legacy `1.12.x` 3-container Compose setup:** Existing deployments do not need to modify `docker-compose.yml`. If you choose to switch to the new template, remove any leftover `docker-compose.override.yml` following [the migration steps](docs/system-update.md#existing-3-container-compose-installations-112x); otherwise Compose will continue loading the old pinned image digests and `docker compose pull && up -d` will not upgrade.

See [Managed system updates](docs/system-update.md) for SQLite/MySQL prerequisites, security boundaries, `:latest` cache/retention rules (`SYSTEM_UPDATE_BACKUP_RETENTION`, default `3` on new `updater`-profile installs), supported installations and recovery. The backend API runs as UID/GID 1000 and never mounts `/var/run/docker.sock`.

Log verbosity is controlled with `LOG_LEVEL` (default `log`); see [Logging](docs/logging.md).

Images are published to Docker Hub (`databk/rustdesk-console`), GitHub Container Registry (`ghcr.io/databk/rustdesk-console`), and Alibaba Cloud ACR (`crpi-8wc5qc1w5xy96oh3.cn-hangzhou.personal.cr.aliyuncs.com/databk/rustdesk-console`) for `linux/amd64` and `linux/arm64`. To use an alternative registry, replace `databk/rustdesk-console` with the desired mirror address.

<details>
<summary>📋 Docker CLI (without Compose)</summary>

This manual layout uses the original version check and manual update process. Use the standard Compose deployment above for managed system updates.

```bash
docker network create rustdesk-net

docker run -d \
  --name rustdesk-console \
  --network rustdesk-net \
  -e JWT_SECRET=your-super-secret-key \
  -v ./data:/data \
  databk/rustdesk-console:latest

docker run -d \
  --name rustdesk-console-web \
  --network rustdesk-net \
  -p 21114:80 \
  -e BACKEND_URL=http://rustdesk-console:3000 \
  databk/rustdesk-console-web:latest
```

</details>

### Pre-built Binaries

Each release ships complete Single Executable Application (SEA) archives for Linux (x64/arm64), Windows (x64), and macOS (x64/arm64). Download the archive matching your CPU and, on Linux, libc from the [Releases page](https://github.com/databk/rustdesk-console/releases), and verify its published SHA-256. Preserve the full extracted directory, including native modules and templates; no separate Node.js runtime is required.

For a fresh standard Linux installation booted with systemd, run `sudo ./deployment/install-linux.sh` from the extracted backend bundle. It installs the backend, frontend, required tools and updater service together. Initial credentials are kept in the protected `/etc/rustdesk-console/backend.env` file. See [the installation and recovery guide](docs/system-update.md#standard-linux-installation) for configuration.

Direct executable launches, source deployments and Windows/macOS installations retain manual updates.
For a manual launch, run `./rustdesk-console migrate` before starting the executable. Back up an existing database before upgrading; see [database migrations](docs/database-migrations.md).

<details>
<summary>🔧 Build from Source</summary>

```bash
git clone https://github.com/databk/rustdesk-console.git
cd rustdesk-console
npm install
cp .env.example .env
# Edit .env with your configuration
npm run build
node dist/main.js migrate
npm run start:prod
```

**Requirements**: Node.js ≥ 20.0.0, npm ≥ 9.0.0

</details>

### OpenWrt native packages

[OpenWrt build and installation instructions](openwrt/README.md) cover APK
packages with procd, UCI and LuCI integration. OpenWrt 25.12.6 x86_64 has been
validated on a running router VM; aarch64_generic has passed QEMU tests but
still needs physical-device validation. Packages currently require a local SDK
build; automated release publishing and IPK support are not included yet.

## 🖥️ Integrated hbbs / hbbr management

See [Server management](docs/server-management.md) for the authenticated server APIs, hub-and-spoke server topology, server permissions, the Compose server profile and CI validation.

## 🛠️ Tech Stack

`NestJS 11` · `TypeScript` · `TypeORM 0.3` · `SQLite` · `JWT` · `Passport.js` · `bcryptjs` · `otplib` · `Nodemailer` · `sharp` · `openid-client`

## 🤝 Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for development setup, coding conventions, and contribution guidelines.

---

<p align="center">
  <strong>Built with ❤️ using NestJS | Data Block</strong>
</p>
