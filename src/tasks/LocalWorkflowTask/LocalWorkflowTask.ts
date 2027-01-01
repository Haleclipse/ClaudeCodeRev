// @generated-stub — missing from sourcemap, see scripts/gen-stubs.ts
// Type definitions inferred from codebase usage patterns

export type LocalWorkflowTaskState = { status: 'pending' | 'running' | 'completed' | 'failed'; workflowName?: string }
export declare const pauseWorkflowTask: ((taskId: string, taskRegistry: import('../../utils/task/framework.js').TaskRegistry) => void) | undefined
