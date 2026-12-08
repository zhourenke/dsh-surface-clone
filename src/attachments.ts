/**
 * Attachment reachability check for visible messages.
 *
 * Message blocks carry durable attachment references. The clone copies them
 * verbatim, so a reference whose backing object has disappeared would only fail
 * later inside a provider adapter. When the deployment exposes host-file paths,
 * verify them before writing.
 *
 * @module @zhourenke/dsh-surface-clone/attachments
 */

import { existsSync } from 'node:fs'
import type { FileBlock, ImageBlock, Message } from '@deepseek-ai/dsh-llm'
import { SurfaceCloneError } from './errors.js'

/** The narrow attachment-store face used for reachability checks. */
export interface AttachmentCheckerLike {
  imageHostPath(ref: ImageBlock['attachment']): string | undefined
  fileHostPath(ref: FileBlock['attachment']): string | undefined
}

/**
 * Refuse visible messages whose host-backed attachments are gone.
 *
 * Backends without host-file paths return `undefined`; their objects are not
 * verifiable here and are left to the provider read path.
 * @param messages - exact visible messages that will be cloned.
 * @param attachments - optional attachment store.
 * @throws {SurfaceCloneError} naming the missing attachment.
 */
export function assertAttachments(
  messages: readonly Message[],
  attachments: AttachmentCheckerLike | undefined,
): void {
  if (attachments === undefined) return
  for (const message of messages) {
    for (const block of message.content) {
      if (block.type === 'image') {
        if (block.offloaded === true) continue
        let path: string | undefined
        try {
          path = attachments.imageHostPath(block.attachment)
        } catch (error) {
          throw new SurfaceCloneError(
            'MISSING_ATTACHMENT',
            `The visible image ${JSON.stringify(block.attachment.name ?? String(block.attachment.attachmentId))} has an invalid attachment reference: ${error instanceof Error ? error.message : String(error)}`,
            { cause: error },
          )
        }
        if (path !== undefined && !existsSync(path)) {
          throw new SurfaceCloneError(
            'MISSING_ATTACHMENT',
            `The visible image ${JSON.stringify(block.attachment.name ?? String(block.attachment.attachmentId))} is missing from ${JSON.stringify(path)}.`,
          )
        }
      } else if (block.type === 'file') {
        let path: string | undefined
        try {
          path = attachments.fileHostPath(block.attachment)
        } catch (error) {
          throw new SurfaceCloneError(
            'MISSING_ATTACHMENT',
            `The visible file ${JSON.stringify(block.attachment.name ?? String(block.attachment.attachmentId))} has an invalid attachment reference: ${error instanceof Error ? error.message : String(error)}`,
            { cause: error },
          )
        }
        if (path !== undefined && !existsSync(path)) {
          throw new SurfaceCloneError(
            'MISSING_ATTACHMENT',
            `The visible file ${JSON.stringify(block.attachment.name ?? String(block.attachment.attachmentId))} is missing from ${JSON.stringify(path)}.`,
          )
        }
      }
    }
  }
}
