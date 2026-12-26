import type { Parameter } from './catalog.js';

type RequirableParameter = Pick<Parameter, 'key' | 'label' | 'default' | 'required'> & { readonly type: string };

/**
 * Whether a value counts as given: `false` and 0 do, blank text and an empty
 * list do not, nor does what never reaches the application (an object, or a
 * list where one value is expected).
 */
function isGiven(value: unknown, type: string): boolean {
  if (typeof value === 'string') return value.trim() !== '';
  if (Array.isArray(value)) return type === 'string[]' && value.length > 0;
  return typeof value === 'number' || typeof value === 'boolean';
}

/**
 * The required parameters of a catalog entry, held against the values of a new
 * deployment: `defaults` are the ones to take from the catalog because no value
 * was given, `missing` the ones that have no default either. The API refuses a
 * deployment with a missing one; the panel does not offer to send it.
 */
export function checkRequiredParameters<P extends RequirableParameter>(
  parameters: readonly P[] | null | undefined,
  values: Readonly<Record<string, unknown>>,
): { missing: P[]; defaults: Record<string, unknown> } {
  const open = (parameters ?? []).filter((p) => p.required && !isGiven(values[p.key], p.type));
  return {
    missing: open.filter((p) => !isGiven(p.default, p.type)),
    defaults: Object.fromEntries(open.filter((p) => isGiven(p.default, p.type)).map((p) => [p.key, p.default])),
  };
}
