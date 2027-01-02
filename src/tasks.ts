import { TASK_PRESETS as TaskPresets } from "./task.presets";
import { DITokens } from "./container.tokens";
import { TimingPreset } from "@/services/interfaces/task.interfaces";

/**
 * Register a task with a preset and timing (run immediate does not retry in case of failure)
 */
export function registerTask(task: any, preset: TimingPreset, milliseconds = 0, runImmediately = false) {
  let timingPreset = { ...preset };
  timingPreset.milliseconds = preset.milliseconds ?? milliseconds;
  timingPreset.runImmediately = runImmediately ?? false;
  return {
    id: task.name ?? task,
    task,
    preset: timingPreset,
  };
}

export class ServerTasks {
  public static readonly SERVER_BOOT_TASK = registerTask(DITokens.bootTask, TaskPresets.PERIODIC_DISABLED, 5000, false);
  public static readonly BOOT_TASKS = [
    registerTask(DITokens.softwareUpdateTask, TaskPresets.RUNDELAYED, 1500),
    registerTask(DITokens.clientDistDownloadTask, TaskPresets.RUNONCE),
    registerTask(DITokens.socketIoTask, TaskPresets.PERIODIC, 500),
    // Every 2 seconds
    registerTask(DITokens.printerWebsocketTask, TaskPresets.PERIODIC, 2000, true),
    // Every 15 seconds
    registerTask(DITokens.printerWebsocketRestoreTask, TaskPresets.PERIODIC, 15 * 1000, false),
    // Analyze pending print jobs every 30 seconds
    registerTask(DITokens.printJobAnalysisTask, TaskPresets.PERIODIC, 30 * 1000, false),
    // Farm fork: send next jobs to ready printers with a cleared bed every 15 seconds
    registerTask(DITokens.farmDispatchTask, TaskPresets.PERIODIC, 15 * 1000, false),
    // Farm fork: website orders (polls every HEARTFELT_POLL_SECONDS) and unit print tracking every 20 seconds
    registerTask(DITokens.heartfeltSyncTask, TaskPresets.PERIODIC, 20 * 1000, false),
    // Farm fork: tell someone when a printer drops offline mid-print, checked every 10 seconds
    registerTask(DITokens.offlineWatchTask, TaskPresets.PERIODIC, 10 * 1000, false),
    // Farm fork: send a camera picture once the first two layers of a print are down, checked every 10 seconds
    registerTask(DITokens.firstLayersTask, TaskPresets.PERIODIC, 10 * 1000, false),
    // Farm fork: record and report orders that will miss their ship-by date, checked every minute
    registerTask(DITokens.orderRiskTask, TaskPresets.PERIODIC, 60 * 1000, false),
    // Farm fork: say whether a new order can make its ship-by date, checked every minute
    registerTask(DITokens.newOrderTask, TaskPresets.PERIODIC, 60 * 1000, false),
    // Farm fork: keep the alerts and their history, and report idle printers while work waits, every 15 seconds
    registerTask(DITokens.farmAlertTask, TaskPresets.PERIODIC, 15 * 1000, false),
    // Farm fork: send the morning and evening summary, checked every minute
    registerTask(DITokens.farmSummaryTask, TaskPresets.PERIODIC, 60 * 1000, false),
    // Farm fork: copy the database every night and follow printers that changed address, checked every minute
    registerTask(DITokens.farmCareTask, TaskPresets.PERIODIC, 60 * 1000, false),
    // Farm fork: when switched on, restart and resume printers after a power cut, every 2 seconds
    registerTask(DITokens.powerLossResumeTask, TaskPresets.PERIODIC, 2000, false),
    // Farm fork: when switched on, resume prints paused by false tangle alerts on chosen toolheads, every 2 seconds
    registerTask(DITokens.tangleResumeTask, TaskPresets.PERIODIC, 2000, false),
  ];
}
