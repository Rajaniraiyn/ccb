import { hash, replayHashes, Problem, type Json } from './protocol';
import { continuation, type Confirmed } from './cache';
import { codexHeaders, type Login } from './account';

const endpoint = 'https://chatgpt.com/backend-api/codex/responses';
type Lane = {
  ws: WebSocket;
  connection: string;
  busy: boolean;
  confirmed?: Confirmed;
  expiry?: ReturnType<typeof setTimeout>;
};
const broken = () =>
  new Problem('Codex stream interrupted; check the last action before resuming.', 502, 'api_error');
export function upstreamError(data: Json, status = 502) {
  const err = data?.response?.error ?? data?.error ?? data?.detail ?? data;
  const code = String(err?.code ?? err?.type ?? '');
  if (
    [
      'usage_limit_reached',
      'usage_limit_exceeded',
      'subscription_sharing_usage_limit_exceeded',
      'insufficient_quota',
    ].includes(code)
  )
    return new Problem(
      'Codex usage limit reached. Check usage and resume with a supported model.',
      429,
      'plan_limit',
    );
  if (code === 'context_length_exceeded')
    return new Problem('Prompt is too long. Compact the conversation or select a larger model.');
  if (status === 429 || code === 'rate_limit_exceeded')
    return new Problem('Codex rate limit. Retry later.', 429, 'rate_limit_error');
  if (status === 401 || code === 'invalid_token')
    return new Problem('Codex login expired. Run codex login.', 401, 'authentication_error');
  const safe = /^[a-z_0-9.-]{1,80}$/.test(code) ? code : '';
  // Some validation errors put the field in a bracketed prefix. Never echo the message.
  const field =
    err?.param ??
    (typeof err?.message === 'string' ? /^\[\w+\] \[([^\]]+)\]/.exec(err.message)?.[1] : undefined);
  const param =
    status === 400 &&
    typeof field === 'string' &&
    /^(?:max_output_tokens|prompt_cache_options|prompt_cache_key|tool_choice|tools|input|reasoning|text|include|parallel_tool_calls|previous_response_id|model)(?:\.(?:namespace|name|type|format|effort|context|schema))?$/.test(
      field,
    )
      ? ` on ${field}`
      : '';
  return new Problem(
    `Codex request failed (${status}${safe ? `: ${safe}` : ''}${param}).`,
    status === 400 ? 400 : 502,
    'api_error',
  );
}

class Completion {
  done: Json[] = [];
  constructor(private emit: (e: Json) => void) {}
  receive(event: Json): Json | undefined {
    switch (event.type) {
      case 'error':
      case 'response.failed':
        throw upstreamError(event, event.status);
      case 'response.incomplete': {
        const result = event.response;
        if (
          result?.status !== 'incomplete' ||
          result.error ||
          result.incomplete_details?.reason !== 'max_output_tokens'
        )
          throw upstreamError(event, event.status);
        return result.output?.length ? result : { ...result, output: this.done };
      }
      case 'response.output_item.done':
        this.done.push(event.item);
        break;
      case 'response.completed': {
        const result = event.response;
        if (!result || result.status !== 'completed') throw broken();
        if (!result.output?.length && this.done.length) result.output = this.done;
        return result;
      }
      default:
        this.emit(event);
    }
  }
}

export async function sse(response: Response, emit: (e: Json) => void) {
  if (!response.ok) throw upstreamError(await response.json().catch(() => ({})), response.status);
  if (!response.body) throw broken();
  const completion = new Completion(emit);
  let buffer = '';
  const delimiter = /\r?\n\r?\n/g;
  const decoder = new TextDecoder();
  for await (const bytes of response.body) {
    delimiter.lastIndex = Math.max(0, buffer.length - 3);
    buffer += decoder.decode(bytes, { stream: true });
    if (buffer.length > 32 * 1024 * 1024) throw broken();
    let sep;
    while ((sep = delimiter.exec(buffer))) {
      delimiter.lastIndex = 0;
      const frame = buffer.slice(0, sep.index);
      buffer = buffer.slice(sep.index + sep[0].length);
      const data = frame
        .split(/\r?\n/)
        .filter((s) => s.startsWith('data:'))
        .map((s) => s.slice(5))
        .join('\n')
        .trim();
      if (!data || data === '[DONE]') continue;
      const result = completion.receive(JSON.parse(data));
      if (result) return result;
    }
  }
  throw broken();
}

function connect(
  url: string,
  headers: Record<string, string>,
  signal: AbortSignal,
): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers, redirect: 'error' } as any);
    const timeout = setTimeout(fail, 6000);
    function cleanup() {
      clearTimeout(timeout);
      signal.removeEventListener('abort', fail);
      ws.onopen = ws.onerror = ws.onclose = null;
    }
    function fail() {
      cleanup();
      ws.close();
      reject(broken());
    }
    ws.onopen = () => {
      cleanup();
      resolve(ws);
    };
    ws.onerror = ws.onclose = fail;
    signal.addEventListener('abort', fail, { once: true });
    if (signal.aborted) fail();
  });
}

export class Transport {
  private connecting = new Set<string>();
  private pool = new Map<string, Lane>();
  private shutdown = new AbortController();
  private wsRetry = 0;
  constructor(
    private url = endpoint,
    private useWS = true,
    private version?: string,
  ) {}
  close() {
    this.shutdown.abort();
    for (const lane of this.pool.values()) {
      clearTimeout(lane.expiry);
      lane.ws.close();
    }
    this.pool.clear();
  }
  async run(
    login: Login,
    request: Json,
    lite: boolean,
    cancel: AbortSignal,
    emit: (e: Json) => void,
    trackHistory = true,
  ) {
    const signal = AbortSignal.any([cancel, this.shutdown.signal, AbortSignal.timeout(600000)]);
    signal.throwIfAborted();
    const headers: Record<string, string> = {
      ...codexHeaders(login),
      'session-id': request.prompt_cache_key,
      ...(this.version ? { version: this.version } : {}),
    };
    if (lite) {
      headers['x-openai-internal-codex-responses-lite'] = 'true';
      request = {
        ...request,
        reasoning: { ...request.reasoning, context: 'all_turns' },
        parallel_tool_calls: false,
      };
    }
    const scope = hash(
      JSON.stringify([login.fingerprint, request.prompt_cache_key, request.model, lite]),
    );
    let lane = this.pool.get(scope);
    if (lane && !lane.busy && lane.ws.readyState !== 1) {
      clearTimeout(lane.expiry);
      this.pool.delete(scope);
      lane = undefined;
    }
    if (
      !lane &&
      this.useWS &&
      !this.connecting.has(scope) &&
      this.pool.size + this.connecting.size < 8 &&
      Date.now() >= this.wsRetry
    ) {
      try {
        this.connecting.add(scope);
        const ws = await connect(
          this.url.replace(/^http/, 'ws'),
          { ...headers, 'OpenAI-Beta': 'responses_websockets=2026-02-06' },
          signal,
        );
        if (this.pool.has(scope) || signal.aborted) ws.close();
        else {
          lane = { ws, busy: false, connection: crypto.randomUUID() };
          this.pool.set(scope, lane);
        }
      } catch {
        if (!signal.aborted) this.wsRetry = Date.now() + 30000;
      } finally {
        this.connecting.delete(scope);
      }
    }
    signal.throwIfAborted();
    if (!lane || lane.busy) {
      // Never retry over another transport if a response.create may already have been accepted.
      emit({ type: 'ccb.transport', name: 'HTTP', continued: false });
      const res = await fetch(this.url, {
        method: 'POST',
        signal,
        redirect: 'error',
        headers: { ...headers, 'Content-Type': 'application/json', Accept: 'text/event-stream' },
        body: JSON.stringify(request),
      });
      emit({
        type: 'ccb.limits',
        primary: res.headers.get('x-codex-primary-used-percent'),
        secondary: res.headers.get('x-codex-secondary-used-percent'),
      });
      return sse(res, emit);
    }
    const active = lane;
    active.busy = true;
    clearTimeout(active.expiry);
    const { input, ...settings } = request;
    const state = trackHistory
      ? {
          connection: lane.connection,
          scope,
          settings: hash(JSON.stringify(settings)),
          items: input.map((i: Json) => hash(JSON.stringify(i))),
        }
      : undefined;
    const delta = state && continuation(active.confirmed, state);
    const payload = delta
      ? {
          ...settings,
          input: input.slice(delta.offset),
          previous_response_id: delta.previous_response_id,
        }
      : request;
    emit({ type: 'ccb.transport', name: 'WebSocket', continued: !!delta });
    const ws = active.ws;
    try {
      const result = await new Promise<Json>((resolve, reject) => {
        const completion = new Completion(emit);
        function stop() {
          reject(broken());
        }
        function clean() {
          signal.removeEventListener('abort', stop);
          ws.onmessage = ws.onerror = ws.onclose = null;
        }
        signal.addEventListener('abort', stop, { once: true });
        ws.onclose = ws.onerror = () => {
          clean();
          stop();
        };
        ws.onmessage = (e) => {
          try {
            if (typeof e.data !== 'string' || e.data.length > 32 * 1024 * 1024) throw broken();
            const r = completion.receive(JSON.parse(e.data));
            if (r) {
              clean();
              resolve(r);
            }
          } catch (e) {
            clean();
            reject(e);
          }
        };
        ws.send(JSON.stringify({ type: 'response.create', ...payload }));
      });
      const output =
        state && result.id && result.status === 'completed'
          ? replayHashes(result.output ?? [], lite)
          : [];
      active.confirmed =
        state && output.length ? { ...state, output, responseId: result.id } : undefined;
      active.expiry = setTimeout(() => {
        this.pool.delete(scope);
        ws.close();
      }, 180000);
      return result;
    } catch (e) {
      this.pool.delete(scope);
      ws.close();
      throw e;
    } finally {
      active.busy = false;
    }
  }
}
