/**
 * One-time personal setup: signs in to Google in your browser and writes the resulting
 * refresh token to .env as GOOGLE_REFRESH_TOKEN (it is never printed).
 *
 *   npm run google:refresh-token
 *
 * Needs GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET in .env, and the OAuth client must allow
 * the redirect URI http://localhost:53682/callback ("Web application" clients: add it under
 * Authorized redirect URIs; "Desktop app" clients allow it already).
 */
import { createHash, randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { GOOGLE_SCOPES } from '../src/modules/integrations/oauth-providers.js';

const PORT = 53682;
const REDIRECT_URI = `http://localhost:${PORT}/callback`;
const ENV_FILE = '.env';

const clientId = process.env.GOOGLE_CLIENT_ID;
const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
if (!clientId || !clientSecret) {
  console.error('Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in .env first.');
  process.exit(1);
}

const state = randomBytes(16).toString('base64url');
const verifier = randomBytes(32).toString('base64url');
const challenge = createHash('sha256').update(verifier).digest('base64url');
const authUrl = new URL('https://accounts.google.com/o/oauth2/v2/auth');
for (const [k, v] of Object.entries({
  client_id: clientId,
  redirect_uri: REDIRECT_URI,
  response_type: 'code',
  scope: GOOGLE_SCOPES.join(' '),
  access_type: 'offline',
  prompt: 'consent',
  state,
  code_challenge: challenge,
  code_challenge_method: 'S256',
})) {
  authUrl.searchParams.set(k, v);
}

function saveToEnv(refreshToken: string): void {
  const line = `GOOGLE_REFRESH_TOKEN=${refreshToken}`;
  const text = readFileSync(ENV_FILE, 'utf8');
  const next = /^GOOGLE_REFRESH_TOKEN=.*$/m.test(text)
    ? text.replace(/^GOOGLE_REFRESH_TOKEN=.*$/m, line)
    : `${text.replace(/\s*$/, '')}\n${line}\n`;
  writeFileSync(ENV_FILE, next);
}

const server = createServer((req, res) => {
  const url = new URL(req.url ?? '/', REDIRECT_URI);
  if (url.pathname !== '/callback') {
    res.writeHead(404).end();
    return;
  }
  const finish = (status: number, message: string, exitCode: number) => {
    res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' }).end(message);
    console.log(message);
    server.close();
    process.exitCode = exitCode;
  };
  if (url.searchParams.get('state') !== state) return finish(400, 'State mismatch — try again.', 1);
  const code = url.searchParams.get('code');
  if (!code) return finish(400, `Google returned: ${url.searchParams.get('error')}`, 1);

  void (async () => {
    const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: REDIRECT_URI,
        client_id: clientId,
        client_secret: clientSecret,
        code_verifier: verifier,
      }).toString(),
    });
    const json = (await tokenRes.json().catch(() => ({}))) as {
      refresh_token?: string;
      error?: string;
      error_description?: string;
    };
    if (!tokenRes.ok || !json.refresh_token) {
      return finish(
        500,
        `Token exchange failed: ${json.error ?? tokenRes.status} ${json.error_description ?? ''}`,
        1,
      );
    }
    saveToEnv(json.refresh_token);
    finish(
      200,
      'Done. GOOGLE_REFRESH_TOKEN saved to .env — restart the server. You can close this tab.',
      0,
    );
  })().catch((err: unknown) => finish(500, `Error: ${String(err)}`, 1));
});

server.listen(PORT, () => {
  console.log(`Opening Google sign-in. If the browser does not open, visit:\n\n${authUrl}\n`);
  const [cmd, args] =
    process.platform === 'win32'
      ? ['rundll32', ['url.dll,FileProtocolHandler', authUrl.toString()]]
      : process.platform === 'darwin'
        ? ['open', [authUrl.toString()]]
        : ['xdg-open', [authUrl.toString()]];
  execFile(cmd, args, () => {});
});
