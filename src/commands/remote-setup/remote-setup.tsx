import * as React from 'react'
import { useEffect, useRef, useState } from 'react'
import { ConfirmSelect } from '../../components/design-system/ConfirmSelect.js'
import { Dialog } from '../../components/design-system/Dialog.js'
import { LoadingState } from '../../components/design-system/LoadingState.js'
import { Box, Text } from '../../ink.js'
import {
  logEvent,
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS as SafeString,
} from '../../services/analytics/index.js'
import type { LocalJSXCommandOnDone } from '../../types/command.js'
import { openBrowser } from '../../utils/browser.js'
import { logForDebugging } from '../../utils/debug.js'
import { getGhAuthStatus } from '../../utils/github/ghAuthStatus.js'
import { execaSafe } from '../../utils/safeExeca.js'
import {
  createDefaultCloudEnvironment,
  fetchEnvironments,
} from '../../utils/teleport/environments.js'
import {
  getCodeWebUrl,
  getExistingGithubAuthSource,
  type ImportTokenError,
  importGithubToken,
  isSignedIn,
  RedactedGithubToken,
} from './api.js'

type CheckResult =
  | { status: 'not_signed_in' }
  | { status: 'has_gh_token'; token: RedactedGithubToken }
  | { status: 'gh_not_installed' }
  | { status: 'gh_not_authenticated' }

async function checkLoginState(): Promise<CheckResult> {
  if (!(await isSignedIn())) {
    return { status: 'not_signed_in' }
  }

  const ghStatus = await getGhAuthStatus()
  if (ghStatus === 'not_installed') {
    return { status: 'gh_not_installed' }
  }
  if (ghStatus === 'not_authenticated') {
    return { status: 'gh_not_authenticated' }
  }

  // ghStatus === 'authenticated'. getGhAuthStatus spawns with stdout:'ignore'
  // (telemetry-safe); spawn once more with stdout:'pipe' to read the token.
  const { stdout } = await execaSafe('gh', ['auth', 'token'], {
    stdout: 'pipe',
    stderr: 'ignore',
    timeout: 5000,
    reject: false,
  })
  const trimmed = stdout.trim()
  if (!trimmed) {
    return { status: 'gh_not_authenticated' }
  }
  return { status: 'has_gh_token', token: new RedactedGithubToken(trimmed) }
}

function errorMessage(err: ImportTokenError, codeUrl: string): string {
  switch (err.kind) {
    case 'not_signed_in':
      return `Login failed. Please visit ${codeUrl} and login using the GitHub App`
    case 'invalid_token':
      return 'GitHub rejected that token. Run `gh auth login` and try again.'
    case 'server':
      return `Server error (${err.status}). Try again in a moment.`
    case 'network':
      return "Couldn't reach the server. Check your connection."
  }
}

type Step =
  | { name: 'checking' }
  | { name: 'confirm'; token: RedactedGithubToken; existingOAuth: boolean }
  | { name: 'uploading' }

function Web({ onDone }: { onDone: LocalJSXCommandOnDone }) {
  const [step, setStep] = useState<Step>({ name: 'checking' })
  // Once set, the results of steps still in flight are dropped
  const cancelledRef = useRef(false)

  useEffect(() => {
    logEvent('tengu_remote_setup_started', {})
    void checkLoginState().then(async result => {
      if (cancelledRef.current) return
      switch (result.status) {
        case 'not_signed_in':
          logEvent('tengu_remote_setup_result', {
            result: 'not_signed_in' as SafeString,
          })
          onDone('Not signed in to Claude. Run /login first.')
          return
        case 'gh_not_installed':
        case 'gh_not_authenticated': {
          const url = `${getCodeWebUrl()}/onboarding?step=alt-auth`
          await openBrowser(url)
          if (cancelledRef.current) return
          logEvent('tengu_remote_setup_result', {
            result: result.status as SafeString,
          })
          onDone(
            result.status === 'gh_not_installed'
              ? `GitHub CLI not found. Install it via https://cli.github.com/, then run \`gh auth login\`, or connect GitHub on the web: ${url}`
              : `GitHub CLI not authenticated. Run \`gh auth login\` and try again, or connect GitHub on the web: ${url}`,
          )
          return
        }
        case 'has_gh_token': {
          const authSource = await getExistingGithubAuthSource()
          if (cancelledRef.current) return
          setStep({
            name: 'confirm',
            token: result.token,
            existingOAuth: authSource === 'oauth',
          })
        }
      }
    })
    // onDone is stable across renders; intentionally not in deps.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const handleCancel = () => {
    cancelledRef.current = true
    logEvent('tengu_remote_setup_result', {
      result: 'cancelled' as SafeString,
    })
    onDone()
  }

  const handleConfirm = async (token: RedactedGithubToken) => {
    setStep({ name: 'uploading' })

    const result = await importGithubToken(token)
    if (cancelledRef.current) return
    if (!result.ok) {
      logEvent('tengu_remote_setup_result', {
        result: 'import_failed' as SafeString,
        error_kind: result.error.kind as SafeString,
      })
      onDone(errorMessage(result.error, getCodeWebUrl()))
      return
    }

    // Token import succeeded. Environment creation is best-effort — if it
    // fails, the web state machine routes to env-setup on landing, which is
    // one extra click but still better than the OAuth dance. Only create one
    // when the user has none (or the list can't be fetched).
    let needsDefaultEnvironment = true
    try {
      needsDefaultEnvironment = (await fetchEnvironments()).length === 0
    } catch {
      needsDefaultEnvironment = true
    }
    if (cancelledRef.current) return
    if (needsDefaultEnvironment) {
      try {
        await createDefaultCloudEnvironment()
      } catch (err) {
        logForDebugging(
          `[web-setup] Failed to create default environment: ${err}`,
          { level: 'warn' },
        )
      }
      if (cancelledRef.current) return
    }

    const url = getCodeWebUrl()
    await openBrowser(url)
    if (cancelledRef.current) return

    logEvent('tengu_remote_setup_result', {
      result: 'success' as SafeString,
    })
    onDone(`Connected as ${result.result.github_username}. Opened ${url}`)
  }

  if (step.name === 'checking' || step.name === 'uploading') {
    return (
      <Dialog
        title="Connect Claude on the web to GitHub?"
        onCancel={handleCancel}
        hideInputGuide
      >
        <LoadingState
          message={
            step.name === 'uploading'
              ? 'Connecting GitHub to Claude…'
              : 'Checking login status…'
          }
        />
      </Dialog>
    )
  }

  const token = step.token
  return (
    <Dialog
      title="Connect Claude on the web to GitHub?"
      onCancel={handleCancel}
      hideInputGuide
    >
      <Box flexDirection="column">
        <Text>
          Claude on the web requires connecting to your GitHub account to clone
          and push code on your behalf.
        </Text>
        <Text dimColor>
          Your local credentials are used to authenticate with GitHub
        </Text>
        {step.existingOAuth && (
          <Box marginTop={1}>
            <Text color="warning">
              You&apos;re already connected via the GitHub App. Continuing
              replaces your authentication credential for Claude Code on the web.
              Your repository access will change to reflect your local
              token&apos;s scopes. You can reconnect the GitHub App from
              claude.ai/settings/connectors later.
            </Text>
          </Box>
        )}
      </Box>
      <ConfirmSelect
        confirmLabel={step.existingOAuth ? 'Replace connection' : 'Continue'}
        cancelLabel="Cancel"
        onConfirm={() => void handleConfirm(token)}
        onCancel={handleCancel}
      />
    </Dialog>
  )
}

export async function call(
  onDone: LocalJSXCommandOnDone,
): Promise<React.ReactNode> {
  return <Web onDone={onDone} />
}
