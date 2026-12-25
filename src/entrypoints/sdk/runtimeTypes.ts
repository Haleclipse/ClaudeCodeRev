/**
 * Runtime types of the SDK API (callbacks and interfaces with methods), as
 * declared by the @anthropic-ai/claude-agent-sdk package.
 */

import type { Options, Query } from '@anthropic-ai/claude-agent-sdk'

export type {
  AnyZodRawShape,
  EffortLevel,
  ForkSessionOptions,
  ForkSessionResult,
  GetSessionInfoOptions,
  GetSessionMessagesOptions,
  GetSubagentMessagesOptions,
  ImportSessionToStoreOptions,
  InferShape,
  ListSessionsOptions,
  ListSubagentsOptions,
  McpSdkServerConfigWithInstance,
  Options,
  Query,
  SdkMcpToolDefinition,
  SDKSession,
  SDKSessionOptions,
  SessionKey,
  SessionMessage,
  SessionMutationOptions,
  SessionStore,
  SessionStoreEntry,
  SessionSummaryEntry,
  WarmQuery,
} from '@anthropic-ai/claude-agent-sdk'

// Variants that also carry the options left out of the public declarations
export type InternalOptions = Options & Record<string, unknown>
export type InternalQuery = Query

// Only an empty initializer is visible. A declaration that is dropped from
// the bundle leaves the module with one.
const unusedRuntimeTypes: string[] = []
