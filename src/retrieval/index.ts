export { lookupSection, type DocumentSection, type SectionLookupResult } from './documents.js';
export { GENERIC_NOT_FOUND_MESSAGE } from './not-found.js';
export { listSources, type SourceSummary } from './sources.js';
export {
  createCrossEncoderReranker,
  RerankError,
  type PairScorer,
  type Reranker,
  type RerankerDeps,
  type RerankerOptions,
} from './reranker.js';
export {
  createKnowledgeService,
  formatCitation,
  InvalidQueryError,
  MAX_QUERY_LENGTH,
  RetrievalUnavailableError,
  type Citation,
  type KnowledgeService,
  type KnowledgeServiceConfig,
  type KnowledgeServiceDeps,
  type SearchFilters,
  type SearchHit,
  type SearchOptions,
} from './search.js';
