import { parseDocumentTeam } from '../auth/authorization.js';
import type { DocumentMetadata } from './types.js';

export class DocumentFormatError extends Error {
  constructor(public readonly problems: string[]) {
    super(problems.join('; '));
    this.name = 'DocumentFormatError';
  }
}

export interface SplitDocument {
  fields: Record<string, string>;
  /** Markdown after the closing `---`. */
  body: string;
}

const KEY_VALUE = /^([A-Za-z_][A-Za-z0-9_]*):(?:[ \t]+(.*))?$/;
// YAML constructs we deliberately do not interpret; failing is safer than guessing.
const UNSUPPORTED_VALUE_START = /^[[{|>&*!%@`]/;

/** Normalises line endings and strips a UTF-8 BOM so hashing and parsing are stable. */
export function normalizeSource(raw: string): string {
  return raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
}

/**
 * Splits `---`-delimited front matter from the body and reads it as flat `key: value` pairs.
 *
 * Only flat scalars are supported (the dataset uses nothing else). Values stay strings, so
 * `version: 3.0` is "3.0" and `date: 2026-01-05` is "2026-01-05" (a full YAML parser would
 * turn them into a number and a Date). Lists, nested maps, block scalars, anchors, duplicate
 * keys and inline comments are rejected rather than silently misread.
 */
export function splitFrontMatter(source: string): SplitDocument {
  const lines = normalizeSource(source).split('\n');
  if (lines[0] !== '---') throw new DocumentFormatError(['front matter is missing']);
  const end = lines.indexOf('---', 1);
  if (end === -1) throw new DocumentFormatError(['front matter is not terminated by "---"']);

  const fields: Record<string, string> = {};
  const problems: string[] = [];
  for (let i = 1; i < end; i++) {
    const line = lines[i] ?? '';
    if (line.trim() === '' || line.trimStart().startsWith('#')) continue;
    const match = KEY_VALUE.exec(line);
    if (!match) {
      problems.push(`front matter line ${i + 1} is not a simple "key: value" pair`);
      continue;
    }
    const key = match[1] as string;
    let value = (match[2] ?? '').trim();
    if (Object.hasOwn(fields, key)) {
      problems.push(`front matter key "${key}" is duplicated`);
      continue;
    }
    if (UNSUPPORTED_VALUE_START.test(value) || /\s#/.test(value)) {
      problems.push(`front matter value for "${key}" uses unsupported YAML syntax`);
      continue;
    }
    const quoted = /^(["'])(.*)\1$/.exec(value);
    if (quoted) value = quoted[2] as string;
    fields[key] = value;
  }
  if (problems.length > 0) throw new DocumentFormatError(problems);
  return { fields, body: lines.slice(end + 1).join('\n') };
}

const DOC_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const VERSION = /^\d+(?:\.\d+){0,3}$/;
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const KNOWN_KEYS = new Set([
  'title',
  'doc_id',
  'team',
  'date',
  'version',
  'status',
  'confidentiality',
]);
const MAX_TEXT = 200;

function isRealDate(value: string): boolean {
  const match = ISO_DATE.exec(value);
  if (!match) return false;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  );
}

export interface ValidatedMetadata {
  metadata: DocumentMetadata;
  /** Front-matter keys we do not use; reported as warnings, never trusted. */
  unknownKeys: string[];
}

/** Validates front matter. Throws DocumentFormatError listing every problem found. */
export function validateMetadata(fields: Record<string, string>): ValidatedMetadata {
  const problems: string[] = [];
  const get = (key: string): string => fields[key]?.trim() ?? '';

  for (const key of ['title', 'doc_id', 'team', 'date', 'version']) {
    if (get(key) === '') problems.push(`required front matter field "${key}" is missing or empty`);
  }
  const title = get('title');
  const docId = get('doc_id');
  const teamRaw = get('team');
  const date = get('date');
  const version = get('version');
  const status = get('status') || 'current';
  const confidentiality = get('confidentiality') || null;

  if (title.length > MAX_TEXT) problems.push('"title" is too long');
  if (docId !== '' && !DOC_ID.test(docId)) {
    problems.push('"doc_id" must be lowercase letters, digits and single hyphens');
  }
  if (docId.length > MAX_TEXT) problems.push('"doc_id" is too long');

  const team = parseDocumentTeam(teamRaw);
  if (teamRaw !== '' && team === null) {
    // The tag value is not echoed back: it is untrusted input and may be sensitive.
    problems.push('"team" is not a known document team tag (expected hr, finance or all)');
  }
  if (date !== '' && !isRealDate(date)) problems.push('"date" must be a real YYYY-MM-DD date');
  if (version !== '' && !VERSION.test(version)) {
    problems.push('"version" must be a dotted number such as 2.0');
  }
  if (status.length > MAX_TEXT) problems.push('"status" is too long');

  if (problems.length > 0 || team === null) throw new DocumentFormatError(problems);
  return {
    metadata: { title, docId, team, date, version, status, confidentiality },
    unknownKeys: Object.keys(fields).filter((key) => !KNOWN_KEYS.has(key)),
  };
}
