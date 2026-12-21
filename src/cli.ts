import { defaultEffort } from './mapping';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { launchGateway } from './gateway';
import { codexHome } from './account';
import manifest from '../mod/.claude-plugin/plugin.json' with { type: 'text' };
import hooks from '../mod/hooks/hooks.json' with { type: 'text' };
import register from '../mod/hooks/register.ts' with { type: 'text' };

async function main(args: string[]) {
  const claude = Bun.which('claude');
  if (!claude) throw new Error('claude not found on PATH');
  const dir = mkdtempSync(join(tmpdir(), 'ccb-'));
  let gateway: Awaited<ReturnType<typeof launchGateway>> | undefined;
  try {
    const mod = join(dir, 'mod');
    mkdirSync(join(mod, '.claude-plugin'), { recursive: true });
    mkdirSync(join(mod, 'hooks'));
    writeFileSync(join(mod, '.claude-plugin/plugin.json'), manifest);
    writeFileSync(join(mod, 'hooks/hooks.json'), hooks);
    const env = { ...process.env };
    gateway = await launchGateway(codexHome(), dir);
    const bundle = register
      .replace("'__CCB_IMAGE_URL__'", () => JSON.stringify(gateway!.imageUrl))
      .replace("'__CCB_STATE_FILE__'", () => JSON.stringify(join(dir, 'state.json')));
    writeFileSync(join(mod, 'hooks/register.ts'), bundle, { mode: 0o600 });
    env.ANTHROPIC_BASE_URL = gateway.url;
    // Let Claude identify compaction and agent traffic without parsing its prompts.
    env.CLAUDE_CODE_GATEWAY_HINT_HEADERS ??= '1';
    const options = gateway.catalog.map((m) => ({
      model: m.slug,
      label: m.display_name,
      description: defaultEffort(m)
        ? 'Codex · ChatGPT plan · medium by default'
        : 'Codex · ChatGPT plan',
    }));
    const flags = ['--plugin-dir', mod];
    if (options.length && !args.some((a) => a === '--settings' || a.startsWith('--settings='))) {
      flags.push(
        '--settings',
        JSON.stringify({ modelPicker: { options, replaceBuiltInOptions: false } }),
      );
    }
    // Claude applies this only to unrecognized models when normal compaction is on.
    const windows = gateway.catalog
      .map((m) => m.context_window)
      .filter((n) => Number.isSafeInteger(n) && n > 0);
    if (windows.length && !env.DISABLE_COMPACT)
      env.CLAUDE_CODE_MAX_CONTEXT_TOKENS ??= String(Math.min(...windows));
    env.NO_PROXY = env.no_proxy = [env.NO_PROXY, env.no_proxy, '127.0.0.1', 'localhost']
      .filter(Boolean)
      .join(',');
    const child = Bun.spawn([claude, ...flags, ...args], {
      env,
      stdin: 'inherit',
      stdout: 'inherit',
      stderr: 'inherit',
    });
    // Interactive Ctrl-C is delivered to the foreground process group; don't kill the launcher.
    process.on('SIGINT', () => {
      if (!process.stdin.isTTY) child.kill('SIGINT');
    });
    process.on('SIGTERM', () => child.kill('SIGTERM'));
    process.on('SIGHUP', () => child.kill('SIGHUP'));
    return await child.exited;
  } finally {
    await gateway?.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
try {
  process.exitCode = await main(process.argv.slice(2));
} catch (err) {
  console.error('ccb:', err instanceof Error ? err.message : 'failed to start Claude');
  process.exitCode = 1;
}
