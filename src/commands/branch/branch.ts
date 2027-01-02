import { randomUUID, type UUID } from 'crypto'
import { once } from 'events'
import { createReadStream, createWriteStream, type ReadStream } from 'fs'
import { mkdir, unlink } from 'fs/promises'
import { createInterface } from 'readline'
import { finished } from 'stream/promises'
import { getOriginalCwd, getSessionId } from '../../bootstrap/state.js'
import type { LocalJSXCommandContext } from '../../commands.js'
import { logEvent } from '../../services/analytics/index.js'
import type { LocalJSXCommandOnDone } from '../../types/command.js'
import type { Message } from '../../types/message.js'
import type {
  ContentReplacementEntry,
  Entry,
  LogOption,
  SerializedMessage,
  TranscriptMessage,
} from '../../types/logs.js'
import { isENOENT, toError } from '../../utils/errors.js'
import { logError } from '../../utils/log.js'
import { getProjectDir, getTranscriptPath } from '../../utils/sessionPaths.js'
import {
  getCurrentSessionTitle,
  getMaterializedSessionFile,
  getTranscriptPathForSession,
  isTranscriptMessage,
  saveAgentName,
  saveCustomTitle,
  searchSessionsByCustomTitle,
} from '../../utils/sessionStorage.js'
import { jsonParse, jsonStringify } from '../../utils/slowOperations.js'
import { escapeRegExp, textBefore } from '../../utils/stringUtils.js'

type TranscriptEntry = TranscriptMessage & {
  forkedFrom?: {
    sessionId: string
    messageUuid: UUID
  }
}

/**
 * Derive a single-line title base from the first user message.
 * Collapses whitespace — multiline first messages (pasted stacks, code)
 * otherwise flow into the saved title and break the resume hint.
 */
export function deriveFirstPrompt(
  firstUserMessage: Extract<SerializedMessage, { type: 'user' }> | undefined,
): string {
  const content = firstUserMessage?.message?.content
  if (!content) return 'Branched conversation'
  const raw =
    typeof content === 'string'
      ? content
      : content.find(
          (block): block is { type: 'text'; text: string } =>
            block.type === 'text',
        )?.text
  if (!raw) return 'Branched conversation'
  return (
    raw.replace(/\s+/g, ' ').trim().slice(0, 100).trimEnd() ||
    'Branched conversation'
  )
}

/**
 * Creates a fork of the current conversation: the messages of `messages`, in
 * that order, as the transcript file records them. Preserves all original
 * metadata (timestamps, gitBranch, etc.) while updating sessionId and adding
 * forkedFrom traceability.
 */
export async function createFork(
  messages: Message[],
  customTitle?: string,
  extraMessages?: SerializedMessage[],
): Promise<{
  sessionId: UUID
  title: string | undefined
  forkPath: string
  serializedMessages: SerializedMessage[]
  contentReplacementRecords: ContentReplacementEntry['replacements']
}> {
  const forkSessionId = randomUUID() as UUID
  const originalSessionId = getSessionId()
  const projectDir = getProjectDir(getOriginalCwd())
  const forkSessionPath = getTranscriptPathForSession(forkSessionId)
  // The transcript may have been materialized elsewhere than the path the
  // current working directory maps to (e.g. after entering a worktree)
  const currentTranscriptPath =
    getMaterializedSessionFile() ?? getTranscriptPath()

  // Ensure project directory exists
  await mkdir(projectDir, { recursive: true, mode: 0o700 })

  // Open the current transcript before creating the fork file, so a missing
  // transcript fails without leaving anything behind
  let input: ReadStream
  try {
    input = createReadStream(currentTranscriptPath, { encoding: 'utf8' })
    await once(input, 'open')
  } catch (error) {
    if (isENOENT(error)) {
      throw new Error('No conversation to branch')
    }
    logError(error)
    throw error
  }

  // The transcript is read line by line, keeping only the chain's entries
  const output = createWriteStream(forkSessionPath, {
    encoding: 'utf8',
    mode: 0o600,
  })
  let writeError: Error | null = null
  output.on('error', error => {
    writeError = toError(error)
  })

  const lines = createInterface({ input, crlfDelay: Infinity })
  const chainUuids = new Set<string>(messages.map(m => m.uuid))
  const entriesByUuid = new Map<string, TranscriptMessage>()
  const contentReplacementRecords: ContentReplacementEntry['replacements'] = []
  // Remove the partially written fork file
  const discardFork = async (): Promise<void> => {
    output.destroy()
    await unlink(forkSessionPath).catch(() => {})
  }
  const writeLine = async (line: string): Promise<void> => {
    if (writeError) {
      await discardFork()
      throw writeError
    }
    if (!output.write(line)) {
      await once(output, 'drain').catch(() => {})
    }
  }

  try {
    for await (const line of lines) {
      if (line.length === 0) continue
      let entry: Entry
      try {
        entry = jsonParse(line) as Entry
      } catch {
        continue
      }

      // Content-replacement entries for the original session. These record which
      // tool_result blocks were replaced with previews by the per-message budget.
      // Without them in the fork JSONL, `claude -r {forkId}` reconstructs state
      // with an empty replacements Map → previously-replaced results are classified
      // as FROZEN and sent as full content (prompt cache miss + permanent overage).
      // sessionId must be rewritten since loadTranscriptFile keys lookup by the
      // session's messages' sessionId.
      if (
        entry.type === 'content-replacement' &&
        entry.sessionId === originalSessionId
      ) {
        contentReplacementRecords.push(...entry.replacements)
        continue
      }

      // Only main conversation messages on the chain are copied (no sidechains
      // or non-message entries)
      if (
        !isTranscriptMessage(entry) ||
        entry.isSidechain ||
        !chainUuids.has(entry.uuid)
      )
        continue
      entriesByUuid.set(entry.uuid, entry)
    }
  } catch (error) {
    await discardFork()
    throw error
  } finally {
    lines.close()
    input.destroy()
  }

  // Build forked entries with new sessionId and preserved metadata, rechaining
  // parentUuid along the chain
  let parentUuid: UUID | null = null
  let lastEntry: TranscriptMessage | null = null
  const serializedMessages: SerializedMessage[] = []
  try {
    for (const message of messages) {
      const entry = entriesByUuid.get(message.uuid)
      if (!entry) continue

      // Create forked transcript entry preserving all original metadata
      const forkedEntry: TranscriptEntry = {
        ...entry,
        sessionId: forkSessionId,
        parentUuid,
        isSidechain: false,
        // The fork is a normal session, not a background one
        sessionKind: undefined,
        forkedFrom: {
          sessionId: originalSessionId,
          messageUuid: entry.uuid,
        },
      }

      // Build serialized message for LogOption
      const serialized: SerializedMessage = {
        ...entry,
        sessionId: forkSessionId,
      }

      serializedMessages.push(serialized)
      lastEntry = entry
      await writeLine(jsonStringify(forkedEntry) + '\n')
      if (entry.type !== 'progress') {
        parentUuid = entry.uuid
      }
    }
  } catch (error) {
    await discardFork()
    throw error
  }

  if (lastEntry === null) {
    await discardFork()
    throw new Error('No messages to branch')
  }

  // Append extra messages (e.g. a /btw thread) after the copied conversation,
  // taking session metadata from the last copied entry.
  if (extraMessages?.length) {
    for (const message of extraMessages) {
      const serialized = {
        ...message,
        cwd: lastEntry.cwd,
        userType: lastEntry.userType,
        entrypoint: lastEntry.entrypoint,
        version: lastEntry.version,
        gitBranch: lastEntry.gitBranch,
        sessionId: forkSessionId,
        timestamp: new Date().toISOString(),
      } as SerializedMessage
      const forkedEntry = {
        ...serialized,
        parentUuid,
        isSidechain: false,
      } as TranscriptEntry
      serializedMessages.push(serialized)
      await writeLine(jsonStringify(forkedEntry) + '\n')
      if (message.type !== 'progress') {
        parentUuid = message.uuid
      }
    }
  }

  // Append content-replacement entry (if any) with the fork's sessionId.
  // Written as a SINGLE entry (same shape as insertContentReplacement) so
  // loadTranscriptFile's content-replacement branch picks it up.
  if (contentReplacementRecords.length > 0) {
    await writeLine(
      jsonStringify({
        type: 'content-replacement',
        sessionId: forkSessionId,
        replacements: contentReplacementRecords,
      }) + '\n',
    )
  }

  output.end()
  await finished(output).catch(() => {})
  if (writeError) {
    await discardFork()
    throw writeError
  }

  return {
    sessionId: forkSessionId,
    title: customTitle,
    forkPath: forkSessionPath,
    serializedMessages,
    contentReplacementRecords,
  }
}

/**
 * Generates a unique fork name by checking for collisions with existing session names.
 * If "baseName (Branch)" already exists, tries "baseName (Branch 2)", "baseName (Branch 3)", etc.
 */
async function getUniqueForkName(baseName: string): Promise<string> {
  const candidateName = `${baseName} (Branch)`

  // Check if this exact name already exists
  const existingWithExactName = await searchSessionsByCustomTitle(
    candidateName,
    { exact: true },
  )

  if (existingWithExactName.length === 0) {
    return candidateName
  }

  // Name collision - find a unique numbered suffix
  // Search for all sessions that start with the base pattern
  const existingForks = await searchSessionsByCustomTitle(`${baseName} (Branch`)

  // Extract existing fork numbers to find the next available
  const usedNumbers = new Set<number>([1]) // Consider " (Branch)" as number 1
  const forkNumberPattern = new RegExp(
    `^${escapeRegExp(baseName)} \\(Branch(?: (\\d+))?\\)$`,
  )

  for (const session of existingForks) {
    const match = session.customTitle?.match(forkNumberPattern)
    if (match) {
      if (match[1]) {
        usedNumbers.add(parseInt(match[1], 10))
      } else {
        usedNumbers.add(1) // " (Branch)" without number is treated as 1
      }
    }
  }

  // Find the next available number
  let nextNumber = 2
  while (usedNumbers.has(nextNumber)) {
    nextNumber++
  }

  return `${baseName} (Branch ${nextNumber})`
}

export type BranchOptions = {
  customTitle?: string
  /** Messages appended to the branch after the copied conversation. */
  extraMessages?: SerializedMessage[]
}

/**
 * Forks the current conversation and resumes into the branch. Returns true on
 * success, false when branching failed (onDone has been called either way).
 */
export async function branchAndResume(
  context: LocalJSXCommandContext,
  onDone: LocalJSXCommandOnDone,
  options: BranchOptions = {},
): Promise<boolean> {
  const originalSessionId = getSessionId()
  const originalTitle = getCurrentSessionTitle(originalSessionId)

  try {
    const {
      sessionId,
      title,
      forkPath,
      serializedMessages,
      contentReplacementRecords,
    } = await createFork(
      context.messages,
      options.customTitle,
      options.extraMessages,
    )

    // Build LogOption for resume
    const now = new Date()
    const firstPrompt = deriveFirstPrompt(
      serializedMessages.find(m => m.type === 'user'),
    )

    // Save custom title - use a provided title (whitespace runs collapsed), else
    // firstPrompt. This ensures /status and /resume show the same session name
    // A title taken from the prompt gets a " (Branch)" suffix to make it clear
    // this is a branched session, numbered on collisions (e.g., " (Branch 2)")
    const effectiveTitle =
      title?.replace(/\s+/g, ' ').trim() ??
      (await getUniqueForkName(firstPrompt))
    const titleSource = title ? 'user' : 'auto'
    await saveCustomTitle(sessionId, effectiveTitle, forkPath, titleSource)
    // The branch's agent name follows its title
    await saveAgentName(sessionId, effectiveTitle, forkPath, titleSource)

    logEvent('tengu_conversation_forked', {
      message_count: serializedMessages.length,
      has_custom_title: !!title,
    })

    const forkLog: LogOption = {
      date: textBefore(now.toISOString(), 'T'),
      messages: serializedMessages,
      fullPath: forkPath,
      value: now.getTime(),
      created: now,
      modified: now,
      firstPrompt,
      messageCount: serializedMessages.length,
      isSidechain: false,
      sessionId,
      customTitle: effectiveTitle,
      agentName: effectiveTitle,
      contentReplacements: contentReplacementRecords,
    }

    // Resume into the fork
    const titleInfo = title ? ` "${effectiveTitle}"` : ''
    const originalLabel = originalTitle ? ` ("${originalTitle}")` : ''
    const successMessage = `Branched conversation${titleInfo}. You are now in the new branch (session ${sessionId}). Use /resume ${originalSessionId}${originalLabel} to return to the original, or run \`claude -r ${originalSessionId}\` in a new terminal.`

    if (context.resume) {
      await context.resume(sessionId, forkLog, 'fork')
      onDone(successMessage, { display: 'system' })
    } else {
      // Fallback if resume not available
      onDone(
        `Branched conversation${titleInfo}. Resume with: /resume ${sessionId}`,
      )
    }

    return true
  } catch (error) {
    const message =
      error instanceof Error ? error.message : 'Unknown error occurred'
    onDone(`Failed to branch conversation: ${message}`)
    return false
  }
}

export async function call(
  onDone: LocalJSXCommandOnDone,
  context: LocalJSXCommandContext,
  args: string,
): Promise<React.ReactNode> {
  await branchAndResume(context, onDone, {
    customTitle: args?.trim() || undefined,
  })
  return null
}
