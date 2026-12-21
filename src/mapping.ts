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
