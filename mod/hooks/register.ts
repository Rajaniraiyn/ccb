import type { Register } from 'claude-code';

// The launcher substitutes these strings only in its private per-session copy.
const statePath = '__CCB_STATE_FILE__';
const imageUrl = '__CCB_IMAGE_URL__';

function summary(s: {
  paused?: boolean;
  primary?: number;
  secondary?: number;
  input: number;
  output: number;
}) {
  if (s.paused) return 'Codex · usage limit reached';
  const windows = [
    s.primary == null ? '' : `primary ${s.primary}% used`,
    s.secondary == null ? '' : `secondary ${s.secondary}% used`,
  ].filter(Boolean);
  return `Codex · ${windows.join(' · ') || 'plan limits not reported'} · ${s.input + s.output} tokens this launch`;
}

export const register: Register = (on) => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'ccb',
      description: 'Show Codex models, transport and cache usage for this launch',
    });
    await $.tool.register({
      name: 'generate_image',
      title: 'Generate image with Codex',
      description:
        'Generate one image from a text prompt with the signed-in Codex account. Sends only the prompt and size to OpenAI and consumes image quota. Use only when the user requests an image. Returns a new local file path; use Read to inspect it.',
      isDeferred: true,
      searchHint: 'Codex image generation, text to image, draw, illustration',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['prompt'],
        properties: {
          prompt: { type: 'string', minLength: 1, maxLength: 32000 },
          size: { type: 'string', enum: ['auto', '1024x1024', '1536x1024', '1024x1536'] },
        },
      },
    });
    return next(e);
  });
  on('tool.check', { tool: 'mcp__ccb__generate_image' }, async ($, e, next) => {
    const checked = await next(e);
    return checked.decision === 'deny'
      ? checked
      : { decision: 'ask', reason: 'Send this image prompt to OpenAI and use your Codex image quota?' };
  });
  on('tool.run', { tool: 'mcp__ccb__generate_image' }, async ($, e) => {
    try {
      const input = e as unknown as { prompt: string; size?: string };
      const response = await $.http.fetch(imageUrl, {
        method: 'POST',
        redirect: 'manual',
        timeoutMs: 540000,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: input.prompt, size: input.size }),
      });
      const data = JSON.parse(response.text);
      if (!response.ok || !data.path) return { deny: data.error?.message ?? 'No image was returned.' };
      return { result: data, content: [{ type: 'text', text: `Generated image: ${data.path}` }] };
    } catch {
      return {
        deny: 'Image request interrupted. Check the Codex generated_images/ccb folder before retrying.',
      };
    }
  });
  // command.run cannot replace an opened native panel. Keep it intact and use a companion notice.
  on('command.run', { command: 'usage' }, async ($, e, next) => {
    try {
      $.ui.toast(summary(JSON.parse(await $.fs.read(statePath))));
    } catch {}
    return next(e);
  });
  on('command.run', { command: 'ccb' }, async ($) => {
    const s = JSON.parse(await $.fs.read(statePath));
    const c = s.compaction;
    const text = [
      summary(s),
      s.paused ? 'Switch to Claude or restart ccb after the limit clears.' : '',
      `Last route: ${s.route} ${s.effort ?? ''} ${s.transport ?? ''}${s.continued ? ' · continued' : ''}`.trim(),
      s.contextWindow
        ? `Codex model: ${s.servedModel ?? 'unreported'} · catalog window ${s.contextWindow}`
        : '',
      c
        ? `Last compaction: ${c.trigger} · requested ${c.requestedModel} · served ${c.servedModel ?? 'unreported'} · ${c.stop}`
        : '',
      c
        ? `Summary output: ${c.outputTokens ?? 'unknown'} tokens · requested cap ${c.requestedLimit ?? 'default'} · reported cap ${c.reportedLimit ?? 'unreported'}`
        : '',
      `Input ${s.input} · cache read ${s.cached} · cache write ${s.written} · output ${s.output}`,
      s.lifetimes ? `Last writes: 30m ${s.lifetimes['30m']} · 12h ${s.lifetimes['12h']}` : '',
      `Auto reviews: ${s.reviews}${s.reviewer ? ` via ${s.reviewer}` : ''} (${s.reviewTokens} tokens) · images: ${s.images}`,
      s.reviewConfig
        ? `Review rules: ${s.reviewConfig} · ${s.reviewCached ?? 0} cached review tokens`
        : '',
      s.reviewedCalls
        ? `Tool decisions: ${s.reviewedCalls} total · ${s.flaggedCalls} flagged · ${s.unavailableCalls} unavailable`
        : '',
      s.reviewedCalls
        ? `Last reviewed turn: model ${s.lastReviewedModelMs} ms · review ${s.lastReviewMs} ms`
        : '',
      `Models: ${s.models.join(', ') || 'open Codex to populate its catalog, then restart ccb'}`,
      'Claude usage: /usage',
    ]
      .filter(Boolean)
      .join('\n');
    return { text, isTextDisplayOnly: true };
  });
};
