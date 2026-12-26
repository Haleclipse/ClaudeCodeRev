// Scroll activity of the session, summed up for tengu_scroll_summary

type ScrollStats = {
  scrolls: number
  pageJumps: number
  jumpToBottomClicks: number
  reachedScrollbackCap: boolean
  /** Time spent away from the bottom, finished stretches only */
  scrolledUpMs: number
  /** Start of the stretch away from the bottom that is still going */
  unpinnedSince: number | null
}

function createScrollStats(): ScrollStats {
  return {
    scrolls: 0,
    pageJumps: 0,
    jumpToBottomClicks: 0,
    reachedScrollbackCap: false,
    scrolledUpMs: 0,
    unpinnedSince: null,
  }
}

const sessionStats = createScrollStats()

export function recordScroll(stats = sessionStats): void {
  stats.scrolls++
}

export function recordPageJump(stats = sessionStats): void {
  stats.pageJumps++
}

export function recordJumpToBottomClick(stats = sessionStats): void {
  stats.jumpToBottomClicks++
}

export function recordScrollbackTopReached(stats = sessionStats): void {
  stats.reachedScrollbackCap = true
}

/** Call with the current sticky-to-bottom state; accumulates time away. */
export function recordStickyState(
  isSticky: boolean,
  now = Date.now(),
  stats = sessionStats,
): void {
  if (isSticky) {
    if (stats.unpinnedSince !== null) {
      stats.scrolledUpMs += Math.max(0, now - stats.unpinnedSince)
      stats.unpinnedSince = null
    }
  } else if (stats.unpinnedSince === null) {
    stats.unpinnedSince = now
  }
}

/** The summary of what was recorded so far; the counters start over. */
export function takeScrollSummary(now = Date.now(), stats = sessionStats) {
  let scrolledUpMs = stats.scrolledUpMs
  if (stats.unpinnedSince !== null) {
    scrolledUpMs += Math.max(0, now - stats.unpinnedSince)
  }
  const summary = {
    scrolls: stats.scrolls,
    scroll_up_seconds: Math.round(scrolledUpMs / 1000),
    jump_to_bottom_clicks: stats.jumpToBottomClicks,
    page_jumps: stats.pageJumps,
    reached_scrollback_cap: stats.reachedScrollbackCap,
  }
  Object.assign(stats, createScrollStats())
  return summary
}

export function hasScrollActivity(stats = sessionStats): boolean {
  return (
    stats.scrolls > 0 ||
    stats.pageJumps > 0 ||
    stats.jumpToBottomClicks > 0 ||
    stats.reachedScrollbackCap ||
    stats.scrolledUpMs > 0 ||
    stats.unpinnedSince !== null
  )
}
