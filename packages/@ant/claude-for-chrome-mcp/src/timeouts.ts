/** How long a bridge tool call waits for its result, unless overridden. */
export const DEFAULT_TOOL_CALL_TIMEOUT_MS = 60_000;
/** How long to wait for a peer_connected event when 0 extensions are found. */
export const PEER_WAIT_TIMEOUT_MS = 10_000;
/** Timeout for list_extensions response from the bridge. */
export const DISCOVERY_TIMEOUT_MS = 5000;
/** Longest wait, in seconds, of the computer tool's `wait` action. */
export const WAIT_MAX_DURATION_S = 10;
