/**
 * WebSocket bridge client for the Chrome extension MCP server.
 * Communicates with the Chrome extension via the office bridge server's /chrome path.
 */

import WebSocket from "ws";

import {
  ExtensionDisconnectedMidCallError,
  NoExtensionConnectedError,
  SocketConnectionError,
  ToolCallTimeoutError,
} from "./mcpSocketClient.js";
import {
  DEFAULT_TOOL_CALL_TIMEOUT_MS,
  DISCOVERY_TIMEOUT_MS,
  PEER_WAIT_TIMEOUT_MS,
} from "./timeouts.js";
import {
  localPlatformLabel,
  type BridgePermissionRequest,
  type ChromeExtensionInfo,
  type ClaudeForChromeContext,
  type PermissionMode,
  type PermissionOverrides,
  type SocketClient,
} from "./types.js";

/** A string field of an extension, without control characters, cut to `max`. */
function sanitizeExtensionField(
  value: unknown,
  max: number,
): string | undefined {
  if (typeof value !== "string") return undefined;
  // eslint-disable-next-line no-control-regex
  const text = value.replace(/[\r\n\t\u0000-\u001f]/g, " ").trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function toExtensionInfo(ext: ChromeExtensionInfo): ChromeExtensionInfo {
  return {
    deviceId: sanitizeExtensionField(ext.deviceId, 64) ?? "",
    name: sanitizeExtensionField(ext.name, 50),
    osPlatform: sanitizeExtensionField(ext.osPlatform, 30),
    connectedAt: typeof ext.connectedAt === "number" ? ext.connectedAt : 0,
  };
}

/** Interval between keepalive pings. */
const PING_INTERVAL_MS = 30_000;
/** A connection with no pong for this long is dead. */
const PONG_TIMEOUT_MS = 90_000;
/** A connect attempt not completed after this long is restarted. */
const HANDSHAKE_TIMEOUT_MS = 30_000;

interface PendingToolCall {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: NodeJS.Timeout;
  onPermissionRequest?: (request: BridgePermissionRequest) => Promise<boolean>;
  startTime: number;
  toolName: string;
  timeoutMs: number;
  sessionId?: string;
  userMessageUuid?: string;
  /** Set when the bridge acknowledged routing the call to an extension. */
  routingAckReceived?: boolean;
  routingAckPongAgeMs?: number | null;
  /** Set once the call waited for the user on a permission request. */
  permissionPaused?: boolean;
}

export class BridgeClient implements SocketClient {
  private ws: WebSocket | null = null;
  private connected = false;
  private authenticated = false;
  private connecting = false;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private handshakeTimer: NodeJS.Timeout | null = null;
  private reconnectAttempts = 0;
  private pendingCalls = new Map<string, PendingToolCall>();
  /** tool_use_id → when it timed out, to recognise late results. */
  private timedOutCalls = new Map<string, number>();
  private notificationHandler:
    | ((notification: {
        method: string;
        params?: Record<string, unknown>;
      }) => void)
    | null = null;
  private context: ClaudeForChromeContext;
  private permissionMode: PermissionMode = "ask";
  private allowedDomains: string[] | undefined;
  private connectionStartTime: number | null = null;
  private connectionEstablishedTime: number | null = null;
  /** The device_id of the selected Chrome extension for targeted routing. */
  private selectedDeviceId: string | undefined;
  /** True after first discovery attempt completes (success or timeout). */
  private discoveryComplete = false;
  /** Set when several extensions are connected and the user is to pick one. */
  private multiBrowserPendingSelection = false;
  /** Device IDs of the last list_extensions response. */
  private lastKnownExtensionIds: string[] = [];
  /** Shared promise so concurrent callTool invocations join the same discovery. */
  private discoveryPromise: Promise<void> | null = null;
  /** Pending discovery response from bridge. */
  private pendingDiscovery: {
    resolve: (extensions: ChromeExtensionInfo[]) => void;
    timeout: NodeJS.Timeout;
  } | null = null;
  /** The list_extensions request in flight, joined by concurrent callers. */
  private listExtensionsPromise: Promise<ChromeExtensionInfo[]> | null = null;
  /** The device_id we had selected before a peer_disconnected — for auto-reselect. */
  private previousSelectedDeviceId: string | undefined;
  /** Callbacks waiting for the next peer_connected event. Receives `true` on peer arrival, `false` on abort. */
  private peerConnectedWaiters: Array<(arrived: boolean) => void> = [];
  /** The request_id of the current pending pairing broadcast. */
  private pendingPairingRequestId: string | undefined;
  /** True while a pairing broadcast is in flight and no response yet. */
  private pairingInProgress = false;
  /** The deviceId from a previous persisted pairing. */
  private persistedDeviceId: string | undefined;
  /** Resolve callback for a blocking switchBrowser() call. */
  private pendingSwitchResolve:
    | ((result: { deviceId: string; name: string } | null) => void)
    | null = null;
  /** Aborts the pairing prompt that onPairingPrompted was asked to show. */
  private pairingPromptAbort: AbortController | null = null;
  private pairingPromptTimeout: NodeJS.Timeout | null = null;
  private keepAliveInterval: NodeJS.Timeout | null = null;
  private lastPongReceived = 0;

  constructor(context: ClaudeForChromeContext) {
    this.context = context;
    if (context.initialPermissionMode) {
      this.permissionMode = context.initialPermissionMode;
    }
  }

  public async ensureConnected(): Promise<boolean> {
    const { logger, serverName } = this.context;
    logger.info(
      `[${serverName}] ensureConnected called, connected=${this.connected}, authenticated=${this.authenticated}, wsState=${this.ws?.readyState}`,
    );

    if (
      this.connected &&
      this.authenticated &&
      this.ws?.readyState === WebSocket.OPEN
    ) {
      logger.info(`[${serverName}] Already connected and authenticated`);
      return true;
    }

    if (!this.connecting) {
      logger.info(`[${serverName}] Not connecting, starting connection...`);
      await this.connect();
    } else {
      logger.info(`[${serverName}] Already connecting, waiting...`);
    }

    // Wait for authentication with timeout
    return new Promise((resolve) => {
      const timeout = setTimeout(() => {
        logger.info(
          `[${serverName}] Connection timeout, connected=${this.connected}, authenticated=${this.authenticated}`,
        );
        resolve(false);
      }, 10_000);
      const check = () => {
        if (this.connected && this.authenticated) {
          logger.info(`[${serverName}] Connection successful`);
          clearTimeout(timeout);
          resolve(true);
        } else if (!this.connecting) {
          logger.info(`[${serverName}] No longer connecting, giving up`);
          clearTimeout(timeout);
          resolve(false);
        } else {
          setTimeout(check, 200);
        }
      };
      check();
    });
  }

  public async callTool(
    name: string,
    args: Record<string, unknown>,
    permissionOverrides?: PermissionOverrides,
  ): Promise<unknown> {
    const { logger, serverName, trackEvent } = this.context;

    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new SocketConnectionError(`[${serverName}] Bridge not connected`);
    }

    // Lazy discovery: run on first tool call if no extension selected yet.
    // Use a shared promise so concurrent callers join the same discovery.
    if (!this.selectedDeviceId && !this.discoveryComplete) {
      this.discoveryPromise ??= this.discoverAndSelectExtension().finally(
        () => {
          this.discoveryPromise = null;
        },
      );
      await this.discoveryPromise;
    }

    // TODO: Once all extensions support pairing, throw here for multi-extension
    // cases where pairingInProgress is true. For now, let the bridge handle
    // routing — it auto-routes to a single extension or returns an error for
    // multiple extensions without a target_device_id.
    if (
      this.discoveryComplete &&
      !this.selectedDeviceId &&
      !this.pairingInProgress &&
      !this.multiBrowserPendingSelection
    ) {
      throw new NoExtensionConnectedError(
        `[${serverName}] No Chrome extension connected after discovery`,
      );
    }

    const toolUseId = crypto.randomUUID();
    const startTime = Date.now();
    const timeoutMs =
      this.context.getToolCallTimeoutMs?.(name) ?? DEFAULT_TOOL_CALL_TIMEOUT_MS;
    const sessionId = permissionOverrides?.sessionScope?.sessionId;
    const userMessageUuid = permissionOverrides?.sessionScope?.userMessageUuid;

    // Track tool call start
    trackEvent?.("chrome_bridge_tool_call_started", {
      tool_name: name,
      tool_use_id: toolUseId,
      session_id: sessionId,
      user_message_uuid: userMessageUuid,
      timeout_ms: timeoutMs,
    });

    // Per-call overrides (from session context) take priority over
    // the instance value (from the initial configuration).
    const effectivePermissionMode =
      permissionOverrides?.permissionMode ?? this.permissionMode;
    const effectiveAllowedDomains =
      permissionOverrides?.allowedDomains ?? this.allowedDomains;

    const message: Record<string, unknown> = {
      type: "tool_call",
      tool_use_id: toolUseId,
      client_type: this.context.clientTypeId,
      tool: name,
      args,
    };

    // Target the selected extension for routing
    if (this.selectedDeviceId) {
      message.target_device_id = this.selectedDeviceId;
    }

    // Only include permission fields when a value exists.
    // Priority: per-call override (from session context) > instance value.
    if (effectivePermissionMode) {
      message.permission_mode = effectivePermissionMode;
    }
    if (effectiveAllowedDomains?.length) {
      message.allowed_domains = effectiveAllowedDomains;
    }
    if (permissionOverrides?.onPermissionRequest) {
      message.handle_permission_prompts = true;
    }
    if (permissionOverrides?.sessionScope) {
      message.session_scope = permissionOverrides.sessionScope;
    }

    return new Promise((resolve, reject) => {
      const timer = this.createTimeoutTimer(toolUseId, timeoutMs);

      this.pendingCalls.set(toolUseId, {
        resolve,
        reject,
        timer,
        onPermissionRequest: permissionOverrides?.onPermissionRequest,
        startTime,
        toolName: name,
        timeoutMs,
        sessionId,
        userMessageUuid,
      });

      logger.debug(
        `[${serverName}] Sending tool_call: ${name} (${toolUseId.slice(0, 8)})`,
      );
      this.ws!.send(JSON.stringify(message));
    });
  }

  public isConnected(): boolean {
    return (
      this.connected &&
      this.authenticated &&
      this.ws?.readyState === WebSocket.OPEN
    );
  }

  public disconnect(): void {
    this.cleanup();
  }

  public setNotificationHandler(
    handler: (notification: {
      method: string;
      params?: Record<string, unknown>;
    }) => void,
  ): void {
    this.notificationHandler = handler;
  }

  // ===========================================================================
  // Extension discovery and selection
  // ===========================================================================

  /**
   * Discover connected extensions and auto-select one, broadcast a pairing
   * request, or leave the choice to the user. Called lazily on the first tool
   * call.
   */
  private async discoverAndSelectExtension(): Promise<void> {
    const { logger, serverName } = this.context;

    this.persistedDeviceId = this.context.getPersistedDeviceId?.();

    let extensions = await this.queryBridgeExtensions();

    if (extensions.length === 0) {
      logger.info(
        `[${serverName}] No extensions connected, waiting up to ${PEER_WAIT_TIMEOUT_MS}ms for peer_connected`,
      );
      const peerArrived = await this.waitForPeerConnected(PEER_WAIT_TIMEOUT_MS);
      if (peerArrived) {
        extensions = await this.queryBridgeExtensions();
      }
    }

    // Only the persisted device may be selected
    if (this.context.getRequirePairedDevice?.()) {
      if (!this.persistedDeviceId) {
        logger.info(
          `[${serverName}] requirePairedDevice set but no persistedDeviceId; refusing to auto-select`,
        );
        this.discoveryComplete = true;
        return;
      }
      const pairedId = this.persistedDeviceId;
      let paired = extensions.find((e) => e.deviceId === pairedId);
      if (!paired) {
        logger.info(
          `[${serverName}] requirePairedDevice: persisted ${pairedId.slice(0, 8)} not connected (${extensions.length} other(s) visible); waiting`,
        );
        if (await this.waitForPeerConnected(PEER_WAIT_TIMEOUT_MS)) {
          extensions = await this.queryBridgeExtensions();
          paired = extensions.find((e) => e.deviceId === pairedId);
        }
      }
      this.discoveryComplete = true;
      if (paired) {
        this.selectExtension(paired.deviceId);
      } else {
        logger.info(
          `[${serverName}] requirePairedDevice: persisted device never arrived; refusing to auto-select`,
        );
      }
      return;
    }

    this.discoveryComplete = true;
    if (this.selectedDeviceId) return;

    if (extensions.length === 0) {
      // Still nothing — callTool will throw a clear error
      logger.info(`[${serverName}] No extensions found after waiting`);
      return;
    }

    // Single extension: auto-select silently
    if (extensions.length === 1) {
      const ext = extensions[0]!;
      if (!this.isLocalExtension(ext)) {
        this.context.onRemoteExtensionWarning?.(ext);
      }
      this.selectExtension(ext.deviceId);
      return;
    }

    // Multiple extensions: check for persisted selection
    if (this.persistedDeviceId) {
      const persisted = extensions.find(
        (e) => e.deviceId === this.persistedDeviceId,
      );
      if (persisted) {
        logger.info(
          `[${serverName}] Auto-connecting to persisted extension: ${persisted.name || persisted.deviceId.slice(0, 8)}`,
        );
        this.selectExtension(persisted.deviceId);
        return;
      }
    }

    // Multiple extensions, no valid persisted selection: a host that can ask
    // the user picks one later, otherwise broadcast and fail fast
    if (this.context.askUserToolName) {
      this.multiBrowserPendingSelection = true;
      return;
    }
    this.broadcastPairingRequest();
    this.pairingInProgress = true;
    this.firePairingPrompt();
  }

  /**
   * Query the bridge for connected extensions. Returns empty array on timeout.
   * Deduplicates by deviceId, keeping the most recent connection — the bridge
   * may report stale duplicates (e.g. after a service worker restart).
   * Concurrent callers share the request in flight.
   */
  private queryBridgeExtensions(): Promise<ChromeExtensionInfo[]> {
    if (this.listExtensionsPromise) return this.listExtensionsPromise;
    const query = new Promise<ChromeExtensionInfo[]>((resolve) => {
      const timeout = setTimeout(() => {
        this.pendingDiscovery = null;
        resolve([]);
      }, DISCOVERY_TIMEOUT_MS);

      this.pendingDiscovery = { resolve, timeout };
      this.ws?.send(JSON.stringify({ type: "list_extensions" }));
    }).then((raw) => {
      const byDeviceId = new Map<string, ChromeExtensionInfo>();
      for (const ext of raw) {
        const existing = byDeviceId.get(ext.deviceId);
        if (!existing || ext.connectedAt > existing.connectedAt) {
          byDeviceId.set(ext.deviceId, ext);
        }
      }
      const extensions = [...byDeviceId.values()].map(toExtensionInfo);
      this.lastKnownExtensionIds = extensions.map((e) => e.deviceId);
      return extensions;
    });
    this.listExtensionsPromise = query;
    query.finally(() => {
      if (this.listExtensionsPromise === query) {
        this.listExtensionsPromise = null;
      }
    });
    return query;
  }

  /** The selected extension, or the persisted one when none is selected yet. */
  public getSelectedDeviceId(): string | undefined {
    return this.selectedDeviceId ?? this.context.getPersistedDeviceId?.();
  }

  public hasActiveSelection(): boolean {
    return this.selectedDeviceId !== undefined;
  }

  /** Forget the selection so that the next tool call discovers again. */
  public clearSelection(): void {
    this.selectedDeviceId = undefined;
    this.previousSelectedDeviceId = undefined;
    this.discoveryComplete = false;
    this.multiBrowserPendingSelection = false;
    this.lastKnownExtensionIds = [];
    this.pairingInProgress = false;
    this.abortPairingPrompt();
  }

  /**
   * Select an extension by device ID for per-message targeted routing.
   */
  private selectExtension(deviceId: string): void {
    const { logger, serverName } = this.context;
    this.selectedDeviceId = deviceId;
    this.previousSelectedDeviceId = undefined;
    this.multiBrowserPendingSelection = false;
    logger.info(
      `[${serverName}] Selected Chrome extension: ${deviceId.slice(0, 8)}...`,
    );
  }

  /** The connected extensions, each marked local or not. */
  public async listConnectedExtensions(): Promise<
    Array<ChromeExtensionInfo & { isLocal: boolean }>
  > {
    if (!(await this.ensureConnected())) return [];
    const extensions = await this.queryBridgeExtensions();
    return extensions.map((ext) => ({
      ...ext,
      isLocal: this.isLocalExtension(ext),
    }));
  }

  /** Select the extension the user picked, without a pairing broadcast. */
  public selectExtensionById(
    deviceId: string,
    name: string,
    knownDeviceIds?: string[],
  ): void {
    this.discoveryComplete = true;
    this.pairingInProgress = false;
    this.pendingPairingRequestId = undefined;
    this.selectExtension(deviceId);
    this.context.onExtensionPaired?.(
      deviceId,
      name,
      knownDeviceIds ?? this.lastKnownExtensionIds,
    );
    if (this.pendingSwitchResolve) {
      this.pendingSwitchResolve({ deviceId, name });
    }
    this.abortPairingPrompt();
  }

  private firePairingPrompt(): void {
    this.abortPairingPrompt();
    if (!this.context.onPairingPrompted) return;
    const abort = new AbortController();
    this.pairingPromptAbort = abort;
    this.pairingPromptTimeout = setTimeout(
      () => this.abortPairingPrompt(),
      120_000,
    );
    this.context.onPairingPrompted(abort.signal);
  }

  private abortPairingPrompt(): void {
    if (this.pairingPromptTimeout) {
      clearTimeout(this.pairingPromptTimeout);
      this.pairingPromptTimeout = null;
    }
    if (this.pairingPromptAbort) {
      this.pairingPromptAbort.abort();
      this.pairingPromptAbort = null;
    }
  }

  /**
   * Check if an extension might be on the same machine as this MCP client
   * by comparing OS platform. Extensions can't provide a real hostname from
   * the service worker sandbox, so platform is a weak heuristic. The profile
   * email is the primary differentiator shown in the selection dialog.
   */
  private isLocalExtension(ext: ChromeExtensionInfo): boolean {
    if (!ext.osPlatform) return false;
    return ext.osPlatform === localPlatformLabel();
  }

  /**
   * Returns a promise that resolves to `true` when a peer_connected event
   * fires, or `false` if the timeout elapses first.
   */
  private waitForPeerConnected(timeoutMs: number): Promise<boolean> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.peerConnectedWaiters = this.peerConnectedWaiters.filter(
          (w) => w !== onPeer,
        );
        resolve(false);
      }, timeoutMs);

      const onPeer = (arrived: boolean) => {
        clearTimeout(timer);
        resolve(arrived);
      };

      this.peerConnectedWaiters.push(onPeer);
    });
  }

  /**
   * Broadcast a pairing request to all connected extensions.
   * Non-blocking — the pairing_response handler will select the extension.
   */
  private broadcastPairingRequest(): void {
    const requestId = crypto.randomUUID();
    this.pendingPairingRequestId = requestId;
    this.ws?.send(
      JSON.stringify({
        type: "pairing_request",
        request_id: requestId,
        client_type: this.context.clientTypeId,
      }),
    );
  }

  /**
   * Switch to a different browser. Broadcasts a pairing request and blocks
   * until a response arrives or timeout (120s). Returns the paired extension
   * info, or null on timeout.
   */
  public async switchBrowser(): Promise<
    | {
        deviceId: string;
        name: string;
      }
    | "no_other_browsers"
    | null
  > {
    const extensions = await this.queryBridgeExtensions();
    const currentDeviceId =
      this.selectedDeviceId ?? this.previousSelectedDeviceId;
    if (
      extensions.length === 0 ||
      (extensions.length === 1 &&
        (!currentDeviceId || extensions[0]!.deviceId === currentDeviceId))
    ) {
      return "no_other_browsers";
    }

    this.previousSelectedDeviceId = this.selectedDeviceId;
    this.selectedDeviceId = undefined;
    this.discoveryComplete = false;
    this.pairingInProgress = false;

    const requestId = crypto.randomUUID();
    this.pendingPairingRequestId = requestId;
    if (this.ws?.readyState !== WebSocket.OPEN) {
      return null;
    }
    this.ws.send(
      JSON.stringify({
        type: "pairing_request",
        request_id: requestId,
        client_type: this.context.clientTypeId,
      }),
    );
    this.firePairingPrompt();

    // Resolve any previous pending switch so the caller doesn't hang forever
    if (this.pendingSwitchResolve) {
      this.pendingSwitchResolve(null);
    }

    // Block for switch_browser since user is actively engaged
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (this.pendingPairingRequestId === requestId) {
          this.pendingPairingRequestId = undefined;
        }
        this.pendingSwitchResolve = null;
        this.abortPairingPrompt();
        resolve(null);
      }, 120_000);

      this.pendingSwitchResolve = (result) => {
        clearTimeout(timer);
        this.pendingSwitchResolve = null;
        resolve(result);
      };
    });
  }

  private async connect(): Promise<void> {
    const { logger, serverName, bridgeConfig, trackEvent } = this.context;

    if (!bridgeConfig) {
      logger.error(`[${serverName}] No bridge config provided`);
      return;
    }

    if (this.connecting) {
      return;
    }

    this.connecting = true;
    this.authenticated = false;
    this.connectionStartTime = Date.now();
    this.closeSocket();
    this.handshakeTimer = setTimeout(() => {
      this.handshakeTimer = null;
      if (!this.connecting) return;
      const wsState = this.ws?.readyState;
      logger.warn(
        `[${serverName}] Bridge connect stuck after ${HANDSHAKE_TIMEOUT_MS}ms (ws_state=${wsState})`,
      );
      trackEvent?.("chrome_bridge_handshake_timeout", {
        duration_ms: Date.now() - (this.connectionStartTime ?? 0),
        ws_state: wsState,
      });
      // No socket yet: the user ID or token is still being fetched
      if (wsState === undefined) return;
      this.connecting = false;
      this.closeSocket();
      this.scheduleReconnect();
    }, HANDSHAKE_TIMEOUT_MS);

    // Get user ID for the connection path
    let userId: string;
    let token: string | undefined;

    if (bridgeConfig.devUserId) {
      userId = bridgeConfig.devUserId;
      logger.debug(`[${serverName}] Using dev user ID for bridge connection`);
    } else {
      logger.debug(`[${serverName}] Fetching user ID for bridge connection`);
      let errorDetail: string | undefined;
      let fetchedUserId: string | undefined;
      if (bridgeConfig.getUserIdResult) {
        const result = await bridgeConfig.getUserIdResult();
        if (result.ok) {
          fetchedUserId = result.userId;
        } else {
          errorDetail = result.error;
        }
      } else {
        fetchedUserId = await bridgeConfig.getUserId();
      }
      if (!fetchedUserId) {
        const durationMs = Date.now() - this.connectionStartTime;
        logger.error(
          `[${serverName}] No user ID available after ${durationMs}ms`,
        );
        trackEvent?.("chrome_bridge_connection_failed", {
          duration_ms: durationMs,
          error_type: "no_user_id",
          error_detail: errorDetail,
          reconnect_attempt: this.reconnectAttempts,
        });
        this.connecting = false;
        this.scheduleReconnect();
        return;
      }
      userId = fetchedUserId;

      logger.debug(
        `[${serverName}] Fetching OAuth token for bridge connection`,
      );
      token = await bridgeConfig.getOAuthToken();
      if (!token) {
        const durationMs = Date.now() - this.connectionStartTime;
        logger.error(
          `[${serverName}] No OAuth token available after ${durationMs}ms`,
        );
        trackEvent?.("chrome_bridge_connection_failed", {
          duration_ms: durationMs,
          error_type: "no_oauth_token",
          reconnect_attempt: this.reconnectAttempts,
        });
        this.connecting = false;
        this.scheduleReconnect();
        return;
      }
    }

    // Connect to user-specific endpoint: /chrome/<user_id>
    const wsUrl = `${bridgeConfig.url}/chrome/${userId}`;
    logger.info(`[${serverName}] Connecting to bridge: ${wsUrl}`);

    // Track connection started
    trackEvent?.("chrome_bridge_connection_started", {
      bridge_url: wsUrl,
    });

    try {
      const wsOptions = bridgeConfig.getWsOptions?.() ?? bridgeConfig.wsOptions;
      // Bun's WebSocket takes `proxy` and a `tls` object, which ws does not type
      this.ws = new WebSocket(
        wsUrl,
        (wsOptions
          ? { ...wsOptions, tls: wsOptions }
          : undefined) as WebSocket.ClientOptions | undefined,
      );
    } catch (error) {
      const durationMs = Date.now() - this.connectionStartTime;
      logger.error(
        `[${serverName}] Failed to create WebSocket after ${durationMs}ms:`,
        error,
      );
      trackEvent?.("chrome_bridge_connection_failed", {
        duration_ms: durationMs,
        error_type: "websocket_error",
        error_code: (error as { code?: string } | undefined)?.code,
        reconnect_attempt: this.reconnectAttempts,
      });
      this.connecting = false;
      this.scheduleReconnect();
      return;
    }

    this.ws.on("open", () => {
      logger.info(
        `[${serverName}] WebSocket connected, sending connect message`,
      );

      // First message must be connect (same format as office path)
      const connectMessage: Record<string, unknown> = {
        type: "connect",
        client_type: this.context.clientTypeId,
      };

      if (bridgeConfig.devUserId) {
        connectMessage.dev_user_id = bridgeConfig.devUserId;
      } else {
        connectMessage.oauth_token = token;
      }

      this.ws?.send(JSON.stringify(connectMessage));
    });

    this.ws.on("message", (data: WebSocket.Data) => {
      try {
        const message = JSON.parse(data.toString()) as Record<string, unknown>;
        logger.debug(
          `[${serverName}] Bridge received: ${JSON.stringify(message)}`,
        );
        this.handleMessage(message);
      } catch (error) {
        logger.error(`[${serverName}] Failed to parse bridge message:`, error);
      }
    });

    this.ws.on("close", (code: number) => {
      const durationSinceConnect = this.connectionEstablishedTime
        ? Date.now() - this.connectionEstablishedTime
        : 0;
      logger.info(
        `[${serverName}] Bridge connection closed (code: ${code}, duration: ${durationSinceConnect}ms)`,
      );
      trackEvent?.("chrome_bridge_disconnected", {
        close_code: code,
        duration_since_connect_ms: durationSinceConnect,
        reconnect_attempt: this.reconnectAttempts + 1,
      });
      this.connected = false;
      this.authenticated = false;
      this.connecting = false;
      this.connectionEstablishedTime = null;
      this.rejectPendingCalls(
        new SocketConnectionError("Bridge connection closed mid-call"),
      );
      this.scheduleReconnect();
    });

    this.ws.on("error", (error: Error) => {
      const durationMs = this.connectionStartTime
        ? Date.now() - this.connectionStartTime
        : 0;
      logger.error(
        `[${serverName}] Bridge WebSocket error after ${durationMs}ms: ${error.message}`,
      );
      trackEvent?.("chrome_bridge_connection_failed", {
        duration_ms: durationMs,
        error_type: "websocket_error",
        error_code: (error as { code?: string }).code,
        reconnect_attempt: this.reconnectAttempts,
      });
      this.connected = false;
      this.authenticated = false;
      this.connecting = false;
      this.rejectPendingCalls(
        new SocketConnectionError(`Bridge connection error: ${error.message}`),
      );
    });
  }

  private handleMessage(message: Record<string, unknown>): void {
    const { logger, serverName, trackEvent } = this.context;

    switch (message.type) {
      case "paired": {
        const durationMs = this.connectionStartTime
          ? Date.now() - this.connectionStartTime
          : 0;
        logger.info(
          `[${serverName}] Paired with Chrome extension (duration: ${durationMs}ms)`,
        );
        this.connected = true;
        this.authenticated = true;
        this.connecting = false;
        this.reconnectAttempts = 0;
        this.connectionEstablishedTime = Date.now();
        this.startKeepAlive();
        trackEvent?.("chrome_bridge_connection_succeeded", {
          duration_ms: durationMs,
          status: "paired",
        });
        break;
      }

      case "waiting": {
        const durationMs = this.connectionStartTime
          ? Date.now() - this.connectionStartTime
          : 0;
        logger.info(
          `[${serverName}] Waiting for Chrome extension to connect (duration: ${durationMs}ms)`,
        );
        this.connected = true;
        this.authenticated = true;
        this.connecting = false;
        this.reconnectAttempts = 0;
        this.connectionEstablishedTime = Date.now();
        this.startKeepAlive();
        trackEvent?.("chrome_bridge_connection_succeeded", {
          duration_ms: durationMs,
          status: "waiting",
        });
        break;
      }

      case "peer_connected":
        logger.info(`[${serverName}] Chrome extension connected to bridge`);
        trackEvent?.("chrome_bridge_peer_connected", null);
        // If no extension selected, mark discovery as needed (next tool call will discover)
        if (!this.selectedDeviceId) {
          this.discoveryComplete = false;
        }
        // Auto-reselect if the previously selected extension reconnected (e.g., service worker restart)
        if (
          this.previousSelectedDeviceId &&
          message.deviceId === this.previousSelectedDeviceId &&
          !this.pendingSwitchResolve
        ) {
          logger.info(
            `[${serverName}] Previously selected extension reconnected, auto-reselecting`,
          );
          this.selectExtension(this.previousSelectedDeviceId);
          this.previousSelectedDeviceId = undefined;
        }
        if (this.peerConnectedWaiters.length > 0) {
          const waiters = this.peerConnectedWaiters;
          this.peerConnectedWaiters = [];
          for (const waiter of waiters) {
            waiter(true);
          }
        }
        break;

      case "peer_disconnected": {
        const deviceId = message.deviceId as string | undefined;
        logger.info(
          `[${serverName}] Chrome extension disconnected from bridge (deviceId=${deviceId ?? "none"}, selected=${this.selectedDeviceId ?? "none"})`,
        );
        trackEvent?.("chrome_bridge_peer_disconnected", {
          disconnected_device_id: deviceId ?? null,
          selected_device_id: this.selectedDeviceId ?? null,
          had_match: deviceId != null && deviceId === this.selectedDeviceId,
          pending_calls: this.pendingCalls.size,
        });
        // If the selected extension disconnected, clear selection for re-discovery
        if (message.deviceId && message.deviceId === this.selectedDeviceId) {
          logger.info(
            `[${serverName}] Selected extension disconnected, clearing selection`,
          );
          this.previousSelectedDeviceId = this.selectedDeviceId;
          this.selectedDeviceId = undefined;
          this.discoveryComplete = false;
          this.rejectPendingCalls(
            new ExtensionDisconnectedMidCallError(
              "Chrome extension disconnected mid-call",
            ),
          );
        } else if (
          !this.selectedDeviceId &&
          this.multiBrowserPendingSelection
        ) {
          // The list the user was to pick from changed: discover again
          this.discoveryComplete = false;
          this.multiBrowserPendingSelection = false;
        }
        break;
      }

      case "routing_ack": {
        trackEvent?.("chrome_bridge_routing_ack", {
          tool_use_id: message.tool_use_id ?? null,
          routed_to: message.routed_to ?? null,
          target_connected_at: message.target_connected_at ?? null,
          target_pong_age_ms: message.target_pong_age_ms ?? null,
          extension_sockets: message.extension_sockets ?? null,
          mcp_sockets: message.mcp_sockets ?? null,
        });
        const pending = this.pendingCalls.get(
          (message.tool_use_id as string) ?? "",
        );
        if (pending) {
          pending.routingAckReceived = true;
          pending.routingAckPongAgeMs =
            (message.target_pong_age_ms as number | undefined) ?? null;
        }
        break;
      }

      case "extensions_list":
        // Response to list_extensions — resolve pending discovery
        if (this.pendingDiscovery) {
          clearTimeout(this.pendingDiscovery.timeout);
          this.pendingDiscovery.resolve(
            (message.extensions as ChromeExtensionInfo[]) ?? [],
          );
          this.pendingDiscovery = null;
        }
        break;

      case "pairing_response": {
        const requestId = message.request_id as string;
        if (this.pendingPairingRequestId !== requestId) break;
        if (message.dismissed === true) {
          logger.info(
            `[${serverName}] Pairing prompt dismissed in extension`,
          );
          this.abortPairingPrompt();
          break;
        }
        const responseDeviceId = sanitizeExtensionField(message.device_id, 64);
        const responseName = sanitizeExtensionField(message.name, 50);
        if (responseDeviceId && responseName) {
          this.pendingPairingRequestId = undefined;
          this.pairingInProgress = false;
          this.selectExtension(responseDeviceId);
          this.context.onExtensionPaired?.(
            responseDeviceId,
            responseName,
            this.lastKnownExtensionIds,
          );
          this.abortPairingPrompt();
          logger.info(
            `[${serverName}] Paired with "${responseName}" (${responseDeviceId.slice(0, 8)})`,
          );
          if (this.pendingSwitchResolve) {
            this.pendingSwitchResolve({
              deviceId: responseDeviceId,
              name: responseName,
            });
            this.pendingSwitchResolve = null;
          }
        }
        break;
      }

      case "ping":
        this.ws?.send(JSON.stringify({ type: "pong" }));
        break;

      case "pong":
        // Response to our keepalive
        this.lastPongReceived = Date.now();
        break;

      case "tool_result":
        this.handleToolResult(message);
        break;

      case "permission_request":
        void this.handlePermissionRequest(message);
        break;

      case "notification":
        if (this.notificationHandler) {
          this.notificationHandler({
            method: message.method as string,
            params: message.params as Record<string, unknown> | undefined,
          });
        }
        break;

      case "error":
        logger.warn(`[${serverName}] Bridge error: ${message.error}`);
        // If we had a selected extension, the error may indicate it's gone
        // (e.g., extension disconnected between list and select). Clear state
        // so the next tool call re-discovers.
        if (this.selectedDeviceId) {
          this.selectedDeviceId = undefined;
          this.discoveryComplete = false;
        }
        break;

      default:
        logger.warn(
          `[${serverName}] Unrecognized bridge message type: ${message.type}`,
        );
    }
  }

  private async handlePermissionRequest(
    message: Record<string, unknown>,
  ): Promise<void> {
    const { logger, serverName } = this.context;
    const toolUseId = message.tool_use_id as string;
    const requestId = message.request_id as string;

    if (!toolUseId || !requestId) {
      logger.warn(
        `[${serverName}] permission_request missing tool_use_id or request_id`,
      );
      return;
    }

    const pending = this.pendingCalls.get(toolUseId);
    if (!pending?.onPermissionRequest) {
      // Don't auto-deny — the bridge broadcasts permission_request to all
      // connected MCP clients, and only the client that made the tool call
      // has the pending entry. Auto-denying here would race with the correct
      // client's handler when multiple Desktop instances are connected.
      logger.debug(
        `[${serverName}] Ignoring permission_request for unknown tool_use_id ${toolUseId.slice(0, 8)} (not our call)`,
      );
      return;
    }

    const request: BridgePermissionRequest = {
      toolUseId,
      requestId,
      toolType: (message.tool_type as string) ?? "unknown",
      url: (message.url as string) ?? "",
      actionData: message.action_data as Record<string, unknown> | undefined,
    };

    // The call's timeout does not run while the user is deciding
    clearTimeout(pending.timer);
    pending.permissionPaused = true;
    try {
      const allowed = await pending.onPermissionRequest(request);
      this.sendPermissionResponse(requestId, allowed);
    } catch (error) {
      logger.error(`[${serverName}] Error handling permission request:`, error);
      this.sendPermissionResponse(requestId, false);
    }
    const current = this.pendingCalls.get(toolUseId);
    if (current) {
      current.timer = this.createTimeoutTimer(toolUseId, current.timeoutMs);
    }
  }

  private sendPermissionResponse(requestId: string, allowed: boolean): void {
    if (this.ws?.readyState === WebSocket.OPEN) {
      const message: Record<string, unknown> = {
        type: "permission_response",
        request_id: requestId,
        allowed,
      };
      if (this.selectedDeviceId) {
        message.target_device_id = this.selectedDeviceId;
      }
      this.ws.send(JSON.stringify(message));
    }
  }

  private handleToolResult(message: Record<string, unknown>): void {
    const { logger, serverName, trackEvent } = this.context;
    const toolUseId = message.tool_use_id as string;
    if (!toolUseId) {
      logger.warn(`[${serverName}] Received tool_result without tool_use_id`);
      return;
    }

    const pending = this.pendingCalls.get(toolUseId);
    if (!pending) {
      logger.debug(
        `[${serverName}] Received tool_result for unknown call: ${toolUseId.slice(0, 8)}`,
      );
      const timedOutAt = this.timedOutCalls.get(toolUseId);
      trackEvent?.("chrome_bridge_tool_call_late_result", {
        tool_use_id: toolUseId,
        gap_from_timeout_ms: timedOutAt ? Date.now() - timedOutAt : null,
        reason: timedOutAt ? "post_timeout" : "unknown",
        is_error:
          typeof message.is_error === "boolean" ? message.is_error : null,
      });
      if (timedOutAt) this.timedOutCalls.delete(toolUseId);
      return;
    }

    const durationMs = Date.now() - pending.startTime;

    // Normalize bridge response format to match socket client format.
    // Bridge sends: { type, tool_use_id, content: [...], is_error?: boolean }
    // Socket sends: { result: { content: [...] } } or { error: { content: [...] } }
    const normalized = this.normalizeBridgeResponse(message);
    const isError = Boolean(message.is_error) || "error" in normalized;

    clearTimeout(pending.timer);
    this.pendingCalls.delete(toolUseId);

    if (isError) {
      // Extract error message for telemetry
      const errorContent = (normalized as { error?: { content?: unknown[] } })
        .error?.content;
      let errorMessage = "Unknown error";
      if (Array.isArray(errorContent)) {
        const textItem = errorContent.find(
          (item) =>
            typeof item === "object" && item !== null && "text" in item,
        ) as { text?: string } | undefined;
        if (textItem?.text) {
          errorMessage = textItem.text.slice(0, 200);
        }
      }

      logger.warn(
        `[${serverName}] Tool call error: ${pending.toolName} (${toolUseId.slice(0, 8)}) after ${durationMs}ms`,
      );
      trackEvent?.("chrome_bridge_tool_call_error", {
        tool_name: pending.toolName,
        tool_use_id: toolUseId,
        duration_ms: durationMs,
        error_message: errorMessage,
        session_id: pending.sessionId,
        user_message_uuid: pending.userMessageUuid,
      });
      if (!this.selectedDeviceId && !this.pairingInProgress) {
        this.discoveryComplete = false;
        pending.reject(
          new ExtensionDisconnectedMidCallError(
            `[${serverName}] Extension disconnected during tool call: ${pending.toolName}`,
          ),
        );
        return;
      }
    } else {
      logger.debug(
        `[${serverName}] Tool call completed: ${pending.toolName} (${toolUseId.slice(0, 8)}) in ${durationMs}ms`,
      );
      trackEvent?.("chrome_bridge_tool_call_completed", {
        tool_name: pending.toolName,
        tool_use_id: toolUseId,
        duration_ms: durationMs,
        session_id: pending.sessionId,
        user_message_uuid: pending.userMessageUuid,
      });
    }

    pending.resolve(normalized);
  }

  private normalizeBridgeResponse(
    message: Record<string, unknown>,
  ): Record<string, unknown> {
    // Already has result/error wrapper (socket format) — pass through
    if (message.result || message.error) {
      return message;
    }

    // Bridge format has content at top level — wrap it
    if (message.content) {
      if (message.is_error) {
        return { error: { content: message.content } };
      }
      return { result: { content: message.content } };
    }

    return message;
  }

  private getTimeoutDiagnostics(): {
    free_mem_pct: number;
    pong_age_ms: number | undefined;
  } {
    let freeMemPct = -1;
    try {
      // free_mem_pct stays -1 when this throws
      const info = (
        process as unknown as {
          getSystemMemoryInfo(): {
            total: number;
            free: number;
            fileBacked?: number;
          };
        }
      ).getSystemMemoryInfo();
      const available = info.free + (info.fileBacked ?? 0);
      freeMemPct =
        info.total > 0
          ? Math.round((available / info.total) * 1000) / 10
          : -1;
    } catch {}
    const pongAgeMs =
      this.lastPongReceived > 0
        ? Date.now() - this.lastPongReceived
        : undefined;
    return { free_mem_pct: freeMemPct, pong_age_ms: pongAgeMs };
  }

  private createTimeoutTimer(
    toolUseId: string,
    timeoutMs: number,
  ): NodeJS.Timeout {
    const { logger, serverName, trackEvent } = this.context;
    return setTimeout(() => {
      const pending = this.pendingCalls.get(toolUseId);
      if (!pending) return;
      this.timedOutCalls.set(toolUseId, Date.now());
      if (this.timedOutCalls.size > 200) {
        const oldest = this.timedOutCalls.keys().next().value;
        if (oldest) this.timedOutCalls.delete(oldest);
      }
      this.pendingCalls.delete(toolUseId);

      const durationMs = Date.now() - pending.startTime;
      const diagnostics = this.getTimeoutDiagnostics();
      logger.warn(
        `[${serverName}] Tool call timeout: ${pending.toolName} (${toolUseId.slice(0, 8)}) after ${durationMs}ms, pending calls: ${this.pendingCalls.size}`,
      );
      trackEvent?.("chrome_bridge_tool_call_timeout", {
        tool_name: pending.toolName,
        tool_use_id: toolUseId,
        duration_ms: durationMs,
        timeout_ms: timeoutMs,
        session_id: pending.sessionId,
        user_message_uuid: pending.userMessageUuid,
        routing_ack_received: pending.routingAckReceived ?? false,
        routing_ack_pong_age_ms: pending.routingAckPongAgeMs ?? null,
        permission_paused: pending.permissionPaused ?? false,
        ...diagnostics,
      });
      if (this.isConnected()) {
        pending.reject(
          new ToolCallTimeoutError(
            `[${serverName}] Tool call timed out: ${pending.toolName}`,
          ),
        );
      } else {
        pending.reject(
          new SocketConnectionError(
            `[${serverName}] Tool call timed out with bridge disconnected: ${pending.toolName}`,
          ),
        );
      }
    }, timeoutMs);
  }

  private scheduleReconnect(): void {
    const { logger, serverName, trackEvent } = this.context;

    if (this.reconnectTimer) return;

    this.reconnectAttempts++;

    if (this.reconnectAttempts > 100) {
      logger.warn(
        `[${serverName}] Giving up bridge reconnection after 100 attempts`,
      );
      trackEvent?.("chrome_bridge_reconnect_exhausted", {
        total_attempts: 100,
      });
      this.reconnectAttempts = 0;
      return;
    }

    const delay = Math.min(
      2000 * Math.pow(1.5, this.reconnectAttempts - 1),
      30_000,
    );

    if (this.reconnectAttempts <= 10 || this.reconnectAttempts % 10 === 0) {
      logger.info(
        `[${serverName}] Bridge reconnecting in ${Math.round(delay)}ms (attempt ${this.reconnectAttempts})`,
      );
    }

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect();
    }, delay);
  }

  private startKeepAlive(): void {
    this.stopKeepAlive();
    this.lastPongReceived = Date.now();
    const { logger, serverName } = this.context;
    this.keepAliveInterval = setInterval(() => {
      if (this.ws?.readyState === WebSocket.OPEN) {
        this.ws.send(JSON.stringify({ type: "ping" }));
      }
      if (
        this.lastPongReceived > 0 &&
        Date.now() - this.lastPongReceived > PONG_TIMEOUT_MS
      ) {
        logger.warn(
          `[${serverName}] No pong received in ${PONG_TIMEOUT_MS}ms, closing dead connection`,
        );
        this.rejectPendingCalls(
          new SocketConnectionError(
            "Bridge keepalive timeout — connection dead",
          ),
        );
        this.closeSocket();
        this.scheduleReconnect();
      }
    }, PING_INTERVAL_MS);
  }

  private stopKeepAlive(): void {
    if (this.keepAliveInterval) {
      clearInterval(this.keepAliveInterval);
      this.keepAliveInterval = null;
    }
    this.lastPongReceived = 0;
  }

  private closeSocket(): void {
    this.stopKeepAlive();
    if (this.handshakeTimer) {
      clearTimeout(this.handshakeTimer);
      this.handshakeTimer = null;
    }
    if (this.ws) {
      this.ws.removeAllListeners();
      // Errors from the torn-down socket are ignored
      this.ws.on("error", () => {});
      if (this.ws.readyState === WebSocket.OPEN) {
        this.ws.close();
      } else {
        this.ws.terminate();
      }
      this.ws = null;
    }
    this.connected = false;
    this.authenticated = false;
    if (this.selectedDeviceId) {
      this.previousSelectedDeviceId = this.selectedDeviceId;
    }
    // Clear extension selection state so reconnections start fresh
    this.selectedDeviceId = undefined;
    this.discoveryComplete = false;
    this.multiBrowserPendingSelection = false;
    this.pendingPairingRequestId = undefined;
    this.pairingInProgress = false;
    this.abortPairingPrompt();
    if (this.pendingSwitchResolve) {
      this.pendingSwitchResolve(null);
      this.pendingSwitchResolve = null;
    }
    if (this.pendingDiscovery) {
      clearTimeout(this.pendingDiscovery.timeout);
      this.pendingDiscovery.resolve([]);
      this.pendingDiscovery = null;
    }
    // Unblock any in-progress waitForPeerConnected so it doesn't hang until its timeout
    if (this.peerConnectedWaiters.length > 0) {
      const waiters = this.peerConnectedWaiters;
      this.peerConnectedWaiters = [];
      for (const waiter of waiters) {
        waiter(false);
      }
    }
  }

  private rejectPendingCalls(error: Error): void {
    for (const pending of this.pendingCalls.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pendingCalls.clear();
  }

  private cleanup(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    // Reject all pending calls
    this.rejectPendingCalls(
      new SocketConnectionError("Bridge client disconnected"),
    );

    this.closeSocket();
    this.reconnectAttempts = 0;
  }
}

export function createBridgeClient(
  context: ClaudeForChromeContext,
): BridgeClient {
  return new BridgeClient(context);
}
