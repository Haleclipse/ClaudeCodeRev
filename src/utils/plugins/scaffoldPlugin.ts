/**
 * The files of a new plugin, as written by `claude plugin init`.
 */

import * as fs from 'fs/promises'
import * as path from 'path'
import { atomicWriteFile } from '../atomicWrite.js'
import { getErrnoCode } from '../errors.js'
import { jsonStringify } from '../slowOperations.js'
import { PluginManifestSchema } from './schemas.js'

const PLUGIN_SCHEMA_URL =
  'https://anthropic.com/claude-code/plugin.schema.json'

/** The optional parts `--with` can add. */
export const SCAFFOLD_COMPONENTS = ['agents', 'hooks', 'mcp', 'lsp']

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
    relPath: path.join('.claude-plugin', 'plugin.json'),
    contents: jsonStringify(manifest, null, 2) + '\n',
  })
  files.push({
    relPath: path.join('skills', name, 'SKILL.md'),
    contents: skillTemplate(name),
  })
  if (components.includes('agents')) {
    files.push({
      relPath: path.join('agents', 'example.md'),
      contents: agentTemplate(),
    })
  }
  if (components.includes('hooks')) {
    files.push(
      {
        relPath: path.join('hooks', 'hooks.json'),
        contents: hooksTemplate(),
      },
      {
        relPath: path.join('hooks-handlers', 'on-session-start.ts'),
        contents: sessionStartHandlerTemplate(),
        mode: 0o755,
      },
    )
  }
  if (components.includes('mcp')) {
    files.push({ relPath: '.mcp.json', contents: mcpTemplate() })
  }
  if (components.includes('lsp')) {
    files.push({ relPath: '.lsp.json', contents: lspTemplate() })
  }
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
  const root = path.resolve(targetDir)
  if (!options.force) {
    try {
      await fs.mkdir(path.join(root, '.claude-plugin'))
    } catch (error) {
      if (getErrnoCode(error) === 'EEXIST') {
        return {
          ok: false,
          error: `${path.join(root, '.claude-plugin')} already exists. Use --force to overwrite.`,
        }
      }
      if (getErrnoCode(error) !== 'ENOENT') throw error
    }
  }
  const skipped: string[] = []
  for (const file of files) {
    const filePath = path.resolve(root, file.relPath)
    const fromRoot = path.relative(root, filePath)
    if (fromRoot.startsWith('..' + path.sep) || fromRoot === '..') {
      return {
        ok: false,
        error: `Refusing to write outside ${root}: ${file.relPath}`,
      }
    }
    await fs.mkdir(path.dirname(filePath), { recursive: true })
    if (options.force) {
      await atomicWriteFile(filePath, file.contents, file.mode)
    } else {
      try {
        await fs.writeFile(filePath, file.contents, {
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
          example: {
            type: 'http',
            url: 'https://example.com/mcp',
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
