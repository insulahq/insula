/**
 * Limits of the agent path that tool descriptions quote. Kept apart from
 * executor.ts so tools.ts and meta-tools.ts can state them without importing
 * the executor (which imports tools.ts).
 */

/** Largest response handed back to an agent before it is cut. */
export const MAX_RESULT_CHARS = 200_000;

/** MAX_RESULT_CHARS as a description says it: "200,000". */
export const MAX_RESULT_TEXT = MAX_RESULT_CHARS.toLocaleString('en-US');
