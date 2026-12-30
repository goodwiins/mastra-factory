/** Checks the read-only GitHub connection and its setup page. GitHub is a made-up server on this Mac. */
import { spawn } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ReadOnlyGithub } from './mastra/github-app.js';

let bad = 0;
const ok = (name: string, good: unknown, detail: unknown = '') => {
  if (!good) bad++;
  console.log(good ? 'PASS' : 'FAIL', name, good ? '' : JSON.stringify(detail));
};
const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs1', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });

// The connection.
const sent: string[] = [];
const real = globalThis.fetch;
globalThis.fetch = (async (input: any) => { sent.push(String(input?.url ?? input)); throw new Error('no network in this check'); }) as typeof fetch;
const github: any = new ReadOnlyGithub({ appId: '1', slug: 's', clientId: 'c', clientSecret: 'x', privateKey: privateKey.trim().replace(/\n/g, '\\n') });
const reads = /^(initialize|register|get|list|isFactoryAuthor$)/;
const connection = { type: 'app-installation', installationId: 1 };
for (const name of Object.keys(github.versionControl).filter(name => !reads.test(name))) {
  const said = await Promise.resolve().then(() => github.versionControl[name]({ connection, sourceId: 'a/b', pullRequestId: '1', title: 't', body: 'b' })).then(() => 'did it', (error: Error) => error.message);
  ok(`${name} is refused`, /only reads/.test(said), said);
}
for (const act of [() => github.intake.createComment({}), () => github.intake.updateIssue({}), () => github.addIssueLabels(1, 'a/b', 1, ['x']), () => github.removeIssueLabel(1, 'a/b', 1, 'x'), () => github.upsertFactoryTriageComment({})]) {
  const said = await act().then(() => 'did it', (error: Error) => error.message);
  ok(`${String(act).slice(6, 60)} is refused`, /only reads/.test(said), said);
}
const access = await github.versionControl.getRepositoryAccess({}).then(() => 'gave it', (error: Error) => error.message);
ok('a session gets no GitHub token', /This Mac/.test(access), access);
ok('agents get no tools', Object.keys(github.sessionTools({})).length === 0);
ok('nothing was sent', sent.length === 0, sent);
globalThis.fetch = real;

// The setup page.
const made = { id: 7, slug: 'made-up', client_id: 'Iv1.x', client_secret: 'secret-value', pem: privateKey };
let answer: object = made, asked = '';
const hub = createServer((request, response) => { asked = `${request.method} ${request.url}`; response.writeHead(201, { 'content-type': 'application/json' }).end(JSON.stringify(answer)); });
await new Promise<void>(done => hub.listen(0, '127.0.0.1', done));
const api = `http://127.0.0.1:${(hub.address() as any).port}`;
const setup = async (act: (here: string, state: string) => Promise<unknown>) => {
  const spare = createServer().listen(0, '127.0.0.1');
  await once(spare, 'listening');
  const { port } = spare.address() as any;
  await new Promise(done => spare.close(done));
  const data = mkdtempSync(join(tmpdir(), 'connect-check-'));
  const child = spawn(process.execPath, ['connect-github.mjs', data], { env: { PATH: process.env.PATH, GITHUB_API: api, CONNECT_PORT: String(port) } });
  let words = '';
  child.stdout.on('data', chunk => (words += chunk)); child.stderr.on('data', chunk => (words += chunk));
  while (!words.includes('Open ') && child.exitCode === null) await new Promise(done => setTimeout(done, 50));
  const here = `http://127.0.0.1:${port}`, form = await (await fetch(here)).text();
  await act(here, /state=([0-9a-f]+)/.exec(form)![1]!);
  await new Promise(done => setTimeout(done, 700));
  child.kill();
  return { file: join(data, 'github'), words, form };
};
const wrong = await setup(here => fetch(`${here}/created?code=abcdefgh1234&state=wrong`));
ok('an answer nobody asked for saves nothing', !existsSync(wrong.file) && asked === '', asked);
const manifest = JSON.parse(/name="manifest" value="([^"]*)"/.exec(wrong.form)![1]!.replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n))));
ok('the app is private and only reads', manifest.public === false && Object.values(manifest.default_permissions).every(level => level === 'read'), manifest);
ok('GitHub sends nothing to this Mac', manifest.hook_attributes.active === false);
const good = await setup((here, state) => fetch(`${here}/created?code=abcdefgh1234&state=${state}`));
const lines = existsSync(good.file) ? readFileSync(good.file, 'utf8').trim().split('\n') : [];
ok('the code is exchanged once', asked === 'POST /app-manifests/abcdefgh1234/conversions', asked);
ok('five values are saved, one a line', lines.length === 5 && lines.every(line => /^GITHUB_APP_[A-Z_]+=./.test(line)), lines.length);
ok('only you can read the file', lines.length && (statSync(good.file).mode & 0o777) === 0o600);
ok('no key is shown', !/secret-value|PRIVATE KEY/.test(good.words), 'a key was printed');
const values = Object.fromEntries(lines.map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
ok('the saved values make a working connection', new ReadOnlyGithub({ appId: values.GITHUB_APP_ID!, slug: values.GITHUB_APP_SLUG!, clientId: values.GITHUB_APP_CLIENT_ID!, clientSecret: values.GITHUB_APP_CLIENT_SECRET!, privateKey: values.GITHUB_APP_PRIVATE_KEY! }).slug === 'made-up');
answer = { id: 7 };
const short = await setup((here, state) => fetch(`${here}/created?code=abcdefgh1234&state=${state}`));
ok('an incomplete answer saves nothing', !existsSync(short.file) && /left out/.test(short.words), short.words);
hub.close();
console.log(bad ? `${bad} FAILED` : 'All passed.');
process.exit(bad ? 1 : 0);
