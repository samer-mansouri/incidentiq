/**
 * The project service a file belongs to: the full slug in the path, or a word that only one service has in its
 * slug ("payment" for "sim-payment" when every service starts with "sim").
 */
export function serviceForPath(path: string, slugs: string[]): string | null {
  const lower = path.toLowerCase();
  const full = slugs.filter((s) => lower.includes(s.toLowerCase())).sort((a, b) => b.length - a.length)[0];
  if (full) return full;
  const words = new Set(lower.split(/[^a-z0-9]+/));
  const matches = slugs.filter((slug) =>
    slug
      .toLowerCase()
      .split('-')
      .some((w) => w.length >= 4 && words.has(w) && slugs.filter((o) => o.toLowerCase().split('-').includes(w)).length === 1),
  );
  return matches.length === 1 ? matches[0]! : null;
}
