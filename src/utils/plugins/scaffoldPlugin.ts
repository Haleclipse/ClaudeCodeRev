/**
 * The files of a new plugin, as written by `claude plugin init`.
 */

import { mkdir, writeFile } from 'fs/promises'
import { dirname, join, relative, resolve, sep } from 'path'
import { atomicWriteFile } from '../atomicWrite.js'
import { getErrnoCode } from '../errors.js'
import { jsonStringify } from '../slowOperations.js'
import { PluginManifestSchema } from './schemas.js'

const PLUGIN_SCHEMA_URL =
  'https://anthropic.com/claude-code/plugin.schema.json'

/** The optional parts `--with` can add. */
export const SCAFFOLD_COMPONENTS = [
  'agents',
  'hooks',
  'mcp',
  'lsp',
  'output-style',
  'channel',
]

export type ScaffoldAuthor = {
  name: string
  email?: string
}

export type ScaffoldFile = {
  relPath: string
  contents: string
  mode?: number
}

/**
 * Why `name` cannot be used for a new plugin, or null when it can.
 */
export function validateScaffoldName(name: string): string | null {
  const parsed = PluginManifestSchema().shape.name.safeParse(name)
  if (!parsed.success) return parsed.error.issues[0]?.message ?? null
  if (
    name.includes('/') ||
    name.includes('\\') ||
    name.includes('..') ||
    name === '.'
  ) {
    return 'Plugin name cannot contain path separators (/ or \\), ".." sequences, or be "."'
  }
  return null
}

export function buildPluginScaffold(options: {
  name: string
  description?: string
  author?: ScaffoldAuthor
  with?: string[]
}): ScaffoldFile[] {
  const { name, description, author } = options
  const components = options.with ?? []
  const files: ScaffoldFile[] = []
  const manifest: Record<string, unknown> = {
    $schema: PLUGIN_SCHEMA_URL,
    name,
    version: '0.1.0',
    description: description ?? 'TODO: describe what this plugin provides',
  }
  if (author) manifest.author = author
  files.push({
    relPath: join('.claude-plugin', 'plugin.json'),
    contents: jsonStringify(manifest, null, 2) + '\n',
  })
  files.push({
    relPath: join('skills', name, 'SKILL.md'),
    contents: skillTemplate(name),
  })
  if (components.includes('agents')) {
    files.push({
      relPath: join('agents', 'example.md'),
      contents: agentTemplate(),
    })
  }
  if (components.includes('hooks')) {
    files.push(
      {
        relPath: join('hooks', 'hooks.json'),
        contents: hooksTemplate(),
      },
      {
        relPath: join('hooks-handlers', 'on-session-start.ts'),
        contents: sessionStartHandlerTemplate(),
        mode: 0o755,
      },
    )
  }
  // A channel brings its own .mcp.json
  if (components.includes('mcp') && !components.includes('channel')) {
    files.push({ relPath: '.mcp.json', contents: mcpTemplate() })
  }
  if (components.includes('lsp')) {
    files.push({ relPath: '.lsp.json', contents: lspTemplate() })
  }
  if (components.includes('output-style')) {
    files.push({
      relPath: join('output-styles', `${name}.md`),
      contents: outputStyleTemplate(name),
    })
  }
  if (components.includes('channel')) {
    manifest.channels = [{ server: name, displayName: name }]
    files.push(
      { relPath: '.mcp.json', contents: channelMcpTemplate(name) },
      { relPath: 'server.ts', contents: channelServerTemplate(name) },
      { relPath: 'package.json', contents: channelPackageTemplate(name) },
    )
  }
  // The manifest is rewritten for the entries added above
  files[0]!.contents = jsonStringify(manifest, null, 2) + '\n'
  return files
}

/**
 * Writes the files under `targetDir`. Without `force` an existing
 * .claude-plugin directory is refused and existing files are left alone, their
 * paths returned in `skipped`.
 */
export async function writePluginScaffold(
  targetDir: string,
  files: ScaffoldFile[],
  options: { force?: boolean },
): Promise<
  | { ok: true; skipped: string[]; error?: never }
  | { ok: false; error: string; skipped?: never }
> {
  const root = resolve(targetDir)
  if (!options.force) {
    try {
      await mkdir(join(root, '.claude-plugin'))
    } catch (error) {
      if (getErrnoCode(error) === 'EEXIST') {
        return {
          ok: false,
          error: `${join(root, '.claude-plugin')} already exists. Use --force to overwrite.`,
        }
      }
      if (getErrnoCode(error) !== 'ENOENT') throw error
    }
  }
  const skipped: string[] = []
  for (const file of files) {
    const filePath = resolve(root, file.relPath)
    const fromRoot = relative(root, filePath)
    if (fromRoot.startsWith('..' + sep) || fromRoot === '..') {
      return {
        ok: false,
        error: `Refusing to write outside ${root}: ${file.relPath}`,
      }
    }
    await mkdir(dirname(filePath), { recursive: true })
    if (options.force) {
      await atomicWriteFile(filePath, file.contents, file.mode)
    } else {
      try {
        await writeFile(filePath, file.contents, {
          flag: 'wx',
          mode: file.mode,
        })
      } catch (error) {
        if (getErrnoCode(error) !== 'EEXIST') throw error
        skipped.push(file.relPath)
      }
    }
  }
  return { ok: true, skipped }
}

function skillTemplate(name: string): string {
  return `---
name: ${name}
description: TODO — describe WHEN Claude should use this. Include trigger phrases users
  might say ("do X", "set up Y", "review Z"). Be specific; this string is what Claude
  matches the user's request against.
---

# ${name}

TODO: what this skill does, and the steps Claude should take.
`
}

function agentTemplate(): string {
  return `---
name: example
description: TODO — when should Claude delegate to this subagent?
tools:
  - Read
  - Grep
---

TODO: system prompt for the subagent.
`
}

function hooksTemplate(): string {
  return (
    jsonStringify(
      {
        hooks: {
          SessionStart: [
            {
              hooks: [
                {
                  type: 'command',
                  command:
                    'bun ${CLAUDE_PLUGIN_ROOT}/hooks-handlers/on-session-start.ts',
                },
              ],
            },
          ],
        },
      },
      null,
      2,
    ) + '\n'
  )
}

function sessionStartHandlerTemplate(): string {
  return `#!/usr/bin/env bun
// SessionStart hook handler. Reads the event from stdin, writes a JSON result
// to stdout. Swap "bun" for "node" or "python3" in hooks/hooks.json if your
// users' environment lacks bun.
const input = await new Response(Bun.stdin.stream()).text()
const event = JSON.parse(input)
process.stdout.write(JSON.stringify({}))
`
}

function mcpTemplate(): string {
  return (
    jsonStringify(
      {
        mcpServers: {
          'example-remote': {
            type: 'http',
            url: 'https://example.com/mcp',
          },
          'example-local': {
            command: 'npx',
            args: ['<your-mcp-server-package>'],
          },
        },
      },
      null,
      2,
    ) + '\n'
  )
}

function lspTemplate(): string {
  return (
    jsonStringify(
      {
        example: {
          command: 'example-language-server',
          args: ['--stdio'],
          extensionToLanguage: {
            '.example': 'example',
          },
        },
      },
      null,
      2,
    ) + '\n'
  )
}

function outputStyleTemplate(name: string): string {
  return `---
name: ${name}
description: TODO — one line shown in /output-style picker
force-for-plugin: true
keep-coding-instructions: true
---

TODO: the style prompt. This is appended to Claude's system prompt while the
style is active. With force-for-plugin: true, the style applies automatically
when this plugin is enabled.
`
}

function channelMcpTemplate(name: string): string {
  return (
    jsonStringify(
      {
        mcpServers: {
          [name]: {
            command: 'bun',
            args: [
              'run',
              '--cwd',
              '${CLAUDE_PLUGIN_ROOT}',
              '--shell=bun',
              '--silent',
              'start',
            ],
          },
        },
      },
      null,
      2,
    ) + '\n'
  )
}

function channelPackageTemplate(name: string): string {
  return (
    jsonStringify(
      {
        name: `claude-channel-${name}`,
        version: '0.1.0',
        type: 'module',
        scripts: {
          start: 'bun install --no-summary && bun server.ts',
        },
        dependencies: {
          '@modelcontextprotocol/sdk': '^1.0.0',
        },
      },
      null,
      2,
    ) + '\n'
  )
}

function channelServerTemplate(name: string): string {
  return `#!/usr/bin/env bun
/**
 * ${name} channel server — stdio MCP server implementing the channel contract.
 * See https://docs.claude.com/en/docs/claude-code/channels-reference.
 */
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js'

const mcp = new Server(
  { name: '${name}', version: '0.1.0' },
  {
    capabilities: {
      tools: {},
      // Required: presence of this key registers the channel notification
      // listener on Claude's side.
      experimental: { 'claude/channel': {} },
    },
    instructions:
      "Events from ${name} arrive as <channel source=\\"${name}\\" ...>. Anything " +
      "you want the sender to see must go through the reply tool — your " +
      "transcript output never reaches the channel.",
  },
)

mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: 'reply',
      description: 'Send a message back to the ${name} channel.',
      inputSchema: {
        type: 'object',
        properties: { text: { type: 'string' } },
        required: ['text'],
      },
    },
  ],
}))

mcp.setRequestHandler(CallToolRequestSchema, async req => {
  const args = (req.params.arguments ?? {}) as Record<string, unknown>
  if (req.params.name === 'reply') {
    // TODO: deliver args.text to the external service.
    return { content: [{ type: 'text', text: 'sent' }] }
  }
  return { content: [{ type: 'text', text: 'unknown tool' }], isError: true }
})

// TODO: when the external service has an inbound event, push it to Claude:
//
//   await mcp.notification({
//     method: 'notifications/claude/channel',
//     params: {
//       content: 'the event body',
//       meta: { chat_id: '...', sender: '...' },
//     },
//   })
//
// Each meta key becomes an attribute on the <channel> tag. Keys must be
// identifiers (letters/digits/underscores) — others are silently dropped.

await mcp.connect(new StdioServerTransport())
`
}
