/**
 * Source-session admission: settle the live cut and refuse unsupported history.
 *
 * The deterministic target identity is derived by the planner from the planned
 * clone itself, not from this snapshot.
 *
 * @module @zhourenke/dsh-surface-clone/source
 */
import type { Message, UserMessage } from '@deepseek-ai/dsh-llm';
import type { SessionEvent, SessionHeader, SessionId as SessionIdType } from '@deepseek-ai/dsh-session';
/**
 * The tool-declaration history a session projects into its next request.
 *
 * `tools` is the declaration series baseline and `updates` are the developer
 * messages that introduced later definitions. The host folds this from request
 * headers and developer messages; a clone that reproduces it presents the same
 * tool catalog to the model on continuation.
 */
export interface ToolHistorySnapshot {
    readonly tools: readonly unknown[];
    readonly updates: readonly {
        readonly messageId: string;
        readonly additions: readonly unknown[];
    }[];
}
/** The narrow live-session face this plugin reads. */
export interface LiveSession {
    readonly id: SessionIdType;
    readonly header: SessionHeader;
    /** Next event sequence number (the log length). */
    readonly seq: number;
    /** Immutable snapshot of the complete contiguous log. */
    readEvents(): Promise<readonly SessionEvent[]>;
    /** Current model-visible messages. */
    deriveMessages(): Message[];
    /** Folded tool-declaration history, when this host exposes it. */
    toolHistory?(): ToolHistorySnapshot;
}
/** The narrow live-agent face this plugin reads. */
export interface LiveAgent {
    /** `idle` means no driver is active. */
    readonly status: 'idle' | 'running';
    /** Durable pending input owned by the driver. */
    readonly inbox: {
        readonly nextTurn: readonly unknown[];
        readonly nextStep: readonly unknown[];
    };
    /** The session this agent drives. */
    readonly session: LiveSession;
    /** Queue an ordinary follow-up turn; used to recover a rejected command line. */
    readonly followup?: (message: UserMessage) => void;
}
/** One exact source cut: header, raw log, and its derived messages. */
export interface SourceSnapshot {
    readonly id: SessionIdType;
    readonly header: SessionHeader;
    readonly events: readonly SessionEvent[];
    readonly messages: readonly Message[];
    /** Folded tool history, when the live session exposes it. */
    readonly toolHistory?: ToolHistorySnapshot;
}
/**
 * Capture one exact live cut after proving the agent is settled.
 *
 * The check order matters for the user: a running turn is reported before its
 * pending inbox, and a pending inbox is reported before any log inspection.
 * @param agent - receiving live agent.
 * @returns the exact source cut.
 * @throws {SurfaceCloneError} when the agent is running or still owns pending input.
 */
export declare function snapshotLiveSource(agent: LiveAgent): Promise<SourceSnapshot>;
/**
 * Refuse a source that cannot become an independent top-level session.
 *
 * Everything else is decided per surface node by the planner: a log-only record
 * whose visible node is copied (image offload marks, PTC sub-call dispatch,
 * repaired tool results) travels with that node, and one whose node is shadowed
 * is left behind with the rest of the omitted history.
 * @param header - source header.
 * @throws {SurfaceCloneError} naming the first unsupported feature.
 */
export declare function assertSupportedSource(header: SessionHeader): void;
/**
 * Prove the source log is settled: no open turn, step, or compaction.
 * @param events - complete source log.
 * @throws {SurfaceCloneError} naming the open boundary.
 */
export declare function assertSettledSource(events: readonly SessionEvent[]): void;
/** Latest event of one type without requiring compile-time knowledge of plugin event types. */
export declare function latestMatching(events: readonly SessionEvent[], type: string): SessionEvent | undefined;
/** Effective durable state that a continuation needs beyond the message surface. */
export interface EffectiveState {
    /** Latest explicit model selection, if any. */
    readonly modelSelection?: SessionEvent;
    /** Latest selected agent preset, if any. */
    readonly agentPreset?: SessionEvent;
    /** Latest working-directory change, if any. */
    readonly workingDirectory?: SessionEvent;
    /** Latest recorded permission-preset identity, if any. */
    readonly permissionPreset?: SessionEvent;
    /** Latest recorded sandbox (file policy) mode, if any. */
    readonly sandboxMode?: SessionEvent;
    /** Latest recorded approval policy, if any. */
    readonly approvalPolicy?: SessionEvent;
    /** Latest agent-team collaboration switch, if any. */
    readonly teamMode?: SessionEvent;
    /** Latest plan-mode switch, if any. */
    readonly planMode?: SessionEvent;
    /** Latest request header in force. */
    readonly requestHeader?: SessionEvent;
}
/**
 * Collect effective log-only state that must travel with the visible surface.
 * @param events - complete source log.
 * @returns the latest state events.
 */
export declare function effectiveState(events: readonly SessionEvent[]): EffectiveState;
/**
 * Durable session-scoped switches the user set on a session.
 *
 * These are settings, not history: the host folds them from the log to decide
 * how the session runs, and every projection that reads them defaults to the
 * deployment's composition default when the log carries no record. A clone is a
 * new root session, so nothing is inherited implicitly — without these records
 * the clone silently runs under the composition default instead of the setting
 * the source was actually using.
 */
export interface SessionSettings {
    /** Last permission-preset identity the session recorded. */
    readonly preset?: string;
    /** Effective file policy recorded for the session. */
    readonly sandbox?: string;
    /** Effective approval policy recorded for the session. */
    readonly approval?: string;
    /** Agent-team collaboration switch. */
    readonly teamEnabled?: boolean;
    /** Plan-mode switch. */
    readonly planActive?: boolean;
}
/**
 * Read the session-scoped switches recorded in a log.
 * @param events - a source cut, or a planned or stored clone log.
 * @returns the switches the log actually carries; absent switches stay absent.
 */
export declare function sessionSettingsOf(events: readonly SessionEvent[]): SessionSettings;
