export function getConnectionTimeoutMs(): number {
  const parsed = parseInt(process.env.MCP_TIMEOUT || '', 10)
  return parsed > 0 ? parsed : 30000
}
