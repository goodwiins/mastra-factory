/**
 * Creates your private, read-only GitHub App and saves its keys for start.sh. Run it on this Mac, once.
 * Usage: node connect-github.mjs [data folder]
 * You press the button on GitHub yourself. The keys go from GitHub to the data folder and are never shown.
 */
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const data = process.argv[2] ?? join(dirname(fileURLToPath(import.meta.url)), '.data');
const file = join(data, 'github');
// A test gives its own GitHub, port and browser.
const site = process.env.GITHUB_SITE ?? 'https://github.com';
const api = process.env.GITHUB_API ?? 'https://api.github.com';
const port = Number(process.env.CONNECT_PORT ?? 4117);
const factory = 'http://localhost:4111';
if (existsSync(file)) {
  console.log(`${file} already exists. Nothing was changed.`);
  process.exit(1);
}
const state = randomBytes(24).toString('hex');
const here = `http://127.0.0.1:${port}`;
const manifest = {
  name: `Mastra Factory ${randomBytes(3).toString('hex')}`,
  url: factory,
  redirect_url: `${here}/created`,
  callback_urls: [`${factory}/auth/github/callback`],
  setup_url: `${factory}/auth/github/callback`,
  public: false,
  // GitHub cannot reach this Mac, so the factory asks GitHub every few minutes instead.
  hook_attributes: { url: 'https://example.com/unused', active: false },
  default_permissions: { metadata: 'read', issues: 'read', pull_requests: 'read' },
  default_events: [],
};
const escape = text => text.replace(/[&<>"]/g, c => `&#${c.charCodeAt(0)};`);
const page = body => `<!doctype html><meta charset="utf-8"><title>Connect GitHub</title><body style="font:18px system-ui;max-width:34em;margin:4em auto">${body}`;
const form = page(`<h1>Connect GitHub</h1><p>This creates a private GitHub App on your account. It can read issues and pull requests. It cannot change anything.</p>
<form method="post" action="${site}/settings/apps/new?state=${state}"><input type="hidden" name="manifest" value="${escape(JSON.stringify(manifest))}"><button style="font:inherit;padding:.5em 1em">Continue on GitHub</button></form>`);

const server = createServer(async (request, response) => {
  const url = new URL(request.url, here);
  const say = (status, text) => response.writeHead(status, { 'content-type': 'text/html; charset=utf-8' }).end(text);
  if (request.headers.host !== `127.0.0.1:${port}`) return say(403, 'No.');
  if (url.pathname === '/') return say(200, form);
  if (url.pathname !== '/created') return say(404, 'Not here.');
  const code = url.searchParams.get('code') ?? '';
  if (url.searchParams.get('state') !== state || !/^[A-Za-z0-9_-]{8,200}$/.test(code)) return say(400, page('<p>This did not come from your request. Nothing was saved.</p>'));
  try {
    const answer = await fetch(`${api}/app-manifests/${code}/conversions`, { method: 'POST', headers: { accept: 'application/vnd.github+json', 'user-agent': 'factory-setup' } });
    if (!answer.ok) throw new Error(`GitHub answered ${answer.status}.`);
    const app = await answer.json();
    const values = {
      GITHUB_APP_ID: app.id, GITHUB_APP_SLUG: app.slug, GITHUB_APP_CLIENT_ID: app.client_id, GITHUB_APP_CLIENT_SECRET: app.client_secret,
      GITHUB_APP_PRIVATE_KEY: app.pem?.trim().replace(/\r?\n/g, '\\n'),
    };
    const missing = Object.keys(values).filter(name => !values[name] || /[\r\n]/.test(String(values[name])));
    if (missing.length) throw new Error(`GitHub left out ${missing.join(', ')}.`);
    writeFileSync(file, Object.entries(values).map(([name, value]) => `${name}=${value}\n`).join(''), { mode: 0o600, flag: 'wx' });
    say(200, page('<h1>Saved</h1><p>You can close this page. Restart the factory to use it.</p>'));
    console.log('Saved. Restart the factory to use it.');
    server.close();
    setTimeout(() => process.exit(0), 500);
  } catch (error) {
    say(502, page(`<p>${escape(error.message)} Nothing was saved. Delete the new app on GitHub, then run this again.</p>`));
    console.error(`${error.message} Nothing was saved.`);
    setTimeout(() => process.exit(1), 500);
  }
});
server.listen(port, '127.0.0.1', () => {
  console.log(`Open ${here}/ on this Mac if your browser does not.`);
  if (!process.env.CONNECT_PORT) execFile('/usr/bin/open', [`${here}/`]);
});
setTimeout(() => { console.log('Nobody answered for an hour. Nothing was saved.'); process.exit(1); }, 3_600_000).unref();
