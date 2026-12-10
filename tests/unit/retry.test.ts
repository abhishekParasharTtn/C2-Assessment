import { describe, expect, it, vi } from 'vitest';
import { withRetry } from '../../src/shared/retry.js';

const noSleep = (): Promise<void> => Promise.resolve();

describe('withRetry', () => {
  it('returns the result without retrying when the first attempt succeeds', async () => {
    const operation = vi.fn(() => Promise.resolve('ok'));
    await expect(withRetry(operation, { sleep: noSleep })).resolves.toBe('ok');
    expect(operation).toHaveBeenCalledTimes(1);
  });

  it('retries failures and returns the first success', async () => {
    const operation = vi
      .fn<(attempt: number) => Promise<string>>()
      .mockRejectedValueOnce(new Error('boom 1'))
      .mockRejectedValueOnce(new Error('boom 2'))
      .mockResolvedValue('ok');
    await expect(withRetry(operation, { sleep: noSleep })).resolves.toBe('ok');
    expect(operation).toHaveBeenCalledTimes(3);
    expect(operation).toHaveBeenLastCalledWith(3);
  });

  it('rethrows the last error once attempts are exhausted', async () => {
    const operation = vi
      .fn<(attempt: number) => Promise<string>>()
      .mockRejectedValueOnce(new Error('first'))
      .mockRejectedValue(new Error('last'));
    await expect(withRetry(operation, { attempts: 3, sleep: noSleep })).rejects.toThrow('last');
    expect(operation).toHaveBeenCalledTimes(3);
  });

  it('does not retry errors marked as not retryable', async () => {
    const operation = vi.fn(() => Promise.reject(new Error('bad input')));
    await expect(
      withRetry(operation, { sleep: noSleep, isRetryable: () => false }),
    ).rejects.toThrow('bad input');
    expect(operation).toHaveBeenCalledTimes(1);
  });

  it('backs off exponentially with jitter, capped at maxDelayMs', async () => {
    const delays: number[] = [];
    const operation = vi.fn(() => Promise.reject(new Error('x')));
    await expect(
      withRetry(operation, {
        attempts: 5,
        baseDelayMs: 100,
        maxDelayMs: 300,
        random: () => 1, // worst case: the full ceiling
        sleep: (ms) => {
          delays.push(ms);
          return Promise.resolve();
        },
      }),
    ).rejects.toThrow('x');
    expect(delays).toEqual([100, 200, 300, 300]);
  });

  it('scales each delay by the random jitter factor', async () => {
    const delays: number[] = [];
    await expect(
      withRetry(() => Promise.reject(new Error('x')), {
        attempts: 3,
        baseDelayMs: 100,
        random: () => 0.5,
        sleep: (ms) => {
          delays.push(ms);
          return Promise.resolve();
        },
      }),
    ).rejects.toThrow('x');
    expect(delays).toEqual([50, 100]);
  });

  it('reports each retry to onRetry without needing the error to be logged by the caller', async () => {
    const seen: Array<{ attempt: number; delayMs: number }> = [];
    await expect(
      withRetry(() => Promise.reject(new Error('x')), {
        attempts: 3,
        random: () => 0,
        sleep: noSleep,
        onRetry: ({ attempt, delayMs }) => seen.push({ attempt, delayMs }),
      }),
    ).rejects.toThrow('x');
    expect(seen).toEqual([
      { attempt: 1, delayMs: 0 },
      { attempt: 2, delayMs: 0 },
    ]);
  });

  it('always makes at least one attempt', async () => {
    const operation = vi.fn(() => Promise.resolve(1));
    await withRetry(operation, { attempts: 0, sleep: noSleep });
    expect(operation).toHaveBeenCalledTimes(1);
  });
});
