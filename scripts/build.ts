/**
 * Build script for Claude Code rebuild.
 *
 * Replicates the original Bun bundler pipeline:
 *   1. Resolve feature flags → compile-time booleans
 *   2. Replace MACRO.* constants
 *   3. Bundle src/entrypoints/cli.tsx → dist/cli.js
 *
 * Two output forms:
 *   native (default)  Bun CommonJS, the form embedded in the official native
 *                     binaries (the only one released from 2.1.113 on)
 *   --node            single-file ESM with a node shebang, the form of the npm
 *                     package up to 2.1.112
 *
 * Usage:
 *   bun run scripts/build.ts            # production (external features off)
 *   bun run scripts/build.ts --node     # npm form
 *   bun run scripts/build.ts --dev      # development (all features on)
 *   bun run scripts/build.ts --sourcemap # with sourcemap
 */

import { readFileSync, writeFileSync, mkdirSync, copyFileSync, existsSync } from 'fs'
import { join, dirname, basename } from 'path'
import { createRequire } from 'module'

// ---------------------------------------------------------------------------
// CLI args
// ---------------------------------------------------------------------------
const args = process.argv.slice(2)
const isDev = args.includes('--dev')
const withSourcemap = args.includes('--sourcemap')
const isNodeForm = args.includes('--node')

const ROOT = join(dirname(import.meta.dir), '')
const DIST = join(ROOT, 'dist')
// Platform the native form is built for: `bun build --compile` folds
// process.platform / process.arch to the target's values. BUILD_TARGET pins it
// (e.g. to darwin-arm64) when comparing against an official binary.
const [TARGET_PLATFORM, TARGET_ARCH] = (
  process.env.BUILD_TARGET ?? `${process.platform}-${process.arch}`
).split('-')
const VERSION = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')).version

mkdirSync(DIST, { recursive: true })

// ---------------------------------------------------------------------------
// Feature flags
//
// In production (npm) builds, most internal/experimental features are OFF.
// In --dev mode all flags default to true for local testing.
// Override individual flags via env: FEATURE_DAEMON=true bun run build
// ---------------------------------------------------------------------------
const FEATURE_FLAGS: Record<string, boolean> = {
  // === Generally available (ON in production) ===
  BRIDGE_MODE: true,
  BG_SESSIONS: true, // official 2.1.119: on (14 of the 16 tokens the flag newly adds are in the bundle — "--bg", handleBgFlag, CLAUDE_CODE_SESSION_KIND, the logs / attach / kill / rm handlers …; the other two are maybeGenerateTaskSummary / shouldGenerateTaskSummary); 2.1.88–2.1.118 off: "--bg", handleBgFlag and CLAUDE_CODE_SESSION_KIND are not in the bundle (2.1.88: gated modules absent from its sourcemap)
  TEMPLATES: false, // official 2.1.88: gated modules absent from its sourcemap
  BUILTIN_EXPLORE_PLAN_AGENTS: true,
  FORK_SUBAGENT: true, // official 2.1.117: on (its 8 dedicated tokens — isInForkChild, isForkSubagentEnabled, <fork-boilerplate> … — all appear in the bundle; /fork and the fork-subagent paths are visible); 2.1.88–2.1.116 off: none of them in the bundle (2.1.88: gated modules absent from its sourcemap)
  SLOW_OPERATION_LOGGING: false, // official 2.1.88: bundle token-distance search (version-diff/flag-search.mjs)
  COMPACTION_REMINDERS: false, // official 2.1.88: bundle token-distance search (version-diff/flag-search.mjs)
  EXTRACT_MEMORIES: true,
  HISTORY_PICKER: true, // official 2.1.124: on (5 of the 7 tokens the flag newly adds are in the bundle — "Filter history…", tengu_history_picker_select, "No matching prompts", "No history yet", previewPosition; the other two are the dialog title "Search prompts" and " more lines", which 2.1.124 rewrites); 2.1.88–2.1.123 off: "Filter history…" and tengu_history_picker_select are not in the bundle (2.1.88: bundle token-distance search)
  HISTORY_SNIP: false, // official 2.1.88: gated modules absent from its sourcemap
  CONTEXT_COLLAPSE: false, // official 2.1.88: gated modules absent from its sourcemap
  AUTO_THEME: true, // official 2.1.111: on (ThemePicker offers "Auto (match terminal)" and ThemeProvider's effect dynamically imports watchSystemTheme; 2.1.88–2.1.110 off: the effect is empty and systemThemeWatcher.ts is a generated stub)
  REACTIVE_COMPACT: false, // official 2.1.88: gated modules absent from its sourcemap
  CACHED_MICROCOMPACT: false, // official 2.1.88: gated modules absent from its sourcemap
  TOKEN_BUDGET: false, // official 2.1.88: bundle token-distance search (version-diff/flag-search.mjs)
  STREAMLINED_OUTPUT: false, // official 2.1.88: bundle token-distance search (version-diff/flag-search.mjs)
  FILE_PERSISTENCE: false, // official 2.1.88: with it on, utils/filePersistence/types.ts gets bundled; official tree-shakes it
  CONNECTOR_TEXT: false, // official 2.1.88: with it on, types/connectorText.ts gets bundled; official tree-shakes it
  MCP_RICH_OUTPUT: false, // official 2.1.88: bundle token-distance search (version-diff/flag-search.mjs)
  MCP_SKILLS: false, // official 2.1.88: gated modules absent from its sourcemap
  HOOK_PROMPTS: false, // official 2.1.88/2.1.89: REPL getToolUseContext passes requestPrompt: void 0
  PROACTIVE: false, // official 2.1.88: gated modules absent from its sourcemap
  BUILDING_CLAUDE_APPS: true,
  UNATTENDED_RETRY: false, // official 2.1.88: bundle token-distance search (version-diff/flag-search.mjs)
  COMMIT_ATTRIBUTION: false, // official 2.1.88: gated modules absent from its sourcemap
  PROMPT_CACHE_BREAK_DETECTION: true, // official 2.1.105: on (promptCacheBreakDetection is in the bundle — tengu_prompt_cache_break, "[PROMPT CACHE BREAK]", the createPatch options it passes to diff; 2.1.88–2.1.104 off: only its init remains)
  DOWNLOAD_USER_SETTINGS: false, // official 2.1.88: bundle token-distance search (version-diff/flag-search.mjs)
  UPLOAD_USER_SETTINGS: false, // official 2.1.88: bundle token-distance search; module-presence evidence was a false positive
  SKIP_DETECTION_WHEN_AUTOUPDATES_DISABLED: false, // official 2.1.88: bundle token-distance search (version-diff/flag-search.mjs)
  QUICK_SEARCH: false, // official 2.1.88: bundle token-distance search (version-diff/flag-search.mjs)
  MESSAGE_ACTIONS: false, // official 2.1.88: bundle token-distance search (version-diff/flag-search.mjs)
  SKILL_IMPROVEMENT: false, // official 2.1.88: bundle token-distance search (version-diff/flag-search.mjs)
  EXPERIMENTAL_SKILL_SEARCH: false, // official 2.1.88: gated modules absent from its sourcemap
  RUN_SKILL_GENERATOR: false, // official 2.1.88: gated modules absent from its sourcemap
  BASH_CLASSIFIER: false, // official 2.1.88: bundle token-distance search (version-diff/flag-search.mjs)
  TRANSCRIPT_CLASSIFIER: true,
  WORKFLOW_SCRIPTS: false, // official 2.1.88: gated modules absent from its sourcemap
  AGENT_MEMORY_SNAPSHOT: false, // official 2.1.88: bundle token-distance search (version-diff/flag-search.mjs)
  AWAY_SUMMARY: true, // official 2.1.101: on (the away-summary hook and generator are in the bundle — useAwaySummary, "[awaySummary] generation failed: ", tengu_sedge_lantern; 2.1.89–2.1.100 off: the bundle displays away_summary messages but has no code that generates them)
  AGENT_TRIGGERS: true,
  AGENT_TRIGGERS_REMOTE: true,
  POWERSHELL_AUTO_MODE: true, // official 2.1.119: on (the PowerShell guard of hasPermissionsToUseTool is folded away — only the reads of tool.name and the tool name constant remain before the acceptEdits fast path, the same shape as a build with just this flag on; "PowerShell tool requires interactive approval" is gone, and the classifier's PowerShell deny guidance is not in this bundle either); 2.1.88–2.1.118 off: that string is in the bundle
  TEAMMEM: true,
  REVIEW_ARTIFACT: false, // official 2.1.88: gated modules absent from its sourcemap
  ULTRAPLAN: true, // official 2.1.91: on (gated ultraplan code is in the bundle — tengu_ultraplan_keyword, ultraplan-launch/choice dialogs; 2.1.88–2.1.90 off: bundle token-distance search, module-presence evidence was a false positive)
  ULTRATHINK: true,
  TORCH: false, // official 2.1.88: gated modules absent from its sourcemap
  VERIFICATION_AGENT: false, // official 2.1.88: bundle token-distance search (version-diff/flag-search.mjs)
  NEW_INIT: true,
  HARD_FAIL: false, // official 2.1.88: bundle token-distance search (version-diff/flag-search.mjs)
  TEAM_ONBOARDING: true, // official 2.1.94: on (the team-onboarding module is in the bundle — /team-onboarding command, discovery step; 2.1.90–2.1.92 off: the gate leaves `= null`); flag name invented

  // === Platform-specific (detected at build time) ===
  IS_LIBC_GLIBC: (isNodeForm ? process.platform : TARGET_PLATFORM) === 'linux',
  IS_LIBC_MUSL: false,

  // === Internal/experimental (OFF in production, ON in --dev) ===
  ABLATION_BASELINE: isDev,
  DUMP_SYSTEM_PROMPT: isDev,
  DAEMON: true, // official 2.1.119: on (both tokens the flag newly adds are in the bundle — the "--daemon-worker" entry and the "cli_daemon_path" checkpoint); 2.1.88–2.1.118 off: neither is in the bundle; was `isDev`
  SELF_HOSTED_RUNNER: isDev,
  BYOC_ENVIRONMENT_RUNNER: isDev,
  CHICAGO_MCP: true, // official 2.1.88: gated modules present in its sourcemap
  WEB_BROWSER_TOOL: isDev,
  VOICE_MODE: true, // official 2.1.88: gated modules present in its sourcemap
  BUDDY: true, // official 2.1.89: changed from 2.1.88 (bundle token-distance search)
  KAIROS: isDev,
  KAIROS_BRIEF: true, // official 2.1.88: gates commands/brief.ts, present in its sourcemap (KAIROS itself is off)
  KAIROS_CHANNELS: true, // official 2.1.88: gates the channel components present in its sourcemap
  KAIROS_DREAM: true, // official 2.1.97: on (the /dream skill module is in the bundle — registerDreamSkill, tengu_kairos_dream, tengu_dream_invoked; 2.1.88–2.1.96 off: dream.ts is a generated stub)
  KAIROS_GITHUB_WEBHOOKS: isDev,
  KAIROS_PUSH_NOTIFICATION: true, // official 2.1.110: on (PushNotificationTool and the push-notification settings text are in the bundle — "Allow Claude to push to your mobile de…", "Push to your mobile device when a perm…")
  LODESTONE: true, // official 2.1.88: gated modules present in its sourcemap
  MONITOR_TOOL: true, // official 2.1.98: on (the Monitor tool is in the bundle — MonitorTool definition, "Monitor started", the monitor-kind shell notifications; 2.1.88–2.1.97 off: MonitorTool / MonitorPermissionRequest are null)
  MONITOR_MCP: isDev, // official 2.1.98: off (MonitorMcpTask / MonitorMcpDetailDialog stay null and runAgent does not call killMonitorMcpTasksForAgent although MONITOR_TOOL is on); flag name invented
  LOOP_DYNAMIC: true, // official 2.1.101: on (ScheduleWakeupTool fills the tool slot after the cron tools and the loop-fire module is required by print / useScheduledTasks / cronScheduler / postCompactCleanup / the /loop skill; 2.1.94–2.1.100 off: that slot is null and autonomousLoopDefault is constant false); flag name invented
  COORDINATOR_MODE: isDev,
  SSH_REMOTE: isDev,
  DIRECT_CONNECT: isDev,
  NATIVE_CLIENT_ATTESTATION: true, // official 2.1.88: system prompt carries the " cch=00000;" placeholder
  NATIVE_CLIPBOARD_IMAGE: true, // official 2.1.88: bundle token-distance search (version-diff/flag-search.mjs)
  UDS_INBOX: isDev,
  TERMINAL_PANEL: isDev,
  SHOT_STATS: isDev,
  CCR_AUTO_CONNECT: false, // official 2.1.88: bundle token-distance search; module-presence evidence was a false positive
  CCR_MIRROR: isDev,
  CCR_REMOTE_SETUP: true, // official 2.1.88: gated modules present in its sourcemap
  ENHANCED_TELEMETRY_BETA: true, // official 2.1.88: bundle token-distance search (version-diff/flag-search.mjs)
  COWORKER_TYPE_TELEMETRY: isDev, // 2.1.91 sources no longer reference this flag (coworker_type telemetry removed)
  MEMORY_SHAPE_TELEMETRY: isDev,
  PERFETTO_TRACING: isDev,
  ANTI_DISTILLATION_CC: isDev,
  ALLOW_TEST_VERSIONS: isDev,
  BREAK_CACHE_COMMAND: isDev,
  OVERFLOW_TEST_TOOL: isDev,
  TREE_SITTER_BASH: true, // 2.1.89 sources no longer reference this flag (gate removed); value not observable, kept from the token-distance search
  TREE_SITTER_BASH_SHADOW: false, // 2.1.89 sources no longer reference this flag (shadow branch removed); value not observable
}

// Env overrides: FEATURE_DAEMON=true
for (const [key, _] of Object.entries(FEATURE_FLAGS)) {
  const envVal = process.env[`FEATURE_${key}`]
  if (envVal !== undefined) {
    FEATURE_FLAGS[key] = envVal === 'true' || envVal === '1'
  }
}

// ---------------------------------------------------------------------------
// MACRO replacements
// ---------------------------------------------------------------------------
// Compile-time process.env constants. Official 2.1.88 contains no `process.env.USER_TYPE`
// at all and keeps only the external branches of `USER_TYPE === 'ant'`; likewise the
// top-level `CLAUDE_CODE_VERIFY_PLAN === 'true'` tool gate is folded away.
const ENV_DEFINES: Record<string, string> = {
  'process.env.USER_TYPE': JSON.stringify('external'),
  'process.env.CLAUDE_CODE_VERIFY_PLAN': 'undefined',
  // Official bundles the *.production.js builds of react, react-reconciler, scheduler
  // and dom-mutator, and contains no `process.env.NODE_ENV` reference.
  ...(isDev ? {} : { 'process.env.NODE_ENV': JSON.stringify('production') }),
  // Folded in the official bundle (zero `process.env.<NAME>` references left); values
  // read off the folded sites, e.g. `isEnvTruthy(process.env.CI)` → `i6(!1)`,
  // ENABLE_LOCKLESS_UPDATES / ENABLE_SESSION_PERSISTENCE / ENABLE_LSP_TOOL → `i6("true")`
  // (the LSP tool is in the official tool list), the rest → `void 0` / dead branches.
  'process.env.CI': 'false',
  'process.env.ENABLE_LOCKLESS_UPDATES': JSON.stringify('true'),
  'process.env.ENABLE_PID_BASED_VERSION_LOCKING': 'undefined',
  'process.env.CLAUDE_CODE_OVERRIDE_DATE': 'undefined',
  'process.env.ENABLE_SESSION_PERSISTENCE': JSON.stringify('true'),
  'process.env.ENABLE_LSP_TOOL': JSON.stringify('true'),
  'process.env.CLAUDE_CODE_PROFILE_QUERY': 'undefined',
}

// Constants of the native form only, read off the official 2.1.112 native binary:
// platform and Bun-version reads are folded to the target, the markdown config loader takes the
// native file search, and each native addon is required by a static path that the
// bundler can embed (the env vars are the hook left for this in vendor/*-src and
// @ant/computer-use-*; MODIFIERS_NODE_PATH stays a runtime lookup). Only the
// darwin-arm64 binary was examined: the non-darwin addon list is inferred.
const NATIVE_ADDONS =
  TARGET_PLATFORM === 'darwin'
    ? ['image-processor', 'computer-use-swift', 'computer-use-input', 'audio-capture', 'url-handler']
    : ['image-processor', 'audio-capture']
const NATIVE_DEFINES: Record<string, string> = {
  'process.platform': JSON.stringify(TARGET_PLATFORM),
  'process.arch': JSON.stringify(TARGET_ARCH),
  'process.versions.bun': JSON.stringify(Bun.version),
  'process.env.CLAUDE_CODE_USE_NATIVE_FILE_SEARCH': JSON.stringify('true'),
  ...Object.fromEntries(
    NATIVE_ADDONS.filter(name => name !== 'image-processor').map(name => [
      `process.env.${name.replaceAll('-', '_').toUpperCase()}_NODE_PATH`,
      JSON.stringify(`../../${name}.node`),
    ]),
  ),
}

// MACRO is defined as one object literal, exactly as the official build does: its
// bundle inlines `{ISSUES_EXPLAINER:…,PACKAGE_URL:…,README_URL:…,VERSION:…,
// FEEDBACK_CHANNEL:…,BUILD_TIME:…,GIT_SHA:…}` at every use site (key order matters
// for the output). NATIVE_PACKAGE_URL / VERSION_CHANGELOG / BUILD_REF_NAME are not
// part of it, so they read as undefined. BUILD_TIME is second-precision; BUILD_TIME
// env pins it (e.g. to 2026-03-30T21:59:52Z) when comparing against the official
// bundle. GIT_SHA is the full hash of the commit being built (empty outside a git
// checkout); GIT_SHA env pins it the same way.
const MACRO = {
  ISSUES_EXPLAINER: 'report the issue at https://github.com/anthropics/claude-code/issues',
  PACKAGE_URL: '@anthropic-ai/claude-code',
  README_URL: 'https://code.claude.com/docs/en/overview',
  VERSION,
  FEEDBACK_CHANNEL: 'https://github.com/anthropics/claude-code/issues',
  BUILD_TIME: process.env.BUILD_TIME ?? new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
  GIT_SHA: process.env.GIT_SHA ?? gitHead(),
}

// Bun.spawnSync throws when the git executable is missing; that case reads as
// empty too, like building outside a git checkout.
function gitHead(): string {
  try {
    return Bun.spawnSync(['git', 'rev-parse', '--verify', 'HEAD'], { cwd: ROOT }).stdout.toString().trim()
  } catch {
    return ''
  }
}

// ---------------------------------------------------------------------------
// bun:bundle feature flags — native compile-time folding.
//
// `import { feature } from 'bun:bundle'` is a Bun built-in: `Bun.build({ features })`
// folds each `feature('FLAG')` to a boolean literal and drops the dead branch
// *before* resolving its imports, so `feature('X') ? require('./gated.js') : null`
// never tries to resolve a module that the public build doesn't ship. This is
// the mechanism the official build uses; the earlier shim plugin + regex
// post-process only worked on Bun versions that happened to fold the shim call.
// ---------------------------------------------------------------------------
const ENABLED_FEATURES = Object.entries(FEATURE_FLAGS)
  .filter(([_, on]) => on)
  .map(([name]) => name)

// Official 2.1.88 was built with Bun 1.3.11 (an internal build, 1.3.11+759ce8024;
// its bundler/installer changes vs. the public 1.3.11 release are comments only
// plus a CSS-only-entry chunking fix that doesn't apply here). Other versions
// change minifier/bundler output and add noise to bundle comparisons.
// 2.1.89–2.1.100 stayed on 1.3.11; 2.1.101–2.1.104 were built with 1.3.12,
// 2.1.105–2.1.119 with 1.3.13, and 2.1.120 onwards with 1.3.14 (the "Bun v"
// string embedded in the native release binaries).
const EXPECTED_BUN = '1.3.14'

// ---------------------------------------------------------------------------
// Native form: `--compile` embeds each .node addon and requires it from
// /$bunfs/root/. dist/cli.js is the bundle before compilation, so the wrapper
// modules are produced here.
// ---------------------------------------------------------------------------
const nativeAddonPlugin: import('bun').BunPlugin = {
  name: 'native-addon',
  setup(build) {
    const filter = new RegExp(`(?:^|/)(?:${NATIVE_ADDONS.join('|')})\\.node$`)
    build.onResolve({ filter }, ({ path }) =>
      path.startsWith('/$bunfs/')
        ? { path, external: true }
        : { path: basename(path), namespace: 'native-addon' },
    )
    build.onLoad({ filter: /.*/, namespace: 'native-addon' }, ({ path }) => ({
      contents: `module.exports = require(${JSON.stringify(`/$bunfs/root/${path}`)})`,
      loader: 'js',
    }))
  },
}

// ---------------------------------------------------------------------------
// React Compiler — first-party .tsx goes through Babel before Bun bundles it.
//
// The official build's sourcemap holds every src/**/*.tsx as Babel output: types
// and JSX kept (syntax-only parsing), components memoized by
// babel-plugin-react-compiler with `import { c as _c } from "react/compiler-runtime"`,
// and an inline sourcemap appended. @babel/core 7.29.0 + babel-plugin-react-compiler
// 1.0.0 with { target: '19' } reproduces all 552 of them byte-for-byte, inline
// maps included. .ts files are untouched there (identical to the originals), so
// only .tsx is transformed here.
//
// The toolchain lives in build-tools/ with its own lockfile: the app tree's
// overrides and layout pins would otherwise also bind Babel's dependencies
// (e.g. lru-cache), and Babel's dependencies would compete for top-level slots.
// ---------------------------------------------------------------------------
const toolsRequire = createRequire(join(ROOT, 'build-tools', 'package.json'))

const reactCompilerPlugin: import('bun').BunPlugin = {
  name: 'react-compiler',
  setup(build) {
    const babel = toolsRequire('@babel/core')
    const reactCompiler = toolsRequire('babel-plugin-react-compiler')
    const srcDir = join(ROOT, 'src')
    // Babel over 552 files dominates build time (~40s), so cache by content: key =
    // source text + toolchain versions + options; output is deterministic.
    const toolchain = `${babel.version}|${toolsRequire('babel-plugin-react-compiler/package.json').version}|target=19`
    const cacheDir = join(ROOT, 'node_modules', '.cache', 'react-compiler')
    mkdirSync(cacheDir, { recursive: true })
    build.onLoad({ filter: /\.tsx$/ }, ({ path }) => {
      if (!path.startsWith(`${srcDir}/`)) return undefined
      const source = readFileSync(path, 'utf8')
      const key = new Bun.CryptoHasher('sha1').update(`${toolchain}\0${path}\0${source}`).digest('hex')
      const cached = join(cacheDir, `${key}.tsx`)
      if (existsSync(cached)) return { contents: readFileSync(cached, 'utf8'), loader: 'tsx' }
      const out = babel.transformSync(source, {
        filename: path,
        sourceFileName: basename(path),
        babelrc: false,
        configFile: false,
        parserOpts: { plugins: ['jsx', 'typescript'] },
        plugins: [[reactCompiler.default ?? reactCompiler, { target: '19' }]],
        sourceMaps: 'inline',
      })
      writeFileSync(cached, out.code)
      return { contents: out.code, loader: 'tsx' }
    })
  },
}

// ---------------------------------------------------------------------------
// --dev only: exports that gated code imports but the published sources don't
// have (stubs-manifest.json → missingExports, written by gen-stubs) are
// appended as inert values, so a build with every flag on still bundles.
// Default builds never reach those imports (the gated code is DCE'd).
// ---------------------------------------------------------------------------
const devMissingExportsPlugin: import('bun').BunPlugin = {
  name: 'dev-missing-exports',
  setup(build) {
    const manifestPath = join(ROOT, 'stubs-manifest.json')
    if (!existsSync(manifestPath)) return
    const byModule = new Map<string, { name: string; shape: 'null' | 'noop' }[]>()
    for (const e of JSON.parse(readFileSync(manifestPath, 'utf8')).missingExports ?? []) {
      const abs = join(ROOT, e.module)
      byModule.set(abs, [...(byModule.get(abs) ?? []), e])
    }
    if (byModule.size === 0) return
    const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    build.onLoad({ filter: new RegExp(`^(?:${[...byModule.keys()].map(esc).join('|')})$`) }, ({ path }) => {
      const extra = byModule.get(path)!.map(e =>
        e.shape === 'noop' ? `export function ${e.name}(..._args: any[]): any {}` : `export const ${e.name}: any = null`,
      )
      return { contents: `${readFileSync(path, 'utf8')}\n${extra.join('\n')}\n`, loader: path.endsWith('.tsx') ? 'tsx' : 'ts' }
    })
  },
}

// ---------------------------------------------------------------------------
// Build
// ---------------------------------------------------------------------------

// For MACRO.*, we use `define` directly.
const define: Record<string, string> = {
  ...ENV_DEFINES,
  ...(isNodeForm ? {} : NATIVE_DEFINES),
  MACRO: JSON.stringify(MACRO),
}

async function main() {
  const startTime = Date.now()

  console.log(`Building Claude Code v${VERSION}`)
  console.log(`  Bun: ${Bun.version}${Bun.version === EXPECTED_BUN ? '' : ` (expected ${EXPECTED_BUN} — output will differ from the official build)`}`)
  console.log(`  Mode: ${isDev ? 'development' : 'production'}`)
  console.log(`  Form: ${isNodeForm ? 'node (ESM)' : `native (Bun CJS, ${TARGET_PLATFORM}-${TARGET_ARCH})`}`)
  console.log(`  Sourcemap: ${withSourcemap}`)
  console.log(`  Features ON: ${ENABLED_FEATURES.length}/${Object.keys(FEATURE_FLAGS).length}`)

  const result = await Bun.build({
    // The official binary lists the addons as entrypoints too: it embeds a small
    // wrapper file for each next to cli.js, and in cli.js the addon modules come
    // before everything else.
    entrypoints: [
      join(ROOT, 'src/entrypoints/cli.tsx'),
      ...(isNodeForm ? [] : NATIVE_ADDONS.map(name => join(ROOT, `${name}.node`))),
    ],
    outdir: DIST,
    naming: '[name].[ext]',
    target: isNodeForm ? 'node' : 'bun',
    format: isNodeForm ? 'esm' : 'cjs',
    minify: !isDev,
    sourcemap: withSourcemap ? 'external' : 'none',
    define,
    // devMissingExportsPlugin first: for its few files it must win over the
    // React Compiler pass (dev builds only).
    plugins: [
      ...(isDev ? [devMissingExportsPlugin] : []),
      ...(isNodeForm ? [] : [nativeAddonPlugin]),
      reactCompilerPlugin,
    ],
    // .md must load as raw text: Bun's default renders Markdown to HTML, while the
    // official bundle embeds the skill docs verbatim ("# Claude API — Java", not "<h1>").
    loader: { '.md': 'text', '.txt': 'text' },
    // Shebang + marker as a banner so Bun accounts for it in the sourcemap.
    banner: `${isNodeForm ? '#!/usr/bin/env node\n' : ''}// Claude Code v${VERSION} (rebuild)`,
    // `features` is not in older bun-types; it is honored by Bun >= 1.3.
    ...({ features: ENABLED_FEATURES } as Record<string, unknown>),
    // Externalize Node builtins (they're loaded via createRequire at runtime)
    external: [
      'bun:ffi',  // guarded by typeof Bun at runtime
      ...(isNodeForm ? [] : ['yaml']), // Bun.YAML is used instead; the call stays as require("yaml")
    ],
  })

  if (!result.success) {
    console.error('Build failed:')
    for (const log of result.logs) {
      console.error(log)
    }
    process.exit(1)
  }

  // No post-processing of cli.js: feature() is folded natively and the shebang
  // comes from `banner`. Rewriting the output after the build would shift every
  // line without updating the external sourcemap.
  const outFile = join(DIST, 'cli.js')

  // Copy sdk-tools.d.ts if it exists
  const sdkToolsSrc = join(ROOT, 'sdk-tools.d.ts')
  if (existsSync(sdkToolsSrc)) {
    copyFileSync(sdkToolsSrc, join(DIST, 'sdk-tools.d.ts'))
  }

  const elapsed = Date.now() - startTime
  const size = (readFileSync(outFile).length / 1024 / 1024).toFixed(1)
  console.log(`\n  Output: dist/cli.js (${size} MB)`)
  console.log(`  Done in ${elapsed}ms`)
}

main().catch(err => {
  console.error(err)
  process.exit(1)
})
