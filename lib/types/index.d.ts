/**
 * `/surface-clone` — rebuild the current model-visible surface as a new,
 * independent V4 session without a model call.
 *
 * One settled source cut becomes one dense target log: the visible system,
 * user, assistant, tool-call, and tool-result records keep their original
 * identity and content, while shadowed history, attempts, retries, approvals the
 * source already answered, and run state stay behind. Session-scoped switches do
 * travel: a clone is a new root session that inherits nothing implicitly, so the
 * model, the agent preset, the working directory, the permission preset with its
 * sandbox and approval knobs, agent-team collaboration, and plan mode are all
 * re-recorded on the target. A running turn, pending inbox, open compaction,
 * unsupported projection, or incomplete tool pair is refused loudly.
 *
 * @module @zhourenke/dsh-surface-clone
 */
import type { Context } from '@deepseek-ai/cordis';
export { SurfaceCloneError } from './errors.js';
export type { SurfaceCloneErrorCode } from './errors.js';
export { assertAttachments } from './attachments.js';
export type { AttachmentCheckerLike } from './attachments.js';
export { attachExistingClone, createSurfaceClone, previewSurfaceClone } from './clone.js';
export type { ColdProjectionLike, CloneDependencies, ClonePreviewResult, CloneRequest, CloneResult, ProjectionCacheLike, ProjectionReaderLike, WorkspaceRegistryLike, } from './clone.js';
export { inspectSessionLog, sessionInspector } from './inspect.js';
export type { CloneInspector } from './inspect.js';
export { planSurfaceClone } from './plan.js';
export type { ClonePlan, CloneStats, PlanInput } from './plan.js';
export { preflightPlan, verifyStoredClone } from './preflight.js';
export { snapshotLiveSource, sessionSettingsOf } from './source.js';
export type { SessionSettings, ToolHistorySnapshot } from './source.js';
/** Plugin identity used by the bundle patch. */
export declare const name = "surface-clone";
/** Host services that must be ready before the command can be registered. */
export declare const inject: string[];
/**
 * Register `/surface-clone` for the composed human-command adapters.
 * @param ctx - host context carrying commands, sessions, persistence, and workspaces.
 */
export declare function apply(ctx: Context): void;
