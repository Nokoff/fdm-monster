import { mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
// @ts-expect-error The package has no types
import Database from "better-sqlite3";
import type { ILoggerFactory } from "@/handlers/logger-factory";
import type { LoggerService } from "@/handlers/logger";
import { TypeormService } from "@/services/typeorm/typeorm.service";
import { getDatabaseFilePath, getDatabaseFolder } from "@/utils/fs.utils";
import { dayKey } from "./farm-time";

const NAME = /^farm-(\d{4}-\d{2}-\d{2})\.sqlite$/;

/**
 * Farm fork: copies the database every night while the server runs, checks the copy and keeps the last ones. Not in the
 * database's own "backups" folder: the container clears that up when it is updated (docker/entrypoint.sh).
 */
export class DatabaseBackupService {
  private readonly logger: LoggerService;
  /** Another disk is safer */
  folder = process.env.DATABASE_BACKUP_PATH || join(getDatabaseFolder(), "nightly");
  keep = 14;
  /** Server time. A server that was off then makes the copy when it is back. */
  hour = 2;
  retryMs = 30 * 60_000;
  /** There is nothing to copy in tests, which keep the database in memory */
  enabled = getDatabaseFilePath() !== ":memory:";
  private failure: { since: number; at: number; error: string } | null = null;

  constructor(
    loggerFactory: ILoggerFactory,
    private readonly typeormService: TypeormService,
  ) {
    this.logger = loggerFactory(DatabaseBackupService.name);
  }

  /** The last copy failed; null once one worked */
  failing() {
    return this.failure;
  }

  /** Newest first */
  async list() {
    const names = (await readdir(this.folder).catch(() => [])).filter((n) => NAME.test(n)).sort();
    return Promise.all(
      names.reverse().map(async (name) => {
        const { size, mtime } = await stat(join(this.folder, name));
        return { name, size, at: mtime.toISOString() };
      }),
    );
  }

  async runIfDue(now: number) {
    if (!this.enabled || new Date(now).getHours() < this.hour) return;
    if (this.failure && now - this.failure.at < this.retryMs) return;
    const name = `farm-${dayKey(now)}.sqlite`;
    if (await stat(join(this.folder, name)).catch(() => null)) {
      this.failure = null;
      return;
    }
    try {
      await this.copy(name);
      this.failure = null;
      this.logger.log(`Copied the database to ${join(this.folder, name)}`);
    } catch (e) {
      const error = (e as Error).message;
      this.failure = { since: this.failure?.since ?? now, at: now, error };
      this.logger.error(`Could not copy the database to ${this.folder}: ${error}`);
      return;
    }
    await this.removeOld().catch((e) => this.logger.warn(`Could not remove old copies: ${(e as Error).message}`));
  }

  private async copy(name: string) {
    await mkdir(this.folder, { recursive: true });
    const unfinished = join(this.folder, `${name}.unfinished`);
    await rm(unfinished, { force: true });
    try {
      // SQLite's own way to copy a database in use, in small steps
      await (this.typeormService.getDataSource().driver as any).databaseConnection.backup(unfinished);
      const copy = new Database(unfinished);
      try {
        // One file, without the separate log the running database has
        copy.pragma("journal_mode = DELETE");
        const result = copy.pragma("quick_check", { simple: true });
        if (result !== "ok") throw new Error(`The copy is damaged: ${result}`);
      } finally {
        copy.close();
      }
      await rename(unfinished, join(this.folder, name));
    } catch (e) {
      await rm(unfinished, { force: true }).catch(() => undefined);
      throw e;
    }
  }

  private async removeOld() {
    for (const { name } of (await this.list()).slice(this.keep)) await rm(join(this.folder, name));
  }
}
