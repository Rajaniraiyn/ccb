// Model-facing compatibility helpers. Nothing here executes a tool.
const levels = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type Effort = (typeof levels)[number];

type EffortCatalog = { supported_reasoning_levels?: { effort: string }[] };

export function modelEfforts(model: EffortCatalog) {
  return model.supported_reasoning_levels
    ?.map((l) => l.effort)
    .filter((e): e is Effort => levels.some((level) => level === e));
}

export function defaultEffort(model: EffortCatalog) {
  return modelEfforts(model)?.includes('medium') ? 'medium' : undefined;
}

// `requested` is the effective, policy-capped value from Claude Code, not a raw env setting.
export function resolveEffort(requested: string | undefined, supported: readonly string[]) {
  if (requested === undefined) return { kind: 'provider-default' } as const;
  const index = levels.findIndex((level) => level === requested);
  if (index < 0) return { kind: 'unsupported', requested } as const;
  for (let i = index; i >= 0; i--) {
    const effort = levels[i]!;
    if (supported.includes(effort)) {
      return { kind: 'mapped', requested, effort, downgraded: requested !== effort } as const;
    }
  }
  return { kind: 'unsupported', requested } as const;
}

// Claude takes a single window for unknown model IDs at process startup.
// Use the selected model when known. A saved picker selection isn't in argv.
export function launchWindow(
  catalog: { slug: string; context_window: number }[],
  args: string[],
  envModel?: string,
) {
  let model = envModel;
  for (let i = 0; i < args.length && args[i] !== '--'; i++) {
    if (args[i] === '--model') model = args[++i];
    else if (args[i].startsWith('--model=')) model = args[i].slice('--model='.length);
  }
  const valid = catalog.filter((m) => Number.isSafeInteger(m.context_window) && m.context_window > 0);
  const selected = valid.find((m) => m.slug === model);
  return (
    selected?.context_window ??
    (valid.length ? Math.min(...valid.map((m) => m.context_window)) : undefined)
  );
}
