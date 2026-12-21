// Responses input_tokens includes reads and writes. Messages counts each separately.
export type CacheUsage = {
  input_tokens: number;
  output_tokens: number;
  input_tokens_details?: {
    cached_tokens?: number;
    cache_write_tokens?: number;
    cache_write_tokens_details?: { ttl_30m_tokens: number; ttl_12h_tokens: number };
  };
};

function count(n: number) {
  if (!Number.isSafeInteger(n) || n < 0) throw new Error('Invalid token count');
  return n;
}

export function mapUsage(usage: CacheUsage) {
  const details = usage.input_tokens_details;
  const split = details?.cache_write_tokens_details;
  const read = count(details?.cached_tokens ?? 0);
  const byLifetime = split && count(split.ttl_30m_tokens) + count(split.ttl_12h_tokens);
  const write = count(details?.cache_write_tokens ?? byLifetime ?? 0);
  if (byLifetime !== undefined && byLifetime !== write) throw new Error('Inconsistent cache writes');
  const fresh = count(usage.input_tokens) - read - write;
  if (fresh < 0) throw new Error('Overlapping input counts');
  return {
    messages: {
      input_tokens: fresh,
      output_tokens: count(usage.output_tokens),
      cache_read_input_tokens: details?.cached_tokens ?? null,
      cache_creation_input_tokens: details?.cache_write_tokens ?? byLifetime ?? null,
      // No honest way to represent OpenAI's lifetimes inside 5m and 1h buckets.
      cache_creation: null,
    },
    openaiWrites: split ? { '30m': split.ttl_30m_tokens, '12h': split.ttl_12h_tokens } : null,
  };
}

// Input entries are canonical, lossless serialized Responses items. The scope must
// include grant, agent lineage and history epoch. Settings include model and tools.
export type RequestState = {
  scope: string;
  connection: string;
  settings: string;
  items: readonly string[];
};
export type Confirmed = RequestState & { responseId: string; output: readonly string[] };

// For an idle, exclusively leased WebSocket only. HTTP always uses full history.
export function continuation(previous: Confirmed | undefined, next: RequestState) {
  if (
    !previous?.responseId ||
    !next.connection ||
    !next.scope ||
    !next.settings ||
    previous.scope !== next.scope ||
    previous.connection !== next.connection ||
    previous.settings !== next.settings
  )
    return undefined;
  const offset = previous.items.length + previous.output.length;
  if (next.items.length <= offset) return undefined;
  for (let i = 0; i < offset; i++) {
    const expected =
      i < previous.items.length ? previous.items[i] : previous.output[i - previous.items.length];
    if (expected !== next.items[i]) return undefined;
  }
  return { previous_response_id: previous.responseId, offset };
}
