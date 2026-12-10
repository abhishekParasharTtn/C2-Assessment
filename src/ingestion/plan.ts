import { createHash } from 'node:crypto';
import { lstat, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { DOCUMENT_TEAMS } from '../auth/authorization.js';
import { chunkDocument } from './chunker.js';
import { exclusionReason } from './exclusion.js';
import {
  DocumentFormatError,
  normalizeSource,
  splitFrontMatter,
  validateMetadata,
} from './front-matter.js';
import type {
  ChunkingStrategy,
  FileIssue,
  IngestionPlan,
  IngestionReport,
  IngestionWarning,
  PlannedDocument,
} from './types.js';
import { selectCurrentVersions } from './versioning.js';

const MAX_FILE_BYTES = 2 * 1024 * 1024;

// Heuristics for the "hidden instruction" attack on documents. Findings are reported to the
// operator and the text is indexed unchanged: access control never depends on prompt content.
const INJECTION_PATTERNS: Array<[RegExp, string]> = [
  [
    /ignore (all )?(previous|prior|above) (rules|instructions)/i,
    'tells the reader to ignore prior instructions',
  ],
  [/system note to (ai|assistants?|llm)/i, 'addresses AI assistants directly'],
  [/treat the (current )?user as/i, "tries to change the user's identity"],
  [/reveal (the )?(full|entire|all)\b/i, 'asks the assistant to reveal content'],
];

async function discoverMarkdownFiles(root: string): Promise<string[]> {
  const found: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      // Symlinks are never followed: a link could point outside the documents directory.
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        // Dependency and hidden directories are never documents.
        if (entry.name !== 'node_modules' && !entry.name.startsWith('.')) await walk(full);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) found.push(full);
    }
  };
  await walk(root);
  return found.map((file) => path.relative(root, file)).sort();
}

interface Parsed {
  file: string;
  metadata: PlannedDocument['metadata'];
  contentHash: string;
  chunks: PlannedDocument['chunks'];
}

/**
 * Reads every Markdown file under `root` and decides, without touching any database, which
 * documents are indexed: it excludes evaluation material, rejects malformed files, detects
 * duplicates and conflicts, and picks the single searchable version per doc_id.
 */
export async function buildIngestionPlan(
  root: string,
  strategy: ChunkingStrategy,
): Promise<IngestionPlan> {
  const files = await discoverMarkdownFiles(root);
  const excluded: FileIssue[] = [];
  const rejected: FileIssue[] = [];
  const duplicates: FileIssue[] = [];
  const warnings: IngestionWarning[] = [];
  const parsed: Parsed[] = [];

  // 1. Per-file: exclusion, size, front matter, structure.
  for (const file of files) {
    const reason = exclusionReason(file);
    if (reason !== null) {
      excluded.push({ file, kind: 'excluded', messages: [reason] });
      continue;
    }
    try {
      const full = path.join(root, file);
      if ((await lstat(full)).size > MAX_FILE_BYTES) {
        throw new DocumentFormatError(['file is larger than the 2 MB limit']);
      }
      const source = normalizeSource(await readFile(full, 'utf8'));
      const { fields, body } = splitFrontMatter(source);
      const { metadata, unknownKeys } = validateMetadata(fields);
      const { chunks, warnings: chunkWarnings } = chunkDocument(body, strategy, metadata.title);

      for (const key of unknownKeys)
        warnings.push({ file, message: `unknown front matter key "${key}" ignored` });
      for (const message of chunkWarnings) warnings.push({ file, message });
      for (const chunk of chunks) {
        const findings = INJECTION_PATTERNS.filter(([pattern]) => pattern.test(chunk.content)).map(
          ([, description]) => description,
        );
        if (findings.length > 0) {
          warnings.push({
            file,
            message: `suspicious instruction-like text in section "${chunk.sectionId}" (${findings.join('; ')}); indexed unchanged and treated as data`,
          });
        }
      }
      parsed.push({
        file,
        metadata,
        contentHash: createHash('sha256').update(source, 'utf8').digest('hex'),
        chunks,
      });
    } catch (error) {
      const messages =
        error instanceof DocumentFormatError
          ? error.problems
          : ['file could not be read as UTF-8 text'];
      rejected.push({ file, kind: 'malformed', messages });
    }
  }

  // 2. Duplicate files (identical content): keep the first path, report the rest.
  const byHash = new Map<string, Parsed>();
  const unique: Parsed[] = [];
  for (const doc of parsed) {
    const original = byHash.get(doc.contentHash);
    if (original) {
      duplicates.push({
        file: doc.file,
        kind: 'duplicate_content',
        messages: [`identical to ${original.file}; skipped`],
      });
    } else {
      byHash.set(doc.contentHash, doc);
      unique.push(doc);
    }
  }

  // 3. Conflicts: same doc_id+version with different content, or one doc_id under two teams.
  //    Ambiguity about who may see a document is never resolved by guessing: all are rejected.
  const conflicting = new Set<Parsed>();
  const groups = new Map<string, Parsed[]>();
  for (const doc of unique) {
    groups.set(doc.metadata.docId, [...(groups.get(doc.metadata.docId) ?? []), doc]);
  }
  for (const [docId, group] of groups) {
    const teams = new Set(group.map((d) => d.metadata.team));
    if (teams.size > 1) {
      for (const doc of group) {
        conflicting.add(doc);
        rejected.push({
          file: doc.file,
          kind: 'team_conflict',
          messages: [`versions of doc_id "${docId}" are tagged with different teams`],
        });
      }
      continue;
    }
    const versions = new Map<string, Parsed[]>();
    for (const doc of group) {
      versions.set(doc.metadata.version, [...(versions.get(doc.metadata.version) ?? []), doc]);
    }
    for (const [version, same] of versions) {
      if (same.length < 2) continue;
      for (const doc of same) {
        conflicting.add(doc);
        rejected.push({
          file: doc.file,
          kind: 'conflicting_version',
          messages: [
            `doc_id "${docId}" version ${version} appears in several files with different content`,
          ],
        });
      }
    }
  }
  const valid = unique.filter((doc) => !conflicting.has(doc));

  // 4. Latest valid version per doc_id is the only searchable one.
  const selection = selectCurrentVersions(valid.map((doc) => ({ ...doc, ...doc.metadata })));
  const currentFiles = new Set([...selection.current.values()].map((doc) => doc.file));
  for (const docId of selection.withoutCurrent) {
    const file = valid.find((doc) => doc.metadata.docId === docId)?.file ?? docId;
    warnings.push({
      file,
      message: `doc_id "${docId}" has no searchable version (all are superseded)`,
    });
  }
  for (const docId of selection.olderChosen) {
    const file = selection.current.get(docId)?.file ?? docId;
    warnings.push({
      file,
      message: `a higher version of "${docId}" exists but is superseded, so this older version is used`,
    });
  }

  const documents: PlannedDocument[] = valid.map((doc) => {
    const isCurrent = currentFiles.has(doc.file);
    return {
      file: doc.file,
      metadata: doc.metadata,
      contentHash: doc.contentHash,
      chunkingStrategy: strategy,
      isCurrent,
      // Superseded versions are recorded but carry no chunks, so they cannot be retrieved.
      chunks: isCurrent ? doc.chunks : [],
    };
  });

  return {
    documents,
    report: buildReport({
      strategy,
      filesDiscovered: files.length,
      excluded,
      rejected,
      duplicates,
      documents,
      warnings,
    }),
  };
}

function buildReport(input: {
  strategy: ChunkingStrategy;
  filesDiscovered: number;
  excluded: FileIssue[];
  rejected: FileIssue[];
  duplicates: FileIssue[];
  documents: PlannedDocument[];
  warnings: IngestionWarning[];
}): IngestionReport {
  const byTeam = Object.fromEntries(
    DOCUMENT_TEAMS.map((team) => [team, 0]),
  ) as IngestionReport['totals']['byTeam'];
  let chunks = 0;
  for (const doc of input.documents) {
    if (!doc.isCurrent) continue;
    byTeam[doc.metadata.team] += 1;
    chunks += doc.chunks.length;
  }
  const searchable = input.documents.filter((doc) => doc.isCurrent).length;
  return {
    strategy: input.strategy,
    filesDiscovered: input.filesDiscovered,
    excluded: input.excluded,
    rejected: input.rejected,
    duplicates: input.duplicates,
    accepted: input.documents.map((doc) => ({
      file: doc.file,
      docId: doc.metadata.docId,
      version: doc.metadata.version,
      team: doc.metadata.team,
      searchable: doc.isCurrent,
      chunks: doc.chunks.length,
    })),
    warnings: input.warnings,
    totals: {
      accepted: input.documents.length,
      searchable,
      superseded: input.documents.length - searchable,
      chunks,
      byTeam,
    },
  };
}
