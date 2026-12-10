import { DocumentFormatError } from './front-matter.js';
import type { ChunkingStrategy, DocumentChunk } from './types.js';

interface Subsection {
  heading: string;
  lines: string[];
}
interface Chapter {
  heading: string;
  /** Text between the `##` heading and its first `###`. */
  lines: string[];
  subsections: Subsection[];
}
interface ParsedMarkdown {
  /** Text between the H1 (or document start) and the first `##`. */
  introLines: string[];
  h1: string | null;
  chapters: Chapter[];
}

// An ATX heading: 1-6 hashes, then a space and text. A bare "##" is an empty heading (malformed).
const HEADING = /^(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/;
const FENCE = /^[ \t]{0,3}(`{3,}|~{3,})/;
const NUMBERED = /^(\d+(?:\.\d+)*)\.?[ \t]+\S/;

/** Slug used as section_id: lowercase ASCII words joined by single hyphens. */
export function slugify(heading: string): string {
  return heading
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/** "5.3 Working from Another Location" -> "5.3"; null for unnumbered headings. */
export function headingNumber(heading: string): string | null {
  return NUMBERED.exec(heading)?.[1] ?? null;
}

/**
 * Reads the heading hierarchy: one optional `#` title, `##` chapters, `###` subsections.
 * Deeper headings (`####`+) stay inside their section's text. Headings inside fenced code
 * blocks are ignored. Structural problems (second title, `###` with no chapter, empty
 * headings) make the document malformed.
 */
function parseMarkdown(body: string): ParsedMarkdown {
  const problems: string[] = [];
  const parsed: ParsedMarkdown = { introLines: [], h1: null, chapters: [] };
  let chapter: Chapter | null = null;
  let subsection: Subsection | null = null;
  let fence: string | null = null;

  const target = (): string[] => subsection?.lines ?? chapter?.lines ?? parsed.introLines;

  for (const [index, line] of body.split('\n').entries()) {
    const fenceMatch = FENCE.exec(line);
    if (fenceMatch) {
      const marker = (fenceMatch[1] as string).charAt(0);
      if (fence === null) fence = marker;
      else if (fence === marker) fence = null;
      target().push(line);
      continue;
    }
    const heading = fence === null ? HEADING.exec(line) : null;
    if (!heading) {
      target().push(line);
      continue;
    }
    const level = (heading[1] as string).length;
    const text = (heading[2] ?? '').replace(/[ \t]+#+$/, '').trim();
    if (level <= 3 && text === '') {
      problems.push(`line ${index + 1}: heading has no text`);
      continue;
    }
    if (level === 1) {
      if (parsed.h1 !== null || chapter !== null) {
        problems.push(
          `line ${index + 1}: more than one top-level "#" title, or one after a section`,
        );
      }
      parsed.h1 = text;
    } else if (level === 2) {
      chapter = { heading: text, lines: [], subsections: [] };
      subsection = null;
      parsed.chapters.push(chapter);
    } else if (level === 3) {
      if (chapter === null) {
        problems.push(`line ${index + 1}: "###" subsection appears before any "##" chapter`);
        continue;
      }
      subsection = { heading: text, lines: [] };
      chapter.subsections.push(subsection);
    } else {
      target().push(line);
    }
  }
  if (fence !== null) problems.push('a fenced code block is never closed');
  if (problems.length > 0) throw new DocumentFormatError(problems);
  return parsed;
}

const clean = (lines: string[]): string => lines.join('\n').trim();

interface Draft {
  heading: string;
  chapter: string;
  subsection: string | null;
  content: string;
}

function draftsFor(parsed: ParsedMarkdown, strategy: ChunkingStrategy, title: string): Draft[] {
  const drafts: Draft[] = [];

  // Text before the first "##" is kept (never silently dropped), filed under the title.
  const intro = clean(parsed.introLines);
  if (intro !== '') {
    const heading = parsed.h1 ?? title;
    drafts.push({ heading, chapter: heading, subsection: null, content: intro });
  }

  for (const chapter of parsed.chapters) {
    if (strategy === 'chapter') {
      // Nested subsection headings stay in the text so numbered subsections remain citable.
      const parts = [clean(chapter.lines)];
      for (const sub of chapter.subsections)
        parts.push(`### ${sub.heading}\n\n${clean(sub.lines)}`);
      drafts.push({
        heading: chapter.heading,
        chapter: chapter.heading,
        subsection: null,
        content: parts.filter((part) => part !== '').join('\n\n'),
      });
      continue;
    }
    // subsection strategy
    const own = clean(chapter.lines);
    if (own !== '' || chapter.subsections.length === 0) {
      drafts.push({
        heading: chapter.heading,
        chapter: chapter.heading,
        subsection: null,
        content: own,
      });
    }
    for (const sub of chapter.subsections) {
      drafts.push({
        heading: sub.heading,
        chapter: chapter.heading,
        subsection: sub.heading,
        content: clean(sub.lines),
      });
    }
  }
  return drafts;
}

export interface ChunkResult {
  chunks: DocumentChunk[];
  /** Non-fatal observations, e.g. an empty section that was skipped. */
  warnings: string[];
}

/**
 * Splits a document body into chunks following its heading hierarchy.
 * Throws DocumentFormatError for malformed structure, duplicate section ids, or no content.
 */
export function chunkDocument(
  body: string,
  strategy: ChunkingStrategy,
  title: string,
): ChunkResult {
  const parsed = parseMarkdown(body);
  const warnings: string[] = [];
  const chunks: DocumentChunk[] = [];
  const seen = new Map<string, string>();

  for (const draft of draftsFor(parsed, strategy, title)) {
    if (draft.content === '') {
      warnings.push(`section "${draft.heading}" has no text and was skipped`);
      continue;
    }
    const sectionId = slugify(draft.heading);
    if (sectionId === '') {
      throw new DocumentFormatError([`heading "${draft.heading}" has no usable characters`]);
    }
    const clash = seen.get(sectionId);
    if (clash !== undefined) {
      throw new DocumentFormatError([
        `sections "${clash}" and "${draft.heading}" produce the same section id "${sectionId}"`,
      ]);
    }
    seen.set(sectionId, draft.heading);
    chunks.push({
      chunkIndex: chunks.length,
      sectionId,
      heading: draft.heading,
      chapter: draft.chapter,
      chapterNumber: headingNumber(draft.chapter),
      subsection: draft.subsection,
      subsectionNumber: draft.subsection === null ? null : headingNumber(draft.subsection),
      content: draft.content,
    });
  }
  if (chunks.length === 0) throw new DocumentFormatError(['document has no indexable content']);
  return { chunks, warnings };
}
