import { expect, test } from 'bun:test';
import { launchWindow, resolveEffort } from './mapping';

const astra = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'];
for (const effort of astra.slice(0, 5)) {
  test(`preserves ${effort} without changing delegation`, () => {
    expect(resolveEffort(effort, astra)).toEqual({
      kind: 'mapped',
      requested: effort,
      effort,
      downgraded: false,
    });
  });
}

test('only downgrades, never invents a default or raises effort', () => {
  expect(resolveEffort('xhigh', ['max', 'high'])).toEqual({
    kind: 'mapped',
    requested: 'xhigh',
    effort: 'high',
    downgraded: true,
  });
  expect(resolveEffort('low', ['medium']).kind).toBe('unsupported');
  expect(resolveEffort(undefined, astra).kind).toBe('provider-default');
  for (const level of ['ultracode', 'persistent', 'ultra', 'unknown']) {
    expect(resolveEffort(level, astra).kind).toBe('unsupported');
  }
});

test('startup window follows the requested catalog entry and respects argument boundaries', () => {
  const models = [
    { slug: 'small', context_window: 272000 },
    { slug: 'large', context_window: 500000 },
  ];
  expect(launchWindow(models, ['--model', 'large'])).toBe(500000);
  expect(launchWindow(models, ['--model=large'], 'small')).toBe(500000);
  expect(launchWindow(models, [], 'large')).toBe(500000);
  expect(launchWindow(models, ['--resume', '--', '--model=large'])).toBe(272000);
  expect(launchWindow([], [])).toBeUndefined();
});
