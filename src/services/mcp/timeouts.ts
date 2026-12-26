export function getConnectionTimeoutMs(): number {
  const parsed = parseInt(process.env.MCP_TIMEOUT || '', 10)
  return parsed > 0 ? parsed : 30000
}

/** How long print mode waits for MCP servers to connect before the first turn */
export function getMcpConnectTimeoutMs(): number {
  const parsed = parseInt(process.env.MCP_CONNECT_TIMEOUT_MS || '', 10)
  return parsed > 0 ? parsed : 5000
}
