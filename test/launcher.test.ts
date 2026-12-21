import { test, expect } from 'bun:test';
import { mkdtempSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { tmpdir } from 'node:os';

const exe = process.platform === 'win32' ? '.exe' : '';
const bin = join(import.meta.dir, '../dist/ccb' + exe);

test('compiled launcher scopes args, mod, gateway and exit code to one child', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ccb-test-'));
  try {
    const mock = join(dir, 'claude.ts');
    writeFileSync(
      mock,
      `
      import {join} from 'node:path';
      const [flag, folder, ...args] = process.argv.slice(2);
      if (process.env.CLAUDE_CODE_GATEWAY_HINT_HEADERS !== '1') throw Error('Missing gateway hints');
      if (flag !== '--plugin-dir') throw Error('Missing mod');
      for (const name of ['hooks/register.ts', '.claude-plugin/plugin.json', '../state.json']) {
        if (!await Bun.file(join(folder,name)).exists()) throw Error(name);
      }
      if ((await Bun.file(join(folder,'hooks/register.ts')).text()).includes('__CCB_')) throw Error('Template');
      console.log(JSON.stringify({url:process.env.ANTHROPIC_BASE_URL,folder,args}));
      process.exitCode = 31;
    `,
    );
    const build = Bun.spawn(
      ['bun', 'build', '--compile', mock, '--outfile', join(dir, 'claude' + exe)],
      { stderr: 'inherit' },
    );
    expect(await build.exited).toBe(0);
    const env = {
      ...process.env,
      CODEX_HOME: dir,
      PATH: dir + delimiter + process.env.PATH,
      ANTHROPIC_BASE_URL: 'http://old.invalid',
    };
    delete env.CLAUDE_CODE_GATEWAY_HINT_HEADERS;
    const args = ['-p', 'this is one arg', '--model', 'gpt-local', '--', '--settings'];
    const proc = Bun.spawn([bin, ...args], { env, stdout: 'pipe', stderr: 'inherit' });
    const output = await new Response(proc.stdout).text();
    expect(await proc.exited).toBe(31);
    const { url, folder, args: got } = JSON.parse(output);
    expect(got).toEqual(args);
    expect(url.startsWith('http://127.0.0.1:')).toBe(true);
    expect(existsSync(folder)).toBe(false);
    expect(env.ANTHROPIC_BASE_URL).toBe('http://old.invalid');
    expect(
      await fetch(url + '/v1/models').then(
        () => false,
        () => true,
      ),
    ).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}, 30000);
