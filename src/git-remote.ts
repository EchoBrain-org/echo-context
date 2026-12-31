/** A git remote as it may be stored: without the user and password a URL
 * can carry before its host. */
export function scrubOriginUrlCredentials(raw: string | null | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (trimmed === undefined || trimmed.length === 0) return undefined;
  const schemeIdx = trimmed.indexOf('://');
  if (schemeIdx === -1) return trimmed;
  const prefix = trimmed.slice(0, schemeIdx + 3);
  const rest = trimmed.slice(schemeIdx + 3);
  const atIdx = rest.indexOf('@');
  if (atIdx === -1) return trimmed;
  const firstPathIdx = rest.search(/[/?#]/);
  if (firstPathIdx !== -1 && atIdx > firstPathIdx) return trimmed;
  return `${prefix}${rest.slice(atIdx + 1)}`;
}
