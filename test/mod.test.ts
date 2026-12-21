import { test, expect } from 'bun:test';
import { register } from '../mod/hooks/register';

function hook(event: string, name: string) {
  let handler: Function | undefined;
  register(
    ((key: string, matcher: any, callback: Function) => {
      if (key === event && (matcher.command === name || matcher.tool === name)) handler = callback;
    }) as any,
    {} as any,
  );
  if (!handler) throw new Error('missing hook');
  return handler;
}

test('the usage notice does not replace or rerun the native command, even with missing state', async () => {
  const notices: string[] = [];
  const run = hook('command.run', 'usage');
  const native = { text: 'native result' };
  let calls = 0;
  const next = async () => {
    calls++;
    return native;
  };
  const ui = { toast: (text: string) => notices.push(text) };
  const fs = {
    read: async () => JSON.stringify({ primary: 38, secondary: 70, input: 200, output: 11 }),
  };
  expect(await run({ ui, fs }, {}, next)).toBe(native);
  expect(notices[0]).toContain('primary 38% used');
  expect(await run({ ui }, {}, next)).toBe(native);
  expect(calls).toBe(2);
});

test('image hook preserves denials and requests permission before spending image quota', async () => {
  const check = hook('tool.check', 'mcp__ccb__generate_image');
  const denied = { decision: 'deny', reason: 'managed restriction' };
  expect(await check({}, {}, async () => denied)).toBe(denied);
  expect((await check({}, {}, async () => ({ decision: 'allow' }))).decision).toBe('ask');
});

test('image execution sends only prompt and size, never the session or a disk path', async () => {
  let sent = '';
  const run = hook('tool.run', 'mcp__ccb__generate_image');
  const http = {
    fetch: async (_url: string, init: any) => {
      sent = init.body;
      return { ok: true, text: '{"path":"fixture.png"}' };
    },
  };
  const response = await run({ http }, { prompt: 'a square', tool_use_id: 'private', path: 'local' });
  expect(JSON.parse(sent)).toEqual({ prompt: 'a square' });
  expect(response.result.path).toBe('fixture.png');
});

test('ccb separates requested and reported compaction limits and models', async () => {
  const run = hook('command.run', 'ccb');
  const fs = {
    read: async () =>
      JSON.stringify({
        models: [],
        compaction: {
          trigger: 'manual',
          requestedModel: 'gpt-test',
          servedModel: 'gpt-served',
          requestedLimit: 8192,
          reportedLimit: 4096,
          outputTokens: 367,
          stop: 'end_turn',
        },
      }),
  };
  const { text } = await run({ fs });
  expect(text).toContain('requested gpt-test · served gpt-served');
  expect(text).toContain('367 tokens · requested cap 8192 · reported cap 4096');
});
