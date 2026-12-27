import { feature } from 'bun:bundle'
import chalk from 'chalk'
import {
  copyFile,
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from 'fs/promises'
import ignore from 'ignore'
import { basename, dirname, isAbsolute, join, resolve } from 'path'
import {
  logFeatureBad,
  logFeatureOk,
} from '../services/analytics/featureHealth.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../services/analytics/index.js'
import {
  checkHasTrustDialogAccepted,
  saveCurrentProjectConfig,
} from './config.js'
import { getCwd } from './cwd.js'
import { logForDebugging } from './debug.js'
import { errorMessage, getErrnoCode, isENOENT } from './errors.js'
import { execFileNoThrow, execFileNoThrowWithCwd } from './execFileNoThrow.js'
import { parseGitConfigValue } from './git/gitConfigParser.js'
import {
  getCommonDir,
  isValidGitSha,
  readWorktreeHeadSha,
  resolveGitDir,
  resolveRef,
} from './git/gitFilesystem.js'
import {
  findCanonicalGitRoot,
  findGitRoot,
  getBranch,
  getDefaultBranch,
  gitExe,
} from './git.js'
import {
  executeWorktreeCreateHook,
  executeWorktreeRemoveHook,
  hasWorktreeCreateHook,
} from './hooks.js'
import { containsPathTraversal } from './path.js'
import { getPlatform } from './platform.js'
import { GIT_NO_PROMPT_ENV } from './plugins/gitNonInteractive.js'
import { execaSafe } from './safeExeca.js'
import {
  getInitialSettings,
  getRelativeSettingsFilePathForSource,
} from './settings/settings.js'
import { sleep } from './sleep.js'
import { countCharInString } from './stringUtils.js'
import { isInITerm2 } from './swarm/backends/detection.js'
import {
  clearLastWorktreeName,
  getCurrentWorktreeSession,
  setCurrentWorktreeSession,
} from './worktreeSession.js'

/**
 * Set the current worktree session and persist it as the project config's
 * activeWorktreeSession (null clears both).
 */
export function persistWorktreeSession(
  session: WorktreeSession | null,
): void {
  setCurrentWorktreeSession(session)
  saveCurrentProjectConfig(current => ({
    ...current,
    activeWorktreeSession: session ?? undefined,
  }))
}

const VALID_WORKTREE_SLUG_SEGMENT = /^[a-zA-Z0-9._-]+$/
const MAX_WORKTREE_SLUG_LENGTH = 64

/**
 * Validates a worktree slug to prevent path traversal and directory escape.
 *
 * The slug is joined into `.claude/worktrees/<slug>` via path.join, which
 * normalizes `..` segments — so `../../../target` would escape the worktrees
 * directory. Similarly, an absolute path (leading `/` or `C:\`) would discard
 * the prefix entirely.
 *
 * Forward slashes are allowed for nesting (e.g. `asm/feature-foo`); each
 * segment is validated independently against the allowlist, so `.` / `..`
 * segments and drive-spec characters are still rejected.
 *
 * Throws synchronously — callers rely on this running before any side effects
 * (git commands, hook execution, chdir).
 */
export function validateWorktreeSlug(slug: string): void {
  if (slug.length > MAX_WORKTREE_SLUG_LENGTH) {
    throw new Error(
      `Invalid worktree name: must be ${MAX_WORKTREE_SLUG_LENGTH} characters or fewer (got ${slug.length})`,
    )
  }
  // Leading or trailing `/` would make path.join produce an absolute path
  // or a dangling segment. Splitting and validating each segment rejects
  // both (empty segments fail the regex) while allowing `user/feature`.
  for (const segment of slug.split('/')) {
    if (segment === '.' || segment === '..') {
      throw new Error(
        `Invalid worktree name "${slug}": must not contain "." or ".." path segments`,
      )
    }
    if (!VALID_WORKTREE_SLUG_SEGMENT.test(segment)) {
      throw new Error(
        `Invalid worktree name "${slug}": each "/"-separated segment must be non-empty and contain only letters, digits, dots, underscores, and dashes`,
      )
    }
  }
}

// Helper function to create directories recursively
async function mkdirRecursive(dirPath: string): Promise<void> {
  await mkdir(dirPath, { recursive: true })
}

/**
 * Symlinks directories from the main repository to avoid duplication.
 * This prevents disk bloat from duplicating node_modules and other large directories.
 *
 * @param repoRootPath - Path to the main repository root
 * @param worktreePath - Path to the worktree directory
 * @param dirsToSymlink - Array of directory names to symlink (e.g., ['node_modules'])
 */
async function symlinkDirectories(
  repoRootPath: string,
  worktreePath: string,
  dirsToSymlink: string[],
): Promise<void> {
  for (const dir of dirsToSymlink) {
    // Validate directory doesn't escape repository boundaries
    if (
      containsPathTraversal(dir) ||
      isAbsolute(dir) ||
      dir.split(/[/\\]/).some(segment => /^\.\.[ .]*$/.test(segment))
    ) {
      logForDebugging(
        `Skipping symlink for "${dir}": path traversal or absolute path`,
        { level: 'warn' },
      )
      continue
    }

    const sourcePath = join(repoRootPath, dir)
    const destPath = join(worktreePath, dir)

    try {
      await symlink(sourcePath, destPath, 'dir')
      logForDebugging(
        `Symlinked ${dir} from main repository to worktree to avoid disk bloat`,
      )
    } catch (error) {
      const code = getErrnoCode(error)
      // ENOENT: source doesn't exist yet (expected - skip silently)
      // EEXIST: destination already exists (expected - skip silently)
      if (code !== 'ENOENT' && code !== 'EEXIST') {
        // Unexpected error (e.g., permission denied, unsupported platform)
        logForDebugging(
          `Failed to symlink ${dir} (${code ?? 'unknown'}): ${errorMessage(error)}`,
          { level: 'warn' },
        )
      }
    }
  }
}

export type WorktreeSession = {
  originalCwd: string
  worktreePath: string
  worktreeName: string
  worktreeBranch?: string
  originalBranch?: string
  originalHeadCommit?: string
  sessionId: string
  tmuxSessionName?: string
  hookBased?: boolean
  /** How long worktree creation took (unset when resuming an existing worktree). */
  creationDurationMs?: number
  /** True if git sparse-checkout was applied via settings.worktree.sparsePaths. */
  usedSparsePaths?: boolean
  /**
   * True when the session entered an existing linked worktree (EnterWorktree
   * with `path`) instead of creating one.
   */
  enteredExisting?: boolean
}

// Session state lives in the worktreeSession leaf module.
export { getCurrentWorktreeSession }

/**
 * Restore the worktree session on --resume. The caller must have already
 * verified the directory exists (via process.chdir) and set the bootstrap
 * state (cwd, originalCwd). Also records the worktree name for the exit
 * resume hint.
 */
export function restoreWorktreeSession(session: WorktreeSession | null): void {
  setCurrentWorktreeSession(session)
}

export function generateTmuxSessionName(
  repoPath: string,
  branch: string,
): string {
  const repoName = basename(repoPath)
  const combined = `${repoName}_${branch}`
  return combined.replace(/[/.]/g, '_')
}

type WorktreeCreateOptions = {
  /** Fetch and branch from `pull/<n>/head` */
  prNumber?: number
  /**
   * Branch from the repo's current HEAD instead of the default branch;
   * overrides the worktree.baseRef setting
   */
  fromHead?: boolean
  /** Directory used to locate the git repository (defaults to the cwd) */
  fromCwd?: string
}

type WorktreeCreateResult =
  | {
      worktreePath: string
      worktreeBranch: string
      headCommit: string
      existed: true
    }
  | {
      worktreePath: string
      worktreeBranch: string
      headCommit: string
      baseBranch: string
      existed: false
    }

function worktreesDir(repoRoot: string): string {
  return join(repoRoot, '.claude', 'worktrees')
}

// Flatten nested slugs (`user/feature` → `user+feature`) for both the branch
// name and the directory path. Nesting in either location is unsafe:
//   - git refs: `worktree-user` (file) vs `worktree-user/feature` (needs dir)
//     is a D/F conflict that git rejects.
//   - directory: `.claude/worktrees/user/feature/` lives inside the `user`
//     worktree; `git worktree remove` on the parent deletes children with
//     uncommitted work.
// `+` is valid in git branch names and filesystem paths but NOT in the
// slug-segment allowlist ([a-zA-Z0-9._-]), so the mapping is injective.
function flattenSlug(slug: string): string {
  return slug.replaceAll('/', '+')
}

export function worktreeBranchName(slug: string): string {
  return `worktree-${flattenSlug(slug)}`
}

function worktreePathFor(repoRoot: string, slug: string): string {
  return join(worktreesDir(repoRoot), flattenSlug(slug))
}

// Baseline commit file, written into the worktree's gitdir when the worktree
// is created.
const WORKTREE_BASELINE_FILE = 'CLAUDE_BASE'

/**
 * Resolve the gitdir of a linked worktree from its `.git` pointer file.
 */
async function readWorktreeGitDir(worktreePath: string): Promise<string | null> {
  try {
    const content = (await readFile(join(worktreePath, '.git'), 'utf-8')).trim()
    if (!content.startsWith('gitdir:')) {
      return null
    }
    return resolve(worktreePath, content.slice(7).trim())
  } catch {
    return null
  }
}

async function writeWorktreeBaseline(
  worktreePath: string,
  headCommit: string,
): Promise<void> {
  const gitDir = await readWorktreeGitDir(worktreePath)
  if (!gitDir) {
    logForDebugging(
      `[worktree] cannot write baseline: gitdir unresolvable for ${worktreePath}`,
    )
    return
  }
  try {
    await writeFile(join(gitDir, WORKTREE_BASELINE_FILE), headCommit, 'utf-8')
  } catch (e) {
    logForDebugging(`[worktree] failed to write baseline to ${gitDir}: ${e}`)
  }
}

async function readWorktreeBaseline(
  worktreePath: string,
): Promise<string | null> {
  const gitDir = await readWorktreeGitDir(worktreePath)
  if (!gitDir) {
    return null
  }
  try {
    const sha = (
      await readFile(join(gitDir, WORKTREE_BASELINE_FILE), 'utf-8')
    ).trim()
    return isValidGitSha(sha) ? sha : null
  } catch {
    return null
  }
}

/**
 * Creates a new git worktree for the given slug, or resumes it if it already exists.
 * Named worktrees reuse the same path across invocations, so the existence check
 * prevents unconditionally running `git fetch` (which can hang waiting for credentials)
 * on every resume.
 */
async function getOrCreateWorktree(
  repoRoot: string,
  slug: string,
  options?: WorktreeCreateOptions,
): Promise<WorktreeCreateResult> {
  const worktreePath = worktreePathFor(repoRoot, slug)
  const worktreeBranch = worktreeBranchName(slug)

  // Fast resume path: if the worktree already exists skip fetch and creation.
  // Read the .git pointer file directly (no subprocess, no upward walk) — a
  // subprocess `rev-parse HEAD` burns ~15ms on spawn overhead even for a 2ms
  // task, and the await yield lets background spawnSyncs pile on (seen at 55ms).
  const existingHead = await readWorktreeHeadSha(worktreePath)
  if (existingHead) {
    const baseline = await readWorktreeBaseline(worktreePath)
    return {
      worktreePath,
      worktreeBranch,
      headCommit: baseline ?? existingHead,
      existed: true,
    }
  }

  // HEAD unreadable but the dir's .git points at a gitdir that no longer
  // exists (ENOENT): an orphaned dir left behind by cleanup. Self-heal by
  // removing it; refuse when `git remote` / rev-parse / rev-list fail or the
  // branch has unpushed commits.
  const orphanGitDir = await readWorktreeGitDir(worktreePath)
  if (orphanGitDir) {
    let gitDirMissing = false
    try {
      await readdir(orphanGitDir)
    } catch (e) {
      gitDirMissing = isENOENT(e)
    }
    if (gitDirMissing) {
      const remotes = await execFileNoThrowWithCwd(gitExe(), ['remote'], {
        cwd: repoRoot,
      })
      if (remotes.code !== 0) {
        throw new Error(
          `Orphaned worktree dir at ${worktreePath} but \`git remote\` failed (${remotes.stderr.trim()}) — refusing to self-heal. Remove ${worktreePath} manually if it has no work to keep.`,
        )
      }
      const branchRef = await execFileNoThrowWithCwd(
        gitExe(),
        ['rev-parse', '--verify', '--quiet', worktreeBranch],
        { cwd: repoRoot },
      )
      if (branchRef.code !== 0 && branchRef.stderr.trim().length > 0) {
        throw new Error(
          `Orphaned worktree dir at ${worktreePath} but rev-parse on ${worktreeBranch} failed (${branchRef.stderr.trim()}) — refusing to self-heal. Remove ${worktreePath} manually if it has no work to keep.`,
        )
      }
      if (remotes.stdout.trim().length > 0 && branchRef.code === 0) {
        const unpushed = await execFileNoThrowWithCwd(
          gitExe(),
          ['rev-list', '--max-count=1', worktreeBranch, '--not', '--remotes'],
          { cwd: repoRoot },
        )
        if (unpushed.code !== 0) {
          throw new Error(
            `Orphaned worktree dir at ${worktreePath} but rev-list on ${worktreeBranch} failed (${unpushed.stderr.trim()}) — refusing to self-heal. Remove ${worktreePath} manually if it has no work to keep.`,
          )
        }
        if (unpushed.stdout.trim().length > 0) {
          throw new Error(
            `Orphaned worktree dir at ${worktreePath} but branch ${worktreeBranch} has unpushed commits — refusing to self-heal. Push or delete the branch, then retry.`,
          )
        }
      }
      try {
        await rm(worktreePath, { recursive: true, force: true })
        logForDebugging(
          `[worktree] removed orphaned worktree directory at ${worktreePath}`,
        )
      } catch (e) {
        throw new Error(
          `Cannot self-heal orphaned worktree at ${worktreePath}: ${errorMessage(e)}. Remove manually to proceed.`,
        )
      }
    }
  }

  // New worktree: fetch base branch then add
  await mkdir(worktreesDir(repoRoot), { recursive: true })

  // Env vars to prevent git/SSH from prompting for credentials (which hangs the CLI).
  // GIT_TERMINAL_PROMPT=0 prevents git from opening /dev/tty for credential prompts.
  // GIT_ASKPASS='' disables askpass GUI programs.
  // stdin: 'ignore' closes stdin so interactive prompts can't block.
  const fetchEnv = { ...process.env, ...GIT_NO_PROMPT_ENV }

  let baseBranch: string
  let baseSha: string | null = null
  const fromHead =
    options?.fromHead ??
    (!options?.prNumber && getInitialSettings().worktree?.baseRef === 'head')
  if (fromHead) {
    // Branch off the current checkout — no fetch, no default-branch lookup.
    baseBranch = 'HEAD'
  } else if (options?.prNumber) {
    const { code: prFetchCode, stderr: prFetchStderr } =
      await execFileNoThrowWithCwd(
        gitExe(),
        ['fetch', 'origin', `pull/${options.prNumber}/head`],
        { cwd: repoRoot, stdin: 'ignore', env: fetchEnv },
      )
    if (prFetchCode !== 0) {
      logFeatureBad(
        'git_worktree_create',
        'git_worktree_create_pr_fetch_failed',
      )
      throw new Error(
        `Failed to fetch PR #${options.prNumber}: ${prFetchStderr.trim() || 'PR may not exist or the repository may not have a remote named "origin"'}`,
      )
    }
    baseBranch = 'FETCH_HEAD'
  } else {
    // If origin/<branch> already exists locally, skip fetch. In large repos
    // (210k files, 16M objects) fetch burns ~6-8s on a local commit-graph
    // scan before even hitting the network. A slightly stale base is fine —
    // the user can pull in the worktree if they want latest.
    // resolveRef reads the loose/packed ref directly; when it succeeds we
    // already have the SHA, so the later rev-parse is skipped entirely.
    const [defaultBranch, gitDir] = await Promise.all([
      getDefaultBranch(),
      resolveGitDir(repoRoot),
    ])
    // A branch name starting with "-" would be read as a git option
    const branch =
      defaultBranch && !defaultBranch.startsWith('-') ? defaultBranch : 'HEAD'
    const originRef = `origin/${branch}`
    const originSha = gitDir
      ? await resolveRef(gitDir, `refs/remotes/origin/${branch}`)
      : null
    if (originSha) {
      baseBranch = originRef
      baseSha = originSha
    } else {
      const { code: fetchCode } = await execFileNoThrowWithCwd(
        gitExe(),
        ['fetch', 'origin', branch],
        { cwd: repoRoot, stdin: 'ignore', env: fetchEnv },
      )
      baseBranch = fetchCode === 0 ? originRef : 'HEAD'
    }
  }

  // For the fetch/PR-fetch paths we still need the SHA — the fs-only resolveRef
  // above only covers the "origin/<branch> already exists locally" case.
  if (!baseSha) {
    const { stdout, code: shaCode } = await execFileNoThrowWithCwd(
      gitExe(),
      ['rev-parse', baseBranch],
      { cwd: repoRoot },
    )
    if (shaCode !== 0) {
      logFeatureBad(
        'git_worktree_create',
        'git_worktree_create_revparse_failed',
      )
      throw new Error(
        `Failed to resolve base branch "${baseBranch}": git rev-parse failed`,
      )
    }
    baseSha = stdout.trim()
  }

  const sparsePaths = getInitialSettings().worktree?.sparsePaths
  const addArgs = ['worktree', 'add']
  if (sparsePaths?.length) {
    addArgs.push('--no-checkout')
  }
  // -B (not -b): reset any orphan branch left behind by a removed worktree dir.
  // Saves a `git branch -D` subprocess (~15ms spawn overhead) on every create.
  addArgs.push('--no-track', '-B', worktreeBranch, worktreePath, baseBranch)

  const { code: createCode, stderr: createStderr } =
    await execFileNoThrowWithCwd(gitExe(), addArgs, {
      cwd: repoRoot,
      env: { ...process.env, LC_ALL: 'C' },
    })
  if (createCode !== 0) {
    logFeatureBad('git_worktree_create', 'git_worktree_create_add_failed')
    const detail = createStderr.trim()
    const checkedOut = detail.match(
      /already used by worktree at ['"]?([^'"\n]+?)['"]?$/m,
    )
    if (checkedOut?.[1]) {
      const otherPath = checkedOut[1]
      throw new Error(
        `branch "${worktreeBranch}" for worktree "${slug}" is already checked out in a worktree at ${otherPath}. cd into that directory and run \`claude\`, remove it with \`git worktree remove ${otherPath}\`, or pass a different --worktree name.`,
      )
    }
    if (detail.includes('already exists')) {
      throw new Error(
        `worktree "${slug}" already exists at ${worktreePath} but cannot be reused (${detail}). Remove that directory (\`git worktree remove ${worktreePath}\` if it's a registered worktree, or \`rm -rf ${worktreePath}\` if it's a stray directory) or pass a different --worktree name.`,
      )
    }
    throw new Error(`Failed to create worktree: ${createStderr}`)
  }

  if (sparsePaths?.length) {
    // If sparse-checkout or checkout fail after --no-checkout, the worktree
    // is registered and HEAD is set but the working tree is empty. Next run's
    // fast-resume (rev-parse HEAD) would succeed and present a broken worktree
    // as "resumed". Tear it down before propagating the error.
    const tearDown = async (msg: string): Promise<never> => {
      await execFileNoThrowWithCwd(
        gitExe(),
        ['worktree', 'remove', '--force', worktreePath],
        { cwd: repoRoot },
      )
      throw new Error(msg)
    }
    const { code: sparseCode, stderr: sparseErr } =
      await execFileNoThrowWithCwd(
        gitExe(),
        ['sparse-checkout', 'set', '--cone', '--', ...sparsePaths],
        { cwd: worktreePath },
      )
    if (sparseCode !== 0) {
      logFeatureBad(
        'git_worktree_create',
        'git_worktree_create_sparse_set_failed',
      )
      await tearDown(`Failed to configure sparse-checkout: ${sparseErr}`)
    }
    const { code: coCode, stderr: coErr } = await execFileNoThrowWithCwd(
      gitExe(),
      ['checkout', 'HEAD'],
      { cwd: worktreePath },
    )
    if (coCode !== 0) {
      logFeatureBad(
        'git_worktree_create',
        'git_worktree_create_sparse_checkout_failed',
      )
      await tearDown(`Failed to checkout sparse worktree: ${coErr}`)
    }
  }

  await writeWorktreeBaseline(worktreePath, baseSha)
  return {
    worktreePath,
    worktreeBranch,
    headCommit: baseSha,
    baseBranch,
    existed: false,
  }
}

/**
 * Copy gitignored files specified in .worktreeinclude from base repo to worktree.
 *
 * Only copies files that are BOTH:
 * 1. Matched by patterns in .worktreeinclude (uses .gitignore syntax)
 * 2. Gitignored (not tracked by git)
 *
 * Uses `git ls-files --others --ignored --exclude-standard --directory` to list
 * gitignored entries with fully-ignored dirs collapsed to single entries (so large
 * build outputs like node_modules/ don't force a full tree walk), then filters
 * against .worktreeinclude patterns in-process using the `ignore` library. If a
 * .worktreeinclude pattern explicitly targets a path inside a collapsed directory,
 * that directory is expanded with a second scoped `ls-files` call.
 */
export async function copyWorktreeIncludeFiles(
  repoRoot: string,
  worktreePath: string,
): Promise<string[]> {
  let includeContent: string
  try {
    includeContent = await readFile(join(repoRoot, '.worktreeinclude'), 'utf-8')
  } catch {
    return []
  }

  const patterns = includeContent
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line.length > 0 && !line.startsWith('#'))
  if (patterns.length === 0) {
    return []
  }

  // Single pass with --directory: collapses fully-gitignored dirs (node_modules/,
  // .turbo/, etc.) into single entries instead of listing every file inside.
  // In a large repo this cuts ~500k entries/~7s down to ~hundreds of entries/~100ms.
  const gitignored = await execFileNoThrowWithCwd(
    gitExe(),
    ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory'],
    { cwd: repoRoot },
  )
  if (gitignored.code !== 0 || !gitignored.stdout.trim()) {
    return []
  }

  const entries = gitignored.stdout.trim().split('\n').filter(Boolean)
  const matcher = ignore().add(includeContent)

  // --directory emits collapsed dirs with a trailing slash; everything else is
  // an individual file.
  const collapsedDirs = entries.filter(e => e.endsWith('/'))
  const files = entries.filter(e => !e.endsWith('/') && matcher.ignores(e))

  // Edge case: a .worktreeinclude pattern targets a path inside a collapsed dir
  // (e.g. pattern `config/secrets/api.key` when all of `config/secrets/` is
  // gitignored with no tracked siblings). Expand only dirs where a pattern has
  // that dir as its explicit path prefix (stripping redundant leading `/`), the
  // dir falls under an anchored glob's literal prefix (e.g. `config/**/*.key`
  // expands `config/secrets/`), or the dir itself matches a pattern. We don't
  // expand for `**/` or anchorless patterns -- those match files in tracked dirs
  // (already listed individually) and expanding every collapsed dir for them
  // would defeat the perf win.
  const dirsToExpand = collapsedDirs.filter(dir => {
    if (
      patterns.some(p => {
        const normalized = p.startsWith('/') ? p.slice(1) : p
        // Literal prefix match: pattern starts with the collapsed dir path
        if (normalized.startsWith(dir)) return true
        // Anchored glob: dir falls under the pattern's literal (non-glob) prefix
        // e.g. `config/**/*.key` has literal prefix `config/` → expand `config/secrets/`
        const globIdx = normalized.search(/[*?[]/)
        if (globIdx > 0) {
          const literalPrefix = normalized.slice(0, globIdx)
          if (dir.startsWith(literalPrefix)) return true
        }
        return false
      })
    )
      return true
    if (matcher.ignores(dir.slice(0, -1))) return true
    return false
  })
  if (dirsToExpand.length > 0) {
    const expanded = await execFileNoThrowWithCwd(
      gitExe(),
      [
        'ls-files',
        '--others',
        '--ignored',
        '--exclude-standard',
        '--',
        ...dirsToExpand,
      ],
      { cwd: repoRoot },
    )
    if (expanded.code === 0 && expanded.stdout.trim()) {
      for (const f of expanded.stdout.trim().split('\n').filter(Boolean)) {
        if (matcher.ignores(f)) {
          files.push(f)
        }
      }
    }
  }
  const copied: string[] = []

  for (const relativePath of files) {
    const srcPath = join(repoRoot, relativePath)
    const destPath = join(worktreePath, relativePath)
    try {
      // copyFile would follow a symlink and copy whatever it points at
      if ((await lstat(srcPath)).isSymbolicLink()) {
        logForDebugging(
          `Skipping symlink in .worktreeinclude: ${relativePath}`,
          { level: 'warn' },
        )
        continue
      }
      await mkdir(dirname(destPath), { recursive: true })
      await copyFile(srcPath, destPath)
      copied.push(relativePath)
    } catch (e: unknown) {
      logForDebugging(
        `Failed to copy ${relativePath} to worktree: ${errorMessage(e)}`,
        { level: 'warn' },
      )
    }
  }

  if (copied.length > 0) {
    logForDebugging(
      `Copied ${copied.length} files from .worktreeinclude: ${copied.join(', ')}`,
    )
  }

  return copied
}

/**
 * Post-creation setup for a newly created worktree.
 * Propagates settings.local.json, configures git hooks, and symlinks directories.
 */
async function performPostCreationSetup(
  repoRoot: string,
  worktreePath: string,
): Promise<void> {
  // Copy settings.local.json to the worktree's .claude directory
  // This propagates local settings (which may contain secrets) to the worktree
  const localSettingsRelativePath =
    getRelativeSettingsFilePathForSource('localSettings')
  const sourceSettingsLocal = join(repoRoot, localSettingsRelativePath)
  try {
    const sourceStats = await lstat(sourceSettingsLocal)
    if (sourceStats.isSymbolicLink()) {
      logForDebugging(
        `Skipping symlinked settings.local.json: ${sourceSettingsLocal}`,
        { level: 'warn' },
      )
    } else {
      const destSettingsLocal = join(worktreePath, localSettingsRelativePath)
      await mkdirRecursive(dirname(destSettingsLocal))
      await copyFile(sourceSettingsLocal, destSettingsLocal)
      logForDebugging(
        `Copied settings.local.json to worktree: ${destSettingsLocal}`,
      )
    }
  } catch (e: unknown) {
    const code = getErrnoCode(e)
    if (code !== 'ENOENT') {
      logForDebugging(
        `Failed to copy settings.local.json: ${errorMessage(e)}`,
        { level: 'warn' },
      )
    }
  }

  // Configure the worktree to use hooks from the main repository
  // This solves issues with .husky and other git hooks that use relative paths
  const huskyPath = join(repoRoot, '.husky')
  const gitHooksPath = join(repoRoot, '.git', 'hooks')
  let hooksPath: string | null = null
  for (const candidatePath of [huskyPath, gitHooksPath]) {
    try {
      const s = await stat(candidatePath)
      if (s.isDirectory()) {
        hooksPath = candidatePath
        break
      }
    } catch {
      // Path doesn't exist or can't be accessed
    }
  }
  if (hooksPath) {
    // `git config` (no --worktree flag) writes to the main repo's .git/config,
    // shared by all worktrees. Once set, every subsequent worktree create is a
    // no-op — skip the subprocess (~14ms spawn) when the value already matches.
    const gitDir = await resolveGitDir(repoRoot)
    const configDir = gitDir ? ((await getCommonDir(gitDir)) ?? gitDir) : null
    const existing = configDir
      ? await parseGitConfigValue(configDir, 'core', null, 'hooksPath')
      : null
    if (existing !== hooksPath) {
      const { code: configCode, stderr: configError } =
        await execFileNoThrowWithCwd(
          gitExe(),
          ['config', 'core.hooksPath', hooksPath],
          { cwd: worktreePath },
        )
      if (configCode === 0) {
        logForDebugging(
          `Configured worktree to use hooks from main repository: ${hooksPath}`,
        )
      } else {
        logForDebugging(`Failed to configure hooks path: ${configError}`, {
          level: 'error',
        })
      }
    }
  }

  // Symlink directories to avoid disk bloat (opt-in via settings)
  const settings = getInitialSettings()
  const dirsToSymlink = settings.worktree?.symlinkDirectories ?? []
  if (dirsToSymlink.length > 0) {
    await symlinkDirectories(repoRoot, worktreePath, dirsToSymlink)
  }

  // Copy gitignored files specified in .worktreeinclude (best-effort)
  await copyWorktreeIncludeFiles(repoRoot, worktreePath)

  // The core.hooksPath config-set above is fragile: husky's prepare script
  // (`git config core.hooksPath .husky`) runs on every `bun install` and
  // resets the SHARED .git/config value back to relative, causing each
  // worktree to resolve to its OWN .husky/ again. The attribution hook
  // file isn't tracked (it's in .git/info/exclude), so fresh worktrees
  // don't have it. Install it directly into the worktree's .husky/ —
  // husky won't delete it (husky install is additive-only), and for
  // non-husky repos this resolves to the shared .git/hooks/ (idempotent).
  //
  // Pass the worktree-local .husky explicitly: getHooksDir would return
  // the absolute core.hooksPath we just set above (main repo's .husky),
  // not the worktree's — `git rev-parse --git-path hooks` echoes the config
  // value verbatim when it's absolute.
  if (feature('COMMIT_ATTRIBUTION')) {
    const worktreeHooksDir =
      hooksPath === huskyPath ? join(worktreePath, '.husky') : undefined
    void import('./postCommitAttribution.js')
      .then(m =>
        m
          .installPrepareCommitMsgHook(worktreePath, worktreeHooksDir)
          .catch(error => {
            logForDebugging(
              `Failed to install attribution hook in worktree: ${error}`,
            )
          }),
      )
      .catch(error => {
        // Dynamic import() itself rejected (module load failure). The inner
        // .catch above only handles installPrepareCommitMsgHook rejection —
        // without this outer handler an import failure would surface as an
        // unhandled promise rejection.
        logForDebugging(`Failed to load postCommitAttribution module: ${error}`)
      })
  }
}

/**
 * Parses a PR reference from a string.
 * Accepts GitHub-style PR URLs (e.g., https://github.com/owner/repo/pull/123,
 * or GHE equivalents like https://ghe.example.com/owner/repo/pull/123)
 * or `#N` format (e.g., #123).
 * Returns the PR number or null if the string is not a recognized PR reference.
 */
export function parsePRReference(input: string): number | null {
  // GitHub-style PR URL: https://<host>/owner/repo/pull/123 (with optional trailing slash, query, hash)
  // The /pull/N path shape is specific to GitHub — GitLab uses /-/merge_requests/N,
  // Bitbucket uses /pull-requests/N — so matching any host here is safe.
  const urlMatch = input.match(
    /^https?:\/\/[^/]+\/[^/]+\/[^/]+\/pull\/(\d+)\/?(?:[?#].*)?$/i,
  )
  if (urlMatch?.[1]) {
    return parseInt(urlMatch[1], 10)
  }

  // #N format
  const hashMatch = input.match(/^#(\d+)$/)
  if (hashMatch?.[1]) {
    return parseInt(hashMatch[1], 10)
  }

  return null
}

export async function isTmuxAvailable(): Promise<boolean> {
  const { code } = await execFileNoThrow('tmux', ['-V'])
  return code === 0
}

export function getTmuxInstallInstructions(): string {
  const platform = getPlatform()
  switch (platform) {
    case 'macos':
      return 'Install tmux with: brew install tmux'
    case 'linux':
    case 'wsl':
      return 'Install tmux with: sudo apt install tmux (Debian/Ubuntu) or sudo dnf install tmux (Fedora/RHEL)'
    case 'windows':
      return 'tmux is not natively available on Windows. Consider using WSL or Cygwin.'
    default:
      return 'Install tmux using your system package manager.'
  }
}

export async function createTmuxSessionForWorktree(
  sessionName: string,
  worktreePath: string,
): Promise<{ created: boolean; error?: string }> {
  const { code, stderr } = await execFileNoThrow('tmux', [
    'new-session',
    '-d',
    '-s',
    sessionName,
    '-c',
    worktreePath,
  ])

  if (code !== 0) {
    return { created: false, error: stderr }
  }

  return { created: true }
}

export async function killTmuxSession(sessionName: string): Promise<boolean> {
  const { code } = await execFileNoThrow('tmux', [
    'kill-session',
    '-t',
    sessionName,
  ])
  return code === 0
}

export async function createWorktreeForSession(
  sessionId: string,
  slug: string,
  tmuxSessionName?: string,
  options?: { prNumber?: number; fromHead?: boolean },
): Promise<WorktreeSession> {
  if (!checkHasTrustDialogAccepted()) {
    throw new Error(
      'Workspace trust not yet accepted. Run `claude` once in this directory and accept the trust dialog, then retry with --worktree.',
    )
  }

  // Must run before the hook branch below — hooks receive the raw slug as an
  // argument, and the git branch builds a path from it via path.join.
  validateWorktreeSlug(slug)

  const originalCwd = getCwd()
  let session: WorktreeSession

  // Try hook-based worktree creation first (allows user-configured VCS)
  if (hasWorktreeCreateHook()) {
    const hookResult = await executeWorktreeCreateHook(slug)
    logForDebugging(
      `Created hook-based worktree at: ${hookResult.worktreePath}`,
    )

    session = {
      originalCwd,
      worktreePath: hookResult.worktreePath,
      worktreeName: slug,
      sessionId,
      tmuxSessionName,
      hookBased: true,
    }
  } else {
    // Fall back to git worktree
    const gitRoot = findGitRoot(getCwd())
    if (!gitRoot) {
      logFeatureBad(
        'git_worktree_create',
        'git_worktree_create_not_git_repo',
      )
      throw new Error(
        'Cannot create a worktree: not in a git repository and no WorktreeCreate hooks are configured. ' +
          'Configure WorktreeCreate/WorktreeRemove hooks in settings.json to use worktree isolation with other VCS systems.',
      )
    }

    const originalBranch = await getBranch()

    const createStart = Date.now()
    const { worktreePath, worktreeBranch, headCommit, existed } =
      await getOrCreateWorktree(gitRoot, slug, options)

    let creationDurationMs: number | undefined
    if (existed) {
      logForDebugging(`Resuming existing worktree at: ${worktreePath}`)
    } else {
      logForDebugging(
        `Created worktree at: ${worktreePath} on branch: ${worktreeBranch}`,
      )
      await performPostCreationSetup(gitRoot, worktreePath)
      creationDurationMs = Date.now() - createStart
    }

    session = {
      originalCwd,
      worktreePath,
      worktreeName: slug,
      worktreeBranch,
      originalBranch,
      originalHeadCommit: headCommit,
      sessionId,
      tmuxSessionName,
      creationDurationMs,
      usedSparsePaths:
        (getInitialSettings().worktree?.sparsePaths?.length ?? 0) > 0,
    }
  }

  // Save to project config for persistence
  persistWorktreeSession(session)

  logFeatureOk('git_worktree_create')
  return session
}

/**
 * List the worktrees registered with the repository at repoRoot
 * (`git worktree list --porcelain`).
 */
export async function listRegisteredWorktrees(
  repoRoot: string,
): Promise<Array<{ worktreePath: string; worktreeBranch?: string }>> {
  const { code, stdout, stderr, error } = await execFileNoThrow(
    gitExe(),
    ['-C', repoRoot, 'worktree', 'list', '--porcelain'],
    { timeout: 10000 },
  )
  if (code !== 0) {
    throw new Error(
      `\`git -C ${repoRoot} worktree list\` failed: ${stderr.trim() || errorMessage(error) || `exit ${code}`}`,
    )
  }
  const worktrees: Array<{ worktreePath: string; worktreeBranch?: string }> =
    []
  let current: { worktreePath: string; worktreeBranch?: string } | null = null
  for (const line of stdout.split('\n')) {
    if (line.startsWith('worktree ')) {
      if (current) worktrees.push(current)
      current = { worktreePath: line.slice('worktree '.length) }
    } else if (line.startsWith('branch ') && current) {
      current.worktreeBranch = line
        .slice('branch '.length)
        .replace(/^refs\/heads\//, '')
    }
  }
  if (current) worktrees.push(current)
  return worktrees
}

/**
 * Enter an existing linked worktree of the current repository as this
 * session's worktree. The worktree is not created and is left in place when
 * the session exits it.
 */
export async function enterExistingWorktreeForSession(
  sessionId: string,
  worktreePath: string,
): Promise<WorktreeSession> {
  const originalCwd = getCwd()
  const gitRoot = findCanonicalGitRoot(originalCwd)
  if (!gitRoot) {
    throw new Error(
      'Cannot enter an existing worktree: the current directory is not in a git repository.',
    )
  }

  let resolvedPath: string
  let resolvedRoot: string
  let resolvedCwd: string
  try {
    resolvedPath = await realpath(resolve(originalCwd, worktreePath))
    resolvedRoot = await realpath(gitRoot)
    resolvedCwd = await realpath(originalCwd)
  } catch (error) {
    throw new Error(
      `Cannot enter worktree: ${worktreePath}: ${errorMessage(error)}`,
    )
  }
  if (resolvedPath === resolvedRoot) {
    throw new Error(
      `Cannot enter worktree: ${worktreePath} is the main working tree, not a linked worktree.`,
    )
  }
  if (resolvedPath === resolvedCwd) {
    throw new Error(
      `Cannot enter worktree: ${worktreePath} is the current working directory.`,
    )
  }

  const registered = await listRegisteredWorktrees(gitRoot)
  let match: (typeof registered)[number] | undefined
  for (const entry of registered) {
    try {
      if ((await realpath(entry.worktreePath)) === resolvedPath) {
        match = entry
        break
      }
    } catch {
      // Skip entries whose path can't be resolved
    }
  }
  if (!match) {
    throw new Error(
      `Cannot enter worktree: ${worktreePath} is not a registered worktree of ${gitRoot}. Run 'git -C ${gitRoot} worktree list' to see registered worktrees.`,
    )
  }

  const session: WorktreeSession = {
    originalCwd,
    worktreePath: resolvedPath,
    worktreeName: basename(resolvedPath),
    worktreeBranch: match.worktreeBranch,
    sessionId,
    enteredExisting: true,
  }
  persistWorktreeSession(session)
  return session
}

export async function keepWorktree(): Promise<void> {
  const session = getCurrentWorktreeSession()
  if (!session) {
    return
  }

  try {
    const { worktreePath, originalCwd, worktreeBranch } = session

    // Change back to original directory first
    process.chdir(originalCwd)

    // Clear the session but keep the worktree intact (the last worktree name
    // stays recorded for the exit resume hint)
    persistWorktreeSession(null)

    logForDebugging(
      `Linked worktree preserved at: ${worktreePath}${worktreeBranch ? ` on branch: ${worktreeBranch}` : ''}`,
    )
    logForDebugging(
      `You can continue working there by running: cd ${worktreePath}`,
    )
  } catch (error) {
    logForDebugging(`Error keeping worktree: ${error}`, {
      level: 'error',
    })
  }
}

export async function cleanupWorktree(): Promise<void> {
  const session = getCurrentWorktreeSession()
  if (!session) {
    return
  }

  try {
    const { worktreePath, originalCwd, worktreeBranch, hookBased } = session

    // Change back to original directory first
    process.chdir(originalCwd)

    // An existing worktree the session entered is left in place
    if (session.enteredExisting) {
      persistWorktreeSession(null)
      return
    }

    if (hookBased) {
      // Hook-based worktree: delegate cleanup to WorktreeRemove hook
      const hookRan = await executeWorktreeRemoveHook(worktreePath)
      if (hookRan) {
        logForDebugging(`Removed hook-based worktree at: ${worktreePath}`)
      } else {
        logForDebugging(
          `WorktreeRemove hook did not remove worktree, left at: ${worktreePath}`,
          { level: 'warn' },
        )
      }
    } else {
      // Git-based worktree: use git worktree remove.
      // Explicit cwd: process.chdir above does NOT update getCwd() (the state
      // CWD that execFileNoThrow defaults to). If the model cd'd to a non-repo
      // dir, the bare execFileNoThrow variant would fail silently here.
      const { code: removeCode, stderr: removeError } =
        await execFileNoThrowWithCwd(
          gitExe(),
          ['worktree', 'remove', '--force', worktreePath],
          { cwd: originalCwd },
        )
      let removed = removeCode === 0
      // Always sweep the directory afterwards; a successful rm counts as
      // removed even when git failed.
      await rm(worktreePath, { recursive: true, force: true }).then(
        () => {
          removed = true
        },
        e =>
          logForDebugging(
            `[worktree] residual dir cleanup failed for ${worktreePath}: ${e}`,
          ),
      )

      if (removeCode !== 0) {
        logForDebugging(
          removed
            ? `git worktree remove failed (${removeError.trim()}); rm sweep cleared ${worktreePath}`
            : `Failed to remove linked worktree: ${removeError}`,
          { level: removed ? 'debug' : 'error' },
        )
      } else {
        logForDebugging(`Removed linked worktree at: ${worktreePath}`)
      }
    }

    // Clear the last worktree name and the session
    clearLastWorktreeName()
    persistWorktreeSession(null)

    // Delete the temporary worktree branch (git-based only)
    if (!hookBased && worktreeBranch) {
      // Wait a bit to ensure git has released all locks
      await sleep(100)

      const { code: deleteBranchCode, stderr: deleteBranchError } =
        await execFileNoThrowWithCwd(
          gitExe(),
          ['branch', '-D', worktreeBranch],
          { cwd: originalCwd },
        )

      if (deleteBranchCode !== 0) {
        logForDebugging(
          `Could not delete worktree branch: ${deleteBranchError}`,
          { level: 'error' },
        )
      } else {
        logForDebugging(`Deleted worktree branch: ${worktreeBranch}`)
      }
    }

    logForDebugging('Linked worktree cleaned up completely')
  } catch (error) {
    logForDebugging(`Error cleaning up worktree: ${error}`, {
      level: 'error',
    })
  }
}

/**
 * Create a lightweight worktree for a subagent.
 * Reuses getOrCreateWorktree/performPostCreationSetup but does NOT touch
 * global session state (worktree session, process.chdir, project config).
 * Falls back to hook-based creation if not in a git repository.
 */
export async function createAgentWorktree(
  slug: string,
  options?: WorktreeCreateOptions,
): Promise<{
  worktreePath: string
  worktreeBranch?: string
  headCommit?: string
  gitRoot?: string
  hookBased?: boolean
}> {
  validateWorktreeSlug(slug)

  // Try hook-based worktree creation first (allows user-configured VCS)
  if (hasWorktreeCreateHook()) {
    const hookResult = await executeWorktreeCreateHook(slug)
    logForDebugging(
      `Created hook-based agent worktree at: ${hookResult.worktreePath}`,
    )
    // Report HEAD when the hook's worktree is a git checkout (undefined if
    // rev-parse fails) so callers can check it for changes.
    const head = await execFileNoThrowWithCwd(gitExe(), ['rev-parse', 'HEAD'], {
      cwd: hookResult.worktreePath,
    })

    logFeatureOk('git_worktree_create')
    return {
      worktreePath: hookResult.worktreePath,
      hookBased: true,
      headCommit: head.code === 0 ? head.stdout.trim() : undefined,
    }
  }

  // Fall back to git worktree
  // findCanonicalGitRoot (not findGitRoot) so agent worktrees always land in
  // the main repo's .claude/worktrees/ even when spawned from inside a session
  // worktree — otherwise they nest at <worktree>/.claude/worktrees/ and the
  // periodic cleanup (which scans the canonical root) never finds them.
  const gitRoot = findCanonicalGitRoot(options?.fromCwd ?? getCwd())
  if (!gitRoot) {
    logFeatureBad('git_worktree_create', 'git_worktree_create_not_git_repo')
    throw new Error(
      'Cannot create agent worktree: not in a git repository and no WorktreeCreate hooks are configured. ' +
        'Configure WorktreeCreate/WorktreeRemove hooks in settings.json to use worktree isolation with other VCS systems.',
    )
  }

  const { worktreePath, worktreeBranch, headCommit, existed } =
    await getOrCreateWorktree(gitRoot, slug, options)

  if (!existed) {
    logForDebugging(
      `Created agent worktree at: ${worktreePath} on branch: ${worktreeBranch}`,
    )
    await performPostCreationSetup(gitRoot, worktreePath)
    const lockResult = await execFileNoThrowWithCwd(
      gitExe(),
      [
        'worktree',
        'lock',
        '--reason',
        `claude agent ${slug} (pid ${process.pid})`,
        worktreePath,
      ],
      { cwd: gitRoot },
    )
    if (lockResult.code !== 0) {
      logForDebugging(
        `[worktree] failed to lock ${worktreePath}: ${lockResult.stderr.trim()}`,
      )
    }
  } else {
    // Bump mtime so the periodic stale-worktree cleanup doesn't consider this
    // worktree stale — the fast-resume path is read-only and leaves the original
    // creation-time mtime intact, which can be past the 30-day cutoff.
    const now = new Date()
    await utimes(worktreePath, now, now)
    logForDebugging(`Resuming existing agent worktree at: ${worktreePath}`)
  }

  logFeatureOk('git_worktree_create')
  return { worktreePath, worktreeBranch, headCommit, gitRoot }
}

/**
 * Report uncommitted changes and commits made since `headCommit` in a worktree.
 * Without a baseline commit only the working tree is checked. A failing git
 * command is reported as dirty with gitError set.
 */
export async function getAgentWorktreeChanges(
  worktreePath: string,
  headCommit?: string,
): Promise<{ dirty: boolean; commitsAhead: number; gitError?: boolean }> {
  const status = await execFileNoThrowWithCwd(
    gitExe(),
    ['status', '--porcelain'],
    { cwd: worktreePath },
  )
  if (status.code !== 0) {
    return { dirty: true, commitsAhead: 0, gitError: true }
  }
  const dirty = status.stdout.trim().length > 0
  if (!headCommit) {
    return { dirty, commitsAhead: 0 }
  }

  const revList = await execFileNoThrowWithCwd(
    gitExe(),
    ['rev-list', '--count', `${headCommit}..HEAD`],
    { cwd: worktreePath },
  )
  if (revList.code !== 0) {
    return { dirty: true, commitsAhead: 0, gitError: true }
  }
  return {
    dirty,
    commitsAhead: parseInt(revList.stdout.trim(), 10) || 0,
  }
}

/**
 * Remove a worktree created by createAgentWorktree.
 * For git-based worktrees, removes the worktree directory and deletes the temporary branch,
 * unless the worktree has uncommitted changes and `source` is not an exit or a forced job
 * delete (returns false then).
 * For hook-based worktrees, delegates to the WorktreeRemove hook.
 * Must be called with the main repo's git root (for git worktrees), not the worktree path,
 * since the worktree directory is deleted during this operation.
 */
export async function removeAgentWorktree(
  worktreePath: string,
  worktreeBranch?: string,
  gitRoot?: string,
  hookBased?: boolean,
  source: string = 'unknown',
): Promise<boolean> {
  if (hookBased) {
    const hookRan = await executeWorktreeRemoveHook(worktreePath)
    if (hookRan) {
      logEvent('tengu_worktree_removed', {
        source:
          source as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        changed_files: 0,
        commits: 0,
        hook_based: true,
      })
      logForDebugging(`Removed hook-based agent worktree at: ${worktreePath}`)
    } else {
      logForDebugging(
        `WorktreeRemove hook did not remove agent worktree, left at: ${worktreePath}`,
        { level: 'warn' },
      )
    }
    return hookRan
  }

  if (!gitRoot) {
    logForDebugging('Cannot remove agent worktree: no git root provided', {
      level: 'error',
    })
    return false
  }

  const status = await execFileNoThrowWithCwd(
    gitExe(),
    ['status', '--porcelain'],
    { cwd: worktreePath },
  )
  const changedFiles =
    status.code === 0 && status.stdout.trim()
      ? countCharInString(status.stdout.trim(), '\n') + 1
      : 0
  // Uncommitted changes keep the worktree, except for the exit sources and a
  // forced job delete
  if (
    changedFiles > 0 &&
    source !== 'exit_tool' &&
    source !== 'exit_dialog' &&
    source !== 'job_delete_force'
  ) {
    logForDebugging(
      `removeAgentWorktree: aborted ${source} removal — ${changedFiles} changed file(s) would be lost, kept ${worktreePath}`,
      { level: 'warn' },
    )
    logEvent('tengu_worktree_removed', {
      source:
        source as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      changed_files: changedFiles,
      commits: 0,
      aborted: 1,
    })
    return false
  }

  await execFileNoThrowWithCwd(gitExe(), ['worktree', 'unlock', worktreePath], {
    cwd: gitRoot,
  })

  // Run from the main repo root, not the worktree (which we're about to delete)
  const { code: removeCode, stderr: removeError } =
    await execFileNoThrowWithCwd(
      gitExe(),
      ['worktree', 'remove', '--force', worktreePath],
      { cwd: gitRoot },
    )
  // Always sweep the directory afterwards; a successful rm lets the branch
  // deletion proceed even when git failed.
  let swept = true
  try {
    await rm(worktreePath, { recursive: true, force: true })
  } catch (e) {
    swept = false
    logForDebugging(
      `[worktree] residual dir cleanup failed for ${worktreePath}: ${e}`,
    )
  }

  if (removeCode !== 0) {
    logForDebugging(
      swept
        ? `git worktree remove failed (${removeError.trim()}); rm sweep cleared ${worktreePath}`
        : `Failed to remove agent worktree: ${removeError}`,
      { level: swept ? 'debug' : 'error' },
    )
    if (!swept) return false
  } else {
    logForDebugging(`Removed agent worktree at: ${worktreePath}`)
  }

  logEvent('tengu_worktree_removed', {
    source:
      source as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    changed_files: changedFiles,
    commits: 0,
  })

  if (!worktreeBranch) {
    return true
  }

  // Delete the temporary worktree branch from the main repo
  const { code: deleteBranchCode, stderr: deleteBranchError } =
    await execFileNoThrowWithCwd(gitExe(), ['branch', '-D', worktreeBranch], {
      cwd: gitRoot,
    })

  if (deleteBranchCode !== 0) {
    logForDebugging(
      `Could not delete agent worktree branch: ${deleteBranchError}`,
      { level: 'error' },
    )
  }
  return true
}

/** Worktree slug of an isolated subagent. */
export function agentWorktreeSlug(agentId: string): string {
  return `agent-${agentId}`
}

/**
 * True when the worktree's current branch has an upstream that is gone and
 * `git rev-list --cherry-pick --right-only <baseRef>...HEAD` finds no commit
 * of its own.
 */
async function isMergedWithUpstreamGone(
  worktreePath: string,
  baseRef: string,
): Promise<boolean> {
  const head = await execFileNoThrowWithCwd(
    gitExe(),
    ['symbolic-ref', '-q', 'HEAD'],
    { cwd: worktreePath },
  )
  const ref = head.stdout.trim()
  if (head.code !== 0 || !ref) return false
  const track = await execFileNoThrowWithCwd(
    gitExe(),
    ['for-each-ref', '--format=%(upstream:track,nobracket)', ref],
    { cwd: worktreePath },
  )
  if (track.code !== 0 || track.stdout.trim() !== 'gone') return false
  const unique = await execFileNoThrowWithCwd(
    gitExe(),
    [
      'rev-list',
      '--cherry-pick',
      '--right-only',
      '--no-merges',
      '--max-count=1',
      `${baseRef}...HEAD`,
    ],
    { cwd: worktreePath },
  )
  return unique.code === 0 && unique.stdout.trim().length === 0
}

/**
 * origin's default branch: refs/remotes/origin/HEAD, else origin/main or
 * origin/master if present, else null.
 */
async function getOriginDefaultBranch(
  repoRoot: string,
): Promise<string | null> {
  const head = await execFileNoThrowWithCwd(
    gitExe(),
    ['symbolic-ref', '-q', '--short', 'refs/remotes/origin/HEAD'],
    { cwd: repoRoot },
  )
  if (head.code === 0 && head.stdout.trim()) return head.stdout.trim()
  for (const candidate of ['origin/main', 'origin/master']) {
    const verify = await execFileNoThrowWithCwd(
      gitExe(),
      ['rev-parse', '--verify', '-q', candidate],
      { cwd: repoRoot },
    )
    if (verify.code === 0) return candidate
  }
  return null
}

/**
 * Slug patterns for throwaway worktrees created by AgentTool (`agent-a<16hex>`
 * from agentWorktreeSlug, and the shorter `agent-a<7hex>` form), WorkflowTool
 * (`wf_<runId>-<idx>` where runId is randomUUID().slice(0,12) = 8 hex + `-` +
 * 3 hex), and bridgeMain
 * (`bridge-<safeFilenameId>`). These leak when the parent process is killed
 * (Ctrl+C, ESC, crash) before their in-process cleanup runs. Exact-shape
 * patterns avoid sweeping user-named EnterWorktree slugs like `wf-myfeature`.
 */
const EPHEMERAL_WORKTREE_PATTERNS = [
  /^agent-a[0-9a-f]{16}$/,
  /^agent-a[0-9a-f]{7}$/,
  /^wf_[0-9a-f]{8}-[0-9a-f]{3}-\d+$/,
  // Legacy wf-<idx> slugs from before workflowRunId disambiguation — kept so
  // the 30-day sweep still cleans up worktrees leaked by older builds.
  /^wf-\d+$/,
  // Real bridge slugs are `bridge-${safeFilenameId(sessionId)}`.
  /^bridge-[A-Za-z0-9_]+(-[A-Za-z0-9_]+)*$/,
  // Template job worktrees: job-<templateName>-<8hex>. Prefix distinguishes
  // from user-named EnterWorktree slugs that happen to end in 8 hex.
  /^job-[a-zA-Z0-9._-]{1,55}-[0-9a-f]{8}$/,
  // Background session worktrees: bg-<name>-<8hex>.
  /^bg-[a-zA-Z0-9._-]{1,55}-[0-9a-f]{8}$/,
]

/**
 * Remove stale agent/workflow worktrees older than cutoffDate.
 *
 * Safety:
 * - Only touches slugs matching ephemeral patterns (never user-named worktrees)
 * - Skips the current session's worktree
 * - Fail-closed: skips if git status fails or shows any changes, untracked
 *   files included
 * - Fail-closed: skips if any commits aren't reachable from a remote, unless
 *   HEAD is still at the commit the worktree was created from, or the
 *   branch's upstream is gone and its commits are already in origin's default
 *   branch (isMergedWithUpstreamGone)
 *
 * `git worktree remove --force` handles both the directory and git's internal
 * worktree tracking; removeAgentWorktree then rm-sweeps the directory, so an
 * orphaned dir git doesn't recognize as a worktree is removed too.
 */
export async function cleanupStaleAgentWorktrees(
  cutoffDate: Date,
): Promise<number> {
  const gitRoot = findCanonicalGitRoot(getCwd())
  if (!gitRoot) {
    return 0
  }

  const dir = worktreesDir(gitRoot)
  let entries: string[]
  try {
    entries = await readdir(dir)
  } catch {
    return 0
  }

  const cutoffMs = cutoffDate.getTime()
  const currentPath = getCurrentWorktreeSession()?.worktreePath
  const defaultBranch = await getOriginDefaultBranch(gitRoot)
  let removed = 0

  for (const slug of entries) {
    if (!EPHEMERAL_WORKTREE_PATTERNS.some(p => p.test(slug))) {
      continue
    }

    const worktreePath = join(dir, slug)
    if (currentPath === worktreePath) {
      continue
    }

    let mtimeMs: number
    try {
      mtimeMs = (await stat(worktreePath)).mtimeMs
    } catch {
      continue
    }
    if (mtimeMs >= cutoffMs) {
      continue
    }

    // Both checks must succeed. Non-zero exit (corrupted worktree, git not
    // recognizing it, etc.) means skip — we don't know what's in there. Any
    // status output means skip; unpushed commits mean skip unless HEAD is at
    // the creation baseline or the branch is merged with its upstream gone.
    const [status, unpushed] = await Promise.all([
      execFileNoThrowWithCwd(
        gitExe(),
        ['--no-optional-locks', 'status', '--porcelain'],
        { cwd: worktreePath },
      ),
      execFileNoThrowWithCwd(
        gitExe(),
        ['rev-list', '--max-count=1', 'HEAD', '--not', '--remotes'],
        { cwd: worktreePath },
      ),
    ])
    if (status.code !== 0 || status.stdout.trim().length > 0) {
      continue
    }
    if (unpushed.code !== 0) {
      continue
    }
    if (unpushed.stdout.trim().length > 0) {
      const [head, baseline] = await Promise.all([
        execFileNoThrowWithCwd(gitExe(), ['rev-parse', 'HEAD'], {
          cwd: worktreePath,
        }),
        readWorktreeBaseline(worktreePath),
      ])
      const atBaseline =
        head.code === 0 &&
        baseline !== null &&
        head.stdout.trim() === baseline
      if (
        !atBaseline &&
        (defaultBranch === null ||
          !(await isMergedWithUpstreamGone(worktreePath, defaultBranch)))
      ) {
        continue
      }
    }

    if (
      await removeAgentWorktree(
        worktreePath,
        worktreeBranchName(slug),
        gitRoot,
        false,
        'stale_cleanup',
      )
    ) {
      removed++
    }
  }

  if (removed > 0) {
    await execFileNoThrowWithCwd(gitExe(), ['worktree', 'prune'], {
      cwd: gitRoot,
    })
    logForDebugging(
      `cleanupStaleAgentWorktrees: removed ${removed} stale worktree(s)`,
    )
  }
  return removed
}

/**
 * Check whether a worktree has uncommitted changes or new commits since creation.
 * Returns true if there are uncommitted changes (dirty working tree), if commits
 * were made on the worktree branch since `headCommit`, or if git commands fail
 * — callers use this to decide whether to remove a worktree, so fail-closed.
 */
export async function hasWorktreeChanges(
  worktreePath: string,
  headCommit: string,
): Promise<boolean> {
  const { dirty, commitsAhead } = await getAgentWorktreeChanges(
    worktreePath,
    headCommit,
  )
  return dirty || commitsAhead > 0
}

/**
 * Fast-path handler for --worktree --tmux.
 * Creates the worktree and execs into tmux running Claude inside.
 * This is called early in cli.tsx before loading the full CLI.
 */
export async function execIntoTmuxWorktree(args: string[]): Promise<{
  handled: boolean
  error?: string
}> {
  // Check platform - tmux doesn't work on Windows
  if (process.platform === 'win32') {
    return {
      handled: false,
      error: 'Error: --tmux is not supported on Windows',
    }
  }

  if (!checkHasTrustDialogAccepted()) {
    return {
      handled: false,
      error:
        'Workspace trust not yet accepted. Run `claude` once in this directory and accept the trust dialog, then retry with --worktree.',
    }
  }

  // Check if tmux is available
  const tmuxCheck = await execFileNoThrow('tmux', ['-V'])
  if (tmuxCheck.code !== 0) {
    const installHint =
      process.platform === 'darwin'
        ? 'Install tmux with: brew install tmux'
        : 'Install tmux with: sudo apt install tmux'
    return {
      handled: false,
      error: `Error: tmux is not installed. ${installHint}`,
    }
  }

  // Parse worktree name and tmux mode from args
  let worktreeName: string | undefined
  let forceClassicTmux = false
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (!arg) continue
    if (arg === '-w' || arg === '--worktree') {
      // Check if next arg exists and isn't another flag
      const next = args[i + 1]
      if (next && !next.startsWith('-')) {
        worktreeName = next
      }
    } else if (arg.startsWith('--worktree=')) {
      worktreeName = arg.slice('--worktree='.length)
    } else if (arg === '--tmux=classic') {
      forceClassicTmux = true
    }
  }

  // Check if worktree name is a PR reference
  let prNumber: number | null = null
  if (worktreeName) {
    prNumber = parsePRReference(worktreeName)
    if (prNumber !== null) {
      worktreeName = `pr-${prNumber}`
    }
  }

  // Generate a slug if no name provided
  if (!worktreeName) {
    const adjectives = ['swift', 'bright', 'calm', 'keen', 'bold']
    const nouns = ['fox', 'owl', 'elm', 'oak', 'ray']
    const adj = adjectives[Math.floor(Math.random() * adjectives.length)]
    const noun = nouns[Math.floor(Math.random() * nouns.length)]
    const suffix = Math.random().toString(36).slice(2, 6)
    worktreeName = `${adj}-${noun}-${suffix}`
  }

  // worktreeName is joined into worktreeDir via path.join below; apply the
  // same allowlist used by the in-session worktree tool so the constraint
  // holds uniformly regardless of entry point.
  try {
    validateWorktreeSlug(worktreeName)
  } catch (e) {
    return {
      handled: false,
      error: `Error: ${errorMessage(e)}`,
    }
  }

  // Mirror createWorktreeForSession(): hook takes precedence over git so the
  // WorktreeCreate hook substitutes the VCS backend for this fast-path too
  // (anthropics/claude-code#39281). Git path below runs only when no hook.
  let worktreeDir: string
  let repoName: string
  if (hasWorktreeCreateHook()) {
    try {
      const hookResult = await executeWorktreeCreateHook(worktreeName)
      worktreeDir = hookResult.worktreePath
    } catch (error) {
      return {
        handled: false,
        error: `Error: ${errorMessage(error)}`,
      }
    }
    repoName = basename(findCanonicalGitRoot(getCwd()) ?? getCwd())
    // biome-ignore lint/suspicious/noConsole: intentional console output
    console.log(`Using worktree via hook: ${worktreeDir}`)
  } else {
    // Get main git repo root (resolves through worktrees)
    const repoRoot = findCanonicalGitRoot(getCwd())
    if (!repoRoot) {
      return {
        handled: false,
        error: 'Error: --worktree requires a git repository',
      }
    }

    repoName = basename(repoRoot)
    worktreeDir = worktreePathFor(repoRoot, worktreeName)

    // Create or resume worktree
    try {
      const result = await getOrCreateWorktree(
        repoRoot,
        worktreeName,
        prNumber !== null ? { prNumber } : undefined,
      )
      if (!result.existed) {
        // biome-ignore lint/suspicious/noConsole: intentional console output
        console.log(
          `Created worktree: ${worktreeDir} (based on ${result.baseBranch})`,
        )
        await performPostCreationSetup(repoRoot, worktreeDir)
      }
    } catch (error) {
      return {
        handled: false,
        error: `Error: ${errorMessage(error)}`,
      }
    }
  }

  // Sanitize for tmux session name (replace / and . with _)
  const tmuxSessionName =
    `${repoName}_${worktreeBranchName(worktreeName)}`.replace(/[/.]/g, '_')

  // Build new args without --tmux and --worktree (we're already in the worktree)
  const newArgs: string[] = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (!arg) continue
    if (arg === '--tmux' || arg === '--tmux=classic') continue
    if (arg === '-w' || arg === '--worktree') {
      // Skip the flag and its value if present
      const next = args[i + 1]
      if (next && !next.startsWith('-')) {
        i++ // Skip the value too
      }
      continue
    }
    if (arg.startsWith('--worktree=')) continue
    newArgs.push(arg)
  }

  // Get tmux prefix for user guidance
  let tmuxPrefix = 'C-b' // default
  const prefixResult = await execFileNoThrow('tmux', [
    'show-options',
    '-g',
    'prefix',
  ])
  if (prefixResult.code === 0 && prefixResult.stdout) {
    const match = prefixResult.stdout.match(/prefix\s+(\S+)/)
    if (match?.[1]) {
      tmuxPrefix = match[1]
    }
  }

  // Check if tmux prefix conflicts with Claude keybindings
  // Claude binds: ctrl+b (task:background), ctrl+c, ctrl+d, ctrl+t, ctrl+o, ctrl+r, ctrl+s, ctrl+g, ctrl+e
  const claudeBindings = [
    'C-b',
    'C-c',
    'C-d',
    'C-t',
    'C-o',
    'C-r',
    'C-s',
    'C-g',
    'C-e',
  ]
  const prefixConflicts = claudeBindings.includes(tmuxPrefix)

  // Set env vars for the inner Claude to display tmux info in welcome message
  const tmuxEnv = {
    ...process.env,
    CLAUDE_CODE_TMUX_SESSION: tmuxSessionName,
    CLAUDE_CODE_TMUX_PREFIX: tmuxPrefix,
    CLAUDE_CODE_TMUX_PREFIX_CONFLICTS: prefixConflicts ? '1' : '',
  }

  // Check if session already exists
  const hasSessionResult = await execFileNoThrow('tmux', [
    'has-session',
    '-t',
    tmuxSessionName,
  ])
  const sessionExists = hasSessionResult.code === 0

  // Check if we're already inside a tmux session
  const isAlreadyInTmux = Boolean(process.env.TMUX)

  // Use tmux control mode (-CC) for native iTerm2 tab/pane integration
  // This lets users use iTerm2's UI instead of learning tmux keybindings
  // Use --tmux=classic to force traditional tmux even in iTerm2
  // Control mode doesn't make sense when already in tmux (would need to switch-client)
  const useControlMode = isInITerm2() && !forceClassicTmux && !isAlreadyInTmux
  const tmuxGlobalArgs = useControlMode ? ['-CC'] : []

  // Print hint about iTerm2 preferences when using control mode
  if (useControlMode && !sessionExists) {
    const y = chalk.yellow
    // biome-ignore lint/suspicious/noConsole: intentional user guidance
    console.log(
      `\n${y('╭─ iTerm2 Tip ────────────────────────────────────────────────────────╮')}\n` +
        `${y('│')} To open as a tab instead of a new window:                           ${y('│')}\n` +
        `${y('│')} iTerm2 > Settings > General > tmux > "Tabs in attaching window"     ${y('│')}\n` +
        `${y('╰─────────────────────────────────────────────────────────────────────╯')}\n`,
    )
  }

  // For ants in claude-cli-internal, set up dev panes (watch + start)
  const isAnt = process.env.USER_TYPE === 'ant'
  const isClaudeCliInternal = repoName === 'claude-cli-internal'
  const shouldSetupDevPanes = isAnt && isClaudeCliInternal && !sessionExists

  if (shouldSetupDevPanes) {
    // Create detached session with Claude in first pane
    await execFileNoThrowWithCwd(
      'tmux',
      [
        'new-session',
        '-d', // detached
        '-s',
        tmuxSessionName,
        '-c',
        worktreeDir,
        '--',
        process.execPath,
        ...newArgs,
      ],
      { cwd: worktreeDir, env: tmuxEnv },
    )

    // Split horizontally and run watch
    await execFileNoThrowWithCwd(
      'tmux',
      ['split-window', '-h', '-t', tmuxSessionName, '-c', worktreeDir],
      { cwd: worktreeDir },
    )
    await execFileNoThrowWithCwd(
      'tmux',
      ['send-keys', '-t', tmuxSessionName, 'bun run watch', 'Enter'],
      { cwd: worktreeDir },
    )

    // Split vertically and run start
    await execFileNoThrowWithCwd(
      'tmux',
      ['split-window', '-v', '-t', tmuxSessionName, '-c', worktreeDir],
      { cwd: worktreeDir },
    )
    await execFileNoThrowWithCwd(
      'tmux',
      ['send-keys', '-t', tmuxSessionName, 'bun run start'],
      { cwd: worktreeDir },
    )

    // Select the first pane (Claude)
    await execFileNoThrowWithCwd(
      'tmux',
      ['select-pane', '-t', `${tmuxSessionName}:0.0`],
      { cwd: worktreeDir },
    )

    // Attach or switch to the session
    if (isAlreadyInTmux) {
      // Switch to sibling session (avoid nesting)
      await execaSafe('tmux', ['switch-client', '-t', tmuxSessionName], {
        stdio: 'inherit',
        cwd: worktreeDir,
        reject: false,
      })
    } else {
      // Attach to the session
      await execaSafe(
        'tmux',
        [...tmuxGlobalArgs, 'attach-session', '-t', tmuxSessionName],
        {
          stdio: 'inherit',
          cwd: worktreeDir,
          reject: false,
        },
      )
    }
  } else {
    // Standard behavior: create or attach
    if (isAlreadyInTmux) {
      // Already in tmux - create detached session, then switch to it (sibling)
      // Check if session already exists first
      if (sessionExists) {
        // Just switch to existing session
        await execaSafe('tmux', ['switch-client', '-t', tmuxSessionName], {
          stdio: 'inherit',
          cwd: worktreeDir,
          reject: false,
        })
      } else {
        // Create new detached session
        await execFileNoThrowWithCwd(
          'tmux',
          [
            'new-session',
            '-d', // detached
            '-s',
            tmuxSessionName,
            '-c',
            worktreeDir,
            '--',
            process.execPath,
            ...newArgs,
          ],
          { cwd: worktreeDir, env: tmuxEnv },
        )

        // Switch to the new session
        await execaSafe('tmux', ['switch-client', '-t', tmuxSessionName], {
          stdio: 'inherit',
          cwd: worktreeDir,
          reject: false,
        })
      }
    } else {
      // Not in tmux - create and attach (original behavior)
      const tmuxArgs = [
        ...tmuxGlobalArgs,
        'new-session',
        '-A', // Attach if exists, create if not
        '-s',
        tmuxSessionName,
        '-c',
        worktreeDir,
        '--', // Separator before command
        process.execPath,
        ...newArgs,
      ]

      await execaSafe('tmux', tmuxArgs, {
        stdio: 'inherit',
        cwd: worktreeDir,
        env: tmuxEnv,
        reject: false,
      })
    }
  }

  return { handled: true }
}
