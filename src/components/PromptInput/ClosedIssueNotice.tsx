import * as React from 'react'
import { useEffect, useRef } from 'react'
import { useNotifications } from '../../context/notifications.js'
import { Link, Text } from '../../ink.js'
import { getFeatureValue_CACHED_MAY_BE_STALE } from '../../services/analytics/growthbook.js'
import { logEvent } from '../../services/analytics/index.js'
import {
  acknowledgeClosedIssues,
  type ClosedIssue,
  fetchClosedIssues,
  filterUnacknowledgedIssues,
  readCachedClosedIssues,
} from '../../utils/closedIssues.js'
import { logError } from '../../utils/log.js'

// A refreshed result is only shown when `gh` answered within this time
const MAX_FETCH_MS = 4000
const NOTIFICATION_TIMEOUT_MS = 10_000
const ISSUE_URL_PREFIX = 'https://github.com/anthropics/claude-code/issues/'

function issueLink(issueNumber: number): React.ReactNode {
  return (
    <Link key={issueNumber} url={`${ISSUE_URL_PREFIX}${issueNumber}`}>
      #{issueNumber}
    </Link>
  )
}

function closedIssuesMessage(issues: ClosedIssue[]): React.ReactNode {
  if (issues.length === 1) {
    return (
      <Text color="success">
        ✓ Your issue {issueLink(issues[0]!.number)} has been closed. Thanks for reporting!
      </Text>
    )
  }
  const links = issues.flatMap((issue, i) => [
    i > 0 ? ', ' : '',
    issueLink(issue.number),
  ])
  return (
    <Text color="success">
      ✓ {issues.length} of your issues have been closed ({links}). Thanks for reporting!
    </Text>
  )
}

export function ClosedIssueNotice(): null {
  const { addNotification } = useNotifications()
  const hasRunRef = useRef(false)

  useEffect(() => {
    if (hasRunRef.current) return
    hasRunRef.current = true
    if (getFeatureValue_CACHED_MAY_BE_STALE('tengu_gouda_loop', false)) {
      let cancelled = false
      const shown: ClosedIssue[] = []
      const show = function (issues: ClosedIssue[]) {
        const shownNumbers = new Set(shown.map(issue => issue.number))
        const fresh = issues.filter(issue => !shownNumbers.has(issue.number))
        if (fresh.length === 0) return
        shown.push(...fresh)
        logEvent('tengu_closed_issue_notice_shown', {
          newClosedIssueCount: fresh.length,
          totalClosedIssueCount: shown.length,
        })
        addNotification({
          key: 'closed-issue-notice',
          jsx: closedIssuesMessage(shown),
          priority: 'low',
          timeoutMs: NOTIFICATION_TIMEOUT_MS,
          fold: (_, incoming) => incoming,
        })
        acknowledgeClosedIssues(fresh.map(issue => issue.number))
      }
      const showCachedThenRefreshed = async function () {
        const cached = await readCachedClosedIssues()
        const pending = filterUnacknowledgedIssues(cached)
        if (!cancelled && pending.length > 0) show(pending)
        const elapsedMs = await fetchClosedIssues()
        if (cancelled || elapsedMs === null || elapsedMs > MAX_FETCH_MS) return
        const refreshed = filterUnacknowledgedIssues(
          await readCachedClosedIssues(),
        )
        if (!cancelled && refreshed.length > 0) show(refreshed)
      }
      void showCachedThenRefreshed().catch(logError)
      const cancel = () => {
        cancelled = true
      }
      return cancel
    }
  }, [addNotification])

  return null
}
