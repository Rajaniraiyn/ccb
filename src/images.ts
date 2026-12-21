import { mkdirSync, writeFile } from 'node:fs';
import { join } from 'node:path';
import { codexHeaders, type Login } from './account';
import { Problem, type Json } from './protocol';

const sizes = ['auto', '1024x1024', '1536x1024', '1024x1536'];
const maxBytes = 32 * 1024 * 1024;
const limit = Math.ceil(maxBytes / 3) * 4 + 1024 * 1024;

// The image tool has no arbitrary URL, input file, output path or shell command.
export async function generateImage(
  home: string,
  login: () => Promise<Login>,
  input: Json,
  signal: AbortSignal,
  endpoint = 'https://chatgpt.com/backend-api/codex/images/generations',
) {
  if (
    !input ||
    typeof input.prompt !== 'string' ||
    !input.prompt.trim() ||
    input.prompt.length > 32000 ||
    (input.size !== undefined && !sizes.includes(input.size)) ||
    Object.keys(input).some((k) => k !== 'prompt' && k !== 'size')
  )
    throw new Problem('Expected an image prompt and optional supported size.');
  const auth = await login();
  const response = await fetch(endpoint, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(510000)]),
    headers: {
      ...codexHeaders(auth),
      'content-type': 'application/json',
      'x-codex-image-turn-id': crypto.randomUUID(),
    },
    body: JSON.stringify({
      model: 'gpt-image-2',
      prompt: input.prompt,
      n: 1,
      quality: 'auto',
      background: 'auto',
      size: input.size ?? 'auto',
    }),
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Problem(
      `Codex image generation unavailable (HTTP ${response.status}). No alternate billing route used.`,
      502,
      'api_error',
    );
  }
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.length;
    if (bytes > limit) throw new Problem('Codex image exceeds the size limit.', 502, 'api_error');
    chunks.push(chunk);
  }
  const data = JSON.parse(Buffer.concat(chunks).toString()).data?.[0]?.b64_json;
  if (typeof data !== 'string') throw new Problem('Missing Codex image.', 502, 'api_error');
  const buf = Buffer.from(data, 'base64');
  const ext =
    buf.subarray(0, 8).toString('hex') === '89504e470d0a1a0a'
      ? 'png'
      : buf.subarray(0, 3).toString('hex') === 'ffd8ff'
        ? 'jpg'
        : buf.subarray(0, 4).toString() === 'RIFF' && buf.subarray(8, 12).toString() === 'WEBP'
          ? 'webp'
          : null;
  if (!ext || buf.length > maxBytes) throw new Problem('Invalid Codex image format.', 502, 'api_error');
  const dir = join(home, 'generated_images', 'ccb');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, crypto.randomUUID() + '.' + ext);
  signal.throwIfAborted();
  await new Promise<void>((resolve, reject) =>
    writeFile(path, buf, { flag: 'wx', mode: 0o600 }, (error) => (error ? reject(error) : resolve())),
  );
  return { path, bytes: buf.length };
}
