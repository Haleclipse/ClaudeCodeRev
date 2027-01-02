/**
 * Rows of a plugin's component list: each kind of component that has at least
 * one entry, with the names of the entries.
 */
export function componentRows(inventory: {
  commands: ReadonlyArray<{ name: string }>
  agents: ReadonlyArray<{ name: string }>
  skills: ReadonlyArray<{ name: string }>
  hooks?: string[]
  mcpServers?: string[]
  lspServers?: string[]
}): [string, string[]][] {
  return (
    [
      ['Commands', inventory.commands.map(c => c.name)],
      ['Agents', inventory.agents.map(a => a.name)],
      ['Skills', inventory.skills.map(s => s.name)],
      ['Hooks', inventory.hooks ?? []],
      ['MCP Servers', inventory.mcpServers ?? []],
      ['LSP Servers', inventory.lspServers ?? []],
    ] as [string, string[]][]
  ).filter(([, names]) => names.length > 0)
}
