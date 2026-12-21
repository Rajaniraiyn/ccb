import { version } from '../package.json';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { hash, Problem, type Model } from './protocol';

export type Login = { token: string; account: string; fingerprint: string };
export function codexHeaders(login: Login) {
  return {
    Authorization: `Bearer ${login.token}`,
    'ChatGPT-Account-Id': login.account,
    'User-Agent': `ccb/${version}`,
    originator: 'ccb',
  };
}
export function codexHome() {
  if (process.env.CODEX_HOME) return process.env.CODEX_HOME;
  if (Bun.which('omarchy-agent-account-home')) {
    const result = Bun.spawnSync(['omarchy-agent-account-home', 'codex'], { stderr: 'ignore' });
    const dir = result.stdout.toString().trim();
    if (result.success && dir.startsWith('/')) return dir;
  }
  return join(homedir(), '.codex');
}
export async function models(
  home: string,
): Promise<{ catalog: Model[]; reviewer?: Model; clientVersion?: string }> {
  try {
    const data = await Bun.file(join(home, 'models_cache.json')).json();
    // Only this purpose-specific entry is eligible outside the chat picker.
    const reviewer = data.models.find(
      (m: Model & { supported_in_api?: boolean }) =>
        m.slug === 'codex-auto-review' && m.supported_in_api === true,
    );
    const catalog = data.models
      .filter(
        (m: any) =>
          m.visibility === 'list' &&
          m.supported_in_api !== false &&
          /^[a-z0-9][-a-zA-Z0-9._]{0,100}$/.test(m.slug) &&
          !['codex-auto-review', 'gpt-reserve'].includes(m.slug),
      )
      .map(
        ({
          slug,
          display_name,
          context_window,
          max_context_window,
          use_responses_lite,
          supported_reasoning_levels,
          input_modalities,
          supports_search_tool,
        }: Model) => ({
          slug,
          display_name,
          context_window: context_window ?? max_context_window,
          use_responses_lite,
          supported_reasoning_levels,
          input_modalities,
          supports_search_tool,
        }),
      );
    const clientVersion = /^\d+\.\d+\.\d+$/.test(data.client_version) ? data.client_version : undefined;
    return { catalog, reviewer, clientVersion };
  } catch {
    return { catalog: [] };
  }
}

// Use the CLI's own credential manager for keyring-backed and expired logins.
// Stdio only; never start the persistent daemon or pass credentials in argv.
async function sessionToken(home: string, refresh: boolean) {
  const proc = Bun.spawn(['codex', 'app-server', '--listen', 'stdio://'], {
    cwd: home,
    env: { ...process.env, CODEX_HOME: home },
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'ignore',
  });
  const timer = setTimeout(() => proc.kill(), 15000);
  const send = (data: unknown) => {
    proc.stdin.write(JSON.stringify(data) + '\n');
    proc.stdin.flush();
  };
  try {
    send({
      id: 1,
      method: 'initialize',
      params: { clientInfo: { name: 'ccb', title: 'CCB', version } },
    });
    let rest = '';
    const decoder = new TextDecoder();
    for await (const chunk of proc.stdout) {
      rest += decoder.decode(chunk, { stream: true });
      const lines = rest.split('\n');
      rest = lines.pop()!;
      for (const line of lines) {
        const msg = JSON.parse(line);
        if (msg.id === 1 && msg.result) {
          send({ method: 'initialized' });
          send({
            id: 2,
            method: 'getAuthStatus',
            params: { includeToken: true, refreshToken: refresh },
          });
        } else if (msg.id === 2) {
          if (msg.result?.authMethod === 'chatgpt') return msg.result.authToken;
          return undefined;
        }
      }
    }
  } finally {
    clearTimeout(timer);
    proc.stdin.end();
    proc.kill();
  }
}

export function accountReader(home: string) {
  let pinned: string | undefined;
  let pending: Promise<Login> | undefined;
  async function load(): Promise<Login> {
    let data: any;
    try {
      data = await Bun.file(join(home, 'auth.json')).json();
    } catch {}
    try {
      if (data?.auth_mode && data.auth_mode !== 'chatgpt') throw new Error();
      let token = data?.tokens?.access_token;
      let account = data?.tokens?.account_id;
      const claims = (t: string) => JSON.parse(Buffer.from(t.split('.')[1], 'base64url').toString());
      if (!token || (token.split('.').length === 3 && claims(token).exp < Date.now() / 1000 + 30)) {
        token = await sessionToken(home, !!token);
        account = claims(token)['https://api.openai.com/auth']?.chatgpt_account_id;
      }
      if (!token || typeof account !== 'string' || !account) throw new Error();
      if (pinned && pinned !== account)
        throw new Problem('Codex account changed. Restart ccb.', 401, 'authentication_error');
      pinned = account;
      return { token, account, fingerprint: hash(token) };
    } catch (err) {
      if (err instanceof Problem) throw err;
      throw new Problem(
        'No usable ChatGPT login. Run codex login, then start ccb again.',
        401,
        'authentication_error',
      );
    }
  }
  return () =>
    (pending ??= load().finally(() => {
      pending = undefined;
    }));
}
