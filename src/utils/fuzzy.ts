const MAX_FUZZY_LENGTH = 512;

export function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (Math.max(a.length, b.length) > MAX_FUZZY_LENGTH) return Math.max(a.length, b.length);
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;

  if (a.length > b.length) {
    [a, b] = [b, a];
  }

  const aLen = a.length;
  const bLen = b.length;

  let prev = new Array(aLen + 1);
  let curr = new Array(aLen + 1);

  for (let i = 0; i <= aLen; i++) prev[i] = i;

  for (let j = 1; j <= bLen; j++) {
    curr[0] = j;
    for (let i = 1; i <= aLen; i++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      curr[i] = Math.min(
        prev[i] + 1,
        curr[i - 1] + 1,
        prev[i - 1] + cost
      );
    }
    [prev, curr] = [curr, prev];
  }

  return prev[aLen];
}

export function trigramSimilarity(a: string, b: string): number {
  if (Math.max(a.length, b.length) > MAX_FUZZY_LENGTH) return a === b ? 1 : 0;
  const triA = trigrams(a);
  const triB = trigrams(b);

  if (triA.size === 0 && triB.size === 0) return a === b ? 1 : 0;
  if (triA.size === 0 || triB.size === 0) return 0;

  let intersection = 0;
  for (const t of triA) {
    if (triB.has(t)) intersection++;
  }

  const union = triA.size + triB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

export function nameScore(nameLower: string, queryLower: string): number {
  if (nameLower === queryLower) return 100;
  if (nameLower.startsWith(queryLower)) return 80;
  if (nameLower.includes(queryLower)) return 60;
  return 0;
}

export function fuzzyNameScore(nameLower: string, queryLower: string): number {
  const dist = levenshtein(queryLower, nameLower);
  if (dist <= 1) return 40;
  if (dist <= 2) return 20;
  const sim = trigramSimilarity(queryLower, nameLower);
  if (sim > 0.3) return 15;
  return 0;
}

function trigrams(s: string): Set<string> {
  const set = new Set<string>();
  const padded = `  ${s} `;
  for (let i = 0; i <= padded.length - 3; i++) {
    set.add(padded.slice(i, i + 3));
  }
  return set;
}
