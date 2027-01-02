/**
 * SDK Control Schemas - Zod schemas for the control protocol.
 *
 * These schemas define the control protocol between SDK implementations and the CLI.
 * Used by SDK builders (e.g., Python SDK) to communicate with the CLI process.
 *
 * SDK consumers should use coreSchemas.ts instead.
 */

import { z } from 'zod/v4'
import { PERMISSION_DECISION_REASON_TYPES } from '../../types/permissions.js'
import { lazySchema } from '../../utils/lazySchema.js'
import {
  AccountInfoSchema,
  AgentDefinitionSchema,
  AgentInfoSchema,
  FastModeStateSchema,
  HookEventSchema,
  HookInputSchema,
  McpServerConfigForProcessTransportSchema,
  McpServerStatusSchema,
  ModelInfoSchema,
  PermissionModeSchema,
  PermissionUpdateSchema,
  SDKBashCommandMessageSchema,
  SDKMessageSchema,
  SDKPostTurnSummaryMessageSchema,
  SDKTaskSummaryMessageSchema,
  SDKTranscriptMirrorMessageSchema,
  SDKUserMessageSchema,
  SettingsErrorSchema,
  SlashCommandSchema,
} from './coreSchemas.js'

// ============================================================================
// External Type Placeholders
// ============================================================================

// JSONRPCMessage from @modelcontextprotocol/sdk - treat as unknown
export const JSONRPCMessagePlaceholder = lazySchema(() => z.unknown())

// ============================================================================
// Hook Callback Types
// ============================================================================

export const SDKHookCallbackMatcherSchema = lazySchema(() =>
  z
    .object({
      matcher: z.string().optional(),
      hookCallbackIds: z.array(z.string()),
      timeout: z.number().optional(),
    })
    .describe('Configuration for matching and routing hook callbacks.'),
)

// ============================================================================
// Control Request Types
// ============================================================================

export const SDKControlInitializeRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('initialize'),
      hooks: z
        .record(HookEventSchema(), z.array(SDKHookCallbackMatcherSchema()))
        .optional(),
      sdkMcpServers: z.array(z.string()).optional(),
      jsonSchema: z.record(z.string(), z.unknown()).optional(),
      systemPrompt: z.array(z.string()).optional(),
      appendSystemPrompt: z.string().optional(),
      planModeInstructions: z
        .string()
        .optional()
        .describe(
          'Custom workflow body for the plan-mode system reminder. Replaces the default code-implementation phases; the CLI still wraps it with the read-only enforcement preamble and the ExitPlanMode protocol footer.',
        ),
      appendSubagentSystemPrompt: z
        .string()
        .optional()
        .describe(
          '@internal Additional system prompt appended to every Task-tool subagent (and propagated to nested subagents). Gated by CLAUDE_CODE_ENABLE_APPEND_SUBAGENT_PROMPT.',
        ),
      toolAliases: z
        .record(z.string(), z.string())
        .optional()
        .describe(
          'Map of tool-name aliases applied before name resolution. When the model emits a tool_use whose name is a key in this map, the tool execution path resolves the mapped name instead. Single-hop (no chains). See Options.toolAliases.',
        ),
      excludeDynamicSections: z
        .boolean()
        .optional()
        .describe(
          'When true, omit per-user dynamic sections (working directory, auto-memory path) from the cached system prompt and re-inject them as the first user message. Lets cross-user prompt caching hit on a static system prompt prefix. Tradeoff: the model sees this context slightly later in the prompt, so steering on the working directory and memory location is marginally less authoritative. Has no effect when a custom (non-preset) system prompt is in use.',
        ),
      agents: z.record(z.string(), AgentDefinitionSchema()).optional(),
      title: z
        .string()
        .optional()
        .describe(
          'Custom session title. When provided, the session uses this title and skips automatic title generation. Has no effect on the persisted title when resuming an existing session.',
        ),
      skills: z
        .array(z.string())
        .optional()
        .describe(
          'When provided, only skills whose names match an entry are loaded into the main session system prompt, using the same rules as AgentDefinition.skills: exact name, plugin-qualified name, or ":name" suffix. Omit to load every discovered skill. Applies to the main session only; subagents use AgentDefinition.skills.',
        ),
      webSearchIsolationExemptMcpServers: z
        .array(z.string())
        .optional()
        .describe(
          '@internal Additional MCP server names exempt from the web search / connector isolation latch. Unioned with the built-in infra-server list.',
        ),
      promptSuggestions: z.boolean().optional(),
      agentProgressSummaries: z.boolean().optional(),
      forwardSubagentText: z.boolean().optional(),
    })
    .describe(
      'Initializes the SDK session with hooks, MCP servers, and agent configuration.',
    ),
)

export const SDKControlInitializeResponseSchema = lazySchema(() =>
  z
    .object({
      commands: z.array(SlashCommandSchema()),
      agents: z.array(AgentInfoSchema()),
      output_style: z.string(),
      available_output_styles: z.array(z.string()),
      models: z.array(ModelInfoSchema()),
      account: AccountInfoSchema(),
      pid: z
        .number()
        .optional()
        .describe('@internal CLI process PID for tmux socket isolation'),
      fast_mode_state: FastModeStateSchema().optional(),
    })
    .describe(
      'Response from session initialization with available commands, models, and account info.',
    ),
)

export const SDKControlInterruptRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('interrupt'),
    })
    .describe('Interrupts the currently running conversation turn.'),
)


export const SDKControlPermissionRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('can_use_tool'),
      tool_name: z.string(),
      input: z.record(z.string(), z.unknown()),
      permission_suggestions: z.array(PermissionUpdateSchema()).optional(),
      blocked_path: z.string().optional(),
      decision_reason: z.string().optional(),
      decision_reason_type: z
        .enum(PERMISSION_DECISION_REASON_TYPES)
        .optional()
        .describe(
          'Structured discriminator for why auto-mode escalated. Lets SDK hosts make policy (e.g. auto-deny safetyCheck) without parsing decision_reason text. For compound bash commands this is "subcommandResults" even when a safetyCheck is nested inside — check classifier_approvable for that case.',
        ),
      classifier_approvable: z
        .boolean()
        .optional()
        .describe(
          'Set when a safetyCheck is present anywhere in the decision reason (including nested inside subcommandResults for compound bash). false = at least one safety check requires manual approval (e.g. Windows path bypass, dangerous rm); true = all safety checks MAY be classifier-approved (e.g. sensitive-file paths). Absent when no safetyCheck is involved.',
        ),
      title: z.string().optional(),
      display_name: z.string().optional(),
      tool_use_id: z.string(),
      agent_id: z.string().optional(),
      description: z.string().optional(),
    })
    .describe('Requests permission to use a tool with the given input.'),
)

export const SDKControlSetPermissionModeRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('set_permission_mode'),
      mode: PermissionModeSchema(),
      ultraplan: z
        .boolean()
        .optional()
        .describe('@internal CCR ultraplan session marker.'),
    })
    .describe('Sets the permission mode for tool execution handling.'),
)

export const SDKControlSetModelRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('set_model'),
      model: z.string().optional(),
    })
    .describe('Sets the model to use for subsequent conversation turns.'),
)

export const SDKControlSetMaxThinkingTokensRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('set_max_thinking_tokens'),
      max_thinking_tokens: z.number().nullable(),
    })
    .describe(
      'Sets the maximum number of thinking tokens for extended thinking.',
    ),
)

export const SDKControlRenameSessionRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('rename_session'),
      title: z.string(),
    })
    .describe('Sets the user-facing title for the current session.'),
)

export const SDKControlSetColorRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('set_color'),
      color: z.string(),
    })
    .describe(
      'Sets the session accent color. Accepts an agent color name or "default" to reset.',
    ),
)

export const SDKControlMcpStatusRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('mcp_status'),
    })
    .describe('Requests the current status of all MCP server connections.'),
)

export const SDKControlMcpStatusResponseSchema = lazySchema(() =>
  z
    .object({
      mcpServers: z.array(McpServerStatusSchema()),
    })
    .describe(
      'Response containing the current status of all MCP server connections.',
    ),
)

export const SDKControlFileSuggestionsRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('file_suggestions'),
      query: z.string(),
    })
    .describe(
      'Requests at-mention file autocomplete suggestions for a partial path prefix. Returns the same fuzzy-matched results the TUI shows.',
    ),
)

export const SDKControlFileSuggestionsResponseSchema = lazySchema(() =>
  z
    .object({
      suggestions: z.array(
        z.object({
          path: z.string(),
          score: z.number().optional(),
        }),
      ),
    })
    .describe(
      'Response containing fuzzy-ranked file path suggestions (capped at the same limit as the TUI typeahead).',
    ),
)

export const SDKControlGetContextUsageRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('get_context_usage'),
    })
    .describe(
      'Requests a breakdown of current context window usage by category.',
    ),
)

export const SDKControlGetSessionCostRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('get_session_cost'),
    })
    .describe(
      'Requests the formatted session cost summary (the same text /usage prints in non-interactive mode). Used by the thin-client /usage dialog to show the remote container cost instead of the local $0.00.',
    ),
)

export const SDKControlGetSessionCostResponseSchema = lazySchema(() =>
  z
    .object({
      text: z.string(),
    })
    .describe('Formatted session cost text, ANSI-stripped.'),
)

export const SDKControlGetBinaryVersionRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('get_binary_version'),
    })
    .describe(
      "Requests the responder's CLI binary version. Used by /version in --remote mode so the thin client can show both its own and the remote container's version.",
    ),
)

export const SDKControlGetBinaryVersionResponseSchema = lazySchema(() =>
  z.object({
    version: z.string(),
    buildTime: z.string().optional(),
  }),
)

const ContextCategorySchema = lazySchema(() =>
  z.object({
    name: z.string(),
    tokens: z.number(),
    color: z.string(),
    isDeferred: z.boolean().optional(),
  }),
)

const ContextGridSquareSchema = lazySchema(() =>
  z.object({
    color: z.string(),
    isFilled: z.boolean(),
    categoryName: z.string(),
    tokens: z.number(),
    percentage: z.number(),
    squareFullness: z.number(),
  }),
)

export const SDKControlGetContextUsageResponseSchema = lazySchema(() =>
  z
    .object({
      categories: z.array(ContextCategorySchema()),
      totalTokens: z.number(),
      maxTokens: z.number(),
      rawMaxTokens: z.number(),
      percentage: z.number(),
      gridRows: z.array(z.array(ContextGridSquareSchema())),
      model: z.string(),
      memoryFiles: z.array(
        z.object({
          path: z.string(),
          type: z.string(),
          tokens: z.number(),
        }),
      ),
      mcpTools: z.array(
        z.object({
          name: z.string(),
          serverName: z.string(),
          tokens: z.number(),
          isLoaded: z.boolean().optional(),
        }),
      ),
      deferredBuiltinTools: z
        .array(
          z.object({
            name: z.string(),
            tokens: z.number(),
            isLoaded: z.boolean(),
          }),
        )
        .optional(),
      systemTools: z
        .array(z.object({ name: z.string(), tokens: z.number() }))
        .optional(),
      systemPromptSections: z
        .array(z.object({ name: z.string(), tokens: z.number() }))
        .optional(),
      agents: z.array(
        z.object({
          agentType: z.string(),
          source: z.string(),
          tokens: z.number(),
        }),
      ),
      slashCommands: z
        .object({
          totalCommands: z.number(),
          includedCommands: z.number(),
          tokens: z.number(),
        })
        .optional(),
      skills: z
        .object({
          totalSkills: z.number(),
          includedSkills: z.number(),
          tokens: z.number(),
          skillFrontmatter: z.array(
            z.object({
              name: z.string(),
              source: z.string(),
              tokens: z.number(),
            }),
          ),
        })
        .optional(),
      autoCompactThreshold: z.number().optional(),
      isAutoCompactEnabled: z.boolean(),
      messageBreakdown: z
        .object({
          toolCallTokens: z.number(),
          toolResultTokens: z.number(),
          attachmentTokens: z.number(),
          assistantMessageTokens: z.number(),
          userMessageTokens: z.number(),
          redirectedContextTokens: z.number(),
          unattributedTokens: z.number(),
          toolCallsByType: z.array(
            z.object({
              name: z.string(),
              callTokens: z.number(),
              resultTokens: z.number(),
            }),
          ),
          attachmentsByType: z.array(
            z.object({ name: z.string(), tokens: z.number() }),
          ),
        })
        .optional(),
      apiUsage: z
        .object({
          input_tokens: z.number(),
          output_tokens: z.number(),
          cache_creation_input_tokens: z.number(),
          cache_read_input_tokens: z.number(),
        })
        .nullable(),
    })
    .describe(
      'Breakdown of current context window usage by category (system prompt, tools, messages, etc.).',
    ),
)

export const SDKControlMcpCallRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('mcp_call'),
      tool: z
        .string()
        .describe(
          'Fully-qualified MCP tool name, e.g. mcp__server__tool_name.',
        ),
      arguments: z.record(z.string(), z.unknown()).optional(),
    })
    .describe(
      'Invokes an MCP tool via the subprocess MCP client without a model turn. No permission check (control channel is trusted, same as other ' +
        'subtypes). SDK-type MCP servers (config.type === "sdk") are rejected — ' +
        'they are caller-provided, so the caller can invoke them directly without the subprocess round-trip. Result content passes through the same processing as model-turn MCP calls. Session expiry is not retried automatically; callers can mcp_reconnect and retry. UrlElicitationRequired (-32042) tries Elicitation hooks; if no hook ' +
        'resolves, the call errors with the URL in the message — open it ' +
        'out-of-band, then retry mcp_call.',
    ),
)

export const SDKControlMcpCallResponseSchema = lazySchema(() =>
  z
    .object({
      content: z.unknown(),
      structuredContent: z.record(z.string(), z.unknown()).optional(),
      _meta: z.record(z.string(), z.unknown()).optional(),
    })
    .describe(
      'MCP tool result — the content array, structuredContent, and _meta ' +
        'from CallToolResult. Content passes through the same processing as model-turn MCP calls (large results may be truncated or redirected to a file). Caller interprets.',
    ),
)

export const SDKControlRewindFilesRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('rewind_files'),
      user_message_id: z.string(),
      dry_run: z.boolean().optional(),
    })
    .describe('Rewinds file changes made since a specific user message.'),
)

export const SDKControlRewindFilesResponseSchema = lazySchema(() =>
  z
    .object({
      canRewind: z.boolean(),
      error: z.string().optional(),
      filesChanged: z.array(z.string()).optional(),
      insertions: z.number().optional(),
      deletions: z.number().optional(),
    })
    .describe('Result of a rewindFiles operation.'),
)

export const SDKControlCancelAsyncMessageRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('cancel_async_message'),
      message_uuid: z.string(),
    })
    .describe(
      'Drops a pending async user message from the command queue by uuid. No-op if already dequeued for execution.',
    ),
)

export const SDKControlCancelAsyncMessageResponseSchema = lazySchema(() =>
  z
    .object({
      cancelled: z.boolean(),
    })
    .describe(
      'Result of a cancel_async_message operation. cancelled=false means the message was not in the queue (already dequeued or never enqueued).',
    ),
)

export const SDKControlReadFileRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('read_file'),
      path: z.string(),
      max_bytes: z.number().optional(),
      encoding: z
        .enum(['utf-8', 'base64'])
        .optional()
        .describe(
          "How to encode the bytes in `contents`. Defaults to utf-8 (lossy for binary); pass 'base64' to read images.",
        ),
    })
    .describe(
      'Read a file from the session filesystem for the remote sidebar viewer. Path is resolved against cwd and gated by the same read-permission rules as the Read tool.',
    ),
)

export const SDKControlReadFileResponseSchema = lazySchema(() =>
  z
    .object({
      contents: z.string(),
      absPath: z.string(),
      truncated: z.boolean().optional(),
      encoding: z
        .literal('base64')
        .optional()
        .describe(
          "Set when the request asked for base64. Absent means utf-8 — including when an older CLI ignored the request's encoding field.",
        ),
    })
    .describe('File contents for the remote sidebar viewer.'),
)

export const SDKControlSeedReadStateRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('seed_read_state'),
      path: z.string(),
      mtime: z.number(),
    })
    .describe(
      'Seeds the readFileState cache with a path+mtime entry. Use when a prior Read was removed from context so Edit validation would fail despite the client having observed the Read. The mtime lets the CLI detect if the file changed since the seeded Read — same staleness check as the normal path.',
    ),
)

export const SDKHookCallbackRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('hook_callback'),
      callback_id: z.string(),
      input: HookInputSchema(),
      tool_use_id: z.string().optional(),
    })
    .describe('Delivers a hook callback with its input data.'),
)

export const SDKControlMcpMessageRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('mcp_message'),
      server_name: z.string(),
      message: JSONRPCMessagePlaceholder(),
    })
    .describe('Sends a JSON-RPC message to a specific MCP server.'),
)

export const SDKControlMcpSetServersRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('mcp_set_servers'),
      servers: z.record(z.string(), McpServerConfigForProcessTransportSchema()),
    })
    .describe('Replaces the set of dynamically managed MCP servers.'),
)

export const SDKControlMcpSetServersResponseSchema = lazySchema(() =>
  z
    .object({
      added: z.array(z.string()),
      removed: z.array(z.string()),
      errors: z.record(z.string(), z.string()),
    })
    .describe(
      'Result of replacing the set of dynamically managed MCP servers.',
    ),
)

export const SDKControlReloadPluginsRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('reload_plugins'),
    })
    .describe(
      'Reloads plugins from disk and returns the refreshed session components.',
    ),
)

export const SDKControlReloadPluginsResponseSchema = lazySchema(() =>
  z
    .object({
      commands: z.array(SlashCommandSchema()),
      agents: z.array(AgentInfoSchema()),
      plugins: z.array(
        z.object({
          name: z.string(),
          path: z.string(),
          source: z.string().optional(),
        }),
      ),
      mcpServers: z.array(McpServerStatusSchema()),
      error_count: z.number(),
    })
    .describe(
      'Refreshed commands, agents, plugins, and MCP server status after reload.',
    ),
)

export const SDKControlMcpReconnectRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('mcp_reconnect'),
      serverName: z.string(),
    })
    .describe('Reconnects a disconnected or failed MCP server.'),
)

export const SDKControlMcpToggleRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('mcp_toggle'),
      serverName: z.string(),
      enabled: z.boolean(),
    })
    .describe('Enables or disables an MCP server.'),
)


export const SDKControlStopTaskRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('stop_task'),
      task_id: z.string(),
    })
    .describe('Stops a running task.'),
)

export const SDKControlBackgroundTasksRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('background_tasks'),
      tool_use_id: z
        .string()
        .optional()
        .describe(
          'When set, backgrounds only the task whose originating tool_use block has this id. When omitted, backgrounds all foreground tasks (Ctrl+B semantics).',
        ),
    })
    .describe(
      'Backgrounds in-flight foreground tasks (Bash commands and subagents). With tool_use_id, targets the single task started by that tool_use block; without it, backgrounds all foreground tasks — the control-request equivalent of pressing Ctrl+B in the terminal. Each blocking tool call returns immediately with a "running in the background" tool_result and the turn continues; the task keeps running and emits a task_notification when it settles.',
    ),
)

export const SDKControlApplyFlagSettingsRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('apply_flag_settings'),
      settings: z.record(z.string(), z.unknown()),
    })
    .describe(
      'Merges the provided settings into the flag settings layer, updating the active configuration.',
    ),
)

export const SDKControlGetSettingsRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('get_settings'),
    })
    .describe(
      'Returns the effective merged settings and the raw per-source settings.',
    ),
)

export const SDKControlGetSettingsResponseSchema = lazySchema(() =>
  z
    .object({
      effective: z.record(z.string(), z.unknown()),
      sources: z
        .array(
          z.object({
            source: z.enum([
              'userSettings',
              'projectSettings',
              'localSettings',
              'flagSettings',
              'policySettings',
            ]),
            settings: z.record(z.string(), z.unknown()),
          }),
        )
        .describe(
          'Ordered low-to-high priority — later entries override earlier ones.',
        ),
      applied: z
        .object({
          model: z.string(),
          // String levels only — numeric effort is ant-only and the
          // Zod→proto generator can't emit enum∪number unions.
          effort: z.enum(['low', 'medium', 'high', 'xhigh', 'max']).nullable(),
        })
        .optional()
        .describe(
          'Runtime-resolved values after env overrides, session state, and model-specific defaults are applied. Unlike `effective` (disk merge), these reflect what will actually be sent to the API.',
        ),
      errors: z
        .array(SettingsErrorSchema())
        .optional()
        .describe(
          'Settings parse and validation errors. When non-empty, the listed files were skipped during the merge above — their settings are not reflected in `effective` or `sources`.',
        ),
    })
    .describe(
      'Effective merged settings plus raw per-source settings in merge order.',
    ),
)

export const SDKControlElicitationRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('elicitation'),
      mcp_server_name: z.string(),
      message: z.string(),
      mode: z.enum(['form', 'url']).optional(),
      url: z.string().optional(),
      elicitation_id: z.string().optional(),
      requested_schema: z.record(z.string(), z.unknown()).optional(),
      title: z
        .string()
        .optional()
        .describe(
          "Permission-display title from the MCP server's _meta['anthropic/permissionDisplay']. Mirrors can_use_tool.title so SDK consumers can render elicitation-driven permission prompts with structured headers instead of parsing `message`.",
        ),
      display_name: z
        .string()
        .optional()
        .describe(
          "Short tool/server label from _meta['anthropic/permissionDisplay'].displayName. Mirrors can_use_tool.display_name.",
        ),
      description: z
        .string()
        .optional()
        .describe(
          "Permission-display subtitle from _meta['anthropic/permissionDisplay'].description. Mirrors can_use_tool.description.",
        ),
    })
    .describe(
      'Requests the SDK consumer to handle an MCP elicitation (user input request).',
    ),
)

export const SDKControlElicitationResponseSchema = lazySchema(() =>
  z
    .object({
      action: z.enum(['accept', 'decline', 'cancel']),
      content: z.record(z.string(), z.unknown()).optional(),
    })
    .describe('Response from the SDK consumer for an elicitation request.'),
)

export const SDKControlRequestUserDialogRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('request_user_dialog'),
      dialog_kind: z
        .string()
        .describe(
          'Identifier for the dialog the host should render. Open string union — known kinds include "it2_setup" and "computer_use_approval"; new kinds may be added without bumping the protocol.',
        ),
      payload: z
        .record(z.string(), z.unknown())
        .describe(
          'Dialog-specific data passed to the host renderer. Shape is defined per dialog_kind; the protocol transports it opaquely.',
        ),
      tool_use_id: z.string().optional(),
    })
    .describe(
      'Requests the SDK consumer to render a tool-driven blocking dialog and return the user choice. Used by tools that previously rendered Ink JSX via setToolJSX with an onDone callback.',
    ),
)

export const SDKControlRequestUserDialogResponseSchema = lazySchema(() =>
  z
    .object({
      behavior: z.enum(['completed', 'cancelled']),
      result: z
        .unknown()
        .optional()
        .describe(
          'Dialog-specific result payload. Opaque to the protocol; the caller and dialog renderer agree on the shape per dialog_kind.',
        ),
    })
    .describe('Response from the SDK consumer for a request_user_dialog request.'),
)

export const SDKControlSubmitFeedbackRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('submit_feedback'),
      description: z.string(),
      surface: z
        .enum(['cli', 'ccd', 'ccr', 'ide', 'sdk', 'cowork'])
        .optional()
        .describe(
          "Where the feedback flow was initiated. Stamped into the POST body and tengu_bug_report_* analytics so the triage pipeline can distinguish CCD/CCR/IDE/Cowork reports from terminal reports landing in the same claude_cli_feedback table. Defaults to 'sdk'.",
        ),
    })
    .describe(
      "@internal Submits a /feedback report (description + current session transcript + sanitized error log) to api.anthropic.com/api/claude_cli_feedback using the CLI's auth and redaction. Runs the same getFeedbackUnavailableReason() policy checks as the terminal /feedback command — when feedback is disabled (3P provider, org policy, env kill-switch) the response carries unavailable_reason instead of an error.",
    ),
)

export const SDKControlSubmitFeedbackResponseSchema = lazySchema(() =>
  z
    .object({
      feedback_id: z.string().nullable(),
      unavailable_reason: z
        .string()
        .optional()
        .describe(
          'Human-readable reason /feedback is disabled in this session (3P provider, org policy, env var). When set, no submission was attempted.',
        ),
      is_zdr_org: z.boolean().optional(),
      failure_reason: z.string().optional(),
      status_code: z.number().optional(),
      ccshare_url: z
        .string()
        .optional()
        .describe(
          'Internal share URL for the conversation. Only set in internal builds when the upload succeeded; absent otherwise.',
        ),
    })
    .describe(
      '@internal Result of a submit_feedback request. feedback_id is set on success; otherwise one of unavailable_reason / failure_reason explains why.',
    ),
)

export const SDKControlOAuthTokenRefreshRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('oauth_token_refresh'),
    })
    .describe(
      '@internal Request from the CLI subprocess to the SDK host for a fresh OAuth access token after a 401 with no local refresh token.',
    ),
)

export const SDKControlOAuthTokenRefreshResponseSchema = lazySchema(() =>
  z
    .object({
      accessToken: z.string().nullable(),
    })
    .describe(
      '@internal Fresh OAuth access token returned by the SDK host getOAuthToken callback, or null when the host has no token available.',
    ),
)

export const SDKControlHostAuthTokenRefreshRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('host_auth_token_refresh'),
    })
    .describe(
      '@internal Request from the CLI subprocess to the SDK host for a fresh provider auth token after a 401 when the host owns the credential (Cowork 3P).',
    ),
)

export const SDKControlHostAuthTokenRefreshResponseSchema = lazySchema(() =>
  z
    .object({
      authToken: z.string().nullable(),
    })
    .describe(
      '@internal Fresh provider auth token returned by the SDK host getHostAuthToken callback, or null when the host has no token available.',
    ),
)

export const SDKControlMessageRatedRequestSchema = lazySchema(() =>
  z
    .object({
      subtype: z.literal('message_rated'),
      messageUuid: z
        .string()
        .describe('UUID of the assistant message being rated.'),
      sentiment: z
        .enum(['positive', 'negative'])
        .describe(
          'User rating: positive (thumbs up) or negative (thumbs down).',
        ),
      surface: z
        .enum(['tool_use', 'assistant_text'])
        .optional()
        .describe(
          'Which in-conversation surface the rating came from. If omitted, logged as tool_use.',
        ),
      cleared: z
        .boolean()
        .optional()
        .describe(
          'True when the caller is un-rating a message (clicking the same control a second time).',
        ),
    })
    .describe(
      '@internal Records a per-message thumbs up/down rating. Logs tengu_message_rated with the same shape as the in-conversation rating controls so Desktop / IDE callers can surface their own native thumbs UI.',
    ),
)

export const SDKControlMessageRatedResponseSchema = lazySchema(() =>
  z.object({}).describe('@internal Empty response for message_rated.'),
)


// ============================================================================
// Control Request/Response Wrappers
// ============================================================================

export const AgentOriginatedControlRequestSchema = lazySchema(() =>
  z
    .union([
      SDKControlPermissionRequestSchema(),
      SDKHookCallbackRequestSchema(),
      SDKControlMcpMessageRequestSchema(),
      SDKControlOAuthTokenRefreshRequestSchema(),
      SDKControlHostAuthTokenRefreshRequestSchema(),
      SDKControlElicitationRequestSchema(),
      SDKControlRequestUserDialogRequestSchema(),
    ])
    .describe(
      'Control requests the agent loop originates and needs a reply to — the loop→client RPC slice of SDKControlRequestInner. The remaining members are client→loop commands (set/get/mcp/auth/etc).',
    ),
)

export const ClientOriginatedControlRequestSchema = lazySchema(() =>
  z
    .union([
      SDKControlInterruptRequestSchema(),
      SDKControlInitializeRequestSchema(),
      SDKControlSetPermissionModeRequestSchema(),
      SDKControlSetModelRequestSchema(),
      SDKControlSetMaxThinkingTokensRequestSchema(),
      SDKControlRenameSessionRequestSchema(),
      SDKControlSetColorRequestSchema(),
      SDKControlMcpStatusRequestSchema(),
      SDKControlGetContextUsageRequestSchema(),
      SDKControlGetSessionCostRequestSchema(),
      SDKControlGetBinaryVersionRequestSchema(),
      SDKControlMcpCallRequestSchema(),
      SDKControlFileSuggestionsRequestSchema(),
      SDKControlRewindFilesRequestSchema(),
      SDKControlCancelAsyncMessageRequestSchema(),
      SDKControlReadFileRequestSchema(),
      SDKControlSeedReadStateRequestSchema(),
      SDKControlMcpSetServersRequestSchema(),
      SDKControlReloadPluginsRequestSchema(),
      SDKControlMcpReconnectRequestSchema(),
      SDKControlMcpToggleRequestSchema(),
      SDKControlMessageRatedRequestSchema(),
      SDKControlStopTaskRequestSchema(),
      SDKControlBackgroundTasksRequestSchema(),
      SDKControlApplyFlagSettingsRequestSchema(),
      SDKControlGetSettingsRequestSchema(),
      SDKControlSubmitFeedbackRequestSchema(),
    ])
    .describe(
      'Control requests a client sends to drive the loop — the client→loop command slice of SDKControlRequestInner. The remaining members are loop→client RPCs that block on a reply (see AgentOriginatedControlRequest).',
    ),
)

export const SDKControlRequestInnerSchema = lazySchema(() =>
  z.union([
    SDKControlInterruptRequestSchema(),
    SDKControlPermissionRequestSchema(),
    SDKControlInitializeRequestSchema(),
    SDKControlSetPermissionModeRequestSchema(),
    SDKControlSetModelRequestSchema(),
    SDKControlSetMaxThinkingTokensRequestSchema(),
    SDKControlRenameSessionRequestSchema(),
    SDKControlSetColorRequestSchema(),
    SDKControlMcpStatusRequestSchema(),
    SDKControlGetContextUsageRequestSchema(),
    SDKControlGetSessionCostRequestSchema(),
    SDKControlGetBinaryVersionRequestSchema(),
    SDKControlMcpCallRequestSchema(),
    SDKControlFileSuggestionsRequestSchema(),
    SDKHookCallbackRequestSchema(),
    SDKControlMcpMessageRequestSchema(),
    SDKControlRewindFilesRequestSchema(),
    SDKControlCancelAsyncMessageRequestSchema(),
    SDKControlReadFileRequestSchema(),
    SDKControlSeedReadStateRequestSchema(),
    SDKControlMcpSetServersRequestSchema(),
    SDKControlReloadPluginsRequestSchema(),
    SDKControlMcpReconnectRequestSchema(),
    SDKControlMcpToggleRequestSchema(),
    SDKControlMessageRatedRequestSchema(),
    SDKControlOAuthTokenRefreshRequestSchema(),
    SDKControlHostAuthTokenRefreshRequestSchema(),
    SDKControlStopTaskRequestSchema(),
    SDKControlBackgroundTasksRequestSchema(),
    SDKControlApplyFlagSettingsRequestSchema(),
    SDKControlGetSettingsRequestSchema(),
    SDKControlElicitationRequestSchema(),
    SDKControlRequestUserDialogRequestSchema(),
    SDKControlSubmitFeedbackRequestSchema(),
  ]),
)

export const SDKControlRequestSchema = lazySchema(() =>
  z.object({
    type: z.literal('control_request'),
    request_id: z.string(),
    request: SDKControlRequestInnerSchema(),
  }),
)

export const ControlResponseSchema = lazySchema(() =>
  z.object({
    subtype: z.literal('success'),
    request_id: z.string(),
    response: z.record(z.string(), z.unknown()).optional(),
  }),
)

export const ControlErrorResponseSchema = lazySchema(() =>
  z.object({
    subtype: z.literal('error'),
    request_id: z.string(),
    error: z.string(),
    pending_permission_requests: z
      .array(z.lazy(() => SDKControlRequestSchema()))
      .optional(),
  }),
)

export const SDKControlResponseSchema = lazySchema(() =>
  z.object({
    type: z.literal('control_response'),
    response: z.union([ControlResponseSchema(), ControlErrorResponseSchema()]),
  }),
)

export const SDKControlCancelRequestSchema = lazySchema(() =>
  z
    .object({
      type: z.literal('control_cancel_request'),
      request_id: z.string(),
    })
    .describe('Cancels a currently open control request.'),
)

export const SDKKeepAliveMessageSchema = lazySchema(() =>
  z
    .object({
      type: z.literal('keep_alive'),
    })
    .describe('Keep-alive message to maintain WebSocket connection.'),
)

export const SDKUpdateEnvironmentVariablesMessageSchema = lazySchema(() =>
  z
    .object({
      type: z.literal('update_environment_variables'),
      variables: z.record(z.string(), z.string()),
    })
    .describe('Updates environment variables at runtime.'),
)

// ============================================================================
// Aggregate Message Types
// ============================================================================

export const SDKObservationalMessageSchema = lazySchema(() =>
  z
    .union([
      SDKMessageSchema(),
      SDKPostTurnSummaryMessageSchema(),
      SDKTaskSummaryMessageSchema(),
      SDKTranscriptMirrorMessageSchema(),
    ])
    .describe(
      'Observational messages the agent loop emits — fire-and-forget, no reply expected. The remaining StdoutMessage members are control-protocol traffic (requests the loop originates and needs a reply to, responses to client-originated requests, keep-alives). This sub-union is the target for QueryEvent convergence so a Transport-shaped REPL can consume events without filtering control noise.',
    ),
)

export const StdoutMessageSchema = lazySchema(() =>
  z.union([
    SDKMessageSchema(),
    SDKPostTurnSummaryMessageSchema(),
    SDKTaskSummaryMessageSchema(),
    SDKTranscriptMirrorMessageSchema(),
    SDKControlResponseSchema(),
    SDKControlRequestSchema(),
    SDKControlCancelRequestSchema(),
    SDKKeepAliveMessageSchema(),
  ]),
)

export const StdinMessageSchema = lazySchema(() =>
  z.union([
    SDKUserMessageSchema(),
    SDKBashCommandMessageSchema(),
    SDKControlRequestSchema(),
    SDKControlResponseSchema(),
    SDKKeepAliveMessageSchema(),
    SDKUpdateEnvironmentVariablesMessageSchema(),
  ]),
)
