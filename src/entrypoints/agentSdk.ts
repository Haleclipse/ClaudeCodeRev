/**
 * Public entry of the Agent SDK: query(), startup(), the session helpers and
 * the V2 session API.
 */

import type {
  ForkSessionResult,
  Options,
  ResolvedSettings,
  ResolveSettingsOptions,
  SDKResultMessage,
  SDKSessionOptions,
  SDKUserMessage,
  SessionKey,
  SessionStore,
  SessionStoreEntry,
} from '@anthropic-ai/claude-agent-sdk'
import { execFile } from 'child_process'
import { randomUUID } from 'crypto'
import { createReadStream, realpathSync } from 'fs'
import {
  copyFile,
  mkdir,
  readdir,
  readFile,
  rm,
  writeFile,
} from 'fs/promises'
import { createRequire } from 'module'
import { homedir, tmpdir } from 'os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'path'
import { createInterface } from 'readline'
import { fileURLToPath } from 'url'
import { context, propagation } from '@opentelemetry/api'
import { createAbortController } from '../utils/abortController.js'
import { ProcessTransport } from '../transport/ProcessTransport.js'
import { resolveNativeBinary } from '../transport/nativeBinary.js'
import { Query } from '../core/Query.js'
import {
  MAX_PENDING_BYTES,
  MAX_PENDING_ENTRIES,
  TranscriptMirrorBatcher,
} from '../core/TranscriptMirrorBatcher.js'
import { createSession, resumeSession } from '../core/Session.js'
import { jsonParse, jsonStringify } from '../utils/slowOperations.js'
import {
  getSessionMessagesFromEntries,
  getSessionMessagesImpl,
} from '../utils/getSessionMessagesImpl.js'
import {
  listSessionsImpl,
  parseSessionInfoFromLite,
} from '../utils/listSessionsImpl.js'
import { getSessionInfoImpl } from '../utils/getSessionInfoImpl.js'
import {
  deleteSessionImpl,
  renameSessionImpl,
  tagSessionImpl,
} from '../utils/sessionMutationsImpl.js'
import {
  forkSessionEntries,
  forkSessionImpl,
} from '../utils/forkSessionImpl.js'
import {
  getSubagentMessagesImpl,
  listSubagentsImpl,
  subagentBufferToMessages,
} from '../utils/subagentSessionImpl.js'
import { isRunningWithBun } from '../utils/bundledMode.js'
import { logForDebugging } from '../utils/debug.js'
import { getErrnoCode, isENOENT, toError } from '../utils/errors.js'
import { recursivelySanitizeUnicode } from '../utils/sanitization.js'
import {
  CREDENTIALS_SERVICE_SUFFIX,
  getMacOsKeychainStorageServiceName,
  getUsername,
} from '../utils/secureStorage/macOsKeychainHelpers.js'
import {
  LITE_READ_BUF_SIZE,
  resolveSessionFilePath,
  sanitizePath,
  validateUuid,
  writeJsonlEntries,
} from '../utils/sessionStoragePortable.js'
import { summaryEntryToInfo } from '../utils/sessionSummary.js'
import { sleep, withTimeout } from '../utils/sleep.js'

export { createSdkMcpServer, tool } from './sdk/createSdkMcpServer.js'
export {
  AbortError,
  EXIT_REASONS,
  HOOK_EVENTS,
  SYSTEM_PROMPT_DYNAMIC_BOUNDARY,
} from './agentSdkTypes.js'
export { InMemorySessionStore } from '../utils/inMemorySessionStore.js'
export { foldSessionSummary } from '../utils/sessionSummary.js'
export {
  DirectConnectError,
  DirectConnectTransport,
  parseDirectConnectUrl,
} from '../core/DirectConnectTransport.js'

import {
  filterEscalatingDefaultMode,
  resolveSettings as resolveSettingsImpl,
} from './sdk/resolveSettings.js'

export { filterEscalatingDefaultMode }

/** The settings a query() with these options would resolve to. */
export async function resolveSettings(
  options?: ResolveSettingsOptions,
): Promise<ResolvedSettings> {
  return resolveSettingsImpl(options)
}

async function copyIfExists(from: string, to: string): Promise<void> {
  try {
    await copyFile(from, to)
  } catch (error) {
    if (!isENOENT(error)) throw error
  }
}

/** Write credentials without the refresh token, readable by the owner only */
async function writeCredentials(
  credentials: string | undefined,
  path: string,
): Promise<void> {
  if (!credentials) return
  let content = credentials
  try {
    const parsed = jsonParse(credentials)
    if (parsed?.claudeAiOauth?.refreshToken) {
      delete parsed.claudeAiOauth.refreshToken
      content = jsonStringify(parsed)
    }
  } catch {}
  await writeFile(path, content, { mode: 0o600 })
}

/** Claude Code credentials from the macOS keychain */
function readKeychainCredentials(): Promise<string | undefined> {
  const serviceName = getMacOsKeychainStorageServiceName(
    CREDENTIALS_SERVICE_SUFFIX,
  )
  return new Promise(resolvePromise => {
    execFile(
      'security',
      ['find-generic-password', '-a', getUsername(), '-w', '-s', serviceName],
      { encoding: 'utf-8', timeout: 5000 },
      (error, stdout) =>
        resolvePromise(error ? undefined : stdout.trim() || undefined),
    )
  })
}

/**
 * Write a SessionStore session into a temporary CLAUDE_CONFIG_DIR for the
 * subprocess to resume from. Returns that directory, or undefined when the
 * store has nothing to resume.
 */
async function materializeStoreSession(
  store: SessionStore,
  sessionId: string,
  cwd: string,
  env: Record<string, string | undefined> | undefined,
  loadTimeoutMs = 60000,
): Promise<string | undefined> {
  if (!validateUuid(sessionId)) return undefined
  const projectKey = getProjectKey(cwd)
  const entries = await withTimeout(
    store.load({ projectKey, sessionId }),
    loadTimeoutMs,
    `SessionStore.load() timed out after ${loadTimeoutMs}ms for session ${sessionId}`,
  )
  if (!entries || entries.length === 0) return undefined

  const configDir = join(tmpdir(), `claude-resume-${randomUUID()}`)
  try {
    const projectDir = join(configDir, 'projects', projectKey)
    await mkdir(projectDir, { recursive: true })
    const transcriptPath = join(projectDir, `${sessionId}.jsonl`)
    await writeJsonlEntries(transcriptPath, entries)

    const userConfigDir =
      env?.CLAUDE_CONFIG_DIR ?? process.env.CLAUDE_CONFIG_DIR
    const credentialsDir = userConfigDir ?? join(homedir(), '.claude')
    let credentials: string | undefined
    try {
      credentials = await readFile(
        join(credentialsDir, '.credentials.json'),
        'utf-8',
      )
    } catch (error) {
      if (!isENOENT(error)) throw error
    }
    // Default config dir without an explicit token: the keychain wins
    if (
      !userConfigDir &&
      !(env ?? process.env).ANTHROPIC_API_KEY &&
      !(env ?? process.env).CLAUDE_CODE_OAUTH_TOKEN
    ) {
      credentials = (await readKeychainCredentials()) ?? credentials
    }
    await writeCredentials(credentials, join(configDir, '.credentials.json'))
    await copyIfExists(
      join(userConfigDir ?? homedir(), '.claude.json'),
      join(configDir, '.claude.json'),
    )

    if (store.listSubkeys) {
      const sessionDir = join(projectDir, sessionId)
      const subkeys = await withTimeout(
        store.listSubkeys({ projectKey, sessionId }),
        loadTimeoutMs,
        `SessionStore.listSubkeys() timed out after ${loadTimeoutMs}ms for session ${sessionId}`,
      )
      for (const subpath of subkeys) {
        const subpathFile = resolve(sessionDir, subpath + '.jsonl')
        // Subkeys come from the store: never write outside the session dir
        if (
          !subpath ||
          isAbsolute(subpath) ||
          subpath.split(/[\\/]/).includes('..') ||
          !subpathFile.startsWith(sessionDir + sep)
        ) {
          logForDebugging(
            `[SessionStore] skipping unsafe subpath from listSubkeys: ${subpath}`,
            { level: 'warn' },
          )
          continue
        }
        const subEntries = await withTimeout(
          store.load({ projectKey, sessionId, subpath }),
          loadTimeoutMs,
          `SessionStore.load() timed out after ${loadTimeoutMs}ms for session ${sessionId} subpath ${subpath}`,
        )
        if (!subEntries || subEntries.length === 0) continue
        const metadataEntries: SessionStoreEntry[] = []
        const transcriptEntries: SessionStoreEntry[] = []
        for (const entry of subEntries) {
          if (isAgentMetadataEntry(entry)) metadataEntries.push(entry)
          else transcriptEntries.push(entry)
        }
        if (transcriptEntries.length > 0) {
          await mkdir(dirname(subpathFile), { recursive: true })
          await writeJsonlEntries(subpathFile, transcriptEntries)
        }
        if (metadataEntries.length > 0) {
          const latest = metadataEntries.at(-1)!
          const metadataPath = resolve(sessionDir, subpath + '.meta.json')
          await mkdir(dirname(metadataPath), { recursive: true })
          const { type, ...metadata } = latest
          await writeFile(metadataPath, jsonStringify(metadata), {
            mode: 0o600,
          })
        }
      }
    }
    return configDir
  } catch (error) {
    await removeDirWithRetry(configDir)
    throw error
  }
}

/** Build the transport and Query for a set of SDK options */
function buildQuery(
  options: any,
  isSingleUserTurn: boolean,
  configDirOverride?: string,
  deferSpawn?: boolean,
) {
  const {
    systemPrompt,
    settings,
    managedSettings,
    settingSources,
    sandbox,
    ...rest
  } = options ?? {}
  let customSystemPrompt: string | string[] | undefined
  let appendSystemPrompt: string | undefined
  let excludeDynamicSections: boolean | undefined
  // No system prompt means an empty one, not the Claude Code default
  if (systemPrompt === undefined) customSystemPrompt = ''
  else if (typeof systemPrompt === 'string') customSystemPrompt = systemPrompt
  else if (Array.isArray(systemPrompt)) customSystemPrompt = systemPrompt
  else if (systemPrompt.type === 'preset') {
    appendSystemPrompt = systemPrompt.append
    excludeDynamicSections = systemPrompt.excludeDynamicSections
  }

  let pathToClaudeCodeExecutable = rest.pathToClaudeCodeExecutable
  if (!pathToClaudeCodeExecutable) {
    const sourcePath = fileURLToPath(import.meta.url)
    const moduleRequire = createRequire(sourcePath)
    const nativeBinary = resolveNativeBinary(specifier =>
      moduleRequire.resolve(specifier),
    )
    if (nativeBinary) pathToClaudeCodeExecutable = nativeBinary
    else {
      try {
        pathToClaudeCodeExecutable = moduleRequire.resolve('./cli.js')
      } catch {
        throw new Error(
          `Native CLI binary for ${process.platform}-${process.arch} not found. Reinstall @anthropic-ai/claude-agent-sdk without --omit=optional, or set options.pathToClaudeCodeExecutable.`,
        )
      }
    }
  }

  process.env.CLAUDE_AGENT_SDK_VERSION =
    process.env.CLAUDE_AGENT_SDK_VERSION ?? 'unknown'

  const {
    abortController = createAbortController(),
    additionalDirectories = [],
    agent,
    agents,
    allowedTools = [],
    betas,
    canUseTool,
    continue: continueConversation,
    cwd,
    debug,
    debugFile,
    disallowedTools = [],
    tools,
    env,
    executable = isRunningWithBun() ? 'bun' : 'node',
    executableArgs = [],
    extraArgs = {},
    fallbackModel,
    enableFileCheckpointing,
    toolConfig,
    forkSession,
    hooks,
    includeHookEvents,
    includePartialMessages,
    forwardSubagentText,
    onElicitation,
    persistSession,
    sessionStore,
    sessionStoreFlush,
    thinking,
    effort,
    maxThinkingTokens,
    maxTurns,
    maxBudgetUsd,
    taskBudget,
    mcpServers,
    model,
    outputFormat,
    permissionMode = 'default',
    allowDangerouslySkipPermissions = false,
    permissionPromptToolName,
    plugins,
    getOAuthToken,
    workload,
    resume,
    resumeSessionAt,
    sessionId,
    skills,
    stderr,
    strictMcpConfig,
  } = rest

  if (sessionStore && persistSession === false) {
    throw new Error(
      'sessionStore cannot be used with persistSession: false -- the storage adapter requires local writes to mirror from. Use CLAUDE_CONFIG_DIR=/tmp for ephemeral local writes with external mirroring.',
    )
  }
  if (
    sessionStore &&
    continueConversation &&
    !resume &&
    !sessionStore.listSessions
  ) {
    throw new Error(
      'Options.continue with sessionStore requires store.listSessions to be implemented',
    )
  }
  if (sessionStore && enableFileCheckpointing) {
    throw new Error(
      'enableFileCheckpointing is not yet supported with sessionStore (backup blobs are not mirrored, so rewindFiles() fails after a store-backed resume).',
    )
  }
  if (sessionStore && rest.spawnClaudeCodeProcess) {
    logForDebugging(
      'sessionStore with custom spawnClaudeCodeProcess: ensure the subprocess CLAUDE_CONFIG_DIR matches the parent (same path, same separators) or transcript_mirror frames will be dropped.',
      { level: 'warn' },
    )
  }

  const jsonSchema =
    outputFormat?.type === 'json_schema' ? outputFormat.schema : undefined
  const processEnv: Record<string, string | undefined> = env
    ? { ...env }
    : { ...process.env }
  if (!processEnv.CLAUDE_CODE_ENTRYPOINT) {
    processEnv.CLAUDE_CODE_ENTRYPOINT = 'sdk-ts'
  }
  if (enableFileCheckpointing) {
    processEnv.CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING = 'true'
  }
  if (getOAuthToken) processEnv.CLAUDE_CODE_SDK_HAS_OAUTH_REFRESH = '1'
  if (toolConfig?.askUserQuestion?.previewFormat) {
    processEnv.CLAUDE_CODE_QUESTION_PREVIEW_FORMAT =
      toolConfig.askUserQuestion.previewFormat
  }
  // Hand the active OTel trace context to the subprocess, unless the caller
  // set the variables explicitly
  const traceContext: Record<string, string> = {}
  propagation.inject(context.active(), traceContext)
  if ('traceparent' in traceContext) {
    for (const name of ['TRACEPARENT', 'TRACESTATE']) {
      if (!(name in (env ?? {}))) delete processEnv[name]
    }
  }
  for (const [key, value] of Object.entries(traceContext)) {
    const name = key.toUpperCase()
    if (!(name in (env ?? {}))) processEnv[name] = value
  }

  // SDK MCP servers stay in this process; the rest go to the subprocess
  const processMcpServers: Record<string, any> = {}
  const sdkMcpServers = new Map<string, any>()
  if (mcpServers) {
    for (const [name, config] of Object.entries<any>(mcpServers)) {
      if (config.type === 'sdk' && config.instance) {
        sdkMcpServers.set(name, config.instance)
      } else {
        processMcpServers[name] = config
      }
    }
  }

  let thinkingConfig: any
  if (thinking) {
    switch (thinking.type) {
      case 'adaptive':
        thinkingConfig = { type: 'adaptive', display: thinking.display }
        break
      case 'enabled':
        thinkingConfig = {
          type: 'enabled',
          budgetTokens: thinking.budgetTokens,
          display: thinking.display,
        }
        break
      case 'disabled':
        thinkingConfig = { type: 'disabled' }
        break
    }
  } else if (maxThinkingTokens !== undefined) {
    thinkingConfig =
      maxThinkingTokens === 0
        ? { type: 'disabled' }
        : { type: 'enabled', budgetTokens: maxThinkingTokens }
  }

  if (configDirOverride) processEnv.CLAUDE_CONFIG_DIR = configDirOverride

  const transport = new ProcessTransport({
    abortController,
    additionalDirectories,
    agent,
    betas,
    cwd,
    debug,
    debugFile,
    executable,
    executableArgs,
    extraArgs: workload ? { ...extraArgs, workload } : extraArgs,
    pathToClaudeCodeExecutable,
    env: processEnv,
    forkSession,
    stderr,
    thinkingConfig,
    effort,
    maxTurns,
    maxBudgetUsd,
    taskBudget,
    model,
    fallbackModel,
    jsonSchema,
    permissionMode,
    allowDangerouslySkipPermissions,
    permissionPromptToolName,
    continueConversation: sessionStore ? undefined : continueConversation,
    resume,
    resumeSessionAt,
    sessionId,
    settings:
      typeof settings === 'object' ? jsonStringify(settings) : settings,
    managedSettings: managedSettings
      ? jsonStringify(managedSettings)
      : undefined,
    settingSources,
    skills,
    allowedTools,
    disallowedTools,
    tools,
    mcpServers: processMcpServers,
    strictMcpConfig,
    canUseTool: !!canUseTool,
    hooks: !!hooks,
    includeHookEvents,
    includePartialMessages,
    persistSession,
    sessionMirror: !!sessionStore,
    plugins,
    sandbox,
    spawnClaudeCodeProcess: rest.spawnClaudeCodeProcess,
    deferSpawn,
  })
  const initConfig = {
    systemPrompt: customSystemPrompt,
    appendSystemPrompt,
    planModeInstructions: rest.planModeInstructions,
    appendSubagentSystemPrompt: rest.appendSubagentSystemPrompt,
    excludeDynamicSections,
    agents,
    title: rest.title,
    skills,
    webSearchIsolationExemptMcpServers: rest.webSearchIsolationExemptMcpServers,
    promptSuggestions: rest.promptSuggestions,
    agentProgressSummaries: rest.agentProgressSummaries,
    forwardSubagentText,
  }
  const queryInstance = new Query(
    transport,
    isSingleUserTurn,
    canUseTool,
    hooks,
    abortController,
    sdkMcpServers,
    jsonSchema,
    initConfig,
    onElicitation,
    getOAuthToken,
  )

  if (sessionStore) {
    const getMirrorProjectsDir = () =>
      join(
        processEnv.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'),
        'projects',
      )
    // 'eager' flushes every enqueue to the store
    const flushEagerly = sessionStoreFlush === 'eager'
    const batcher = new TranscriptMirrorBatcher(
      async (filePath, entries) => {
        const key = getSessionKey(filePath, getMirrorProjectsDir())
        if (key) await sessionStore.append(key, entries)
        else {
          logForDebugging(
            `[SessionStore] dropping mirror frame: filePath ${filePath} is not under ${getMirrorProjectsDir()} -- subprocess CLAUDE_CONFIG_DIR likely differs from parent (custom spawnClaudeCodeProcess / container?)`,
            { level: 'warn' },
          )
        }
      },
      undefined,
      (filePath, error) => {
        const key = getSessionKey(filePath, getMirrorProjectsDir())
        if (key) queryInstance.reportMirrorError(key, error.message)
      },
      flushEagerly ? 0 : MAX_PENDING_ENTRIES,
      flushEagerly ? 0 : MAX_PENDING_BYTES,
    )
    queryInstance.setTranscriptMirrorBatcher(batcher)
  }

  return {
    queryInstance,
    transport,
    abortController,
    processEnv,
  }
}

/** Send a string prompt as one user frame, or stream an async iterable */
function sendPrompt(
  queryInstance: Query,
  transport: ProcessTransport,
  prompt: string | AsyncIterable<SDKUserMessage>,
  abortController: AbortController,
): void {
  if (typeof prompt === 'string') {
    transport.write(
      jsonStringify({
        type: 'user',
        session_id: '',
        message: {
          role: 'user',
          content: [{ type: 'text', text: prompt }],
        },
        parent_tool_use_id: null,
      }) + '\n',
    )
  } else {
    queryInstance
      .streamInput(prompt)
      .catch(error => abortController.abort(error))
  }
}

/** Errors after which removing a directory is worth another try */
const RETRYABLE_RM_CODES = new Set([
  'EBUSY',
  'EMFILE',
  'ENFILE',
  'ENOTEMPTY',
  'EPERM',
])

async function removeDirWithRetry(dir: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await rm(dir, { recursive: true, force: true })
    } catch (error) {
      if (
        attempt >= 4 ||
        !RETRYABLE_RM_CODES.has(getErrnoCode(error) ?? '')
      ) {
        return
      }
      await sleep((attempt + 1) * 100)
    }
  }
}

function removeAfterExit(transport: ProcessTransport, dir: string): void {
  void transport
    .waitForExit()
    .catch(() => {})
    .finally(() => removeDirWithRetry(dir))
}

export function query({
  prompt,
  options,
}: {
  prompt: string | AsyncIterable<SDKUserMessage>
  options?: Options
}): Query {
  if ((options?.resume || options?.continue) && options?.sessionStore) {
    // The session has to be materialized first: hand the Query out now and
    // spawn the subprocess once the files are in place
    const { queryInstance, transport, abortController, processEnv } =
      buildQuery(
        { ...options },
        typeof prompt === 'string',
        undefined,
        true,
      )
    const cwd = resolve(options.cwd ?? '.')
    const sessionStore = options.sessionStore
    const loadTimeoutMs = options.loadTimeoutMs ?? 60000
    let resumeSessionId = options.resume
    const materialized = (async () => {
      if (!resumeSessionId) {
        const sessions = await withTimeout(
          sessionStore.listSessions!(getProjectKey(cwd)),
          loadTimeoutMs,
          `SessionStore.listSessions() timed out after ${loadTimeoutMs}ms`,
        )
        resumeSessionId = sessions
          .slice()
          .sort((a, b) => b.mtime - a.mtime)[0]?.sessionId
      }
      if (!resumeSessionId) return undefined
      return materializeStoreSession(
        sessionStore,
        resumeSessionId,
        cwd,
        options.env,
        options.loadTimeoutMs,
      )
    })()
    void materialized
      .then(configDir => {
        if (configDir) {
          transport.updateResume(resumeSessionId!)
          transport.updateEnv({ CLAUDE_CONFIG_DIR: configDir })
          processEnv.CLAUDE_CONFIG_DIR = configDir
          queryInstance.addCleanupCallback(() =>
            removeAfterExit(transport, configDir),
          )
        }
        if (!queryInstance.isClosed()) transport.spawn()
      })
      .catch(error => {
        const spawnError = toError(error)
        transport.spawnAbort(spawnError)
        queryInstance.setError(spawnError)
      })
    sendPrompt(queryInstance, transport, prompt, abortController)
    return queryInstance
  }

  const { queryInstance, transport, abortController } = buildQuery(
    options,
    typeof prompt === 'string',
  )
  sendPrompt(queryInstance, transport, prompt, abortController)
  return queryInstance
}

/**
 * Start the subprocess and wait for initialization before there is a prompt.
 * The returned WarmQuery takes one query().
 */
export async function startup({
  options,
  initializeTimeoutMs = 60000,
}: {
  options?: Options
  initializeTimeoutMs?: number
} = {}) {
  let configDir: string | undefined
  let resumeSessionId = options?.resume
  if ((resumeSessionId || options?.continue) && options?.sessionStore) {
    const cwd = resolve(options.cwd ?? '.')
    if (!resumeSessionId) {
      if (!options.sessionStore.listSessions) {
        throw new Error(
          'Options.continue with sessionStore requires store.listSessions to be implemented',
        )
      }
      const loadTimeoutMs = options.loadTimeoutMs ?? 60000
      const sessions = await withTimeout(
        options.sessionStore.listSessions(getProjectKey(cwd)),
        loadTimeoutMs,
        `SessionStore.listSessions() timed out after ${loadTimeoutMs}ms`,
      )
      resumeSessionId = sessions
        .slice()
        .sort((a, b) => b.mtime - a.mtime)[0]?.sessionId
    }
    if (resumeSessionId) {
      configDir = await materializeStoreSession(
        options.sessionStore,
        resumeSessionId,
        cwd,
        options.env,
        options.loadTimeoutMs,
      )
    }
  }

  let queryInstance: Query | undefined
  let transport: ProcessTransport | undefined
  let removed: Promise<void> | undefined
  try {
    const built = buildQuery(
      configDir && resumeSessionId && resumeSessionId !== options?.resume
        ? { ...options, resume: resumeSessionId }
        : options,
      false,
      configDir,
    )
    queryInstance = built.queryInstance
    const { transport: processTransport, abortController } = built
    transport = processTransport
    const warmQuery = built.queryInstance
    if (configDir) {
      const resumeDir = configDir
      warmQuery.addCleanupCallback(() => {
        removed = processTransport
          .waitForExit()
          .catch(() => {})
          .then(() => removeDirWithRetry(resumeDir))
      })
    }
    await withTimeout(
      warmQuery.initializationResult(),
      initializeTimeoutMs,
      `Subprocess initialization did not complete within ${initializeTimeoutMs}ms — check authentication and network connectivity`,
    )
    let used = false
    function close(): void {
      if (used) return
      used = true
      warmQuery.close()
    }
    return {
      query(prompt: string | AsyncIterable<SDKUserMessage>): Query {
        if (used) {
          throw new Error('WarmQuery.query() can only be called once')
        }
        used = true
        try {
          sendPrompt(warmQuery, processTransport, prompt, abortController)
        } catch (error) {
          warmQuery.close()
          throw error
        }
        if (typeof prompt === 'string') warmQuery.setIsSingleUserTurn(true)
        return warmQuery
      },
      close,
      async [Symbol.asyncDispose]() {
        used = true
        warmQuery.close()
        await removed
      },
    }
  } catch (error) {
    queryInstance?.close()
    if (configDir && !removed) {
      const pending = transport
      removed = (
        pending ? pending.waitForExit().catch(() => {}) : Promise.resolve()
      ).then(() => removeDirWithRetry(configDir!))
    }
    await removed
    throw error
  }
}

export function unstable_v2_createSession(options: SDKSessionOptions) {
  return createSession(options)
}

export function unstable_v2_resumeSession(
  sessionId: string,
  options: SDKSessionOptions,
) {
  return resumeSession(sessionId, options)
}

/** One-shot V2 session: send a message and return its result */
export async function unstable_v2_prompt(
  message: string,
  options: SDKSessionOptions,
): Promise<SDKResultMessage> {
  await using session = createSession(options)
  await session.send(message)
  for await (const event of session.stream()) {
    if (event.type === 'result') return event
  }
  throw new Error('Session ended without result message')
}

export async function getSessionMessages(
  sessionId: string,
  options?: any,
) {
  if (options?.sessionStore) {
    return getSessionMessagesFromStore(
      options.sessionStore,
      sessionId,
      options,
    )
  }
  return getSessionMessagesImpl(sessionId, options)
}

export async function listSessions(options?: any) {
  if (options?.sessionStore) {
    return listSessionsFromStore(options.sessionStore, options)
  }
  return listSessionsImpl(options)
}

export async function getSessionInfo(sessionId: string, options?: any) {
  if (options?.sessionStore) {
    return getSessionInfoFromStore(options.sessionStore, sessionId, options)
  }
  return getSessionInfoImpl(sessionId, options)
}

export async function renameSession(
  sessionId: string,
  title: string,
  options?: any,
): Promise<void> {
  if (options?.sessionStore) {
    return renameSessionInStore(
      options.sessionStore,
      sessionId,
      title,
      options.dir,
    )
  }
  return renameSessionImpl(sessionId, title, options)
}

export async function tagSession(
  sessionId: string,
  tag: string | null,
  options?: any,
): Promise<void> {
  if (options?.sessionStore) {
    return tagSessionInStore(options.sessionStore, sessionId, tag, options.dir)
  }
  return tagSessionImpl(sessionId, tag, options)
}

export async function deleteSession(
  sessionId: string,
  options?: any,
): Promise<void> {
  if (!validateUuid(sessionId)) {
    throw new Error(`Invalid sessionId: ${sessionId}`)
  }
  if (options?.sessionStore) {
    // Without delete() the store keeps everything (append-only backends)
    if (!options.sessionStore.delete) return
    const projectKey = getProjectKey(options.dir)
    await options.sessionStore.delete({ projectKey, sessionId })
    return
  }
  return deleteSessionImpl(sessionId, options)
}

export async function forkSession(
  sessionId: string,
  options?: any,
): Promise<ForkSessionResult> {
  if (options?.sessionStore) {
    return forkSessionInStore(options.sessionStore, sessionId, options)
  }
  return forkSessionImpl(sessionId, options)
}

/** Copy a local session, and its subagent transcripts, into a SessionStore */
export async function importSessionToStore(
  sessionId: string,
  store: SessionStore,
  options?: {
    dir?: string
    includeSubagents?: boolean
    batchSize?: number
  },
): Promise<void> {
  if (!validateUuid(sessionId)) {
    throw new Error(`Invalid sessionId: ${sessionId}`)
  }
  const resolved = await resolveSessionFilePath(sessionId, options?.dir)
  if (!resolved) throw new Error(`Session ${sessionId} not found`)
  const projectKey = getProjectKey(options?.dir)
  const batchSize =
    options?.batchSize && options.batchSize > 0
      ? options.batchSize
      : MAX_PENDING_ENTRIES
  await appendJsonlInBatches(
    resolved.filePath,
    { projectKey, sessionId },
    store,
    batchSize,
  )
  if (options?.includeSubagents === false) return
  const sessionDir = resolved.filePath.replace(/\.jsonl$/, '')
  const subagentsDir = join(sessionDir, 'subagents')
  for (const filePath of await collectJsonlFiles(subagentsDir)) {
    const segments = relative(sessionDir, filePath).split(sep)
    segments[segments.length - 1] = segments.at(-1)!.replace(/\.jsonl$/, '')
    const key = { projectKey, sessionId, subpath: segments.join('/') }
    await appendJsonlInBatches(filePath, key, store, batchSize)
    const metadataPath = filePath.replace(/\.jsonl$/, '.meta.json')
    try {
      const metadata = jsonParse(await readFile(metadataPath, 'utf8'))
      await store.append(key, [{ type: 'agent_metadata', ...metadata }])
    } catch (error) {
      if (!isENOENT(error)) throw error
    }
  }
}

async function appendJsonlInBatches(
  filePath: string,
  key: SessionKey,
  store: SessionStore,
  batchSize: number,
): Promise<void> {
  const lines = createInterface({
    input: createReadStream(filePath, { encoding: 'utf8' }),
    crlfDelay: Infinity,
  })
  let batch: SessionStoreEntry[] = []
  let bytes = 0
  for await (const line of lines) {
    if (!line) continue
    batch.push(jsonParse(line))
    bytes += line.length
    if (batch.length >= batchSize || bytes >= MAX_PENDING_BYTES) {
      await store.append(key, batch)
      batch = []
      bytes = 0
    }
  }
  if (batch.length > 0) await store.append(key, batch)
}

async function collectJsonlFiles(dir: string): Promise<string[]> {
  const files: string[] = []
  async function walk(current: string): Promise<void> {
    let entries
    try {
      entries = await readdir(current, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const path = join(current, entry.name)
      if (entry.isDirectory()) await walk(path)
      else if (entry.isFile() && entry.name.endsWith('.jsonl')) files.push(path)
    }
  }
  await walk(dir)
  return files
}

export async function listSubagents(
  sessionId: string,
  options?: any,
): Promise<string[]> {
  if (options?.sessionStore) {
    return listSubagentsFromStore(options.sessionStore, sessionId, options.dir)
  }
  return listSubagentsImpl(sessionId, options)
}

export async function getSubagentMessages(
  sessionId: string,
  agentId: string,
  options?: any,
) {
  if (options?.sessionStore) {
    return getSubagentMessagesFromStore(
      options.sessionStore,
      sessionId,
      agentId,
      options,
    )
  }
  return getSubagentMessagesImpl(sessionId, agentId, options)
}

/** Synchronous counterpart of canonicalizePath for store keys */
function canonicalDirSync(dir?: string): string {
  const absolute = resolve(dir ?? '.')
  let canonical: string
  try {
    canonical = realpathSync(absolute)
  } catch {
    canonical = absolute
  }
  return canonical.normalize('NFC')
}

/** SessionStore projectKey of a directory */
function getProjectKey(dir?: string): string {
  return sanitizePath(canonicalDirSync(dir))
}

function toJsonl(entries: SessionStoreEntry[]): string {
  return entries.map(entry => jsonStringify(entry)).join('\n') + '\n'
}

function paginateSessions<T>(
  sessions: T[],
  limit: number | undefined,
  offset: number,
): T[] {
  if (limit !== undefined && limit > 0) {
    return sessions.slice(offset, offset + limit)
  }
  if (offset > 0) return sessions.slice(offset)
  return sessions
}

function isAgentMetadataEntry(entry: unknown): boolean {
  return (
    typeof entry === 'object' &&
    entry !== null &&
    'type' in entry &&
    entry.type === 'agent_metadata'
  )
}

async function listSessionsFromStore(store: SessionStore, options: any) {
  const dir = canonicalDirSync(options.dir)
  const projectKey = sanitizePath(dir)
  const offset = options.offset ?? 0
  const limit = options.limit
  if (store.listSessionSummaries) {
    const summaries = await store.listSessionSummaries(projectKey)
    const known = store.listSessions
      ? new Map(
          (await store.listSessions(projectKey)).map(session => [
            session.sessionId,
            session,
          ]),
        )
      : undefined
    const candidates: Array<{
      sessionId: string
      mtime: number
      info?: any
    }> = []
    for (const summary of summaries) {
      const session = known?.get(summary.sessionId)
      // Deleted sessions leave their summary behind
      if (known && !session) continue
      const stale = session !== undefined && summary.mtime < session.mtime
      candidates.push({
        sessionId: summary.sessionId,
        mtime: stale ? session.mtime : summary.mtime,
        info: stale ? undefined : summaryEntryToInfo(summary, dir),
      })
    }
    if (known) {
      const summarized = new Set(summaries.map(summary => summary.sessionId))
      for (const [sessionId, session] of known) {
        if (!summarized.has(sessionId)) {
          candidates.push({ sessionId, mtime: session.mtime })
        }
      }
    } else {
      logForDebugging(
        'listSessionSummaries without listSessions: gap-fill skipped; sessions lacking a sidecar will be omitted',
      )
    }
    candidates.sort((a, b) => b.mtime - a.mtime)
    const page = paginateSessions(candidates, limit, offset)
    // Only sessions without a usable summary are loaded
    const missing = page.filter(candidate => candidate.info === undefined)
    if (missing.length > 0) {
      const loaded = await loadSessionInfos(store, missing, options.dir, dir)
      const loadedById = new Map(loaded.map(info => [info.sessionId, info]))
      for (const candidate of page) {
        if (candidate.info === undefined) {
          candidate.info = loadedById.get(candidate.sessionId) ?? null
        }
      }
    }
    return page.flatMap(candidate => (candidate.info ? [candidate.info] : []))
  }
  if (!store.listSessions) {
    throw new Error(
      'sessionStore.listSessions is not implemented -- cannot list sessions. Provide a store with a listSessions() method.',
    )
  }
  const listed = await store.listSessions(projectKey)
  const sessions = listed.slice().sort((a, b) => b.mtime - a.mtime)
  const page = paginateSessions(sessions, limit, offset)
  return loadSessionInfos(store, page, options.dir, dir)
}

async function loadSessionInfos(
  store: SessionStore,
  sessions: Array<{ sessionId: string; mtime: number }>,
  dir: string | undefined,
  projectPath: string,
): Promise<any[]> {
  const results = await Promise.allSettled(
    sessions.map(async session => {
      const content = await loadSessionJsonl(store, session.sessionId, dir)
      if (!content) return null
      const info = parseSessionInfoFromLite(
        session.sessionId,
        liteFromJsonl(content, session.mtime),
        projectPath,
      )
      return info ? { ...info, lastModified: session.mtime } : null
    }),
  )
  return results.flatMap((result, i) => {
    const session = sessions[i]!
    if (result.status === 'fulfilled') {
      return result.value ? [result.value] : []
    }
    // A session that fails to load is still listed
    return [
      {
        sessionId: session.sessionId,
        summary: '',
        lastModified: session.mtime,
      },
    ]
  })
}

/** The lite read of a session held as JSONL text */
function liteFromJsonl(content: string, mtime: number) {
  const buffer = Buffer.from(content, 'utf-8')
  const size = buffer.length
  const head = buffer.subarray(0, LITE_READ_BUF_SIZE).toString('utf-8')
  const tail =
    size > LITE_READ_BUF_SIZE
      ? buffer.subarray(size - LITE_READ_BUF_SIZE).toString('utf-8')
      : head
  return { mtime, size, head, tail }
}

/** Timestamp of the last entry, or now when it has none */
function getLastEntryTime(content: string): number {
  const trimmed = content.trimEnd()
  const lastLine = trimmed.slice(trimmed.lastIndexOf('\n') + 1)
  try {
    const entry = jsonParse(lastLine)
    if (
      typeof entry === 'object' &&
      entry !== null &&
      'timestamp' in entry &&
      typeof entry.timestamp === 'string'
    ) {
      const time = Date.parse(entry.timestamp)
      if (!Number.isNaN(time)) return time
    }
  } catch {}
  return Date.now()
}

async function loadSessionJsonl(
  store: SessionStore,
  sessionId: string,
  dir?: string,
): Promise<string | null> {
  const projectKey = getProjectKey(dir)
  const entries = await store.load({ projectKey, sessionId })
  if (!entries || entries.length === 0) return null
  return toJsonl(entries)
}

async function getSessionMessagesFromStore(
  store: SessionStore,
  sessionId: string,
  options: any,
) {
  if (!validateUuid(sessionId)) return []
  const projectKey = getProjectKey(options.dir)
  const entries = await store.load({ projectKey, sessionId })
  if (!entries || entries.length === 0) return []
  return getSessionMessagesFromEntries(entries, {
    limit: options.limit,
    offset: options.offset,
    includeSystemMessages: options.includeSystemMessages,
  })
}

async function getSessionInfoFromStore(
  store: SessionStore,
  sessionId: string,
  options: any,
) {
  if (!validateUuid(sessionId)) return undefined
  const content = await loadSessionJsonl(store, sessionId, options.dir)
  if (!content) return undefined
  const lite = liteFromJsonl(content, getLastEntryTime(content))
  return parseSessionInfoFromLite(sessionId, lite) ?? undefined
}

async function renameSessionInStore(
  store: SessionStore,
  sessionId: string,
  title: string,
  dir?: string,
): Promise<void> {
  if (!validateUuid(sessionId)) {
    throw new Error(`Invalid sessionId: ${sessionId}`)
  }
  if (!title.trim()) throw new Error('title must be non-empty')
  const projectKey = getProjectKey(dir)
  await store.append({ projectKey, sessionId }, [
    {
      type: 'custom-title',
      customTitle: title.trim(),
      sessionId,
      uuid: randomUUID(),
      timestamp: new Date().toISOString(),
    },
  ])
}

async function tagSessionInStore(
  store: SessionStore,
  sessionId: string,
  tag: string | null,
  dir?: string,
): Promise<void> {
  if (!validateUuid(sessionId)) {
    throw new Error(`Invalid sessionId: ${sessionId}`)
  }
  if (tag !== null) {
    const sanitized = recursivelySanitizeUnicode(tag).trim()
    if (!sanitized) {
      throw new Error('tag must be non-empty (use null to clear)')
    }
    tag = sanitized
  }
  const projectKey = getProjectKey(dir)
  await store.append({ projectKey, sessionId }, [
    {
      type: 'tag',
      tag: tag ?? '',
      sessionId,
      uuid: randomUUID(),
      timestamp: new Date().toISOString(),
    },
  ])
}

async function forkSessionInStore(
  store: SessionStore,
  sessionId: string,
  options: any,
): Promise<ForkSessionResult> {
  if (!validateUuid(sessionId)) {
    throw new Error(`Invalid sessionId: ${sessionId}`)
  }
  if (options.upToMessageId && !validateUuid(options.upToMessageId)) {
    throw new Error(`Invalid upToMessageId: ${options.upToMessageId}`)
  }
  const projectKey = getProjectKey(options.dir)
  const entries = await store.load({ projectKey, sessionId })
  if (!entries || entries.length === 0) {
    throw new Error(`Session ${sessionId} not found`)
  }
  const { entries: forkedEntries, forkedSessionId } = forkSessionEntries(
    entries,
    sessionId,
    options,
  )
  await store.append(
    { projectKey, sessionId: forkedSessionId },
    forkedEntries,
  )
  return { sessionId: forkedSessionId }
}

async function listSubagentsFromStore(
  store: SessionStore,
  sessionId: string,
  dir?: string,
): Promise<string[]> {
  if (!validateUuid(sessionId)) return []
  if (!store.listSubkeys) {
    throw new Error(
      'sessionStore.listSubkeys is not implemented -- cannot list subagents. Provide a store with a listSubkeys() method.',
    )
  }
  const projectKey = getProjectKey(dir)
  const subkeys = await store.listSubkeys({ projectKey, sessionId })
  const agentIds = new Set<string>()
  for (const subkey of subkeys) {
    if (!subkey.startsWith('subagents/')) continue
    const name = subkey.split('/').at(-1)!
    if (name.startsWith('agent-')) agentIds.add(name.slice(6))
  }
  return [...agentIds]
}

async function getSubagentMessagesFromStore(
  store: SessionStore,
  sessionId: string,
  agentId: string,
  options: any,
) {
  if (!validateUuid(sessionId)) return []
  if (!agentId) return []
  const projectKey = getProjectKey(options.dir)
  let subpath = `subagents/agent-${agentId}`
  if (store.listSubkeys) {
    // The transcript may sit in a nested subagents directory
    const subkeys = await store.listSubkeys({ projectKey, sessionId })
    const name = `agent-${agentId}`
    const match = subkeys.find(
      subkey =>
        subkey.startsWith('subagents/') && subkey.split('/').at(-1) === name,
    )
    if (!match) return []
    subpath = match
  }
  const entries = await store.load({ projectKey, sessionId, subpath })
  if (!entries || entries.length === 0) return []
  const messages = entries.filter(entry => !isAgentMetadataEntry(entry))
  if (messages.length === 0) return []
  return subagentBufferToMessages(Buffer.from(toJsonl(messages)), {
    limit: options.limit,
    offset: options.offset,
  })
}

/** SessionStore key of a mirrored transcript file under the projects dir */
function getSessionKey(
  filePath: string,
  projectsDir: string,
): SessionKey | null {
  const relativePath = relative(projectsDir, filePath)
  const segments = relativePath.split(sep)
  if (segments[0] === '..' || isAbsolute(relativePath)) return null
  if (segments.length < 2) return null
  const projectKey = segments[0]!
  const second = segments[1]!
  // <projectKey>/<sessionId>.jsonl is a main transcript
  if (segments.length === 2 && second.endsWith('.jsonl')) {
    return { projectKey, sessionId: second.replace(/\.jsonl$/, '') }
  }
  // <projectKey>/<sessionId>/<subpath...>.jsonl is a subagent transcript
  if (segments.length >= 4) {
    const subpathSegments = segments.slice(2)
    const last = subpathSegments.length - 1
    subpathSegments[last] = subpathSegments.at(-1)!.replace(/\.jsonl$/, '')
    return {
      projectKey,
      sessionId: second,
      subpath: subpathSegments.join('/'),
    }
  }
  return null
}
