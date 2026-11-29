import type { Tool } from '../../Tool.js'

/**
 * Checks if a tool belongs to any MCP server
 * @param tool The tool to check
 * @returns True if the tool is from an MCP server
 */
export function isMcpTool(tool: Tool): boolean {
  return tool.name?.startsWith('mcp__') || tool.isMcp === true
}

export function getMcpServerNameForTool(tool: Tool): string | undefined {
  return (
    tool.mcpInfo?.serverName ??
    (tool.name?.startsWith('mcp__') ? tool.name.split('__')[1] : undefined)
  )
}
