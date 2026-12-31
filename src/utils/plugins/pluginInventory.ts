/**
 * The components of a plugin and what they cost in tokens, for
 * `claude plugin details` and the /plugin details view.
 */

import * as fs from 'fs/promises'
import * as path from 'path'
import { getBuiltinPluginDefinition } from '../../plugins/builtinPlugins.js'
import { roughTokenCountEstimation } from '../../services/roughTokenEstimation.js'
import { countMessagesTokensWithAPI } from '../../services/tokenEstimation.js'
import { getSkillFrontmatterText } from '../../skills/loadSkillsDir.js'
import type { Command } from '../../types/command.js'
import type { LoadedPlugin } from '../../types/plugin.js'
import { uniq } from '../array.js'
import { logForDebugging } from '../debug.js'
import { errorMessage, toError } from '../errors.js'
import {
  coerceDescriptionToString,
  parseFrontmatter,
} from '../frontmatterParser.js'
import { logError } from '../log.js'
import { extractDescriptionFromMarkdown } from '../markdownConfigLoader.js'
import { jsonParse } from '../slowOperations.js'
import { getMarketplace } from './marketplaceManager.js'
import {
  isDirectoryMarketplaceName,
  parsePluginIdentifier,
} from './pluginIdentifier.js'

export type PluginComponent = {
  name: string
  path?: string
  /** Sizes of the two texts the estimate is made from */
  chars?: { always_on: number; on_invoke: number }
}

export type PluginInventory = {
  commands: PluginComponent[]
  agents: PluginComponent[]
  skills: PluginComponent[]
  hooks: string[]
  mcpServers: string[]
  lspServers: string[]
}

export type PluginTokenCost = {
  /** By model; a model that could not be counted is left out */
  tokens: Record<string, { always_on: number; on_invoke: number }>
  inventory: PluginInventory
}

/** How much of a component's file is read. */
const MAX_COMPONENT_BYTES = 1024 * 1024

export async function getPluginInventory(
  plugin: LoadedPlugin,
  marketplace: string,
): Promise<PluginInventory> {
  if (marketplace === 'builtin') {
    const definition = getBuiltinPluginDefinition(plugin.name)
    if (!definition) {
      throw new Error(`Built-in plugin ${plugin.name} not found`)
    }
    return {
      commands: [],
      agents: [],
      skills: definition.skills?.map(s => ({ name: s.name })) ?? [],
      hooks: definition.hooks ? Object.keys(definition.hooks) : [],
      mcpServers: definition.mcpServers
        ? Object.keys(definition.mcpServers)
        : [],
      lspServers: [],
    }
  }

  // --plugin-dir and skills-dir plugins have no marketplace. The others are
  // listed there under the name in their source id.
  const isInline = isDirectoryMarketplaceName(marketplace)
  const entryName = parsePluginIdentifier(plugin.source).name || plugin.name
  const entry = isInline
    ? undefined
    : (await getMarketplace(marketplace)).plugins.find(
        p => p.name === entryName,
      )
  if (!entry && !isInline) {
    throw new Error(
      `Plugin ${entryName} not found in marketplace ${marketplace}`,
    )
  }

  const [commands, agents, skills] = await Promise.all([
    listMarkdownFiles([plugin.commandsPath, ...(plugin.commandsPaths ?? [])]),
    listMarkdownFiles([plugin.agentsPath, ...(plugin.agentsPaths ?? [])]),
    listSkillDirs([plugin.skillsPath, ...(plugin.skillsPaths ?? [])]),
  ])
  // What is loaded, else what the marketplace entry declares; MCP servers are
  // also looked up in the plugin's .mcp.json before that
  const hooks = plugin.hooksConfig
    ? Object.keys(plugin.hooksConfig)
    : declaredKeys(entry?.hooks)
  const ownServers = plugin.mcpServers
    ? Object.keys(plugin.mcpServers)
    : await readMcpJsonServerNames(plugin.path)
  const mcpServers =
    ownServers.length > 0 ? ownServers : declaredKeys(entry?.mcpServers)
  const ownLspServers = plugin.lspServers
    ? Object.keys(plugin.lspServers)
    : (await readLspJsonServerNames(plugin.path)).concat(
        declaredKeys(plugin.manifest.lspServers),
      )
  const lspServers =
    ownLspServers.length > 0
      ? uniq(ownLspServers)
      : declaredKeys(entry?.lspServers)
  return { commands, agents, skills, hooks, mcpServers, lspServers }
}

/**
 * Counts, per model, the text of the components that is always in context and
 * the text loaded when a component is invoked.
 */
export async function computePluginTokenCost(
  inventory: PluginInventory,
  models: string[],
  pluginName?: string,
): Promise<PluginTokenCost> {
  const [skills, agents, commands] = await Promise.all([
    Promise.all(
      inventory.skills.map(s =>
        readComponentText(
          s.path ? path.join(s.path, 'SKILL.md') : undefined,
          getListingName(s, pluginName),
        ),
      ),
    ),
    Promise.all(
      inventory.agents.map(a => readComponentText(a.path, a.name)),
    ),
    Promise.all(
      inventory.commands.map(c =>
        readComponentText(c.path, getListingName(c, pluginName)),
      ),
    ),
  ])
  const texts = [...skills, ...agents, ...commands]
  const alwaysOn = texts
    .map(t => t.alwaysOn)
    .filter(Boolean)
    .join('\n')
  const onInvoke = texts
    .map(t => t.onInvoke)
    .filter(Boolean)
    .join('\n\n')

  const tokens: PluginTokenCost['tokens'] = {}
  for (const model of models) {
    const [alwaysOnTokens, onInvokeTokens] = await Promise.all([
      countTextTokens(alwaysOn, model),
      countTextTokens(onInvoke, model),
    ])
    if (alwaysOnTokens !== null && onInvokeTokens !== null) {
      tokens[model] = {
        always_on: alwaysOnTokens,
        on_invoke: onInvokeTokens,
      }
    }
  }
  return {
    tokens,
    inventory: {
      ...inventory,
      skills: withCharCounts(inventory.skills, skills),
      agents: withCharCounts(inventory.agents, agents),
      commands: withCharCounts(inventory.commands, commands),
    },
  }
}

/**
 * A component's share of the counted total, or a rough estimate from its size
 * when there is no total.
 */
export function scaleCharsToTokens(
  chars: number,
  totalChars: number,
  totalTokens: number | undefined,
  bytesPerToken = 4,
): number {
  if (totalTokens !== undefined && totalChars > 0) {
    return Math.round((chars / totalChars) * totalTokens)
  }
  return roughTokenCountEstimation(' '.repeat(chars), bytesPerToken)
}

/** The name a skill or command is listed under. */
function getListingName(
  component: PluginComponent,
  pluginName: string | undefined,
): string {
  if (!pluginName) return component.name
  return `${pluginName}:${component.name.replace(/[^a-zA-Z0-9_-]/g, '-')}`
}

async function readComponentText(
  filePath: string | undefined,
  name: string,
): Promise<{ alwaysOn: string; onInvoke: string }> {
  if (!filePath) return { alwaysOn: '', onInvoke: '' }
  let raw: string
  try {
    raw = await readFileHead(filePath, MAX_COMPONENT_BYTES)
  } catch (error) {
    logReadError(filePath, error)
    return { alwaysOn: '', onInvoke: '' }
  }
  const { frontmatter, content } = parseFrontmatter(raw, filePath, {
    normalizeKeys: true,
  })
  const description =
    coerceDescriptionToString(frontmatter.description, name) ??
    extractDescriptionFromMarkdown(content, 'Skill')
  const whenToUse =
    frontmatter.when_to_use != null
      ? String(frontmatter.when_to_use)
      : undefined
  const alwaysOn = getSkillFrontmatterText({
    name,
    description,
    whenToUse,
  } as Command)
  return { alwaysOn, onInvoke: content.trim() }
}

async function readFileHead(
  filePath: string,
  maxBytes: number,
): Promise<string> {
  const handle = await fs.open(filePath, 'r')
  try {
    const { size } = await handle.stat()
    const length = Math.min(size, maxBytes)
    const buffer = Buffer.alloc(length)
    const { bytesRead } = await handle.read(buffer, 0, length, 0)
    return buffer.toString('utf8', 0, bytesRead)
  } finally {
    await handle.close()
  }
}

function withCharCounts(
  components: PluginComponent[],
  texts: { alwaysOn: string; onInvoke: string }[],
): PluginComponent[] {
  return components.map((component, i) => {
    const text = texts[i]
    if (!text) return component
    return {
      ...component,
      chars: {
        always_on: text.alwaysOn.length,
        on_invoke: text.onInvoke.length,
      },
    }
  })
}

async function countTextTokens(
  text: string,
  model: string,
): Promise<number | null> {
  if (!text) return 0
  return countMessagesTokensWithAPI(
    [{ role: 'user', content: text }],
    [],
    model,
  )
}

/** Server or event names declared by a marketplace entry field. */
function declaredKeys(declared: unknown): string[] {
  return [declared]
    .flat()
    .filter(d => d != null && typeof d === 'object')
    .flatMap(Object.keys)
}

/**
 * Server names in the plugin's own .mcp.json: the keys of `mcpServers`, or of
 * the whole object without it. Empty when the file cannot be read or parsed.
 */
async function readMcpJsonServerNames(pluginPath: string): Promise<string[]> {
  try {
    const raw = await fs.readFile(path.join(pluginPath, '.mcp.json'), 'utf-8')
    const parsed = jsonParse(raw)
    if (parsed == null || typeof parsed !== 'object') return []
    const servers =
      'mcpServers' in parsed && typeof parsed.mcpServers === 'object'
        ? parsed.mcpServers
        : parsed
    return servers == null ? [] : Object.keys(servers)
  } catch {
    return []
  }
}

/**
 * Server names in the plugin's own .lsp.json: its top-level keys. Empty when
 * the file cannot be read or parsed.
 */
async function readLspJsonServerNames(pluginPath: string): Promise<string[]> {
  try {
    const raw = await fs.readFile(path.join(pluginPath, '.lsp.json'), 'utf-8')
    const parsed = jsonParse(raw)
    if (parsed == null || typeof parsed !== 'object') return []
    return Object.keys(parsed)
  } catch {
    return []
  }
}

async function listMarkdownFiles(
  dirs: (string | undefined)[],
): Promise<PluginComponent[]> {
  const files: PluginComponent[] = []
  for (const dir of dirs) {
    if (!dir) continue
    let entries
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch (error) {
      logReadError(dir, error)
      continue
    }
    for (const entry of entries) {
      if (entry.isFile() && entry.name.endsWith('.md')) {
        files.push({
          name: path.basename(entry.name, '.md'),
          path: path.join(dir, entry.name),
        })
      }
    }
  }
  return files
}

/**
 * The skill directories under `dirs`: a directory holding a SKILL.md is one
 * skill itself, otherwise its subdirectories holding one.
 */
async function listSkillDirs(
  dirs: (string | undefined)[],
): Promise<PluginComponent[]> {
  const skills: PluginComponent[] = []
  for (const dir of dirs) {
    if (!dir) continue
    try {
      const skillFile = path.join(dir, 'SKILL.md')
      const skillFileStats = await fs.stat(skillFile)
      if (skillFileStats.isFile()) {
        let name = ''
        try {
          const raw = await readFileHead(skillFile, MAX_COMPONENT_BYTES)
          const { frontmatter } = parseFrontmatter(raw, skillFile)
          name =
            typeof frontmatter.name === 'string' ? frontmatter.name.trim() : ''
        } catch {
          // The directory name is used
        }
        skills.push({ name: name || path.basename(dir), path: dir })
        continue
      }
    } catch {
      // Not a skill directory itself
    }
    let entries
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch (error) {
      logReadError(dir, error)
      continue
    }
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue
      const skillDir = path.join(dir, entry.name)
      try {
        if ((await fs.stat(path.join(skillDir, 'SKILL.md'))).isFile()) {
          skills.push({ name: entry.name, path: skillDir })
        }
      } catch {
        // Not a skill directory
      }
    }
  }
  return skills
}

function logReadError(filePath: string, error: unknown): void {
  logForDebugging(
    `Failed to read plugin components from ${filePath}: ${errorMessage(error)}`,
    { level: 'error' },
  )
  logError(toError(error))
}
