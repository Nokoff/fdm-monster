import { MoonrakerClient } from "@/services/moonraker/moonraker.client";
import type { ILoggerFactory } from "@/handlers/logger-factory";
import EventEmitter2 from "eventemitter2";
import { ConfigService } from "@/services/core/config.service";
import type { ISocketLogin } from "@/shared/dtos/socket-login.dto";
import { LoggerService } from "@/handlers/logger";
import { AppConstants } from "@/server.constants";
import { httpToWsUrl } from "@/utils/url.utils";
import type { OctoPrintEventDto } from "@/services/octoprint/dto/octoprint-event.dto";
import { WsMessage } from "@/services/octoprint/octoprint-websocket.adapter";
import { moonrakerEvent } from "@/services/moonraker/constants/moonraker.constants";
import { SOCKET_STATE, SocketState } from "@/shared/dtos/socket-state.type";
import { API_STATE, ApiState } from "@/shared/dtos/api-state.type";
import type { LoginDto } from "@/services/interfaces/login.dto";
import type { ConnectionIdentifyDto } from "@/services/moonraker/dto/websocket/connection-identify.dto";
import type { JsonRpcEventDto } from "@/services/moonraker/dto/websocket/json-rpc-event.dto";
import { KnownPrinterObject } from "@/services/moonraker/dto/objects/printer-objects-list.dto";
import { NotifyStatusUpdate } from "@/services/moonraker/dto/websocket/message.types";
import {
  DisplayStatusObject,
  ExtruderObject,
  FanObject,
  GcodeMoveObject,
  HeaterBedObject,
  HeatersObject,
  IdleTimeoutObject,
  MotionReportObject,
  PauseResumeObject,
  PrintStatsObject,
  StepperEnableObject,
  SystemStatsObject,
  VirtualSdCardObject,
  WebhooksObject,
} from "@/services/moonraker/dto/objects/printer-object.types";
import { PP } from "@/utils/pretty-print.utils";
import type { MoonrakerErrorDto } from "@/services/moonraker/dto/rest/error.dto";
import type { MoonrakerEventDto } from "@/services/moonraker/constants/moonraker-event.dto";
import type { PrinterObjectsQueryDto } from "@/services/moonraker/dto/objects/printer-objects-query.dto";
import type { ConnectionIdentifyResponseDto } from "@/services/moonraker/dto/websocket/connection-identify-response.dto";
import type { FlagsDto } from "@/services/octoprint/dto/printer/flags.dto";
import { MoonrakerType, type FdmCurrentMessageDto } from "@/services/printer-api.interface";
import { Event as WsEvent } from "ws";
import { NotifyServiceStateChangedParams } from "@/services/moonraker/dto/websocket/notify-service-state-changed.params";
import { WebsocketRpcExtendedAdapter } from "@/shared/websocket-rpc-extended.adapter";
import type { IWebsocketAdapter } from "@/services/websocket-adapter.interface";
import { normalizeUrl } from "@/utils/normalize-url";
import { AxiosError } from "axios";

export type SubscriptionType = IdleTimeoutObject &
  PauseResumeObject &
  PrintStatsObject &
  HeatersObject &
  HeaterBedObject &
  ExtruderObject &
  DisplayStatusObject &
  WebhooksObject &
  VirtualSdCardObject &
  GcodeMoveObject &
  StepperEnableObject &
  FanObject &
  MotionReportObject &
  SystemStatsObject;

/** Longest silence before a connection counts as dead */
const SILENT_SOCKET_MS = 30_000;

export class MoonrakerWebsocketAdapter extends WebsocketRpcExtendedAdapter implements IWebsocketAdapter {
  readonly printerType = 1;
  socketState: SocketState = SOCKET_STATE.unopened;
  lastMessageReceivedTimestamp: null | number = null;
  stateUpdated = false;
  stateUpdateTimestamp: null | number = null;
  apiStateUpdated = false;
  apiStateUpdateTimestamp: null | number = null;
  apiState: ApiState = API_STATE.unset;
  // Guaranteed to be set and valid by PrinterApiFactory
  login: LoginDto;
  printerId?: number;
  refreshPrinterObjectsInterval?: NodeJS.Timeout;
  printerObjects: PrinterObjectsQueryDto<SubscriptionType | null> = {
    eventtime: null,
    status: null,
  };
  protected logger: LoggerService;
  private socketURL?: URL;
  private connectionId?: number;
  private lastSetupAt = 0;
  private openedAt = 0;
  /** Time between attempts to reach a printer that is off or dropped its connection */
  reopenDelayMs = 15_000;

  constructor(
    loggerFactory: ILoggerFactory,
    private readonly moonrakerClient: MoonrakerClient,
    private readonly eventEmitter2: EventEmitter2,
    private readonly configService: ConfigService,
    private readonly serverVersion: string,
  ) {
    super(loggerFactory);

    this.logger = loggerFactory(MoonrakerWebsocketAdapter.name);
  }

  get _debugMode() {
    return this.configService.get(AppConstants.debugSocketStatesKey, AppConstants.defaultDebugSocketStates) === "true";
  }

  private get subscriptionObjects() {
    return {
      pause_resume: [],
      idle_timeout: [],
      print_stats: [],
      heaters: [],
      heater_bed: [],
      extruder: [],
      display_status: [],
      webhooks: [],
      virtual_sdcard: [],
      gcode_move: [],
      stepper_enable: [],
      fan: [],
      motion_report: [],
      system_stats: [],
      // custom: position, homed_axes, max_velocity, etc
      // toolhead: [],
    } as {
      [k in KnownPrinterObject]: [];
    };
  }

  /** The connection dropped or the printer could not be reached: nothing else tries again */
  needsReopen() {
    return !this.socket && this.isClosedOrAborted() && Date.now() - this.lastSetupAt >= this.reopenDelayMs;
  }

  needsSetup() {
    return !this.socket && this.socketState === SOCKET_STATE.unopened;
  }

  needsReauth() {
    return false;
  }

  async reauthSession() {}

  registerCredentials(socketLogin: ISocketLogin) {
    const { printerId, loginDto } = socketLogin;
    this.printerId = printerId;
    this.login = loginDto;

    const httpUrlString = normalizeUrl(this.login.printerURL);
    const httpUrl = new URL(httpUrlString);
    const httpUrlPath = httpUrl.pathname;

    const wsUrl = httpToWsUrl(httpUrlString);
    wsUrl.pathname = (httpUrlPath ?? "/") + "websocket";
    this.socketURL = wsUrl;
  }

  open() {
    if (this.socket) {
      throw new Error(`Socket already exists by printerId, ignoring open request`);
    }

    this.openedAt = Date.now();
    this.lastMessageReceivedTimestamp = null;
    super.open(this.socketURL);
  }

  close() {
    clearInterval(this.refreshPrinterObjectsInterval);
    super.close();
  }

  /**
   * Moonraker sends every client a message each second, so silence means the connection is dead, e.g. the printer lost
   * power without closing it. Nothing is written to the socket, so it would otherwise stay open for good.
   */
  dropSilentSocket() {
    const lastSign = this.lastMessageReceivedTimestamp ?? this.openedAt;
    if (!this.socket || Date.now() - lastSign < SILENT_SOCKET_MS) return;
    this.logger.warn(`Printer (${this.printerId}) websocket went silent, connecting again`);
    const socket = this.socket;
    delete this.socket;
    socket.terminate();
    this.setSocketState(SOCKET_STATE.closed);
  }

  async setupSocketSession(): Promise<void> {
    this.lastSetupAt = Date.now();
    // An open socket stays in use, and an unreachable printer keeps showing as such until it answers
    if (!this.socket && !this.isClosedOrAborted()) this.resetSocketState();

    // Can 404 or 503
    // const oneshot = await this.client.getAccessOneshotToken(this.login);
    // this.logger.log(`Oneshot ${oneshot.data.result}`);
    // await this.client.getAccessOneshotToken(this.login);

    await this.moonrakerClient.getApiVersion(this.login).catch((e: AxiosError) => {
      this.setSocketState("aborted");
      this.logger.error(`Printer (${this.printerId}) network or transport error, marking it as unreachable; ${e}`);
      this.setApiState("noResponse");

      throw e;
    });
    this.setApiState(API_STATE.responding);

    await this.updateCurrentStateSafely();
    // Deleted or disabled while waiting for the printer
    if (!this.eventEmittingAllowed) return;

    if (this.refreshPrinterObjectsInterval) {
      clearInterval(this.refreshPrinterObjectsInterval);
    }
    this.refreshPrinterObjectsInterval = setInterval(async () => {
      this.dropSilentSocket();
      await this.updateCurrentStateSafely();
    }, 15000);
  }

  emitEventSync(event: string, payload: any) {
    if (!this.eventEmittingAllowed) {
      return;
    }

    this.eventEmitter2.emit(moonrakerEvent(event), {
      event,
      payload,
      printerId: this.printerId,
    } as OctoPrintEventDto);
  }

  resetSocketState() {
    this.setSocketState("unopened");
    this.setApiState("unset");
  }

  isClosedOrAborted() {
    return this.socketState === SOCKET_STATE.closed || this.socketState === SOCKET_STATE.aborted;
  }

  protected async afterOpened(_: WsEvent): Promise<void> {
    this.setSocketState(SOCKET_STATE.opened);

    try {
      const response = await this.sendRequest<ConnectionIdentifyResponseDto, ConnectionIdentifyDto>({
        jsonrpc: "2.0",
        method: "server.connection.identify",
        params: {
          client_name: "Heartfelt Creations Print Farm",
          version: this.serverVersion,
          type: "other",
          url: AppConstants.githubUrl,
        },
        id: 1,
      });
      this.connectionId = response.result.connection_id;
    } catch (e) {
      this.logger.error(`Could not identify to Moonraker: ${(e as Error).message}`);
      return;
    }
    await this.subscribe();
  }

  /** Asks for live updates of the printer objects. Klipper forgets this when it restarts. */
  private async subscribe(): Promise<void> {
    if (!this.socket || this.connectionId === undefined) return;
    try {
      const query: Partial<Record<KnownPrinterObject, []>> = this.subscriptionObjects;

      const result = await this.moonrakerClient.postSubscribePrinterObjects<PrinterObjectsQueryDto<SubscriptionType>>(
        this.login,
        this.connectionId,
        query,
      );
      this.printerObjects = result.data.result;
      await this.emitCurrentEvent(this.printerObjects as PrinterObjectsQueryDto<SubscriptionType>);
    } catch (e) {
      const ae = e as MoonrakerErrorDto;
      if (ae.isAxiosError) {
        if (ae.response?.status === 503) {
          // shutdown, we should probably mark this host as problematic
          this.logger.warn(`Klipper host issue ${PP(ae.response.data?.error?.message)}`);
        } else if (ae.response?.status === 404) {
          this.logger.error("Error while afterOpened (404) - usually this means Moonraker is still starting");
        }
        this.setApiState(API_STATE.noResponse);
        return;
      }

      this.logger.error("Unknown error while afterOpened");
      this.setApiState(API_STATE.noResponse);
    }
  }

  protected async onEventMessage(event: JsonRpcEventDto): Promise<void> {
    this.lastMessageReceivedTimestamp = Date.now();

    if (this.socketState !== SOCKET_STATE.authenticated) {
      this.setSocketState("authenticated");
    }

    const eventName = event.method;
    if (this._debugMode) {
      this.logger.log(`RX Msg ${eventName} ${JSON.stringify(event.params)?.substring(0, 80)}...`);
    }

    // Emit the message to the event bus
    const payload = event.params?.length ? event.params[0] : undefined;

    if (eventName === "notify_service_state_changed") {
      if (!event.params) {
        // We dont understand the service changed...
        this.logger.error("Received 'notify_service_state_changed' but service indicators params were undefined");
        return;
      }
      const serviceChanged = event.params[0] as NotifyServiceStateChangedParams;
      if (
        serviceChanged.klipper?.active_state ||
        serviceChanged.klipper_mcu?.active_state ||
        serviceChanged.moonraker?.active_state
      ) {
        this.logger.log("Received notify_service_state_changed, reloading Moonraker printer objects");
        await this.setupSocketSession();
      }
      return;
    }
    if (eventName === "notify_klippy_ready") {
      this.logger.log("Received notify_klippy_ready, reloading Moonraker printer objects");
      await this.setupSocketSession();
      return await this.subscribe();
    }
    if (eventName === "notify_klippy_disconnected") {
      this.logger.log("Received notify_klippy_disconnected, reloading Moonraker printer objects");
      return await this.setupSocketSession();
    }
    if (eventName === "notify_klippy_shutdown") {
      this.logger.log("Received notify_klippy_shutdown, reloading Moonraker printer objects");
      return await this.setupSocketSession();
    }

    if (eventName === "notify_status_update") {
      if (!event.params) {
        // We dont understand the service changed...
        this.logger.error("Received 'notify_status_update' but service indicators params were undefined");
        return;
      }

      const [data, eventtime] = (event as NotifyStatusUpdate<SubscriptionType>).params!;

      const subState = Object.keys(data)[0] as keyof SubscriptionType;
      if (
        Object.keys((this.printerObjects as PrinterObjectsQueryDto<SubscriptionType>).status ?? {}).includes(subState)
      ) {
        // Moonraker sends only the changed fields of each object (e.g. print_stats: { print_duration }), so merge per
        // object; a shallow merge drops print_stats.state and every Klipper printer then reads as offline
        const status = { ...this.printerObjects.status } as Record<string, any>;
        for (const [key, value] of Object.entries(data as Record<string, any>)) {
          const previous = status[key];
          status[key] =
            value && typeof value === "object" && !Array.isArray(value) && previous && typeof previous === "object"
              ? { ...previous, ...value }
              : value;
        }
        this.printerObjects.status = status as typeof this.printerObjects.status;
        this.printerObjects.eventtime = eventtime;
        await this.emitCurrentEvent(this.printerObjects);
      } else {
        this.logger.warn(`Substate ${subState} unknown`);
      }
      return;
    }

    await this.emitEvent(eventName, payload);
  }

  protected async afterClosed(event: any) {
    // A socket that was already replaced or closed on purpose; it must not take the new one down
    if (event?.target && event.target !== this.socket) return;
    this.setSocketState("closed");
    delete this.socket;
    await this.emitEvent(WsMessage.WS_CLOSED, "connection closed");
  }

  protected async onError(error: any) {
    if (error?.target && error.target !== this.socket) return;
    this.setSocketState("error");
    await this.emitEvent(WsMessage.WS_ERROR, error?.length ? error : "connection error");
  }

  private async updateCurrentStateSafely() {
    try {
      const query: Partial<Record<KnownPrinterObject, []>> = this.subscriptionObjects;
      const objects = await this.moonrakerClient.getPrinterObjectsQuery<PrinterObjectsQueryDto<SubscriptionType>>(
        this.login,
        query,
      );
      this.printerObjects = objects.data.result;
      this.setApiState(API_STATE.responding);
      return await this.emitCurrentEvent(this.printerObjects as PrinterObjectsQueryDto<SubscriptionType>);
    } catch (e) {
      // Could be network transient error, klippy error, or Moonraker host problem. All scenarios require a different approach.
      // transient: we should retry and if happening regularly report this host as problematic
      // klippy error (503): we should definitely clear up and report this as error
      // Moonraker host error: this means the socket has to be completely shut down
      const castError = e as MoonrakerErrorDto;
      if (castError.isAxiosError) {
        if (castError?.response?.status == 503) {
          this.printerObjects.status = null;
          this.printerObjects.eventtime = Date.now();
          return await this.emitCurrentEvent(this.printerObjects);
        }
        this.logger.error("Could not update Moonraker printer objects due to a request error");
        this.setApiState(API_STATE.noResponse);
        return;
      }

      this.logger.error(`Could not update Moonraker current due to an unknown error`);
      this.setApiState(API_STATE.noResponse);
    }
  }

  private async emitCurrentEvent(printerObject: PrinterObjectsQueryDto<SubscriptionType | null>) {
    const originalKlipperObjects = printerObject.status;

    // When klipper not connected expect lots of 503
    // operational => no gcode or file being processed, but properly connected (klipper connected?)
    // notify_klippy_ready,  notify_klippy_shutdown, notify_klippy_disconnected, notify_service_state_changed
    // stop klipper: notify_klippy_disconnected: notify_service_state_changed

    // Better to move this to socket and determine operational, error message there
    // https://github.com/Arksine/moonraker/blob/ba9428558adc70ed8cb3cdcea1723358ead23741/moonraker/components/octoprint_compat.py#L303
    const flags = {
      operational: false,
      printing: false,
      cancelling: false,
      pausing: false,
      paused: false,
      resuming: false,
      finishing: false,
      closedOrError: false,
      error: false,
      ready: false,
      sdReady: false,
    } as FlagsDto;
    let filename = "";
    let printTime = null;

    let stateText = "Unset";
    let error = "";
    let completion: number | null = null;

    if (originalKlipperObjects != null) {
      stateText = originalKlipperObjects.display_status?.message;
      if (originalKlipperObjects.print_stats?.state?.length) {
        const systemState = originalKlipperObjects.webhooks;
        const printState = originalKlipperObjects.print_stats.state;

        const idleState = originalKlipperObjects.idle_timeout?.state;
        filename = originalKlipperObjects.print_stats.filename;
        printTime = originalKlipperObjects.print_stats.print_duration;

        flags.operational = systemState.state === "ready";

        if (flags.operational) {
          flags.printing = printState === "printing";
          flags.paused = printState === "paused";
          flags.ready = printState === "standby" && idleState !== "Printing";
          flags.sdReady = true;
        } else {
          flags.error = true;
          stateText = "Klipper reports: " + (systemState.state ?? "unknown")?.toUpperCase();
        }
      }

      completion = (originalKlipperObjects.display_status?.progress ?? 0) * 100.0;
    }

    const currentMessage: FdmCurrentMessageDto = {
      progress: {
        printTime,
        completion,
      },
      state: {
        text: stateText,
        error,
        flags,
      },
      job: {
        file: {
          name: filename,
          path: filename,
        },
      },
    };

    await this.emitEvent("notify_status_update", originalKlipperObjects);
    await this.emitEvent("current", currentMessage);
  }

  private async emitEvent(event: string, payload?: any) {
    if (!this.eventEmittingAllowed) {
      return;
    }

    await this.eventEmitter2.emitAsync(moonrakerEvent(event), {
      event,
      payload,
      printerId: this.printerId,
      printerType: MoonrakerType,
    } as MoonrakerEventDto);
  }

  private setSocketState(state: SocketState) {
    this.socketState = state;
    this.stateUpdated = true;
    this.stateUpdateTimestamp = Date.now();
    if (this._debugMode) {
      this.logger.log(`${this.printerId} Socket state updated to: ` + state);
    }
    this.emitEventSync(WsMessage.WS_STATE_UPDATED, state);
  }

  private setApiState(state: ApiState) {
    if (state === API_STATE.globalKey) {
      throw new Error("GlobalKey is an invalid WS state for Moonraker");
    }
    this.apiState = state;
    this.apiStateUpdated = true;
    this.apiStateUpdateTimestamp = Date.now();
    if (this._debugMode) {
      this.logger.log(`${this.printerId} API state updated to: ` + state);
    }
    this.emitEventSync(WsMessage.API_STATE_UPDATED, state);
  }
}
