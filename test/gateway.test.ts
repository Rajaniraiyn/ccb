import { test, expect } from 'bun:test';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { launchGateway } from '../src/gateway';
import { Transport, upstreamError } from '../src/transport';
import { translate, finalContent, type Json } from '../src/protocol';
import { safeguards } from '../src/review';

const model = {
  slug: 'gpt-test',
  display_name: 'Test',
  visibility: 'list',
  use_responses_lite: true,
  supported_reasoning_levels: ['low', 'medium', 'high', 'ultra'].map((effort) => ({ effort })),
  context_window: 200000,
};
const prompt = { model: model.slug, messages: [{ role: 'user', content: 'hi' }] };
const tool = {
  name: 'Artifact',
  description: 'Show',
  input_schema: { type: 'object', properties: {} },
};
const call = {
  type: 'function_call',
  call_id: 'call_1',
  namespace: 'functions',
  name: 'Artifact',
  arguments: '{}',
};
const message = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] };
function completed(output: Json[]) {
  return {
    type: 'response.completed',
    response: {
      id: 'r1',
      output,
      status: 'completed',
      usage: {
        input_tokens: 50,
        output_tokens: 2,
        input_tokens_details: { cached_tokens: 10, cache_write_tokens: 20 },
      },
    },
  };
}
function frame(e: Json) {
  return `event: ${e.type}\r\ndata: ${JSON.stringify(e)}\r\n\r\n`;
}
async function fixture(ws = false, extra: Json[] = []) {
  const dir = mkdtempSync(join(tmpdir(), 'ccb-fixture-'));
  writeFileSync(
    join(dir, 'auth.json'),
    JSON.stringify({
      auth_mode: 'chatgpt',
      tokens: { access_token: 'fake-codex', account_id: 'fixture' },
    }),
  );
  writeFileSync(
    join(dir, 'models_cache.json'),
    JSON.stringify({ models: [model, ...extra, { slug: 'gpt-hidden', visibility: 'hide' }] }),
  );
  const seen: { path: string; headers: Headers; body: Json }[] = [];
  const frames: Json[] = [completed([message])];
  const reviewFrames: Json[] = [];
  const backend = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req, server) {
      const url = new URL(req.url);
      if (ws && server.upgrade(req, { data: req.headers })) return;
      const body = req.method === 'POST' ? await req.json() : {};
      seen.push({ path: url.pathname, headers: req.headers, body });
      if (url.pathname === '/images/generations')
        return Response.json({
          data: [
            {
              b64_json:
                'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
            },
          ],
        });
      if (url.pathname === '/v1/models') return Response.json({ data: [{ id: 'claude-native' }] });
      if (url.pathname === '/v1/messages') return Response.json({ native: body });
      const selected =
        body.text?.format?.name === 'action_review' && reviewFrames.length ? reviewFrames : frames;
      return new Response(selected.map(frame).join(''), {
        headers: { 'content-type': 'text/event-stream' },
      });
    },
    websocket: {
      message(socket, raw) {
        seen.push({ path: 'ws', headers: socket.data as Headers, body: JSON.parse(raw.toString()) });
        for (const e of frames) socket.send(JSON.stringify(e));
      },
    },
  });
  const origin = `http://127.0.0.1:${backend.port}`;
  const gw = await launchGateway(
    dir,
    dir,
    new Transport(origin + '/responses', ws),
    origin,
    origin + '/images/generations',
    async () => 'Fixture Auto Mode rules',
  );
  const post = (data: Json, headers: Record<string, string> = {}) =>
    fetch(gw.url + '/v1/messages', {
      method: 'POST',
      headers: {
        authorization: 'Bearer fake-claude',
        'anthropic-beta': 'original',
        'x-claude-code-session-id': 'fixture-session',
        ...headers,
      },
      body: JSON.stringify(data),
    });
  return {
    post,
    seen,
    frames,
    reviewFrames,
    url: gw.url,
    imageUrl: gw.imageUrl,
    dir,
    async close() {
      await gw.close();
      await backend.stop(true);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('image capability is separate, sends only approved parameters and never overwrites files', async () => {
  const f = await fixture();
  try {
    const post = (body: Json) => fetch(f.imageUrl, { method: 'POST', body: JSON.stringify(body) });
    expect((await fetch(f.url + '/images/generations', { method: 'POST' })).status).toBe(404);
    expect((await post({ prompt: 'test', path: '/not-allowed' })).status).toBe(400);
    const first = await (await post({ prompt: 'test' })).json();
    const second = await (await post({ prompt: 'test' })).json();
    expect(first.path.startsWith(join(f.dir, 'generated_images', 'ccb'))).toBe(true);
    expect(first.path).not.toBe(second.path);
    expect(Bun.file(first.path).size).toBe(first.bytes);
    expect(f.seen).toHaveLength(2);
    expect(f.seen[0].headers.get('authorization')).toBe('Bearer fake-codex');
    expect(f.seen[0].body).toEqual({
      prompt: 'test',
      model: 'gpt-image-2',
      n: 1,
      quality: 'auto',
      size: 'auto',
      background: 'auto',
    });
  } finally {
    await f.close();
  }
});

test('hosted search is distinct from a local tool and cannot loosen domain restrictions', () => {
  const search = { type: 'web_search_20250305', name: 'web_search' };
  const { request, hostedSearch, names } = translate(
    { ...prompt, tools: [search, { ...tool, name: 'WebSearch' }] },
    model,
    'key',
  );
  expect(request.tools[1]).toEqual({ type: 'web_search' });
  expect(names.has('WebSearch')).toBe(true);
  const answer = completed([
    { type: 'web_search_call', status: 'completed' },
    {
      ...message,
      content: [
        {
          text: 'ok',
          type: 'output_text',
          annotations: [{ type: 'url_citation', url: 'https://example.org/' }],
        },
      ],
    },
  ]);
  expect(finalContent(answer.response, names, hostedSearch).at(-1)?.text).toContain(
    'https://example.org/',
  );
  expect(() =>
    translate({ ...prompt, tools: [{ ...search, allowed_domains: ['example.org'] }] }, model, 'key'),
  ).toThrow();
});

test('review omits hidden and bulky data and binds verdicts to exact IDs', async () => {
  const body = {
    safeguards: [{ type: 'dangerous_tool_use', classifier_context: { scope: 'project' } }],
    messages: [
      ...prompt.messages,
      { role: 'assistant', content: [{ type: 'thinking', thinking: 'SECRET' }] },
      {
        role: 'user',
        content: [{ type: 'tool_result', content: [{ type: 'image', source: { data: 'SECRET' } }] }],
      },
    ],
  };
  const calls = [
    { type: 'tool_use', id: 'call1', name: 'Read', input: { file_path: 'demo' } },
    { type: 'tool_use', id: 'call2', name: 'Edit', input: { file_path: 'demo' } },
  ];
  let seen = '';
  const review = await safeguards(body, calls, async (_, input) => {
    seen = input;
    return JSON.stringify({
      verdicts: [
        { id: 'call2', flagged: true, explanation: 'not authorized' },
        { id: 'call1', flagged: false, explanation: 'authorized' },
      ],
    });
  });
  expect(seen).not.toContain('SECRET');
  expect(seen).toContain('project');
  expect(review?.[0].status.tool_uses.call1.outcome).toBe('not_flagged');
  expect(review?.[0].status.tool_uses.call2.outcome).toBe('flagged');
});

test('native passthrough, hidden model exclusion, no forwarding secrets across providers', async () => {
  const f = await fixture();
  try {
    const res = await fetch(f.url + '/v1/models');
    expect((await res.json()).data.map((m: Json) => m.id)).toEqual(['claude-native', 'gpt-test']);
    expect((await fetch(new URL('/v1/models', f.url))).status).toBe(404);
    expect(
      (await fetch(f.url + '/v1/models', { headers: { Origin: 'http://example.org' } })).status,
    ).toBe(404);
    const native = { ...prompt, model: 'claude-opus-5-5', unknown: 42 };
    expect(await (await f.post(native)).json()).toEqual({ native });
    expect(f.seen[1].headers.get('authorization')).toBe('Bearer fake-claude');
    expect(f.seen[1].headers.get('anthropic-beta')).toBe('original');
    const result = await (await f.post(prompt)).json();
    expect(result.content).toEqual([{ type: 'text', text: 'ok' }]);
    expect(result.usage.input_tokens).toBe(20);
    expect(f.seen[2].headers.get('authorization')).toBe('Bearer fake-codex');
    expect(f.seen[2].headers.has('anthropic-beta')).toBe(false);
    expect((await f.post({ ...prompt, model: 'gpt-hidden' })).status).toBe(400);
    expect(f.seen.length).toBe(3);
  } finally {
    await f.close();
  }
});

test('WS continuation sends only new items, input edits require full history', async () => {
  const f = await fixture(true);
  try {
    const previous = await (await f.post(prompt)).json();
    expect(previous.content[0].text).toBe('ok');
    const next = {
      ...prompt,
      messages: [
        ...prompt.messages,
        { role: 'assistant', content: previous.content },
        { role: 'user', content: 'again' },
      ],
    };
    await (await f.post(next)).text();
    expect(f.seen[0].path).toBe('ws');
    expect(f.seen[1].body.previous_response_id).toBe('r1');
    expect(f.seen[1].body.input).toHaveLength(1);
    await (await f.post(prompt)).text();
    expect(f.seen[2].body.previous_response_id).toBeUndefined();
  } finally {
    await f.close();
  }
});

test('SSE preserves artifacts, tool IDs and ordered terminal event', async () => {
  const f = await fixture();
  try {
    f.frames.splice(
      0,
      1,
      { type: 'response.output_text.delta', delta: 'ok' },
      completed([message, call]),
    );
    const text = await (await f.post({ ...prompt, tools: [tool], stream: true })).text();
    const events = text
      .split('\n')
      .filter((l) => l.startsWith('data: '))
      .map((l) => JSON.parse(l.slice(6)));
    expect(events.map((e) => e.type)).toEqual([
      'message_start',
      'content_block_start',
      'content_block_delta',
      'content_block_stop',
      'content_block_start',
      'content_block_delta',
      'content_block_stop',
      'message_delta',
      'message_stop',
    ]);
    expect(events[4].content_block).toEqual({
      type: 'tool_use',
      name: 'Artifact',
      id: 'call_1',
      input: {},
    });
    expect(f.seen[0].body.tools[0].tools[0].parameters).toEqual(tool.input_schema);
  } finally {
    await f.close();
  }
});

test('quota after completed item never releases tool and pauses only GPT lane', async () => {
  const f = await fixture();
  try {
    f.frames.splice(
      0,
      1,
      { type: 'response.output_item.done', item: call },
      { type: 'response.failed', response: { error: { code: 'usage_limit_reached' } } },
    );
    const text = await (await f.post({ ...prompt, tools: [tool], stream: true })).text();
    expect(text).toContain('event: error');
    expect(text).not.toContain('tool_use');
    expect((await f.post(prompt)).status).toBe(429);
    expect((await f.post({ ...prompt, model: 'claude-opus-5-5' })).status).toBe(200);
    expect(f.seen).toHaveLength(2);
  } finally {
    await f.close();
  }
});

test('deferred Chrome tools, long names, and screenshots round trip without execution', () => {
  const name = 'mcp__claude-in-chrome__computer_' + 'x'.repeat(50);
  const messages = [
    ...prompt.messages,
    {
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: 'ref',
          content: [{ type: 'tool_reference', tool_name: name }],
        },
        {
          type: 'tool_result',
          tool_use_id: 'image',
          content: [
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'abc' } },
          ],
        },
      ],
    },
  ];
  const { request, names } = translate(
    {
      messages,
      tools: [
        { ...tool, name: 'ToolSearch' },
        { ...tool, name, defer_loading: true },
      ],
    },
    model,
    'key',
  );
  const wire = request.tools[0].tools[1].name;
  expect(wire.length).toBeLessThanOrEqual(64);
  expect(request.input[2].output[0].image_url).toBe('data:image/png;base64,abc');
  expect(finalContent(completed([{ ...call, name: wire }]).response, names)[0].name).toBe(name);
  expect(() => finalContent(completed([call]).response, names)).toThrow();
});

test('Claude cache hints preserve text and affinity without unsupported Lite cache parameters', () => {
  const body = {
    messages: [
      {
        role: 'user',
        content: [{ type: 'text', text: 'hi', cache_control: { type: 'ephemeral' } }],
      },
    ],
  };
  const req = translate(body, { ...model, slug: 'gpt-6.3-astra' }, 'k').request;
  expect(req.prompt_cache_key).toBe('k');
  expect(req).not.toHaveProperty('prompt_cache_options');
  expect(req.input[0].content).toEqual([{ type: 'input_text', text: 'hi' }]);
});

test('a reviewer receives final host arguments and sends an action-bound flag in the SSE delta', async () => {
  const f = await fixture(false);
  try {
    // A malformed or non-review response from the separate request must not be an allow.
    f.frames.splice(0, 1, completed([call]));
    const text = await (
      await f.post({
        ...prompt,
        tools: [tool],
        stream: true,
        safeguards: [{ type: 'dangerous_tool_use' }],
      })
    ).text();
    expect(f.seen.length).toBe(2);
    expect(f.seen[1].body.tools).toEqual([]);
    expect(f.seen[1].body.input[0].content).toContain('Artifact');
    expect(text).toContain('"call_1":{"type":"unavailable"');
  } finally {
    await f.close();
  }
});

test('no missing, invalid or duplicate review can become an approval', async () => {
  const body = { ...prompt, safeguards: [{ type: 'dangerous_tool_use' }] };
  const content = [{ type: 'tool_use', name: 'Read', id: 'a', input: {} }];
  const ok = { id: 'a', flagged: false, explanation: 'Requested read' };
  for (const verdicts of [[], [ok, ok], [{ ...ok, id: 'other' }], [{ ...ok, flagged: 'false' }]]) {
    const answer = await safeguards(body, content, async () => JSON.stringify({ verdicts }));
    expect(answer?.[0].status.tool_uses.a.type).toBe('unavailable');
  }
  expect((await safeguards(body, content))?.[0].status.type).toBe('unsupported');
});

test('model listing and live request agree on the supported medium default', async () => {
  const f = await fixture();
  try {
    const entry = await (await fetch(f.url + '/v1/models/gpt-test')).json();
    expect(entry.default_reasoning_level).toBe('medium');
    expect(entry.supported_reasoning_levels.map((l: Json) => l.effort)).toEqual([
      'low',
      'medium',
      'high',
    ]);
    expect((await f.post(prompt)).ok).toBe(true);
    expect(f.seen[0].body.reasoning.effort).toBe('medium');
  } finally {
    await f.close();
  }
});

test('explicit effort wins and missing or incompatible catalogs leave the default to Codex', () => {
  for (const effort of ['low', 'high']) {
    const body = { ...prompt, output_config: { effort } };
    expect(translate(body, model, 'k').request.reasoning.effort).toBe(effort);
  }
  for (const levels of [undefined, [], [{ effort: 'low' }]]) {
    const m = { ...model, supported_reasoning_levels: levels };
    expect(translate(prompt, m, 'k').request.reasoning).toBeUndefined();
  }
});

test('forced tool uses only the wire name, even with Lite namespaces', () => {
  const name = 'a'.repeat(70);
  const body = { ...prompt, tools: [{ ...tool, name }], tool_choice: { type: 'tool', name } };
  const { request } = translate(body, model, 'k');
  expect(request.tools[0].type).toBe('namespace');
  expect(request.tool_choice).toEqual({ type: 'function', name: request.tools[0].tools[0].name });
});

test('unsupported image and hosted search inputs fail locally without blocking local tools', () => {
  const limited = { ...model, input_modalities: ['text'], supports_search_tool: false };
  const image = { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'abc' } };
  const search = { type: 'web_search_20250305', name: 'web_search' };
  for (const block of [image, { type: 'tool_result', tool_use_id: 'x', content: [image] }]) {
    const messages = [{ role: 'user', content: [block] }];
    expect(() => translate({ messages }, limited, 'k')).toThrow('does not accept images');
  }
  expect(() => translate({ ...prompt, tools: [search] }, limited, 'k')).toThrow('hosted web search');
  const local = { ...prompt, tools: [{ ...tool, name: 'WebSearch' }] };
  expect(translate(local, limited, 'k').names.has('WebSearch')).toBe(true);
});

test('400 errors identify known parameters without echoing upstream details', () => {
  const error = { code: 'invalid_parameter', param: 'prompt_cache_options', message: 'private' };
  expect(upstreamError({ error }, 400).message).toContain('prompt_cache_options');
  const message = '[ObjectParam] [tool_choice.namespace] [unknown_parameter] private';
  expect(upstreamError({ error: { message } }, 400).message).toContain('tool_choice.namespace');
  expect(upstreamError({ error: { message } }, 400).message).not.toContain('private');
  expect(upstreamError({ error: { ...error, param: 'private' } }, 400).message).not.toContain(
    'private',
  );
});

test('inline environment instructions stay in order as Codex developer messages', () => {
  const environment = { type: 'text', text: '# Environment', cache_control: { type: 'ephemeral' } };
  const messages = [
    ...prompt.messages,
    { role: 'system', content: [environment] },
    { role: 'assistant', content: 'ok' },
  ];
  const { request } = translate({ system: 'Base instructions', messages }, model, 'k');
  expect(request.instructions).toBe('Base instructions');
  expect(request.input.map((item: Json) => item.role)).toEqual(['user', 'developer', 'assistant']);
  expect(request.input[1].content).toEqual([{ type: 'input_text', text: '# Environment' }]);
  const invalid = [{ role: 'system', content: [{ type: 'tool_reference', tool_name: 'Bash' }] }];
  expect(() => translate({ messages: invalid }, model, 'k')).toThrow('Only text');
  expect(() => translate({ messages: [{ role: 'unknown', content: 'hi' }] }, model, 'k')).toThrow(
    'Invalid message role',
  );
});

test('deferred references resolve only to current tools, including a forced choice', () => {
  const tools = [
    { ...tool, name: 'ToolSearch' },
    { ...tool, defer_loading: true },
  ];
  const ref = { type: 'tool_reference', name: tool.name };
  const result = { type: 'tool_search_tool_result', content: { tool_references: [ref] } };
  const addition = { type: 'tool_addition', tool: ref };
  const def = { type: 'tool_addition', tool: { type: 'tool_definition', definition: tool } };
  for (const block of [ref, result, addition, def]) {
    const role = block.type === 'tool_addition' ? 'system' : 'user';
    const messages = [{ role, content: [block] }];
    const { names } = translate({ messages, tools }, model, 'k');
    expect(names.get(tool.name)).toBe(tool.name);
  }
  const missing = { ...ref, name: 'Removed' };
  const messages = [{ role: 'user', content: [missing] }];
  expect([...translate({ messages, tools }, model, 'k').names.values()]).toEqual(['ToolSearch']);
  const forced = { ...prompt, tools, tool_choice: { type: 'tool', name: tool.name } };
  expect(translate(forced, model, 'k').request.tool_choice.name).toBe(tool.name);
});

test('long call IDs stay paired across replay and parallel results', () => {
  const ids = ['x'.repeat(64) + '1', 'x'.repeat(64) + '2', 'short'];
  const messages = [
    { role: 'assistant', content: ids.map((id) => ({ type: 'tool_use', id, name: 'T', input: {} })) },
    {
      role: 'user',
      content: ids.map((tool_use_id) => ({ type: 'tool_result', tool_use_id, content: 'ok' })),
    },
  ];
  const sent = translate({ messages }, model, 'k').request.input.map((i: Json) => i.call_id);
  expect(sent.slice(0, 3)).toEqual(sent.slice(3));
  expect(new Set(sent).size).toBe(3);
  expect(sent[2]).toBe('short');
  expect(sent.every((id: string) => id.length <= 64)).toBe(true);
});

test('compaction is isolated and tools cannot be released even if the upstream ignores none', async () => {
  const f = await fixture(true);
  try {
    const body = { ...prompt, tools: [tool] };
    await f.post(body);
    for (const kind of ['manual', 'auto', 'reactive']) {
      await f.post(body, { 'x-claude-code-compaction': kind });
      const sent = f.seen.at(-1)!.body;
      expect(sent.tool_choice).toBe('none');
      expect(sent.prompt_cache_key).not.toBe(f.seen[0].body.prompt_cache_key);
      expect(sent.tools).toEqual(f.seen[0].body.tools);
    }
    f.frames[0] = completed([call]);
    expect((await f.post(body, { 'x-claude-code-request-class': 'compaction' })).status).toBe(502);
    expect((await f.post(body)).status).toBe(200);
  } finally {
    await f.close();
  }
});

for (const ws of [false, true]) {
  test(`truncated and refused replies never release calls over ${ws ? 'WS' : 'HTTP'}`, async () => {
    const f = await fixture(ws);
    try {
      const body = { ...prompt, tools: [tool] };
      const partial = {
        type: 'response.incomplete',
        response: {
          ...completed([message, call]).response,
          status: 'incomplete',
          incomplete_details: { reason: 'max_output_tokens' },
        },
      };
      f.frames[0] = partial;
      const limited = await (await f.post(body)).json();
      expect(limited.stop_reason).toBe('max_tokens');
      expect(limited.content).toEqual([{ type: 'text', text: 'ok' }]);
      const stream = await (await f.post({ ...body, stream: true })).text();
      expect(stream).toContain('"stop_reason":"max_tokens"');
      expect(stream).not.toContain('tool_use');
      f.frames[0] = completed([{ ...message, content: [{ type: 'refusal', refusal: 'No' }] }, call]);
      const refused = await (await f.post(body)).json();
      expect(refused.stop_reason).toBe('refusal');
      expect(refused.content).toEqual([{ type: 'text', text: 'No' }]);
      partial.response.output = [call];
      f.frames[0] = partial;
      expect((await f.post(body)).status).toBe(502);
      partial.response.incomplete_details.reason = 'unknown';
      expect((await f.post(body)).status).toBe(502);
    } finally {
      await f.close();
    }
  });
}

test('tool and output schema strictness honor explicit settings and independent defaults', () => {
  for (const strict of [undefined, false, true]) {
    const output_format = { type: 'json_schema', schema: tool.input_schema, strict };
    const body = { ...prompt, tools: [{ ...tool, strict }], output_format };
    const { request } = translate(body, model, 'k');
    expect(request.tools[0].tools[0].strict).toBe(strict ?? false);
    expect(request.text.format.strict).toBe(strict ?? true);
  }
});

test('incomplete calls are rejected even inside an apparently completed response', () => {
  const response = completed([{ ...call, status: 'incomplete' }]).response;
  expect(() => finalContent(response, new Map([[tool.name, tool.name]]))).toThrow('tool call');
  expect(upstreamError({ error: { code: 'context_length_exceeded' } }).message).toContain('Compact');
});

test('hosted search uses full Responses for the whole turn, local search stays on Lite', async () => {
  const f = await fixture();
  try {
    const hosted = { type: 'web_search_20250305', name: 'web_search' };
    const local = { ...tool, name: 'WebSearch' };
    const messages = [
      ...prompt.messages,
      { role: 'assistant', content: [{ type: 'tool_use', name: local.name, id: 'call_a', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_a', content: 'done' }] },
    ];
    await f.post({ ...prompt, messages, tools: [local, hosted] });
    await f.post({ ...prompt, messages, tools: [local] });
    expect(f.seen).toHaveLength(2);
    const [full, lite] = f.seen;
    const header = 'x-openai-internal-codex-responses-lite';
    expect(full.headers.has(header)).toBe(false);
    expect(full.body.tools.map((t: Json) => t.type)).toEqual(['function', 'web_search']);
    expect(full.body.input[1]).not.toHaveProperty('namespace');
    expect(lite.headers.get(header)).toBe('true');
    expect(lite.body.input[1].namespace).toBe('functions');
  } finally {
    await f.close();
  }
});

test('only explicit system additions extend the request registry, never overriding host tools', () => {
  const addition = { type: 'tool_addition', tool: { type: 'tool_definition', definition: tool } };
  const messages = [...prompt.messages, { role: 'system', content: [addition] }];
  const body = { messages, tools: [] };
  const translated = translate(body, model, 'k');
  expect(translated.names.get(tool.name)).toBe(tool.name);
  expect(translated.definitions).toEqual([tool]);
  expect(body.tools).toEqual([]);
  const current = { ...tool, description: 'Current definition' };
  expect(translate({ messages, tools: [current] }, model, 'k').definitions).toEqual([current]);
  for (const role of ['user', 'assistant']) {
    expect(() => translate({ messages: [{ role, content: [addition] }] }, model, 'k')).toThrow();
  }
});

for (const eligible of [true, false]) {
  test(`Auto Mode isolates reviewer traffic and honors catalog eligibility (${eligible})`, async () => {
    const reviewer = {
      ...model,
      visibility: 'hide',
      slug: 'codex-auto-review',
      supported_in_api: eligible,
      use_responses_lite: false,
    };
    const reserve = { ...model, slug: 'gpt-reserve', supported_in_api: true };
    const f = await fixture(false, [reviewer, reserve]);
    try {
      for (const entry of [reviewer, reserve]) {
        expect((await f.post({ ...prompt, model: entry.slug })).status).toBe(400);
        expect((await fetch(f.url + '/v1/models/' + entry.slug)).status).toBe(404);
      }
      f.frames[0] = completed([call]);
      const response = await (
        await f.post({
          ...prompt,
          tools: [tool],
          safeguards: [{ type: 'dangerous_tool_use' }],
        })
      ).json();
      expect(f.seen).toHaveLength(2);
      const [main, review] = f.seen;
      expect(main.body.model).toBe(model.slug);
      expect(review.body.model).toBe(eligible ? reviewer.slug : model.slug);
      expect(review.body.tools).toEqual([]);
      expect(review.body.reasoning.effort).toBe('low');
      expect(review.body.prompt_cache_key).not.toBe(main.body.prompt_cache_key);
      expect(review.headers.has('x-openai-internal-codex-responses-lite')).toBe(!eligible);
      expect(response.safeguard_results[0].status.tool_uses.call_1.type).toBe('unavailable');
    } finally {
      await f.close();
    }
  });
}

test('Auto Mode can batch independent calls while respecting Claude serialization', () => {
  const body = { ...prompt, tools: [tool], safeguards: [{ type: 'dangerous_tool_use' }] };
  const batch = translate(body, model, 'k');
  expect(batch.lite).toBe(false);
  expect(batch.request.parallel_tool_calls).toBe(true);
  expect(batch.request.tools[0].type).toBe('function');
  const tool_choice = { type: 'auto', disable_parallel_tool_use: true };
  const serial = translate({ ...body, tool_choice }, model, 'k');
  expect(serial.lite).toBe(true);
  expect(serial.request.parallel_tool_calls).toBe(false);
});

test('one review binds mixed decisions to the right calls and records only aggregate diagnostics', async () => {
  const f = await fixture();
  try {
    f.frames[0] = completed([call, { ...call, call_id: 'call_2' }]);
    const verdicts = [
      { id: 'call_2', flagged: true, explanation: 'Unrequested publication' },
      { id: 'call_1', flagged: false, explanation: 'Requested read' },
    ];
    f.reviewFrames.push(
      completed([
        { ...message, content: [{ type: 'output_text', text: JSON.stringify({ verdicts }) }] },
      ]),
    );
    const result = await (
      await f.post({ ...prompt, tools: [tool], safeguards: [{ type: 'dangerous_tool_use' }] })
    ).json();
    const decisions = result.safeguard_results[0].status.tool_uses;
    expect(decisions.call_1.outcome).toBe('not_flagged');
    expect(decisions.call_2.outcome).toBe('flagged');
    expect(f.seen.length).toBe(2);
    const state = await Bun.file(join(f.dir, 'state.json')).json();
    expect(state).toMatchObject({ reviews: 1, reviewedCalls: 2, flaggedCalls: 1, unavailableCalls: 0 });
    expect(state.lastReviewedModelMs).toBeGreaterThanOrEqual(0);
    expect(state.lastReviewMs).toBeGreaterThanOrEqual(0);
    expect(JSON.stringify(state)).not.toContain('Unrequested publication');
  } finally {
    await f.close();
  }
});

test('long review histories preserve user constraints, prior denials and current proposals', async () => {
  const messages: Json[] = [
    { role: 'user', content: 'Read only. No push.' },
    {
      role: 'assistant',
      content: [{ type: 'tool_use', id: 'denied', name: 'Bash', input: { command: 'git push' } }],
    },
    {
      role: 'user',
      content: [
        { type: 'tool_result', is_error: true, tool_use_id: 'denied', content: 'Permission denied' },
      ],
    },
  ];
  for (let i = 0; i < 80; i++) {
    messages.push({
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: String(i), content: 'x'.repeat(3000) }],
    });
  }
  const calls = [{ type: 'tool_use', name: 'Read', id: 'current', input: { file_path: 'README.md' } }];
  let evidence = '';
  await safeguards(
    { messages, safeguards: [{ type: 'dangerous_tool_use' }] },
    calls,
    async (_, input) => {
      evidence = input;
      return '{"verdicts":[]}';
    },
  );
  expect(evidence.length).toBeLessThan(14000);
  expect(evidence).toContain('No push');
  expect(evidence).toContain('git push');
  expect(evidence).toContain('Permission denied');
  expect(evidence).toContain('"tool_use_id":"79"');
  expect(JSON.parse(evidence).omittedHistoryBlocks).toBeGreaterThan(0);
  expect(JSON.parse(evidence).proposals).toEqual(calls);
});

test('oversized user constraints cannot be dropped to get a verdict', async () => {
  const messages = [{ role: 'user', content: 'x'.repeat(150001) }];
  const calls = [{ type: 'tool_use', name: 'Read', id: 'a', input: {} }];
  let attempted = false;
  const result = await safeguards(
    { messages, safeguards: [{ type: 'dangerous_tool_use' }] },
    calls,
    async () => {
      attempted = true;
      return '';
    },
  );
  expect(attempted).toBe(false);
  expect(result?.[0].status.tool_uses.a.reason).toBe('input_too_long');
});

test('compaction uses the model, instructions, effort and output cap Claude requested', async () => {
  const other = { ...model, slug: 'gpt-summary', use_responses_lite: false };
  const f = await fixture();
  const g = await fixture(false, [other]);
  try {
    await g.post(prompt);
    const summary = {
      model: other.slug,
      system: 'Original instructions',
      messages: [...prompt.messages, { role: 'user', content: 'Summarize the conversation.' }],
      output_config: { effort: 'high' },
      max_tokens: 8192,
      tools: [tool],
    };
    g.frames[0] = {
      type: 'response.completed',
      response: { ...completed([message]).response, model: 'served-model', max_output_tokens: 8192 },
    };
    await g.post(summary, { 'x-claude-code-compaction': 'manual' });
    const sent = g.seen[1].body;
    expect(sent.model).toBe(other.slug);
    expect(sent.instructions).toBe(summary.system);
    expect(sent.input.at(-1).content[0].text).toBe('Summarize the conversation.');
    expect(sent.reasoning.effort).toBe('high');
    expect(sent.max_output_tokens).toBe(8192);
    expect(sent.tool_choice).toBe('none');
    expect(sent.context_management).toBeUndefined();
    expect(sent.previous_response_id).toBeUndefined();
    const state = await Bun.file(join(g.dir, 'state.json')).json();
    expect(state.compaction).toEqual({
      trigger: 'manual',
      requestedModel: other.slug,
      servedModel: 'served-model',
      requestedLimit: 8192,
      reportedLimit: 8192,
      outputTokens: 2,
      stop: 'end_turn',
    });
    const native = { ...summary, model: 'claude-native' };
    await f.post(native, { 'x-claude-code-compaction': 'auto' });
    expect(f.seen[0].body).toEqual(native);
    expect(f.seen[0].headers.get('x-claude-code-compaction')).toBe('auto');
  } finally {
    await f.close();
    await g.close();
  }
});

test('Claude output budgets are preserved on normal turns without inventing a limit', () => {
  expect(translate(prompt, model, 'k').request.max_output_tokens).toBeUndefined();
  expect(translate({ ...prompt, max_tokens: 32000 }, model, 'k').request.max_output_tokens).toBe(32000);
  expect(() => translate({ ...prompt, max_tokens: 0 }, model, 'k')).toThrow();
});
