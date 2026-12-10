import Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';

/**
 * Which model class a call needs. `fast` is for routing, grading and query rewriting (small
 * outputs, latency-sensitive); `answer` is for writing the final grounded answer.
 */
export type ModelTier = 'fast' | 'answer';

export interface StructuredRequest<T> {
  /** Short label for logs and tests ("route", "relevance", ...). Never contains user data. */
  task: string;
  tier: ModelTier;
  system: string;
  user: string;
  /** The reply must be a JSON object matching this schema; it is validated again after parsing. */
  schema: z.ZodType<T>;
  maxTokens: number;
}

/**
 * The only way the agent talks to a language model. The model receives text and returns a
 * validated object: it has no tools, no network and no handle on the caller's identity.
 */
export interface LlmClient {
  generateStructured<T>(request: StructuredRequest<T>): Promise<T>;
}

/** The model could not be reached or the API refused the request (outage, auth, rate limit). */
export class LlmUnavailableError extends Error {
  constructor(options?: { cause?: unknown }) {
    super('the language model is unavailable', options);
    this.name = 'LlmUnavailableError';
  }
}

/** The model answered, but not with usable output (refusal, truncation, invalid JSON/schema). */
export class LlmOutputError extends Error {
  constructor(reason: string) {
    super(`the language model returned unusable output: ${reason}`);
    this.name = 'LlmOutputError';
  }
}

/** The part of the Anthropic Messages API this module uses; tests provide a stand-in. */
export interface MessagesApi {
  create(params: {
    model: string;
    max_tokens: number;
    system: string;
    messages: Array<{ role: 'user'; content: string }>;
    output_config: { format: { type: 'json_schema'; schema: Record<string, unknown> } };
  }): Promise<{ stop_reason: string | null; content: Array<{ type: string; text?: string }> }>;
}

export interface AnthropicLlmOptions {
  messages: MessagesApi;
  answerModel: string;
  fastModel: string;
}

/**
 * JSON Schema for the API's `output_config.format`. The agent's schemas use only plain types
 * (no min/max/format), which the API's constrained decoding supports; every other constraint is
 * enforced in code after parsing.
 */
export function toOutputJsonSchema(schema: z.ZodType): Record<string, unknown> {
  const jsonSchema = z.toJSONSchema(schema, { io: 'output' }) as Record<string, unknown>;
  delete jsonSchema.$schema;
  return jsonSchema;
}

export function createAnthropicLlm(options: AnthropicLlmOptions): LlmClient {
  return {
    async generateStructured<T>(request: StructuredRequest<T>): Promise<T> {
      let response: Awaited<ReturnType<MessagesApi['create']>>;
      try {
        response = await options.messages.create({
          model: request.tier === 'fast' ? options.fastModel : options.answerModel,
          max_tokens: request.maxTokens,
          system: request.system,
          messages: [{ role: 'user', content: request.user }],
          output_config: {
            format: { type: 'json_schema', schema: toOutputJsonSchema(request.schema) },
          },
        });
      } catch (cause) {
        // Deliberately drops the SDK's message: it can echo request details.
        throw new LlmUnavailableError({ cause });
      }

      if (response.stop_reason === 'refusal') throw new LlmOutputError('model refused');
      if (response.stop_reason === 'max_tokens') throw new LlmOutputError('output truncated');
      const text = response.content.find((block) => block.type === 'text')?.text;
      if (text === undefined) throw new LlmOutputError('no text in response');

      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new LlmOutputError('not valid JSON');
      }
      const result = request.schema.safeParse(parsed);
      if (!result.success) throw new LlmOutputError('does not match the expected shape');
      return result.data;
    },
  };
}

export interface AnthropicEnv {
  ANTHROPIC_API_KEY?: string | undefined;
  CLAUDE_MODEL: string;
  CLAUDE_FAST_MODEL: string;
}

/** Builds the Claude client from configuration. Fails with the variable name (never a value). */
export function createAnthropicLlmFromEnv(env: AnthropicEnv): LlmClient {
  if (!env.ANTHROPIC_API_KEY) throw new Error('ANTHROPIC_API_KEY is required to run the agent');
  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY, maxRetries: 2, timeout: 30_000 });
  return createAnthropicLlm({
    messages: client.messages,
    answerModel: env.CLAUDE_MODEL,
    fastModel: env.CLAUDE_FAST_MODEL,
  });
}
