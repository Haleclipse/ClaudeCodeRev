import * as React from 'react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { logEvent } from 'src/services/analytics/index.js'
import { logForDebugging } from 'src/utils/debug.js'
import { useUpdateNotification } from '../hooks/useUpdateNotification.js'
import { Box, Text, useInterval } from '../ink.js'
import { useAppState, useSetAppState } from '../state/appStoreContext.js'
import { getMaxVersion, getMaxVersionMessage } from '../utils/autoUpdater.js'
import { isAutoUpdaterDisabled } from '../utils/config.js'
import { installLatest } from '../utils/nativeInstaller/index.js'
import { getAutoUpdatesChannel } from '../utils/releaseChannel.js'
import { gt } from '../utils/semver.js'

/**
 * Categorize error messages for analytics
 */
function getErrorType(errorMessage: string): string {
  if (errorMessage.includes('timeout')) {
    return 'timeout'
  }
  if (errorMessage.includes('Checksum mismatch')) {
    return 'checksum_mismatch'
  }
  if (errorMessage.includes('ENOENT') || errorMessage.includes('not found')) {
    return 'not_found'
  }
  if (errorMessage.includes('EACCES') || errorMessage.includes('permission')) {
    return 'permission_denied'
  }
  if (errorMessage.includes('ENOSPC')) {
    return 'disk_full'
  }
  if (errorMessage.includes('npm')) {
    return 'npm_error'
  }
  if (
    errorMessage.includes('network') ||
    errorMessage.includes('ECONNREFUSED') ||
    errorMessage.includes('ENOTFOUND')
  ) {
    return 'network_error'
  }
  return 'unknown'
}

type Props = {
  isUpdating: boolean
  onChangeIsUpdating: (isUpdating: boolean) => void
  showSuccessMessage: boolean
  verbose: boolean
}

export function NativeAutoUpdater({
  isUpdating,
  onChangeIsUpdating,
  showSuccessMessage,
  verbose,
}: Props): React.ReactNode {
  const autoUpdaterResult = useAppState(s => s.autoUpdaterResult)
  const setAppState = useSetAppState()
  const [versions, setVersions] = useState<{
    current?: string | null
    latest?: string | null
  }>({})
  const [maxVersionIssue, setMaxVersionIssue] = useState<string | null>(null)
  const updateSemver = useUpdateNotification(autoUpdaterResult?.version)
  const channel = getAutoUpdatesChannel()

  // Track latest isUpdating value in a ref so the memoized checkForUpdates
  // callback always sees the current value without changing callback identity
  // (which would re-trigger the initial-check useEffect below and cause
  // repeated downloads on remount — the upstream trigger for #22413).
  const isUpdatingRef = useRef(isUpdating)
  useEffect(() => {
    isUpdatingRef.current = isUpdating
  })
  // Once an update has been installed this session, stop checking
  const autoUpdaterResultRef = useRef(autoUpdaterResult)
  useEffect(() => {
    autoUpdaterResultRef.current = autoUpdaterResult
  })

  const checkForUpdates = useCallback(async () => {
    if (isUpdatingRef.current) {
      return
    }

    if (autoUpdaterResultRef.current?.status === 'success') {
      return
    }

    if (
      "production" === 'test' ||
      "production" === 'development'
    ) {
      logForDebugging(
        'NativeAutoUpdater: Skipping update check in test/dev environment',
      )
      return
    }

    if (isAutoUpdaterDisabled()) {
      return
    }

    onChangeIsUpdating(true)
    const startTime = Date.now()

    // Log the start of an auto-update check for funnel analysis
    logEvent('tengu_native_auto_updater_start', {})

    try {
      // Check if current version is above the max allowed version
      const maxVersion = await getMaxVersion()
      if (maxVersion && gt(MACRO.VERSION, maxVersion)) {
        const msg = await getMaxVersionMessage()
        setMaxVersionIssue(msg ?? 'affects your version')
      }

      const result = await installLatest(channel)
      const currentVersion = MACRO.VERSION
      const latencyMs = Date.now() - startTime

      // Handle lock contention gracefully - just return without treating as error
      if (result.lockFailed) {
        logEvent('tengu_native_auto_updater_lock_contention', {
          latency_ms: latencyMs,
        })
        return // Silently skip this update check, will try again later
      }

      // Update versions for display
      setVersions({ current: currentVersion, latest: result.latestVersion })

      if (result.wasUpdated) {
        logEvent('tengu_native_auto_updater_success', {
          latency_ms: latencyMs,
        })

        setAppState(prev => {
          const current = prev.autoUpdaterResult
          if (
            current?.version === result.latestVersion &&
            current?.status === 'success'
          ) {
            return prev
          }
          return {
            ...prev,
            autoUpdaterResult: {
              version: result.latestVersion,
              status: 'success',
            },
          }
        })
      } else {
        // Already up to date
        logEvent('tengu_native_auto_updater_up_to_date', {
          latency_ms: latencyMs,
        })
      }
    } catch (error) {
      const latencyMs = Date.now() - startTime
      const errorMessage =
        error instanceof Error ? error.message : String(error)
      logForDebugging(`Native auto-updater failed: ${errorMessage}`, {
        level: 'error',
      })

      const errorType = getErrorType(errorMessage)
      logEvent('tengu_native_auto_updater_fail', {
        latency_ms: latencyMs,
        error_timeout: errorType === 'timeout',
        error_checksum: errorType === 'checksum_mismatch',
        error_not_found: errorType === 'not_found',
        error_permission: errorType === 'permission_denied',
        error_disk_full: errorType === 'disk_full',
        error_npm: errorType === 'npm_error',
        error_network: errorType === 'network_error',
      })

      setAppState(prev => {
        const current = prev.autoUpdaterResult
        if (current?.version === null && current?.status === 'install_failed') {
          return prev
        }
        return {
          ...prev,
          autoUpdaterResult: { version: null, status: 'install_failed' },
        }
      })
    } finally {
      onChangeIsUpdating(false)
    }
    // isUpdating intentionally omitted from deps; we read isUpdatingRef
    // instead so the guard is always current without changing callback
    // identity (which would re-trigger the initial-check useEffect below).
    // eslint-disable-next-line react-hooks/exhaustive-deps
    // biome-ignore lint/correctness/useExhaustiveDependencies: isUpdating read via ref
  }, [setAppState, channel])

  // Initial check
  useEffect(() => {
    void checkForUpdates()
  }, [checkForUpdates])

  // Check every 30 minutes
  useInterval(checkForUpdates, 30 * 60 * 1000)

  const hasUpdateResult = !!autoUpdaterResult?.version
  const hasVersionInfo = !!versions.current && !!versions.latest
  // Show the component when:
  // - warning banner needed (above max version), or
  // - there's an update result to display (success/error), or
  // - actively checking and we have version info to show
  const shouldRender =
    !!maxVersionIssue || hasUpdateResult || (isUpdating && hasVersionInfo)

  if (!shouldRender) {
    return null
  }

  return (
    <Box flexDirection="row" gap={1}>
      {verbose && (
        <Text dimColor wrap="truncate">
          current: {versions.current} &middot; {channel}: {versions.latest}
        </Text>
      )}
      {isUpdating ? (
        <Box>
          <Text dimColor wrap="truncate">
            Checking for updates
          </Text>
        </Box>
      ) : (
        autoUpdaterResult?.status === 'success' &&
        showSuccessMessage &&
        updateSemver && (
          <Text color="success" wrap="truncate">
            ✓ Update installed · Restart to update
          </Text>
        )
      )}
      {autoUpdaterResult?.status === 'install_failed' && (
        <Text color="error" wrap="truncate">
          ✗ Auto-update failed &middot; Try <Text bold>/status</Text>
        </Text>
      )}
      {maxVersionIssue && "external" === 'ant' && (
        <Text color="warning">
          ⚠ Known issue: {maxVersionIssue} &middot; Run{' '}
          <Text bold>claude rollback --safe</Text> to downgrade
        </Text>
      )}
    </Box>
  )
}
