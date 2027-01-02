import { feature } from 'bun:bundle'
import type { UUID } from 'crypto'
import type { Dirent } from 'fs'
// Sync fs primitives for readFileTailSync — separate from fs/promises
// imports above. Named (not wildcard) per CLAUDE.md style; no collisions
// with the async-suffixed names.
import { closeSync, fstatSync, openSync, readSync } from 'fs'
import {
  type FileHandle,
  appendFile as fsAppendFile,
  open as fsOpen,
  mkdir,
  readdir,
  readFile,
  realpath,
  stat,
  unlink,
  writeFile,
} from 'fs/promises'
import memoize from 'lodash-es/memoize.js'
import { basename, dirname, join } from 'path'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from 'src/services/analytics/index.js'
import {
  getOriginalCwd,
  getPlanSlugCache,
  getPromptId,
  getSessionId,
  getSessionProjectDir,
  isSessionPersistenceDisabled,
  switchSession,
} from '../bootstrap/state.js'
import { refreshRepoBranches } from '../cli/repoCheckouts.js'
import { builtInCommandNames } from '../commands.js'
import { COMMAND_NAME_TAG, TICK_TAG } from '../constants/xml.js'
import * as sessionIngress from '../services/api/sessionIngress.js'
import type { IsolationLatchKind } from '../services/tools/toolIsolationLatch.js'
import { REPL_TOOL_NAME } from '../tools/REPLTool/constants.js'
import {
  type AgentId,
  asAgentId,
  asSessionId,
  type SessionId,
} from '../types/ids.js'
import type { AttributionSnapshotMessage } from '../types/logs.js'
import {
  type ContentReplacementEntry,
  type ForkContextRefEntry,
  type ContextCollapseCommitEntry,
  type ContextCollapseSnapshotEntry,
  type Entry,
  type FileHistorySnapshotMessage,
  type LogOption,
  type PersistedWorktreeSession,
  type SerializedMessage,
  sortLogs,
  type TranscriptMessage,
} from '../types/logs.js'
import type {
  AssistantMessage,
  AttachmentMessage,
  Message,
  SystemCompactBoundaryMessage,
  SystemMessage,
  UserMessage,
} from '../types/message.js'
import type { QueueOperationMessage } from '../types/messageQueueTypes.js'
import type { PermissionMode } from '../types/permissions.js'
import { count, uniq } from './array.js'
import { registerCleanup } from './cleanupRegistry.js'
import {
  envSessionKind,
  type SessionKind,
  updateSessionName,
} from './concurrentSessions.js'
import { getCwd } from './cwd.js'
import { logForDebugging } from './debug.js'
import { logForDiagnosticsNoPII } from './diagLogs.js'
import { getClaudeConfigHomeDir, isEnvTruthy } from './envUtils.js'
import {
  errorMessage,
  getErrnoCode,
  isENOENT,
  isFsInaccessible,
  isSystemError,
} from './errors.js'
import type {
  HookDeferredToolAttachment,
  HookSuccessAttachment,
} from './attachments.js'
import type { FileHistorySnapshot } from './fileHistory.js'
import { formatFileSize } from './format.js'
import { getFsImplementation, tailFile } from './fsOperations.js'
import { getWorktreePaths } from './getWorktreePaths.js'
import { getBranch } from './git.js'
import { gracefulShutdownSync, isShuttingDown } from './gracefulShutdown.js'
import { parseJSONL } from './json.js'
import { logError } from './log.js'
import {
  extractTag,
  isCompactBoundaryMessage,
  transformAttachmentForTranscript,
  truncateOriginalFileForTranscript,
} from './messages.js'
import { sanitizePath } from './path.js'
import {
  getAgentTranscriptPath,
  getProjectDir,
  getProjectsDir,
  getTranscriptPath,
  listSubagentIdsFromDisk,
} from './sessionPaths.js'
import {
  extractJsonStringField,
  extractLastJsonStringField,
  listProjectDirCandidates,
  LITE_READ_BUF_SIZE,
  readHeadAndTail,
  resolveExistingProjectDir,
  SKIP_PRECOMPACT_THRESHOLD,
  writeJsonlEntries,
} from './sessionStoragePortable.js'
import { createSignal } from './signal.js'
import {
  jsonlJoin,
  jsonlLine,
  jsonParse,
  jsonStringify,
} from './slowOperations.js'
import { replaceLoneSurrogatesInPlace } from './stringUtils.js'
import type { ContentReplacementRecord } from './toolResultStorage.js'
import { validateUuid } from './uuid.js'

// Cache MACRO.VERSION at module level to work around bun --define bug in async contexts
// See: https://github.com/oven-sh/bun/issues/26168
const VERSION = typeof MACRO !== 'undefined' ? MACRO.VERSION : 'unknown'

type Transcript = (
  | UserMessage
  | AssistantMessage
  | AttachmentMessage
  | SystemMessage
)[]

// Use getOriginalCwd() at each call site instead of capturing at module load
// time. getCwd() at import time may run before bootstrap resolves symlinks via
// realpathSync, causing a different sanitized project directory than what
// getOriginalCwd() returns after bootstrap. This split-brain made sessions
// saved under one path invisible when loaded via the other.

/**
 * Pre-compiled regex to skip non-meaningful messages when extracting first prompt.
 * Matches anything starting with a lowercase XML-like tag (IDE context, hook
 * output, task notifications, channel messages, etc.) or a synthetic interrupt
 * marker. Kept in sync with sessionStoragePortable.ts — generic pattern avoids
 * an ever-growing allowlist that falls behind as new notification types ship.
 */
// 50MB — prevents OOM in the tombstone slow path which reads + rewrites the
// entire session file. Session files can grow to multiple GB (inc-3930).
const MAX_TOMBSTONE_REWRITE_BYTES = 50 * 1024 * 1024

const SKIP_FIRST_PROMPT_PATTERN =
  /^(?:\s*<[a-z][\w-]*[\s>]|\[Request interrupted by user[^\]]*\])/

/**
 * Type guard to check if an entry is a transcript message.
 * Transcript messages include user, assistant, attachment, and system messages.
 * IMPORTANT: This is the single source of truth for what constitutes a transcript message.
 * loadTranscriptFile() uses this to determine which messages to load into the chain.
 *
 * Progress messages are NOT transcript messages. They are ephemeral UI state
 * and must not be persisted to the JSONL or participate in the parentUuid
 * chain. Including them caused chain forks that orphaned real conversation
 * messages on resume (see #14373, #23537).
 */
export function isTranscriptMessage(entry: Entry): entry is TranscriptMessage {
  return (
    entry.type === 'user' ||
    entry.type === 'assistant' ||
    entry.type === 'attachment' ||
    entry.type === 'system'
  )
}

/**
 * How Project.appendEntry writes each entry type. Types not listed are not
 * written.
 * - always: appended to the session file
 * - route-by-agent: subagent records go to the sidechain file (for AgentTool
 *   resume); main-thread records go to the session file (for /resume)
 * - dedup-transcript: transcript messages (and progress), deduped by uuid
 *   against the session's messages and persisted remotely
 *
 * marble-origami-commit: commit order matters for restore (later commits may
 * reference earlier commits' summary messages), so these must be written in
 * the order received and read back sequentially. marble-origami-snapshot:
 * last-wins on restore — later entries supersede.
 */
type AppendEntryPolicy = 'always' | 'route-by-agent' | 'dedup-transcript'
export const ENTRY_APPEND_POLICY: Record<string, AppendEntryPolicy> = {
  user: 'dedup-transcript',
  assistant: 'dedup-transcript',
  attachment: 'dedup-transcript',
  system: 'dedup-transcript',
  progress: 'dedup-transcript',
  summary: 'always',
  'custom-title': 'always',
  'ai-title': 'always',
  'last-prompt': 'always',
  tag: 'always',
  'agent-name': 'always',
  'agent-color': 'always',
  'agent-setting': 'always',
  'pr-link': 'always',
  'frame-link': 'always',
  'bridge-session': 'always',
  'file-history-snapshot': 'always',
  'attribution-snapshot': 'always',
  'speculation-accept': 'always',
  mode: 'always',
  'permission-mode': 'always',
  'isolation-latch': 'always',
  'worktree-state': 'always',
  'queue-operation': 'always',
  'marble-origami-commit': 'always',
  'marble-origami-snapshot': 'always',
  'content-replacement': 'route-by-agent',
  'fork-context-ref': 'route-by-agent',
}

/**
 * Entries that participate in the parentUuid chain. Used on the write path
 * (insertMessageChain, useLogMessages) to skip progress when assigning
 * parentUuid. Old transcripts with progress already in the chain are handled
 * by the progressBridge rewrite in loadTranscriptFile.
 */
export function isChainParticipant(m: Pick<Message, 'type'>): boolean {
  return m.type !== 'progress'
}

/**
 * End index for an incremental transcript write starting at `start`. While a
 * turn is in progress, stop before the first assistant message that is still
 * streaming (stop_reason null) so it is written once its final usage arrives.
 */
export function transcriptCursorEnd(
  messages: readonly Message[],
  start: number,
  inProgress: boolean,
): number {
  if (!inProgress) return messages.length
  for (let i = start; i < messages.length; i++) {
    const m = messages[i]!
    if (m.type === 'assistant' && m.message.stop_reason === null) return i
  }
  return messages.length
}

type LegacyProgressEntry = {
  type: 'progress'
  uuid: UUID
  parentUuid: UUID | null
}

/**
 * Progress entries in transcripts written before PR #24099. They are not
 * in the Entry type union anymore but still exist on disk with uuid and
 * parentUuid fields. loadTranscriptFile bridges the chain across them.
 */
function isLegacyProgressEntry(entry: unknown): entry is LegacyProgressEntry {
  return (
    typeof entry === 'object' &&
    entry !== null &&
    'type' in entry &&
    entry.type === 'progress' &&
    'uuid' in entry &&
    typeof entry.uuid === 'string'
  )
}

/**
 * High-frequency tool progress ticks (1/sec for Sleep, per-chunk for Bash).
 * These are UI-only: not sent to the API, not rendered after the tool
 * completes. Used by REPL.tsx to replace-in-place instead of appending, and
 * by loadTranscriptFile to skip legacy entries from old transcripts.
 */
const EPHEMERAL_PROGRESS_TYPES = new Set([
  'bash_progress',
  'powershell_progress',
  'mcp_progress',
  ...(feature('PROACTIVE') || feature('KAIROS')
    ? (['sleep_progress'] as const)
    : []),
  'repl_tool_call',
])
export function isEphemeralToolProgress(dataType: unknown): boolean {
  return typeof dataType === 'string' && EPHEMERAL_PROGRESS_TYPES.has(dataType)
}

// Path of the transcript file the current Project writes to, or null when none
// has been materialized.
export function getMaterializedSessionFile(): string | null {
  return project?.sessionFile ?? null
}

export function getTranscriptPathForSession(sessionId: string): string {
  // When asking for the CURRENT session's transcript, honor sessionProjectDir
  // the same way getTranscriptPath() does. Without this, hooks get a
  // transcript_path computed from originalCwd while the actual file was
  // written to sessionProjectDir (set by switchActiveSession on resume/branch)
  // — different directories, so the hook sees MISSING (gh-30217). CC-34
  // made sessionId + sessionProjectDir atomic precisely to prevent this
  // kind of drift; this function just wasn't updated to read both.
  //
  // For OTHER session IDs we can only guess via originalCwd — we don't
  // track a sessionId→projectDir map. Callers wanting a specific other
  // session's path should pass fullPath explicitly (most save* functions
  // already accept this).
  // For the current session, prefer the transcript file actually being written:
  // after EnterWorktree the path derived from the new cwd does not exist.
  if (sessionId === getSessionId()) {
    return getMaterializedSessionFile() ?? getTranscriptPath()
  }
  const projectDir = getProjectDir(getOriginalCwd())
  return join(projectDir, `${sessionId}.jsonl`)
}

// 50 MB — session JSONL can grow to multiple GB (inc-3930). Callers that
// read the raw transcript must bail out above this threshold to avoid OOM.
export const MAX_TRANSCRIPT_READ_BYTES = 50 * 1024 * 1024

// Prefix of each line the large-transcript index pass searches: the sidechain
// flag sits near the start of a line, so does the compact_boundary subtype.
export const INDEX_HEAD_SCAN_BYTES = 256
export const INDEX_BOUNDARY_SCAN_BYTES = 4096
// last-prompt lines are short and carry their type marker near the start: only
// lines below the first size, searched up to the second, are parsed for it.
export const INDEX_LAST_PROMPT_SCAN_BYTES = 1024
export const LAST_PROMPT_PREFIX_SCAN_BYTES = 64

function getAgentMetadataPath(agentId: AgentId): string {
  return getAgentTranscriptPath(agentId).replace(/\.jsonl$/, '.meta.json')
}

export type AgentMetadata = {
  agentType: string
  /** Worktree path if the agent was spawned with isolation: "worktree" */
  worktreePath?: string
  /** Working directory the agent was started with */
  cwd?: string
  /** Original task description from the AgentTool input. Persisted so a
   * resumed agent's notification can show the original description instead
   * of a placeholder. Optional — older metadata files lack this field. */
  description?: string
  /** Name the agent was started with */
  name?: string
  /** The tool use that spawned the agent */
  toolUseId?: string
}

/**
 * Persist the agentType used to launch a subagent. Read by resume to
 * route correctly when subagent_type is omitted — without this, resuming
 * a fork silently degrades to general-purpose (4KB system prompt, no
 * inherited history). Sidecar file avoids JSONL schema changes.
 *
 * Also stores the worktreePath when the agent was spawned with worktree
 * isolation, enabling resume to restore the correct cwd.
 *
 * Then mirrors an agent_metadata entry to the agent's .jsonl path, so the
 * session mirror (stream-json --session-mirror) receives the metadata too.
 */
export async function writeAgentMetadata(
  agentId: AgentId,
  metadata: AgentMetadata,
): Promise<void> {
  const path = getAgentMetadataPath(agentId)
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, jsonStringify(metadata))
  const transcriptPath = path.replace(/\.meta\.json$/, '.jsonl')
  getProject().fireMirror(transcriptPath, [
    {
      type: 'agent_metadata',
      agentType: metadata.agentType,
      ...(metadata.worktreePath && { worktreePath: metadata.worktreePath }),
      ...(metadata.cwd && { cwd: metadata.cwd }),
      ...(metadata.description && { description: metadata.description }),
      ...(metadata.name && { name: metadata.name }),
      ...(metadata.toolUseId && { toolUseId: metadata.toolUseId }),
    },
  ])
}

export async function readAgentMetadata(
  agentId: AgentId,
): Promise<AgentMetadata | null> {
  const path = getAgentMetadataPath(agentId)
  try {
    const raw = await readFile(path, 'utf-8')
    return jsonParse(raw) as AgentMetadata
  } catch (e) {
    if (isFsInaccessible(e)) return null
    throw e
  }
}

export type RemoteAgentMetadata = {
  taskId: string
  remoteTaskType: string
  /** CCR session ID — used to fetch live status from the Sessions API on resume. */
  sessionId: string
  title: string
  command: string
  spawnedAt: number
  toolUseId?: string
  isLongRunning?: boolean
  isUltraplan?: boolean
  isRemoteReview?: boolean
  remoteTaskMetadata?: Record<string, unknown>
}

function getRemoteAgentsDir(): string {
  // Same sessionProjectDir fallback as getAgentTranscriptPath — the project
  // dir (containing the .jsonl), not the session dir, so sessionId is joined.
  const projectDir = getSessionProjectDir() ?? getProjectDir(getOriginalCwd())
  return join(projectDir, getSessionId(), 'remote-agents')
}

function getRemoteAgentMetadataPath(taskId: string): string {
  return join(getRemoteAgentsDir(), `remote-agent-${taskId}.meta.json`)
}

/**
 * Persist metadata for a remote-agent task so it can be restored on session
 * resume. Per-task sidecar file (sibling dir to subagents/) survives
 * hydrateSessionFromRemote's .jsonl wipe; status is always fetched fresh
 * from CCR on restore — only identity is persisted locally.
 */
export async function writeRemoteAgentMetadata(
  taskId: string,
  metadata: RemoteAgentMetadata,
): Promise<void> {
  const path = getRemoteAgentMetadataPath(taskId)
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, jsonStringify(metadata))
}

export async function readRemoteAgentMetadata(
  taskId: string,
): Promise<RemoteAgentMetadata | null> {
  const path = getRemoteAgentMetadataPath(taskId)
  try {
    const raw = await readFile(path, 'utf-8')
    return jsonParse(raw) as RemoteAgentMetadata
  } catch (e) {
    if (isFsInaccessible(e)) return null
    throw e
  }
}

export async function deleteRemoteAgentMetadata(taskId: string): Promise<void> {
  const path = getRemoteAgentMetadataPath(taskId)
  try {
    await unlink(path)
  } catch (e) {
    if (isFsInaccessible(e)) return
    throw e
  }
}

/**
 * Scan the remote-agents/ directory for all persisted metadata files.
 * Used by restoreRemoteAgentTasks to reconnect to still-running CCR sessions.
 */
export async function listRemoteAgentMetadata(): Promise<
  RemoteAgentMetadata[]
> {
  const dir = getRemoteAgentsDir()
  let entries: Dirent[]
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch (e) {
    if (isFsInaccessible(e)) return []
    throw e
  }
  const results: RemoteAgentMetadata[] = []
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.meta.json')) continue
    try {
      const raw = await readFile(join(dir, entry.name), 'utf-8')
      results.push(jsonParse(raw) as RemoteAgentMetadata)
    } catch (e) {
      // Skip unreadable or corrupt files — a partial write from a crashed
      // fire-and-forget persist shouldn't take down the whole restore.
      logForDebugging(
        `listRemoteAgentMetadata: skipping ${entry.name}: ${String(e)}`,
      )
    }
  }
  return results
}

export function sessionIdExists(sessionId: string): boolean {
  const projectDir = getSessionProjectDir() ?? getProjectDir(getOriginalCwd())
  const sessionFile = join(projectDir, `${sessionId}.jsonl`)
  const fs = getFsImplementation()
  try {
    fs.statSync(sessionFile)
    return true
  } catch {
    return false
  }
}

// exported for testing
export function getNodeEnv(): string {
  return process.env.NODE_ENV || 'development'
}

export function isTranscriptPersistenceDisabled(): boolean {
  const allowTestPersistence = isEnvTruthy(
    process.env.TEST_ENABLE_SESSION_PERSISTENCE,
  )
  return (
    (getNodeEnv() === 'test' && !allowTestPersistence) ||
    isSessionPersistenceDisabled() ||
    isEnvTruthy(process.env.CLAUDE_CODE_SKIP_PROMPT_HISTORY)
  )
}

// exported for testing
export function getUserType(): string {
  return process.env.USER_TYPE || 'external'
}

function getEntrypoint(): string | undefined {
  return process.env.CLAUDE_CODE_ENTRYPOINT
}

export function isCustomTitleEnabled(): boolean {
  return true
}

/**
 * Record the current session's project dir in the .session-aliases file of
 * `addedDir`'s project dir, so that listing sessions there includes it.
 */
export async function recordSessionAlias(addedDir: string): Promise<void> {
  if (isTranscriptPersistenceDisabled()) return

  let resolvedDir = addedDir
  try {
    resolvedDir = (await realpath(addedDir)).normalize('NFC')
  } catch (e) {
    if (!isENOENT(e)) {
      logForDebugging(`recordSessionAlias: realpath failed for ${addedDir}: ${e}`, {
        level: 'error',
      })
    }
  }

  const sessionProjectDir =
    getSessionProjectDir() ?? getProjectDir(getOriginalCwd())
  const aliasProjectDir = getProjectDir(resolvedDir)
  if (aliasProjectDir === sessionProjectDir) return

  const aliasFile = join(aliasProjectDir, SESSION_ALIASES_FILENAME)
  try {
    if ((await readFile(aliasFile, 'utf8')).split('\n').includes(sessionProjectDir)) {
      return
    }
  } catch (e) {
    if (!isENOENT(e)) {
      logError(e)
      return
    }
    try {
      await mkdir(dirname(aliasFile), { recursive: true, mode: 0o700 })
    } catch (mkdirError) {
      logError(mkdirError)
      return
    }
  }

  try {
    await fsAppendFile(aliasFile, sessionProjectDir + '\n', { mode: 0o600 })
  } catch (e) {
    logError(e)
  }
}

/** The project dirs listed in `cwd`'s .session-aliases file. */
async function readSessionAliases(cwd: string): Promise<string[]> {
  const aliasFile = join(getProjectDir(cwd), SESSION_ALIASES_FILENAME)
  try {
    const content = await readFile(aliasFile, 'utf8')
    return uniq(content.split('\n').filter(line => line.length > 0))
  } catch (e) {
    if (!isENOENT(e)) logError(e)
    return []
  }
}

const SESSION_ALIASES_FILENAME = '.session-aliases'

let project: Project | null = null
let cleanupRegistered = false

function getProject(): Project {
  if (!project) {
    project = new Project()

    // Register flush as a cleanup handler (only once)
    if (!cleanupRegistered) {
      registerCleanup(async () => {
        // Flush queued writes first, then re-append session metadata
        // (customTitle, tag) so they always appear in the last 64KB tail
        // window. readLiteMetadata only reads the tail to extract these
        // fields — if enough messages are appended after a /rename, the
        // custom-title entry gets pushed outside the window and --resume
        // shows the auto-generated firstPrompt instead.
        await project?.flush()
        try {
          project?.reAppendSessionMetadata()
        } catch {
          // Best-effort — don't let metadata re-append crash the cleanup
        }
      })
      cleanupRegistered = true
    }
  }
  return project
}

/**
 * Reset the Project singleton's flush state for testing.
 * This ensures tests don't interfere with each other via shared counter state.
 */
export function resetProjectFlushStateForTesting(): void {
  project?._resetFlushState()
}

/**
 * Reset the entire Project singleton for testing.
 * This ensures tests with different CLAUDE_CONFIG_DIR values
 * don't share stale sessionFile paths.
 */
export function resetProjectForTesting(): void {
  project = null
}

export function setSessionFileForTesting(path: string): void {
  getProject().sessionFile = path
}

export function getCurrentSessionFile(): string | null {
  return getProject().sessionFile
}

type InternalEventWriter = (
  eventType: string,
  payload: Record<string, unknown>,
  options?: {
    isCompaction?: boolean
    agentId?: string
    preservedEventIds?: string[]
  },
) => Promise<void>

/**
 * Register a CCR v2 internal event writer for transcript persistence.
 * When set, transcript messages are written as internal worker events
 * instead of going through v1 Session Ingress.
 */
export function setInternalEventWriter(writer: InternalEventWriter): void {
  getProject().setInternalEventWriter(writer)
}

/**
 * Unregister the CCR v2 internal event writer (transport torn down).
 * Subsequent transcript writes fall back to the local file / v1 ingress path.
 */
export function clearInternalEventWriter(): void {
  getProject().clearInternalEventWriter()
}

type SessionMirror = (filePath: string, entries: unknown[]) => void

/**
 * Register a callback that receives the transcript entries after each write
 * (stream-json with --session-mirror emits them as transcript_mirror frames).
 */
export function addSessionMirror(mirror: SessionMirror): void {
  getProject().addMirror(mirror)
}

export function fireSessionMirror(filePath: string, entries: unknown[]): void {
  getProject().fireMirror(filePath, entries)
}

/** Count a transcript write made outside the Project queue as pending for flush. */
export function trackSessionWrite<T>(fn: () => Promise<T>): Promise<T> {
  return getProject().trackExternalWrite(fn)
}

type InternalEventReader = () => Promise<
  { payload: Record<string, unknown>; agent_id?: string }[] | null
>

/**
 * Register a CCR v2 internal event reader for session resume.
 * When set, hydrateFromCCRv2InternalEvents() can fetch foreground and
 * subagent internal events to reconstruct conversation state on reconnection.
 */
export function setInternalEventReader(
  reader: InternalEventReader,
  subagentReader: InternalEventReader,
): void {
  getProject().setInternalEventReader(reader)
  getProject().setInternalSubagentEventReader(subagentReader)
}

/**
 * Set the remote ingress URL on the current Project for testing.
 * This simulates what hydrateRemoteSession does in production.
 */
export function setRemoteIngressUrlForTesting(url: string): void {
  getProject().setRemoteIngressUrl(url)
}

const REMOTE_FLUSH_INTERVAL_MS = 10

class Project {
  // Minimal cache for current session only (not all sessions)
  currentSessionTag: string | undefined
  currentSessionTitle: string | undefined
  currentSessionAiTitle: string | undefined
  currentSessionAgentName: string | undefined
  currentSessionAgentColor: string | undefined
  currentSessionLastPrompt: string | undefined
  // Latest main-chain message of this session by timestamp, recorded as
  // leafUuid on last-prompt entries
  currentSessionLeafUuid: UUID | undefined
  currentSessionLeafTs: string | undefined
  currentSessionAgentSetting: string | undefined
  currentSessionMode: 'coordinator' | 'normal' | undefined
  currentSessionPermissionMode: PermissionMode | undefined
  currentSessionIsolationLatch: IsolationLatchKind | undefined
  // Tri-state: undefined = never touched (don't write), null = exited worktree,
  // object = currently in worktree. reAppendSessionMetadata writes null so
  // --resume knows the session exited (vs. crashed while inside).
  currentSessionWorktree: PersistedWorktreeSession | null | undefined
  currentSessionPrNumber: number | undefined
  currentSessionPrUrl: string | undefined
  currentSessionPrRepository: string | undefined
  currentSessionBridgeId: string | undefined
  currentSessionBridgeSeq: number | undefined

  sessionFile: string | null = null
  // Entries buffered while sessionFile is null. Flushed by materializeSessionFile
  // on the first user/assistant message — prevents metadata-only session files.
  private pendingEntries: Entry[] = []
  private remoteIngressUrl: string | null = null
  private internalEventWriter: InternalEventWriter | null = null
  private internalEventReader: InternalEventReader | null = null
  private internalSubagentEventReader: InternalEventReader | null = null
  private mirrors: SessionMirror[] = []
  private pendingWriteCount: number = 0
  private flushResolvers: Array<() => void> = []
  // Per-file write queues. Each entry carries a resolve callback so
  // callers of enqueueWrite can optionally await their specific write.
  private writeQueues = new Map<
    string,
    Array<{ entry: Entry; resolve: () => void }>
  >()
  private flushTimer: ReturnType<typeof setTimeout> | null = null
  private activeDrain: Promise<void> | null = null
  private FLUSH_INTERVAL_MS = 100
  private readonly MAX_CHUNK_BYTES = 100 * 1024 * 1024
  private bytesSinceMetadataReAppend = 0

  constructor() {}

  /** @internal Reset flush/queue state for testing. */
  _resetFlushState(): void {
    this.pendingWriteCount = 0
    this.bytesSinceMetadataReAppend = 0
    this.flushResolvers = []
    if (this.flushTimer) clearTimeout(this.flushTimer)
    this.flushTimer = null
    this.activeDrain = null
    this.writeQueues = new Map()
    this.mirrors = []
  }

  addMirror(mirror: SessionMirror): void {
    this.mirrors.push(mirror)
  }

  fireMirror(filePath: string, entries: unknown[]): void {
    for (const mirror of this.mirrors) {
      try {
        mirror(filePath, entries)
      } catch (e) {
        logForDebugging(`[SessionMirror] mirror failed for ${filePath}: ${e}`, {
          level: 'error',
        })
      }
    }
  }

  private incrementPendingWrites(): void {
    this.pendingWriteCount++
  }

  private decrementPendingWrites(): void {
    this.pendingWriteCount--
    if (this.pendingWriteCount === 0) {
      // Resolve all waiting flush promises
      for (const resolve of this.flushResolvers) {
        resolve()
      }
      this.flushResolvers = []
    }
  }

  private async trackWrite<T>(fn: () => Promise<T>): Promise<T> {
    this.incrementPendingWrites()
    try {
      return await fn()
    } finally {
      this.decrementPendingWrites()
    }
  }

  trackExternalWrite<T>(fn: () => Promise<T>): Promise<T> {
    return this.trackWrite(fn)
  }

  private enqueueWrite(filePath: string, entry: Entry): Promise<void> {
    return new Promise<void>(resolve => {
      let queue = this.writeQueues.get(filePath)
      if (!queue) {
        queue = []
        this.writeQueues.set(filePath, queue)
      }
      queue.push({ entry, resolve })
      this.scheduleDrain()
    })
  }

  private scheduleDrain(): void {
    if (this.flushTimer) {
      return
    }
    this.flushTimer = setTimeout(async () => {
      this.flushTimer = null
      this.activeDrain = this.drainWriteQueue()
      await this.activeDrain
      this.activeDrain = null
      // If more items arrived during drain, schedule again
      if (this.writeQueues.size > 0) {
        this.scheduleDrain()
      }
    }, this.FLUSH_INTERVAL_MS)
  }

  private async appendToFile(filePath: string, data: string): Promise<void> {
    try {
      await fsAppendFile(filePath, data, { mode: 0o600 })
    } catch {
      // Directory may not exist — some NFS-like filesystems return
      // unexpected error codes, so don't discriminate on code.
      await mkdir(dirname(filePath), { recursive: true, mode: 0o700 })
      await fsAppendFile(filePath, data, { mode: 0o600 })
    }
    if (filePath === this.sessionFile) {
      this.bytesSinceMetadataReAppend += Buffer.byteLength(data, 'utf8')
    }
  }

  private async drainWriteQueue(): Promise<void> {
    for (const [filePath, queue] of this.writeQueues) {
      if (queue.length === 0) {
        continue
      }
      const batch = queue.splice(0)
      let resolvedCount = 0

      try {
        let content = ''
        let chunkStart = 0
        const hasMirrors = this.mirrors.length > 0
        const mirrored: Entry[] | undefined = hasMirrors ? [] : undefined

        for (let i = 0; i < batch.length; i++) {
          const { entry } = batch[i]!
          const line = jsonlLine(entry)

          if (content.length + line.length >= this.MAX_CHUNK_BYTES) {
            // Flush chunk and resolve its entries before starting a new one
            await this.appendToFile(filePath, content)
            if (mirrored) {
              this.fireMirror(filePath, mirrored.slice())
              mirrored.length = 0
            }
            for (let j = chunkStart; j < i; j++) {
              batch[j]!.resolve()
            }
            resolvedCount = i
            chunkStart = i
            content = ''
          }

          content += line
          mirrored?.push(entry)
        }

        if (content.length > 0) {
          await this.appendToFile(filePath, content)
          if (mirrored) this.fireMirror(filePath, mirrored)
          for (let j = chunkStart; j < batch.length; j++) {
            batch[j]!.resolve()
          }
          resolvedCount = batch.length
        }
      } catch (err) {
        const code = getErrnoCode(err)
        if (isSystemError(err)) {
          logForDebugging(
            `Transcript write failed (${code}): ${errorMessage(err)}`,
            { level: 'error' },
          )
        } else {
          logError(err)
        }
        logEvent('tengu_transcript_write_failed', {
          errno_enospc: code === 'ENOSPC',
          errno_emfile: code === 'EMFILE',
        })
        for (let j = resolvedCount; j < batch.length; j++) {
          batch[j]!.resolve()
        }
      }
    }

    // Clean up empty queues
    for (const [filePath, queue] of this.writeQueues) {
      if (queue.length === 0) {
        this.writeQueues.delete(filePath)
      }
    }

    if (this.bytesSinceMetadataReAppend >= LITE_READ_BUF_SIZE / 2) {
      try {
        await this.reAppendSessionMetadataAsync()
      } catch (err) {
        if (isSystemError(err)) {
          logForDebugging(
            `Metadata re-append failed (${getErrnoCode(err)}): ${errorMessage(err)}`,
            { level: 'error' },
          )
        } else {
          logError(err)
        }
      }
    }
  }

  resetSessionFile(): void {
    this.sessionFile = null
    this.pendingEntries = []
    this.bytesSinceMetadataReAppend = 0
  }

  /**
   * Re-append cached session metadata to the end of the transcript file.
   * This ensures metadata stays within the tail window that readLiteMetadata
   * reads during progressive loading.
   *
   * Called from two contexts with different file-ordering implications:
   * - During compaction (compact.ts, reactiveCompact.ts): writes metadata
   *   just before the boundary marker is emitted - these entries end up
   *   before the boundary and are still picked up by loadTranscriptFile's
   *   forward scan (session-scoped metadata survives the boundary reset).
   * - On session exit (cleanup handler): writes metadata at EOF after all
   *   boundaries, inside the tail window that readLiteMetadata reads.
   *
   * External-writer safety for SDK-mutable fields (custom-title, tag):
   * before re-appending, refresh the cache from the tail scan window. If an
   * external process (SDK renameSession/tagSession) wrote a fresher value,
   * our stale cache absorbs it and the re-append below persists it — not
   * the stale CLI value. If no entry is in the tail (evicted, or never
   * written by the SDK), the cache is the only source of truth and is
   * re-appended as-is.
   *
   * Re-append is unconditional (even when the value is already in the
   * tail): during compaction, a title 40KB from EOF is inside the current
   * tail window but will fall out once the post-compaction session grows.
   * Skipping the re-append would defeat the purpose of this call. Fields
   * the SDK cannot touch (last-prompt, agent-*, mode, pr-link) have no
   * external-writer concern — their caches are authoritative.
   */
  reAppendSessionMetadata(skipTitleRefresh = false): void {
    if (!this.sessionFile) return

    this.bytesSinceMetadataReAppend = 0

    // One sync tail read to refresh SDK-mutable fields. Same
    // LITE_READ_BUF_SIZE window readLiteMetadata uses. Empty string on
    // failure → extract returns null → cache is the only source of truth.
    const tail = readFileTailSync(this.sessionFile)
    const plan = this.planReAppendSessionMetadata(tail, skipTitleRefresh)
    if (!plan) return
    for (const entry of plan.entries) {
      appendEntryToFile(plan.sessionFile, entry)
    }
  }

  private async reAppendSessionMetadataAsync(
    skipTitleRefresh = false,
  ): Promise<void> {
    const sessionFile = this.sessionFile
    if (!sessionFile) return

    this.bytesSinceMetadataReAppend = 0

    const tail = await readFileTailAsync(sessionFile)
    const plan = this.planReAppendSessionMetadata(tail, skipTitleRefresh)
    if (!plan || plan.entries.length === 0) return
    // All entries in one append, mirrored as one batch
    const content = jsonlJoin(plan.entries)
    try {
      await fsAppendFile(plan.sessionFile, content, { mode: 0o600 })
    } catch {
      await mkdir(dirname(plan.sessionFile), { recursive: true, mode: 0o700 })
      await fsAppendFile(plan.sessionFile, content, { mode: 0o600 })
    }
    this.fireMirror(plan.sessionFile, plan.entries)
  }

  /**
   * Refresh the SDK-mutable caches from the tail, then build the metadata
   * entries to re-append. Shared by the sync and async re-append paths.
   */
  private planReAppendSessionMetadata(
    tail: string,
    skipTitleRefresh: boolean,
  ): { sessionFile: string; entries: Record<string, unknown>[] } | null {
    if (!this.sessionFile) return null
    const sessionId = getSessionId() as UUID
    if (!sessionId) return null

    // Absorb any fresher SDK-written title/tag into our cache. If the SDK
    // wrote while we had the session open, our cache is stale — the tail
    // value is authoritative. If the tail has nothing (evicted or never
    // written externally), the cache stands.
    //
    // A line matches when it holds both the type marker and the target field
    // key.
    const sessionFile = this.sessionFile,
      tailLines = tail.split('\n')
    if (!skipTitleRefresh) {
      const titleLine = tailLines.findLast(
        l =>
          l.includes('"type":"custom-title"') && l.includes('"customTitle":"'),
      )
      if (titleLine) {
        const tailTitle = extractLastJsonStringField(titleLine, 'customTitle')
        // `!== undefined` distinguishes no-match from empty-string match.
        // renameSession rejects empty titles, but the CLI is defensive: an
        // external writer with customTitle:"" should clear the cache so the
        // re-append below skips it (instead of resurrecting a stale title).
        if (tailTitle !== undefined) {
          this.currentSessionTitle = tailTitle || undefined
        }
      }
      const aiTitleLine = tailLines.findLast(
        l => l.includes('"type":"ai-title"') && l.includes('"aiTitle":"'),
      )
      if (aiTitleLine) {
        const tailAiTitle = extractLastJsonStringField(aiTitleLine, 'aiTitle')
        if (tailAiTitle !== undefined) {
          this.currentSessionAiTitle = tailAiTitle || undefined
        }
      }
    }
    const tagLine = tailLines.findLast(
      l => l.includes('"type":"tag"') && l.includes('"tag":"'),
    )
    if (tagLine) {
      const tailTag = extractLastJsonStringField(tagLine, 'tag')
      // Same: tagSession(id, null) writes `tag:""` to clear.
      if (tailTag !== undefined) {
        this.currentSessionTag = tailTag || undefined
      }
    }

    const entries: Record<string, unknown>[] = []
    // lastPrompt is re-appended so readLiteMetadata can show what the
    // user was most recently doing. Written first so customTitle/tag/etc
    // land closer to EOF (they're the more critical fields for tail reads).
    if (
      this.currentSessionLastPrompt !== undefined ||
      this.currentSessionLeafUuid !== undefined
    ) {
      entries.push({
        type: 'last-prompt',
        ...(this.currentSessionLastPrompt && {
          lastPrompt: this.currentSessionLastPrompt,
        }),
        ...(this.currentSessionLeafUuid && {
          leafUuid: this.currentSessionLeafUuid,
        }),
        sessionId,
      })
    }
    // Unconditional: cache was refreshed from tail above; re-append keeps
    // the entry at EOF so compaction-pushed content doesn't evict it.
    if (this.currentSessionTitle) {
      entries.push({
        type: 'custom-title',
        customTitle: this.currentSessionTitle,
        sessionId,
      })
    }
    if (this.currentSessionAiTitle) {
      entries.push({
        type: 'ai-title',
        aiTitle: this.currentSessionAiTitle,
        sessionId,
      })
    }
    if (this.currentSessionTag) {
      entries.push({
        type: 'tag',
        tag: this.currentSessionTag,
        sessionId,
      })
    }
    if (this.currentSessionAgentName) {
      entries.push({
        type: 'agent-name',
        agentName: this.currentSessionAgentName,
        sessionId,
      })
    }
    if (this.currentSessionAgentColor) {
      entries.push({
        type: 'agent-color',
        agentColor: this.currentSessionAgentColor,
        sessionId,
      })
    }
    if (this.currentSessionAgentSetting) {
      entries.push({
        type: 'agent-setting',
        agentSetting: this.currentSessionAgentSetting,
        sessionId,
      })
    }
    if (this.currentSessionMode) {
      entries.push({
        type: 'mode',
        mode: this.currentSessionMode,
        sessionId,
      })
    }
    if (this.currentSessionPermissionMode) {
      entries.push({
        type: 'permission-mode',
        permissionMode: this.currentSessionPermissionMode,
        sessionId,
      })
    }
    if (this.currentSessionIsolationLatch) {
      entries.push({
        type: 'isolation-latch',
        side: this.currentSessionIsolationLatch,
        sessionId,
      })
    }
    if (this.currentSessionWorktree !== undefined) {
      entries.push({
        type: 'worktree-state',
        worktreeSession: this.currentSessionWorktree,
        sessionId,
      })
    }
    if (
      this.currentSessionPrNumber !== undefined &&
      this.currentSessionPrUrl &&
      this.currentSessionPrRepository
    ) {
      entries.push({
        type: 'pr-link',
        sessionId,
        prNumber: this.currentSessionPrNumber,
        prUrl: this.currentSessionPrUrl,
        prRepository: this.currentSessionPrRepository,
        timestamp: new Date().toISOString(),
      })
    }
    if (this.currentSessionBridgeId) {
      entries.push({
        type: 'bridge-session',
        sessionId,
        bridgeSessionId: this.currentSessionBridgeId,
        lastSequenceNum: this.currentSessionBridgeSeq ?? 0,
      })
    }
    return { sessionFile, entries }
  }

  async flush(): Promise<void> {
    // Cancel pending timer
    if (this.flushTimer) {
      clearTimeout(this.flushTimer)
      this.flushTimer = null
    }
    // Wait for any in-flight drain to finish
    if (this.activeDrain) {
      await this.activeDrain
    }
    // Drain anything remaining in the queues
    await this.drainWriteQueue()

    // Wait for non-queue tracked operations (e.g. removeMessageByUuid)
    if (this.pendingWriteCount === 0) {
      return
    }
    return new Promise<void>(resolve => {
      this.flushResolvers.push(resolve)
    })
  }

  /**
   * Remove a message from the transcript by UUID.
   * Used for tombstoning orphaned messages from failed streaming attempts.
   *
   * The target is almost always the most recently appended entry, so we
   * read only the tail, locate the line, and splice it out with a
   * positional write + truncate instead of rewriting the whole file.
   */
  async removeMessageByUuid(targetUuid: UUID): Promise<void> {
    return this.trackWrite(async () => {
      if (this.sessionFile === null) return
      try {
        let fileSize = 0
        const fh = await fsOpen(this.sessionFile, 'r+')
        try {
          const { size } = await fh.stat()
          fileSize = size
          if (size === 0) return

          const chunkLen = Math.min(size, LITE_READ_BUF_SIZE)
          const tailStart = size - chunkLen
          const buf = Buffer.allocUnsafe(chunkLen)
          const { bytesRead } = await fh.read(buf, 0, chunkLen, tailStart)
          const tail = buf.subarray(0, bytesRead)

          // Entries are serialized via JSON.stringify (no key-value
          // whitespace). Search for the full `"uuid":"..."` pattern, not
          // just the bare UUID, so we do not match the same value sitting
          // in `parentUuid` of a child entry. UUIDs are pure ASCII so a
          // byte-level search is correct.
          const needle = `"uuid":"${targetUuid}"`
          const matchIdx = tail.lastIndexOf(needle)

          if (matchIdx >= 0) {
            // 0x0a never appears inside a UTF-8 multi-byte sequence, so
            // byte-scanning for line boundaries is safe even if the chunk
            // starts mid-character.
            const prevNl = tail.lastIndexOf(0x0a, matchIdx)
            // If the preceding newline is outside our chunk and we did not
            // read from the start of the file, the line is longer than the
            // window - fall through to the slow path.
            if (prevNl >= 0 || tailStart === 0) {
              const lineStart = prevNl + 1 // 0 when prevNl === -1
              const nextNl = tail.indexOf(0x0a, matchIdx + needle.length)
              const lineEnd = nextNl >= 0 ? nextNl + 1 : bytesRead

              const absLineStart = tailStart + lineStart
              const afterLen = bytesRead - lineEnd
              // Truncate first, then re-append the trailing lines. In the
              // common case (target is the last entry) afterLen is 0 and
              // this is a single ftruncate.
              await fh.truncate(absLineStart)
              if (afterLen > 0) {
                await fh.write(tail, lineEnd, afterLen, absLineStart)
              }
              return
            }
          }
        } finally {
          await fh.close()
        }

        // Slow path: target was not in the last 64KB. Rare - requires many
        // large entries to have landed between the write and the tombstone.
        if (fileSize > MAX_TOMBSTONE_REWRITE_BYTES) {
          logForDebugging(
            `Skipping tombstone removal: session file too large (${formatFileSize(fileSize)})`,
            { level: 'warn' },
          )
          return
        }
        const content = await readFile(this.sessionFile, { encoding: 'utf-8' })
        const lines = content.split('\n').filter((line: string) => {
          if (!line.trim()) return true
          try {
            const entry = jsonParse(line)
            return entry.uuid !== targetUuid
          } catch {
            return true // Keep malformed lines
          }
        })
        await writeFile(this.sessionFile, lines.join('\n'), {
          encoding: 'utf8',
        })
      } catch {
        // Silently ignore errors - the file might not exist yet
      }
    })
  }

  /**
   * True when test env / --no-session-persistence /
   * CLAUDE_CODE_SKIP_PROMPT_HISTORY should suppress all transcript writes.
   * (cleanupPeriodDays=0 no longer does: the schema now requires >= 1.)
   * Shared guard for appendEntry and materializeSessionFile so both skip
   * consistently. The env var is set by tmuxSocket.ts so Tungsten-spawned
   * test sessions don't pollute the user's --resume list.
   */
  private shouldSkipPersistence(): boolean {
    return isTranscriptPersistenceDisabled()
  }

  /**
   * Create the session file, write cached startup metadata, and flush
   * buffered entries. Called on the first user/assistant message.
   */
  private async materializeSessionFile(): Promise<void> {
    // Guard here too — reAppendSessionMetadataAsync appends to the file itself
    // (not via appendEntry) so it would bypass the per-entry persistence check
    // and create a metadata-only file despite --no-session-persistence.
    if (this.shouldSkipPersistence()) return
    this.ensureCurrentSessionFile()
    // mode/agentSetting are cache-only pre-materialization; write them now.
    await this.reAppendSessionMetadataAsync()
    if (this.pendingEntries.length > 0) {
      const buffered = this.pendingEntries
      this.pendingEntries = []
      for (const entry of buffered) {
        await this.appendEntry(entry)
      }
    }
  }

  async insertMessageChain(
    messages: Transcript,
    isSidechain: boolean = false,
    agentId?: string,
    startingParentUuid?: UUID | null,
    teamInfo?: { teamName?: string; agentName?: string },
  ) {
    return this.trackWrite(async () => {
      let parentUuid: UUID | null = startingParentUuid ?? null
      let lastChainTimestamp: string | undefined

      // First user/assistant message materializes the session file.
      // Hook progress/attachment messages alone stay buffered.
      if (
        this.sessionFile === null &&
        messages.some(m => m.type === 'user' || m.type === 'assistant')
      ) {
        await this.materializeSessionFile()
      }

      // Get current git branch once for this message chain
      let gitBranch: string | undefined
      try {
        gitBranch = await getBranch()
      } catch {
        // Not in a git repo or git command failed
        gitBranch = undefined
      }

      // Refresh the repo checkouts' current branches (reported on change)
      void refreshRepoBranches()

      // Get slug if one exists for this session (used for plan files, etc.)
      const sessionId = getSessionId()
      const slug = getPlanSlugCache().get(sessionId)
      // Messages already on disk, to check a tool_result's parent against
      const persisted =
        isSidechain || this.shouldSkipPersistence()
          ? null
          : await getSessionMessages(sessionId as UUID)

      for (const message of messages) {
        const isCompactBoundary = isCompactBoundaryMessage(message)

        // For tool_result messages, use the assistant message UUID from the message
        // if available (set at creation time), otherwise fall back to sequential parent
        let effectiveParentUuid = parentUuid
        if (
          message.type === 'user' &&
          'sourceToolAssistantUUID' in message &&
          message.sourceToolAssistantUUID
        ) {
          const sourceUuid = message.sourceToolAssistantUUID
          if (persisted === null || persisted.has(sourceUuid as UUID)) {
            effectiveParentUuid = sourceUuid
          } else {
            logEvent('tengu_phantom_parent_write', {})
          }
        }
        if (effectiveParentUuid === message.uuid) {
          logEvent('tengu_chain_self_reference_write', {})
        }

        const transcriptMessage: TranscriptMessage = {
          parentUuid: isCompactBoundary ? null : effectiveParentUuid,
          logicalParentUuid: isCompactBoundary ? parentUuid : undefined,
          isSidechain,
          teamName: teamInfo?.teamName,
          agentName: teamInfo?.agentName,
          promptId:
            message.type === 'user' ? (getPromptId() ?? undefined) : undefined,
          agentId,
          ...message,
          sessionKind: envSessionKind(),
          // Session-stamp fields MUST come after the spread. On --fork-session
          // and --resume, messages arrive as SerializedMessage (carries source
          // sessionId/cwd/etc. because removeExtraFields only strips parentUuid
          // and isSidechain). If sessionId isn't re-stamped, FRESH.jsonl ends up
          // with messages stamped sessionId=A but content-replacement entries
          // stamped sessionId=FRESH (from insertContentReplacement), and
          // loadFullLog's sessionId-keyed contentReplacements lookup misses →
          // replacement records lost → FROZEN misclassification.
          userType: getUserType(),
          entrypoint: getEntrypoint(),
          cwd: getCwd(),
          sessionId,
          version: VERSION,
          gitBranch,
          slug,
        }
        if (
          transcriptMessage.type === 'user' &&
          transcriptMessage.toolUseResult != null
        ) {
          transcriptMessage.toolUseResult = truncateOriginalFileForTranscript(
            transcriptMessage.toolUseResult,
          )
        }
        if (transcriptMessage.type === 'attachment') {
          transcriptMessage.attachment = transformAttachmentForTranscript(
            transcriptMessage.attachment,
          )
        }
        await this.appendEntry(transcriptMessage)
        if (isChainParticipant(message)) {
          parentUuid = message.uuid
          lastChainTimestamp = message.timestamp
        }
      }

      // Cache this turn's user prompt for reAppendSessionMetadata —
      // the --resume picker shows what the user was last doing.
      // Overwritten every turn by design.
      if (!isSidechain) {
        if (
          parentUuid &&
          lastChainTimestamp &&
          (!this.currentSessionLeafTs ||
            lastChainTimestamp >= this.currentSessionLeafTs)
        ) {
          this.currentSessionLeafUuid = parentUuid
          this.currentSessionLeafTs = lastChainTimestamp
        }
        const text = getFirstMeaningfulUserMessageTextContent(messages)
        if (text) {
          const flat = text.replaceAll('\n', ' ').trim()
          this.currentSessionLastPrompt =
            flat.length > 200 ? flat.slice(0, 200).trim() + '…' : flat
        }
      }
    })
  }

  async insertFileHistorySnapshot(
    messageId: UUID,
    snapshot: FileHistorySnapshot,
    isSnapshotUpdate: boolean,
  ) {
    return this.trackWrite(async () => {
      const fileHistoryMessage: FileHistorySnapshotMessage = {
        type: 'file-history-snapshot',
        messageId,
        snapshot,
        isSnapshotUpdate,
      }
      await this.appendEntry(fileHistoryMessage)
    })
  }

  async insertQueueOperation(queueOp: QueueOperationMessage) {
    return this.trackWrite(async () => {
      await this.appendEntry(queueOp)
    })
  }

  async insertAttributionSnapshot(snapshot: AttributionSnapshotMessage) {
    return this.trackWrite(async () => {
      await this.appendEntry(snapshot)
    })
  }

  async insertContentReplacement(
    replacements: ContentReplacementRecord[],
    agentId?: AgentId,
  ) {
    return this.trackWrite(async () => {
      const entry: ContentReplacementEntry = {
        type: 'content-replacement',
        sessionId: getSessionId() as UUID,
        agentId,
        replacements,
      }
      await this.appendEntry(entry)
    })
  }

  async appendEntry(entry: Entry, sessionId: UUID = getSessionId() as UUID) {
    if (this.shouldSkipPersistence()) {
      return
    }

    const currentSessionId = getSessionId() as UUID
    const isCurrentSession = sessionId === currentSessionId

    let sessionFile: string
    if (isCurrentSession) {
      // Buffer until materializeSessionFile runs (first user/assistant message).
      if (this.sessionFile === null) {
        this.pendingEntries.push(entry)
        return
      }
      sessionFile = this.sessionFile
    } else {
      const existing = await this.getExistingSessionFile(sessionId)
      if (!existing) {
        logError(
          new Error(
            `appendEntry: session file not found for other session ${sessionId}`,
          ),
        )
        return
      }
      sessionFile = existing
    }

    switch (ENTRY_APPEND_POLICY[entry.type]) {
      case 'always': {
        void this.enqueueWrite(sessionFile, entry)
        return
      }
      case 'route-by-agent': {
        const targetFile =
          (entry.type === 'content-replacement' ||
            entry.type === 'fork-context-ref') &&
          entry.agentId
            ? getAgentTranscriptPath(entry.agentId)
            : sessionFile
        void this.enqueueWrite(targetFile, entry)
        return
      }
      case 'dedup-transcript': {
        if (entry.type !== 'progress' && !isTranscriptMessage(entry)) {
          logError(
            new Error(
              `appendEntry invariant: dedup-transcript policy on non-transcript type '${entry.type}'`,
            ),
          )
          return
        }
        const messageSet = await getSessionMessages(sessionId)
        const isAgentSidechain =
          entry.isSidechain && entry.agentId !== undefined
        const targetFile = isAgentSidechain
          ? getAgentTranscriptPath(asAgentId(entry.agentId!))
          : sessionFile

        // For message entries, check if UUID already exists in current session.
        // Skip dedup for agent sidechain LOCAL writes — they go to a separate
        // file, and fork-inherited parent messages share UUIDs with the main
        // session transcript. Deduping against the main session's set would
        // drop them, leaving the persisted sidechain transcript incomplete
        // (resume-of-fork loads a 10KB file instead of the full 85KB inherited
        // context).
        //
        // The sidechain bypass applies ONLY to the local file write — remote
        // persistence (session-ingress) uses a single Last-Uuid chain per
        // sessionId, so re-POSTing a UUID it already has 409s and eventually
        // exhausts retries → gracefulShutdownSync(1). See inc-4718.
        const isNewUuid = !messageSet.has(entry.uuid)
        if (isAgentSidechain || isNewUuid) {
          // Enqueue write — appendToFile handles ENOENT by creating directories
          void this.enqueueWrite(targetFile, entry)

          if (!isAgentSidechain) {
            // messageSet is main-file-authoritative. Sidechain entries go to a
            // separate agent file — adding their UUIDs here causes recordTranscript
            // to skip them on the main thread (line ~1270), so the message is never
            // written to the main session file. The next main-thread message then
            // chains its parentUuid to a UUID that only exists in the agent file,
            // and --resume's buildConversationChain terminates at the dangling ref.
            // Same constraint for remote (inc-4718 above): sidechain persisting a
            // UUID the main thread hasn't written yet → 409 when main writes it.
            messageSet.add(entry.uuid)

            if (isTranscriptMessage(entry)) {
              await this.persistToRemote(sessionId, entry)
            }
          } else if (this.internalEventWriter && isTranscriptMessage(entry)) {
            // Sidechain uploads are not awaited
            void this.persistToRemote(sessionId, entry)
          }
        }
        return
      }
    }
  }

  /**
   * Loads the sessionFile variable.
   * Do not need to create session files until they are written to.
   */
  private ensureCurrentSessionFile(): string {
    if (this.sessionFile === null) {
      this.sessionFile = getTranscriptPath()
    }

    return this.sessionFile
  }

  /**
   * Returns the session file path if it exists, null otherwise.
   * Used for writing to sessions other than the current one.
   * Caches positive results so we only stat once per session.
   */
  private existingSessionFiles = new Map<string, string>()
  private async getExistingSessionFile(
    sessionId: UUID,
  ): Promise<string | null> {
    const cached = this.existingSessionFiles.get(sessionId)
    if (cached) return cached

    const targetFile = getTranscriptPathForSession(sessionId)
    try {
      await stat(targetFile)
      this.existingSessionFiles.set(sessionId, targetFile)
      return targetFile
    } catch (e) {
      if (isFsInaccessible(e)) return null
      throw e
    }
  }

  private async persistToRemote(sessionId: UUID, entry: TranscriptMessage) {
    if (isShuttingDown()) {
      return
    }

    // CCR v2 path: write as internal worker event
    if (this.internalEventWriter) {
      try {
        await this.internalEventWriter(
          'transcript',
          entry as unknown as Record<string, unknown>,
          {
            ...(isCompactBoundaryMessage(entry) && {
              isCompaction: true,
              preservedEventIds:
                entry.compactMetadata!.preservedMessages?.uuids,
            }),
            ...(entry.agentId && { agentId: entry.agentId }),
          },
        )
      } catch {
        logEvent('tengu_session_persistence_failed', {})
        logForDebugging('Failed to write transcript as internal event')
      }
      return
    }

    // v1 Session Ingress path
    if (
      !isEnvTruthy(process.env.ENABLE_SESSION_PERSISTENCE) ||
      !this.remoteIngressUrl
    ) {
      return
    }

    const success = await sessionIngress.appendSessionLog(
      sessionId,
      entry,
      this.remoteIngressUrl,
    )

    if (!success) {
      logEvent('tengu_session_persistence_failed', {})
      gracefulShutdownSync(1, 'other')
    }
  }

  setRemoteIngressUrl(url: string): void {
    this.remoteIngressUrl = url
    logForDebugging(`Remote persistence enabled with URL: ${url}`)
    if (url) {
      // If using CCR, don't delay messages by any more than 10ms.
      this.FLUSH_INTERVAL_MS = REMOTE_FLUSH_INTERVAL_MS
    }
  }

  setInternalEventWriter(writer: InternalEventWriter): void {
    this.internalEventWriter = writer
    logForDebugging(
      'CCR v2 internal event writer registered for transcript persistence',
    )
    // Use fast flush interval for CCR v2
    this.FLUSH_INTERVAL_MS = REMOTE_FLUSH_INTERVAL_MS
  }

  clearInternalEventWriter(): void {
    if (!this.internalEventWriter) return
    this.internalEventWriter = null
    logForDebugging('CCR v2 internal event writer cleared')
  }

  setInternalEventReader(reader: InternalEventReader): void {
    this.internalEventReader = reader
    logForDebugging(
      'CCR v2 internal event reader registered for session resume',
    )
  }

  setInternalSubagentEventReader(reader: InternalEventReader): void {
    this.internalSubagentEventReader = reader
    logForDebugging(
      'CCR v2 subagent event reader registered for session resume',
    )
  }

  getInternalEventReader(): InternalEventReader | null {
    return this.internalEventReader
  }

  getInternalSubagentEventReader(): InternalEventReader | null {
    return this.internalSubagentEventReader
  }
}

export type TeamInfo = {
  teamName?: string
  agentName?: string
}

// Filter out already-recorded messages before passing to insertMessageChain.
// Without this, after compaction messagesToKeep (same UUIDs as pre-compact
// messages) are dedup-skipped by appendEntry but still advance the parentUuid
// cursor in insertMessageChain, causing new messages to chain from pre-compact
// UUIDs instead of the post-compact summary — orphaning the compact boundary.
//
// `startingParentUuidHint`: used by useLogMessages to pass the parent from
// the previous incremental slice, avoiding an O(n) scan to rediscover it.
//
// Skip-tracking: already-recorded messages are tracked as the parent ONLY if
// they form a PREFIX (appear before any new message). This handles both cases:
//  - Growing-array callers (QueryEngine, queryHelpers, LocalMainSessionTask,
//    trajectory): recorded messages are always a prefix → tracked → correct
//    parent chain for new messages.
//  - Compaction (useLogMessages): new CB/summary appear FIRST, then recorded
//    messagesToKeep → not a prefix → not tracked → CB gets parentUuid=null
//    (correct: truncates --continue chain at compact boundary).
export async function recordTranscript(
  messages: Message[],
  teamInfo?: TeamInfo,
  startingParentUuidHint?: UUID,
  allMessages?: readonly Message[] | Set<string>,
): Promise<UUID | null> {
  const cleanedMessages = cleanMessagesForLogging(messages, allMessages)
  const sessionId = getSessionId() as UUID
  const messageSet = await getSessionMessages(sessionId)
  const newMessages: typeof cleanedMessages = []
  let startingParentUuid: UUID | undefined = startingParentUuidHint
  if (
    startingParentUuid &&
    !isTranscriptPersistenceDisabled() &&
    !messageSet.has(startingParentUuid)
  ) {
    logEvent('tengu_phantom_parent_hint', {})
  }
  let seenNewMessage = false
  for (const m of cleanedMessages) {
    if (messageSet.has(m.uuid as UUID)) {
      // Only track skipped messages that form a prefix. After compaction,
      // messagesToKeep appear AFTER new CB/summary, so this skips them.
      if (!seenNewMessage && isChainParticipant(m)) {
        startingParentUuid = m.uuid as UUID
      }
    } else {
      newMessages.push(m)
      seenNewMessage = true
    }
  }
  if (newMessages.length > 0) {
    await getProject().insertMessageChain(
      newMessages,
      false,
      undefined,
      startingParentUuid,
      teamInfo,
    )
  }
  // Return the last ACTUALLY recorded chain-participant's UUID, OR the
  // prefix-tracked UUID if no new chain participants were recorded. This lets
  // callers (useLogMessages) maintain the correct parent chain even when the
  // slice is all-recorded (rewind, /resume scenarios where every message is
  // already in messageSet). Progress is skipped — it's written to the JSONL
  // but nothing chains TO it (see isChainParticipant).
  const lastRecorded = newMessages.findLast(isChainParticipant)
  return (lastRecorded?.uuid as UUID | undefined) ?? startingParentUuid ?? null
}

/**
 * Append an explicit last-prompt entry naming `leafUuid` as the message to
 * resume from.
 */
export async function persistLeafCheckpoint(leafUuid: UUID): Promise<void> {
  const project = getProject()
  project.currentSessionLeafUuid = leafUuid
  project.currentSessionLeafTs = new Date().toISOString()
  await project.appendEntry({
    type: 'last-prompt',
    ...(project.currentSessionLastPrompt && {
      lastPrompt: project.currentSessionLastPrompt,
    }),
    leafUuid,
    explicit: true,
    sessionId: getSessionId() as UUID,
  })
}

export async function recordSidechainTranscript(
  messages: Message[],
  agentId?: string,
  startingParentUuid?: UUID | null,
) {
  await getProject().insertMessageChain(
    cleanMessagesForLogging(messages),
    true,
    agentId,
    startingParentUuid,
  )
}

/**
 * Record that a fork's context is a prefix of the parent transcript, in place
 * of a copy of it.
 */
export async function recordForkContextRef(
  ref: Omit<ForkContextRefEntry, 'type'>,
) {
  await getProject().appendEntry({ type: 'fork-context-ref', ...ref })
}

const FORK_CONTEXT_PREFIX_CACHE_MAX = 4
// By parentLastUuid, least recently used first
const forkContextPrefixCache = new Map<UUID, Message[]>()

/**
 * The parent messages a fork-context-ref stands for, read from the parent
 * transcript. Empty when the referenced message is not found.
 */
async function loadForkContextPrefix(
  ref: ForkContextRefEntry,
): Promise<Message[]> {
  const cached = forkContextPrefixCache.get(ref.parentLastUuid)
  if (cached) {
    forkContextPrefixCache.delete(ref.parentLastUuid)
    forkContextPrefixCache.set(ref.parentLastUuid, cached)
    return cached
  }

  const parentFile = getTranscriptPathForSession(ref.parentSessionId)
  const { messages } = await loadTranscriptFile(parentFile)
  const leaf = messages.get(ref.parentLastUuid)
  if (!leaf) {
    logForDebugging(
      `[fork-context-ref] parent uuid ${ref.parentLastUuid} not found in ${parentFile}; returning empty prefix`,
      { level: 'warn' },
    )
    return []
  }

  const prefix = buildConversationChain(messages, leaf)
    .filter(m => !m.isSidechain)
    .map(({ isSidechain, parentUuid, ...message }) => message)
  if (forkContextPrefixCache.size >= FORK_CONTEXT_PREFIX_CACHE_MAX) {
    const oldest = forkContextPrefixCache.keys().next().value
    if (oldest !== undefined) forkContextPrefixCache.delete(oldest)
  }
  forkContextPrefixCache.set(ref.parentLastUuid, prefix)
  return prefix
}

export async function recordQueueOperation(queueOp: QueueOperationMessage) {
  await getProject().insertQueueOperation(queueOp)
}

/**
 * Remove a message from the transcript by UUID.
 * Used when a tombstone is received for an orphaned message.
 */
export async function removeTranscriptMessage(targetUuid: UUID): Promise<void> {
  await getProject().removeMessageByUuid(targetUuid)
}

export async function recordFileHistorySnapshot(
  messageId: UUID,
  snapshot: FileHistorySnapshot,
  isSnapshotUpdate: boolean,
) {
  await getProject().insertFileHistorySnapshot(
    messageId,
    snapshot,
    isSnapshotUpdate,
  )
}

export async function recordAttributionSnapshot(
  snapshot: AttributionSnapshotMessage,
) {
  await getProject().insertAttributionSnapshot(snapshot)
}

export async function recordContentReplacement(
  replacements: ContentReplacementRecord[],
  agentId?: AgentId,
) {
  await getProject().insertContentReplacement(replacements, agentId)
}

/**
 * Reset the session file pointer after switchSession/regenerateSessionId.
 * The new file is created lazily on the first user/assistant message.
 */
export async function resetSessionFilePointer() {
  getProject().resetSessionFile()
}

/**
 * Adopt the existing session file after --continue/--resume (non-fork).
 * Call after switchSession + resetSessionFilePointer + restoreSessionMetadata:
 * getTranscriptPath() now derives the resumed file's path from the switched
 * sessionId, and the cache holds the final metadata (--name title, resumed
 * mode/tag/agent).
 *
 * Setting sessionFile here — instead of waiting for materializeSessionFile
 * on the first user message — lets the exit cleanup handler's
 * reAppendSessionMetadata run (it bails when sessionFile is null). Without
 * this, `-c -n foo` + quit-before-message drops the title on the floor:
 * the in-memory cache is correct but never written. The resumed file
 * already exists on disk (we loaded from it), so this can't create an
 * orphan the way a fresh --name session would.
 *
 * skipTitleRefresh: restoreSessionMetadata populated the cache from the
 * same disk read microseconds ago, so refreshing from the tail here is a
 * no-op — unless --name was used, in which case it would clobber the fresh
 * CLI title with the stale disk value. After this write, disk == cache and
 * later calls (compaction, exit cleanup) absorb SDK writes normally.
 */
export function adoptResumedSessionFile(): void {
  const project = getProject()
  project.sessionFile = getTranscriptPath()
  project.reAppendSessionMetadata(true)
}

/**
 * Append a context-collapse commit entry to the transcript. One entry per
 * commit, in commit order. On resume these are collected into an ordered
 * array and handed to restoreFromEntries() which rebuilds the commit log.
 */
export async function recordContextCollapseCommit(commit: {
  collapseId: string
  summaryUuid: string
  summaryContent: string
  summary: string
  firstArchivedUuid: string
  lastArchivedUuid: string
}): Promise<void> {
  const sessionId = getSessionId() as UUID
  if (!sessionId) return
  await getProject().appendEntry({
    type: 'marble-origami-commit',
    sessionId,
    ...commit,
  })
}

/**
 * Snapshot the staged queue + spawn state. Written after each ctx-agent
 * spawn resolves (when staged contents may have changed). Last-wins on
 * restore — the loader keeps only the most recent snapshot entry.
 */
export async function recordContextCollapseSnapshot(snapshot: {
  staged: Array<{
    startUuid: string
    endUuid: string
    summary: string
    risk: number
    stagedAt: number
  }>
  armed: boolean
  lastSpawnTokens: number
}): Promise<void> {
  const sessionId = getSessionId() as UUID
  if (!sessionId) return
  await getProject().appendEntry({
    type: 'marble-origami-snapshot',
    sessionId,
    ...snapshot,
  })
}

export async function flushSessionStorage(): Promise<void> {
  await getProject().flush()
}

export async function hydrateRemoteSession(
  sessionId: string,
  ingressUrl: string,
): Promise<boolean> {
  switchSession(asSessionId(sessionId))

  const project = getProject()

  try {
    const remoteLogs =
      (await sessionIngress.getSessionLogs(sessionId, ingressUrl)) || []

    // Ensure the project directory and session file exist
    const projectDir = getProjectDir(getOriginalCwd())
    await mkdir(projectDir, { recursive: true, mode: 0o700 })

    const sessionFile = getTranscriptPathForSession(sessionId)

    // Replace local logs with remote logs; an empty remoteLogs array
    // produces an empty file.
    await writeJsonlEntries(sessionFile, remoteLogs)

    logForDebugging(`Hydrated ${remoteLogs.length} entries from remote`)
    return remoteLogs.length > 0
  } catch (error) {
    logForDebugging(`Error hydrating session from remote: ${error}`)
    logForDiagnosticsNoPII('error', 'hydrate_remote_session_fail')
    return false
  } finally {
    // Set remote ingress URL after hydrating the remote session
    // to ensure we've always synced with the remote session
    // prior to enabling persistence
    project.setRemoteIngressUrl(ingressUrl)
  }
}

/**
 * Hydrate session state from CCR v2 internal events.
 * Fetches foreground and subagent events via the registered readers,
 * extracts transcript entries from payloads, and writes them to the
 * local transcript files (main + per-agent).
 * The server handles compaction filtering — it returns events starting
 * from the latest compaction boundary.
 */
export async function hydrateFromCCRv2InternalEvents(
  sessionId: string,
): Promise<boolean> {
  const startMs = Date.now()
  switchSession(asSessionId(sessionId))

  const project = getProject()
  const reader = project.getInternalEventReader()
  if (!reader) {
    logForDebugging('No internal event reader registered for CCR v2 resume')
    return false
  }

  try {
    // Fetch foreground events
    const events = await reader()
    if (!events) {
      logForDebugging('Failed to read internal events for resume')
      logForDiagnosticsNoPII('error', 'hydrate_ccr_v2_read_fail')
      return false
    }

    const projectDir = getProjectDir(getOriginalCwd())
    await mkdir(projectDir, { recursive: true, mode: 0o700 })

    // Write foreground transcript
    const sessionFile = getTranscriptPathForSession(sessionId)
    await writeJsonlEntries(sessionFile, events.map(e => e.payload))

    logForDebugging(
      `Hydrated ${events.length} foreground entries from CCR v2 internal events`,
    )

    // Fetch and write subagent events
    let subagentEventCount = 0
    const subagentReader = project.getInternalSubagentEventReader()
    if (subagentReader) {
      const subagentEvents = await subagentReader()
      if (subagentEvents && subagentEvents.length > 0) {
        subagentEventCount = subagentEvents.length
        // Group by agent_id
        const byAgent = new Map<string, Record<string, unknown>[]>()
        for (const e of subagentEvents) {
          const agentId = e.agent_id || ''
          if (!agentId) continue
          let list = byAgent.get(agentId)
          if (!list) {
            list = []
            byAgent.set(agentId, list)
          }
          list.push(e.payload)
        }

        // Write each agent's transcript to its own file
        for (const [agentId, entries] of byAgent) {
          const agentFile = getAgentTranscriptPath(asAgentId(agentId))
          await mkdir(dirname(agentFile), { recursive: true, mode: 0o700 })
          await writeJsonlEntries(agentFile, entries)
        }

        logForDebugging(
          `Hydrated ${subagentEvents.length} subagent entries across ${byAgent.size} agents`,
        )
      }
    }

    logForDiagnosticsNoPII('info', 'hydrate_ccr_v2_completed', {
      duration_ms: Date.now() - startMs,
      event_count: events.length,
      subagent_event_count: subagentEventCount,
    })
    return events.length > 0
  } catch (error) {
    // Re-throw epoch mismatch so the worker doesn't race against gracefulShutdown
    if (
      error instanceof Error &&
      error.message === 'CCRClient: Epoch mismatch (409)'
    ) {
      throw error
    }
    logForDebugging(`Error hydrating session from CCR v2: ${error}`)
    logForDiagnosticsNoPII('error', 'hydrate_ccr_v2_fail')
    return false
  }
}

function extractFirstPrompt(transcript: TranscriptMessage[]): string {
  const textContent = getFirstMeaningfulUserMessageTextContent(transcript)
  if (textContent) {
    let result = textContent.replaceAll('\n', ' ').trim()

    // Store a reasonably long version for display-time truncation
    // The actual truncation will be applied at display time based on terminal width
    if (result.length > 200) {
      result = result.slice(0, 200).trim() + '…'
    }

    return result
  }

  return 'No prompt'
}

/**
 * Gets the last user message that was processed (i.e., before any non-user message appears).
 * Used to determine if a session has valid user interaction.
 */
export function getFirstMeaningfulUserMessageTextContent<T extends Message>(
  transcript: T[],
): string | undefined {
  for (const msg of transcript) {
    if (msg.type !== 'user' || msg.isMeta) continue
    // Skip compact summary messages - they should not be treated as the first prompt
    if ('isCompactSummary' in msg && msg.isCompactSummary) continue

    const content = msg.message?.content
    if (!content) continue

    // Collect all text values. For array content (common in VS Code where
    // IDE metadata tags come before the user's actual prompt), iterate all
    // text blocks so we don't miss the real prompt hidden behind
    // <ide_selection>/<ide_opened_file> blocks.
    const texts: string[] = []
    if (typeof content === 'string') {
      texts.push(content)
    } else if (Array.isArray(content)) {
      for (const block of content) {
        if (block.type === 'text' && block.text) {
          texts.push(block.text)
        }
      }
    }

    for (const textContent of texts) {
      if (!textContent) continue

      const commandNameTag = extractTag(textContent, COMMAND_NAME_TAG)
      if (commandNameTag) {
        const commandName = commandNameTag.replace(/^\//, '')

        // If it's a built-in command, then it's unlikely to provide
        // meaningful context (e.g. `/model sonnet`)
        if (builtInCommandNames().has(commandName)) {
          continue
        } else {
          // Otherwise, for custom commands, then keep it only if it has
          // arguments (e.g. `/review reticulate splines`)
          const commandArgs = extractTag(textContent, 'command-args')?.trim()
          if (!commandArgs) {
            continue
          }
          // Return clean formatted command instead of raw XML
          return `${commandNameTag} ${commandArgs}`
        }
      }

      // Format bash input with ! prefix (as user typed it). Checked before
      // the generic XML skip so bash-mode sessions get a meaningful title.
      const bashInput = extractTag(textContent, 'bash-input')
      if (bashInput) {
        return `! ${bashInput}`
      }

      // Skip non-meaningful messages (local command output, hook output,
      // autonomous tick prompts, task notifications, pure IDE metadata tags)
      if (SKIP_FIRST_PROMPT_PATTERN.test(textContent)) {
        continue
      }

      return textContent
    }
  }
  return undefined
}

export function removeExtraFields(
  transcript: TranscriptMessage[],
): SerializedMessage[] {
  return transcript.map(m => {
    const { isSidechain, parentUuid, ...serializedMessage } = m
    return serializedMessage
  })
}

/**
 * Splice the preserved segment back into the chain after compaction.
 *
 * Preserved messages exist in the JSONL with their ORIGINAL pre-compact
 * parentUuids (recordTranscript dedup-skipped them — can't rewrite). The
 * preserved uuids are linked in order: the first to the anchor, each next one
 * to the one before it; anchor's other children move to the last one. Anchor
 * is the last summary for suffix-preserving, boundary itself for
 * prefix-preserving.
 *
 * Only the LAST boundary with preserved messages is relinked — earlier ones
 * were summarized into it. Everything physically before the absolute-last
 * boundary (except the preserved uuids) is deleted, which handles all
 * multi-boundary shapes without special-casing.
 *
 * Mutates the Map in place. Returns the preserved tail's uuid when a live
 * segment was relinked, else undefined.
 */
function applyPreservedSegmentRelinks(
  messages: Map<UUID, TranscriptMessage>,
): UUID | undefined {
  // Find the absolute-last boundary and the last one with preserved messages
  // (can differ: manual /compact after reactive compact → seg is stale).
  let lastMetadata:
    | SystemCompactBoundaryMessage['compactMetadata']
    | undefined
  let lastSegBoundaryIdx = -1
  let absoluteLastBoundaryIdx = -1
  const entryIndex = new Map<UUID, number>()
  let i = 0
  for (const entry of messages.values()) {
    entryIndex.set(entry.uuid, i)
    if (isCompactBoundaryMessage(entry)) {
      absoluteLastBoundaryIdx = i
      const metadata = entry.compactMetadata
      if (metadata?.preservedMessages || metadata?.preservedSegment) {
        lastMetadata = metadata
        lastSegBoundaryIdx = i
      }
    }
    i++
  }
  // No seg anywhere → no-op. findUnresolvedToolUse etc. read the full map.
  if (!lastMetadata) return

  // Seg stale (no-seg boundary came after): skip relink, still prune at
  // absolute — otherwise the stale preserved chain becomes a phantom leaf.
  const segIsLive = lastSegBoundaryIdx === absoluteLastBoundaryIdx

  // Resolve the list BEFORE mutating so malformed metadata is a true no-op:
  // returning here skips the prune below, so resume loads the full
  // pre-compact history.
  const found = segIsLive
    ? getPreservedMessageList(lastMetadata, messages)
    : undefined
  if (segIsLive && !found) return
  const live =
    found && found.preserved.uuids.length > 0 ? found.preserved : undefined
  if (live?.uuids.some(uuid => !messages.has(uuid))) {
    logEvent('tengu_relink_walk_broken', {
      source:
        found?.source as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      listed: live.uuids.length,
      present: count(live.uuids, uuid => messages.has(uuid)),
      anchorInTranscript: messages.has(live.anchorUuid),
      transcriptSize: messages.size,
    })
    return
  }

  const orderedUuids = live?.uuids ?? []
  const preservedUuids = new Set<UUID>(orderedUuids)
  if (live) {
    const tailUuid = orderedUuids.at(-1)!
    let parentUuid = live.anchorUuid
    for (const uuid of orderedUuids) {
      const msg = messages.get(uuid)!
      messages.set(uuid, { ...msg, parentUuid })
      parentUuid = uuid
    }
    // Tail-splice: anchor's other children → tail. No-op if already pointing
    // at tail (the useLogMessages race case).
    for (const [uuid, msg] of messages) {
      if (msg.parentUuid === live.anchorUuid && uuid !== orderedUuids[0]) {
        messages.set(uuid, { ...msg, parentUuid: tailUuid })
      }
    }
    // Zero stale usage: on-disk input_tokens reflect pre-compact context
    // (~190K) — stripStaleUsage only patched in-memory copies that were
    // dedup-skipped. Without this, resume → immediate autocompact spiral.
    for (const uuid of orderedUuids) {
      const msg = messages.get(uuid)
      if (msg?.type !== 'assistant') continue
      messages.set(uuid, {
        ...msg,
        message: {
          ...msg.message,
          usage: {
            ...msg.message.usage,
            input_tokens: 0,
            output_tokens: 0,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
          },
        },
      })
    }
  }

  // Prune everything physically before the absolute-last boundary that
  // isn't preserved. preservedUuids empty when !segIsLive → full prune.
  const toDelete: UUID[] = []
  for (const [uuid] of messages) {
    const idx = entryIndex.get(uuid)
    if (
      idx !== undefined &&
      idx < absoluteLastBoundaryIdx &&
      !preservedUuids.has(uuid)
    ) {
      toDelete.push(uuid)
    }
  }
  for (const uuid of toDelete) messages.delete(uuid)
  return orderedUuids.at(-1)
}

/**
 * The preserved messages of a compact boundary, oldest first: the recorded
 * preservedMessages list when the boundary has one, else the tail→head walk of
 * preservedSegment over parentUuid. Undefined when the boundary preserves
 * nothing or the walk broke (which is logged).
 */
function getPreservedMessageList(
  metadata: SystemCompactBoundaryMessage['compactMetadata'],
  messages: Map<UUID, TranscriptMessage>,
):
  | {
      preserved: { anchorUuid: UUID; uuids: UUID[] }
      source: 'list' | 'walk'
    }
  | undefined {
  if (metadata.preservedMessages) {
    return { preserved: metadata.preservedMessages, source: 'list' }
  }
  const segment = metadata.preservedSegment as
    | { headUuid: UUID; anchorUuid: UUID; tailUuid: UUID }
    | undefined
  if (!segment) return

  const walkSeen = new Set<UUID>()
  const uuids: UUID[] = []
  let cur = messages.get(segment.tailUuid)
  while (cur && !walkSeen.has(cur.uuid)) {
    walkSeen.add(cur.uuid)
    uuids.push(cur.uuid)
    if (cur.uuid === segment.headUuid) {
      uuids.reverse()
      return {
        preserved: { anchorUuid: segment.anchorUuid, uuids },
        source: 'walk',
      }
    }
    cur = cur.parentUuid ? messages.get(cur.parentUuid) : undefined
  }
  // tail→head walk broke — a UUID in the preserved segment isn't in the
  // transcript. Known cause: mid-turn-yielded attachment pushed to
  // mutableMessages but never recordTranscript'd (SDK subprocess restarted
  // before next turn's qe:420 flush).
  logEvent('tengu_relink_walk_broken', {
    source: 'walk' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    tailInTranscript: messages.has(segment.tailUuid),
    headInTranscript: messages.has(segment.headUuid),
    anchorInTranscript: messages.has(segment.anchorUuid),
    walkSteps: walkSeen.size,
    transcriptSize: messages.size,
  })
  return
}

/**
 * Delete messages that Snip executions removed from the in-memory array,
 * and relink parentUuid across the gaps.
 *
 * Unlike compact_boundary which truncates a prefix, snip removes
 * middle ranges. The JSONL is append-only, so removed messages stay on disk
 * and the surviving messages' parentUuid chains walk through them. Without
 * this filter, buildConversationChain reconstructs the full unsnipped history
 * and resume immediately PTLs (adamr-20260320-165831: 397K displayed → 1.65M
 * actual).
 *
 * Deleting alone is not enough: the surviving message AFTER a removed range
 * has parentUuid pointing INTO the gap. buildConversationChain would hit
 * messages.get(undefined) and stop, orphaning everything before the gap. So
 * after delete we relink: for each survivor with a dangling parentUuid, walk
 * backward through the removed region's own parent links to the first
 * non-removed ancestor.
 *
 * The boundary records removedUuids at execution time so we can replay the
 * exact removal on load. Older boundaries without removedUuids are skipped —
 * resume loads their pre-snip history (the pre-fix behavior).
 *
 * Mutates the Map in place.
 */
function applySnipRemovals(messages: Map<UUID, TranscriptMessage>): void {
  // Structural check — snipMetadata only exists on the boundary subtype.
  // Avoids the subtype literal which is in excluded-strings.txt
  // (HISTORY_SNIP is ant-only; the literal must not leak into external builds).
  type WithSnipMeta = { snipMetadata?: { removedUuids?: UUID[] } }
  const toDelete = new Set<UUID>()
  for (const entry of messages.values()) {
    const removedUuids = (entry as WithSnipMeta).snipMetadata?.removedUuids
    if (!removedUuids) continue
    for (const uuid of removedUuids) toDelete.add(uuid)
  }
  if (toDelete.size === 0) return

  // Capture each to-delete entry's own parentUuid BEFORE deleting so we can
  // walk backward through contiguous removed ranges. Entries not in the Map
  // (already absent, e.g. from a prior compact_boundary prune) contribute no
  // link; the relink walk will stop at the gap and pick up null (chain-root
  // behavior — same as if compact truncated there, which it did).
  const deletedParent = new Map<UUID, UUID | null>()
  let removedCount = 0
  for (const uuid of toDelete) {
    const entry = messages.get(uuid)
    if (!entry) continue
    deletedParent.set(uuid, entry.parentUuid)
    messages.delete(uuid)
    removedCount++
  }

  // Relink survivors with dangling parentUuid. Walk backward through
  // deletedParent until we hit a UUID not in toDelete (or null). Path
  // compression: after resolving, seed the map with the resolved link so
  // subsequent survivors sharing the same chain segment don't re-walk.
  const resolve = (start: UUID): UUID | null => {
    const path: UUID[] = []
    let cur: UUID | null | undefined = start
    while (cur && toDelete.has(cur)) {
      path.push(cur)
      cur = deletedParent.get(cur)
      if (cur === undefined) {
        cur = null
        break
      }
    }
    for (const p of path) deletedParent.set(p, cur)
    return cur
  }
  let relinkedCount = 0
  for (const [uuid, msg] of messages) {
    if (!msg.parentUuid || !toDelete.has(msg.parentUuid)) continue
    messages.set(uuid, { ...msg, parentUuid: resolve(msg.parentUuid) })
    relinkedCount++
  }

  logEvent('tengu_snip_resume_filtered', {
    removed_count: removedCount,
    relinked_count: relinkedCount,
  })
}

/**
 * O(n) single-pass: find the message with the latest timestamp matching a predicate.
 * Replaces the `[...values].filter(pred).sort((a,b) => Date(b)-Date(a))[0]` pattern
 * which is O(n log n) + 2n Date allocations.
 */
function findLatestMessage<T extends { timestamp: string }>(
  messages: Iterable<T>,
  predicate: (m: T) => boolean,
): T | undefined {
  let latest: T | undefined
  let maxTime = -Infinity
  for (const m of messages) {
    if (!predicate(m)) continue
    const t = Date.parse(m.timestamp)
    if (t > maxTime) {
      maxTime = t
      latest = m
    }
  }
  return latest
}

// Max gap between a message and the timestamp-matched parent that replaces a
// missing parentUuid target in buildConversationChain.
const CHAIN_TIMESTAMP_FALLBACK_WINDOW_MS = 5000

/**
 * Builds a conversation chain from a leaf message to root, followed by the
 * non-user/assistant messages that descend from the leaf
 * @param messages Map of all messages
 * @param leafMessage The leaf message to start from
 * @param childrenIndex Index from buildTrailingChildrenIndex(messages), for
 * callers that build several chains from the same map
 * @returns Array of messages from root to leaf and its trailing descendants
 */
export function buildConversationChain(
  messages: Map<UUID, TranscriptMessage>,
  leafMessage: TranscriptMessage,
  childrenIndex?: Map<UUID, TranscriptMessage[]>,
): TranscriptMessage[] {
  const transcript: TranscriptMessage[] = []
  const seen = new Set<UUID>()
  let currentMsg: TranscriptMessage | undefined = leafMessage
  while (currentMsg) {
    if (seen.has(currentMsg.uuid)) {
      logError(
        new Error(
          `Cycle detected in parentUuid chain at message ${currentMsg.uuid}. Returning partial transcript.`,
        ),
      )
      logEvent('tengu_chain_parent_cycle', {})
      break
    }
    seen.add(currentMsg.uuid)
    transcript.push(currentMsg)
    const parentUuid = currentMsg.parentUuid
    if (!parentUuid) break
    let parent = messages.get(parentUuid)
    if (!parent || seen.has(parent.uuid)) {
      // The parent entry is missing (e.g. an async transcript write failed)
      // or already in the chain, which would cut the chain here and drop
      // everything before it. Re-attach to the closest earlier message by
      // timestamp instead.
      parent = findTimestampFallbackParent(messages, currentMsg, seen)
      if (parent) logEvent('tengu_chain_timestamp_fallback', {})
    }
    currentMsg = parent
  }
  transcript.reverse()
  const chain = recoverOrphanedParallelToolResults(messages, transcript, seen)
  appendTrailingDescendants(
    leafMessage,
    chain,
    seen,
    childrenIndex ?? buildTrailingChildrenIndex(messages),
  )
  return chain
}

/** parentUuid → its children that are neither user nor assistant messages. */
function buildTrailingChildrenIndex(
  messages: Map<UUID, TranscriptMessage>,
): Map<UUID, TranscriptMessage[]> {
  const childrenByParent = new Map<UUID, TranscriptMessage[]>()
  for (const msg of messages.values()) {
    if (msg.parentUuid && msg.type !== 'user' && msg.type !== 'assistant') {
      const siblings = childrenByParent.get(msg.parentUuid)
      if (siblings) {
        siblings.push(msg)
      } else {
        childrenByParent.set(msg.parentUuid, [msg])
      }
    }
  }
  return childrenByParent
}

/**
 * Appends to `chain`, in timestamp order, the indexed descendants of `leaf`
 * that are not already part of it.
 */
function appendTrailingDescendants(
  leaf: TranscriptMessage,
  chain: TranscriptMessage[],
  seen: Set<UUID>,
  childrenByParent: Map<UUID, TranscriptMessage[]>,
): void {
  const trailing: TranscriptMessage[] = []
  const queue: UUID[] = [leaf.uuid]
  while (queue.length > 0) {
    const parentUuid = queue.shift()!
    for (const child of childrenByParent.get(parentUuid) ?? []) {
      if (seen.has(child.uuid)) continue
      seen.add(child.uuid)
      trailing.push(child)
      queue.push(child.uuid)
    }
  }
  // ISO-8601 UTC timestamps are lexically sortable
  if (trailing.length > 1) {
    trailing.sort((a, b) =>
      a.timestamp < b.timestamp ? -1 : a.timestamp > b.timestamp ? 1 : 0,
    )
  }
  chain.push(...trailing)
}

/**
 * Closest message (not already in the chain) whose timestamp is at most
 * CHAIN_TIMESTAMP_FALLBACK_WINDOW_MS before `child`.
 */
function findTimestampFallbackParent(
  messages: Map<UUID, TranscriptMessage>,
  child: TranscriptMessage,
  seen: Set<UUID>,
): TranscriptMessage | undefined {
  const childTime = new Date(child.timestamp).getTime()
  if (Number.isNaN(childTime)) return undefined
  let best: TranscriptMessage | undefined
  let bestDelta = Infinity
  for (const candidate of messages.values()) {
    if (seen.has(candidate.uuid)) continue
    // Don't bridge the main chain onto subagent messages (or vice versa).
    if (candidate.isSidechain !== child.isSidechain) continue
    const time = new Date(candidate.timestamp).getTime()
    if (Number.isNaN(time)) continue
    const delta = childTime - time
    if (delta >= 0 && delta <= CHAIN_TIMESTAMP_FALLBACK_WINDOW_MS && delta < bestDelta) {
      bestDelta = delta
      best = candidate
    }
  }
  return best
}

/**
 * Post-pass for buildConversationChain: recover sibling assistant blocks and
 * tool_results that the single-parent walk orphaned.
 *
 * Streaming (claude.ts:~2024) emits one AssistantMessage per content_block_stop
 * — N parallel tool_uses → N messages, distinct uuid, same message.id. Each
 * tool_result's sourceToolAssistantUUID points to its own one-block assistant,
 * so insertMessageChain's override (line ~894) writes each TR's parentUuid to a
 * DIFFERENT assistant. The topology is a DAG; the walk above is a linked-list
 * traversal and keeps only one branch.
 *
 * Two loss modes observed in production (both fixed here):
 *   1. Sibling assistant orphaned: walk goes prev→asstA→TR_A→next, drops asstB
 *      (same message.id, chained off asstA) and TR_B.
 *   2. Progress-fork (legacy, pre-#23537): each tool_use asst had a progress
 *      child (continued the write chain) AND a TR child. Walk followed
 *      progress; TRs were dropped. No longer written (progress removed from
 *      transcript persistence), but old transcripts still have this shape.
 *
 * Read-side fix: the write topology is already on disk for old transcripts;
 * this recovery pass handles them.
 */
function recoverOrphanedParallelToolResults(
  messages: Map<UUID, TranscriptMessage>,
  chain: TranscriptMessage[],
  seen: Set<UUID>,
): TranscriptMessage[] {
  type ChainAssistant = Extract<TranscriptMessage, { type: 'assistant' }>
  const chainAssistants = chain.filter(
    (m): m is ChainAssistant => m.type === 'assistant',
  )
  if (chainAssistants.length === 0) return chain

  // Anchor = last on-chain member of each sibling group. chainAssistants is
  // already in chain order, so later iterations overwrite → last wins.
  const anchorByMsgId = new Map<string, ChainAssistant>()
  for (const a of chainAssistants) {
    if (a.message.id) anchorByMsgId.set(a.message.id, a)
  }

  // O(n) precompute: sibling groups and TR index.
  // TRs indexed by parentUuid — insertMessageChain:~894 already wrote that
  // as the srcUUID, and --fork-session strips srcUUID but keeps parentUuid.
  const siblingsByMsgId = new Map<string, TranscriptMessage[]>()
  const toolResultsByAsst = new Map<UUID, TranscriptMessage[]>()
  for (const m of messages.values()) {
    if (m.type === 'assistant' && m.message.id) {
      const group = siblingsByMsgId.get(m.message.id)
      if (group) group.push(m)
      else siblingsByMsgId.set(m.message.id, [m])
    } else if (
      m.type === 'user' &&
      m.parentUuid &&
      Array.isArray(m.message.content) &&
      m.message.content.some(b => b.type === 'tool_result')
    ) {
      const group = toolResultsByAsst.get(m.parentUuid)
      if (group) group.push(m)
      else toolResultsByAsst.set(m.parentUuid, [m])
    }
  }

  // For each message.id group touching the chain: collect off-chain siblings,
  // then off-chain TRs for ALL members. Splice right after the last on-chain
  // member so the group stays contiguous for normalizeMessagesForAPI's merge
  // and every TR lands after its tool_use.
  const processedGroups = new Set<string>()
  const inserts = new Map<UUID, TranscriptMessage[]>()
  let recoveredCount = 0
  for (const asst of chainAssistants) {
    const msgId = asst.message.id
    if (!msgId || processedGroups.has(msgId)) continue
    processedGroups.add(msgId)

    const group = siblingsByMsgId.get(msgId) ?? [asst]
    const orphanedSiblings = group.filter(s => !seen.has(s.uuid))
    const orphanedTRs: TranscriptMessage[] = []
    for (const member of group) {
      const trs = toolResultsByAsst.get(member.uuid)
      if (!trs) continue
      for (const tr of trs) {
        if (!seen.has(tr.uuid)) orphanedTRs.push(tr)
      }
    }
    if (orphanedSiblings.length === 0 && orphanedTRs.length === 0) continue

    // Timestamp sort keeps content-block / completion order; stable-sort
    // preserves JSONL write order on ties.
    orphanedSiblings.sort((a, b) => a.timestamp.localeCompare(b.timestamp))
    orphanedTRs.sort((a, b) => a.timestamp.localeCompare(b.timestamp))

    const anchor = anchorByMsgId.get(msgId)!
    const recovered = [...orphanedSiblings, ...orphanedTRs]
    for (const r of recovered) seen.add(r.uuid)
    recoveredCount += recovered.length
    inserts.set(anchor.uuid, recovered)
  }

  if (recoveredCount === 0) return chain
  logEvent('tengu_chain_parallel_tr_recovered', {
    recovered_count: recoveredCount,
  })

  const result: TranscriptMessage[] = []
  for (const m of chain) {
    result.push(m)
    const toInsert = inserts.get(m.uuid)
    if (toInsert) result.push(...toInsert)
  }
  return result
}

/**
 * Find the latest turn_duration checkpoint in the reconstructed chain and
 * compare its recorded messageCount against the chain's position at that
 * point. Emits tengu_resume_consistency_delta for BigQuery monitoring of
 * write→load round-trip drift — the class of bugs where snip/compact/
 * parallel-TR operations mutate in-memory but the parentUuid walk on disk
 * reconstructs a different set (adamr-20260320-165831: 397K displayed →
 * 1.65M actual on resume).
 *
 * delta > 0: resume loaded MORE than in-session (the usual failure mode)
 * delta < 0: resume loaded FEWER (chain truncation — #22453 class)
 * delta = 0: round-trip consistent
 *
 * Called from loadConversationForResume — fires once per resume, not on
 * /share or log-listing chain rebuilds.
 */
export function checkResumeConsistency(chain: Message[]): void {
  for (let i = chain.length - 1; i >= 0; i--) {
    const m = chain[i]!
    if (m.type !== 'system' || m.subtype !== 'turn_duration') continue
    const expected = m.messageCount
    if (expected === undefined) return
    // `i` is the 0-based index of the checkpoint in the reconstructed chain.
    // The checkpoint was appended AFTER messageCount messages, so its own
    // position should be messageCount (i.e., i === expected).
    const actual = i
    logEvent('tengu_resume_consistency_delta', {
      expected,
      actual,
      delta: actual - expected,
      chain_length: chain.length,
      checkpoint_age_entries: chain.length - 1 - i,
    })
    return
  }
}

/**
 * Builds a filie history snapshot chain from the conversation
 */
function buildFileHistorySnapshotChain(
  fileHistorySnapshots: Map<UUID, FileHistorySnapshotMessage>,
  conversation: TranscriptMessage[],
): FileHistorySnapshot[] {
  const snapshots: FileHistorySnapshot[] = []
  // messageId → last index in snapshots[] for O(1) update lookup
  const indexByMessageId = new Map<string, number>()
  for (const message of conversation) {
    const snapshotMessage = fileHistorySnapshots.get(message.uuid)
    if (!snapshotMessage) {
      continue
    }
    const { snapshot, isSnapshotUpdate } = snapshotMessage
    const existingIndex = isSnapshotUpdate
      ? indexByMessageId.get(snapshot.messageId)
      : undefined
    if (existingIndex === undefined) {
      indexByMessageId.set(snapshot.messageId, snapshots.length)
      snapshots.push(snapshot)
    } else {
      snapshots[existingIndex] = snapshot
    }
  }
  return snapshots
}

/**
 * Builds an attribution snapshot chain from the conversation.
 * Unlike file history snapshots, attribution snapshots are returned in full
 * because they use generated UUIDs (not message UUIDs) and represent
 * cumulative state that should be restored on session resume.
 */
function buildAttributionSnapshotChain(
  attributionSnapshots: Map<UUID, AttributionSnapshotMessage>,
  _conversation: TranscriptMessage[],
): AttributionSnapshotMessage[] {
  // Return all attribution snapshots - they will be merged during restore
  return Array.from(attributionSnapshots.values())
}

/**
 * Loads a transcript from a JSON or JSONL file and converts it to LogOption format
 * @param filePath Path to the transcript file (.json or .jsonl)
 * @returns LogOption containing the transcript messages
 * @throws Error if file doesn't exist or contains invalid data
 */
export async function loadTranscriptFromFile(
  filePath: string,
): Promise<LogOption> {
  if (filePath.endsWith('.jsonl')) {
    const {
      messages,
      summaries,
      customTitles,
      aiTitles,
      tags,
      fileHistorySnapshots,
      attributionSnapshots,
      contextCollapseCommits,
      contextCollapseSnapshot,
      leafUuids,
      contentReplacements,
      worktreeStates,
      isolationLatches,
      bridgeSessionIds,
      bridgeLastSeqs,
    } = await loadTranscriptFile(filePath)

    if (messages.size === 0) {
      throw new Error('No messages found in JSONL file')
    }

    // Find the most recent leaf message using pre-computed leaf UUIDs
    const leafMessage = findLatestMessage(messages.values(), msg =>
      leafUuids.has(msg.uuid),
    )

    if (!leafMessage) {
      throw new Error('No valid conversation chain found in JSONL file')
    }

    // Build the conversation chain backwards from leaf to root
    const transcript = buildConversationChain(messages, leafMessage)

    const summary = summaries.get(leafMessage.uuid)
    const customTitle = customTitles.get(leafMessage.sessionId as UUID)
    const tag = tags.get(leafMessage.sessionId as UUID)
    const sessionId = leafMessage.sessionId as UUID
    return {
      ...convertToLogOption(
        transcript,
        0,
        summary,
        customTitle,
        buildFileHistorySnapshotChain(fileHistorySnapshots, transcript),
        tag,
        filePath,
        buildAttributionSnapshotChain(attributionSnapshots, transcript),
        undefined,
        contentReplacements.get(sessionId) ?? [],
      ),
      aiTitle: aiTitles.get(sessionId),
      contextCollapseCommits: contextCollapseCommits.filter(
        e => e.sessionId === sessionId,
      ),
      contextCollapseSnapshot:
        contextCollapseSnapshot?.sessionId === sessionId
          ? contextCollapseSnapshot
          : undefined,
      worktreeSession: worktreeStates.has(sessionId)
        ? worktreeStates.get(sessionId)
        : undefined,
      isolationLatch: isolationLatches.get(sessionId),
      bridgeSessionId: bridgeSessionIds.get(sessionId),
      bridgeLastSeq: bridgeLastSeqs.get(sessionId),
    }
  }

  // json log files
  const content = await readFile(filePath, { encoding: 'utf-8' })
  let parsed: unknown

  try {
    parsed = jsonParse(content)
  } catch (error) {
    throw new Error(`Invalid JSON in transcript file: ${error}`)
  }

  let messages: TranscriptMessage[]

  if (Array.isArray(parsed)) {
    messages = parsed
  } else if (parsed && typeof parsed === 'object' && 'messages' in parsed) {
    if (!Array.isArray(parsed.messages)) {
      throw new Error('Transcript messages must be an array')
    }
    messages = parsed.messages
  } else {
    throw new Error(
      'Transcript must be an array of messages or an object with a messages array',
    )
  }
  // convertToLogOption indexes the first/last message
  if (messages.length === 0) {
    throw new Error('No messages found in JSON file')
  }

  return convertToLogOption(
    messages,
    0,
    undefined,
    undefined,
    undefined,
    undefined,
    filePath,
  )
}

/**
 * Checks if a user message has visible content (text or image, not just tool_result).
 * Tool results are displayed as part of collapsed groups, not as standalone messages.
 * Also excludes meta messages which are not shown to the user.
 */
function hasVisibleUserContent(message: TranscriptMessage): boolean {
  if (message.type !== 'user') return false

  // Meta messages are not shown to the user
  if (message.isMeta) return false

  const content = message.message?.content
  if (!content) return false

  // String content is always visible
  if (typeof content === 'string') {
    return content.trim().length > 0
  }

  // Array content: check for text or image blocks (not tool_result)
  if (Array.isArray(content)) {
    return content.some(
      block =>
        block.type === 'text' ||
        block.type === 'image' ||
        block.type === 'document',
    )
  }

  return false
}

/**
 * Checks if an assistant message has visible text content (not just tool_use blocks).
 * Tool uses are displayed as grouped/collapsed UI elements, not as standalone messages.
 */
function hasVisibleAssistantContent(message: TranscriptMessage): boolean {
  if (message.type !== 'assistant') return false

  const content = message.message?.content
  if (!content || !Array.isArray(content)) return false

  // Check for text block (not just tool_use/thinking blocks)
  return content.some(
    block =>
      block.type === 'text' &&
      typeof block.text === 'string' &&
      block.text.trim().length > 0,
  )
}

/**
 * Counts visible messages that would appear as conversation turns in the UI.
 * Excludes:
 * - System, attachment, and progress messages
 * - User messages with isMeta flag (hidden from user)
 * - User messages that only contain tool_result blocks (displayed as collapsed groups)
 * - Assistant messages that only contain tool_use blocks (displayed as collapsed groups)
 */
function countVisibleMessages(transcript: TranscriptMessage[]): number {
  let count = 0
  for (const message of transcript) {
    switch (message.type) {
      case 'user':
        // Count user messages with visible content (text, image, not just tool_result or meta)
        if (hasVisibleUserContent(message)) {
          count++
        }
        break
      case 'assistant':
        // Count assistant messages with text content (not just tool_use)
        if (hasVisibleAssistantContent(message)) {
          count++
        }
        break
      case 'attachment':
      case 'system':
      case 'progress':
        // These message types are not counted as visible conversation turns
        break
    }
  }
  return count
}

function convertToLogOption(
  transcript: TranscriptMessage[],
  value: number = 0,
  summary?: string,
  customTitle?: string,
  fileHistorySnapshots?: FileHistorySnapshot[],
  tag?: string,
  fullPath?: string,
  attributionSnapshots?: AttributionSnapshotMessage[],
  agentSetting?: string,
  contentReplacements?: ContentReplacementRecord[],
): LogOption {
  const lastMessage = transcript.at(-1)!
  const firstMessage = transcript[0]!

  // Get the first user message for the prompt
  const firstPrompt = extractFirstPrompt(transcript)

  // Create timestamps from message timestamps
  const created = new Date(firstMessage.timestamp)
  const modified = new Date(lastMessage.timestamp)

  return {
    date: lastMessage.timestamp,
    messages: removeExtraFields(transcript),
    fullPath,
    value,
    created,
    modified,
    firstPrompt,
    messageCount: countVisibleMessages(transcript),
    isSidechain: firstMessage.isSidechain,
    teamName: firstMessage.teamName,
    sessionKind: firstMessage.sessionKind,
    agentName: firstMessage.agentName,
    agentSetting,
    leafUuid: lastMessage.uuid,
    summary,
    customTitle,
    tag,
    fileHistorySnapshots: fileHistorySnapshots,
    attributionSnapshots: attributionSnapshots,
    contentReplacements,
    gitBranch: lastMessage.gitBranch,
    projectPath: firstMessage.cwd,
  }
}

async function trackSessionBranchingAnalytics(
  logs: LogOption[],
): Promise<void> {
  const sessionIdCounts = new Map<string, number>()
  let maxCount = 0
  for (const log of logs) {
    const sessionId = getSessionIdFromLog(log)
    if (sessionId) {
      const newCount = (sessionIdCounts.get(sessionId) || 0) + 1
      sessionIdCounts.set(sessionId, newCount)
      maxCount = Math.max(newCount, maxCount)
    }
  }

  // Early exit if no duplicates detected
  if (maxCount <= 1) {
    return
  }

  // Count sessions with branches and calculate stats using functional approach
  const branchCounts = Array.from(sessionIdCounts.values()).filter(c => c > 1)
  const sessionsWithBranches = branchCounts.length
  const totalBranches = branchCounts.reduce((sum, count) => sum + count, 0)

  logEvent('tengu_session_forked_branches_fetched', {
    total_sessions: sessionIdCounts.size,
    sessions_with_branches: sessionsWithBranches,
    max_branches_per_session: Math.max(...branchCounts),
    avg_branches_per_session: Math.round(totalBranches / sessionsWithBranches),
    total_transcript_count: logs.length,
  })
}

export async function fetchLogs(limit?: number): Promise<LogOption[]> {
  const originalCwd = getOriginalCwd()
  const projectDir =
    (await resolveExistingProjectDir(originalCwd)) ?? getProjectDir(originalCwd)
  const [logs, aliasDirs] = await Promise.all([
    getSessionFilesLite(projectDir, limit, originalCwd),
    readSessionAliases(originalCwd),
  ])

  let result = logs
  if (result.length === 0 && NON_PLAIN_PATH_CHARS.test(originalCwd)) {
    result = await getLogsByRecordedProjectPath(originalCwd, projectDir, limit)
  }
  if (aliasDirs.length > 0) {
    const aliasLogs = (
      await Promise.all(aliasDirs.map(dir => getSessionFilesLite(dir, limit)))
    )
      .flat()
      .map(log => ({ ...log, isAlias: true }))
    result = deduplicateLogsBySessionId(result.concat(aliasLogs))
    if (limit !== undefined) result = result.slice(0, limit)
  }

  await trackSessionBranchingAnalytics(result)

  return result
}

/**
 * Append an entry to a session file. Creates the parent dir if missing.
 */
/* eslint-disable custom-rules/no-sync-fs -- sync callers (exit cleanup, compaction) */
function appendEntryToFile(
  fullPath: string,
  entry: Record<string, unknown>,
): void {
  const fs = getFsImplementation()
  const line = jsonStringify(entry) + '\n'
  try {
    fs.appendFileSync(fullPath, line, { mode: 0o600 })
  } catch {
    fs.mkdirSync(dirname(fullPath), { mode: 0o700 })
    fs.appendFileSync(fullPath, line, { mode: 0o600 })
  }
  getProject().fireMirror(fullPath, [entry])
}

/**
 * Sync tail read for reAppendSessionMetadata's external-writer check.
 * fstat on the already-open fd (no extra path lookup); reads the same
 * LITE_READ_BUF_SIZE window that readLiteMetadata scans. Returns empty
 * string on any error so callers fall through to unconditional behavior.
 */
function readFileTailSync(fullPath: string): string {
  let fd: number | undefined
  try {
    fd = openSync(fullPath, 'r')
    const st = fstatSync(fd)
    const tailOffset = Math.max(0, st.size - LITE_READ_BUF_SIZE)
    const buf = Buffer.allocUnsafe(
      Math.min(LITE_READ_BUF_SIZE, st.size - tailOffset),
    )
    const bytesRead = readSync(fd, buf, 0, buf.length, tailOffset)
    return buf.toString('utf8', 0, bytesRead)
  } catch {
    return ''
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd)
      } catch {
        // closeSync can throw; swallow to preserve return '' contract
      }
    }
  }
}
/* eslint-enable custom-rules/no-sync-fs */

/**
 * Async counterpart of appendEntryToFile.
 */
export async function appendEntryToFileAsync(
  fullPath: string,
  entry: Record<string, unknown>,
): Promise<void> {
  const line = jsonStringify(entry) + '\n'
  try {
    await fsAppendFile(fullPath, line, { mode: 0o600 })
  } catch {
    await mkdir(dirname(fullPath), { recursive: true, mode: 0o700 })
    await fsAppendFile(fullPath, line, { mode: 0o600 })
  }
  getProject().fireMirror(fullPath, [entry])
}

/**
 * Async counterpart of readFileTailSync.
 */
async function readFileTailAsync(fullPath: string): Promise<string> {
  let handle: FileHandle | undefined
  try {
    handle = await fsOpen(fullPath, 'r')
    const st = await handle.stat()
    const tailOffset = Math.max(0, st.size - LITE_READ_BUF_SIZE)
    const length = Math.min(LITE_READ_BUF_SIZE, st.size - tailOffset)
    if (length <= 0) return ''
    const buf = Buffer.allocUnsafe(length)
    const { bytesRead } = await handle.read(buf, 0, length, tailOffset)
    return buf.toString('utf8', 0, bytesRead)
  } catch {
    return ''
  } finally {
    if (handle) {
      try {
        await handle.close()
      } catch {
        // close can reject; swallow to preserve return '' contract
      }
    }
  }
}

export async function saveCustomTitle(
  sessionId: UUID,
  customTitle: string,
  fullPath?: string,
  source: 'user' | 'auto' | 'hook' | 'remote' = 'user',
) {
  // Fall back to computed path if fullPath is not provided
  const resolvedPath = fullPath ?? getTranscriptPathForSession(sessionId)
  appendEntryToFile(resolvedPath, {
    type: 'custom-title',
    customTitle,
    sessionId,
  })
  // Cache for current session only (for immediate visibility)
  if (sessionId === getSessionId()) {
    getProject().currentSessionTitle = customTitle
    sessionTitleChanged.emit()
  }
  logEvent('tengu_session_renamed', {
    source:
      source as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  })
}

/**
 * Persist an AI-generated title to the JSONL as a distinct `ai-title` entry,
 * and cache it when it belongs to the current session.
 *
 * Writing a separate entry type (vs. reusing `custom-title`) is load-bearing:
 * - Read preference: readers prefer `customTitle` over `aiTitle`, so a user
 *   rename always wins regardless of append order.
 * - CAS semantics: VS Code's `onlyIfNoCustomTitle` check scans for the
 *   `customTitle` field only, so AI can overwrite its own previous AI
 *   title but never a user title.
 * - Metrics: `tengu_session_renamed` is not fired for AI titles.
 *
 * The cached AI title is re-appended by reAppendSessionMetadata. Readers
 * (`readLiteMetadata`, `listSessionsImpl`, VS Code `fetchSessions`) fall back
 * to scanning the head buffer for `aiTitle` when the tail window has none.
 * Both head and tail reads are bounded (64KB each via
 * `extractLastJsonStringField`), never a full scan.
 *
 * Callers with a stale-write guard (e.g., VS Code client) should prefer
 * passing `persist: false` to the SDK control request and persisting
 * through their own rename path after the guard passes, to avoid a race
 * where the AI title lands after a mid-flight user rename.
 */
export function saveAiGeneratedTitle(sessionId: UUID, aiTitle: string): void {
  appendEntryToFile(getTranscriptPathForSession(sessionId), {
    type: 'ai-title',
    aiTitle,
    sessionId,
  })
  if (sessionId === getSessionId()) {
    getProject().currentSessionAiTitle = aiTitle
    sessionTitleChanged.emit()
  }
}

/**
 * Link a session to a GitHub pull request.
 * This stores the PR number, URL, and repository for tracking and navigation.
 */
export async function linkSessionToPR(
  sessionId: UUID,
  prNumber: number,
  prUrl: string,
  prRepository: string,
  fullPath?: string,
): Promise<void> {
  const resolvedPath = fullPath ?? getTranscriptPathForSession(sessionId)
  appendEntryToFile(resolvedPath, {
    type: 'pr-link',
    sessionId,
    prNumber,
    prUrl,
    prRepository,
    timestamp: new Date().toISOString(),
  })
  // Cache for current session so reAppendSessionMetadata can re-write after compaction
  if (sessionId === getSessionId()) {
    const project = getProject()
    project.currentSessionPrNumber = prNumber
    project.currentSessionPrUrl = prUrl
    project.currentSessionPrRepository = prRepository
  }
  logEvent('tengu_session_linked_to_pr', { prNumber })
}

/**
 * Record the Remote Control session a session is connected to, so that a later
 * resume reconnects to it.
 */
export function saveBridgeSession(
  sessionId: UUID,
  bridgeSessionId: string,
  lastSequenceNum: number,
  fullPath?: string,
): void {
  const project = getProject()
  if (project.sessionFile) {
    appendEntryToFile(fullPath ?? getTranscriptPathForSession(sessionId), {
      type: 'bridge-session',
      sessionId,
      bridgeSessionId,
      lastSequenceNum,
    })
  }
  if (sessionId === getSessionId()) {
    project.currentSessionBridgeId = bridgeSessionId
    project.currentSessionBridgeSeq = lastSequenceNum
  }
}

/** Forget the cached Remote Control session without writing a record. */
export function clearBridgeSessionCache(): void {
  const project = getProject()
  project.currentSessionBridgeId = undefined
  project.currentSessionBridgeSeq = undefined
}

/**
 * Record that the session is no longer connected to a Remote Control session,
 * and forget the cached one.
 */
export function clearBridgeSession(
  sessionId?: UUID,
  fullPath?: string,
): void {
  const id = sessionId ?? (getSessionId() as UUID)
  const project = getProject()
  if (project.sessionFile) {
    appendEntryToFile(fullPath ?? getTranscriptPathForSession(id), {
      type: 'bridge-session',
      sessionId: id,
      bridgeSessionId: '',
      lastSequenceNum: 0,
    })
  }
  if (id === getSessionId()) {
    project.currentSessionBridgeId = undefined
    project.currentSessionBridgeSeq = undefined
  }
}

/** The Remote Control session recorded for the current session, if any. */
export function getCurrentSessionBridge():
  | { id: string; seq: number }
  | undefined {
  const project = getProject()
  return project.currentSessionBridgeId
    ? {
        id: project.currentSessionBridgeId,
        seq: project.currentSessionBridgeSeq ?? 0,
      }
    : undefined
}

export function getCurrentSessionTitle(
  sessionId: SessionId,
): string | undefined {
  // Only returns title for current session (the only one we cache)
  if (sessionId === getSessionId()) {
    return getProject().currentSessionTitle
  }
  return undefined
}

export function getCurrentSessionAiTitle(
  sessionId: SessionId,
): string | undefined {
  // Only returns title for current session (the only one we cache)
  if (sessionId === getSessionId()) {
    return getProject().currentSessionAiTitle
  }
  return undefined
}

export function getCurrentSessionAgentColor(): string | undefined {
  return getProject().currentSessionAgentColor
}

export function getCurrentSessionAgentName(): string | undefined {
  return getProject().currentSessionAgentName
}

/**
 * Restore session metadata into in-memory cache on resume.
 * Populates the cache so metadata is available for display (e.g. the
 * agent banner) and re-appended on session exit via reAppendSessionMetadata.
 */
export function restoreSessionMetadata(meta: {
  customTitle?: string
  aiTitle?: string
  tag?: string
  agentName?: string
  agentColor?: string
  agentSetting?: string
  mode?: 'coordinator' | 'normal'
  permissionMode?: PermissionMode
  isolationLatch?: IsolationLatchKind
  worktreeSession?: PersistedWorktreeSession | null
  prNumber?: number
  prUrl?: string
  prRepository?: string
  bridgeSessionId?: string
  bridgeLastSeq?: number
}): void {
  const project = getProject()
  // ??= so --name (cacheSessionTitle, cacheAgentName) wins over the resumed
  // session's title and agent name. REPL.tsx clears before calling, so /resume
  // is unaffected.
  if (meta.customTitle) project.currentSessionTitle ??= meta.customTitle
  if (meta.aiTitle) project.currentSessionAiTitle ??= meta.aiTitle
  if (meta.tag !== undefined) project.currentSessionTag = meta.tag || undefined
  if (meta.agentName) project.currentSessionAgentName ??= meta.agentName
  if (meta.agentColor) project.currentSessionAgentColor ??= meta.agentColor
  if (meta.agentSetting) project.currentSessionAgentSetting = meta.agentSetting
  if (meta.mode) project.currentSessionMode = meta.mode
  if (meta.permissionMode)
    project.currentSessionPermissionMode = meta.permissionMode
  if (meta.isolationLatch)
    project.currentSessionIsolationLatch = meta.isolationLatch
  if (meta.worktreeSession !== undefined)
    project.currentSessionWorktree = meta.worktreeSession
  if (meta.prNumber !== undefined)
    project.currentSessionPrNumber = meta.prNumber
  if (meta.prUrl) project.currentSessionPrUrl = meta.prUrl
  if (meta.prRepository) project.currentSessionPrRepository = meta.prRepository
  if (meta.bridgeSessionId) {
    project.currentSessionBridgeId = meta.bridgeSessionId
    project.currentSessionBridgeSeq = meta.bridgeLastSeq
  }
}

/**
 * Clear all cached session metadata (title, tag, agent name/color).
 * Called when /clear creates a new session so stale metadata
 * from the previous session does not leak into the new one.
 */
export function clearSessionMetadata(): void {
  const project = getProject()
  project.currentSessionTitle = undefined
  project.currentSessionAiTitle = undefined
  project.currentSessionTag = undefined
  project.currentSessionAgentName = undefined
  project.currentSessionAgentColor = undefined
  project.currentSessionLastPrompt = undefined
  project.currentSessionLeafUuid = undefined
  project.currentSessionLeafTs = undefined
  project.currentSessionAgentSetting = undefined
  project.currentSessionMode = undefined
  project.currentSessionPermissionMode = undefined
  project.currentSessionIsolationLatch = undefined
  project.currentSessionWorktree = undefined
  project.currentSessionPrNumber = undefined
  project.currentSessionPrUrl = undefined
  project.currentSessionPrRepository = undefined
  project.currentSessionBridgeId = undefined
  project.currentSessionBridgeSeq = undefined
}

/**
 * Re-append cached session metadata (custom title, tag) to the end of the
 * transcript file. Call this after compaction so the metadata stays within
 * the 16KB tail window that readLiteMetadata reads during progressive loading.
 * Without this, enough post-compaction messages can push the metadata entry
 * out of the window, causing `--resume` to show the auto-generated firstPrompt
 * instead of the user-set session name.
 */
export function reAppendSessionMetadata(): void {
  getProject().reAppendSessionMetadata()
}

const sessionAgentNameChanged = createSignal()

/**
 * Subscribe to changes of the current session's agent name (saveAgentName).
 */
export const subscribeSessionAgentNameChanged =
  sessionAgentNameChanged.subscribe

export async function saveAgentName(
  sessionId: UUID,
  agentName: string,
  fullPath?: string,
  source: 'user' | 'auto' | 'hook' = 'user',
) {
  const resolvedPath = fullPath ?? getTranscriptPathForSession(sessionId)
  appendEntryToFile(resolvedPath, { type: 'agent-name', agentName, sessionId })
  // Cache for current session only (for immediate visibility)
  if (sessionId === getSessionId()) {
    getProject().currentSessionAgentName = agentName
    void updateSessionName(agentName)
    sessionAgentNameChanged.emit()
  }
  logEvent('tengu_agent_name_set', {
    source:
      source as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  })
}

export async function saveAgentColor(
  sessionId: UUID,
  agentColor: string,
  fullPath?: string,
) {
  const resolvedPath = fullPath ?? getTranscriptPathForSession(sessionId)
  appendEntryToFile(resolvedPath, {
    type: 'agent-color',
    agentColor,
    sessionId,
  })
  // Cache for current session only (for immediate visibility)
  if (sessionId === getSessionId()) {
    getProject().currentSessionAgentColor = agentColor
  }
  logEvent('tengu_agent_color_set', {})
}

/**
 * Cache the session agent setting. Written to disk by materializeSessionFile
 * on the first user message, and re-stamped by reAppendSessionMetadata on exit.
 * Cache-only here to avoid creating metadata-only session files at startup.
 */
export function saveAgentSetting(agentSetting: string): void {
  getProject().currentSessionAgentSetting = agentSetting
}

const sessionTitleChanged = createSignal()

/**
 * Subscribe to changes of the cached session titles. The REPL terminal title
 * reads getCurrentSessionTitle and getCurrentSessionAiTitle through this
 * (useSyncExternalStore).
 */
export const subscribeSessionTitleChanged = sessionTitleChanged.subscribe

/**
 * Cache a session title set at startup (--name). Written to disk by
 * materializeSessionFile on the first user message. Cache-only here so no
 * orphan metadata-only file is created before the session ID is finalized.
 */
export function cacheSessionTitle(customTitle: string): void {
  getProject().currentSessionTitle = customTitle
  sessionTitleChanged.emit()
}

/**
 * Cache an AI-generated title for the current session.
 */
export function cacheAiTitle(aiTitle: string): void {
  getProject().currentSessionAiTitle = aiTitle
  sessionTitleChanged.emit()
}

/**
 * Cache an agent name set at startup (--name). Cache-only, like
 * cacheSessionTitle.
 */
export function cacheAgentName(agentName: string): void {
  getProject().currentSessionAgentName = agentName
  sessionAgentNameChanged.emit()
}

/**
 * Cache the session mode. Written to disk by materializeSessionFile on the
 * first user message, and re-stamped by reAppendSessionMetadata on exit.
 * Cache-only here to avoid creating metadata-only session files at startup.
 */
export function saveMode(mode: 'coordinator' | 'normal'): void {
  getProject().currentSessionMode = mode
}

/**
 * Cache the session's current permission mode so --resume / --continue can
 * restore it. Written to disk by materializeSessionFile on the first user
 * message and re-stamped by reAppendSessionMetadata on exit.
 */
export function savePermissionMode(mode: PermissionMode): void {
  getProject().currentSessionPermissionMode = mode
}

/**
 * Record the side the web / connector isolation latch took, so a resumed
 * session keeps it. Written at once when the session file exists.
 */
export function saveIsolationLatch(side: IsolationLatchKind): void {
  const project = getProject()
  if (project.currentSessionIsolationLatch === side) return
  project.currentSessionIsolationLatch = side
  if (project.sessionFile) {
    void appendEntryToFileAsync(project.sessionFile, {
      type: 'isolation-latch',
      side,
      sessionId: getSessionId(),
    })
  }
}

export function getCurrentSessionIsolationLatch():
  | IsolationLatchKind
  | undefined {
  return getProject().currentSessionIsolationLatch
}

/**
 * Carries the persisted worktree session recorded by saveWorktreeState (null
 * when the session left its worktree).
 */
export const worktreeStateSignal =
  createSignal<[PersistedWorktreeSession | null]>()

/**
 * Record the session's worktree state for --resume. Written to disk by
 * materializeSessionFile on the first user message and re-stamped by
 * reAppendSessionMetadata on exit. Pass null when exiting a worktree
 * so --resume knows not to cd back into it.
 */
export function saveWorktreeState(
  worktreeSession: PersistedWorktreeSession | null,
): void {
  // Strip ephemeral fields (creationDurationMs, usedSparsePaths) that callers
  // may pass via full WorktreeSession objects — TypeScript structural typing
  // allows this, but we don't want them serialized to the transcript.
  const stripped: PersistedWorktreeSession | null = worktreeSession
    ? {
        originalCwd: worktreeSession.originalCwd,
        worktreePath: worktreeSession.worktreePath,
        worktreeName: worktreeSession.worktreeName,
        worktreeBranch: worktreeSession.worktreeBranch,
        originalBranch: worktreeSession.originalBranch,
        originalHeadCommit: worktreeSession.originalHeadCommit,
        sessionId: worktreeSession.sessionId,
        tmuxSessionName: worktreeSession.tmuxSessionName,
        hookBased: worktreeSession.hookBased,
        enteredExisting: worktreeSession.enteredExisting,
      }
    : null
  const project = getProject()
  project.currentSessionWorktree = stripped
  worktreeStateSignal.emit(stripped)
  // Write eagerly when the file already exists (mid-session enter/exit).
  // For --worktree startup, sessionFile is null — materializeSessionFile
  // will write it on the first message via reAppendSessionMetadata.
  if (project.sessionFile) {
    appendEntryToFile(project.sessionFile, {
      type: 'worktree-state',
      worktreeSession: stripped,
      sessionId: getSessionId(),
    })
  }
}

/**
 * Extracts the session ID from a log.
 * For lite logs, uses the sessionId field directly.
 * For full logs, extracts from the first message.
 */
export function getSessionIdFromLog(log: LogOption): UUID | undefined {
  // For lite logs, use the direct sessionId field
  if (log.sessionId) {
    return log.sessionId as UUID
  }
  // Fall back to extracting from first message (full logs)
  return log.messages[0]?.sessionId as UUID | undefined
}

/**
 * Checks if a log is a lite log that needs full loading.
 * Lite logs have messages: [] and sessionId set.
 */
export function isLiteLog(log: LogOption): boolean {
  return log.messages.length === 0 && log.sessionId !== undefined
}

/**
 * Loads full messages for a lite log by reading its JSONL file.
 * Returns a new LogOption with populated messages array.
 * If the log is already full or loading fails, returns the original log.
 */
export async function loadFullLog(log: LogOption): Promise<LogOption> {
  // If already full, return as-is
  if (!isLiteLog(log)) {
    return log
  }

  // Use the fullPath from the index entry directly
  const sessionFile = log.fullPath
  if (!sessionFile) {
    return log
  }

  try {
    const {
      messages,
      summaries,
      customTitles,
      aiTitles,
      tags,
      agentNames,
      agentColors,
      agentSettings,
      prNumbers,
      prUrls,
      prRepositories,
      bridgeSessionIds,
      bridgeLastSeqs,
      modes,
      permissionModes,
      isolationLatches,
      worktreeStates,
      fileHistorySnapshots,
      attributionSnapshots,
      contentReplacements,
      contextCollapseCommits,
      contextCollapseSnapshot,
      leafUuids,
    } = await loadTranscriptFile(sessionFile)

    if (messages.size === 0) {
      return log
    }

    // Find the most recent user/assistant leaf message from the transcript
    const mostRecentLeaf = findLatestMessage(
      messages.values(),
      msg =>
        leafUuids.has(msg.uuid) &&
        (msg.type === 'user' || msg.type === 'assistant'),
    )
    if (!mostRecentLeaf) {
      return log
    }

    // Build the conversation chain from this leaf
    const transcript = buildConversationChain(messages, mostRecentLeaf)
    // Leaf's sessionId — forked sessions copy chain[0] from the source, but
    // metadata entries (custom-title etc.) are keyed by the current session.
    const sessionId = mostRecentLeaf.sessionId as UUID | undefined
    return {
      ...log,
      messages: removeExtraFields(transcript),
      firstPrompt: extractFirstPrompt(transcript),
      messageCount: countVisibleMessages(transcript),
      summary: mostRecentLeaf
        ? summaries.get(mostRecentLeaf.uuid)
        : log.summary,
      customTitle: sessionId ? customTitles.get(sessionId) : log.customTitle,
      aiTitle: sessionId ? aiTitles.get(sessionId) : log.aiTitle,
      tag: sessionId ? tags.get(sessionId) : log.tag,
      agentName: sessionId ? agentNames.get(sessionId) : log.agentName,
      agentColor: sessionId ? agentColors.get(sessionId) : log.agentColor,
      agentSetting: sessionId ? agentSettings.get(sessionId) : log.agentSetting,
      mode: sessionId ? (modes.get(sessionId) as LogOption['mode']) : log.mode,
      permissionMode: sessionId
        ? permissionModes.get(sessionId)
        : log.permissionMode,
      isolationLatch: sessionId
        ? isolationLatches.get(sessionId)
        : log.isolationLatch,
      worktreeSession:
        sessionId && worktreeStates.has(sessionId)
          ? worktreeStates.get(sessionId)
          : log.worktreeSession,
      prNumber: sessionId ? prNumbers.get(sessionId) : log.prNumber,
      prUrl: sessionId ? prUrls.get(sessionId) : log.prUrl,
      prRepository: sessionId
        ? prRepositories.get(sessionId)
        : log.prRepository,
      bridgeSessionId: sessionId
        ? bridgeSessionIds.get(sessionId)
        : log.bridgeSessionId,
      bridgeLastSeq: sessionId
        ? bridgeLastSeqs.get(sessionId)
        : log.bridgeLastSeq,
      gitBranch: mostRecentLeaf?.gitBranch ?? log.gitBranch,
      isSidechain: transcript[0]?.isSidechain ?? log.isSidechain,
      teamName: transcript[0]?.teamName ?? log.teamName,
      sessionKind: transcript[0]?.sessionKind ?? log.sessionKind,
      leafUuid: mostRecentLeaf?.uuid ?? log.leafUuid,
      fileHistorySnapshots: buildFileHistorySnapshotChain(
        fileHistorySnapshots,
        transcript,
      ),
      attributionSnapshots: buildAttributionSnapshotChain(
        attributionSnapshots,
        transcript,
      ),
      contentReplacements: sessionId
        ? (contentReplacements.get(sessionId) ?? [])
        : log.contentReplacements,
      // Filter to the resumed session's entries. loadTranscriptFile reads
      // the file sequentially so the array is already in commit order;
      // filter preserves that.
      contextCollapseCommits: sessionId
        ? contextCollapseCommits.filter(e => e.sessionId === sessionId)
        : undefined,
      contextCollapseSnapshot:
        sessionId && contextCollapseSnapshot?.sessionId === sessionId
          ? contextCollapseSnapshot
          : undefined,
    }
  } catch (error) {
    // If loading fails, return the original log
    logError(error)
    return log
  }
}

/**
 * Searches for sessions by custom title match.
 * Returns matches sorted by recency (newest first).
 * Uses case-insensitive matching for better UX.
 * Deduplicates by sessionId (keeps most recent per session).
 * Searches across same-repo worktrees by default.
 */
export async function searchSessionsByCustomTitle(
  query: string,
  options?: { limit?: number; exact?: boolean },
): Promise<LogOption[]> {
  const { limit, exact } = options || {}
  // Use worktree-aware loading to search across same-repo sessions
  const worktreePaths = await getWorktreePaths(getOriginalCwd())
  const allStatLogs = await getStatOnlyLogsForWorktrees(worktreePaths)
  // Enrich all logs to access customTitle metadata
  const { logs } = await enrichLogs(allStatLogs, 0, allStatLogs.length)
  const normalizedQuery = query.toLowerCase().trim()

  const matchingLogs = logs.filter(log => {
    const title = (log.customTitle ?? log.aiTitle)?.toLowerCase().trim()
    if (!title) return false
    return exact ? title === normalizedQuery : title.includes(normalizedQuery)
  })

  // Deduplicate by sessionId - multiple logs can have the same sessionId
  // if they're different branches of the same conversation. Keep most recent.
  const sessionIdToLog = new Map<UUID, LogOption>()
  for (const log of matchingLogs) {
    const sessionId = getSessionIdFromLog(log)
    if (sessionId) {
      const existing = sessionIdToLog.get(sessionId)
      if (!existing || log.modified > existing.modified) {
        sessionIdToLog.set(sessionId, log)
      }
    }
  }
  const deduplicated = Array.from(sessionIdToLog.values())

  // Sort by recency
  deduplicated.sort((a, b) => b.modified.getTime() - a.modified.getTime())

  // Apply limit if specified
  if (limit) {
    return deduplicated.slice(0, limit)
  }

  return deduplicated
}

/**
 * Byte-level pre-filter that excises dead fork branches before parseJSONL.
 *
 * Every rewind/ctrl-z leaves an orphaned chain branch in the append-only
 * JSONL forever. buildConversationChain walks parentUuid from the latest leaf
 * and discards everything else, but by then parseJSONL has already paid to
 * JSON.parse all of it. Measured on fork-heavy sessions:
 *
 *   41 MB, 99% dead: parseJSONL 56.0 ms -> 3.9 ms (-93%)
 *   151 MB, 92% dead: 47.3 ms -> 9.4 ms (-80%)
 *
 * Sessions with few dead branches (5-7%) see a small win from the overhead of
 * the index pass roughly canceling the parse savings, so this is gated on
 * buffer size (same threshold as SKIP_PRECOMPACT_THRESHOLD).
 *
 * Relies on two invariants verified across 25k+ message lines in local
 * sessions (0 violations):
 *
 *   1. Transcript messages always serialize with parentUuid as the first key.
 *      JSON.stringify emits keys in insertion order and recordTranscript's
 *      object literal puts parentUuid first. So `{"parentUuid":` is a stable
 *      line prefix that distinguishes transcript messages from metadata.
 *
 *   2. Top-level uuid detection is handled by a suffix check + depth check
 *      (see inline comment in the scan loop). toolUseResult/mcpMeta serialize
 *      AFTER uuid with arbitrary server-controlled objects, and agent_progress
 *      entries serialize a nested Message in data BEFORE uuid — both can
 *      produce nested `"uuid":"<36>","timestamp":"` bytes, so suffix alone
 *      is insufficient. When multiple suffix matches exist, a brace-depth
 *      scan disambiguates.
 *
 * The append-only write discipline guarantees parents appear at earlier file
 * offsets than children, so walking backward from EOF always finds them.
 */

/**
 * Byte offset of `key` where it appears as a key of the top-level object in
 * buf[start, end) — outside strings and at brace depth 1 — or -1.
 */
function findDepthOneKey(
  buf: Buffer,
  start: number,
  end: number,
  key: Buffer,
): number {
  const QUOTE = 0x22
  const BACKSLASH = 0x5c
  const OPEN_BRACE = 0x7b
  const CLOSE_BRACE = 0x7d
  const first = key[0]
  const keyLen = key.length
  let depth = 0
  let inString = false
  let escapeNext = false
  for (let i = start; i < end; i++) {
    const b = buf[i]!
    if (escapeNext) {
      escapeNext = false
      continue
    }
    if (inString) {
      if (b === BACKSLASH) escapeNext = true
      else if (b === QUOTE) inString = false
      continue
    }
    if (
      depth === 1 &&
      b === first &&
      i + keyLen <= end &&
      buf.compare(key, 0, keyLen, i, i + keyLen) === 0
    ) {
      return i
    }
    if (b === QUOTE) inString = true
    else if (b === OPEN_BRACE) depth++
    else if (b === CLOSE_BRACE) depth--
  }
  return -1
}

/**
 * Disambiguate multiple `"uuid":"<36>","timestamp":"` matches in one line by
 * finding the one at JSON nesting depth 1. String-aware brace counter:
 * `{`/`}` inside string values don't count; `\"` and `\\` inside strings are
 * handled. Candidates is sorted ascending (the scan loop produces them in
 * byte order). Returns the first depth-1 candidate, or the last candidate if
 * none are at depth 1 (shouldn't happen for well-formed JSONL — depth-1 is
 * where the top-level object's fields live).
 *
 * Only called when ≥2 suffix matches exist (agent_progress with a nested
 * Message, or mcpMeta with a coincidentally-suffixed object). Cost is
 * O(max(candidates) - lineStart) — one forward byte pass, stopping at the
 * first depth-1 hit.
 */
function pickDepthOneUuidCandidate(
  buf: Buffer,
  lineStart: number,
  candidates: number[],
): number {
  const QUOTE = 0x22
  const BACKSLASH = 0x5c
  const OPEN_BRACE = 0x7b
  const CLOSE_BRACE = 0x7d
  let depth = 0
  let inString = false
  let escapeNext = false
  let ci = 0
  for (let i = lineStart; ci < candidates.length; i++) {
    if (i === candidates[ci]) {
      if (depth === 1 && !inString) return candidates[ci]!
      ci++
    }
    const b = buf[i]!
    if (escapeNext) {
      escapeNext = false
    } else if (inString) {
      if (b === BACKSLASH) escapeNext = true
      else if (b === QUOTE) inString = false
    } else if (b === QUOTE) inString = true
    else if (b === OPEN_BRACE) depth++
    else if (b === CLOSE_BRACE) depth--
  }
  return candidates.at(-1)!
}

function walkChainBeforeParse(buf: Buffer): Buffer {
  const NEWLINE = 0x0a
  const OPEN_BRACE = 0x7b
  const QUOTE = 0x22
  const PARENT_PREFIX = Buffer.from('{"parentUuid":')
  const UUID_KEY = Buffer.from('"uuid":"')
  const SIDECHAIN_TRUE = Buffer.from('"isSidechain":true')
  const UUID_LEN = 36
  const TS_SUFFIX = Buffer.from('","timestamp":"')
  const TS_SUFFIX_LEN = TS_SUFFIX.length
  const PREFIX_LEN = PARENT_PREFIX.length
  const KEY_LEN = UUID_KEY.length

  // Stride-3 flat index of transcript messages: [lineStart, lineEnd, parentStart].
  // parentStart is the byte offset of the parent uuid's first char, or -1 for null.
  // Metadata lines (summary, mode, file-history-snapshot, etc.) go in metaRanges
  // unfiltered - they lack the parentUuid prefix and downstream needs all of them.
  const msgIdx: number[] = []
  const metaRanges: number[] = []
  const uuidToSlot = new Map<string, number>()

  let pos = 0
  const len = buf.length
  while (pos < len) {
    const nl = buf.indexOf(NEWLINE, pos)
    const lineEnd = nl === -1 ? len : nl + 1
    if (
      lineEnd - pos > PREFIX_LEN &&
      buf[pos] === OPEN_BRACE &&
      buf.compare(PARENT_PREFIX, 0, PREFIX_LEN, pos, pos + PREFIX_LEN) === 0
    ) {
      // `{"parentUuid":null,` or `{"parentUuid":"<36 chars>",`
      const parentStart =
        buf[pos + PREFIX_LEN] === QUOTE ? pos + PREFIX_LEN + 1 : -1
      // The top-level uuid is immediately followed by `","timestamp":"` in
      // user/assistant/attachment entries (the create* helpers put them
      // adjacent; both always defined). But the suffix is NOT unique:
      //   - agent_progress entries carry a nested Message in data.message,
      //     serialized BEFORE top-level uuid — that inner Message has its
      //     own uuid,timestamp adjacent, so its bytes also satisfy the
      //     suffix check.
      //   - mcpMeta/toolUseResult come AFTER top-level uuid and hold
      //     server-controlled Record<string,unknown> — a server returning
      //     {uuid:"<36>",timestamp:"..."} would also match.
      // Collect all suffix matches; a single one is unambiguous (common
      // case), multiple need a brace-depth check to pick the one at
      // JSON nesting depth 1. Entries with NO suffix match (some progress
      // variants put timestamp BEFORE uuid → `"uuid":"<36>"}` at EOL)
      // have only one `"uuid":"` and the first-match fallback is sound.
      let firstAny = -1
      let suffix0 = -1
      let suffixN: number[] | undefined
      let from = pos
      for (;;) {
        const next = buf.indexOf(UUID_KEY, from)
        if (next < 0 || next >= lineEnd) break
        if (firstAny < 0) firstAny = next
        const after = next + KEY_LEN + UUID_LEN
        if (
          after + TS_SUFFIX_LEN <= lineEnd &&
          buf.compare(
            TS_SUFFIX,
            0,
            TS_SUFFIX_LEN,
            after,
            after + TS_SUFFIX_LEN,
          ) === 0
        ) {
          if (suffix0 < 0) suffix0 = next
          else (suffixN ??= [suffix0]).push(next)
        }
        from = next + KEY_LEN
      }
      const uk = suffixN
        ? pickDepthOneUuidCandidate(buf, pos, suffixN)
        : suffix0 >= 0
          ? suffix0
          : firstAny
      if (uk >= 0) {
        const uuidStart = uk + KEY_LEN
        // UUIDs are pure ASCII so latin1 avoids UTF-8 decode overhead.
        const uuid = buf.toString('latin1', uuidStart, uuidStart + UUID_LEN)
        uuidToSlot.set(uuid, msgIdx.length)
        msgIdx.push(pos, lineEnd, parentStart)
      } else {
        metaRanges.push(pos, lineEnd)
      }
    } else {
      metaRanges.push(pos, lineEnd)
    }
    pos = lineEnd
  }

  // Leaf = last non-sidechain entry. isSidechain is the 2nd or 3rd key
  // (after parentUuid, maybe logicalParentUuid) so indexOf from lineStart
  // finds it within a few dozen bytes when present; when absent it spills
  // into the next line, caught by the bounds check.
  let leafSlot = -1
  for (let i = msgIdx.length - 3; i >= 0; i -= 3) {
    const sc = buf.indexOf(SIDECHAIN_TRUE, msgIdx[i]!)
    if (sc === -1 || sc >= msgIdx[i + 1]!) {
      leafSlot = i
      break
    }
  }
  if (leafSlot < 0) return buf

  // Walk parentUuid to root. Collect kept-message line starts and sum their
  // byte lengths so we can decide whether the concat is worth it. A dangling
  // parent (uuid not in file) is the normal termination for forked sessions
  // and post-boundary chains -- same semantics as buildConversationChain.
  // Correctness against index poisoning rests on the timestamp suffix check
  // above: a nested `"uuid":"` match without the suffix never becomes uk.
  const seen = new Set<number>()
  const chain = new Set<number>()
  let chainBytes = 0
  let slot: number | undefined = leafSlot
  while (slot !== undefined) {
    if (seen.has(slot)) break
    seen.add(slot)
    chain.add(msgIdx[slot]!)
    chainBytes += msgIdx[slot + 1]! - msgIdx[slot]!
    const parentStart = msgIdx[slot + 2]!
    if (parentStart < 0) break
    const parent = buf.toString('latin1', parentStart, parentStart + UUID_LEN)
    slot = uuidToSlot.get(parent)
  }

  // parseJSONL cost scales with bytes, not entry count. A session can have
  // thousands of dead entries by count but only single-digit-% of bytes if
  // the dead branches are short turns and the live chain holds the fat
  // assistant responses (measured: 107 MB session, 69% dead entries, 30%
  // dead bytes - index+concat overhead exceeded parse savings). Gate on
  // bytes: only stitch if we would drop at least half the buffer. Metadata
  // is tiny so len - chainBytes approximates dead bytes closely enough.
  // Near break-even the concat memcpy (copying chainBytes into a fresh
  // allocation) dominates, so a conservative 50% gate stays safely on the
  // winning side.
  if (len - chainBytes < len >> 1) return buf

  // Merge chain entries with metadata in original file order. Both msgIdx and
  // metaRanges are already sorted by offset; interleave them into subarray
  // views and concat once.
  const parts: Buffer[] = []
  let m = 0
  for (let i = 0; i < msgIdx.length; i += 3) {
    const start = msgIdx[i]!
    while (m < metaRanges.length && metaRanges[m]! < start) {
      parts.push(buf.subarray(metaRanges[m]!, metaRanges[m + 1]!))
      m += 2
    }
    if (chain.has(start)) {
      parts.push(buf.subarray(start, msgIdx[i + 1]!))
    }
  }
  while (m < metaRanges.length) {
    parts.push(buf.subarray(metaRanges[m]!, metaRanges[m + 1]!))
    m += 2
  }
  return Buffer.concat(parts)
}

/**
 * Two passes over a large transcript in fixed-size chunks. Nothing larger than
 * one chunk (or one oversized line) is ever buffered.
 *
 * The first pass indexes message lines (uuid, parentUuid, sidechain flag)
 * without parsing them. The second parses metadata lines plus either every
 * indexed message or — unless `keepAllLeaves` is set or preserved messages
 * have to be relinked — just the chain from the last main-chain message back
 * to its root.
 *
 * - Attribution-snapshot lines are never decoded: only the byte range of the
 *   most recent one is recorded, so the caller can re-read just that line.
 * - A compact_boundary without a preservedSegment or preservedMessages drops
 *   the index built so far and forgets any earlier attribution snapshot. The second pass calls
 *   `onCompactBoundary` (the caller resets its message state) before the
 *   boundary itself is fed to `onEntry`.
 */
function scanTranscriptChunks(
  filePath: string,
  size: number,
  onEntry: (entry: Entry) => void,
  onCompactBoundary: () => void,
  keepAllLeaves: boolean,
): { lastAttributionOffset: number; lastAttributionLength: number } {
  const CHUNK_SIZE = 1024 * 1024
  const NEWLINE = 0x0a
  const QUOTE = 0x22
  const attrPrefix = Buffer.from('{"type":"attribution-snapshot"')
  const parentPrefix = Buffer.from('{"parentUuid":')
  const parentKey = Buffer.from('"parentUuid":')
  const uuidKey = Buffer.from('"uuid":"')
  const tsSuffix = Buffer.from('","timestamp":"')
  const sidechainTrue = Buffer.from('"isSidechain":true')
  const boundaryMarker = Buffer.from('"compact_boundary"')
  const lastPromptMarker = Buffer.from('"type":"last-prompt"')
  const UUID_LEN = 36
  const PREFIX_LEN = parentPrefix.length
  const KEY_LEN = uuidKey.length
  const TS_SUFFIX_LEN = tsSuffix.length
  const chunk = Buffer.allocUnsafe(CHUNK_SIZE)
  const fd = openSync(filePath, 'r')
  // One slot per message line, in file order.
  const offsets: number[] = []
  const parents: (string | null)[] = []
  const sidechains: boolean[] = []
  const uuidToSlot = new Map<string, number>()
  // Lines without parentUuid / uuid are session metadata; all are parsed.
  const metaOffsets: number[] = []
  // Offsets of the non-preserved compact boundaries.
  const resetOffsets = new Set<number>()
  let hasPreservedSegment = false
  let lastAttributionOffset = -1
  let lastAttributionLength = 0
  // leafUuid of the last last-prompt line since the last compact boundary
  let lastPromptLeafUuid: string | undefined
  const headScanBytes = INDEX_HEAD_SCAN_BYTES
  const boundaryScanBytes = INDEX_BOUNDARY_SCAN_BYTES
  const lastPromptScanBytes = INDEX_LAST_PROMPT_SCAN_BYTES

  // Position of the line's own `"uuid":"` key: the one followed by
  // `","timestamp":"` (depth check when several match), else the first.
  function findLineUuid(line: Buffer, length: number): number {
    let firstAny = -1
    let suffix0 = -1
    let suffixN: number[] | undefined
    let from = 0
    for (;;) {
      const next = line.indexOf(uuidKey, from)
      if (next < 0) break
      if (firstAny < 0) firstAny = next
      const after = next + KEY_LEN + UUID_LEN
      if (
        after + TS_SUFFIX_LEN <= length &&
        line.compare(
          tsSuffix,
          0,
          TS_SUFFIX_LEN,
          after,
          after + TS_SUFFIX_LEN,
        ) === 0
      ) {
        if (suffix0 < 0) suffix0 = next
        else (suffixN ??= [suffix0]).push(next)
      }
      from = next + KEY_LEN
    }
    return suffixN
      ? pickDepthOneUuidCandidate(line, 0, suffixN)
      : suffix0 >= 0
        ? suffix0
        : firstAny
  }

  function indexLine(
    buf: Buffer,
    start: number,
    length: number,
    fileOffset: number,
  ): void {
    const line = buf.subarray(start, start + length)
    if (
      length >= attrPrefix.length &&
      line.compare(
        attrPrefix,
        0,
        attrPrefix.length,
        0,
        attrPrefix.length,
      ) === 0
    ) {
      lastAttributionOffset = fileOffset
      lastAttributionLength = length
      return
    }
    if (
      length < lastPromptScanBytes &&
      line
        .subarray(0, Math.min(length, LAST_PROMPT_PREFIX_SCAN_BYTES))
        .includes(lastPromptMarker)
    ) {
      let entry
      try {
        entry = jsonParse(line.toString('utf8', 0, length))
      } catch {
        return
      }
      if (entry?.type === 'last-prompt') {
        if (entry.leafUuid) lastPromptLeafUuid = entry.leafUuid
        metaOffsets.push(fileOffset)
        return
      }
    }
    const boundaryHead =
      length <= boundaryScanBytes ? line : line.subarray(0, boundaryScanBytes)
    if (boundaryHead.includes(boundaryMarker)) {
      let boundary
      try {
        boundary = jsonParse(line.toString('utf8'))
      } catch {
        // A corrupt line is no boundary
        boundary = null
      }
      if (
        boundary?.type === 'system' &&
        boundary.subtype === 'compact_boundary'
      ) {
        if (
          boundary.compactMetadata?.preservedSegment ||
          boundary.compactMetadata?.preservedMessages
        ) {
          hasPreservedSegment = true
        } else {
          resetOffsets.add(fileOffset)
          offsets.length = 0
          parents.length = 0
          sidechains.length = 0
          uuidToSlot.clear()
          hasPreservedSegment = false
          lastAttributionOffset = -1
          lastAttributionLength = 0
          lastPromptLeafUuid = undefined
        }
      }
    }
    // Transcript messages serialize parentUuid first; anything else needs a
    // top-level key search.
    let parentPos: number
    if (
      length > PREFIX_LEN &&
      line.compare(parentPrefix, 0, PREFIX_LEN, 0, PREFIX_LEN) === 0
    ) {
      parentPos = PREFIX_LEN
    } else {
      parentPos = findDepthOneKey(line, 0, length, parentKey)
      if (parentPos < 0) {
        metaOffsets.push(fileOffset)
        return
      }
      parentPos += parentKey.length
    }
    const parent =
      line[parentPos] === QUOTE
        ? line.toString('latin1', parentPos + 1, parentPos + 1 + UUID_LEN)
        : null
    const uuidPos = findLineUuid(line, length)
    if (uuidPos < 0) {
      metaOffsets.push(fileOffset)
      return
    }
    const uuid = line.toString(
      'latin1',
      uuidPos + KEY_LEN,
      uuidPos + KEY_LEN + UUID_LEN,
    )
    const head =
      length <= headScanBytes ? line : line.subarray(0, headScanBytes)
    const isSidechain = head.includes(sidechainTrue)
    uuidToSlot.set(uuid, offsets.length)
    offsets.push(fileOffset)
    parents.push(parent)
    sidechains.push(isSidechain)
  }

  let lineBuf = Buffer.allocUnsafe(65536)

  // Calls onLine for every non-empty line (all lines accepted by `filter`).
  // Lines spanning chunks are re-read from the fd into lineBuf.
  function forEachLine(
    onLine: (
      buf: Buffer,
      start: number,
      length: number,
      fileOffset: number,
    ) => void,
    filter?: (fileOffset: number) => boolean,
  ): void {
    // File offset of a line that started in an earlier chunk (-1 = none).
    let pendingStart = -1
    let pos = 0
    while (pos < size) {
      const bytesRead = readSync(fd, chunk, 0, CHUNK_SIZE, pos)
      if (bytesRead === 0) break
      let lineStart = 0
      while (lineStart < bytesRead) {
        const i = chunk.indexOf(NEWLINE, lineStart)
        if (i < 0 || i >= bytesRead) break
        if (pendingStart >= 0) {
          if (filter === undefined || filter(pendingStart)) {
            const length = pos + i - pendingStart
            if (length > lineBuf.length) lineBuf = Buffer.allocUnsafe(length)
            readSync(fd, lineBuf, 0, length, pendingStart)
            onLine(lineBuf, 0, length, pendingStart)
          }
          pendingStart = -1
        } else if (i > lineStart) {
          const fileOffset = pos + lineStart
          if (filter === undefined || filter(fileOffset)) {
            onLine(chunk, lineStart, i - lineStart, fileOffset)
          }
        }
        lineStart = i + 1
      }
      if (lineStart < bytesRead && pendingStart < 0) {
        pendingStart = pos + lineStart
      }
      pos += bytesRead
    }
    // Final line without a trailing newline.
    if (
      pendingStart >= 0 &&
      (filter === undefined || filter(pendingStart))
    ) {
      const length = size - pendingStart
      if (length > lineBuf.length) lineBuf = Buffer.allocUnsafe(length)
      readSync(fd, lineBuf, 0, length, pendingStart)
      onLine(lineBuf, 0, length, pendingStart)
    }
  }

  try {
    forEachLine(indexLine)
    let kept: Set<number> | null = null
    if (!keepAllLeaves && !hasPreservedSegment) {
      let leaf = -1
      for (let i = offsets.length - 1; i >= 0; i--) {
        if (!sidechains[i]) {
          leaf = i
          break
        }
      }
      kept = new Set()
      const seen = new Set<number>()
      // A parent that no indexed line has; the chain cannot be followed past it
      let phantomParent = false
      const keepChain = (from: number | undefined): void => {
        let slot = from
        while (slot !== undefined && !seen.has(slot)) {
          seen.add(slot)
          kept!.add(offsets[slot]!)
          const parent: string | null | undefined = parents[slot]
          if (parent == null) {
            slot = undefined
            break
          }
          const parentSlot = uuidToSlot.get(parent)
          if (parentSlot === undefined) {
            phantomParent = true
            break
          }
          slot = parentSlot
        }
      }
      // Besides the last main chain, keep the chain of the recorded leaf
      keepChain(leaf >= 0 ? leaf : undefined)
      const lastPromptSlot = lastPromptLeafUuid
        ? uuidToSlot.get(lastPromptLeafUuid)
        : undefined
      keepChain(lastPromptSlot)
      // Parse every line rather than a chain known to be incomplete
      if (phantomParent) {
        logEvent('tengu_transcript_phantom_parent', {
          total_offsets: offsets.length,
          walked_slots: kept.size,
        })
        kept = null
      }
    }
    const wanted = kept ?? new Set(offsets)
    for (const offset of metaOffsets) wanted.add(offset)
    forEachLine(
      (buf, start, length, fileOffset) => {
        if (resetOffsets.has(fileOffset)) onCompactBoundary()
        // Skip leading NUL bytes and drop lines that don't parse, so one
        // corrupt line doesn't fail the whole load
        let from = start
        const end = start + length
        while (from < end && buf[from] === 0) from++
        if (from === end) return
        let entry
        try {
          entry = jsonParse(buf.toString('utf8', from, end))
        } catch {
          return
        }
        if (entry) onEntry(entry)
      },
      fileOffset => wanted.has(fileOffset),
    )
  } finally {
    closeSync(fd)
  }
  return { lastAttributionOffset, lastAttributionLength }
}

/** Re-read the single attribution-snapshot line recorded by scanTranscriptChunks. */
function readAttributionSnapshotAt(
  filePath: string,
  offset: number,
  length: number,
): AttributionSnapshotMessage | null {
  if (offset < 0 || length <= 0) return null
  const fd = openSync(filePath, 'r')
  try {
    const buf = Buffer.allocUnsafe(length)
    readSync(fd, buf, 0, length, offset)
    try {
      return jsonParse(buf.toString('utf8'))
    } catch {
      return null
    }
  } finally {
    closeSync(fd)
  }
}

/**
 * Loads all messages, summaries, and file history snapshots from a transcript file.
 * Returns the messages, summaries, custom titles, tags, file history snapshots, and attribution snapshots.
 */
export async function loadTranscriptFile(
  filePath: string,
  opts?: { keepAllLeaves?: boolean },
): Promise<{
  messages: Map<UUID, TranscriptMessage>
  summaries: Map<UUID, string>
  customTitles: Map<UUID, string>
  aiTitles: Map<UUID, string>
  tags: Map<UUID, string>
  agentNames: Map<UUID, string>
  agentColors: Map<UUID, string>
  agentSettings: Map<UUID, string>
  prNumbers: Map<UUID, number>
  prUrls: Map<UUID, string>
  prRepositories: Map<UUID, string>
  bridgeSessionIds: Map<UUID, string>
  bridgeLastSeqs: Map<UUID, number>
  modes: Map<UUID, string>
  permissionModes: Map<UUID, PermissionMode>
  isolationLatches: Map<UUID, IsolationLatchKind>
  worktreeStates: Map<UUID, PersistedWorktreeSession | null>
  fileHistorySnapshots: Map<UUID, FileHistorySnapshotMessage>
  attributionSnapshots: Map<UUID, AttributionSnapshotMessage>
  contentReplacements: Map<UUID, ContentReplacementRecord[]>
  agentContentReplacements: Map<AgentId, ContentReplacementRecord[]>
  forkContextRefs: Map<AgentId, ForkContextRefEntry>
  contextCollapseCommits: ContextCollapseCommitEntry[]
  contextCollapseSnapshot: ContextCollapseSnapshotEntry | undefined
  leafUuids: Set<UUID>
}> {
  const messages = new Map<UUID, TranscriptMessage>()
  const summaries = new Map<UUID, string>()
  const customTitles = new Map<UUID, string>()
  const aiTitles = new Map<UUID, string>()
  const tags = new Map<UUID, string>()
  const agentNames = new Map<UUID, string>()
  const agentColors = new Map<UUID, string>()
  const agentSettings = new Map<UUID, string>()
  const prNumbers = new Map<UUID, number>()
  const prUrls = new Map<UUID, string>()
  const prRepositories = new Map<UUID, string>()
  const bridgeSessionIds = new Map<UUID, string>()
  const bridgeLastSeqs = new Map<UUID, number>()
  const modes = new Map<UUID, string>()
  const permissionModes = new Map<UUID, PermissionMode>()
  const isolationLatches = new Map<UUID, IsolationLatchKind>()
  const worktreeStates = new Map<UUID, PersistedWorktreeSession | null>()
  const fileHistorySnapshots = new Map<UUID, FileHistorySnapshotMessage>()
  const attributionSnapshots = new Map<UUID, AttributionSnapshotMessage>()
  const contentReplacements = new Map<UUID, ContentReplacementRecord[]>()
  const agentContentReplacements = new Map<
    AgentId,
    ContentReplacementRecord[]
  >()
  const forkContextRefs = new Map<AgentId, ForkContextRefEntry>()
  // Array, not Map — commit order matters (nested collapses).
  const contextCollapseCommits: ContextCollapseCommitEntry[] = []
  // Last-wins — later entries supersede.
  let contextCollapseSnapshot: ContextCollapseSnapshotEntry | undefined
  // uuid of the last non-sidechain message written (file order). Anchors
  // leafUuids below when there are several leaves.
  let lastMainUuid: UUID | undefined
  // leafUuid of the last last-prompt entry, and whether it was recorded as an
  // explicit resume point with no main-chain message written after it
  let lastPromptLeafUuid: UUID | undefined
  let explicitLeaf = false

  // Bridge map for legacy progress entries: progress_uuid → progress_parent_uuid.
  // PR #24099 removed progress from isTranscriptMessage, so old transcripts with
  // progress in the parentUuid chain would truncate at buildConversationChain
  // when messages.get(progressUuid) returns undefined. Since transcripts are
  // append-only (parents before children), we record each progress→parent link
  // as we see it, chain-resolving through consecutive progress entries, then
  // rewrite any subsequent message whose parentUuid lands in the bridge.
  const progressBridge = new Map<UUID, UUID | null>()

  const processEntry = (entry: Entry): void => {
    // Legacy progress check runs before the Entry-typed else-if chain —
    // progress is not in the Entry union, so checking it after TypeScript
    // has narrowed `entry` intersects to `never`.
    if (isLegacyProgressEntry(entry)) {
      // Chain-resolve through consecutive progress entries so a later
      // message pointing at the tail of a progress run bridges to the
      // nearest non-progress ancestor in one lookup.
      const parent = entry.parentUuid
      progressBridge.set(
        entry.uuid,
        parent && progressBridge.has(parent)
          ? (progressBridge.get(parent) ?? null)
          : parent,
      )
      return
    }
    if (isTranscriptMessage(entry)) {
      if (entry.parentUuid && progressBridge.has(entry.parentUuid)) {
        entry.parentUuid = progressBridge.get(entry.parentUuid) ?? null
      }
      // Repair unpaired surrogates in the loaded strings (an emoji cut in half)
      replaceLoneSurrogatesInPlace(entry)
      messages.set(entry.uuid, entry)
      if (!entry.isSidechain) {
        lastMainUuid = entry.uuid
        explicitLeaf = false
      }
      // Compact boundary: prior marble-origami-commit entries reference
      // messages that won't be in the post-boundary chain. Both load paths
      // stream pre-boundary entries through here, so discard them here.
      // Without this, getStats().collapsedSpans in /context overcounts
      // (projectView silently skips the stale commits but they're still in
      // the log).
      if (isCompactBoundaryMessage(entry)) {
        contextCollapseCommits.length = 0
        contextCollapseSnapshot = undefined
        lastPromptLeafUuid = undefined
        explicitLeaf = false
      }
    } else if (entry.type === 'summary' && entry.leafUuid) {
      summaries.set(entry.leafUuid, entry.summary)
    } else if (entry.type === 'last-prompt') {
      if (entry.leafUuid) {
        // A later non-explicit entry for the same leaf keeps it explicit
        explicitLeaf =
          entry.explicit === true ||
          (explicitLeaf && entry.leafUuid === lastPromptLeafUuid)
        lastPromptLeafUuid = entry.leafUuid
      }
    } else if (entry.type === 'custom-title' && entry.sessionId) {
      customTitles.set(entry.sessionId, entry.customTitle)
    } else if (entry.type === 'ai-title' && entry.sessionId) {
      aiTitles.set(entry.sessionId, entry.aiTitle)
    } else if (entry.type === 'tag' && entry.sessionId) {
      tags.set(entry.sessionId, entry.tag)
    } else if (entry.type === 'agent-name' && entry.sessionId) {
      agentNames.set(entry.sessionId, entry.agentName)
    } else if (entry.type === 'agent-color' && entry.sessionId) {
      agentColors.set(entry.sessionId, entry.agentColor)
    } else if (entry.type === 'agent-setting' && entry.sessionId) {
      agentSettings.set(entry.sessionId, entry.agentSetting)
    } else if (entry.type === 'mode' && entry.sessionId) {
      modes.set(entry.sessionId, entry.mode)
    } else if (entry.type === 'permission-mode' && entry.sessionId) {
      permissionModes.set(entry.sessionId, entry.permissionMode)
    } else if (entry.type === 'isolation-latch' && entry.sessionId) {
      isolationLatches.set(entry.sessionId, entry.side)
    } else if (entry.type === 'worktree-state' && entry.sessionId) {
      worktreeStates.set(entry.sessionId, entry.worktreeSession)
    } else if (entry.type === 'pr-link' && entry.sessionId) {
      prNumbers.set(entry.sessionId, entry.prNumber)
      prUrls.set(entry.sessionId, entry.prUrl)
      prRepositories.set(entry.sessionId, entry.prRepository)
    } else if (entry.type === 'bridge-session' && entry.sessionId) {
      bridgeSessionIds.set(entry.sessionId, entry.bridgeSessionId)
      bridgeLastSeqs.set(entry.sessionId, entry.lastSequenceNum)
    } else if (entry.type === 'file-history-snapshot') {
      fileHistorySnapshots.set(entry.messageId, entry)
    } else if (entry.type === 'attribution-snapshot') {
      attributionSnapshots.clear()
      attributionSnapshots.set(entry.messageId, entry)
    } else if (entry.type === 'content-replacement') {
      // Subagent decisions key by agentId (sidechain resume); main-thread
      // decisions key by sessionId (/resume).
      if (entry.agentId) {
        const existing = agentContentReplacements.get(entry.agentId) ?? []
        agentContentReplacements.set(entry.agentId, existing)
        existing.push(...entry.replacements)
      } else {
        const existing = contentReplacements.get(entry.sessionId) ?? []
        contentReplacements.set(entry.sessionId, existing)
        existing.push(...entry.replacements)
      }
    } else if (entry.type === 'fork-context-ref') {
      forkContextRefs.set(entry.agentId, entry)
    } else if (entry.type === 'marble-origami-commit') {
      contextCollapseCommits.push(entry)
    } else if (entry.type === 'marble-origami-snapshot') {
      contextCollapseSnapshot = entry
    }
  }

  try {
    // For large transcripts, avoid materializing megabytes of stale content.
    // scanTranscriptChunks indexes the lines first, then parses only the ones
    // the load needs and hands them to processEntry, so peak allocation is
    // one chunk plus the live state rather than the whole file. Attribution
    // snapshots are skipped at the fd level (only the last one's byte range is
    // remembered and re-read afterwards), and a non-preserved compact
    // boundary drops the message state accumulated before it. Session-scoped
    // metadata maps (agent-setting, mode, pr-link, etc.) are never reset, so
    // entries written before a boundary still populate them.
    if (!isEnvTruthy(process.env.CLAUDE_CODE_DISABLE_PRECOMPACT_SKIP)) {
      const { size } = await stat(filePath)
      if (size > SKIP_PRECOMPACT_THRESHOLD) {
        const scan = scanTranscriptChunks(
          filePath,
          size,
          processEntry,
          () => {
            messages.clear()
            fileHistorySnapshots.clear()
            progressBridge.clear()
          },
          opts?.keepAllLeaves ?? false,
        )
        const lastAttribution = readAttributionSnapshotAt(
          filePath,
          scan.lastAttributionOffset,
          scan.lastAttributionLength,
        )
        if (lastAttribution) {
          attributionSnapshots.set(lastAttribution.messageId, lastAttribution)
        }
        return computeLeavesAndResult(applyPreservedSegmentRelinks(messages))
      }
    }
    let buf: Buffer = await readFile(filePath)
    // For large buffers the dominant cost is parsing dead fork branches that
    // buildConversationChain would discard anyway. Skip when the caller needs
    // all leaves (loadAllLogsFromSessionFile for /insights picks the branch
    // with most user messages, not the latest).
    if (!opts?.keepAllLeaves && buf.length > SKIP_PRECOMPACT_THRESHOLD) {
      buf = walkChainBeforeParse(buf)
    }
    for (const entry of parseJSONL<Entry>(buf)) processEntry(entry)
  } catch (error) {
    // A missing or unreadable file loads as empty; other failures propagate.
    if (!isFsInaccessible(error)) {
      logError(error)
      throw error
    }
  }

  return computeLeavesAndResult(applyPreservedSegmentRelinks(messages))

  function computeLeavesAndResult(relinkedTail: UUID | undefined) {
    if (feature('HISTORY_SNIP')) applySnipRemovals(messages)

    // Compute leaf UUIDs once at load time
    // Only user/assistant messages should be considered as leaves for anchoring resume.
    // Other message types (system, attachment) are metadata or auxiliary and shouldn't
    // anchor a conversation chain.
    //
    // We use standard parent relationship for main chain detection, but also need to
    // handle cases where the last message is a system/metadata message.
    // For each conversation chain (identified by following parent links), the leaf
    // is the most recent user/assistant message.
    const leafUuids = new Set<UUID>()
    const explicitLeafValid =
      explicitLeaf &&
      lastPromptLeafUuid &&
      messages.has(lastPromptLeafUuid) &&
      !messages.get(lastPromptLeafUuid)?.isSidechain

    // With an explicit leaf, or without a preserved-segment relink, a single
    // starting message (the recorded leaf, else the last main-chain message)
    // gives the leaf to resume from, without visiting every dead fork.
    if (!opts?.keepAllLeaves && (!relinkedTail || explicitLeafValid)) {
      let start =
        lastPromptLeafUuid && messages.has(lastPromptLeafUuid)
          ? lastPromptLeafUuid
          : undefined
      // A recorded leaf that is not explicit gives way to the last message
      // when that message descends from it
      if (
        start &&
        !explicitLeaf &&
        lastMainUuid &&
        messages.has(lastMainUuid) &&
        lastMainUuid !== start
      ) {
        let ancestor: UUID | undefined = lastMainUuid
        const visited = new Set<UUID>()
        while (ancestor && !visited.has(ancestor)) {
          if (ancestor === start) {
            start = lastMainUuid
            break
          }
          visited.add(ancestor)
          ancestor = messages.get(ancestor)?.parentUuid ?? undefined
        }
      }
      if (!relinkedTail) start ??= lastMainUuid
      if (start && messages.has(start)) {
        const seen = new Set<UUID>()
        let current: TranscriptMessage | undefined = messages.get(start)
        while (current) {
          if (seen.has(current.uuid)) {
            logEvent('tengu_transcript_parent_cycle', {})
            break
          }
          seen.add(current.uuid)
          if (current.type === 'user' || current.type === 'assistant') {
            leafUuids.add(current.uuid)
            break
          }
          current = current.parentUuid
            ? messages.get(current.parentUuid)
            : undefined
        }
        if (leafUuids.size === 1) return buildResult(leafUuids)
      }
    }

    // Standard leaf computation using parent relationships
    const parentUuids = new Set<UUID>()
    // UUIDs with user/assistant children are mid-conversation nodes, not dead
    // ends
    const hasUserAssistantChild = new Set<UUID>()
    for (const msg of messages.values()) {
      if (msg.parentUuid !== null) {
        parentUuids.add(msg.parentUuid)
        if (msg.type === 'user' || msg.type === 'assistant') {
          hasUserAssistantChild.add(msg.parentUuid)
        }
      }
    }

    // Find all terminal messages (messages with no children)
    const terminalMessages: TranscriptMessage[] = []
    for (const msg of messages.values()) {
      if (!parentUuids.has(msg.uuid)) terminalMessages.push(msg)
    }

    let hasCycle = false

    // For each terminal message, walk back to find the nearest user/assistant ancestor.
    // Skip ancestors that already have user/assistant children - those are mid-conversation
    // nodes where the conversation continued (e.g., an assistant tool_use message whose
    // progress child is terminal, but whose tool_result child continues the conversation).
    for (const terminal of terminalMessages) {
      const seen = new Set<UUID>()
      let current: TranscriptMessage | undefined = terminal
      while (current) {
        if (seen.has(current.uuid)) {
          hasCycle = true
          break
        }
        seen.add(current.uuid)
        if (current.type === 'user' || current.type === 'assistant') {
          if (!hasUserAssistantChild.has(current.uuid)) {
            leafUuids.add(current.uuid)
          }
          break
        }
        current = current.parentUuid
          ? messages.get(current.parentUuid)
          : undefined
      }
    }

    if (hasCycle) {
      logEvent('tengu_transcript_parent_cycle', {})
    }

    // Several leaves: anchor on the recorded leaf when it is one of them, else
    // on the last-written main-chain message. Walk up from it to the first
    // user/assistant message and keep that as the only leaf, so a large
    // session doesn't resume onto a dead branch.
    if (!opts?.keepAllLeaves && leafUuids.size > 1) {
      const anchor =
        lastPromptLeafUuid && leafUuids.has(lastPromptLeafUuid)
          ? lastPromptLeafUuid
          : lastMainUuid
      if (!anchor || !messages.has(anchor)) return buildResult(leafUuids)
      const seen = new Set<UUID>()
      let current: TranscriptMessage | undefined = messages.get(anchor)
      while (current) {
        if (seen.has(current.uuid)) break
        seen.add(current.uuid)
        if (current.type === 'user' || current.type === 'assistant') {
          leafUuids.clear()
          leafUuids.add(current.uuid)
          break
        }
        current = current.parentUuid
          ? messages.get(current.parentUuid)
          : undefined
      }
    }

    return buildResult(leafUuids)
  }

  function buildResult(leafUuids: Set<UUID>) {
    return {
      messages,
      summaries,
      customTitles,
      aiTitles,
      tags,
      agentNames,
      agentColors,
      agentSettings,
      prNumbers,
      prUrls,
      prRepositories,
      bridgeSessionIds,
      bridgeLastSeqs,
      modes,
      permissionModes,
      isolationLatches,
      worktreeStates,
      fileHistorySnapshots,
      attributionSnapshots,
      contentReplacements,
      agentContentReplacements,
      forkContextRefs,
      contextCollapseCommits,
      contextCollapseSnapshot,
      leafUuids,
    }
  }
}
/**
 * Loads all messages, summaries, file history snapshots, and attribution snapshots from a specific session file.
 */
async function loadSessionFile(sessionId: UUID): Promise<{
  messages: Map<UUID, TranscriptMessage>
  summaries: Map<UUID, string>
  customTitles: Map<UUID, string>
  aiTitles: Map<UUID, string>
  tags: Map<UUID, string>
  agentNames: Map<UUID, string>
  agentColors: Map<UUID, string>
  agentSettings: Map<UUID, string>
  prNumbers: Map<UUID, number>
  prUrls: Map<UUID, string>
  prRepositories: Map<UUID, string>
  bridgeSessionIds: Map<UUID, string>
  bridgeLastSeqs: Map<UUID, number>
  modes: Map<UUID, string>
  permissionModes: Map<UUID, PermissionMode>
  isolationLatches: Map<UUID, IsolationLatchKind>
  worktreeStates: Map<UUID, PersistedWorktreeSession | null>
  fileHistorySnapshots: Map<UUID, FileHistorySnapshotMessage>
  attributionSnapshots: Map<UUID, AttributionSnapshotMessage>
  contentReplacements: Map<UUID, ContentReplacementRecord[]>
  contextCollapseCommits: ContextCollapseCommitEntry[]
  contextCollapseSnapshot: ContextCollapseSnapshotEntry | undefined
  leafUuids: Set<UUID>
  sessionFile: string
}> {
  const sessionFile = await resolveSessionFile(sessionId)
  const transcript = await loadTranscriptFile(sessionFile)
  return Object.assign(transcript, { sessionFile })
}

/**
 * Path of a session's transcript file. Under the session project directory when
 * one is set; otherwise the first candidate project directory for the original
 * cwd that has the file, falling back to the default project directory.
 */
async function resolveSessionFile(sessionId: UUID): Promise<string> {
  const sessionProjectDir = getSessionProjectDir()
  const originalCwd = getOriginalCwd()
  const fileName = `${sessionId}.jsonl`
  const defaultPath = join(
    sessionProjectDir ?? getProjectDir(originalCwd),
    fileName,
  )
  if (sessionProjectDir !== null) return defaultPath
  for (const projectDir of await listProjectDirCandidates(originalCwd)) {
    const candidate = join(projectDir, fileName)
    try {
      await stat(candidate)
      return candidate
    } catch {}
  }
  return defaultPath
}

/**
 * Gets message UUIDs for a specific session without loading all sessions.
 * Memoized to avoid re-reading the same session file multiple times.
 */
const getSessionMessages = memoize(
  async (sessionId: UUID): Promise<Set<UUID>> => {
    try {
      const { messages } = await loadSessionFile(sessionId)
      return new Set(messages.keys())
    } catch (error) {
      logError(error)
      return new Set<UUID>()
    }
  },
  (sessionId: UUID) => sessionId,
)

/**
 * Clear the memoized session messages cache.
 * Call after compaction when old message UUIDs are no longer valid.
 */
export function clearSessionMessagesCache(): void {
  getSessionMessages.cache.clear?.()
}

/**
 * Check if a message UUID exists in the session storage
 */
export async function doesMessageExistInSession(
  sessionId: UUID,
  messageUuid: UUID,
): Promise<boolean> {
  const messageSet = await getSessionMessages(sessionId)
  return messageSet.has(messageUuid)
}

export async function getLastSessionLog(
  sessionId: UUID,
): Promise<LogOption | null> {
  // Single read: load all session data at once instead of reading the file twice
  const {
    messages,
    summaries,
    customTitles,
    aiTitles,
    tags,
    agentNames,
    agentColors,
    agentSettings,
    prNumbers,
    prUrls,
    prRepositories,
    bridgeSessionIds,
    bridgeLastSeqs,
    modes,
    permissionModes,
    isolationLatches,
    worktreeStates,
    fileHistorySnapshots,
    attributionSnapshots,
    contentReplacements,
    contextCollapseCommits,
    contextCollapseSnapshot,
    leafUuids,
    sessionFile,
  } = await loadSessionFile(sessionId)
  if (messages.size === 0) return null
  // Prime getSessionMessages cache so recordTranscript (called after REPL
  // mount on --resume) skips a second full file load. -170~227ms on large sessions.
  // Guard: only prime if cache is empty. Mid-session callers (e.g. IssueFeedback)
  // may call getLastSessionLog on the current session — overwriting a live cache
  // with a stale disk snapshot would lose unflushed UUIDs and break dedup.
  if (!getSessionMessages.cache.has(sessionId)) {
    getSessionMessages.cache.set(
      sessionId,
      Promise.resolve(new Set(messages.keys())),
    )
  }

  // Find the most recent non-sidechain user / assistant message among the leaves
  const lastMessage = findLatestMessage(
    messages.values(),
    m =>
      leafUuids.has(m.uuid) &&
      !m.isSidechain &&
      (m.type === 'user' || m.type === 'assistant'),
  )
  if (!lastMessage) return null

  // Build the transcript chain from the last message
  const transcript = buildConversationChain(messages, lastMessage)

  const summary = summaries.get(lastMessage.uuid)
  const customTitle = customTitles.get(lastMessage.sessionId as UUID)
  const tag = tags.get(lastMessage.sessionId as UUID)
  const agentSetting = agentSettings.get(sessionId)
  const logOption = convertToLogOption(
    transcript,
    0,
    summary,
    customTitle,
    buildFileHistorySnapshotChain(fileHistorySnapshots, transcript),
    tag,
    sessionFile,
    buildAttributionSnapshotChain(attributionSnapshots, transcript),
    agentSetting,
    contentReplacements.get(sessionId) ?? [],
  )
  return {
    ...logOption,
    aiTitle: aiTitles.get(sessionId),
    agentName: agentNames.get(sessionId) ?? logOption.agentName,
    agentColor: agentColors.get(sessionId),
    mode: modes.get(sessionId) as LogOption['mode'],
    permissionMode: permissionModes.get(sessionId),
    isolationLatch: isolationLatches.get(sessionId),
    prNumber: prNumbers.get(sessionId),
    prUrl: prUrls.get(sessionId),
    prRepository: prRepositories.get(sessionId),
    bridgeSessionId: bridgeSessionIds.get(sessionId),
    bridgeLastSeq: bridgeLastSeqs.get(sessionId),
    worktreeSession: worktreeStates.get(sessionId),
    contextCollapseCommits: contextCollapseCommits.filter(
      e => e.sessionId === sessionId,
    ),
    contextCollapseSnapshot:
      contextCollapseSnapshot?.sessionId === sessionId
        ? contextCollapseSnapshot
        : undefined,
  }
}

/**
 * Loads the list of message logs
 * @param limit Optional limit on number of session files to load
 * @returns List of message logs sorted by date
 */
export async function loadMessageLogs(limit?: number): Promise<LogOption[]> {
  const sessionLogs = await fetchLogs(limit)
  // fetchLogs returns lite (stat-only) logs — enrich them to get metadata.
  // enrichLogs already filters out sidechains, empty sessions, etc.
  const { logs: enriched } = await enrichLogs(
    sessionLogs,
    0,
    sessionLogs.length,
  )

  // enrichLogs returns fresh unshared objects — mutate in place to avoid
  // re-spreading every 30-field LogOption just to renumber the index.
  const sorted = sortLogs(enriched)
  sorted.forEach((log, i) => {
    log.value = i
  })
  return sorted
}

/**
 * Loads message logs from all project directories.
 * @param limit Optional limit on number of session files to load per project (used when no index exists)
 * @returns List of message logs sorted by date
 */
export async function loadAllProjectsMessageLogs(
  limit?: number,
  options?: { skipIndex?: boolean; initialEnrichCount?: number },
): Promise<LogOption[]> {
  if (options?.skipIndex) {
    // Load all sessions with full message data (e.g. for /insights analysis)
    return loadAllProjectsMessageLogsFull(limit)
  }
  const result = await loadAllProjectsMessageLogsProgressive(
    limit,
    options?.initialEnrichCount ?? INITIAL_ENRICH_COUNT,
  )
  return result.logs
}

async function loadAllProjectsMessageLogsFull(
  limit?: number,
): Promise<LogOption[]> {
  const projectsDir = getProjectsDir()

  let dirents: Dirent[]
  try {
    dirents = await readdir(projectsDir, { withFileTypes: true })
  } catch {
    return []
  }

  const projectDirs = dirents
    .filter(dirent => dirent.isDirectory())
    .map(dirent => join(projectsDir, dirent.name))

  const logsPerProject = await Promise.all(
    projectDirs.map(projectDir => getLogsWithoutIndex(projectDir, limit)),
  )
  const allLogs = logsPerProject.flat()

  // Deduplicate — same session+leaf can appear in multiple project dirs.
  // This path creates one LogOption per leaf, so use sessionId+leafUuid key.
  const deduped = new Map<string, LogOption>()
  for (const log of allLogs) {
    const key = `${log.sessionId ?? ''}:${log.leafUuid ?? ''}`
    const existing = deduped.get(key)
    if (!existing || log.modified.getTime() > existing.modified.getTime()) {
      deduped.set(key, log)
    }
  }

  // deduped values are fresh from getLogsWithoutIndex — safe to mutate
  const sorted = sortLogs([...deduped.values()])
  sorted.forEach((log, i) => {
    log.value = i
  })
  return sorted
}

export async function loadAllProjectsMessageLogsProgressive(
  limit?: number,
  initialEnrichCount: number = INITIAL_ENRICH_COUNT,
): Promise<SessionLogResult> {
  const projectsDir = getProjectsDir()

  let dirents: Dirent[]
  try {
    dirents = await readdir(projectsDir, { withFileTypes: true })
  } catch {
    return { logs: [], allStatLogs: [], nextIndex: 0 }
  }

  const projectDirs = dirents
    .filter(dirent => dirent.isDirectory())
    .map(dirent => join(projectsDir, dirent.name))

  // Stat all project dirs in parallel
  const rawLogs = await Promise.all(
    projectDirs.map(projectDir => getSessionFilesLite(projectDir, limit)),
  )
  // Deduplicate — same session can appear in multiple project dirs
  const sorted = deduplicateLogsBySessionId(rawLogs.flat())

  const { logs, nextIndex } = await enrichLogs(sorted, 0, initialEnrichCount)

  // enrichLogs returns fresh unshared objects — safe to mutate in place
  logs.forEach((log, i) => {
    log.value = i
  })
  return { logs, allStatLogs: sorted, nextIndex }
}

/**
 * Loads message logs from all worktrees of the same git repository.
 * Falls back to loadMessageLogs if no worktrees provided.
 *
 * Uses pure filesystem metadata for fast loading.
 *
 * @param worktreePaths Array of worktree paths (from getWorktreePaths)
 * @param limit Optional limit on number of session files to load per project
 * @returns List of message logs sorted by date
 */
/**
 * Result of loading session logs with progressive enrichment support.
 */
export type SessionLogResult = {
  /** Enriched logs ready for display */
  logs: LogOption[]
  /** Full stat-only list for progressive loading (call enrichLogs to get more) */
  allStatLogs: LogOption[]
  /** Index into allStatLogs where progressive loading should continue from */
  nextIndex: number
}

export async function loadSameRepoMessageLogs(
  worktreePaths: string[],
  limit?: number,
  initialEnrichCount: number = INITIAL_ENRICH_COUNT,
): Promise<LogOption[]> {
  const result = await loadSameRepoMessageLogsProgressive(
    worktreePaths,
    limit,
    initialEnrichCount,
  )
  return result.logs
}

export async function loadSameRepoMessageLogsProgressive(
  worktreePaths: string[],
  limit?: number,
  initialEnrichCount: number = INITIAL_ENRICH_COUNT,
): Promise<SessionLogResult> {
  logForDebugging(
    `/resume: loading sessions for cwd=${getOriginalCwd()}, worktrees=[${worktreePaths.join(', ')}]`,
  )
  const allStatLogs = await getStatOnlyLogsForWorktrees(worktreePaths, limit)
  logForDebugging(`/resume: found ${allStatLogs.length} session files on disk`)

  const { logs, nextIndex } = await enrichLogs(
    allStatLogs,
    0,
    initialEnrichCount,
  )

  // enrichLogs returns fresh unshared objects — safe to mutate in place
  logs.forEach((log, i) => {
    log.value = i
  })
  return { logs, allStatLogs, nextIndex }
}

/**
 * Gets stat-only logs for worktree paths (no file reads).
 */
async function getStatOnlyLogsForWorktrees(
  worktreePaths: string[],
  limit?: number,
): Promise<LogOption[]> {
  const projectsDir = getProjectsDir()
  const originalCwd = getOriginalCwd()

  // Sessions recorded as aliases of the current directory, or of the innermost
  // worktree containing it
  const normalizeSeparators = (path: string) => {
    return path.replaceAll('\\', '/')
  }
  const normalizedCwd = normalizeSeparators(originalCwd)
  const containingWorktree = worktreePaths
    .filter(wt => {
      const normalized = normalizeSeparators(wt)
      return (
        normalizedCwd === normalized ||
        normalizedCwd.startsWith(normalized + '/')
      )
    })
    .sort((a, b) => b.length - a.length)[0]
  const aliasSources =
    containingWorktree && containingWorktree !== originalCwd
      ? [originalCwd, containingWorktree]
      : [originalCwd]
  const aliasDirs = uniq(
    (await Promise.all(aliasSources.map(readSessionAliases))).flat(),
  )
  const aliasLogs =
    aliasDirs.length > 0
      ? (
          await Promise.all(
            aliasDirs.map(dir => getSessionFilesLite(dir, limit)),
          )
        )
          .flat()
          .map(log => ({ ...log, isAlias: true }))
      : []

  if (worktreePaths.length <= 1) {
    const projectDir = getProjectDir(originalCwd)
    const logs = await getSessionFilesLite(projectDir, undefined, originalCwd)
    const recordedLogs =
      logs.length === 0 && NON_PLAIN_PATH_CHARS.test(originalCwd)
        ? await getLogsByRecordedProjectPath(originalCwd, projectDir, limit)
        : []
    if (aliasLogs.length > 0 || recordedLogs.length > 0) {
      return deduplicateLogsBySessionId([
        ...logs,
        ...recordedLogs,
        ...aliasLogs,
      ])
    }
    return logs
  }

  // On Windows, drive letter case can differ between git worktree list
  // output (e.g. C:/Users/...) and how paths were stored in project
  // directories (e.g. c:/Users/...). Use case-insensitive comparison.
  const caseInsensitive = process.platform === 'win32'

  // Sort worktree paths by sanitized prefix length (longest first) so
  // more specific matches take priority over shorter ones. Without this,
  // a short prefix like -code-myrepo could match -code-myrepo-worktree1
  // before the longer, more specific prefix gets a chance.
  const indexed = worktreePaths.map(wt => {
    const sanitized = sanitizePath(wt)
    return {
      path: wt,
      prefix: caseInsensitive ? sanitized.toLowerCase() : sanitized,
    }
  })
  indexed.sort((a, b) => b.prefix.length - a.prefix.length)

  const seenDirs = new Set<string>()

  let allDirents: Dirent[]
  try {
    allDirents = await readdir(projectsDir, { withFileTypes: true })
  } catch (e) {
    // Fall back to current project
    logForDebugging(
      `Failed to read projects dir ${projectsDir}, falling back to current project: ${e}`,
    )
    const projectDir = getProjectDir(getOriginalCwd())
    const logs = await getSessionFilesLite(projectDir, limit, getOriginalCwd())
    return aliasLogs.length > 0
      ? deduplicateLogsBySessionId(logs.concat(aliasLogs))
      : logs
  }

  // Match dirs first, then stat them in parallel
  const matched: { projectDir: string; wtPath: string }[] = []
  for (const dirent of allDirents) {
    if (!dirent.isDirectory()) continue
    const dirName = caseInsensitive ? dirent.name.toLowerCase() : dirent.name
    if (seenDirs.has(dirName)) continue

    for (const { path: wtPath, prefix } of indexed) {
      if (dirName === prefix || dirName.startsWith(prefix + '-')) {
        seenDirs.add(dirName)
        matched.push({ projectDir: join(projectsDir, dirent.name), wtPath })
        break
      }
    }
  }

  const allLogs = await Promise.all(
    matched.map(({ projectDir, wtPath }) =>
      getSessionFilesLite(projectDir, undefined, wtPath),
    ),
  )

  // Worktrees with no session of their own are also looked up by recorded path
  const countByWorktree = new Map<string, number>()
  for (let i = 0; i < matched.length; i++) {
    const wtPath = matched[i]!.wtPath
    countByWorktree.set(
      wtPath,
      (countByWorktree.get(wtPath) ?? 0) + allLogs[i]!.length,
    )
  }
  const emptyWorktrees = worktreePaths.filter(
    wt => NON_PLAIN_PATH_CHARS.test(wt) && (countByWorktree.get(wt) ?? 0) === 0,
  )
  const recordedLogs =
    emptyWorktrees.length > 0
      ? await Promise.all(
          emptyWorktrees.map(async wt => {
            let resolved = wt
            try {
              resolved = (await realpath(wt)).normalize('NFC')
            } catch {}
            return getLogsByRecordedProjectPath(
              resolved,
              getProjectDir(wt),
              limit,
              true,
            )
          }),
        )
      : []

  // Deduplicate by sessionId — the same session can appear in multiple
  // worktree project dirs. Keep the entry with the newest modified time.
  return deduplicateLogsBySessionId(
    allLogs.flat().concat(recordedLogs.flat(), aliasLogs),
  )
}

// A path with any character outside this set (underscore, dot, space,
// non-ASCII, ...) is also looked up by the projectPath sessions recorded
const NON_PLAIN_PATH_CHARS = /[^a-zA-Z0-9/\\:-]/

/**
 * Stat-only logs from every project dir other than `skipDir` whose newest
 * session records `projectPath` (or, with `includeSubdirs`, a path below it).
 */
async function getLogsByRecordedProjectPath(
  projectPath: string,
  skipDir: string,
  limit: number | undefined,
  includeSubdirs = false,
): Promise<LogOption[]> {
  const projectsDir = getProjectsDir()
  let dirents: Dirent[]
  try {
    dirents = await readdir(projectsDir, { withFileTypes: true })
  } catch {
    return []
  }

  const normalizeSeparators = (path: string) => {
    return path.replaceAll('\\', '/')
  }
  const target = normalizeSeparators(projectPath)

  const matches = await Promise.all(
    dirents.map(async dirent => {
      if (!dirent.isDirectory()) return null
      const dir = join(projectsDir, dirent.name)
      if (dir === skipDir) return null

      const sessionFiles = await getSessionFilesWithMtime(dir)
      const newest = [...sessionFiles.values()].sort(
        (a, b) => b.mtime - a.mtime,
      )[0]
      if (!newest) return null

      const buf = Buffer.allocUnsafe(LITE_READ_BUF_SIZE)
      try {
        const meta = await readLiteMetadata(newest.path, newest.size, buf)
        if (
          meta.projectPath &&
          (() => {
            const recorded = normalizeSeparators(meta.projectPath)
            return (
              recorded === target ||
              (includeSubdirs && recorded.startsWith(target + '/'))
            )
          })()
        ) {
          return { sessionFiles }
        }
      } catch {}
      return null
    }),
  )

  const logs: LogOption[] = []
  for (const match of matches) {
    if (!match) continue
    let entries = [...match.sessionFiles.entries()].sort(
      (a, b) => b[1].mtime - a[1].mtime,
    )
    if (limit && entries.length > limit) {
      entries = entries.slice(0, limit)
    }
    for (const [sessionId, fileInfo] of entries) {
      logs.push({
        date: new Date(fileInfo.mtime).toISOString(),
        messages: [],
        isLite: true,
        fullPath: fileInfo.path,
        value: 0,
        created: new Date(fileInfo.ctime),
        modified: new Date(fileInfo.mtime),
        firstPrompt: '',
        messageCount: 0,
        fileSize: fileInfo.size,
        isSidechain: false,
        sessionId,
        projectPath,
      })
    }
  }

  const sorted = sortLogs(logs)
  sorted.forEach((log, i) => {
    log.value = i
  })
  return sorted
}

/**
 * Retrieves the transcript for a specific agent by agentId.
 * Directly loads the agent-specific transcript file.
 * @param agentId The agent ID to search for
 * @returns The conversation chain and budget replacement records for the agent,
 *          or null if not found
 */
export async function getAgentTranscript(agentId: AgentId): Promise<{
  messages: Message[]
  contentReplacements: ContentReplacementRecord[]
} | null> {
  const agentFile = getAgentTranscriptPath(agentId)

  try {
    const { messages, agentContentReplacements, forkContextRefs } =
      await loadTranscriptFile(agentFile)

    // Find messages with matching agentId
    const agentMessages = Array.from(messages.values()).filter(
      msg => msg.agentId === agentId && msg.isSidechain,
    )

    if (agentMessages.length === 0) {
      return null
    }

    // Find the most recent leaf message with this agentId
    const parentUuids = new Set(agentMessages.map(msg => msg.parentUuid))
    const leafMessage = findLatestMessage(
      agentMessages,
      msg => !parentUuids.has(msg.uuid),
    )

    if (!leafMessage) {
      return null
    }

    // Build the conversation chain
    const transcript = buildConversationChain(messages, leafMessage)

    // Filter to only include messages with this agentId, as Message[]
    const ownMessages = transcript.filter(msg => msg.agentId === agentId)
    const agentTranscript = ownMessages.map(
      ({ isSidechain, parentUuid, ...msg }) => msg,
    )

    // A fork recorded its parent context as a reference; put it back in front
    const forkContextRef = forkContextRefs.get(agentId)
    const hydratedTranscript =
      forkContextRef === undefined
        ? agentTranscript
        : (await loadForkContextPrefix(forkContextRef)).concat(agentTranscript)
    return {
      messages: hydratedTranscript,
      contentReplacements: agentContentReplacements.get(agentId) ?? [],
    }
  } catch {
    return null
  }
}

/**
 * Extract agent IDs from progress messages in the conversation.
 * Agent/skill progress messages have type 'progress' with data.type
 * 'agent_progress' or 'skill_progress' and data.agentId.
 * This captures sync agents that emit progress messages during execution.
 */
export function extractAgentIdsFromMessages(messages: Message[]): string[] {
  const agentIds: string[] = []

  for (const message of messages) {
    if (
      message.type === 'progress' &&
      message.data &&
      typeof message.data === 'object' &&
      'type' in message.data &&
      (message.data.type === 'agent_progress' ||
        message.data.type === 'skill_progress') &&
      'agentId' in message.data &&
      typeof message.data.agentId === 'string'
    ) {
      agentIds.push(message.data.agentId)
    }
  }

  return uniq(agentIds)
}

/**
 * Load subagent transcripts for the given agent IDs
 */
export async function loadSubagentTranscripts(
  agentIds: string[],
): Promise<{ [agentId: string]: Message[] }> {
  const results = await Promise.all(
    agentIds.map(async agentId => {
      try {
        const result = await getAgentTranscript(asAgentId(agentId))
        if (result && result.messages.length > 0) {
          return { agentId, transcript: result.messages }
        }
        return null
      } catch {
        // Skip if transcript can't be loaded
        return null
      }
    }),
  )

  const transcripts: { [agentId: string]: Message[] } = {}
  for (const result of results) {
    if (result) {
      transcripts[result.agentId] = result.transcript
    }
  }
  return transcripts
}

export async function loadAllSubagentTranscriptsFromDisk(): Promise<{
  [agentId: string]: Message[]
}> {
  return loadSubagentTranscripts(await listSubagentIdsFromDisk())
}

// Attachment types kept out of the transcript for non-ant users.
const TRANSCRIPT_EXCLUDED_ATTACHMENT_TYPES = new Set<string>([])

// Exported so useLogMessages can sync-compute the last loggable uuid
// without awaiting recordTranscript's return value (race-free hint tracking).
export function isLoggableMessage(m: Message): boolean {
  if (m.type === 'progress') return false
  // hook_success attachments with no output carry nothing worth persisting.
  if (
    m.type === 'attachment' &&
    m.attachment.type === 'hook_success' &&
    !m.attachment.content &&
    !(m.attachment as HookSuccessAttachment).stdout?.trim() &&
    !(m.attachment as HookSuccessAttachment).stderr?.trim()
  ) {
    return false
  }
  if (
    m.type === 'attachment' &&
    getUserType() !== 'ant' &&
    TRANSCRIPT_EXCLUDED_ATTACHMENT_TYPES.has(m.attachment.type)
  ) {
    return false
  }
  return true
}

/**
 * Collect REPL tool_use ids from `messages` into `ids`. Pass a persistent Set
 * to accumulate incrementally (useLogMessages) instead of rescanning the full
 * session array on every render.
 */
export function collectReplIds(
  messages: readonly Message[],
  ids: Set<string> = new Set<string>(),
): Set<string> {
  for (const m of messages) {
    if (m.type === 'assistant' && Array.isArray(m.message.content)) {
      for (const b of m.message.content) {
        if (b.type === 'tool_use' && b.name === REPL_TOOL_NAME) {
          ids.add(b.id)
        }
      }
    }
  }
  return ids
}

/**
 * For external users, make REPL invisible in the persisted transcript: strip
 * REPL tool_use/tool_result pairs and promote isVirtual messages to real. On
 * --resume the model then sees a coherent native-tool-call history (assistant
 * called Bash, got result, called Read, got result) without the REPL wrapper.
 * Ant transcripts keep the wrapper so /share training data sees REPL usage.
 *
 * replIds is pre-collected from the FULL session array, not the slice being
 * transformed — recordTranscript receives incremental slices where the REPL
 * tool_use (earlier render) and its tool_result (later render, after async
 * execution) land in separate calls. A fresh per-call Set would miss the id
 * and leave an orphaned tool_result on disk.
 */
function transformMessagesForExternalTranscript(
  messages: Transcript,
  replIds: Set<string>,
): Transcript {
  return messages.flatMap(m => {
    if (m.type === 'assistant' && Array.isArray(m.message.content)) {
      const content = m.message.content
      const hasRepl = content.some(
        b => b.type === 'tool_use' && b.name === REPL_TOOL_NAME,
      )
      const filtered = hasRepl
        ? content.filter(
            b => !(b.type === 'tool_use' && b.name === REPL_TOOL_NAME),
          )
        : content
      if (filtered.length === 0) return []
      if (m.isVirtual) {
        const { isVirtual: _omit, ...rest } = m
        return [{ ...rest, message: { ...m.message, content: filtered } }]
      }
      if (filtered !== content) {
        return [{ ...m, message: { ...m.message, content: filtered } }]
      }
      return [m]
    }
    if (m.type === 'user' && Array.isArray(m.message.content)) {
      const content = m.message.content
      const hasRepl = content.some(
        b => b.type === 'tool_result' && replIds.has(b.tool_use_id),
      )
      const filtered = hasRepl
        ? content.filter(
            b => !(b.type === 'tool_result' && replIds.has(b.tool_use_id)),
          )
        : content
      if (filtered.length === 0) return []
      if (m.isVirtual) {
        const { isVirtual: _omit, ...rest } = m
        return [{ ...rest, message: { ...m.message, content: filtered } }]
      }
      if (filtered !== content) {
        return [{ ...m, message: { ...m.message, content: filtered } }]
      }
      return [m]
    }
    // string-content user, system, attachment
    if ('isVirtual' in m && m.isVirtual) {
      const { isVirtual: _omit, ...rest } = m
      return [rest]
    }
    return [m]
  }) as Transcript
}

export function cleanMessagesForLogging(
  messages: Message[],
  allMessages: readonly Message[] | Set<string> = messages,
): Transcript {
  const filtered = messages.filter(isLoggableMessage) as Transcript
  if (getUserType() === 'ant') return filtered
  // A Set is a pre-collected REPL id set (see collectReplIds)
  const replIds =
    allMessages instanceof Set ? allMessages : collectReplIds(allMessages)
  return transformMessagesForExternalTranscript(filtered, replIds)
}

/**
 * Gets a log by its index
 * @param index Index in the sorted list of logs (0-based)
 * @returns Log data or null if not found
 */
export async function getLogByIndex(index: number): Promise<LogOption | null> {
  const logs = await loadMessageLogs()
  return logs[index] || null
}

/**
 * Looks up unresolved tool uses in the transcript by tool_use_id.
 * Returns the assistant message containing the tool_use, or null if not found
 * or the tool call already has a tool_result.
 */
export async function findUnresolvedToolUse(
  toolUseId: string,
): Promise<AssistantMessage | null> {
  let transcriptPath: string | undefined
  try {
    transcriptPath = getTranscriptPath()
    const { messages } = await loadTranscriptFile(transcriptPath)

    let toolUseMessage = null

    // Find the tool use but make sure there's not also a result
    for (const message of messages.values()) {
      if (message.type === 'assistant') {
        const content = message.message.content
        if (Array.isArray(content)) {
          for (const block of content) {
            if (block.type === 'tool_use' && block.id === toolUseId) {
              toolUseMessage = message
              break
            }
          }
        }
      } else if (message.type === 'user') {
        const content = message.message.content
        if (Array.isArray(content)) {
          for (const block of content) {
            if (
              block.type === 'tool_result' &&
              block.tool_use_id === toolUseId
            ) {
              // Found tool result, bail out
              return null
            }
          }
        }
      }
    }

    if (!toolUseMessage) {
      logForDebugging(
        `findUnresolvedToolUse: tool_use ${toolUseId} not present in transcript ${transcriptPath} (${messages.size} messages)`,
        { level: 'warn' },
      )
    }
    return toolUseMessage
  } catch (e) {
    logForDebugging(
      `findUnresolvedToolUse: failed to read transcript${transcriptPath ? ` ${transcriptPath}` : ''} for tool_use ${toolUseId}: ${e}`,
      { level: 'warn' },
    )
    return null
  }
}

/**
 * Finds the most recent hook_deferred_tool marker in a transcript whose tool
 * call is still pending (no tool_result for it after the marker). Only the
 * last 1MB of the file is scanned — the marker is written at the very end of
 * the deferring session.
 */
export async function findDeferredToolMarkerInTranscript(
  transcriptPath: string,
): Promise<HookDeferredToolAttachment | null> {
  try {
    const { content, bytesRead, bytesTotal } = await tailFile(
      transcriptPath,
      1024 * 1024,
    )
    const lines = content.split('\n')
    // The first line is likely cut mid-entry when we didn't read the whole file
    if (bytesRead < bytesTotal) {
      lines.shift()
    }

    let marker: HookDeferredToolAttachment | null = null
    let markerLine = -1
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i]!.trim()
      if (!line.includes('"hook_deferred_tool"')) continue
      const entry = jsonParse(line)
      if (
        entry?.type === 'attachment' &&
        entry.attachment?.type === 'hook_deferred_tool'
      ) {
        marker = entry.attachment
        markerLine = i
        break
      }
    }
    if (!marker) {
      return null
    }

    // Already resolved if a tool_result for this tool call follows the marker
    const resultNeedle = `"tool_use_id":"${marker.toolUseID}"`
    for (let i = markerLine + 1; i < lines.length; i++) {
      if (lines[i]!.includes(resultNeedle)) {
        return null
      }
    }
    return marker
  } catch {
    return null
  }
}

/**
 * Gets all session JSONL files in a project directory with their stats.
 * Returns a map of sessionId → {path, mtime, ctime, size}.
 * Stats are batched via Promise.all to avoid serial syscalls in the hot loop.
 */
export async function getSessionFilesWithMtime(
  projectDir: string,
): Promise<
  Map<string, { path: string; mtime: number; ctime: number; size: number }>
> {
  const sessionFilesMap = new Map<
    string,
    { path: string; mtime: number; ctime: number; size: number }
  >()

  let dirents: Dirent[]
  try {
    dirents = await readdir(projectDir, { withFileTypes: true })
  } catch {
    // Directory doesn't exist - return empty map
    return sessionFilesMap
  }

  const candidates: Array<{ sessionId: string; filePath: string }> = []
  for (const dirent of dirents) {
    if (!dirent.isFile() || !dirent.name.endsWith('.jsonl')) continue
    const sessionId = validateUuid(basename(dirent.name, '.jsonl'))
    if (!sessionId) continue
    candidates.push({ sessionId, filePath: join(projectDir, dirent.name) })
  }

  await Promise.all(
    candidates.map(async ({ sessionId, filePath }) => {
      try {
        const st = await stat(filePath)
        sessionFilesMap.set(sessionId, {
          path: filePath,
          mtime: st.mtime.getTime(),
          ctime: st.birthtime.getTime(),
          size: st.size,
        })
      } catch {
        logForDebugging(`Failed to stat session file: ${filePath}`)
      }
    }),
  )

  return sessionFilesMap
}

/**
 * Number of sessions to enrich on the initial load of the resume picker.
 * Each enrichment reads up to 128 KB per file (head + tail), so 50 sessions
 * means ~6.4 MB of I/O — fast on any modern filesystem while giving users
 * a much better initial view than the previous default of 10.
 */
const INITIAL_ENRICH_COUNT = 50

type LiteMetadata = {
  firstPrompt: string
  gitBranch?: string
  isSidechain: boolean
  projectPath?: string
  teamName?: string
  sessionKind?: SessionKind
  isLoopSession?: boolean
  customTitle?: string
  aiTitle?: string
  summary?: string
  tag?: string
  agentSetting?: string
  entrypoint?: string
  prNumber?: number
  prUrl?: string
  prRepository?: string
}

/**
 * Loads all logs from a single session file with full message data.
 * Builds a LogOption for each leaf message in the file.
 */
export async function loadAllLogsFromSessionFile(
  sessionFile: string,
  projectPathOverride?: string,
): Promise<LogOption[]> {
  const {
    messages,
    summaries,
    customTitles,
    aiTitles,
    tags,
    agentNames,
    agentColors,
    agentSettings,
    prNumbers,
    prUrls,
    prRepositories,
    modes,
    permissionModes,
    isolationLatches,
    fileHistorySnapshots,
    attributionSnapshots,
    contentReplacements,
    leafUuids,
  } = await loadTranscriptFile(sessionFile, { keepAllLeaves: true })

  if (messages.size === 0) return []

  const leafMessages: TranscriptMessage[] = []
  for (const msg of messages.values()) {
    if (leafUuids.has(msg.uuid)) leafMessages.push(msg)
  }

  // Build the trailing-message index once (O(n)) for all leaves
  const childrenIndex = buildTrailingChildrenIndex(messages)
  const logs: LogOption[] = []

  for (const leafMessage of leafMessages) {
    const chain = buildConversationChain(messages, leafMessage, childrenIndex)
    if (chain.length === 0) continue

    const firstMessage = chain[0]!
    const sessionId = leafMessage.sessionId as UUID

    logs.push({
      date: leafMessage.timestamp,
      messages: removeExtraFields(chain),
      fullPath: sessionFile,
      value: 0,
      created: new Date(firstMessage.timestamp),
      modified: new Date(leafMessage.timestamp),
      firstPrompt: extractFirstPrompt(chain),
      messageCount: countVisibleMessages(chain),
      isSidechain: firstMessage.isSidechain ?? false,
      sessionId,
      leafUuid: leafMessage.uuid,
      summary: summaries.get(leafMessage.uuid),
      customTitle: customTitles.get(sessionId),
      aiTitle: aiTitles.get(sessionId),
      tag: tags.get(sessionId),
      agentName: agentNames.get(sessionId),
      agentColor: agentColors.get(sessionId),
      agentSetting: agentSettings.get(sessionId),
      mode: modes.get(sessionId) as LogOption['mode'],
      permissionMode: permissionModes.get(sessionId),
      isolationLatch: isolationLatches.get(sessionId),
      prNumber: prNumbers.get(sessionId),
      prUrl: prUrls.get(sessionId),
      prRepository: prRepositories.get(sessionId),
      gitBranch: leafMessage.gitBranch,
      projectPath: projectPathOverride ?? firstMessage.cwd,
      fileHistorySnapshots: buildFileHistorySnapshotChain(
        fileHistorySnapshots,
        chain,
      ),
      attributionSnapshots: buildAttributionSnapshotChain(
        attributionSnapshots,
        chain,
      ),
      contentReplacements: contentReplacements.get(sessionId) ?? [],
    })
  }

  return logs
}

/**
 * Gets logs by loading all session files fully, bypassing the session index.
 * Use this when you need full message data (e.g., for /insights analysis).

 */
async function getLogsWithoutIndex(
  projectDir: string,
  limit?: number,
): Promise<LogOption[]> {
  const sessionFilesMap = await getSessionFilesWithMtime(projectDir)
  if (sessionFilesMap.size === 0) return []

  // If limit specified, only load N most recent files by mtime
  let filesToProcess: Array<{ path: string; mtime: number }>
  if (limit && sessionFilesMap.size > limit) {
    filesToProcess = [...sessionFilesMap.values()]
      .sort((a, b) => b.mtime - a.mtime)
      .slice(0, limit)
  } else {
    filesToProcess = [...sessionFilesMap.values()]
  }

  const logs: LogOption[] = []
  for (const fileInfo of filesToProcess) {
    try {
      const fileLogOptions = await loadAllLogsFromSessionFile(fileInfo.path)
      logs.push(...fileLogOptions)
    } catch {
      logForDebugging(`Failed to load session file: ${fileInfo.path}`)
    }
  }

  return logs
}

/**
 * Reads the first and last ~64KB of a JSONL file and extracts lite metadata.
 *
 * Head (first 64KB): isSidechain, projectPath, teamName, firstPrompt.
 * Tail (last 64KB): customTitle, tag, PR link, latest gitBranch.
 *
 * Accepts a shared buffer to avoid per-file allocation overhead.
 */
async function readLiteMetadata(
  filePath: string,
  fileSize: number,
  buf: Buffer,
): Promise<LiteMetadata> {
  const { head, tail } = await readHeadAndTail(filePath, fileSize, buf)
  if (!head) return { firstPrompt: '', isSidechain: false }

  // Extract stable metadata from the first line via string search.
  // Works even when the first line is truncated (>64KB message).
  const isSidechain =
    head.includes('"isSidechain":true') || head.includes('"isSidechain": true')
  const projectPath = extractJsonStringField(head, 'cwd')
  const teamName = extractJsonStringField(head, 'teamName')
  // Only the spawner-set kinds; anything else is treated as a normal session.
  // Read from the first message line: a forked session's head can carry the
  // source session's kind on non-message entries.
  const firstMessageLine =
    head.split('\n').find(line => line.includes('"parentUuid":')) ?? head
  const rawSessionKind = extractJsonStringField(firstMessageLine, 'sessionKind')
  const sessionKind =
    rawSessionKind === 'bg' ||
    rawSessionKind === 'daemon' ||
    rawSessionKind === 'daemon-worker'
      ? rawSessionKind
      : undefined
  const agentSetting = extractJsonStringField(head, 'agentSetting')
  const entrypoint =
    extractJsonStringField(head, 'entrypoint') ??
    extractLastJsonStringField(tail, 'entrypoint')
  // Sessions started via /loop are hidden from /resume (see enrichLog)
  const isLoopSession = head.includes('<command-name>/loop</command-name>')

  // Prefer the last-prompt tail entry — captured by extractFirstPrompt at
  // write time (filtered, authoritative) and shows what the user was most
  // recently doing. Head scan is the fallback for sessions written before
  // last-prompt entries existed. Raw string scrapes of head are last resort
  // and catch array-format content blocks (VS Code <ide_selection> metadata).
  const firstPrompt =
    extractLastJsonStringField(tail, 'lastPrompt') ||
    extractFirstPromptFromChunk(head) ||
    extractJsonStringFieldPrefix(head, 'content', 200) ||
    extractJsonStringFieldPrefix(head, 'text', 200) ||
    ''

  // Extract tail metadata via string search (last occurrence wins).
  // User titles (customTitle field, from custom-title entries) and AI titles
  // (aiTitle field, from ai-title entries) are kept apart; the distinct field
  // names mean extractLastJsonStringField naturally disambiguates.
  const customTitle =
    extractLastJsonStringField(tail, 'customTitle') ??
    extractLastJsonStringField(head, 'customTitle')
  const aiTitle =
    extractLastJsonStringField(tail, 'aiTitle') ??
    extractLastJsonStringField(head, 'aiTitle')
  const summary = extractLastJsonStringFieldOfType(tail, 'summary', 'summary')
  const tag = extractLastJsonStringField(tail, 'tag')
  const gitBranch =
    extractLastJsonStringField(tail, 'gitBranch') ??
    extractJsonStringField(head, 'gitBranch')

  // PR link fields — prNumber is a number not a string, so try both
  const prUrl = extractLastJsonStringField(tail, 'prUrl')
  const prRepository = extractLastJsonStringField(tail, 'prRepository')
  let prNumber: number | undefined
  const prNumStr = extractLastJsonStringField(tail, 'prNumber')
  if (prNumStr) {
    prNumber = parseInt(prNumStr, 10) || undefined
  }
  if (!prNumber) {
    const prNumMatch = tail.lastIndexOf('"prNumber":')
    if (prNumMatch >= 0) {
      const afterColon = tail.slice(prNumMatch + 11, prNumMatch + 25)
      const num = parseInt(afterColon.trim(), 10)
      if (num > 0) prNumber = num
    }
  }

  return {
    firstPrompt,
    gitBranch,
    isSidechain,
    projectPath,
    teamName,
    sessionKind,
    isLoopSession,
    customTitle,
    aiTitle,
    summary,
    tag,
    agentSetting,
    entrypoint,
    prNumber,
    prUrl,
    prRepository,
  }
}

/**
 * Scans a chunk of text for the first meaningful user prompt.
 */
function extractFirstPromptFromChunk(chunk: string): string {
  let start = 0
  let hasTickMessages = false
  let firstCommandFallback = ''
  while (start < chunk.length) {
    const newlineIdx = chunk.indexOf('\n', start)
    const line =
      newlineIdx >= 0 ? chunk.slice(start, newlineIdx) : chunk.slice(start)
    start = newlineIdx >= 0 ? newlineIdx + 1 : chunk.length

    if (!line.includes('"type":"user"') && !line.includes('"type": "user"')) {
      continue
    }
    if (line.includes('"tool_result"')) continue
    if (line.includes('"isMeta":true') || line.includes('"isMeta": true'))
      continue

    try {
      const entry = jsonParse(line) as Record<string, unknown>
      if (entry.type !== 'user') continue

      const message = entry.message as Record<string, unknown> | undefined
      if (!message) continue

      const content = message.content
      // Collect all text values from the message content. For array content
      // (common in VS Code where IDE metadata tags come before the user's
      // actual prompt), iterate all text blocks so we don't miss the real
      // prompt hidden behind <ide_selection>/<ide_opened_file> blocks.
      const texts: string[] = []
      if (typeof content === 'string') {
        texts.push(content)
      } else if (Array.isArray(content)) {
        for (const block of content) {
          const b = block as Record<string, unknown>
          if (b.type === 'text' && typeof b.text === 'string') {
            texts.push(b.text as string)
          }
        }
      }

      for (const text of texts) {
        if (!text) continue

        let result = text.replaceAll('\n', ' ').trim()

        // Skip command messages (slash commands) but remember the first one
        // as a fallback title. Matches skip logic in
        // getFirstMeaningfulUserMessageTextContent, but instead of discarding
        // command messages entirely, we format them cleanly (e.g. "/clear")
        // so the session still appears in the resume picker.
        const commandNameTag = extractTag(result, COMMAND_NAME_TAG)
        if (commandNameTag) {
          const name = commandNameTag.replace(/^\//, '')
          const commandArgs = extractTag(result, 'command-args')?.trim() || ''
          if (builtInCommandNames().has(name) || !commandArgs) {
            if (!firstCommandFallback) {
              firstCommandFallback = commandNameTag
            }
            continue
          }
          // Custom command with meaningful args — use clean display
          return commandArgs
            ? `${commandNameTag} ${commandArgs}`
            : commandNameTag
        }

        // Format bash input with ! prefix before the generic XML skip
        const bashInput = extractTag(result, 'bash-input')
        if (bashInput) return `! ${bashInput}`

        if (SKIP_FIRST_PROMPT_PATTERN.test(result)) {
          if (result.startsWith(`<${TICK_TAG}>`)) hasTickMessages = true
          continue
        }
        if (result.length > 200) {
          result = result.slice(0, 200).trim() + '…'
        }
        return result
      }
    } catch {
      continue
    }
  }
  // Session started with a slash command but had no subsequent real message —
  // use the clean command name so the session still appears in the resume picker
  if (firstCommandFallback) return firstCommandFallback
  // Proactive sessions have only tick messages — give them a synthetic prompt
  // so they're not filtered out by enrichLogs
  if (hasTickMessages) return 'Proactive session'
  return ''
}

/**
 * Scan `text` backwards line by line for the last JSONL entry of the given
 * type and return its `key` string field (only lines of that type count).
 */
function extractLastJsonStringFieldOfType(
  text: string,
  type: string,
  key: string,
): string | undefined {
  const typeMarker = `"type":"${type}"`
  const keyMarker = `"${key}":`
  let end = text.length
  while (end > 0) {
    const nl = text.lastIndexOf('\n', end - 1)
    const line = text.slice(nl + 1, end)
    end = nl
    if (line.includes(typeMarker) && line.includes(keyMarker)) {
      const value = extractJsonStringField(line, key)
      if (value !== undefined) return value
    }
    if (nl < 0) break
  }
  return undefined
}

/**
 * Like extractJsonStringField but returns the first `maxLen` characters of the
 * value even when the closing quote is missing (truncated buffer). Newline
 * escapes are replaced with spaces and the result is trimmed.
 */
function extractJsonStringFieldPrefix(
  text: string,
  key: string,
  maxLen: number,
): string {
  const patterns = [`"${key}":"`, `"${key}": "`]
  for (const pattern of patterns) {
    const idx = text.indexOf(pattern)
    if (idx < 0) continue

    const valueStart = idx + pattern.length
    // Grab up to maxLen characters from the value, stopping at closing quote
    let i = valueStart
    let collected = 0
    while (i < text.length && collected < maxLen) {
      if (text[i] === '\\') {
        i += 2 // skip escaped char
        collected++
        continue
      }
      if (text[i] === '"') break
      i++
      collected++
    }
    const raw = text.slice(valueStart, i)
    return raw.replaceAll('\\n', ' ').replaceAll('\\t', ' ').trim()
  }
  return ''
}

/**
 * Deduplicates logs by sessionId, keeping the entry with the newest
 * modified time. Returns sorted logs with sequential value indices.
 */
function deduplicateLogsBySessionId(logs: LogOption[]): LogOption[] {
  const deduped = new Map<string, LogOption>()
  for (const log of logs) {
    if (!log.sessionId) continue
    const existing = deduped.get(log.sessionId)
    if (!existing || log.modified.getTime() > existing.modified.getTime()) {
      deduped.set(log.sessionId, log)
    }
  }
  return sortLogs([...deduped.values()]).map((log, i) => ({
    ...log,
    value: i,
  }))
}

/**
 * Returns lite LogOption[] from pure filesystem metadata (stat only).
 * No file reads — instant. Call `enrichLogs` to enrich
 * visible sessions with firstPrompt, gitBranch, customTitle, etc.
 */
export async function getSessionFilesLite(
  projectDir: string,
  limit?: number,
  projectPath?: string,
): Promise<LogOption[]> {
  const sessionFilesMap = await getSessionFilesWithMtime(projectDir)

  // Sort by mtime descending and apply limit
  let entries = [...sessionFilesMap.entries()].sort(
    (a, b) => b[1].mtime - a[1].mtime,
  )
  if (limit && entries.length > limit) {
    entries = entries.slice(0, limit)
  }

  const logs: LogOption[] = []

  for (const [sessionId, fileInfo] of entries) {
    logs.push({
      date: new Date(fileInfo.mtime).toISOString(),
      messages: [],
      isLite: true,
      fullPath: fileInfo.path,
      value: 0,
      created: new Date(fileInfo.ctime),
      modified: new Date(fileInfo.mtime),
      firstPrompt: '',
      messageCount: 0,
      fileSize: fileInfo.size,
      isSidechain: false,
      sessionId,
      projectPath,
    })
  }

  // logs are freshly pushed above — safe to mutate in place
  const sorted = sortLogs(logs)
  sorted.forEach((log, i) => {
    log.value = i
  })
  return sorted
}

// Entrypoints of -p / SDK sessions. Interactive /resume filters these
// sessions out; when the current process itself is one of them (e.g.
// claude --continue -p), they stay listed.
const SDK_ENTRYPOINTS = new Set(['sdk-cli', 'sdk-ts', 'sdk-py'])

/**
 * Enriches a lite log with metadata from its JSONL file.
 * Returns the enriched log, or null if the log has no meaningful content
 * (no firstPrompt, no customTitle or aiTitle — e.g., metadata-only session
 * files).
 */
async function enrichLog(
  log: LogOption,
  readBuf: Buffer,
): Promise<LogOption | null> {
  if (!log.isLite || !log.fullPath) return log

  const meta = await readLiteMetadata(log.fullPath, log.fileSize ?? 0, readBuf)

  const enriched: LogOption = {
    ...log,
    isLite: false,
    firstPrompt: meta.firstPrompt,
    gitBranch: meta.gitBranch,
    isSidechain: meta.isSidechain,
    teamName: meta.teamName,
    sessionKind: meta.sessionKind,
    customTitle: meta.customTitle,
    aiTitle: meta.aiTitle,
    summary: meta.summary,
    tag: meta.tag,
    agentSetting: meta.agentSetting,
    prNumber: meta.prNumber,
    prUrl: meta.prUrl,
    prRepository: meta.prRepository,
    projectPath: meta.projectPath ?? log.projectPath,
  }

  // Provide a fallback title for sessions where we couldn't extract the first
  // prompt (e.g., large first messages that exceed the 16KB read buffer).
  // Previously these sessions were silently dropped, making them inaccessible
  // via /resume after crashes or large-context sessions.
  if (!enriched.firstPrompt && !enriched.customTitle && !enriched.aiTitle) {
    enriched.firstPrompt = '(session)'
  }
  // Filter: skip sidechains, agent sessions, daemon, SDK and /loop sessions
  if (enriched.isSidechain) {
    logForDebugging(
      `Session ${log.sessionId} filtered from /resume: isSidechain=true`,
    )
    return null
  }
  if (enriched.teamName) {
    logForDebugging(
      `Session ${log.sessionId} filtered from /resume: teamName=${enriched.teamName}`,
    )
    return null
  }
  if (
    enriched.sessionKind === 'daemon' ||
    enriched.sessionKind === 'daemon-worker'
  ) {
    logForDebugging(
      `Session ${log.sessionId} filtered from /resume: sessionKind=${enriched.sessionKind}`,
    )
    return null
  }
  // SDK and /loop sessions are kept when the current process is SDK / -p.
  const isSdkProcess = SDK_ENTRYPOINTS.has(getEntrypoint() ?? '')
  if (!isSdkProcess && SDK_ENTRYPOINTS.has(meta.entrypoint ?? '')) {
    logForDebugging(
      `Session ${log.sessionId} filtered from /resume: entrypoint=${meta.entrypoint}`,
    )
    return null
  }
  if (!isSdkProcess && meta.isLoopSession) {
    logForDebugging(
      `Session ${log.sessionId} filtered from /resume: /loop session`,
    )
    return null
  }

  return enriched
}

/**
 * Enriches enough lite logs from `allLogs` (starting at `startIndex`) to
 * produce `count` valid results. Returns the valid enriched logs and the
 * index where scanning stopped (for progressive loading to continue from).
 */
export async function enrichLogs(
  allLogs: LogOption[],
  startIndex: number,
  count: number,
): Promise<{ logs: LogOption[]; nextIndex: number }> {
  const result: LogOption[] = []
  const readBuf = Buffer.alloc(LITE_READ_BUF_SIZE)
  let i = startIndex

  while (i < allLogs.length && result.length < count) {
    const log = allLogs[i]!
    i++

    const enriched = await enrichLog(log, readBuf)
    if (enriched) {
      result.push(enriched)
    }
  }

  const scanned = i - startIndex
  const filtered = scanned - result.length
  if (filtered > 0) {
    logForDebugging(
      `/resume: enriched ${scanned} sessions, ${filtered} filtered out, ${result.length} visible (${allLogs.length - i} remaining on disk)`,
    )
  }

  return { logs: result, nextIndex: i }
}
