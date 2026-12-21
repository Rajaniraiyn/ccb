import { expect, test } from 'bun:test';
import { continuation, mapUsage } from './cache';

test('cache reads, writes and remaining input add up without inventing a Claude TTL', () => {
  const mapped = mapUsage({
    input_tokens: 16000,
    output_tokens: 100,
    input_tokens_details: {
      cached_tokens: 12000,
      cache_write_tokens: 3000,
      cache_write_tokens_details: { ttl_30m_tokens: 1000, ttl_12h_tokens: 2000 },
    },
  });
  expect(mapped.messages).toEqual({
    input_tokens: 1000,
    output_tokens: 100,
    cache_read_input_tokens: 12000,
    cache_creation_input_tokens: 3000,
    cache_creation: null,
  });
  expect(mapped.openaiWrites).toEqual({ '30m': 1000, '12h': 2000 });
});

test('no usage breakdown is not a measured zero', () => {
  const result = mapUsage({ input_tokens: 42, output_tokens: 1 });
  expect(result.messages.cache_read_input_tokens).toBeNull();
  expect(result.messages.input_tokens).toBe(42);
  expect(result.openaiWrites).toBeNull();
});

test('inconsistent provider telemetry cannot turn into negative token counts', () => {
  expect(() =>
    mapUsage({ input_tokens: 2, output_tokens: 1, input_tokens_details: { cached_tokens: 3 } }),
  ).toThrow();
  expect(() =>
    mapUsage({
      input_tokens: 2,
      output_tokens: 1,
      input_tokens_details: {
        cache_write_tokens: 2,
        cache_write_tokens_details: { ttl_30m_tokens: 1, ttl_12h_tokens: 0 },
      },
    }),
  ).toThrow();
});

const previous = {
  scope: 'grant/agent/epoch',
  connection: 'ws1',
  settings: 'model+tools+effort',
  items: ['system', 'user'],
  output: ['opaque-item', 'call'],
  responseId: 'r1',
};
const next = { ...previous, items: [...previous.items, ...previous.output, 'result'] };

test('exact extension sends just the new item after the prior output', () => {
  expect(continuation(previous, next)).toEqual({ previous_response_id: 'r1', offset: 4 });
});

test('reconnects, forks, tool changes, edits, lost reasoning items and rewind require full replay', () => {
  for (const change of [
    { connection: 'ws2' },
    { scope: 'other-agent' },
    { settings: 'new-tools' },
    { items: ['system', 'edited', 'opaque-item', 'call', 'result'] },
    { items: ['system', 'user', 'call', 'result'] },
    { items: ['summary'] },
    { items: next.items.slice(0, -1) },
  ]) {
    expect(continuation(previous, { ...next, ...change })).toBeUndefined();
  }
  expect(continuation(undefined, next)).toBeUndefined();
});
