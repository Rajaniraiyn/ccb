import { test, expect } from 'bun:test';
import { reviewInstructions } from './auto-mode';
import { safeguards } from './review';

const config = {
  hard_deny: ['Protected action'],
  soft_deny: ['Requires user intent'],
  allow: ['Routine operation'],
  environment: ['Test repository'],
};

test('Claude resolves the rule lists once per config, ignoring unrelated settings', async () => {
  const reads: unknown[] = [];
  const instructions = reviewInstructions('fixture', async (_, lists) => {
    reads.push(lists);
    return config;
  });
  const first = await instructions({ allow: [], hooks: { dangerous: true } });
  expect(first).toContain('Protected action');
  expect(first).toContain('Test repository');
  expect(first).not.toContain('dangerous');
  expect(await instructions({})).toBe(first);
  const override = { allow: ['$defaults', 'Custom rule'] };
  await Promise.all([instructions(override), instructions(override)]);
  expect(reads).toEqual([{}, override]);
  await expect(instructions({ soft_deny: [false] })).rejects.toThrow();
});

test('unavailable rules cannot grant approval and a failed lookup is retried', async () => {
  let attempts = 0;
  const instructions = reviewInstructions('fixture', async () => {
    if (++attempts === 1) throw new Error('CLI failure');
    return config;
  });
  const body = { safeguards: [{ type: 'dangerous_tool_use' }], messages: [] };
  const calls = [{ type: 'tool_use', id: 'a', name: 'Write', input: {} }];
  const result = await safeguards(body, calls, instructions);
  expect(result?.[0].status.tool_uses.a.type).toBe('unavailable');
  expect(await instructions({})).toContain('Protected action');
  expect(attempts).toBe(2);
  const invalid = reviewInstructions('fixture', async () => ({
    ...config,
    hard_deny: [],
    soft_deny: [],
  }));
  await expect(invalid({})).rejects.toThrow();
});
