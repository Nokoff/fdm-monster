import { Octokit } from "octokit";
import { asClass, asFunction, asValue, createContainer, InjectionMode } from "awilix";
import { ToadScheduler } from "toad-scheduler";
import { DITokens } from "./container.tokens";
import { PrinterService } from "./services/orm/printer.service";
import { PrinterMaintenanceLogService } from "./services/orm/printer-maintenance-log.service";
import { SettingsStore } from "./state/settings.store";
import { ServerReleaseService } from "./services/core/server-release.service";
import { TaskManagerService } from "./services/task-manager.service";
import { GithubService } from "./services/core/github.service";
import { PrinterWebsocketTask } from "./tasks/printer-websocket.task";
import { SocketIoTask } from "./tasks/socketio.task";
import { SocketFactory } from "./services/socket.factory";
import { configureEventEmitter } from "./handlers/event-emitter";
import { AppConstants } from "./server.constants";
import { SoftwareUpdateTask } from "./tasks/software-update.task";
import { LoggerFactory } from "./handlers/logger-factory";
import { MulterService } from "./services/core/multer.service";
import { FileUploadTrackerCache } from "./state/file-upload-tracker.cache";
import { ServerHost } from "./server.host";
import { BootTask } from "./tasks/boot.task";
import { UserService } from "./services/orm/user.service";
import { RoleService } from "./services/orm/role.service";
import { PermissionService } from "./services/orm/permission.service";
import { ROLES } from "./constants/authorization.constants";
import { PrinterWebsocketRestoreTask } from "./tasks/printer-websocket-restore.task";
import { ConfigService, type IConfigService } from "./services/core/config.service";
import { SocketIoGateway } from "./state/socket-io.gateway";
import { ClientBundleService } from "./services/core/client-bundle.service";
import { FloorStore } from "./state/floor.store";
import { YamlService } from "./services/core/yaml.service";
import { MonsterPiService } from "./services/core/monsterpi.service";
import { BatchCallService } from "./services/core/batch-call.service";
import { ClientDistDownloadTask } from "./tasks/client-bundle.task";
import { OctoprintWebsocketAdapter } from "./services/octoprint/octoprint-websocket.adapter";
import { PrinterCache } from "./state/printer.cache";
import { PrinterSocketStore } from "./state/printer-socket.store";
import { TestPrinterSocketStore } from "./state/test-printer-socket.store";
import { PrinterEventsCache } from "./state/printer-events.cache";
import { LogDumpService } from "./services/core/logs-manager.service";
import { CameraStreamService } from "./services/orm/camera-stream.service";
import { CameraHubService } from "./services/camera/camera-hub.service";
import { CameraTicketService } from "./services/camera/camera-ticket.service";
import { NotificationService } from "./services/notifications/notification.service";
import { FarmDispatchService } from "./services/farm/farm-dispatch.service";
import { FarmDispatchTask } from "./tasks/farm-dispatch.task";
import { FarmCostingService } from "./services/farm/farm-costing.service";
import { FarmOrderService } from "./services/farm/farm-order.service";
import { LiveStatusService } from "./services/farm/live-status.service";
import { PowerLossResumeService } from "./services/farm/power-loss-resume.service";
import { GuestAccessService } from "./services/farm/guest-access.service";
import { PowerLossResumeTask } from "./tasks/power-loss-resume.task";
import { TangleResumeService } from "./services/farm/tangle-resume.service";
import { DefectDetectionService } from "./services/farm/defect-detection.service";
import { TangleResumeTask } from "./tasks/tangle-resume.task";
import { HeartfeltClient } from "./services/heartfelt/heartfelt.client";
import { HeartfeltSyncService } from "./services/heartfelt/heartfelt-sync.service";
import { HeartfeltStatusService } from "./services/heartfelt/heartfelt-status.service";
import { HeartfeltSyncTask } from "./tasks/heartfelt-sync.task";
import { OfflineWatchTask } from "./tasks/offline-watch.task";
import { OrderForecastService } from "./services/heartfelt/order-forecast.service";
import { OrderRiskTask } from "./tasks/order-risk.task";
import { FarmAlertService } from "./services/farm/farm-alert.service";
import { FarmAlertTask } from "./tasks/farm-alert.task";
import { FarmSummaryTask } from "./tasks/farm-summary.task";
import { NextPrintService } from "./services/heartfelt/next-print.service";
import { FarmAiService } from "./services/farm-ai/farm-ai.service";
import { FarmPatternService } from "./services/farm/farm-pattern.service";
import { PrintTimeService } from "./services/farm/print-time.service";
import { FarmTimeService } from "./services/farm/farm-time.service";
import { DatabaseBackupService } from "./services/farm/database-backup.service";
import { PrinterAddressService } from "./services/farm/printer-address.service";
import { FarmCareTask } from "./tasks/farm-care.task";
import { FarmRepairService } from "./services/farm/farm-repair.service";
import { NewOrderTask } from "./tasks/new-order.task";
import { FirstLayersTask } from "./tasks/first-layers.task";
import { WeeklyReportService } from "./services/farm/weekly-report.service";
import { FarmRoundService } from "./services/farm/farm-round.service";
import { FarmSummaryService } from "./services/farm/farm-summary.service";
import { WhatsappCallService } from "./services/notifications/whatsapp-call.service";
import { JwtService } from "./services/authentication/jwt.service";
import { AuthService } from "./services/authentication/auth.service";
import { throttling, ThrottlingOptions } from "@octokit/plugin-throttling";
import { RefreshTokenService } from "@/services/orm/refresh-token.service";
import { ApiKeyService } from "@/services/orm/api-key.service";
import { SettingsService } from "@/services/orm/settings.service";
import { FloorService } from "@/services/orm/floor.service";
import { FloorPositionService } from "@/services/orm/floor-position.service";
import { ExceptionFilter } from "@/middleware/exception.filter";
import { TypeormService } from "@/services/typeorm/typeorm.service";
import { UserRoleService } from "@/services/orm/user-role.service";
import { PrinterTagService } from "@/services/orm/printer-tag.service";
import { MoonrakerClient } from "@/services/moonraker/moonraker.client";
import { MoonrakerWebsocketAdapter } from "@/services/moonraker/moonraker-websocket.adapter";
import { OctoprintApi } from "@/services/octoprint.api";
import { OctoprintClient } from "@/services/octoprint/octoprint.client";
import { MoonrakerApi } from "@/services/moonraker.api";
import { PrinterApiFactory } from "@/services/printer-api.factory";
import { PrinterThumbnailCache } from "@/state/printer-thumbnail.cache";
import { HttpClientFactory } from "@/services/core/http-client.factory";
import { CradleService } from "@/services/core/cradle.service";
import { PrusaLinkApi } from "@/services/prusa-link/prusa-link.api";
import { PrusaLinkHttpPollingAdapter } from "@/services/prusa-link/prusa-link-http-polling.adapter";
import { BambuClient } from "@/services/bambu/bambu.client";
import { BambuMqttAdapter } from "@/services/bambu/bambu-mqtt.adapter";
import { BambuFtpAdapter } from "@/services/bambu/bambu-ftp.adapter";
import { BambuApi } from "@/services/bambu.api";
import { PrintQueueService } from "@/services/print-queue.service";
import { FileStorageService } from "@/services/file-storage.service";
import { PrintJobService } from "@/services/orm/print-job.service";
import { FileAnalysisService } from "@/services/file-analysis.service";
import { PrintJobAnalysisTask } from "@/tasks/print-job-analysis.task";
import { PrintFileDownloaderService } from "@/services/print-file-downloader.service";

export function configureContainer() {
  const container = createContainer({
    injectionMode: InjectionMode.CLASSIC,
  });

  const di = DITokens;

  container.register({
    // -- asValue/asFunction constants --
    [di.appDefaultRole]: asValue(ROLES.GUEST),
    [di.appDefaultRoleNoLogin]: asValue(ROLES.ADMIN),
    [di.serverVersion]: asFunction(() => {
      return process.env[AppConstants.VERSION_KEY];
    }),
    [di.cradleService]: asClass(CradleService).inject((container) => ({ container })),
    [di.socketFactory]: asClass(SocketFactory).transient(), // Factory function, transient on purpose!

    // V1.6.0 capable services
    [di.typeormService]: asClass(TypeormService).singleton(),
    [di.settingsService]: asClass(SettingsService),
    [di.floorService]: asClass(FloorService).singleton(),
    [di.floorPositionService]: asClass(FloorPositionService).singleton(),
    [di.cameraStreamService]: asClass(CameraStreamService).singleton(),
    [di.cameraHubService]: asClass(CameraHubService).singleton(),
    [di.cameraTicketService]: asClass(CameraTicketService).singleton(),
    [di.notificationService]: asClass(NotificationService).singleton(),
    [di.farmDispatchService]: asClass(FarmDispatchService).singleton(),
    [di.farmDispatchTask]: asClass(FarmDispatchTask).singleton(),
    [di.farmCostingService]: asClass(FarmCostingService).singleton(),
    [di.farmOrderService]: asClass(FarmOrderService).singleton(),
    [di.liveStatusService]: asClass(LiveStatusService).singleton(),
    [di.powerLossResumeService]: asClass(PowerLossResumeService).singleton(),
    [di.guestAccessService]: asClass(GuestAccessService).singleton(),
    [di.powerLossResumeTask]: asClass(PowerLossResumeTask).singleton(),
    [di.tangleResumeService]: asClass(TangleResumeService).singleton(),
    [di.tangleResumeTask]: asClass(TangleResumeTask).singleton(),
    [di.defectDetectionService]: asClass(DefectDetectionService).singleton(),
    [di.heartfeltClient]: asClass(HeartfeltClient).singleton(),
    [di.heartfeltStatusService]: asClass(HeartfeltStatusService).singleton(),
    [di.heartfeltSyncService]: asClass(HeartfeltSyncService).singleton(),
    [di.heartfeltSyncTask]: asClass(HeartfeltSyncTask).singleton(),
    [di.offlineWatchTask]: asClass(OfflineWatchTask).singleton(),
    [di.orderForecastService]: asClass(OrderForecastService).singleton(),
    [di.orderRiskTask]: asClass(OrderRiskTask).singleton(),
    [di.farmAlertService]: asClass(FarmAlertService).singleton(),
    [di.farmAlertTask]: asClass(FarmAlertTask).singleton(),
    [di.farmSummaryTask]: asClass(FarmSummaryTask).singleton(),
    [di.nextPrintService]: asClass(NextPrintService).singleton(),
    [di.farmAiService]: asClass(FarmAiService).singleton(),
    [di.farmPatternService]: asClass(FarmPatternService).singleton(),
    [di.printTimeService]: asClass(PrintTimeService).singleton(),
    [di.farmTimeService]: asClass(FarmTimeService).singleton(),
    [di.databaseBackupService]: asClass(DatabaseBackupService).singleton(),
    [di.printerAddressService]: asClass(PrinterAddressService).singleton(),
    [di.farmCareTask]: asClass(FarmCareTask).singleton(),
    [di.farmRepairService]: asClass(FarmRepairService).singleton(),
    [di.newOrderTask]: asClass(NewOrderTask).singleton(),
    [di.firstLayersTask]: asClass(FirstLayersTask).singleton(),
    [di.weeklyReportService]: asClass(WeeklyReportService).singleton(),
    [di.farmRoundService]: asClass(FarmRoundService).singleton(),
    [di.farmSummaryService]: asClass(FarmSummaryService).singleton(),
    [di.whatsappCallService]: asClass(WhatsappCallService).singleton(),
    [di.printerService]: asClass(PrinterService),
    [di.printerMaintenanceLogService]: asClass(PrinterMaintenanceLogService),
    [di.printerTagService]: asClass(PrinterTagService),
    [di.refreshTokenService]: asClass(RefreshTokenService).singleton(),
    [di.apiKeyService]: asClass(ApiKeyService).singleton(),
    [di.userService]: asClass(UserService).singleton(),
    [di.userRoleService]: asClass(UserRoleService).singleton(),
    [di.roleService]: asClass(RoleService).singleton(),
    [di.permissionService]: asClass(PermissionService).singleton(),
    // -- asClass --
    [di.serverHost]: asClass(ServerHost).singleton(),
    [di.exceptionFilter]: asClass(ExceptionFilter).singleton(),
    [di.settingsStore]: asClass(SettingsStore).singleton(),
    [di.configService]: asClass(ConfigService),
    [di.authService]: asClass(AuthService).singleton(),
    [di.jwtService]: asClass(JwtService).singleton(),

    [di.loggerFactory]: asFunction(LoggerFactory).transient(),
    [di.taskManagerService]: asClass(TaskManagerService).singleton(),
    [di.toadScheduler]: asClass(ToadScheduler).singleton(),
    [di.eventEmitter2]: asFunction(configureEventEmitter).singleton(),
    [di.serverReleaseService]: asClass(ServerReleaseService).singleton(),
    [di.monsterPiService]: asClass(MonsterPiService).singleton(),
    [di.githubService]: asClass(GithubService),
    [di.octokitService]: asFunction((configService: IConfigService) => {
      const CustomOctoKit = Octokit.plugin(throttling);
      return new CustomOctoKit({
        auth: configService.get(AppConstants.GITHUB_PAT),
        throttle: {
          onRateLimit: (_retryAfter, options, _octokit, _retryCount) => {
            const logger = LoggerFactory()("OctoKitThrottle");
            logger.warn(`Request quota exhausted for request ${options.method} ${options.url}`);
          },
          onSecondaryRateLimit: (_retryAfter, options, _octokit) => {
            const logger = LoggerFactory()("OctoKitThrottle");
            // does not retry, only logs a warning
            logger.warn(`SecondaryRateLimit detected for request ${options.method} ${options.url}`);
          },
        } satisfies ThrottlingOptions,
      });
    }),
    [di.clientBundleService]: asClass(ClientBundleService),
    [di.logDumpService]: asClass(LogDumpService),
    [di.httpClientFactory]: asClass(HttpClientFactory),
    [di.socketIoGateway]: asClass(SocketIoGateway).singleton(),
    [di.multerService]: asClass(MulterService).singleton(),
    [di.yamlService]: asClass(YamlService),
    [di.printerLogin]: asValue(null), // Fallback when no scope is provided
    [di.printerApiFactory]: asClass(PrinterApiFactory).transient(), // Factory function, transient on purpose!
    [di.prusaLinkApi]: asClass(PrusaLinkApi).transient(), // Transient on purpose
    [di.prusaLinkPollingAdapter]: asClass(PrusaLinkHttpPollingAdapter).transient(), // Transient on purpose
    [di.octoprintApi]: asClass(OctoprintApi).transient(), // Transient on purpose
    [di.octoprintClient]: asClass(OctoprintClient).singleton(),
    [di.octoPrintSockIoAdapter]: asClass(OctoprintWebsocketAdapter).transient(), // Transient on purpose
    [di.moonrakerApi]: asClass(MoonrakerApi).transient(), // Transient on purpose
    [di.moonrakerClient]: asClass(MoonrakerClient).singleton(),
    [di.moonrakerWebsocketAdapter]: asClass(MoonrakerWebsocketAdapter).transient(), // Transient on purpose
    [di.bambuApi]: asClass(BambuApi).transient(),
    [di.bambuClient]: asClass(BambuClient).transient(), // Transient for multi-printer support
    [di.bambuFtpAdapter]: asClass(BambuFtpAdapter).transient(),
    [di.bambuMqttAdapter]: asClass(BambuMqttAdapter).transient(),
    [di.batchCallService]: asClass(BatchCallService).singleton(),

    [di.floorStore]: asClass(FloorStore).singleton(),
    [di.printerThumbnailCache]: asClass(PrinterThumbnailCache).singleton(),
    [di.fileUploadTrackerCache]: asClass(FileUploadTrackerCache).singleton(),
    [di.printerCache]: asClass(PrinterCache).singleton(),
    [di.printerEventsCache]: asClass(PrinterEventsCache).singleton(),
    [di.printerSocketStore]: asClass(PrinterSocketStore).singleton(),
    [di.testPrinterSocketStore]: asClass(TestPrinterSocketStore).singleton(),
    [di.printJobService]: asClass(PrintJobService).singleton(),
    [di.printQueueService]: asClass(PrintQueueService).singleton(),
    [di.fileStorageService]: asClass(FileStorageService).singleton(),
    [di.fileAnalysisService]: asClass(FileAnalysisService).singleton(),
    [di.printFileDownloaderService]: asClass(PrintFileDownloaderService).singleton(),

    [di.bootTask]: asClass(BootTask),
    [di.softwareUpdateTask]: asClass(SoftwareUpdateTask), // Provided SSE handlers (couplers) shared with controllers
    [di.socketIoTask]: asClass(SocketIoTask).singleton(), // This task is a quick task (~100ms per printer)
    [di.clientDistDownloadTask]: asClass(ClientDistDownloadTask).singleton(),
    [di.printerWebsocketTask]: asClass(PrinterWebsocketTask).singleton(), // This task is a recurring heartbeat task
    [di.printerWebsocketRestoreTask]: asClass(PrinterWebsocketRestoreTask).singleton(), // Task aimed at testing the printer API
    [di.printJobAnalysisTask]: asClass(PrintJobAnalysisTask).singleton(),
  });

  return container;
}
