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
import type { FileBlock, ImageBlock, Message } from '@deepseek-ai/dsh-llm';
/** The narrow attachment-store face used for reachability checks. */
export interface AttachmentCheckerLike {
    imageHostPath(ref: ImageBlock['attachment']): string | undefined;
    fileHostPath(ref: FileBlock['attachment']): string | undefined;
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
export declare function assertAttachments(messages: readonly Message[], attachments: AttachmentCheckerLike | undefined): void;
