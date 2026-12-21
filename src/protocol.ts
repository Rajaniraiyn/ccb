import { defaultEffort, modelEfforts, resolveEffort } from './mapping';

export type Json = Record<string, any>;
export type Model = {
  slug: string;
  display_name: string;
  context_window: number;
  max_context_window?: number;
  use_responses_lite?: boolean;
  input_modalities?: string[];
  supports_search_tool?: boolean;
  supported_reasoning_levels?: { effort: string }[];
};
export class Problem extends Error {
  constructor(
    message: string,
    public status = 400,
    public code = 'invalid_request_error',
  ) {
    super(message);
  }
}
export const hash = (s: string) => Bun.SHA256.hash(s, 'hex');
export const blocks = (x: any): Json[] =>
  typeof x === 'string' ? [{ type: 'text', text: x }] : Array.isArray(x) ? x : [];
const wireName = (name: string) =>
  /^[a-zA-Z0-9_-]{1,64}$/.test(name) ? name : 'ccb_' + hash(name).slice(0, 40);

function inputPart(b: Json, model: Model, assistant = false): Json {
  if (b.type === 'text' && typeof b.text === 'string')
    return { type: assistant ? 'output_text' : 'input_text', text: b.text };
  if (
    b.type === 'image' &&
    b.source?.type === 'base64' &&
    /^image\/(jpeg|png|gif|webp)$/.test(b.source.media_type)
  ) {
    if (model.input_modalities && !model.input_modalities.includes('image'))
      throw new Problem(`${model.slug} does not accept images. Choose an image-capable model.`);
    return {
      type: 'input_image',
      image_url: `data:${b.source.media_type};base64,${b.source.data}`,
      detail: 'auto',
    };
  }
  if (
    b.type === 'document' &&
    b.source?.media_type === 'application/pdf' &&
    b.source.type === 'base64'
  ) {
    return {
      type: 'input_file',
      filename: 'document.pdf',
      file_data: `data:application/pdf;base64,${b.source.data}`,
    };
  }
  throw new Problem('Unsupported content on Codex route. Use a Claude model for this input.');
}

function wireMessage(role: string, content: Json[]) {
  return { type: 'message', role, content };
}
function wireId(id: string) {
  if (!id || typeof id !== 'string') throw new Problem('Missing tool call ID');
  return Buffer.byteLength(id) <= 64 ? id : 'ccb_' + hash(id).slice(0, 60);
}

function wireCall(id: string, name: string, input: unknown, lite: boolean) {
  return {
    type: 'function_call',
    call_id: wireId(id),
    name,
    arguments: JSON.stringify(input),
    ...(lite ? { namespace: 'functions' } : {}),
  };
}

// Fingerprint the same items Claude will send back on the next turn.
export function replayHashes(output: Json[], lite: boolean) {
  const hashes: string[] = [];
  for (const item of output) {
    if (item.type === 'reasoning') continue; // remains on the original socket
    if (item.type === 'function_call' && item.status && item.status !== 'completed') return [];
    if (item.type === 'function_call')
      hashes.push(
        hash(JSON.stringify(wireCall(item.call_id, item.name, JSON.parse(item.arguments), lite))),
      );
    else if (
      item.type === 'message' &&
      item.content?.every((part: Json) => part.type === 'output_text')
    )
      hashes.push(
        hash(
          JSON.stringify(
            wireMessage(
              'assistant',
              item.content.map((part: Json) => ({ type: 'output_text', text: part.text })),
            ),
          ),
        ),
      );
    else return [];
  }
  return hashes;
}

function isHostedSearch(t: Json) {
  return t.type === 'web_search_20250305' && t.name === 'web_search' && !t.input_schema;
}

export function translate(body: Json, model: Model, affinity: string) {
  const input: Json[] = [];
  const names = new Map<string, string>();
  const referenced = new Set<string>();
  const definitions: Json[] = [...(body.tools ?? [])];
  const choice = body.tool_choice;
  // Lite serializes calls. Let the model batch independent actions for one review
  // when Claude permits parallel tools. Keep replay and definitions on the same wire format.
  const batchReview =
    definitions.length > 0 &&
    !choice?.disable_parallel_tool_use &&
    choice?.type !== 'none' &&
    body.safeguards?.some((s: Json) => s.type === 'dangerous_tool_use');
  const lite = !!model.use_responses_lite && !batchReview && !definitions.some(isHostedSearch);
  const declared = new Set(definitions.map((t) => t.name));
  if (choice?.type === 'tool') referenced.add(choice.name);
  // References in history cannot create tools.
  function reference(part: Json, assistant = false) {
    const name = part.tool_name ?? part.name;
    if (part.type !== 'tool_reference' || !name || typeof name !== 'string')
      throw new Problem('Invalid tool reference');
    referenced.add(name);
    const text = declared.has(name) ? `Tool available: ${wireName(name)}` : `Tool unavailable: ${name}`;
    return inputPart({ type: 'text', text }, model, assistant);
  }
  const system = blocks(body.system).map((b) => inputPart(b, model));
  if (!Array.isArray(body.messages)) throw new Problem('Expected a Messages request');
  for (const message of body.messages) {
    const { role } = message;
    // Claude Code can interleave environment instructions with conversation turns.
    if (role !== 'assistant' && role !== 'user' && role !== 'system')
      throw new Problem('Invalid message role');
    let parts: Json[] = [];
    const flush = () => {
      if (parts.length) input.push(wireMessage(role === 'system' ? 'developer' : role, parts));
      parts = [];
    };
    for (const b of blocks(message.content)) {
      if (role === 'system' && b.type === 'tool_addition') {
        if (b.tool?.type === 'tool_reference') parts.push(reference(b.tool));
        else if (b.tool?.type === 'tool_definition') {
          const tool = b.tool.definition;
          if (!tool?.name || !tool.input_schema) throw new Problem('Invalid inline tool definition');
          // Only explicit host additions can extend the registry. Top-level definitions win.
          if (!declared.has(tool.name)) {
            declared.add(tool.name);
            definitions.push(tool);
          }
          parts.push(reference({ type: 'tool_reference', name: tool.name }));
        } else throw new Problem('Unsupported inline tool addition');
        continue;
      }
      if (role === 'system' && b.type !== 'text')
        throw new Problem('Only text is supported in inline system messages');
      if (b.type === 'thinking' || b.type === 'redacted_thinking') continue;
      if (role !== 'system' && b.type === 'tool_reference') {
        parts.push(reference(b, role === 'assistant'));
      } else if (
        role !== 'system' &&
        b.type === 'tool_search_tool_result' &&
        Array.isArray(b.content?.tool_references)
      ) {
        for (const ref of b.content.tool_references) parts.push(reference(ref, role === 'assistant'));
      } else if (b.type === 'tool_use' && role === 'assistant') {
        flush();
        input.push(wireCall(b.id, wireName(b.name), b.input, lite));
      } else if (b.type === 'tool_result' && role === 'user') {
        flush();
        const result = blocks(b.content);
        const content = result.map((part) =>
          part.type === 'tool_reference' ? reference(part) : inputPart(part, model),
        );
        if (b.is_error) content.unshift({ type: 'input_text', text: 'Tool execution failed:' });
        const output = content.every((p) => p.type === 'input_text')
          ? content.map((p) => p.text).join('\n')
          : content;
        input.push({ type: 'function_call_output', call_id: wireId(b.tool_use_id), output });
      } else {
        parts.push(inputPart(b, model, role === 'assistant'));
      }
    }
    flush();
  }
  const search = definitions.some((t) => t.name === 'ToolSearch' && t.input_schema);
  const functions: Json[] = [];
  let hostedSearch = false;
  for (const t of definitions) {
    // Only translate the provider-defined search tool. Local WebSearch and MCP
    // functions remain host calls. Don't broaden a restricted search request.
    if (choice?.type === 'none' && !t.input_schema) continue;
    if (isHostedSearch(t)) {
      if (hostedSearch || Object.keys(t).some((k) => !['type', 'name', 'cache_control'].includes(k)))
        throw new Problem('This hosted search policy cannot be preserved on Codex.');
      if (model.supports_search_tool === false)
        throw new Problem(`${model.slug} does not support hosted web search.`);
      hostedSearch = true;
      continue;
    }
    if (t.defer_loading && search && !referenced.has(t.name) && t.name !== 'ToolSearch') continue;
    if (!t.input_schema || !t.name)
      throw new Problem(
        'This server-hosted tool requires Claude. Local plugin and MCP tools are supported.',
      );
    const name = wireName(t.name);
    if (names.has(name)) throw new Problem('Duplicate tool name');
    names.set(name, t.name);
    functions.push({
      type: 'function',
      name,
      description: t.description ?? t.name,
      parameters: t.input_schema,
      strict: t.strict === true,
    });
  }
  const request: Json = {
    model: model.slug,
    store: false,
    stream: true,
    instructions: system.map((b) => b.text).join('\n\n'),
    input,
    // Responses Lite does not guarantee support for explicit cache options or breakpoints.
    prompt_cache_key: affinity,
    include: ['reasoning.encrypted_content'],
    tools:
      lite && functions.length
        ? [{ type: 'namespace', name: 'functions', description: 'Claude Code tools', tools: functions }]
        : functions,
    parallel_tool_calls: !body.tool_choice?.disable_parallel_tool_use,
  };
  // Claude owns summary requests and their output budgets. Codex counts reasoning
  // tokens against this cap too. Never silently raise a small caller-supplied limit.
  if (body.max_tokens !== undefined) {
    if (!Number.isSafeInteger(body.max_tokens) || body.max_tokens < 1)
      throw new Problem('Expected a positive max_tokens value.');
    request.max_output_tokens = body.max_tokens;
  }
  if (hostedSearch) request.tools.push({ type: 'web_search' });
  if (choice?.type === 'tool' && hostedSearch && choice.name === 'web_search')
    request.tool_choice = { type: 'web_search' };
  else if (choice?.type === 'tool') {
    if (!names.has(wireName(choice.name))) throw new Problem('Requested tool unavailable');
    // Lite namespaces tool definitions and replayed calls, but selects by name alone.
    request.tool_choice = { type: 'function', name: wireName(choice.name) };
  } else if (choice?.type === 'any') request.tool_choice = 'required';
  else if (choice?.type === 'none') request.tool_choice = 'none';
  const level = resolveEffort(
    body.output_config?.effort ?? defaultEffort(model),
    modelEfforts(model) ?? ['low', 'medium', 'high'],
  );
  if (level.kind === 'unsupported') throw new Problem('Unsupported reasoning effort');
  if (level.kind === 'mapped') request.reasoning = { effort: level.effort };
  const format = body.output_config?.format ?? body.output_format;
  if (format?.type === 'json_schema')
    request.text = {
      format: {
        type: 'json_schema',
        name: 'result',
        schema: format.schema,
        strict: format.strict !== false,
      },
    };
  if (body.stop_sequences?.length)
    throw new Problem('Custom stop sequences are not supported on this route');
  return { request, names, level, hostedSearch, definitions, lite };
}

export function finalContent(response: Json, names: Map<string, string>, hostedSearch = false): Json[] {
  if (response.status !== 'completed' || !Array.isArray(response.output))
    throw new Problem('Incomplete Codex response', 502, 'api_error');
  const content: Json[] = [];
  const ids = new Set<string>();
  const sources = new Set<string>();
  for (const item of response.output) {
    if (item.type === 'reasoning') continue;
    if (item.type === 'web_search_call' && hostedSearch && item.status === 'completed') continue;
    if (item.type === 'message') {
      for (const part of item.content ?? []) {
        const text = part.type === 'refusal' ? part.refusal : part.text;
        if (typeof text === 'string' && text) content.push({ type: 'text', text });
        if (hostedSearch)
          for (const a of part.annotations ?? []) {
            if (
              a.type === 'url_citation' &&
              typeof a.url === 'string' &&
              /^https?:\/\/[^\s<>]+$/.test(a.url)
            )
              sources.add(a.url);
          }
      }
    } else if (item.type === 'function_call') {
      const name = names.get(item.name);
      const id = item.call_id;
      if (
        !name ||
        (item.status && item.status !== 'completed') ||
        typeof id !== 'string' ||
        !id ||
        ids.has(id) ||
        (item.namespace && item.namespace !== 'functions')
      )
        throw new Problem('Invalid or unavailable Codex tool call', 502, 'api_error');
      ids.add(id);
      let input;
      try {
        input = JSON.parse(item.arguments);
      } catch {}
      if (!input || Array.isArray(input) || typeof input !== 'object')
        throw new Problem('Invalid Codex function arguments', 502, 'api_error');
      content.push({ type: 'tool_use', id, name, input });
    } else throw new Problem('Unsupported Codex output item', 502, 'api_error');
  }
  if (sources.size)
    content.push({
      type: 'text',
      text: '\n\nSources:\n' + [...sources].map((url) => `- <${url}>`).join('\n'),
    });
  if (!content.length) throw new Problem('Empty Codex response', 502, 'api_error');
  return content;
}

// Only the main conversation may surface partial text. Reviewers require a complete verdict.
export function conversationOutput(answer: Json, names: Map<string, string>, hostedSearch: boolean) {
  const limited =
    answer.status === 'incomplete' &&
    answer.incomplete_details?.reason === 'max_output_tokens' &&
    !answer.error;
  const refused = answer.output?.some(
    (item: Json) =>
      item.type === 'message' && item.content?.some((part: Json) => part.type === 'refusal'),
  );
  if (!limited && !refused) return { content: finalContent(answer, names, hostedSearch) };
  // A call may look complete even when the surrounding batch was cut off or refused.
  const output = answer.output.filter((item: Json) => item.type === 'message');
  const content = finalContent(
    { ...answer, status: limited ? 'completed' : answer.status, output },
    names,
  );
  return { content, stop: refused ? 'refusal' : 'max_tokens' };
}

export function message(id: string, model: string, content: Json[], usage: Json) {
  return {
    type: 'message',
    role: 'assistant',
    id,
    model,
    content,
    usage,
    stop_reason: content.some((b) => b.type === 'tool_use') ? 'tool_use' : 'end_turn',
    stop_sequence: null,
  };
}

// Text can stream early. Tool calls are emitted only from a validated terminal snapshot.
export class Events {
  private index = 0;
  private printed = '';
  constructor(
    private send: (event: Json) => void,
    id: string,
    model: string,
  ) {
    send({
      type: 'message_start',
      message: {
        id,
        model,
        type: 'message',
        role: 'assistant',
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      },
    });
  }
  text(delta: string) {
    if (!delta) return;
    if (!this.printed)
      this.send({
        type: 'content_block_start',
        index: this.index,
        content_block: { type: 'text', text: '' },
      });
    this.printed += delta;
    this.send({
      type: 'content_block_delta',
      index: this.index,
      delta: { type: 'text_delta', text: delta },
    });
  }
  finish(msg: Json) {
    const text = msg.content
      .filter((b: Json) => b.type === 'text')
      .map((b: Json) => b.text)
      .join('');
    if (!text.startsWith(this.printed))
      throw new Problem('Inconsistent Codex stream', 502, 'api_error');
    this.text(text.slice(this.printed.length));
    if (this.printed) this.send({ type: 'content_block_stop', index: this.index++ });
    for (const block of msg.content)
      if (block.type === 'tool_use') {
        this.send({
          type: 'content_block_start',
          index: this.index,
          content_block: { ...block, input: {} },
        });
        this.send({
          type: 'content_block_delta',
          index: this.index,
          delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) },
        });
        this.send({ type: 'content_block_stop', index: this.index++ });
      }
    this.send({
      type: 'message_delta',
      delta: {
        stop_reason: msg.stop_reason,
        stop_sequence: null,
        safeguard_results: msg.safeguard_results,
      },
      usage: msg.usage,
    });
    this.send({ type: 'message_stop' });
  }
}
