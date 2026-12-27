/**
 * Shared attachment validation + resolution for SendUserMessage and
 * SendUserFile. Lives in BriefTool/ so the dynamic `./upload.js` import
 * stays relative.
 */

import { stat } from 'fs/promises'

import type { ValidationResult } from '../../Tool.js'

import { getCwd } from '../../utils/cwd.js'
import { isEnvTruthy } from '../../utils/envUtils.js'
import { getErrnoCode } from '../../utils/errors.js'
import { IMAGE_EXTENSION_REGEX } from '../../utils/imagePaste.js'
import { expandPath } from '../../utils/path.js'

export type ResolvedAttachment = {
  path: string
  size: number
  isImage: boolean
  file_uuid?: string
}

// A file that is already in the filestore (e.g. uploaded by the device
// attach_file tool). It is passed through without touching the local disk.
export type PreUploadedAttachment = {
  file_uuid: string
  file_name: string
  size: number
  is_image: boolean
}

export type AttachmentInput = string | PreUploadedAttachment

function isPreUploadedAttachment(
  attachment: AttachmentInput,
): attachment is PreUploadedAttachment {
  return typeof attachment !== 'string'
}

export async function validateAttachmentPaths(
  attachments: AttachmentInput[],
): Promise<ValidationResult> {
  const cwd = getCwd()
  for (const rawPath of attachments) {
    if (isPreUploadedAttachment(rawPath)) continue
    const fullPath = expandPath(rawPath)
    try {
      const stats = await stat(fullPath)
      if (!stats.isFile()) {
        return {
          result: false,
          message: `Attachment "${rawPath}" is not a regular file.`,
          errorCode: 1,
        }
      }
    } catch (e) {
      const code = getErrnoCode(e)
      if (code === 'ENOENT') {
        return {
          result: false,
          message: `Attachment "${rawPath}" does not exist. Current working directory: ${cwd}.`,
          errorCode: 1,
        }
      }
      if (code === 'EACCES' || code === 'EPERM') {
        return {
          result: false,
          message: `Attachment "${rawPath}" is not accessible (permission denied).`,
          errorCode: 1,
        }
      }
      throw e
    }
  }
  return { result: true }
}

export async function resolveAttachments(
  attachments: AttachmentInput[],
  uploadCtx: { replBridgeEnabled: boolean; signal?: AbortSignal },
): Promise<ResolvedAttachment[]> {
  // Stat serially (local, fast) to keep ordering deterministic, then upload
  // in parallel (network, slow). Upload failures resolve undefined — the
  // attachment still carries {path, size, isImage} for local renderers.
  // Pre-uploaded entries skip both and keep their position in the list.
  const resolved: ResolvedAttachment[] = []
  const toUpload: number[] = []
  for (const attachment of attachments) {
    if (isPreUploadedAttachment(attachment)) {
      resolved.push({
        path: attachment.file_name,
        size: attachment.size,
        isImage: attachment.is_image,
        file_uuid: attachment.file_uuid,
      })
      continue
    }
    const fullPath = expandPath(attachment)
    // Single stat — we need size, so this is the operation, not a guard.
    // validateInput ran before us, but the file could have moved since
    // (TOCTOU); if it did, let the error propagate so the model sees it.
    const stats = await stat(fullPath)
    toUpload.push(resolved.length)
    resolved.push({
      path: fullPath,
      size: stats.size,
      isImage: IMAGE_EXTENSION_REGEX.test(fullPath),
    })
  }
  if (toUpload.length === 0) return resolved
  // upload.ts (axios, crypto, zod, auth utils, MIME map) is loaded via a
  // dynamic import.
  // Headless/SDK callers never set appState.replBridgeEnabled (only the TTY
  // REPL does, at main.tsx init). CLAUDE_CODE_BRIEF_UPLOAD lets a host that
  // runs the CLI as a subprocess opt in — e.g. the cowork desktop bridge,
  // which already passes CLAUDE_CODE_OAUTH_TOKEN for auth. Sessions in a
  // remote environment (CLAUDE_CODE_REMOTE_ENVIRONMENT_TYPE set, or
  // CLAUDE_CODE_REMOTE truthy) upload too.
  const shouldUpload =
    uploadCtx.replBridgeEnabled ||
    isEnvTruthy(process.env.CLAUDE_CODE_BRIEF_UPLOAD) ||
    !!process.env.CLAUDE_CODE_REMOTE_ENVIRONMENT_TYPE ||
    isEnvTruthy(process.env.CLAUDE_CODE_REMOTE)
  const { uploadBriefAttachment } = await import('./upload.js')
  const uuids = await Promise.all(
    toUpload.map(index =>
      uploadBriefAttachment(resolved[index].path, resolved[index].size, {
        replBridgeEnabled: shouldUpload,
        signal: uploadCtx.signal,
      }),
    ),
  )
  toUpload.forEach((index, i) => {
    if (uuids[i] !== undefined) {
      resolved[index] = { ...resolved[index], file_uuid: uuids[i] }
    }
  })
  return resolved
}
