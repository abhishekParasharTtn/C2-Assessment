import { END, START, StateGraph } from '@langchain/langgraph';
import type { Logger } from 'pino';
import { parseTeam, type AuthContext } from '../auth/authorization.js';
import {
  MAX_QUERY_LENGTH,
  formatCitation,
  type KnowledgeService,
  type SearchHit,
} from '../retrieval/index.js';
import { LlmOutputError, type LlmClient } from './llm.js';
import {
  answerPrompt,
  answerSchema,
  relevancePrompt,
  relevanceSchema,
  rewritePrompt,
  rewriteSchema,
  routePrompt,
  routeSchema,
} from './prompts.js';
import {
  AgentState,
  REFUSAL_ANSWER,
  hitKey,
  type AgentStateUpdate,
  type AgentStateValues,
  type AnswerCitation,
} from './state.js';

export interface AgentDeps {
  llm: LlmClient;
  /** The secure retrieval service. The agent has no other way to read documents. */
  knowledge: KnowledgeService;
  logger?: Pick<Logger, 'warn'>;
}

export interface AgentResult {
  outcome: 'answered' | 'refused';
  /** The grounded answer, or exactly "I don't know". */
  answer: string;
  /** Empty when refused. Built from retrieval metadata only. */
  citations: AnswerCitation[];
  rewrittenQuery: string | null;
  retrievalAttempts: number;
  steps: string[];
}

export interface Agent {
  /** Runs the workflow for an authenticated caller. `auth` comes from API-key authentication only. */
  ask(auth: AuthContext, question: unknown): Promise<AgentResult>;
}

const MAX_REWRITTEN_QUERY_LENGTH = 300;
const MAX_ANSWER_LENGTH = 4000;

const normalise = (text: string): string => text.replace(/\s+/g, ' ').trim().toLowerCase();

/** Merges retrieval attempts: one entry per passage (best rerank score wins), best first. */
function mergeHits(existing: readonly SearchHit[], incoming: readonly SearchHit[]): SearchHit[] {
  const best = new Map<string, SearchHit>();
  for (const hit of [...existing, ...incoming]) {
    const key = hitKey(hit);
    const current = best.get(key);
    if (current === undefined || hit.scores.rerank > current.scores.rerank) best.set(key, hit);
  }
  return [...best.values()].sort((a, b) => b.scores.rerank - a.scores.rerank);
}

/** Model-supplied passage numbers, validated: integers in 1..count, no duplicates, order kept. */
function validIds(ids: readonly number[], count: number): number[] | null {
  const seen = new Set<number>();
  for (const id of ids) {
    if (!Number.isInteger(id) || id < 1 || id > count) return null;
    seen.add(id);
  }
  return [...seen];
}

/**
 * Builds the workflow:
 *
 *   route -> retrieve -> check_relevance -> generate -> END
 *               ^              |
 *               |              v (not sufficient, no rewrite used yet)
 *               +-------- rewrite        (any dead end) -> refuse -> END
 *
 * Retrieval runs at most twice (initial + one retry after one rewrite).
 */
export function createAgentGraph(deps: AgentDeps) {
  const { llm, knowledge, logger } = deps;

  const requireAuth = (state: AgentStateValues): AuthContext => {
    if (state.auth === null) throw new Error('agent run has no authenticated caller');
    return state.auth;
  };

  /** A model reply we cannot use is not an outage: log the task only and let the caller decide. */
  const noteUnusable = (task: string, error: unknown): void => {
    if (error instanceof LlmOutputError) logger?.warn({ task }, 'unusable model output');
    else throw error;
  };

  // 1. Question routing
  const route = async (state: AgentStateValues): Promise<AgentStateUpdate> => {
    const question = state.question.trim();
    // Not searchable: skip the model entirely.
    if (question.length === 0 || question.length > MAX_QUERY_LENGTH) {
      return { routeDecision: 'refuse', steps: 'route' };
    }
    try {
      const prompt = routePrompt(state.question);
      const decision = await llm.generateStructured({
        task: 'route',
        tier: 'fast',
        ...prompt,
        schema: routeSchema,
        maxTokens: 64,
      });
      return { routeDecision: decision.route, steps: 'route' };
    } catch (error) {
      noteUnusable('route', error);
      // Searching is always safe: retrieval is authorised independently of this decision.
      return { routeDecision: 'search', steps: 'route' };
    }
  };

  // 2. Secure retrieval: the only place documents are read, and only through the shared service
  //    with the caller's own context. The query is text; nothing a model wrote can change `auth`.
  const retrieve = async (state: AgentStateValues): Promise<AgentStateUpdate> => {
    const auth = requireAuth(state);
    const query = state.rewrittenQuery ?? state.question.trim();
    const hits = await knowledge.search(auth, query);
    return {
      retrieved: mergeHits(state.retrieved, hits),
      retrievalAttempts: state.retrievalAttempts + 1,
      steps: 'retrieve',
    };
  };

  // 3. Relevance checking
  const checkRelevance = async (state: AgentStateValues): Promise<AgentStateUpdate> => {
    const hits = state.retrieved;
    if (hits.length === 0) {
      return {
        relevance: { sufficient: false, relevantKeys: [], basis: 'no_results' },
        steps: 'check_relevance',
      };
    }
    try {
      const verdict = await llm.generateStructured({
        task: 'relevance',
        tier: 'fast',
        ...relevancePrompt(state.question, hits),
        schema: relevanceSchema,
        maxTokens: 256,
      });
      const ids = validIds(verdict.relevant_ids, hits.length);
      const usable = ids !== null && ids.length > 0;
      return {
        relevance:
          verdict.sufficient && usable
            ? {
                sufficient: true,
                relevantKeys: ids.map((id) => hitKey(hits[id - 1] as SearchHit)),
                basis: 'judged',
              }
            : {
                sufficient: false,
                relevantKeys: [],
                // "sufficient" without usable passage numbers is a broken verdict, not a "no".
                basis: verdict.sufficient ? 'invalid_judgement' : 'judged',
              },
        steps: 'check_relevance',
      };
    } catch (error) {
      noteUnusable('relevance', error);
      return {
        relevance: { sufficient: false, relevantKeys: [], basis: 'invalid_judgement' },
        steps: 'check_relevance',
      };
    }
  };

  // 4. Query rewriting (the graph can reach this node at most once)
  const rewrite = async (state: AgentStateValues): Promise<AgentStateUpdate> => {
    let rewritten: string | null = null;
    try {
      const reply = await llm.generateStructured({
        task: 'rewrite',
        tier: 'fast',
        ...rewritePrompt(state.question),
        schema: rewriteSchema,
        maxTokens: 128,
      });
      const candidate = reply.query.replace(/\s+/g, ' ').trim();
      // A rewrite that changes nothing would only repeat the failed search.
      if (
        candidate.length > 0 &&
        candidate.length <= MAX_REWRITTEN_QUERY_LENGTH &&
        normalise(candidate) !== normalise(state.question)
      ) {
        rewritten = candidate;
      }
    } catch (error) {
      noteUnusable('rewrite', error);
    }
    return {
      rewrittenQuery: rewritten,
      rewriteAttempts: state.rewriteAttempts + 1,
      steps: 'rewrite',
    };
  };

  // 5. Answer generation: only from passages judged relevant; citations come from their metadata.
  const generate = async (state: AgentStateValues): Promise<AgentStateUpdate> => {
    const keys = new Set(state.relevance?.relevantKeys ?? []);
    const evidence = state.retrieved.filter((hit) => keys.has(hitKey(hit)));
    if (evidence.length === 0) return { outcome: null, steps: 'generate' }; // routed to refusal

    try {
      const reply = await llm.generateStructured({
        task: 'answer',
        tier: 'answer',
        ...answerPrompt(state.question, evidence),
        schema: answerSchema,
        maxTokens: 1024,
      });
      const answer = reply.answer.trim();
      const ids = validIds(reply.used_ids, evidence.length);
      if (
        !reply.answerable ||
        answer.length === 0 ||
        answer.length > MAX_ANSWER_LENGTH ||
        ids === null ||
        ids.length === 0
      ) {
        return { outcome: null, steps: 'generate' };
      }
      const citations: AnswerCitation[] = ids.map((id) => {
        const { citation } = evidence[id - 1] as SearchHit;
        return { ...citation, reference: formatCitation(citation) };
      });
      return { answer, citations, outcome: 'answered', steps: 'generate' };
    } catch (error) {
      noteUnusable('answer', error);
      return { outcome: null, steps: 'generate' };
    }
  };

  // 6. Refusal: one fixed answer, no citations, nothing about why.
  const refuse = (): AgentStateUpdate => ({
    answer: REFUSAL_ANSWER,
    citations: [],
    outcome: 'refused',
    steps: 'refuse',
  });

  return new StateGraph(AgentState)
    .addNode('route', route)
    .addNode('retrieve', retrieve)
    .addNode('check_relevance', checkRelevance)
    .addNode('rewrite', rewrite)
    .addNode('generate', generate)
    .addNode('refuse', refuse)
    .addEdge(START, 'route')
    .addConditionalEdges('route', (state) => state.routeDecision ?? 'refuse', {
      search: 'retrieve',
      refuse: 'refuse',
    })
    .addEdge('retrieve', 'check_relevance')
    .addConditionalEdges(
      'check_relevance',
      (state) => {
        if (state.relevance?.sufficient === true) return 'generate';
        return state.rewriteAttempts < 1 ? 'rewrite' : 'refuse';
      },
      { generate: 'generate', rewrite: 'rewrite', refuse: 'refuse' },
    )
    .addConditionalEdges(
      'rewrite',
      (state) => (state.rewrittenQuery === null ? 'refuse' : 'retrieve'),
      {
        retrieve: 'retrieve',
        refuse: 'refuse',
      },
    )
    .addConditionalEdges(
      'generate',
      (state) => (state.outcome === 'answered' ? 'done' : 'refuse'),
      {
        done: END,
        refuse: 'refuse',
      },
    )
    .addEdge('refuse', END)
    .compile();
}

export function createAgent(deps: AgentDeps): Agent {
  const graph = createAgentGraph(deps);
  return {
    async ask(auth, question) {
      // Fail closed on anything that is not a context minted by authentication.
      if (
        typeof auth !== 'object' ||
        auth === null ||
        !Object.isFrozen(auth) ||
        parseTeam((auth as { team?: unknown }).team) === null
      ) {
        throw new Error('agent requires an authenticated caller');
      }
      const final = await graph.invoke({
        question: typeof question === 'string' ? question : '',
        auth,
      });
      // The graph always ends in "generate" (answered) or "refuse"; anything else is a bug and
      // must not turn into an answer.
      if (final.outcome !== 'answered' && final.outcome !== 'refused') {
        throw new Error('agent finished without an outcome');
      }
      return {
        outcome: final.outcome,
        answer: final.answer ?? REFUSAL_ANSWER,
        citations: final.citations,
        rewrittenQuery: final.rewrittenQuery,
        retrievalAttempts: final.retrievalAttempts,
        steps: final.steps,
      };
    },
  };
}
