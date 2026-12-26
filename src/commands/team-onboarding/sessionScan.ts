import { readdir, readFile, stat } from 'fs/promises'
import { extname, join } from 'path'
import { isFsInaccessible } from '../../utils/errors.js'

export type SessionDescriptor = {
  title?: string
  prNumbers: number[]
  firstMessage?: string
}

export type SessionScanResult = {
  slashCommandCounts: Map<string, number>
  mcpServerCounts: Map<string, number>
  sessionDescriptors: SessionDescriptor[]
  sessionFileCount: number
}

const MAX_SESSION_FILE_BYTES = 50 * 1024 * 1024
const FIRST_MESSAGE_MAX_LENGTH = 200
const MAX_SESSION_DESCRIPTORS = 60
const SLASH_COMMAND_RE = /<command-name>\/([\w:-]+)<\/command-name>/g
const MCP_TOOL_RE = /"name":"mcp__([^"]+?)__([^"]+)"/g
// Cheap substring checks before running the regexes on a transcript line
const COMMAND_NAME_MARKER = '"content":"<command-name>/'
const COMMAND_MESSAGE_MARKER = '"content":"<command-message>'
const TOOL_USE_MARKER = '"type":"tool_use"'
const CUSTOM_TITLE_MARKER = '"type":"custom-title"'
const PR_LINK_MARKER = '"type":"pr-link"'
const USER_ROLE_MARKER = '"role":"user"'
const CUSTOM_TITLE_RE = /"customTitle":"([^"]+)"/
const PR_NUMBER_RE = /"prNumber":(\d+)/
const FIRST_USER_CONTENT_RE = /"role":"user"[^}]*"content":"([^"]+)"/

/**
 * Scan the project's session transcripts modified in the last `windowDays`
 * days: slash command and MCP server usage counts, plus a short descriptor
 * (custom title, linked PRs, first user message) per session.
 */
export async function scanSessionsForOnboarding(
  projectDir: string,
  windowDays: number,
): Promise<SessionScanResult> {
  const result: SessionScanResult = {
    slashCommandCounts: new Map(),
    mcpServerCounts: new Map(),
    sessionDescriptors: [],
    sessionFileCount: 0,
  }
  const cutoff = Date.now() - windowDays * 24 * 60 * 60 * 1000
  let entries: string[]
  try {
    entries = await readdir(projectDir)
  } catch (error) {
    if (isFsInaccessible(error)) return result
    throw error
  }

  // Stat the transcripts concurrently; they are read one at a time below
  const sessionFiles = entries.filter(entry => extname(entry) === '.jsonl')
  const recentFiles = (
    await Promise.all(
      sessionFiles.map(async entry => {
        const filePath = join(projectDir, entry)
        try {
          const fileStat = await stat(filePath)
          if (
            !fileStat.isFile() ||
            fileStat.mtimeMs < cutoff ||
            fileStat.size > MAX_SESSION_FILE_BYTES
          )
            return null
          return filePath
        } catch (error) {
          if (isFsInaccessible(error)) return null
          throw error
        }
      }),
    )
  ).filter(filePath => filePath !== null)

  for (const filePath of recentFiles) {
    let content: string
    try {
      content = await readFile(filePath, 'utf-8')
    } catch (error) {
      if (isFsInaccessible(error)) continue
      throw error
    }
    result.sessionFileCount++

    const descriptor: SessionDescriptor = { prNumbers: [] }
    for (const line of content.split('\n')) {
      if (line.length < 10) continue
      if (
        line.includes(COMMAND_NAME_MARKER) ||
        line.includes(COMMAND_MESSAGE_MARKER)
      ) {
        for (const match of line.matchAll(SLASH_COMMAND_RE)) {
          const name = match[1]!
          result.slashCommandCounts.set(
            name,
            (result.slashCommandCounts.get(name) ?? 0) + 1,
          )
        }
      }
      if (line.includes(TOOL_USE_MARKER) && line.includes('"name":"mcp__')) {
        for (const match of line.matchAll(MCP_TOOL_RE)) {
          const server = match[1]!
          result.mcpServerCounts.set(
            server,
            (result.mcpServerCounts.get(server) ?? 0) + 1,
          )
        }
      }
      if (line.includes(CUSTOM_TITLE_MARKER)) {
        const match = CUSTOM_TITLE_RE.exec(line)
        if (match) descriptor.title = match[1]
      }
      if (line.includes(PR_LINK_MARKER)) {
        const match = PR_NUMBER_RE.exec(line)
        if (match) {
          const prNumber = Number(match[1])
          if (!descriptor.prNumbers.includes(prNumber))
            descriptor.prNumbers.push(prNumber)
        }
      }
      if (
        !descriptor.firstMessage &&
        line.includes(USER_ROLE_MARKER) &&
        !line.includes(COMMAND_NAME_MARKER) &&
        !line.includes('"content":[')
      ) {
        const match = FIRST_USER_CONTENT_RE.exec(line)
        if (match) {
          const text = match[1]!.replace(/\\n/g, ' ').replace(/\\"/g, '"')
          if (text.length > 3 && !text.startsWith('<'))
            descriptor.firstMessage = text.slice(0, FIRST_MESSAGE_MAX_LENGTH)
        }
      }
    }
    if (
      descriptor.title ||
      descriptor.prNumbers.length > 0 ||
      descriptor.firstMessage
    )
      result.sessionDescriptors.push(descriptor)
  }

  // Keep the most informative sessions: titled first, then ones with PRs
  if (result.sessionDescriptors.length > MAX_SESSION_DESCRIPTORS) {
    result.sessionDescriptors.sort((a, b) => {
      const scoreA = (a.title ? 2 : 0) + (a.prNumbers.length > 0 ? 1 : 0)
      return (b.title ? 2 : 0) + (b.prNumbers.length > 0 ? 1 : 0) - scoreA
    })
    result.sessionDescriptors = result.sessionDescriptors.slice(
      0,
      MAX_SESSION_DESCRIPTORS,
    )
  }
  return result
}
