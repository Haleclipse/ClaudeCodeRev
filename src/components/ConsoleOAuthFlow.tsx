import React, { useCallback, useEffect, useRef, useState } from 'react'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from 'src/services/analytics/index.js'
import { installOAuthTokens } from '../cli/handlers/auth.js'
import { LONG_LIVED_OAUTH_TOKEN_TTL_SECONDS } from '../constants/oauth.js'
import { useIsInsideModal } from '../context/modalContext.js'
import { useTerminalSize } from '../hooks/useTerminalSize.js'
import { setClipboard } from '../ink/termio/osc.js'
import { useTerminalNotification } from '../ink/useTerminalNotification.js'
import {
  Box,
  Link,
  Text,
  useApp,
  useClock,
  useTimeout,
} from '../ink.js'
import { useKeybinding } from '../keybindings/useKeybinding.js'
import { getSSLErrorHint } from '../services/api/errorUtils.js'
import { sendNotification } from '../services/notifier.js'
import { OAuthService } from '../services/oauth/index.js'
import { getOauthAccountInfo, validateForceLoginOrg } from '../utils/auth.js'
import { openBrowser } from '../utils/browser.js'
import { saveGlobalConfig } from '../utils/config.js'
import { errorMessage } from '../utils/errors.js'
import { logError } from '../utils/log.js'
import { getSettings_DEPRECATED } from '../utils/settings/settings.js'
import { BedrockSetupWizard } from './BedrockSetup/BedrockSetupWizard.js'
import { Select } from './CustomSelect/select.js'
import { KeyboardShortcutHint } from './design-system/KeyboardShortcutHint.js'
import { MODAL_PADDING_X } from './design-system/Pane.js'
// Side-effect import; no visible usage.
import './GatewayLoginFlow.js'
import { Spinner } from './Spinner.js'
import TextInput from './TextInput.js'
import { VertexSetupWizard } from './VertexSetup/VertexSetupWizard.js'

type Props = {
  onDone(): void
  startingMessage?: string
  mode?: 'login' | 'setup-token'
  forceLoginMethod?: 'claudeai' | 'console'
  /**
   * Horizontal padding of the caller's container around this flow. The OAuth
   * URL is pulled out by this much (plus the modal slot's padding when inside
   * a modal) so it starts at the terminal's left edge.
   */
  urlOutdent?: number
}

type OAuthStatus =
  | { state: 'idle' } // Initial state, waiting to select login method
  | { state: 'platform_setup' } // Show platform setup info (Bedrock/Vertex/Foundry)
  | { state: 'bedrock_wizard' }
  | { state: 'bedrock_done'; message: string }
  | { state: 'vertex_wizard' }
  | { state: 'vertex_done'; message: string }
  | { state: 'gateway_setup' }
  | { state: 'gateway_done' }
  | { state: 'ready_to_start' } // Flow started, waiting for browser to open
  | { state: 'waiting_for_login'; url: string } // Browser opened, waiting for user to login
  | { state: 'creating_api_key' } // Got access token, creating API key
  | { state: 'about_to_retry'; nextState: OAuthStatus }
  | { state: 'success'; token?: string }
  | {
      state: 'error'
      message: string
      toRetry?: OAuthStatus
    }

const PASTE_HERE_MSG = 'Paste code here if prompted > '

export function ConsoleOAuthFlow({
  onDone,
  startingMessage,
  mode = 'login',
  forceLoginMethod: forceLoginMethodProp,
  urlOutdent = 0,
}: Props): React.ReactNode {
  const insideModal = useIsInsideModal()
  const urlMarginX = (insideModal ? MODAL_PADDING_X : 0) + urlOutdent
  const settings = getSettings_DEPRECATED() || {}
  const forceLoginMethod = forceLoginMethodProp ?? settings.forceLoginMethod
  const forcedMethodMessage =
    forceLoginMethod === 'claudeai'
      ? 'Login method pre-selected: Subscription Plan (Claude Pro/Max)'
      : forceLoginMethod === 'console'
        ? 'Login method pre-selected: API usage billing (Anthropic Console)'
        : null

  const terminal = useTerminalNotification()
  const clock = useClock()

  const [oauthStatus, setOAuthStatus] = useState<OAuthStatus>(() => {
    if (mode === 'setup-token') {
      return { state: 'ready_to_start' }
    }
    if (forceLoginMethod === 'claudeai' || forceLoginMethod === 'console') {
      return { state: 'ready_to_start' }
    }
    return { state: 'idle' }
  })

  const [pastedCode, setPastedCode] = useState('')
  const [cursorOffset, setCursorOffset] = useState(0)
  const [oauthService] = useState(() => new OAuthService())
  const [loginWithClaudeAi, setLoginWithClaudeAi] = useState(() => {
    // Use Claude AI auth for setup-token mode to support user:inference scope
    return mode === 'setup-token' || forceLoginMethod === 'claudeai'
  })
  // The org of the settings goes with the login method of the settings only
  const methodMismatch =
    settings.forceLoginMethod !== undefined &&
    loginWithClaudeAi !== (settings.forceLoginMethod === 'claudeai')
  // Only a single required org can be pre-selected for login; a list of
  // permitted orgs is enforced afterwards by validateForceLoginOrg
  const orgUUID =
    typeof settings.forceLoginOrgUUID === 'string' && !methodMismatch
      ? settings.forceLoginOrgUUID
      : undefined
  // After a few seconds we suggest the user to copy/paste url if the
  // browser did not open automatically. In this flow we expect the user to
  // copy the code from the browser and paste it in the terminal
  const [showPastePrompt, setShowPastePrompt] = useState(false)
  const [urlCopied, setUrlCopied] = useState(false)

  const textInputColumns = useTerminalSize().columns - PASTE_HERE_MSG.length - 1

  // Log forced login method on mount
  useEffect(() => {
    if (forceLoginMethod === 'claudeai') {
      logEvent('tengu_oauth_claudeai_forced', {})
    } else if (forceLoginMethod === 'console') {
      logEvent('tengu_oauth_console_forced', {})
    }
  }, [forceLoginMethod])

  // Retry logic
  useTimeout(
    () => {
      if (oauthStatus.state === 'about_to_retry') {
        setOAuthStatus(oauthStatus.nextState)
      }
    },
    oauthStatus.state === 'about_to_retry' ? 1000 : null,
    [oauthStatus],
  )

  // Handle Enter to continue on success state
  useKeybinding(
    'confirm:yes',
    () => {
      logEvent('tengu_oauth_success', { loginWithClaudeAi })
      onDone()
    },
    {
      context: 'Confirmation',
      isActive: oauthStatus.state === 'success' && mode !== 'setup-token',
    },
  )

  const app = useApp()
  // Handle Enter to restart after the Bedrock or Vertex wizard saved its
  // settings, or after connecting to a Cloud gateway
  useKeybinding(
    'confirm:yes',
    () => {
      saveGlobalConfig(current => ({
        ...current,
        hasCompletedOnboarding: true,
        lastOnboardingVersion: MACRO.VERSION,
      }))
      app.exit()
      void import('../utils/execRelaunch.js').then(m => m.execRelaunch())
    },
    {
      context: 'Confirmation',
      isActive:
        oauthStatus.state === 'bedrock_done' ||
        oauthStatus.state === 'vertex_done' ||
        oauthStatus.state === 'gateway_done',
    },
  )

  // Handle Enter to retry on error state
  useKeybinding(
    'confirm:yes',
    () => {
      if (oauthStatus.state === 'error' && oauthStatus.toRetry) {
        setPastedCode('')
        setOAuthStatus({
          state: 'about_to_retry',
          nextState: oauthStatus.toRetry,
        })
      }
    },
    {
      context: 'Confirmation',
      isActive: oauthStatus.state === 'error' && !!oauthStatus.toRetry,
    },
  )

  useEffect(() => {
    if (
      pastedCode === 'c' &&
      oauthStatus.state === 'waiting_for_login' &&
      showPastePrompt &&
      !urlCopied
    ) {
      void setClipboard(oauthStatus.url).then(raw => {
        if (raw) process.stdout.write(raw)
        setUrlCopied(true)
        clock.setTimeout(() => setUrlCopied(false), 2000)
      })
      setPastedCode('')
    }
  }, [pastedCode, oauthStatus, showPastePrompt, urlCopied, clock])

  async function handleSubmitCode(value: string, url: string) {
    try {
      // Expecting format "authorizationCode#state" from the authorization callback URL
      const [authorizationCode, state] = value.split('#')

      if (!authorizationCode || !state) {
        setOAuthStatus({
          state: 'error',
          message: 'Invalid code. Please make sure the full code was copied',
          toRetry: { state: 'waiting_for_login', url },
        })
        return
      }

      // Track which path the user is taking (manual code entry)
      logEvent('tengu_oauth_manual_entry', {})
      oauthService.handleManualAuthCodeInput({
        authorizationCode,
        state,
      })
    } catch (err: unknown) {
      logError(err)
      setOAuthStatus({
        state: 'error',
        message: errorMessage(err),
        toRetry: { state: 'waiting_for_login', url },
      })
    }
  }

  const startOAuth = useCallback(async () => {
    try {
      logEvent('tengu_oauth_flow_start', { loginWithClaudeAi })

      const result = await oauthService
        .startOAuthFlow(
          async url => {
            setOAuthStatus({ state: 'waiting_for_login', url })
            clock.setTimeout(() => setShowPastePrompt(true), 3000)
          },
          {
            loginWithClaudeAi,
            inferenceOnly: mode === 'setup-token',
            expiresIn:
              mode === 'setup-token'
                ? LONG_LIVED_OAUTH_TOKEN_TTL_SECONDS
                : undefined, // 1 year for setup-token
            orgUUID,
          },
        )
        .catch(err => {
          const isTokenExchangeError = err.message.includes(
            'Token exchange failed',
          )
          // Enterprise TLS proxies (Zscaler et al.) intercept the token
          // exchange POST and cause cryptic SSL errors. Surface an
          // actionable hint so the user isn't stuck in a login loop.
          const sslHint = getSSLErrorHint(err)
          setOAuthStatus({
            state: 'error',
            message:
              sslHint ??
              (isTokenExchangeError
                ? 'Failed to exchange authorization code for access token. Please try again.'
                : err.message),
            toRetry:
              mode === 'setup-token'
                ? { state: 'ready_to_start' }
                : { state: 'idle' },
          })
          logEvent('tengu_oauth_token_exchange_error', {
            error: err.message,
            ssl_error: sslHint !== null,
          })
          throw err
        })

      if (mode === 'setup-token') {
        // For setup-token mode, return the OAuth access token directly (it can be used as an API key)
        // Don't save to keychain - the token is displayed for manual use with CLAUDE_CODE_OAUTH_TOKEN
        setOAuthStatus({ state: 'success', token: result.accessToken })
      } else {
        await installOAuthTokens(result)

        const orgResult = await validateForceLoginOrg()
        if (!orgResult.valid) {
          throw new Error(orgResult.message)
        }

        setOAuthStatus({ state: 'success' })
        void sendNotification(
          {
            message: 'Claude Code login successful',
            notificationType: 'auth_success',
          },
          terminal,
        )
      }
    } catch (err) {
      const message = errorMessage(err)
      const sslHint = getSSLErrorHint(err)
      setOAuthStatus({
        state: 'error',
        message: sslHint ?? message,
        toRetry: {
          state: mode === 'setup-token' ? 'ready_to_start' : 'idle',
        },
      })
      logEvent('tengu_oauth_error', {
        error:
          message as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        ssl_error: sslHint !== null,
      })
    }
  }, [oauthService, loginWithClaudeAi, mode, orgUUID, terminal, clock])

  const pendingOAuthStartRef = useRef(false)

  useEffect(() => {
    if (
      oauthStatus.state === 'ready_to_start' &&
      !pendingOAuthStartRef.current
    ) {
      pendingOAuthStartRef.current = true
      process.nextTick(
        (
          startOAuth: () => Promise<void>,
          pendingOAuthStartRef: React.MutableRefObject<boolean>,
        ) => {
          void startOAuth().finally(() => {
            pendingOAuthStartRef.current = false
          })
        },
        startOAuth,
        pendingOAuthStartRef,
      )
    }
  }, [oauthStatus.state, startOAuth])

  // Auto-exit for setup-token mode; the delay ensures static content is fully
  // rendered before exiting
  useTimeout(
    () => {
      logEvent('tengu_oauth_success', { loginWithClaudeAi })
      // Don't clear terminal so the token remains visible
      onDone()
    },
    mode === 'setup-token' && oauthStatus.state === 'success' ? 500 : null,
    [mode, oauthStatus, loginWithClaudeAi, onDone],
  )

  // Cleanup OAuth service when component unmounts
  useEffect(() => {
    return () => {
      oauthService.cleanup()
    }
  }, [oauthService])

  return (
    <Box flexDirection="column" gap={1}>
      {oauthStatus.state === 'waiting_for_login' && showPastePrompt && (
        <Box flexDirection="column" key="urlToCopy" gap={1} paddingBottom={1}>
          <Box>
            <Text dimColor>
              Browser didn&apos;t open? Use the url below to sign in{' '}
            </Text>
            {urlCopied ? (
              <Text color="success">(Copied!)</Text>
            ) : (
              <Text dimColor>
                <KeyboardShortcutHint chord="c" action="copy" parens />
              </Text>
            )}
          </Box>
          <Box marginX={urlMarginX ? -urlMarginX : undefined}>
            <Link url={oauthStatus.url}>
              <Text dimColor>{oauthStatus.url}</Text>
            </Link>
          </Box>
        </Box>
      )}
      {mode === 'setup-token' &&
        oauthStatus.state === 'success' &&
        oauthStatus.token && (
          <Box key="tokenOutput" flexDirection="column" gap={1} paddingTop={1}>
            <Text color="success">
              ✓ Long-lived authentication token created successfully!
            </Text>
            <Box flexDirection="column" gap={1}>
              <Text>Your OAuth token (valid for 1 year):</Text>
              <Text color="warning">{oauthStatus.token}</Text>
              <Text dimColor>
                Store this token securely. You won&apos;t be able to see it
                again.
              </Text>
              <Text dimColor>
                Use this token by setting: export
                CLAUDE_CODE_OAUTH_TOKEN=&lt;token&gt;
              </Text>
            </Box>
          </Box>
        )}
      <Box flexDirection="column" gap={1}>
        <OAuthStatusMessage
          oauthStatus={oauthStatus}
          mode={mode}
          startingMessage={startingMessage}
          forcedMethodMessage={forcedMethodMessage}
          showPastePrompt={showPastePrompt}
          pastedCode={pastedCode}
          setPastedCode={setPastedCode}
          cursorOffset={cursorOffset}
          setCursorOffset={setCursorOffset}
          textInputColumns={textInputColumns}
          handleSubmitCode={handleSubmitCode}
          setOAuthStatus={setOAuthStatus}
          setLoginWithClaudeAi={setLoginWithClaudeAi}
        />
      </Box>
    </Box>
  )
}

type OAuthStatusMessageProps = {
  oauthStatus: OAuthStatus
  mode: 'login' | 'setup-token'
  startingMessage: string | undefined
  forcedMethodMessage: string | null
  showPastePrompt: boolean
  pastedCode: string
  setPastedCode: (value: string) => void
  cursorOffset: number
  setCursorOffset: (offset: number) => void
  textInputColumns: number
  handleSubmitCode: (value: string, url: string) => void
  setOAuthStatus: (status: OAuthStatus) => void
  setLoginWithClaudeAi: (value: boolean) => void
}

function OAuthStatusMessage({
  oauthStatus,
  mode,
  startingMessage,
  forcedMethodMessage,
  showPastePrompt,
  pastedCode,
  setPastedCode,
  cursorOffset,
  setCursorOffset,
  textInputColumns,
  handleSubmitCode,
  setOAuthStatus,
  setLoginWithClaudeAi,
}: OAuthStatusMessageProps): React.ReactNode {
  switch (oauthStatus.state) {
    case 'idle':
      return (
        <Box flexDirection="column" gap={1}>
          <Text bold>
            {startingMessage
              ? startingMessage
              : `Claude Code can be used with your Claude subscription or billed based on API usage through your Console account.`}
          </Text>

          <Text>Select login method:</Text>

          <Box>
            <Select
              options={[
                {
                  label: (
                    <Text>
                      Claude account with subscription ·{' '}
                      <Text dimColor>Pro, Max, Team, or Enterprise</Text>
                      {"external" === 'ant' && (
                        <Text>
                          {'\n'}
                          <Text color="warning">[ANT-ONLY]</Text>{' '}
                          <Text dimColor>
                            Please use this option unless you need to login to a
                            special org for accessing sensitive data (e.g.
                            customer data, HIPI data) with the Console option
                          </Text>
                        </Text>
                      )}
                    </Text>
                  ),
                  value: 'claudeai',
                },
                {
                  label: (
                    <Text>
                      Anthropic Console account ·{' '}
                      <Text dimColor>API usage billing</Text>
                    </Text>
                  ),
                  value: 'console',
                },
                {
                  label: (
                    <Text>
                      3rd-party platform ·{' '}
                      <Text dimColor>
                        Amazon Bedrock, Microsoft Foundry, or Vertex AI
                      </Text>
                    </Text>
                  ),
                  value: 'platform',
                },
                ...[], // Gated; contents not visible.
              ]}
              onChange={value => {
                if (value === 'platform') {
                  logEvent('tengu_oauth_platform_selected', {})
                  setOAuthStatus({ state: 'platform_setup' })
                } else if (value === 'gateway') {
                  logEvent('tengu_oauth_gateway_selected', {})
                  setOAuthStatus({ state: 'gateway_setup' })
                } else {
                  setOAuthStatus({ state: 'ready_to_start' })
                  if (value === 'claudeai') {
                    logEvent('tengu_oauth_claudeai_selected', {})
                    setLoginWithClaudeAi(true)
                  } else {
                    logEvent('tengu_oauth_console_selected', {})
                    setLoginWithClaudeAi(false)
                  }
                }
              }}
            />
          </Box>
        </Box>
      )

    case 'gateway_setup':
      // Gated; contents not visible. The branch only keeps the memo cache slots
      // it takes in the bundle
      if (!!(0 as number)) {
        return [setOAuthStatus] as unknown as React.ReactNode
      }
      return null

    case 'gateway_done':
      return (
        <Box flexDirection="column" gap={1} marginTop={1}>
          <Text color="success">Connected to Cloud gateway.</Text>
          <Text dimColor>
            Press <Text bold>Enter</Text> to restart Claude Code.
          </Text>
        </Box>
      )

    case 'platform_setup':
      return (
        <Box flexDirection="column" gap={1}>
          <Text bold>Using 3rd-party platforms</Text>
          <Select
            options={[
              {
                label: (
                  <Text>
                    Amazon Bedrock · <Text dimColor>interactive setup</Text>
                  </Text>
                ),
                value: 'bedrock',
              },
              {
                label: (
                  <Text>
                    Microsoft Foundry · <Text dimColor>opens docs</Text>
                  </Text>
                ),
                value: 'foundry',
              },
              {
                label: (
                  <Text>
                    Google Vertex AI · <Text dimColor>interactive setup</Text>
                  </Text>
                ),
                value: 'vertex',
              },
              { label: 'Go back', value: 'back' },
            ]}
            onChange={value => {
              switch (value) {
                case 'bedrock': {
                  logEvent('tengu_oauth_bedrock_wizard_launched', {})
                  setOAuthStatus({ state: 'bedrock_wizard' })
                  break
                }
                case 'foundry': {
                  logEvent('tengu_oauth_platform_docs_opened', {
                    platform:
                      'foundry' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
                  })
                  void openBrowser(
                    'https://code.claude.com/docs/en/microsoft-foundry',
                  )
                  setOAuthStatus({ state: 'idle' })
                  break
                }
                case 'vertex': {
                  logEvent('tengu_oauth_vertex_wizard_launched', {})
                  setOAuthStatus({ state: 'vertex_wizard' })
                  break
                }
                default:
                  setOAuthStatus({ state: 'idle' })
              }
            }}
            onCancel={() => setOAuthStatus({ state: 'idle' })}
          />
          <Text dimColor>
            Foundry: <Link url="https://code.claude.com/docs/en/microsoft-foundry">
              https://code.claude.com/docs/en/microsoft-foundry
            </Link>
          </Text>
        </Box>
      )

    case 'bedrock_wizard':
      return (
        <BedrockSetupWizard
          onComplete={message =>
            setOAuthStatus({ state: 'bedrock_done', message })
          }
          onCancel={() => setOAuthStatus({ state: 'platform_setup' })}
        />
      )

    case 'bedrock_done':
    case 'vertex_done':
      return (
        <Box flexDirection="column" gap={1}>
          <Text color="success">{oauthStatus.message}</Text>
          <Text dimColor>
            Press <Text bold>Enter</Text> to restart Claude Code.
          </Text>
        </Box>
      )

    case 'vertex_wizard':
      return (
        <VertexSetupWizard
          onComplete={message =>
            setOAuthStatus({ state: 'vertex_done', message })
          }
          onCancel={() => setOAuthStatus({ state: 'platform_setup' })}
        />
      )

    case 'waiting_for_login':
      return (
        <Box flexDirection="column" gap={1}>
          {forcedMethodMessage && (
            <Box>
              <Text dimColor>{forcedMethodMessage}</Text>
            </Box>
          )}

          {!showPastePrompt && (
            <Box>
              <Spinner />
              <Text>Opening browser to sign in…</Text>
            </Box>
          )}

          {showPastePrompt && (
            <Box>
              <Text>{PASTE_HERE_MSG}</Text>
              <TextInput
                value={pastedCode}
                onChange={setPastedCode}
                onSubmit={(value: string) =>
                  handleSubmitCode(value, oauthStatus.url)
                }
                cursorOffset={cursorOffset}
                onChangeCursorOffset={setCursorOffset}
                columns={textInputColumns}
                mask="*"
              />
            </Box>
          )}
        </Box>
      )

    case 'creating_api_key':
      return (
        <Box flexDirection="column" gap={1}>
          <Box>
            <Spinner />
            <Text>Creating API key for Claude Code…</Text>
          </Box>
        </Box>
      )

    case 'about_to_retry':
      return (
        <Box flexDirection="column" gap={1}>
          <Text color="permission">Retrying…</Text>
        </Box>
      )

    case 'success':
      return (
        <Box flexDirection="column">
          {mode === 'setup-token' && oauthStatus.token ? null : (
            <>
              {getOauthAccountInfo()?.emailAddress ? (
                <Text dimColor>
                  Logged in as{' '}
                  <Text>{getOauthAccountInfo()?.emailAddress}</Text>
                </Text>
              ) : null}
              <Text color="success">
                Login successful. Press <Text bold>Enter</Text> to continue…
              </Text>
            </>
          )}
        </Box>
      )

    case 'error':
      return (
        <Box flexDirection="column" gap={1}>
          <Text color="error">OAuth error: {oauthStatus.message}</Text>

          {oauthStatus.toRetry && (
            <Box marginTop={1}>
              <Text color="permission">
                Press <Text bold>Enter</Text> to retry.
              </Text>
            </Box>
          )}
        </Box>
      )

    default:
      return null
  }
}
