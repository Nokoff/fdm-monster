import "reflect-metadata";
import { DataSource } from "typeorm";
import { getDatabaseFilePath } from "@/utils/fs.utils";
import { Floor } from "@/entities/floor.entity";
import { FloorPosition } from "@/entities/floor-position.entity";
import { Printer } from "@/entities/printer.entity";
import { Settings } from "@/entities/settings.entity";
import { PrintJob, RefreshToken, User, PrinterMaintenanceLog, ApiKey } from "@/entities";
import { CameraStream } from "@/entities/camera-stream.entity";
import { Role } from "@/entities/role.entity";
import { UserRole } from "@/entities/user-role.entity";
import { InitSqlite1706829146617 } from "@/migrations/1706829146617-InitSqlite";
import { PrinterTag } from "@/entities/printer-tag.entity";
import { Tag } from "@/entities/tag.entity";
import { PrinterGroup1707494762198 } from "@/migrations/1707494762198-PrinterGroup";
import { ChangePrintCompletionDeletePrinterCascade1708465930665 } from "@/migrations/1708465930665-ChangePrintCompletionDeletePrinterCascade";
import { ChangeRoleNameUnique1713300747465 } from "@/migrations/1713300747465-ChangeRoleNameUnique";
import { RemovePrinterFile1720338804844 } from "@/migrations/1720338804844-RemovePrinterFile";
import { AddPrinterType1713897879622 } from "@/migrations/1713897879622-AddPrinterType";
import { AddPrinterUsernamePassword1745141688926 } from "@/migrations/1745141688926-AddPrinterUsernamePassword";
import { DropPermissions1766576698569 } from "@/migrations/1766576698569-DropPermissions";
import { ChangeCameraPrinterOnDeleteSetNull1767278216516 } from "@/migrations/1767278216516-ChangeCameraPrinterOnDeleteSetNull";
import { DropCustomGcode1767279607392 } from "@/migrations/1767279607392-DropCustomGcode";
import { DropPrintCompletions1767291804417 } from "@/migrations/1767291804417-DropPrintCompletions";
import { DropSettingsFileClean1767352862576 } from "@/migrations/1767352862576-DropSettingsFileClean";
import { ChangeFloorNonUniqueOrder1767370191762 } from "@/migrations/1767370191762-ChangeFloorNonUniqueOrder";
import { RenameGroupToTag1767432108916 } from "@/migrations/1767432108916-RenameGroupToTag";
import { AddPrintJob1767451444137 } from "@/migrations/1767451444137-AddPrintJob";
import { AddPrinterMaintenanceLog1767909428129 } from "@/migrations/1767909428129-AddPrinterMaintenanceLog";
import { AddApiKey1778446203015 } from "@/migrations/1778446203015-AddApiKey";
import { AddCameraSourceType1796400000000 } from "@/migrations/1796400000000-AddCameraSourceType";
import { AddNotificationChannel1796400000001 } from "@/migrations/1796400000001-AddNotificationChannel";
import { NotificationChannel } from "@/entities/notification-channel.entity";
import { PrinterFarmState } from "@/entities/printer-farm-state.entity";
import { AddPrinterFarmState1796400000002 } from "@/migrations/1796400000002-AddPrinterFarmState";
import { AddFarmCosting1796400000003 } from "@/migrations/1796400000003-AddFarmCosting";
import { FarmCostSettings } from "@/entities/farm-cost-settings.entity";
import { FarmOrder, FarmOrderItem } from "@/entities/farm-order.entity";
import { AddFarmOrders1796400000004 } from "@/migrations/1796400000004-AddFarmOrders";
import {
  HeartfeltOrder,
  HeartfeltOrderRisk,
  HeartfeltStatusEvent,
  HeartfeltSyncState,
  HeartfeltUnit,
} from "@/entities/heartfelt.entity";
import { AddHeartfeltOrders1796400000005 } from "@/migrations/1796400000005-AddHeartfeltOrders";
import { AddHeartfeltStatusEvents1796400000006 } from "@/migrations/1796400000006-AddHeartfeltStatusEvents";
import { AddHeartfeltPrintFix1796400000007 } from "@/migrations/1796400000007-AddHeartfeltPrintFix";
import { AddPrinterSingleColour1796400000008 } from "@/migrations/1796400000008-AddPrinterSingleColour";
import { FarmLiveSettings } from "@/entities/farm-live-settings.entity";
import { AddFarmLiveSettings1796400000009 } from "@/migrations/1796400000009-AddFarmLiveSettings";
import { AddGuestPageAccess1796400000012 } from "@/migrations/1796400000012-AddGuestPageAccess";
import { AddFeederAutoResume1796400000013 } from "@/migrations/1796400000013-AddFeederAutoResume";
import { AddAutoResumeDelays1796400000014 } from "@/migrations/1796400000014-AddAutoResumeDelays";
import { FarmAlert } from "@/entities/farm-alert.entity";
import { FarmAlertSnooze } from "@/entities/farm-alert-snooze.entity";
import { ProductChecklist } from "@/entities/product-checklist.entity";
import { FarmSummary } from "@/entities/farm-summary.entity";
import { FarmTime } from "@/entities/farm-time.entity";
import { PrinterAddressChange } from "@/entities/printer-address-change.entity";
import { FarmRepair } from "@/entities/farm-repair.entity";
import { HeartfeltOrderCheck } from "@/entities/heartfelt-order-check.entity";
import { PrinterIdentity } from "@/entities/printer-identity.entity";
import { AddPrinterAddress1796400000022 } from "@/migrations/1796400000022-AddPrinterAddress";
import { AddRepairsAndOrderChecks1796400000023 } from "@/migrations/1796400000023-AddRepairsAndOrderChecks";
import { AddReminders1796400000024 } from "@/migrations/1796400000024-AddReminders";
import { AddDaysOffAndSnooze1796400000025 } from "@/migrations/1796400000025-AddDaysOffAndSnooze";
import { AddBasePrintsAndChecklists1796400000026 } from "@/migrations/1796400000026-AddBasePrintsAndChecklists";
import { AddFarmTime1796400000021 } from "@/migrations/1796400000021-AddFarmTime";
import { FarmAiQuestion } from "@/entities/farm-ai-question.entity";
import { AddFarmAiQuestions1796400000019 } from "@/migrations/1796400000019-AddFarmAiQuestions";
import { FarmCall } from "@/entities/farm-call.entity";
import { AddFarmSummary1796400000018 } from "@/migrations/1796400000018-AddFarmSummary";
import { AddFarmCalls1796400000020 } from "@/migrations/1796400000020-AddFarmCalls";
import { AddFarmAlerts1796400000017 } from "@/migrations/1796400000017-AddFarmAlerts";
import { AddHeartfeltOrderRisk1796400000015 } from "@/migrations/1796400000015-AddHeartfeltOrderRisk";
import { AddAttendedHours1796400000016 } from "@/migrations/1796400000016-AddAttendedHours";
import { AddTangleAutoResume1796400000010 } from "@/migrations/1796400000010-AddTangleAutoResume";
import { AddPrinterColourRange1796400000010 } from "@/migrations/1796400000010-AddPrinterColourRange";
import { AddHeartfeltSentTo1796400000011 } from "@/migrations/1796400000011-AddHeartfeltSentTo";

const databaseFilePath = getDatabaseFilePath();

export const AppDataSource = new DataSource({
  type: "better-sqlite3",
  database: databaseFilePath,
  synchronize: false,
  logging: false,
  entities: [
    Floor,
    FloorPosition,
    Printer,
    Settings,
    User,
    CameraStream,
    Role,
    RefreshToken,
    UserRole,
    Tag,
    PrinterTag,
    PrintJob,
    PrinterMaintenanceLog,
    ApiKey,
    NotificationChannel,
    PrinterFarmState,
    FarmCostSettings,
    FarmOrder,
    FarmOrderItem,
    HeartfeltOrder,
    HeartfeltUnit,
    HeartfeltSyncState,
    HeartfeltStatusEvent,
    HeartfeltOrderRisk,
    FarmLiveSettings,
    FarmAlert,
    FarmAlertSnooze,
    ProductChecklist,
    FarmSummary,
    FarmTime,
    PrinterAddressChange,
    PrinterIdentity,
    FarmRepair,
    HeartfeltOrderCheck,
    FarmAiQuestion,
    FarmCall,
  ],
  migrations: [
    InitSqlite1706829146617,
    PrinterGroup1707494762198,
    ChangePrintCompletionDeletePrinterCascade1708465930665,
    ChangeRoleNameUnique1713300747465,
    RemovePrinterFile1720338804844,
    AddPrinterType1713897879622,
    AddPrinterUsernamePassword1745141688926,
    DropPermissions1766576698569,
    ChangeCameraPrinterOnDeleteSetNull1767278216516,
    DropCustomGcode1767279607392,
    DropPrintCompletions1767291804417,
    DropSettingsFileClean1767352862576,
    ChangeFloorNonUniqueOrder1767370191762,
    RenameGroupToTag1767432108916,
    AddPrintJob1767451444137,
    AddPrinterMaintenanceLog1767909428129,
    AddApiKey1778446203015,
    AddCameraSourceType1796400000000,
    AddNotificationChannel1796400000001,
    AddPrinterFarmState1796400000002,
    AddFarmCosting1796400000003,
    AddFarmOrders1796400000004,
    AddHeartfeltOrders1796400000005,
    AddHeartfeltStatusEvents1796400000006,
    AddHeartfeltPrintFix1796400000007,
    AddPrinterSingleColour1796400000008,
    AddFarmLiveSettings1796400000009,
    AddTangleAutoResume1796400000010,
    AddPrinterColourRange1796400000010,
    AddHeartfeltSentTo1796400000011,
    AddGuestPageAccess1796400000012,
    AddFeederAutoResume1796400000013,
    AddAutoResumeDelays1796400000014,
    AddHeartfeltOrderRisk1796400000015,
    AddAttendedHours1796400000016,
    AddFarmAlerts1796400000017,
    AddFarmSummary1796400000018,
    AddFarmAiQuestions1796400000019,
    AddFarmCalls1796400000020,
    AddFarmTime1796400000021,
    AddPrinterAddress1796400000022,
    AddRepairsAndOrderChecks1796400000023,
    AddReminders1796400000024,
    AddDaysOffAndSnooze1796400000025,
    AddBasePrintsAndChecklists1796400000026,
  ],
  subscribers: [],
});
