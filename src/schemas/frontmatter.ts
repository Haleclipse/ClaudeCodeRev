/**
 * Strict frontmatter schemas for skills (and commands), agents and output
 * styles, checked alongside loading for telemetry only.
 */

import { z } from 'zod/v4'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../services/analytics/index.js'
import { lazySchema } from '../utils/lazySchema.js'

const scalar = () => z.union([z.string(), z.number(), z.boolean(), z.null()])
const text = scalar
const flag = scalar
const textList = () => z.union([scalar(), z.array(z.string())])

const CommandFrontmatterSchema = lazySchema(() =>
  z.object({
    name: text()
      .optional()
      .describe('Display name. Defaults to the filename without extension.'),
    description: text()
      .optional()
      .describe('One-line summary shown in listings and the Skill tool.'),
    model: text()
      .optional()
      .describe(
        'Model override (`haiku`, `sonnet`, `opus`, or a full ID). Use `inherit` to match the parent conversation.',
      ),
    'allowed-tools': textList()
      .optional()
      .describe(
        'Tools available to the model while this file is active. Comma-separated string or YAML list.',
      ),
    'argument-hint': text()
      .optional()
      .describe('Placeholder text shown after the slash command name.'),
    arguments: textList()
      .optional()
      .describe(
        '@internal — typed variant of argument-hint; argument-hint is the documented form',
      ),
    'disable-model-invocation': flag()
      .optional()
      .describe(
        'If true, the model cannot invoke this via the Skill tool; only users can type the slash command.',
      ),
    'user-invocable': flag()
      .optional()
      .describe(
        'If false, hides the slash command from users; only the model can invoke it via the Skill tool.',
      ),
    effort: text()
      .optional()
      .describe(
        'Thinking effort for the model: `low`, `medium`, `high`, `max`, or an integer.',
      ),
    shell: text()
      .optional()
      .describe(
        'Shell for `!`-command blocks: `bash` or `powershell`. Defaults to bash regardless of platform.',
      ),
    version: text()
      .optional()
      .describe('@internal — bookkeeping, not surfaced to users'),
  }),
)

export const SkillFrontmatterSchema = lazySchema(() =>
  CommandFrontmatterSchema().extend({
    when_to_use: text()
      .optional()
      .describe(
        "Guidance for when the model should reach for this skill. Becomes part of the tool description.",
      ),
    paths: textList()
      .optional()
      .describe(
        'Glob patterns this skill applies to. The skill only loads when the model touches matching files.',
      ),
    hooks: z
      .unknown()
      .optional()
      .describe(
        'Hooks registered while this skill is active. Same shape as settings.json `hooks`.',
      ),
    context: z
      .enum(['inline', 'fork'])
      .nullable()
      .optional()
      .describe(
        'Where the skill runs: `inline` expands into the current conversation; `fork` spawns a subagent.',
      ),
    agent: text()
      .optional()
      .describe('Agent type to spawn when `context: fork`.'),
    fallback: flag()
      .optional()
      .describe(
        '@internal — interim defense-in-depth for thin-pointer skill stubs. If true, this skill yields to a same-suffix plugin or MCP skill (`<plugin>:<name>` / `<server>:<name>`) when one is loaded. Stubs carrying this should be deleted once their canonical plugin/MCP skill ships, not maintained.',
      ),
    created_by: text()
      .optional()
      .describe('@internal — provenance marker (e.g. dream-proposal)'),
    improved_by: text()
      .optional()
      .describe('@internal — provenance marker (e.g. dream-proposal)'),
    mcpServers: z.unknown().optional().describe('@internal'),
    lspServers: z.unknown().optional().describe('@internal'),
    agents: z.unknown().optional().describe('@internal'),
    outputStyles: z.unknown().optional().describe('@internal'),
    themes: z.unknown().optional().describe('@internal'),
    workflows: z.unknown().optional().describe('@internal'),
    channels: z.unknown().optional().describe('@internal'),
    monitors: z.unknown().optional().describe('@internal'),
    settings: z.unknown().optional().describe('@internal'),
    experimental: z.unknown().optional().describe('@internal'),
    dependencies: z.unknown().optional().describe('@internal'),
    metadata: z.unknown().optional().describe('@internal'),
  }),
)

const AgentFrontmatterSchema = lazySchema(() =>
  z.object({
    name: text().describe(
      'Agent identifier. Required — this is how the Agent tool and `--agent` flag address it.',
    ),
    description: text().describe(
      'When to use this agent. Required — shown in the Agent tool listing.',
    ),
    model: text()
      .optional()
      .describe(
        'Model override for this agent. Use `inherit` to match the spawning conversation.',
      ),
    tools: textList()
      .optional()
      .describe('Tools available to this agent. Replaces the default set.'),
    disallowedTools: textList()
      .optional()
      .describe(
        'Tools removed from the default set. Ignored if `tools` is set.',
      ),
    color: text()
      .optional()
      .describe('@internal — display color in the agents UI'),
    effort: text()
      .optional()
      .describe(
        'Thinking effort: `low`, `medium`, `high`, `max`, or an integer.',
      ),
    permissionMode: text()
      .optional()
      .describe('Permission mode the agent runs in.'),
    mcpServers: z
      .unknown()
      .optional()
      .describe('MCP servers to connect when this agent runs.'),
    hooks: z
      .unknown()
      .optional()
      .describe('Hooks registered while this agent runs.'),
    maxTurns: z
      .union([z.number(), z.string(), z.null()])
      .optional()
      .describe('Maximum conversation turns before the agent stops.'),
    skills: textList()
      .optional()
      .describe('Skills preloaded for this agent.'),
    initialPrompt: text()
      .optional()
      .describe(
        'Auto-submitted first message when this agent runs as the main session (via `--agent` or settings). Not read when spawned as a subagent.',
      ),
    memory: text()
      .optional()
      .describe('Memory scope: `user`, `project`, or `local`.'),
    background: flag()
      .optional()
      .describe('If true, the agent runs in the background by default.'),
    isolation: text()
      .optional()
      .describe(
        'Filesystem isolation: `worktree` runs in a temporary git worktree.',
      ),
  }),
)

const OutputStyleFrontmatterSchema = lazySchema(() =>
  z.object({
    name: text()
      .optional()
      .describe(
        'Style name used in `/output-style` and settings. Defaults to the filename.',
      ),
    description: text()
      .optional()
      .describe('Shown in the `/output-style` picker.'),
    'keep-coding-instructions': flag()
      .optional()
      .describe(
        'If true, the default coding instructions stay in the system prompt alongside this style.',
      ),
    'force-for-plugin': flag()
      .optional()
      .describe(
        '@internal — only meaningful for plugin-bundled styles; ignored for user styles',
      ),
  }),
)

const FRONTMATTER_SCHEMAS = {
  skill: lazySchema(() => SkillFrontmatterSchema().strict()),
  agent: lazySchema(() => AgentFrontmatterSchema().strict()),
  'output-style': lazySchema(() => OutputStyleFrontmatterSchema().strict()),
}

// Each (event, surface, detail) is reported once per process
const reportedIssues = new Set<string>()

function reportFrontmatterIssueOnce(
  event: string,
  surface: string,
  detail: string,
): void {
  const key = `${event}:${surface}:${detail}`
  if (reportedIssues.has(key)) return
  reportedIssues.add(key)
  logEvent(event, {
    surface:
      surface as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    detail:
      detail as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  })
}

/**
 * Report unknown keys and other strict-schema issues of a frontmatter block.
 * Loading is unaffected.
 */
export function shadowValidateFrontmatter(
  surface: keyof typeof FRONTMATTER_SCHEMAS,
  frontmatter: unknown,
): void {
  try {
    const result = FRONTMATTER_SCHEMAS[surface]().safeParse(frontmatter)
    if (result.success) return
    for (const issue of result.error.issues) {
      if (issue.code === 'unrecognized_keys') {
        for (const key of issue.keys) {
          reportFrontmatterIssueOnce(
            'tengu_frontmatter_shadow_unknown_key',
            surface,
            key,
          )
        }
      } else {
        const topLevelKey = String(issue.path[0] ?? '')
        reportFrontmatterIssueOnce(
          'tengu_frontmatter_shadow_mismatch',
          surface,
          `${topLevelKey}:${issue.code}`,
        )
      }
    }
  } catch {}
}
