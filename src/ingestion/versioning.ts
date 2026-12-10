/** Compares dotted numeric versions segment by segment ("2.10" > "2.9", "2" == "2.0"). */
export function compareVersions(a: string, b: string): number {
  const left = a.split('.').map(Number);
  const right = b.split('.').map(Number);
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0);
    if (diff !== 0) return diff < 0 ? -1 : 1;
  }
  return 0;
}

/** A document whose front-matter status says it has been replaced is never "current". */
export function isSupersededStatus(status: string): boolean {
  return /^superseded\b/i.test(status.trim());
}

export interface VersionCandidate {
  docId: string;
  version: string;
  status: string;
}

export interface CurrentSelection<T> {
  current: Map<string, T>;
  /** doc_ids that have documents but no eligible (valid, non-superseded) version. */
  withoutCurrent: string[];
  /** doc_ids where a higher version exists but is not eligible, so an older one was chosen. */
  olderChosen: string[];
}

/**
 * For each doc_id, picks the highest-versioned document that is valid and not marked
 * superseded. Callers pass only documents that already passed validation, so "valid" is
 * enforced before this point.
 */
export function selectCurrentVersions<T extends VersionCandidate>(
  documents: readonly T[],
): CurrentSelection<T> {
  const byDoc = new Map<string, T[]>();
  for (const doc of documents) byDoc.set(doc.docId, [...(byDoc.get(doc.docId) ?? []), doc]);

  const current = new Map<string, T>();
  const withoutCurrent: string[] = [];
  const olderChosen: string[] = [];
  for (const [docId, versions] of byDoc) {
    const sorted = [...versions].sort((a, b) => compareVersions(b.version, a.version));
    const eligible = sorted.find((doc) => !isSupersededStatus(doc.status));
    if (!eligible) {
      withoutCurrent.push(docId);
      continue;
    }
    current.set(docId, eligible);
    if (sorted[0] !== eligible) olderChosen.push(docId);
  }
  return { current, withoutCurrent, olderChosen };
}
