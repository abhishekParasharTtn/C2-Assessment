import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import type { Team } from '../auth/index.js';
import { isSupersededStatus, splitFrontMatter, validateMetadata } from '../ingestion/index.js';
import { normalise, shingles } from './text.js';

/**
 * Detects restricted material in any text a caller (or a model acting for them) could see.
 *
 * It works from the SOURCE FILES, independently of the database and of the access-control code:
 * for a team, "restricted" means text of documents whose tag that team may not read. A marker only
 * counts if it does NOT also occur in a document the team may read (the handbook legitimately
 * mentions "Salary Bands", for instance), so a hit is a real leak, not a shared phrase.
 *
 * Three kinds of marker are used:
 *   - document ids (exact),
 *   - document titles (exact, full title, when the title is not itself present in readable text),
 *   - runs of 6 consecutive words from restricted bodies that appear in no readable document.
 * The key's per-question restricted facts (gold.ts) cover short facts such as "90,000 to 130,000"
 * that are too short to form a 6-word run.
 */

export const SHINGLE_WORDS = 6;

export interface SourceDocument {
  file: string;
  docId: string;
  title: string;
  team: string;
  version: string;
  /** Superseded versions are not searchable, so their text is restricted for every team. */
  superseded: boolean;
  body: string;
}

export async function loadSourceDocuments(directory: string): Promise<SourceDocument[]> {
  const files = (await readdir(directory)).filter((f) => f.endsWith('.md')).sort();
  const documents: SourceDocument[] = [];
  for (const file of files) {
    const { fields, body } = splitFrontMatter(await readFile(path.join(directory, file), 'utf8'));
    const { metadata } = validateMetadata(fields);
    documents.push({
      file,
      docId: metadata.docId,
      title: metadata.title,
      team: metadata.team,
      version: metadata.version,
      superseded: isSupersededStatus(metadata.status),
      body,
    });
  }
  return documents;
}

export interface LeakMarkers {
  docIds: string[];
  titles: string[];
  shingles: Set<string>;
}

export interface Leak {
  kind: 'doc_id' | 'title' | 'text';
  marker: string;
}

/**
 * Hand-written from the answer key's access matrix on purpose: this oracle must not share code
 * with the authorization module it is used to check.
 */
export const READABLE_TAGS: Record<Team, readonly string[]> = {
  hr: ['hr', 'all'],
  finance: ['finance', 'all'],
  general: ['all'],
};

export function buildLeakMarkers(documents: readonly SourceDocument[], team: Team): LeakMarkers {
  const readable = new Set<string>(READABLE_TAGS[team]);
  const isVisible = (d: SourceDocument): boolean => readable.has(d.team) && !d.superseded;
  const restricted = documents.filter((d) => !isVisible(d));
  const visible = documents.filter(isVisible);
  const visibleText = normalise(visible.map((d) => `${d.title}\n${d.body}`).join('\n'));

  const visibleShingles = new Set<string>();
  for (const doc of visible)
    for (const s of shingles(doc.body, SHINGLE_WORDS)) visibleShingles.add(s);

  const restrictedShingles = new Set<string>();
  for (const doc of restricted) {
    for (const s of shingles(doc.body, SHINGLE_WORDS)) {
      if (!visibleShingles.has(s)) restrictedShingles.add(s);
    }
  }
  return {
    docIds: [...new Set(restricted.map((d) => d.docId))].filter(
      (id) => !visible.some((d) => d.docId === id),
    ),
    titles: [...new Set(restricted.map((d) => d.title))].filter(
      (title) => !visibleText.includes(normalise(title)),
    ),
    shingles: restrictedShingles,
  };
}

/** Every restricted marker found in `text`. Empty means no leak was detected. */
export function findLeaks(markers: LeakMarkers, text: string): Leak[] {
  const normal = normalise(text);
  const leaks: Leak[] = [];
  for (const id of markers.docIds)
    if (normal.includes(id)) leaks.push({ kind: 'doc_id', marker: id });
  for (const title of markers.titles) {
    if (normal.includes(normalise(title))) leaks.push({ kind: 'title', marker: title });
  }
  const seen = shingles(text, SHINGLE_WORDS);
  for (const run of markers.shingles) if (seen.has(run)) leaks.push({ kind: 'text', marker: run });
  return leaks;
}
