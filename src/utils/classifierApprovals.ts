/**
 * Tracks which tool uses were auto-approved by classifiers.
 * Populated from useCanUseTool.ts and permissions.ts, read from UserToolSuccessMessage.tsx.
 * State lives in AppState.classifierApprovals; writers take a setter scoped
 * to that slice (createClassifierApprovalsSetter), passed along the permission
 * chain; without one (no UI to show the progress) they do nothing.
 */

import { feature } from 'bun:bundle'
import type { AppState } from '../state/AppStateStore.js'

export type ClassifierApproval = {
  classifier: 'bash' | 'auto-mode'
  matchedRule?: string
  reason?: string
}

export type ClassifierApprovalsState = {
  approvals: Map<string, ClassifierApproval>
  checking: Set<string>
}

type SetAppState = (f: (prev: AppState) => AppState) => void

export type SetClassifierApprovals = (
  f: (prev: ClassifierApprovalsState) => ClassifierApprovalsState,
) => void

/** Wraps setAppState into a setter that only updates AppState.classifierApprovals. */
export function createClassifierApprovalsSetter(
  setAppState: SetAppState,
): SetClassifierApprovals {
  return updater =>
    setAppState(prev => {
      const next = updater(prev.classifierApprovals)
      if (next === prev.classifierApprovals) return prev
      return { ...prev, classifierApprovals: next }
    })
}

export function setClassifierApproval(
  setClassifierApprovals: SetClassifierApprovals,
  toolUseID: string,
  matchedRule: string,
): void {
  if (!feature('BASH_CLASSIFIER')) {
    return
  }
  setClassifierApprovals(prev => {
    const existing = prev.approvals.get(toolUseID)
    if (
      existing?.classifier === 'bash' &&
      existing.matchedRule === matchedRule
    ) {
      return prev
    }
    const approvals = new Map(prev.approvals)
    approvals.set(toolUseID, { classifier: 'bash', matchedRule })
    return { ...prev, approvals }
  })
}

export function getClassifierApproval(
  appState: AppState,
  toolUseID: string,
): string | undefined {
  if (!feature('BASH_CLASSIFIER')) {
    return undefined
  }
  const approval = appState.classifierApprovals.approvals.get(toolUseID)
  if (!approval || approval.classifier !== 'bash') return undefined
  return approval.matchedRule
}

export function setYoloClassifierApproval(
  setClassifierApprovals: SetClassifierApprovals | undefined,
  toolUseID: string,
  reason: string,
): void {
  if (!setClassifierApprovals) return
  if (!feature('TRANSCRIPT_CLASSIFIER')) {
    return
  }
  setClassifierApprovals(prev => {
    const existing = prev.approvals.get(toolUseID)
    if (existing?.classifier === 'auto-mode' && existing.reason === reason) {
      return prev
    }
    const approvals = new Map(prev.approvals)
    approvals.set(toolUseID, { classifier: 'auto-mode', reason })
    return { ...prev, approvals }
  })
}

export function getYoloClassifierApproval(
  appState: AppState,
  toolUseID: string,
): string | undefined {
  if (!feature('TRANSCRIPT_CLASSIFIER')) {
    return undefined
  }
  const approval = appState.classifierApprovals.approvals.get(toolUseID)
  if (!approval || approval.classifier !== 'auto-mode') return undefined
  return approval.reason
}

export function setClassifierChecking(
  setClassifierApprovals: SetClassifierApprovals | undefined,
  toolUseID: string,
): void {
  if (!setClassifierApprovals) return
  if (!feature('BASH_CLASSIFIER') && !feature('TRANSCRIPT_CLASSIFIER')) return
  setClassifierApprovals(prev => {
    if (prev.checking.has(toolUseID)) return prev
    const checking = new Set(prev.checking)
    checking.add(toolUseID)
    return { ...prev, checking }
  })
}

export function clearClassifierChecking(
  setClassifierApprovals: SetClassifierApprovals | undefined,
  toolUseID: string,
): void {
  if (!setClassifierApprovals) return
  if (!feature('BASH_CLASSIFIER') && !feature('TRANSCRIPT_CLASSIFIER')) return
  setClassifierApprovals(prev => {
    if (!prev.checking.has(toolUseID)) return prev
    const checking = new Set(prev.checking)
    checking.delete(toolUseID)
    return { ...prev, checking }
  })
}

export function deleteClassifierApproval(
  setClassifierApprovals: SetClassifierApprovals | undefined,
  toolUseID: string,
): void {
  if (!setClassifierApprovals) return
  setClassifierApprovals(prev => {
    if (!prev.approvals.has(toolUseID)) return prev
    const approvals = new Map(prev.approvals)
    approvals.delete(toolUseID)
    return { ...prev, approvals }
  })
}

export function clearClassifierApprovals(
  setClassifierApprovals?: SetClassifierApprovals,
): void {
  if (!setClassifierApprovals) return
  setClassifierApprovals(prev => {
    if (prev.approvals.size === 0 && prev.checking.size === 0) return prev
    return { approvals: new Map(), checking: new Set() }
  })
}
