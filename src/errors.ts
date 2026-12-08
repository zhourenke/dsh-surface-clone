/**
 * Typed, user-facing failures for the surface-clone operation.
 *
 * Every rejection names the exact input condition that strict mode refuses, so a
 * command result never degrades into a silent summary, a truncated tool result,
 * or a fabricated tool pair.
 *
 * @module @zhourenke/dsh-surface-clone/errors
 */

/** Closed taxonomy of surface-clone refusals. */
export type SurfaceCloneErrorCode =
  | 'SOURCE_BUSY'
  | 'SOURCE_INBOX_NOT_EMPTY'
  | 'SOURCE_SUBAGENT'
  | 'SOURCE_CWD_MISSING'
  | 'SOURCE_OPEN_TURN'
  | 'SOURCE_OPEN_STEP'
  | 'SOURCE_OPEN_COMPACTION'
  | 'SOURCE_PROJECTION_MISMATCH'
  | 'UNSUPPORTED_DEVELOPER_MESSAGE'
  | 'UNSUPPORTED_IMAGE_OFFLOAD'
  | 'UNSUPPORTED_PTC'
  | 'UNSUPPORTED_TOOL_REPAIR'
  | 'UNSUPPORTED_SURFACE_EVENT'
  | 'UNSUPPORTED_PROJECTION'
  | 'UNSUPPORTED_ASSISTANT_PROJECTION'
  | 'UNSUPPORTED_TOOL_HISTORY'
  | 'TOOL_CALL_MISSING'
  | 'TOOL_CALL_DUPLICATE'
  | 'TOOL_CALL_MISMATCH'
  | 'TOOL_RESULT_UNPAIRED'
  | 'TOOL_CALL_UNRESOLVED'
  | 'EMPTY_SURFACE'
  | 'PREFLIGHT_SESSION_REJECTED'
  | 'PREFLIGHT_V4_REJECTED'
  | 'PREFLIGHT_MESSAGE_MISMATCH'
  | 'MISSING_ATTACHMENT'
  | 'TARGET_CONFLICT'
  | 'TARGET_UNREADABLE'
  | 'PERSIST_FAILED'
  | 'ATTACH_FAILED'
  | 'ATTACH_UNKNOWN_WORKSPACE'

/** A refusal that carries a stable code and a human-readable explanation. */
export class SurfaceCloneError extends Error {
  /** Stable machine-readable refusal code. */
  readonly code: SurfaceCloneErrorCode

  /**
   * @param code - stable refusal code.
   * @param message - human-readable explanation, safe to show in a command result.
   * @param options - optional cause for diagnostics.
   */
  constructor(code: SurfaceCloneErrorCode, message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'SurfaceCloneError'
    this.code = code
  }
}

/**
 * Render an unknown failure as one line without losing the cause chain.
 * @param error - thrown value.
 * @returns a single-line description.
 */
export function errorText(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}
