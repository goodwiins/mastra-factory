/**
 * Starts a whole factory with `start.sh`, on ports and a data folder of its own, and looks at it from outside: the
 * page, the sign-up, what a stranger gets, and that it stops. Then it builds with `build.sh` and starts the build.
 *
 * It starts in this folder, so it refuses one that already holds a factory's data. The account is made only on a
 * test machine (`CI`), because a factory with an account goes on to the owner's real project folders.
 *
 * Usage: node start-check.js   (from the folder with `start.sh`)
 */
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, realpathSync, statSync } from 'node:fs';
import net, { type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

if (existsSync('.data')) {
  console.error('This folder holds the data of a factory. Run this check in another copy of the project, such as a worktree.');
  process.exit(2);
}
let bad = 0;
const ok = (name: string, good: unknown, detail: unknown = '') => {
  if (!good) bad++;
  console.log(good ? 'PASS' : 'FAIL', name, good ? '' : JSON.stringify(detail)?.slice(0, 1500));
};
const sleep = (ms: number) => new Promise<void>(done => setTimeout(done, ms));
const T = realpathSync(mkdtempSync(join(tmpdir(), 'start-check-'))), data = join(T, 'data');
const free = async () => {
  const spare = net.createServer().listen(0, '127.0.0.1');
  await once(spare, 'listening');
  const { port } = spare.address() as AddressInfo;
  spare.close();
  await once(spare, 'close');
  return port;
};
const port = await free(), bridge = await free(), here = `http://localhost:${port}`;
const env = { PATH: process.env.PATH, HOME: process.env.HOME, CLAUDE_PORT: String(bridge), MADE_UP_KEY: 'must not reach the server' };

type Answer = { status: number; type: string; text: string; cookie: string };
/** What one request gets. Status 0 means that nothing answered. */
async function get(url: string, { cookie = '', body }: { cookie?: string; body?: object } = {}): Promise<Answer> {
  try {
    const response = await fetch(url, {
      method: body ? 'POST' : 'GET', redirect: 'manual', signal: AbortSignal.timeout(10_000), body: body && JSON.stringify(body),
      headers: { accept: 'text/html,application/json', origin: here, ...(cookie ? { cookie } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
    });
    return { status: response.status, type: response.headers.get('content-type') ?? '', text: await response.text(), cookie: response.headers.getSetCookie().map(one => one.split(';')[0]).join('; ') };
  } catch {
    return { status: 0, type: '', text: '', cookie: '' };
  }
}
const listens = (one: number) => spawnSync('/usr/sbin/lsof', ['-nP', `-iTCP:${one}`, '-sTCP:LISTEN', '-Fn'], { encoding: 'utf8' }).stdout.split('\n').filter(line => line.startsWith('n')).map(line => line.slice(1));

/** Starts it and waits until it answers. The first start in watch mode, and a build, can take minutes on a slow Mac. */
async function start(mode: 'dev' | 'built') {
  const began = Date.now();
  const child = spawn('/bin/bash', ['start.sh', data, String(port), mode], { env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const said = { text: '' };
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', part => (said.text += part));
  const kill = (signal: NodeJS.Signals) => {
    try {
      process.kill(-child.pid!, signal);
    } catch {
      // It has ended.
    }
  };
  process.on('exit', () => kill('SIGKILL'));
  let up = false;
  while (!up && child.exitCode === null && Date.now() - began < 5 * 60_000) {
    up = (await get(`${here}/health`)).status === 200 && (await get(`http://127.0.0.1:${bridge}/v1/models`)).status === 401;
    if (!up) await sleep(500);
  }
  ok(`${mode}: it starts and answers (${Math.round((Date.now() - began) / 1000)} s)`, up, said.text.slice(-1500));
  const stop = async () => {
    kill('SIGTERM');
    for (const end = Date.now() + 30_000; Date.now() < end && (listens(port).length || listens(bridge).length); ) await sleep(200);
    ok(`${mode}: it stops when asked, and leaves its ports`, !listens(port).length && !listens(bridge).length, said.text.slice(-800));
    kill('SIGKILL');
  };
  return { up, said, stop };
}
const finish = () => {
  console.log(bad ? `${bad} FAILED` : 'All passed.');
  process.exit(bad ? 1 : 0);
};

/** The same for both ways to start it. */
async function look(mode: string) {
  const page = await get(`${here}/signin`);
  ok(`${mode}: the sign-in page opens`, page.status === 200 && page.type.startsWith('text/html') && /<script/.test(page.text), page);
  const script = /<script[^>]+src="([^"]+)"/.exec(page.text)?.[1];
  const code = script ? await get(new URL(script, here).href) : undefined;
  ok(`${mode}: and its program loads`, code?.status === 200 && /javascript/.test(code.type), { script, status: code?.status, type: code?.type });
  const front = await get(`${here}/`);
  ok(`${mode}: a stranger is sent to it`, front.status === 302, front);
  const closed = await Promise.all(['/api/agents', '/api/system/packages', '/web/factory/projects'].map(async path => [path, (await get(here + path)).status]));
  ok(`${mode}: and gets nothing else`, closed.every(([, status]) => status === 401), closed);
  ok(`${mode}: both ports are open on this Mac only`, [port, bridge].every(one => listens(one).length && listens(one).every(name => name === `127.0.0.1:${one}`)), [listens(port), listens(bridge)]);
}

const first = await start('dev');
if (!first.up) finish();
await look('dev');
ok('only you can open the data folder and its keys', (statSync(data).mode & 0o077) === 0 && (statSync(join(data, 'secrets')).mode & 0o077) === 0);
ok('it has three keys of its own', readFileSync(join(data, 'secrets'), 'utf8').trim().split('\n').map(line => line.split('=')[0]).join() === 'SESSION_SECRET,STATE_SECRET,ENCRYPTION_KEY');
const listeners = spawnSync('/usr/sbin/lsof', ['-t', `-iTCP:${port}`, '-sTCP:LISTEN'], { encoding: 'utf8' });
const pids = [...new Set(listeners.stdout.trim().split(/\s+/).filter(pid => /^\d+$/.test(pid)))];
const snapshots = pids.map(pid => spawnSync('/bin/ps', ['-Eww', '-p', pid, '-o', 'command='], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 }));
const inspected = listeners.status === 0 && pids.length > 0 && snapshots.every(result => !result.error && result.status === 0);
const server = snapshots.flatMap(result => result.stdout.split('\n')).filter(line => line.includes(`FACTORY_DATA=${data}`));
ok('the server environment can be inspected', inspected, snapshots.map(result => ({ status: result.status, error: result.error?.message })));
ok("and none of the caller's", inspected && server.length > 0 && !server.some(line => line.includes('MADE_UP_KEY')), server.length);
const second = spawnSync('/bin/bash', ['start.sh', data, String(await free())], { env, encoding: 'utf8' });
ok('a second one on the same data does not start', second.status === 1 && /is in use by process/.test(second.stderr), second);
const idle = spawnSync('/bin/bash', ['idle.sh', data], { env, encoding: 'utf8' });
ok('idle.sh hears from it that nothing works', idle.status === 0 && /A restart loses nothing/.test(idle.stdout), idle.stdout);
const backup = spawnSync('/bin/bash', ['backup.sh', data], { env, encoding: 'utf8' });
ok('backup.sh sees that it runs', backup.status === 1 && /The factory runs on/.test(backup.stdout), backup.stdout);

const open = JSON.parse((await get(`${here}/auth/me`)).text || '{}') as { authenticated?: boolean; signUpDisabled?: boolean };
ok('the first start offers a sign-up', open.authenticated === false && !open.signUpDisabled, open);
const owner = { email: 'owner@made-up.example', password: `Made-up-${process.pid}-${Date.now()}`, name: 'Owner' };
const account = Boolean(process.env.CI);
if (account) {
  const made = await get(`${here}/auth/api/sign-up/email`, { body: owner });
  const me = await get(`${here}/auth/me`, { cookie: made.cookie });
  ok('the owner can make an account, and is signed in', made.status === 200 && JSON.parse(me.text || '{}').authenticated === true, { status: made.status, text: made.text.slice(0, 200), me: me.text.slice(0, 200) });
  ok('and then gets in', (await get(`${here}/web/factory/projects`, { cookie: made.cookie })).status === 200);
} else console.log('SKIP the account: this is not a test machine');
await first.stop();

const built = spawnSync('/bin/bash', ['build.sh'], { env, encoding: 'utf8' });
ok('build.sh builds', built.status === 0 && /Built dist\//.test(built.stdout), (built.stdout + built.stderr).slice(-1500));
if (built.status === 0) {
  const later = await start('built');
  if (later.up) {
    await look('built');
    if (account) {
      const stranger = await get(`${here}/auth/api/sign-up/email`, { body: { ...owner, email: 'guest@made-up.example' } });
      ok('from the second start on, nobody else can make an account', stranger.status >= 400 && !stranger.cookie && JSON.parse((await get(`${here}/auth/me`)).text).signUpDisabled === true, { status: stranger.status, text: stranger.text.slice(0, 200) });
      const back = await get(`${here}/auth/api/sign-in/email`, { body: owner });
      ok('the owner still gets in', back.status === 200 && (await get(`${here}/web/factory/projects`, { cookie: back.cookie })).status === 200, { status: back.status });
      ok('and nobody with a wrong password', (await get(`${here}/auth/api/sign-in/email`, { body: { ...owner, password: 'wrong-password' } })).status === 401);
    }
  }
  await later.stop();
}
finish();
