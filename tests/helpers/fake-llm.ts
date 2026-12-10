import type { LlmClient, StructuredRequest } from '../../src/agent/index.js';
import { LlmOutputError } from '../../src/agent/index.js';
import type { SearchHit } from '../../src/retrieval/index.js';
import type { AuthContext } from '../../src/auth/index.js';
import type { KnowledgeService } from '../../src/retrieval/index.js';

export interface RecordedCall {
  task: string;
  tier: string;
  system: string;
  user: string;
}

type Handler = (call: RecordedCall) => unknown;

/**
 * A scripted model. Replies go through the request's own schema exactly like the real adapter's
 * replies do, so fields the schema does not declare are stripped and wrong shapes are rejected.
 * A task with no handler fails loudly, so a test notices a model call it did not expect.
 */
export class ScriptedLlm implements LlmClient {
  readonly calls: RecordedCall[] = [];

  constructor(private readonly handlers: Partial<Record<string, Handler>>) {}

  callsFor(task: string): RecordedCall[] {
    return this.calls.filter((call) => call.task === task);
  }

  /** Everything the model was ever shown. */
  get everythingSeen(): string {
    return this.calls.map((call) => `${call.system}\n${call.user}`).join('\n');
  }

  generateStructured<T>(request: StructuredRequest<T>): Promise<T> {
    const call: RecordedCall = {
      task: request.task,
      tier: request.tier,
      system: request.system,
      user: request.user,
    };
    this.calls.push(call);
    const handler = this.handlers[request.task];
    if (handler === undefined) {
      return Promise.reject(new Error(`unexpected model call: ${request.task}`));
    }
    try {
      const reply = handler(call);
      if (reply instanceof Error) return Promise.reject(reply);
      const parsed = request.schema.safeParse(reply);
      if (!parsed.success)
        return Promise.reject(new LlmOutputError('does not match the expected shape'));
      return Promise.resolve(parsed.data);
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error('handler failed'));
    }
  }
}

/** A knowledge service that returns scripted hits and records every call it receives. */
export class StubKnowledge implements KnowledgeService {
  readonly searches: Array<{ auth: AuthContext; query: unknown; options: unknown }> = [];

  constructor(private readonly responder: (query: string, attempt: number) => SearchHit[]) {}

  verifyConfiguration(): Promise<void> {
    return Promise.resolve();
  }

  search(auth: AuthContext, query: unknown, options?: unknown): Promise<SearchHit[]> {
    this.searches.push({ auth, query, options });
    return Promise.resolve(this.responder(String(query), this.searches.length));
  }
}

let counter = 0;

export function makeHit(
  overrides: Partial<SearchHit['citation']> & { text?: string; rerank?: number } = {},
): SearchHit {
  counter += 1;
  const { text, rerank, ...citation } = overrides;
  return {
    citation: {
      documentTitle: `Doc ${counter}`,
      docId: `doc-${counter}`,
      section: `Section ${counter}`,
      subsection: null,
      version: '1.0',
      date: '2026-01-01',
      sectionId: `section-${counter}`,
      chunkIndex: 0,
      ...citation,
    },
    text: text ?? `Passage text number ${counter}.`,
    scores: { vector: 0.5, rerank: rerank ?? 5 },
  };
}
