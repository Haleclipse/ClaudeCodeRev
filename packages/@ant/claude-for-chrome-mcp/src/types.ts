export interface Logger {
  info: (message: string, ...args: unknown[]) => void;
  error: (message: string, ...args: unknown[]) => void;
  warn: (message: string, ...args: unknown[]) => void;
  debug: (message: string, ...args: unknown[]) => void;
  silly: (message: string, ...args: unknown[]) => void;
}

export type PermissionMode =
  | "ask"
  | "skip_all_permission_checks"
  | "follow_a_plan";

export interface BridgeConfig {
  /** Bridge WebSocket base URL (e.g., wss://bridge.claudeusercontent.com) */
  url: string;
  /** Returns the user's account UUID for the connection path */
  getUserId: () => Promise<string | undefined>;
  /** Used instead of getUserId when provided; reports why no ID is available. */
  getUserIdResult?: () => Promise<{
    ok: boolean;
    userId?: string;
    error?: string;
  }>;
  /** Returns a valid OAuth token for bridge authentication */
  getOAuthToken: () => Promise<string | undefined>;
  /** Optional dev user ID for local development (bypasses OAuth) */
  devUserId?: string;
  /** TLS and proxy options of the bridge WebSocket, read on each connect */
  getWsOptions?: () => Record<string, unknown> | undefined;
  /** Used when getWsOptions is absent or returns undefined */
  wsOptions?: Record<string, unknown>;
}

/** Metadata about a connected Chrome extension instance. */
export interface ChromeExtensionInfo {
  deviceId: string;
  osPlatform?: string;
  connectedAt: number;
  name?: string;
}

export interface ClaudeForChromeContext {
  serverName: string;
  logger: Logger;
  socketPath: string;
  // Optional dynamic resolver for socket path. When provided, called on each
  // connection attempt to handle runtime conditions (e.g., TMPDIR mismatch).
  getSocketPath?: () => string;
  // Optional resolver returning all available socket paths (for multi-profile support).
  // When provided, a socket pool connects to all sockets and routes by tab ID.
  getSocketPaths?: () => string[];
  clientTypeId: string; // "desktop" | "claude-code"
  onToolCallDisconnected: () => string;
  onAuthenticationError: () => void;
  isDisabled?: () => boolean;
  /** Bridge WebSocket configuration. When provided, uses bridge instead of socket. */
  bridgeConfig?: BridgeConfig;
  /** If set, permission mode is sent to the extension immediately on bridge connection. */
  initialPermissionMode?: PermissionMode;
  /** Optional callback to track telemetry events for bridge connections */
  trackEvent?: <K extends string>(
    eventName: K,
    metadata: Record<string, unknown> | null,
  ) => void;
  /**
   * Called when user pairs with an extension via the browser pairing flow, or
   * picks one with select_browser. `knownDeviceIds` are the extensions that
   * were connected at that time.
   */
  onExtensionPaired?: (
    deviceId: string,
    name: string,
    knownDeviceIds?: string[],
  ) => void;
  /** Returns the previously paired deviceId, if any. */
  getPersistedDeviceId?: () => string | undefined;
  /** The extensions that were connected when the persisted device was paired. */
  getPairedFromDeviceIds?: () => string[] | undefined;
  /** When true, only the persisted device is ever selected. */
  getRequirePairedDevice?: () => boolean;
  /** Called while a pairing request is out; the signal aborts when it ends. */
  onPairingPrompted?: (signal: AbortSignal) => void;
  /** Name of the host's ask-user tool, for choosing between browsers. */
  askUserToolName?: string;
  /** Called when a remote extension is auto-selected (only option available). */
  onRemoteExtensionWarning?: (ext: ChromeExtensionInfo) => void;
  /** Bridge call timeout for a tool; DEFAULT_TOOL_CALL_TIMEOUT_MS otherwise. */
  getToolCallTimeoutMs?: (toolName: string) => number | undefined;
}

/**
 * Map Node's process.platform to the platform string reported by Chrome extensions
 * via navigator.userAgentData.platform.
 */
export function localPlatformLabel(): string {
  return process.platform === "darwin"
    ? "macOS"
    : process.platform === "win32"
      ? "Windows"
      : "Linux";
}

/** Permission request forwarded from the extension to the desktop for user approval. */
export interface BridgePermissionRequest {
  /** Links to the pending tool_call */
  toolUseId: string;
  /** Unique ID for this permission request */
  requestId: string;
  /** Tool type, e.g. "navigate", "click", "execute_javascript" */
  toolType: string;
  /** The URL/domain context */
  url: string;
  /** Additional action data (click coordinates, text, etc.) */
  actionData?: Record<string, unknown>;
}

/** Desktop response to a bridge permission request. */
export interface BridgePermissionResponse {
  requestId: string;
  allowed: boolean;
}

/** Per-call permission overrides, allowing each session to use its own permission state. */
export interface PermissionOverrides {
  permissionMode: PermissionMode;
  allowedDomains?: string[];
  /** Callback invoked when the extension requests user permission via the bridge. */
  onPermissionRequest?: (request: BridgePermissionRequest) => Promise<boolean>;
  /** The host session making the call, forwarded with the request. */
  sessionScope?: {
    sessionId?: string;
    userMessageUuid?: string;
  };
}

/** Shared interface for McpSocketClient and McpSocketPool */
export interface SocketClient {
  ensureConnected(): Promise<boolean>;
  callTool(
    name: string,
    args: Record<string, unknown>,
    permissionOverrides?: PermissionOverrides,
  ): Promise<unknown>;
  isConnected(): boolean;
  disconnect(): void;
  setNotificationHandler(
    handler: (notification: {
      method: string;
      params?: Record<string, unknown>;
    }) => void,
  ): void;
  /** Switch to a different browser. Only available on BridgeClient. */
  switchBrowser?(): Promise<
    | {
        deviceId: string;
        name: string;
      }
    | "no_other_browsers"
    | null
  >;
  /** The browser choice; only available on BridgeClient. */
  listConnectedExtensions?(): Promise<
    Array<ChromeExtensionInfo & { isLocal: boolean }>
  >;
  selectExtensionById?(
    deviceId: string,
    name: string,
    knownDeviceIds?: string[],
  ): void;
  getSelectedDeviceId?(): string | undefined;
  hasActiveSelection?(): boolean;
  clearSelection?(): void;
}
