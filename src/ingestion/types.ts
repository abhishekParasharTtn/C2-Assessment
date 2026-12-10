import type { DocumentTeam } from '../auth/authorization.js';

export const CHUNKING_STRATEGIES = ['subsection', 'chapter'] as const;
/**
 * subsection: one chunk per `###` subsection (or per `##` section when a chapter has no `###`).
 * chapter:    one chunk per `##` chapter, nested `###` subsections included in its text.
 */
export type ChunkingStrategy = (typeof CHUNKING_STRATEGIES)[number];

export interface DocumentMetadata {
  title: string;
  docId: string;
  team: DocumentTeam;
  /** ISO date, YYYY-MM-DD. Kept as a string; never reinterpreted through a time zone. */
  date: string;
  /** Dotted numeric version, e.g. "2.2". Kept as a string; compared segment by segment. */
  version: string;
  /** Free text from front matter, e.g. "current" or "superseded by version 2.0". */
  status: string;
  /** Informational only. NEVER used for access decisions; `team` is the only visibility input. */
  confidentiality: string | null;
}

export interface DocumentChunk {
  /** 0-based position of the chunk within its document. */
  chunkIndex: number;
  /** Slug of `heading`, unique within the document (used by get_document_section). */
  sectionId: string;
  /** The chunk's own heading, number included (e.g. "5.3 Working from Another Location"). */
  heading: string;
  chapter: string;
  /** e.g. "5" for "5. Remote and Hybrid Working"; null when the chapter is not numbered. */
  chapterNumber: string | null;
  /** Null for chapter-level chunks and flat documents. */
  subsection: string | null;
  /** e.g. "5.3"; null when not numbered. */
  subsectionNumber: string | null;
  content: string;
}

export type FileIssueKind =
  'excluded' | 'malformed' | 'duplicate_content' | 'conflicting_version' | 'team_conflict';

export interface FileIssue {
  file: string;
  kind: FileIssueKind;
  messages: string[];
}

export interface PlannedDocument {
  file: string;
  metadata: DocumentMetadata;
  contentHash: string;
  chunkingStrategy: ChunkingStrategy;
  /** True for exactly one version per doc_id: the latest valid (non-superseded) one. */
  isCurrent: boolean;
  /** Only current documents carry chunks; superseded versions are stored without any. */
  chunks: DocumentChunk[];
}

export interface IngestionWarning {
  file: string;
  message: string;
}

export interface IngestionReport {
  strategy: ChunkingStrategy;
  filesDiscovered: number;
  excluded: FileIssue[];
  rejected: FileIssue[];
  duplicates: FileIssue[];
  accepted: Array<{
    file: string;
    docId: string;
    version: string;
    team: DocumentTeam;
    searchable: boolean;
    chunks: number;
  }>;
  warnings: IngestionWarning[];
  totals: {
    accepted: number;
    searchable: number;
    superseded: number;
    chunks: number;
    byTeam: Record<DocumentTeam, number>;
  };
  /** Present only after the plan has been written to the database. */
  persisted?: PersistResult;
}

export interface PersistResult {
  inserted: number;
  updated: number;
  unchanged: number;
  removed: number;
  chunksWritten: number;
  /** Chunks that received an embedding vector in this run. */
  chunksEmbedded: number;
}

export interface IngestionPlan {
  documents: PlannedDocument[];
  report: IngestionReport;
}
