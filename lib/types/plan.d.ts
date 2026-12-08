/**
 * Pure surface-clone planner: turn the current surface into a fresh, dense V4
 * event log with a legal turn/step skeleton, native tool pairing, and no
 * shadowed history.
 *
 * @module @zhourenke/dsh-surface-clone/plan
 */
import type { Message } from '@deepseek-ai/dsh-llm';
import type { EpochHeader, SessionEvent, SessionHeader, SessionId as SessionIdType, SessionMessageProjection, SurfaceFoldResult } from '@deepseek-ai/dsh-session';
import type { SessionSettings, ToolHistorySnapshot } from './source.js';
/** Observable size and composition of one planned clone. */
export interface CloneStats {
    /** Events in the source log at the cut. */
    readonly sourceEventCount: number;
    /** Current visible surface nodes in the source. */
    readonly sourceSurfaceNodeCount: number;
    /** Source events whose content was re-emitted (message nodes, tool calls, header, effective state). */
    readonly sourceCopiedEventCount: number;
    /** Source events whose content is intentionally absent from the clone. */
    readonly sourceDroppedEventCount: number;
    /** Events written to the clone. */
    readonly outputEventCount: number;
    /** Turns written to the clone. */
    readonly turnCount: number;
    /** Steps written across all turns of the clone. */
    readonly stepCount: number;
    /** Clone events with no source counterpart (turn/step skeleton, optional empty system head, title). */
    readonly synthesizedEventCount: number;
    /** Native tool calls re-emitted. */
    readonly toolCallCount: number;
    /** Native tool results re-emitted, with full visible content. */
    readonly toolResultCount: number;
    /** UTF-8 bytes of JSON-encoded visible tool-result content. */
    readonly toolResultBytes: number;
    /** Visible repaired tool results whose call never recorded a start. */
    readonly toolRepairCount: number;
    /** Programmatic tool-dispatch records copied with their root call. */
    readonly ptcDispatchCount: number;
    /** Compaction checkpoints preserved as ordinary user messages. */
    readonly checkpointCount: number;
    /** Historical `request/header` events copied so the tool history folds identically. */
    readonly requestHeaderCount: number;
    /** Model-visible developer tool-change messages copied. */
    readonly developerMessageCount: number;
}
/** Complete candidate for one target session. */
export interface ClonePlan {
    /** Target V4 header. */
    readonly header: SessionHeader;
    /** Dense target event log, contiguous from seq 0. */
    readonly events: readonly SessionEvent[];
    /** Exact messages the source session derives at this cut. */
    readonly sourceMessages: readonly Message[];
    /**
     * Messages the candidate must derive: `sourceMessages` in surface order, with
     * the one identity the host forces a clone to re-mint (a fork-repaired tool
     * result) replaced by the identity the candidate writes.
     */
    readonly targetMessages: readonly Message[];
    /** Source surface fold used to build the candidate. */
    readonly sourceSurface: SurfaceFoldResult;
    /** Source tool history the candidate must reproduce, when one was supplied. */
    readonly sourceToolHistory?: ToolHistorySnapshot;
    /** Latest source request envelope, when the source has one. */
    readonly sourceRequestHeader?: EpochHeader;
    /** Durable title appended to the target, when one is planned. */
    readonly title?: string;
    /** Session-scoped switches carried into the target. */
    readonly settings: SessionSettings;
    /** Plan statistics. */
    readonly stats: CloneStats;
}
/** Inputs for planning one clone. */
export interface PlanInput {
    /** Source session identity. */
    readonly sourceId: SessionIdType;
    /** Source header at the cut. */
    readonly sourceHeader: SessionHeader;
    /** Complete contiguous source log at the cut. */
    readonly sourceEvents: readonly SessionEvent[];
    /** Installed message projections used to derive the current surface. */
    readonly projections: readonly SessionMessageProjection[];
    /** Target creation timestamp. */
    readonly createdAt: number;
    /** Timestamp basis for the log-only title; defaults to `createdAt`. */
    readonly now?: number;
    /** Durable title to append, usually the source title plus a fork sequence. */
    readonly title?: string;
    /** Folded source tool history used to prove the candidate is equivalent. */
    readonly sourceToolHistory?: ToolHistorySnapshot;
}
/**
 * Build one candidate log from the current source surface.
 *
 * The planner copies the current projected message for every surface node,
 * re-emits native `tool/call` records from their assistant blocks, and closes
 * every step/turn it opens. Shadowed history is never copied.
 * @param input - exact source cut and target identity.
 * @returns the candidate log, messages, and statistics.
 * @throws {SurfaceCloneError} when the source shape cannot be reproduced strictly.
 */
export declare function planSurfaceClone(input: PlanInput): ClonePlan;
