/**
 * A link a panel renders as `<a href>` from data the platform did not write —
 * a catalog repository's `url` or `documentation`. Only an absolute http(s)
 * URL passes; anything else (`javascript:`, `data:`, a relative path, text
 * that is not a URL) becomes null, so the panel shows no link at all.
 */
export function webLinkOrNull(value: unknown): string | null {
  if (typeof value !== 'string' || value.trim() === '') return null;
  let parsed: URL;
  try {
    parsed = new URL(value.trim());
  } catch {
    return null;
  }
  return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.href : null;
}
