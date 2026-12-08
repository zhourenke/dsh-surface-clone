/**
 * Typed, user-facing failures for the surface-clone operation.
 *
 * Every rejection names the exact input condition that strict mode refuses, so a
 * command result never degrades into a silent summary, a truncated tool result,
 * or a fabricated tool pair.
 *
 * @module @zhourenke/dsh-surface-clone/errors
 */
/** A refusal that carries a stable code and a human-readable explanation. */
export class SurfaceCloneError extends Error {
    /** Stable machine-readable refusal code. */
    code;
    /**
     * @param code - stable refusal code.
     * @param message - human-readable explanation, safe to show in a command result.
     * @param options - optional cause for diagnostics.
     */
    constructor(code, message, options) {
        super(message, options);
        this.name = 'SurfaceCloneError';
        this.code = code;
    }
}
/**
 * Render an unknown failure as one line without losing the cause chain.
 * @param error - thrown value.
 * @returns a single-line description.
 */
export function errorText(error) {
    if (error instanceof Error)
        return error.message;
    return String(error);
}
