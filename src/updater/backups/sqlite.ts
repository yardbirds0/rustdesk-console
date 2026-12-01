import { promises as fs } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import sqlite3 from 'sqlite3';
import type {
  BackupAdapter,
  BackupContext,
  BackupSnapshot,
  Blocker,
} from '../contracts';
import { assert, safeError, UpdateError } from '../errors';
import { syncDirectory } from '../io';
import {
  assertContext,
  beginSnapshot,
  checkSpace,
  completeSnapshot,
  contextExcluded,
  copyFiles,
  durableCopy,
  noLinks,
  quarantineFile,
  readSnapshot,
  requireStopped,
  restoreFiles,
  scanFiles,
} from './storage';

interface NativeBackupHandle {
  failed?: boolean;
  step(
    pages: number,
    callback: (error: Error | null, completed?: boolean) => void,
  ): void;
  finish(callback: (error?: Error | null) => void): void;
}
type NativeBackupDatabase = sqlite3.Database & {
  backup(
    file: string,
    callback: (error: Error | null) => void,
  ): NativeBackupHandle;
};

export interface SqliteDriver {
  version(): Promise<string>;
  integrityCheck(file: string): Promise<string>;
  backup(sourceFile: string, destinationFile: string): Promise<void>;
}

function openReadonly(file: string): Promise<NativeBackupDatabase> {
  return new Promise((resolveOpen, rejectOpen) => {
    const db = new sqlite3.Database(file, sqlite3.OPEN_READONLY, (error) => {
      if (error) {
        rejectOpen(error);
        return;
      }
      db.configure('busyTimeout', 5000);
      resolveOpen(db as NativeBackupDatabase);
    });
  });
}

function closeDatabase(db: sqlite3.Database): Promise<void> {
  return new Promise((resolveClose, rejectClose) => {
    db.close((error) => (error ? rejectClose(error) : resolveClose()));
  });
}

export const nativeSqliteDriver: SqliteDriver = {
  version(): Promise<string> {
    return Promise.resolve(sqlite3.VERSION);
  },
  async integrityCheck(file: string): Promise<string> {
    const db = await openReadonly(file);
    try {
      return await new Promise<string>((resolveCheck, rejectCheck) => {
        db.all<{ integrity_check: string }>(
          'PRAGMA integrity_check;',
          (error, rows) => {
            if (error) rejectCheck(error);
            else
              resolveCheck(rows.map((row) => row.integrity_check).join('\n'));
          },
        );
      });
    } finally {
      await closeDatabase(db);
    }
  },
  async backup(sourceFile: string, destinationFile: string): Promise<void> {
    const db = await openReadonly(sourceFile);
    try {
      await new Promise<void>((resolveBackup, rejectBackup) => {
        const handle = db.backup(destinationFile, (initError) => {
          if (initError) {
            rejectBackup(initError);
            return;
          }
          handle.step(-1, (stepError, completed) => {
            const failed = Boolean(handle.failed);
            handle.finish((finishError) => {
              if (stepError) rejectBackup(stepError);
              else if (finishError) rejectBackup(finishError);
              else if (failed || completed !== true)
                rejectBackup(
                  new UpdateError(
                    'SQLITE_BACKUP_INCOMPLETE',
                    'The SQLite native backup did not complete all database pages.',
                  ),
                );
              else resolveBackup();
            });
          });
        });
      });
    } finally {
      await closeDatabase(db);
    }
  },
};

export class SqliteBackupAdapter implements BackupAdapter {
  constructor(private readonly driver: SqliteDriver = nativeSqliteDriver) {}

  private database(context: BackupContext): string {
    assert(
      context.database.kind === 'sqlite',
      'BACKUP_DATABASE_MISMATCH',
      'The backup adapter does not match the configured database.',
    );
    const path = resolve(context.database.path);
    assert(
      dirname(path) === resolve(context.dataDir),
      'BACKUP_UNSAFE_PATH',
      'The SQLite database must be directly inside the managed data directory.',
    );
    return path;
  }
  private excluded(context: BackupContext): Set<string> {
    const path = this.database(context);
    return contextExcluded(
      context,
      new Set([path, `${path}-wal`, `${path}-shm`, `${path}-journal`]),
    );
  }
  private async integrity(path: string): Promise<void> {
    const result = await this.driver.integrityCheck(path);
    assert(
      result.trim() === 'ok',
      'SQLITE_INTEGRITY_FAILED',
      'The SQLite database failed integrity verification.',
    );
  }
  async preflight(context: BackupContext): Promise<Blocker[]> {
    try {
      await assertContext(context);
      const path = this.database(context);
      await noLinks(path);
      const info = await fs.stat(path);
      assert(
        info.isFile() && info.nlink === 1,
        'BACKUP_UNSAFE_FILE',
        'The SQLite database is not a regular private file.',
      );
      const version = await this.driver.version();
      assert(
        /^3\.(?:[3-9][0-9]|[1-9][0-9]{2,})\./.test(version),
        'SQLITE_CLIENT_UNSUPPORTED',
        'SQLite 3.30 or later is required for managed backups.',
      );
      await this.integrity(path);
      await checkSpace(
        context,
        info.size +
          (await fs.stat(`${path}-wal`).catch(() => ({ size: 0 }))).size,
        this.excluded(context),
      );
      return [];
    } catch (error) {
      return [safeError(error).blocker()];
    }
  }
  async backup(context: BackupContext): Promise<BackupSnapshot> {
    requireStopped(context);
    const blockers = await this.preflight(context);
    if (blockers.length)
      throw new UpdateError(blockers[0].code, blockers[0].message);
    const path = this.database(context);
    const info = await fs.stat(path);
    const staging = await beginSnapshot(context);
    const backup = join(staging, 'database.sqlite');
    await this.driver.backup(path, backup);
    const backupInfo = await fs.stat(backup);
    assert(
      info.size === 0 || backupInfo.size >= 4096,
      'SQLITE_INTEGRITY_FAILED',
      'The SQLite backup produced an incomplete database file.',
    );
    await fs.chmod(backup, 0o600);
    const handle = await fs.open(backup, 'r+');
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
    await this.integrity(backup);
    const excluded = this.excluded(context);
    const files = await scanFiles(context.dataDir, excluded);
    await copyFiles(context.dataDir, join(staging, 'files'), files);
    assert(
      JSON.stringify(await scanFiles(context.dataDir, excluded)) ===
        JSON.stringify(files),
      'BACKUP_CONCURRENT_WRITE',
      'Business files changed while the application was stopped.',
    );
    return completeSnapshot(context, staging, 'database.sqlite', files, {
      method: 'sqlite-backup-api',
      mode: info.mode & 0o777,
      uid: info.uid,
      gid: info.gid,
    });
  }
  async validate(
    context: BackupContext,
    snapshot: BackupSnapshot,
  ): Promise<void> {
    const manifest = await readSnapshot(context, snapshot);
    await this.integrity(join(snapshot.path, manifest.databaseFile));
  }
  async restore(
    context: BackupContext,
    snapshot: BackupSnapshot,
  ): Promise<void> {
    requireStopped(context);
    await this.validate(context, snapshot);
    const manifest = await readSnapshot(context, snapshot);
    const path = this.database(context);
    const { mode, uid, gid } = manifest.details;
    assert(
      typeof mode === 'number' &&
        Number.isInteger(mode) &&
        mode >= 0 &&
        mode <= 0o777 &&
        typeof uid === 'number' &&
        Number.isInteger(uid) &&
        uid >= 0 &&
        typeof gid === 'number' &&
        Number.isInteger(gid) &&
        gid >= 0,
      'BACKUP_MANIFEST_INVALID',
      'The SQLite snapshot ownership metadata is invalid.',
    );
    const excluded = this.excluded(context);
    let liveDatabaseBytes = 0;
    for (const source of [
      path,
      `${path}-wal`,
      `${path}-shm`,
      `${path}-journal`,
    ]) {
      try {
        liveDatabaseBytes += (await fs.lstat(source)).size;
      } catch {
        /* Sidecar or database file may not exist on rollback. */
      }
    }
    const snapshotFileBytes = manifest.files.reduce(
      (sum, entry) => sum + (entry.kind === 'file' ? entry.size : 0),
      0,
    );
    await checkSpace(context, liveDatabaseBytes, excluded, 1, {
      files: snapshotFileBytes,
      database: manifest.databaseSize,
    });
    const quarantine = await fs.mkdtemp(
      join(context.backupDir, 'displaced-sqlite-'),
    );
    // 隔离新主库和所有 sidecar；否则旧快照可能被新 WAL 覆盖。
    for (const source of [
      path,
      `${path}-wal`,
      `${path}-shm`,
      `${path}-journal`,
    ])
      await quarantineFile(source, quarantine);
    await restoreFiles(context, snapshot, manifest, excluded);
    await durableCopy(join(snapshot.path, manifest.databaseFile), path);
    if (process.platform !== 'win32') await fs.chown(path, uid, gid);
    await fs.chmod(path, mode);
    await syncDirectory(context.dataDir);
    await this.integrity(path);
  }
}
