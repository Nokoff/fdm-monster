import { IsNull, type Repository } from "typeorm";
import { TypeormService } from "@/services/typeorm/typeorm.service";
import { FarmAlert } from "@/entities/farm-alert.entity";
import { HeartfeltSyncService } from "@/services/heartfelt/heartfelt-sync.service";
import { PrintQueueService } from "@/services/print-queue.service";
import { LiveStatusService, type LivePrinterDto } from "./live-status.service";
import { PowerLossResumeService } from "./power-loss-resume.service";
import {
  alertsFor,
  type FarmAlertItem,
  heldAlerts,
  LOW_USE_ID,
  lowUseAlert,
  utilisation,
  waitingUnits,
} from "./farm-alerts";

export interface OpenFarmAlert extends FarmAlertItem {
  since: string;
}

export interface FarmAlertSettings {
  /** Alert when fewer than this percentage of the enabled printers print while work waits (0 = never) */
  lowUseBelow: number;
  /** ...for this many minutes in a row, so the gap between two jobs does not count */
  lowUseMinutes: number;
}

interface Tracked {
  alert: FarmAlertItem;
  since: number;
  lastSeen: number;
  /** Its row in the history, once saved */
  rowId: number | null;
  /** What the row says, to save only changes */
  saved: string;
}

const savedFields = (a: FarmAlertItem) => ({
  severity: a.severity,
  kind: a.kind,
  title: a.title,
  detail: a.detail,
  printerName: a.printerName,
  orderNumber: a.orderNumber,
  unit: a.unit,
});

/**
 * Farm fork: the alerts that stand now and since when. The Live page and the periodic FarmAlertTask both read the
 * printers through here, so they always agree; the task writes the history.
 */
export class FarmAlertService {
  private readonly repository: Repository<FarmAlert>;
  private readonly tracked = new Map<string, Tracked>();
  /** Alerts that are over, with a row still to be closed */
  private readonly ended = new Map<number, number>();
  private current = new Set<string>();
  private lowUse: FarmAlertItem | null = null;
  private lowUseSince: number | null = null;
  private loading: Promise<void> | undefined;
  /** An alert that goes away and comes back within this is the same alert */
  graceMs = 60_000;
  /** A printer that drops off for a moment (Wi-Fi, server restart) is not worth a row in the history */
  offlineHoldMs = 20_000;
  /** The clock, replaceable in tests */
  now = () => Date.now();

  constructor(
    typeormService: TypeormService,
    private readonly liveStatusService: LiveStatusService,
    private readonly heartfeltSyncService: HeartfeltSyncService,
    private readonly printQueueService: PrintQueueService,
    private readonly powerLossResumeService: PowerLossResumeService,
  ) {
    this.repository = typeormService.getDataSource().getRepository(FarmAlert);
  }

  async getSettings(): Promise<FarmAlertSettings> {
    const { lowUseBelow, lowUseMinutes } = await this.powerLossResumeService.getSettings();
    return { lowUseBelow, lowUseMinutes };
  }

  async updateSettings(input: Partial<FarmAlertSettings>): Promise<FarmAlertSettings> {
    await this.powerLossResumeService.updateSettings(input);
    await this.load();
    await this.checkLowUse(await this.liveStatusService.listLive());
    return this.getSettings();
  }

  /** The live view, with each printer's alerts */
  async listLive(): Promise<(LivePrinterDto & { alerts: OpenFarmAlert[] })[]> {
    const printers = await this.liveStatusService.listLive();
    await this.observe(printers);
    return printers.map((p) => ({ ...p, alerts: alertsFor(p, this.now()).map((a) => this.withSince(a)) }));
  }

  /** Everything that needs someone now: each printer's alerts and the farm's own */
  async listOpen(): Promise<OpenFarmAlert[]> {
    await this.observe(await this.liveStatusService.listLive());
    return [...this.current].map((id) => this.withSince(this.tracked.get(id)!.alert));
  }

  /** Looks at the printers, the use of the farm, and brings the history up to date. Returns what it saw. */
  async update(): Promise<LivePrinterDto[]> {
    const printers = await this.liveStatusService.listLive();
    await this.load();
    await this.checkLowUse(printers);
    await this.observe(printers);
    await this.save();
    return printers;
  }

  /** Units ready to print plus jobs in the farm's queue */
  async countWaiting(printers: LivePrinterDto[]): Promise<number> {
    const [[, queued], orders] = await Promise.all([
      this.printQueueService.getGlobalQueuePaged(1, 1),
      this.heartfeltSyncService.listOrders(false),
    ]);
    return queued + waitingUnits(orders, printers);
  }

  private withSince(alert: FarmAlertItem): OpenFarmAlert {
    return { ...alert, since: new Date(this.tracked.get(alert.id)?.since ?? this.now()).toISOString() };
  }

  /** What was going on when the server stopped goes on from there */
  private load() {
    this.loading ??= this.repository.findBy({ endedAt: IsNull() }).then(
      (rows) => {
        for (const r of rows) {
          const alert = { ...r, id: r.key, action: "", url: null } as unknown as FarmAlertItem;
          this.tracked.set(r.key, {
            alert,
            since: new Date(r.startedAt).getTime(),
            lastSeen: this.now(),
            rowId: r.id,
            saved: JSON.stringify(savedFields(alert)),
          });
        }
      },
      (e) => {
        this.loading = undefined;
        throw e;
      },
    );
    return this.loading;
  }

  private async observe(printers: LivePrinterDto[]) {
    await this.load();
    const now = this.now();
    const alerts = printers.flatMap((p) => alertsFor(p, now));
    if (this.lowUse) alerts.push(this.lowUse);
    this.current = new Set(alerts.map((a) => a.id));
    for (const alert of alerts) {
      const known = this.tracked.get(alert.id);
      if (known) Object.assign(known, { alert, lastSeen: now });
      else {
        const since = alert.id === LOW_USE_ID ? (this.lowUseSince ?? now) : now;
        this.tracked.set(alert.id, { alert, since, lastSeen: now, rowId: null, saved: "" });
      }
    }
    const held = heldAlerts(this.current);
    for (const [id, t] of this.tracked) {
      if (this.current.has(id)) continue;
      if (held(id)) t.lastSeen = now;
      else if (now - t.lastSeen > this.graceMs) {
        this.tracked.delete(id);
        if (t.rowId !== null) this.ended.set(t.rowId, t.lastSeen);
      }
    }
  }

  private async checkLowUse(printers: LivePrinterDto[]) {
    const { lowUseBelow, lowUseMinutes } = await this.getSettings();
    const percent = utilisation(printers);
    if (percent === null || percent >= lowUseBelow || !(await this.countWaiting(printers))) {
      this.lowUse = null;
      this.lowUseSince = null;
      return;
    }
    // Low since before a restart: it does not have to last its minutes again
    this.lowUseSince ??= this.tracked.get(LOW_USE_ID)?.since ?? this.now();
    const longEnough = this.now() - this.lowUseSince >= lowUseMinutes * 60_000;
    this.lowUse = longEnough ? lowUseAlert(percent, lowUseBelow) : null;
  }

  private async save() {
    for (const [rowId, endedAt] of this.ended) {
      await this.repository.update(rowId, { endedAt: new Date(endedAt) });
      this.ended.delete(rowId);
    }
    for (const [id, t] of this.tracked) {
      const away = id.endsWith(":offline") || id.endsWith(":unknown");
      if (t.rowId === null && away && t.lastSeen - t.since < this.offlineHoldMs) continue;
      const fields = savedFields(t.alert);
      const saved = JSON.stringify(fields);
      if (saved === t.saved) continue;
      if (t.rowId !== null) await this.repository.update(t.rowId, fields);
      else {
        const row = this.repository.create({
          ...fields,
          key: id,
          printerId: t.alert.printerId,
          startedAt: new Date(t.since),
        });
        t.rowId = (await this.repository.save(row)).id;
      }
      t.saved = saved;
    }
  }
}
