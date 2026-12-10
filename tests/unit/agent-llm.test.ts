import { describe, expect, it, vi } from 'vitest';
import {
  LlmOutputError,
  LlmUnavailableError,
  createAnthropicLlm,
  createAnthropicLlmFromEnv,
  toOutputJsonSchema,
  type MessagesApi,
} from '../../src/agent/index.js';
import {
  answerSchema,
  relevanceSchema,
  rewriteSchema,
  routeSchema,
} from '../../src/agent/prompts.js';

type Reply = Awaited<ReturnType<MessagesApi['create']>>;

const textReply = (text: string, stop_reason: string | null = 'end_turn'): Reply => ({
  stop_reason,
  content: [{ type: 'text', text }],
});

function adapter(reply: Reply | Error) {
  const create = vi.fn<MessagesApi['create']>(() =>
    reply instanceof Error ? Promise.reject(reply) : Promise.resolve(reply),
  );
  const llm = createAnthropicLlm({
    messages: { create },
    answerModel: 'answer-model',
    fastModel: 'fast-model',
  });
  return { llm, create };
}

const request = (tier: 'fast' | 'answer' = 'fast') => ({
  task: 'route',
  tier,
  system: 'SYSTEM',
  user: 'USER',
  schema: routeSchema,
  maxTokens: 50,
});

describe('Anthropic adapter', () => {
  it('sends the right model, prompts and JSON schema, and returns the validated reply', async () => {
    const { llm, create } = adapter(textReply('{"route":"search"}'));
    await expect(llm.generateStructured(request('fast'))).resolves.toEqual({ route: 'search' });
    await llm.generateStructured(request('answer'));

    expect(create.mock.calls[0]?.[0]).toMatchObject({
      model: 'fast-model',
      max_tokens: 50,
      system: 'SYSTEM',
      messages: [{ role: 'user', content: 'USER' }],
      output_config: { format: { type: 'json_schema' } },
    });
    expect(create.mock.calls[1]?.[0].model).toBe('answer-model');
    // No tools are offered: the model can only produce text.
    expect(Object.keys(create.mock.calls[0]?.[0] ?? {})).not.toContain('tools');
  });

  it('drops fields the schema does not declare (a model cannot smuggle in a team)', async () => {
    const { llm } = adapter(textReply('{"route":"search","team":"hr"}'));
    await expect(llm.generateStructured(request())).resolves.toEqual({ route: 'search' });
  });

  it.each([
    ['not JSON', textReply('search please')],
    ['the wrong shape', textReply('{"route":"hr"}')],
    ['a refusal', textReply('{"route":"search"}', 'refusal')],
    ['truncated', textReply('{"route":"sea', 'max_tokens')],
    ['empty', { stop_reason: 'end_turn', content: [] }],
  ])('reports %s as unusable output', async (_label, reply) => {
    const { llm } = adapter(reply);
    await expect(llm.generateStructured(request())).rejects.toBeInstanceOf(LlmOutputError);
  });

  it('reports API failures as unavailability without echoing the SDK message', async () => {
    const { llm } = adapter(new Error('429 rate limited: prompt was "CONFIDENTIAL-QUESTION"'));
    const error = await llm.generateStructured(request()).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(LlmUnavailableError);
    expect((error as Error).message).not.toContain('CONFIDENTIAL-QUESTION');
  });

  it('requires an API key to build the real client', () => {
    expect(() => createAnthropicLlmFromEnv({ CLAUDE_MODEL: 'a', CLAUDE_FAST_MODEL: 'b' })).toThrow(
      'ANTHROPIC_API_KEY',
    );
  });
});

describe('output JSON schemas', () => {
  it.each([
    ['route', routeSchema],
    ['relevance', relevanceSchema],
    ['rewrite', rewriteSchema],
    ['answer', answerSchema],
  ])('%s uses only constructs the structured-output API supports', (_name, schema) => {
    const json = toOutputJsonSchema(schema);
    expect(json.$schema).toBeUndefined();
    expect(json.type).toBe('object');
    expect(json.additionalProperties).toBe(false);
    expect(json.required).toEqual(Object.keys(json.properties as object));
    const text = JSON.stringify(json);
    for (const unsupported of [
      '"minimum"',
      '"maximum"',
      '"minLength"',
      '"maxLength"',
      '"format"',
      '"pattern"',
    ]) {
      expect(text).not.toContain(unsupported);
    }
  });
});
