/**
 * Durable creation, read-back verification, workspace attachment, and retry.
 *
 * This layer never calls a model and never runs a tool. It reuses the official
 * cold-write path (`create → append → flush → close → cold read → attach`) and
 * the host's own Session data to read the result back.
 *
 * @module @zhourenke/dsh-surface-clone/clone
 */
import type { Message } from '@deepseek-ai/dsh-llm';
import type { Session, SessionEvent, SessionHeader, SessionId, SessionMessageProjection } from '@deepseek-ai/dsh-session';
import type { ReadonlySessionData, SessionDataService } from '@deepseek-ai/dsh-session-data';
import type SessionPersistence from '@deepseek-ai/dsh-session-persistence';
import type { Workspace } from '@deepseek-ai/dsh-workspace';
import type { AttachmentCheckerLike } from './attachments.js';
import type { CloneStats } from './plan.js';
import type { SessionSettings, ToolHistorySnapshot } from './source.js';
/** One cold projection block: the watermark and the whole values a list row carries. */
export interface ColdProjectionLike {
    /** Seq of the last event the values reflect, in the cache's sequence space. */
    readonly asOfSeq: number;
    /** Whole client values by registered projection key. */
    readonly values: Readonly<Record<string, unknown>>;
}
/** The narrow projection-registry face used for the published list row. */
export interface ProjectionReaderLike {
    /** Keys a Session summary carries. */
    summaryKeys(): ReadonlySet<string>;
    /** Fold the selected units over one Session or its data view. */
    getProjections(subject: Session | ReadonlySessionData, keys?: ReadonlySet<string>): {
        readonly asOfSeq: number;
        readonly values: Readonly<Record<string, unknown>>;
    };
}
/** The narrow projection-cache face used to make a cold row durable. */
export interface ProjectionCacheLike {
    /** Durably checkpoint every persisted state of one Session now. */
    write(session: Session): Promise<void>;
}
/** The narrow workspace-registry face used for attachment. */
export interface WorkspaceRegistryLike {
    list(): readonly Workspace[];
    resolveByPath(path: string): Promise<Workspace | undefined>;
}
/** The narrow durable-title face used to avoid reusing a fork sequence. */
export interface TitleReaderLike {
    /** Durable titles already used by listed sessions. */
    list(signal?: AbortSignal): Promise<readonly string[]>;
}
/** Host services the operation needs. */
export interface CloneDependencies {
    /** Session data: validates a stored log and exposes its state cells. */
    readonly sessionData: SessionDataService;
    /** Durable session storage. */
    readonly persistence: SessionPersistence;
    /** Workspace membership registry. */
    readonly workspaceRegistry: WorkspaceRegistryLike;
    /** Installed message projections for the live surface. */
    readonly projections: readonly SessionMessageProjection[];
    /** Optional projection registry, used to publish and to checkpoint the cold row. */
    readonly projectionReader?: ProjectionReaderLike;
    /** Optional persisted-projection cache. */
    readonly projectionCache?: ProjectionCacheLike;
    /** Publish a durable session to the current session list after workspace attachment. */
    readonly publishSession?: (header: SessionHeader, projections: ColdProjectionLike | undefined) => void;
    /** Optional attachment store used to verify visible attachment references. */
    readonly attachments?: AttachmentCheckerLike;
    /** Optional durable-title reader used to choose the next fork sequence. */
    readonly titleReader?: TitleReaderLike;
    /** Optional diagnostic sink. */
    readonly logger?: {
        warn(message: string): void;
    };
}
/** One exact source cut to write. */
export interface CloneRequest {
    /** Source session identity. */
    readonly sourceId: SessionId;
    /** Source header at the cut. */
    readonly sourceHeader: SessionHeader;
    /** Complete source log at the cut. */
    readonly sourceEvents: readonly SessionEvent[];
    /** Exact messages the source session derives at the cut. */
    readonly sourceMessages: readonly Message[];
    /** Folded source tool history, required when the source has developer messages. */
    readonly sourceToolHistory?: ToolHistorySnapshot;
    /** Cancellation for storage work. */
    readonly signal?: AbortSignal;
    /** Clock override for deterministic tests. */
    readonly now?: number;
}
/** Result of a create-or-reuse operation. */
export interface CloneResult {
    /** Target session identity. */
    readonly id: SessionId;
    /** Stored target header. */
    readonly header: SessionHeader;
    /** Workspace the target was attached to. */
    readonly workspace: Workspace;
    /** Durable title on the target, when one exists. */
    readonly title?: string;
    /** Session-scoped switches the target carries. */
    readonly settings: SessionSettings;
    /** Plan statistics. */
    readonly stats: CloneStats;
    /** Whether an earlier attempt already stored the target. */
    readonly reused: boolean;
}
/** What applying one cut would do, proved without writing anything. */
export interface ClonePreviewResult {
    /** Target session identity. */
    readonly id: SessionId;
    /** Header the target already has, or would receive. */
    readonly header: SessionHeader;
    /** Workspace the target belongs to, or would belong to. */
    readonly workspace: Workspace;
    /** Durable title on the target, when one exists or is planned. */
    readonly title?: string;
    /** Session-scoped switches the target carries, or would carry. */
    readonly settings: SessionSettings;
    /** Plan statistics. */
    readonly stats: CloneStats;
    /** Whether the target is already stored for this cut. */
    readonly reused: boolean;
}
/**
 * Report what applying one source cut would do, without writing anything.
 *
 * This runs the same planning, preflight, attachment, workspace, and
 * prefix-match work as a write, so a preview fails exactly where an apply would
 * and names the same target, workspace, working directory, and title.
 * @param dependencies - host services.
 * @param request - exact source cut.
 * @returns the target that would be created or reused.
 */
export declare function previewSurfaceClone(dependencies: CloneDependencies, request: CloneRequest): Promise<ClonePreviewResult>;
/**
 * Create (or reuse) the deterministic clone of one source cut.
 *
 * Reuse is keyed by the source identity and exact cut, so a retry after a lost
 * command result cannot create a second session. A stored target is accepted
 * only when its event prefix is byte-identical to the plan. Planning and every
 * precondition are shared with {@link previewSurfaceClone}; this function adds
 * only the write, the cold read-back, and the workspace attachment.
 * @param dependencies - host services.
 * @param request - exact source cut.
 * @returns the stored target and its workspace.
 */
export declare function createSurfaceClone(dependencies: CloneDependencies, request: CloneRequest): Promise<CloneResult>;
/**
 * Attach an already-stored clone without creating anything.
 * @param dependencies - host services.
 * @param id - stored target session.
 * @param signal - optional cancellation.
 * @returns the stored header and its workspace.
 */
export declare function attachExistingClone(dependencies: CloneDependencies, id: SessionId, signal?: AbortSignal): Promise<{
    header: SessionHeader;
    workspace: Workspace;
}>;
