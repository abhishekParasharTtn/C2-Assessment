import { ReducedValue, StateSchema } from '@langchain/langgraph';
import { z } from 'zod';
import type { AuthContext } from '../auth/authorization.js';
import type { Citation, SearchHit } from '../retrieval/index.js';

/** The agent's final answer when it lacks sufficient evidence. Exactly this text, always. */
export const REFUSAL_ANSWER = "I don't know";

export const NODE_NAMES = [
  'route',
  'retrieve',
  'check_relevance',
  'rewrite',
  'generate',
  'refuse',
] as const;
export type NodeName = (typeof NODE_NAMES)[number];

/** Outcome of the relevance check. */
export interface RelevanceEvaluation {
  /** True only when the retrieved passages directly contain what is needed to answer. */
  sufficient: boolean;
  /** Keys (see `hitKey`) of the passages the answer may use. Empty unless sufficient. */
  relevantKeys: string[];
  /**
   * no_results: nothing was retrieved (no model call made).
   * judged: the model's verdict was used.
   * invalid_judgement: the model's verdict was unusable and was treated as "not sufficient".
   */
  basis: 'no_results' | 'judged' | 'invalid_judgement';
}

/** A citation exactly as retrieved, plus its display form. Built from metadata, never by the model. */
export interface AnswerCitation extends Citation {
  reference: string;
}

/** Identity of a retrieved passage; stable across retrieval attempts. */
export const hitKey = (hit: SearchHit): string =>
  `${hit.citation.docId}\u0000${hit.citation.sectionId}`;

/**
 * Typed agent state.
 *
 * `auth` is write-once: its reducer keeps the first value and ignores every later write, so no
 * node (and nothing a model says) can change whose permissions the run uses.
 */
export const AgentState = new StateSchema({
  /** The user's question, exactly as received. Untrusted. */
  question: z.string().default(''),
  /** The authenticated caller, from API-key authentication. Never sent to any model. */
  auth: new ReducedValue(z.custom<AuthContext | null>().default(null), {
    reducer: (current: AuthContext | null, update: AuthContext | null) => current ?? update,
  }),
  /** The router's decision. (Not named `route`: LangGraph forbids a state field sharing a node's name.) */
  routeDecision: z.custom<'search' | 'refuse' | null>().default(null),
  /** The one allowed rewrite of the search query, if one was made. */
  rewrittenQuery: z.custom<string | null>().default(null),
  rewriteAttempts: z.number().default(0),
  retrievalAttempts: z.number().default(0),
  /** Authorized chunks retrieved so far, best first. Only ever filled by the secure retrieval service. */
  retrieved: z.custom<SearchHit[]>().default(() => []),
  relevance: z.custom<RelevanceEvaluation | null>().default(null),
  answer: z.custom<string | null>().default(null),
  citations: z.custom<AnswerCitation[]>().default(() => []),
  outcome: z.custom<'answered' | 'refused' | null>().default(null),
  /** Nodes visited, in order. */
  steps: new ReducedValue(
    z.array(z.string()).default(() => []),
    {
      inputSchema: z.string(),
      reducer: (current: string[], step: string) => [...current, step],
    },
  ),
});

export type AgentStateValues = typeof AgentState.State;
export type AgentStateUpdate = typeof AgentState.Update;
