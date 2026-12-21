import { defaultEffort, modelEfforts } from './mapping';
import { mapUsage } from './cache';
import { join } from 'node:path';
import { writeFileSync, renameSync } from 'node:fs';
import { accountReader, models } from './account';
import {
  conversationOutput,
  Events,
  finalContent,
  hash,
  message,
  Problem,
  translate,
  type Json,
} from './protocol';
import { Transport } from './transport';
import { reviewInstructions } from './auto-mode';
import { safeguards, reviewFormat } from './review';
import { generateImage } from './images';

function failure(e: unknown) {
  const err =
    e instanceof Problem ? e : new Problem('CCB request failed or was interrupted.', 502, 'api_error');
  const type = err.code === 'plan_limit' ? 'rate_limit_error' : err.code;
  return { body: { type: 'error', error: { type, message: err.message } }, status: err.status };
}
function slug(id: string) {
  return id.replace(/\[1m\]$/i, '').replace(/^(ccb:|clodex:openai-oauth:)/, '');
}
const nativeModel = (id: string) =>
  /^(?:claude-[\w.-]+|opus|sonnet|haiku|fable|default)(?:\[1m\])?$/i.test(id);
function pass(req: Request, path: string, origin: string, body?: ArrayBuffer) {
  const headers = new Headers(req.headers);
  for (const key of [
    'host',
    'connection',
    'transfer-encoding',
    'content-length',
    'accept-encoding',
    'proxy-authorization',
    'cookie',
    'referer',
  ])
    headers.delete(key);
  headers.set('accept-encoding', 'identity');
  return fetch(origin + path, {
    headers,
    method: req.method,
    signal: req.signal,
    redirect: 'error',
    body,
    decompress: false,
  });
}

export async function launchGateway(
  home: string,
  dir: string,
  injectedTransport?: Transport,
  native = 'https://api.anthropic.com',
  imageEndpoint?: string,
  instructionsFor = reviewInstructions(dir),
) {
  const { catalog, reviewer, clientVersion } = await models(home);
  const transport = injectedTransport ?? new Transport(undefined, true, clientVersion);
  const login = accountReader(home);
  const secret = '/' + crypto.randomUUID();
  const imagePath = '/image/' + crypto.randomUUID();
  let generating = false;
  const status: Json = {
    models: catalog.map((m) => m.slug),
    input: 0,
    cached: 0,
    written: 0,
    output: 0,
    reviews: 0,
    reviewTokens: 0,
    reviewCached: 0,
    reviewedCalls: 0,
    flaggedCalls: 0,
    unavailableCalls: 0,
    images: 0,
    route: 'Ready',
  };
  function publish() {
    try {
      writeFileSync(join(dir, 'state.tmp'), JSON.stringify(status), { mode: 0o600 });
      renameSync(join(dir, 'state.tmp'), join(dir, 'state.json'));
    } catch {}
  }
  publish();
  function account(response: Json, review = false) {
    const u = response.usage;
    if (!u) return { input_tokens: 0, output_tokens: 0 };
    const { messages, openaiWrites } = mapUsage(u);
    status.input += u.input_tokens;
    status.output += messages.output_tokens;
    status.cached += messages.cache_read_input_tokens ?? 0;
    status.written += messages.cache_creation_input_tokens ?? 0;
    if (review) {
      status.reviewTokens += u.input_tokens + messages.output_tokens;
      status.reviewCached += messages.cache_read_input_tokens ?? 0;
    } else status.lifetimes = openaiWrites;
    return messages;
  }
  async function dispatch(...args: Parameters<Transport['run']>) {
    assertActive();
    try {
      return await transport.run(...args);
    } catch (err) {
      if (err instanceof Problem && err.code === 'plan_limit') {
        status.paused = true;
        publish();
      }
      throw err;
    }
  }
  const assertActive = () => {
    if (status.paused)
      throw new Problem(
        'Codex plan paused. Check usage and restart ccb to retry, or select Claude.',
        429,
        'plan_limit',
      );
  };
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    idleTimeout: 0,
    maxRequestBodySize: 64 * 1024 * 1024,
    async fetch(req) {
      try {
        const url = new URL(req.url);
        if (req.headers.has('origin') || req.headers.has('sec-fetch-site'))
          return new Response(null, { status: 404 });
        if (req.method === 'POST' && url.pathname === imagePath) {
          assertActive();
          if (generating) throw new Problem('An image request is already running.', 409);
          generating = true;
          try {
            const result = await generateImage(
              home,
              login,
              await req.json(),
              req.signal,
              imageEndpoint,
            );
            status.images++;
            publish();
            return Response.json(result);
          } finally {
            generating = false;
          }
        }
        if (!url.pathname.startsWith(secret + '/')) return new Response(null, { status: 404 });
        const path = url.pathname.slice(secret.length);
        if (req.method === 'GET' && (path === '/v1/models' || path.startsWith('/v1/models/'))) {
          const entries = catalog.map((m) => ({
            id: m.slug,
            type: 'model',
            display_name: `${m.display_name} (Codex)`,
            created_at: '2026-01-01T00:00:00Z',
            context_window: m.context_window,
            max_input_tokens: m.context_window,
            default_reasoning_level: defaultEffort(m),
            supported_reasoning_levels: modelEfforts(m)?.map((effort) => ({ effort })),
          }));
          if (path !== '/v1/models') {
            const id = decodeURIComponent(path.slice(11));
            const entry = entries.find((m) => m.id === slug(id));
            if (entry) return Response.json({ ...entry, id });
            if (nativeModel(id)) return pass(req, path + url.search, native);
            return new Response(null, { status: 404 });
          }
          let upstream: Json[] = [];
          try {
            const res = await pass(req, path + url.search, native);
            if (res.ok) upstream = (await res.json()).data ?? [];
            else await res.body?.cancel();
          } catch {}
          const data = [...upstream, ...entries];
          return Response.json({
            data,
            first_id: data[0]?.id ?? null,
            last_id: data.at(-1)?.id ?? null,
            has_more: false,
          });
        }
        if (req.method !== 'POST' || !['/v1/messages', '/v1/messages/count_tokens'].includes(path))
          return new Response(null, { status: 404 });
        const raw = await req.arrayBuffer();
        let body: Json;
        try {
          body = JSON.parse(new TextDecoder().decode(raw));
        } catch {
          throw new Problem('Invalid Messages JSON');
        }
        if (typeof body?.model !== 'string') throw new Problem('Missing model');
        if (nativeModel(body.model)) return pass(req, path + url.search, native, raw);
        const model = catalog.find((m) => m.slug === slug(body.model));
        if (!model)
          throw new Problem(
            'Model unavailable. Select Claude or a listed Codex model; open codex once to populate its model catalog.',
          );
        if (path.endsWith('count_tokens')) return new Response(null, { status: 404 });
        assertActive();
        const auth = await login();
        const requestClass = req.headers.get('x-claude-code-request-class');
        const trigger = req.headers.get('x-claude-code-compaction');
        const knownTrigger = ['auto', 'manual', 'reactive'].includes(trigger ?? '');
        const compact = requestClass === 'compaction' || knownTrigger;
        const key = hash(
          JSON.stringify([
            auth.account,
            req.headers.get('x-claude-code-session-id') ?? secret,
            req.headers.get('x-claude-code-agent-id'),
            compact ? 'compaction' : requestClass,
            model.slug,
          ]),
        ).slice(0, 32);
        // Summary requests can carry the full tool list for prefix reuse.
        const translated = compact ? { ...body, tool_choice: { type: 'none' } } : body;
        const { request, names, level, hostedSearch, definitions, lite } = translate(
          translated,
          model,
          key,
        );
        if (request.tool_choice === 'none') names.clear();
        const id = 'msg_' + crypto.randomUUID().replaceAll('-', '');
        const abort = new AbortController();
        const signal = AbortSignal.any([req.signal, abort.signal]);
        const classify = async (autoMode: Json, evidence: string) => {
          const instructions = await instructionsFor(autoMode).catch((error) => {
            status.reviewConfig = 'unavailable';
            throw error;
          });
          status.reviewConfig = 'claude auto-mode config';
          const reviewModel = reviewer ?? model;
          status.reviewer = reviewModel.slug;
          status.reviews++;

          const checked = await dispatch(
            auth,
            {
              model: reviewModel.slug,
              stream: true,
              store: false,
              tools: [],
              instructions,
              input: [{ role: 'user', content: evidence }],
              text: { format: reviewFormat },
              ...(reviewModel.supported_reasoning_levels?.some((l) => l.effort === 'low')
                ? { reasoning: { effort: 'low' } }
                : {}),
              prompt_cache_key: hash(key + ':review').slice(0, 32),
            },
            !!reviewModel.use_responses_lite,
            AbortSignal.any([signal, AbortSignal.timeout(30000)]),
            () => {},
            false,
          );
          account(checked, true);
          if (
            checked.output?.some((item: Json) =>
              item.content?.some((part: Json) => part.type === 'refusal'),
            )
          )
            throw new Problem('Review declined', 502, 'api_error');
          return finalContent(checked, new Map())
            .map((b) => b.text)
            .join('');
        };
        const run = async (events?: Events) => {
          const started = performance.now();
          const answer = await dispatch(auth, request, lite, signal, (event) => {
            if (event.type === 'response.output_text.delta' || event.type === 'response.refusal.delta')
              events?.text(event.delta);
            if (event.type === 'ccb.transport') {
              status.route = model.slug;
              status.transport = event.name;
              status.continued = event.continued;
              status.effort = level.kind === 'mapped' ? level.effort : 'default';
            }
            if (event.type === 'codex.rate_limits' || event.type === 'ccb.limits') {
              const primary = event.rate_limits?.primary?.used_percent ?? event.primary;
              const secondary = event.rate_limits?.secondary?.used_percent ?? event.secondary;
              if (primary != null && Number.isFinite(+primary)) status.primary = +primary;
              if (secondary != null && Number.isFinite(+secondary)) status.secondary = +secondary;
            }
          });
          const { content, stop } = conversationOutput(
            answer,
            names,
            hostedSearch && request.tool_choice !== 'none',
          );
          const usage = account(answer);
          status.servedModel = answer.model;
          status.contextWindow = model.context_window;
          if (compact) {
            status.compaction = {
              trigger: knownTrigger ? trigger : 'unspecified',
              requestedModel: model.slug,
              servedModel: answer.model,
              requestedLimit: request.max_output_tokens,
              reportedLimit: answer.max_output_tokens,
              outputTokens: answer.usage?.output_tokens,
              stop: stop ?? 'end_turn',
            };
          }
          assertActive();
          const response: Json = message(id, body.model, content, usage);
          if (stop) response.stop_reason = stop;
          const reviewStarted = performance.now();
          response.safeguard_results = await safeguards(
            { ...body, tools: definitions },
            content,
            classify,
          );
          const verdicts: Json[] = Object.values(
            response.safeguard_results?.[0]?.status?.tool_uses ?? {},
          );
          if (verdicts.length) {
            status.lastReviewMs = Math.round(performance.now() - reviewStarted);
            status.lastReviewedModelMs = Math.round(reviewStarted - started);
            status.reviewedCalls += verdicts.length;
            for (const verdict of verdicts) {
              if (verdict.type === 'unavailable') status.unavailableCalls++;
              else if (verdict.outcome === 'flagged') status.flaggedCalls++;
            }
          }
          publish();
          assertActive();
          signal.throwIfAborted();
          return response;
        };
        if (!body.stream) return Response.json(await run());
        const stream = new ReadableStream<Uint8Array>({
          async start(controller) {
            const enc = new TextEncoder();
            const send = (e: Json) => {
              if (!signal.aborted)
                controller.enqueue(enc.encode(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`));
            };
            const ping = setInterval(() => send({ type: 'ping' }), 12000);
            try {
              const events = new Events(send, id, body.model);
              events.finish(await run(events));
            } catch (e) {
              send(failure(e).body);
            } finally {
              clearInterval(ping);
              if (!abort.signal.aborted) controller.close();
            }
          },
          cancel() {
            abort.abort();
          },
        });
        return new Response(stream, {
          headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-store' },
        });
      } catch (e) {
        const f = failure(e);
        return Response.json(f.body, { status: f.status });
      }
    },
  });
  return {
    catalog,
    url: `http://127.0.0.1:${server.port}${secret}`,
    imageUrl: `http://127.0.0.1:${server.port}${imagePath}`,
    close() {
      transport.close();
      return server.stop(true);
    },
  };
}
