/**
 * Checks `backup.sh`, `cleanup.sh`, `idle.sh`, `merge.sh` and `always.sh` on made-up data folders. Copies of the
 * scripts run in a temporary folder, so that even a mistake in here cannot reach the real `.data`.
 *
 * The tables are made by Mastra itself. When an upgrade changes them, this shows it.
 *
 * Usage: node scripts-check.js   (from the folder with the scripts)
 */
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, cpSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { SourceControlStorage } from '@mastra/factory/storage/domains/source-control/base';
import { WorkItemsStorage } from '@mastra/factory/storage/domains/work-items/base';
import { LibSQLFactoryStorage } from '@mastra/libsql';

const T = realpathSync(mkdtempSync(join(tmpdir(), 'scripts-check-')));
let bad = 0;
const ok = (name: string, good: unknown, detail: unknown = '') => {
  if (!good) bad++;
  console.log(good ? 'PASS' : 'FAIL', name, good ? '' : JSON.stringify(detail)?.slice(0, 1500));
};
const DAY = 24 * 60 * 60_000, ago = (days: number) => new Date(Date.now() - days * DAY);
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

const app = join(T, 'app');
for (const file of ['backup.sh', 'cleanup.sh', 'idle.sh', 'merge.sh', 'always.sh', 'login/rotate-logs.sh']) cpSync(file, join(app, file));
// Stands in for the program that macOS runs at login and that starts the server.
writeFileSync(join(app, 'login/run.sh'), '#!/bin/bash\nexec -a "bash login/run.sh $1 $2" sleep 60\n');

/** Runs one of them to its end. No server of this Mac is ever asked: the port is one where nothing listens. */
async function run(script: string, ...args: string[]) {
  const child = spawn('/bin/bash', [join(app, script), ...args], { cwd: T, env: { PATH: `${dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin`, HOME: T, TMPDIR: T, LANG: 'en_US.UTF-8', CLAUDE_PORT: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let text = '';
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', part => (text += part));
  const [code] = await once(child, 'close');
  return { code: code as number, text };
}
/** A program that keeps running until this check ends. */
function program(command: string, args: string[], cwd = T) {
  const child = spawn(command, args, { cwd, stdio: 'ignore' });
  process.on('exit', () => child.kill());
  return once(child, 'spawn').then(() => child);
}

const empty = join(T, 'empty.db');
{
  const storage = new LibSQLFactoryStorage({ id: 'scripts-check', url: `file:${empty}` });
  storage.registerDomain(new SourceControlStorage());
  storage.registerDomain(new WorkItemsStorage());
  await storage.init();
  await storage.getMastraStorage().init();
}
const write = (path: string, text = 'made up\n') => (mkdirSync(join(path, '..'), { recursive: true }), writeFileSync(path, text));
/** A data folder of its own for each case. */
function made(name: string, fill = (_: DatabaseSync) => {}) {
  const data = join(T, 'data', name);
  mkdirSync(join(data, 'sandboxes'), { recursive: true });
  for (const end of ['', '-wal']) if (existsSync(empty + end)) cpSync(empty + end, join(data, `factory.db${end}`));
  const db = new DatabaseSync(join(data, 'factory.db'));
  fill(db);
  db.close();
  write(join(data, 'secrets'), 'KEY=made-up\n');
  return data;
}
const chat = (db: DatabaseSync, n: number, days: number) =>
  void db.prepare('insert into source_control_sessions (id, session_id, project_repository_id, org_id, user_id, branch, base_branch, created_at, updated_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(id(n), id(n + 100), 'r', 'o', 'u', `factory/item-${n}`, 'main', ago(90).toISOString(), ago(days).toISOString());
/** What a folder holds, all levels, with the contents of the files. */
const all = (folder: string): string[] =>
  readdirSync(folder, { recursive: true, withFileTypes: true }).map(one => join(one.parentPath, one.name)).sort().map(path => (statSync(path).isFile() ? `${path} ${readFileSync(path, 'latin1')}` : path));

async function backups() {
  const data = made('saved', db => chat(db, 1, 0));
  for (const file of ['linear', 'phone.json', 'reviews/one.json', 'sandboxes/large/file', 'logs/server.log', 'backups/20200101-000000/factory.db', 'backups/20200102-000000/factory.db', 'backups/20200103-000000/factory.db', 'backups/my own/factory.db']) write(join(data, file));
  const before = all(data);
  const first = await run('backup.sh', data, '2'), names = readdirSync(join(data, 'backups')).sort();
  const name = names.find(one => /^20[3-9]|^202[1-9]/.test(one)) ?? '', copy = join(data, 'backups', name);
  ok('backup: it saves the database, the keys and the settings', first.code === 0 && name && ['factory.db', 'linear', 'phone.json', 'reviews', 'secrets'].every(file => existsSync(join(copy, file))) && readFileSync(join(copy, 'secrets'), 'utf8') === 'KEY=made-up\n', first);
  ok("but not the agents' folders, the logs, older backups or its own check", name && !['sandboxes', 'logs', 'backups', 'check'].some(file => existsSync(join(copy, file))), name && readdirSync(copy));
  ok('only the owner can open it', name && (statSync(copy).mode & 0o077) === 0, name && statSync(copy).mode.toString(8));
  const db = new DatabaseSync(join(copy, 'factory.db'));
  ok('the saved database has the chats', db.prepare('select count(*) as n from source_control_sessions').get()?.n === 1);
  db.close();
  ok('it keeps as many as asked, and never removes a backup with another name', names.join() === `20200103-000000,${name},my own`, names);
  ok('nothing else changed', before.filter(line => !line.includes('/backups')).join() === all(data).filter(line => !line.includes('/backups')).join());

  const used = made('used'), file = openSync(join(used, 'factory.db'), 'r');
  const refused = await run('backup.sh', used);
  closeSync(file);
  ok('backup: a database in use is not copied', refused.code === 1 && /The factory runs on/.test(refused.text) && !existsSync(join(used, 'backups')), refused);
  const starting = made('starting');
  await program('/bin/bash', [join(app, 'login/run.sh'), starting, '1']);
  const waits = await run('backup.sh', starting);
  ok('neither is one that is about to be used', waits.code === 1 && /The factory runs on/.test(waits.text) && !existsSync(join(starting, 'backups')), waits);
  const broken = made('broken');
  write(join(broken, 'factory.db'), 'This is no database. '.repeat(500));
  const damaged = await run('backup.sh', broken);
  ok('a damaged copy is not kept', damaged.code === 1 && /damaged/.test(damaged.text) && !readdirSync(join(broken, 'backups')).length, damaged);
  const wrong = await Promise.all([run('backup.sh', join(T, 'nowhere')), run('backup.sh', data, '0'), run('backup.sh', data, 'all')]);
  ok('it stops at a wrong folder or number', wrong.map(({ code }) => code).join() === '1,2,2', wrong);
}

async function cleanups() {
  const WHO = { unused: 1, working: 2, used: 3, talked: 4, pushed: 5, edited: 6, deleted: 7, justDeleted: 8, open: 9 };
  const data = made('old', db => {
    for (const n of [WHO.unused, WHO.working, WHO.talked, WHO.pushed, WHO.edited]) chat(db, n, 30);
    chat(db, WHO.used, 1);
    db.prepare('insert into factory_run_bindings (id, org_id, factory_project_id, work_item_id, role, thread_id, resource_id, session_id, branch, status, created_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run('b', 'o', 'f', 'w', 'build', 't', 'r', id(WHO.working + 100), 'x', 'active', ago(30).toISOString());
    db.prepare('insert into mastra_threads (id, resourceId, title, createdAt, updatedAt) values (?, ?, ?, ?, ?)').run('t', id(WHO.talked + 100), 'A chat', ago(30).toISOString(), ago(1).toISOString());
  });
  const box = (n: number) => join(data, 'sandboxes', id(n));
  for (const n of Object.values(WHO)) {
    write(join(box(n), 'repo/file.txt'));
    write(join(data, 'locks', `${id(n)}.sb`));
  }
  write(join(data, 'outbox', id(WHO.pushed), 'sample.git/refs/heads/factory/item-5'));
  write(join(data, 'outbox', id(WHO.deleted), 'sample.git/refs/heads/factory/item-7'));
  write(join(data, 'sandboxes/my own folder/file.txt'));
  write(join(data, 'logs/server.log'), 'x'.repeat(10 * 1024 * 1024 + 1));
  for (const part of ['sandboxes', 'locks', 'outbox']) {
    for (const path of [part, ...readdirSync(join(data, part), { recursive: true }).map(name => join(part, String(name)))]) utimesSync(join(data, path), ago(30), ago(30));
  }
  for (const n of [WHO.edited, WHO.justDeleted]) utimesSync(join(box(n), 'repo/file.txt'), new Date(), new Date());
  // Some tools make folders read-only.
  chmodSync(join(box(WHO.deleted), 'repo'), 0o555);
  await program('/bin/sleep', ['60'], box(WHO.open));

  const line = (text: string, n: number) => text.split('\n').find(one => one.includes(id(n))) ?? '';
  const before = all(data), listed = await run('cleanup.sh', data);
  ok('clean-up: without `go` it only lists', listed.code === 0 && /Nothing was changed/.test(listed.text) && all(data).join() === before.join(), listed);
  ok('it would remove a deleted chat and one that was not used for 14 days', /^Remove .*the chat was deleted/.test(line(listed.text, WHO.deleted)) && /^Remove .*not used for 14 days/.test(line(listed.text, WHO.unused)) && /Would shorten/.test(listed.text), listed.text);
  for (const [n, why] of [[WHO.working, 'its card is being worked on'], [WHO.used, 'the chat was used in the last 14 days'], [WHO.talked, 'the chat was used in the last 14 days'], [WHO.pushed, 'it pushed commits'], [WHO.edited, 'touched in the last 14 day'], [WHO.justDeleted, 'touched in the last 1 day'], [WHO.open, 'a program works in it']] as const)
    ok(`it keeps a chat: ${why}`, line(listed.text, n).startsWith('Keep') && line(listed.text, n).includes(why), line(listed.text, n));
  ok('it leaves alone what is not named like a chat', /Keep +my own folder: not the name of a chat/.test(listed.text), listed.text);

  const file = openSync(join(data, 'factory.db'), 'r'), during = await run('cleanup.sh', data, 'go');
  closeSync(file);
  const gone = (n: number) => !existsSync(box(n)) && !existsSync(join(data, 'locks', `${id(n)}.sb`));
  ok('while the factory runs, only the deleted chat goes, with all that it left', during.code === 0 && gone(WHO.deleted) && !existsSync(join(data, 'outbox', id(WHO.deleted))) && existsSync(box(WHO.unused)) && /^Later /.test(line(during.text, WHO.unused)), during);
  ok('a large log is shortened and kept beside it', statSync(join(data, 'logs/server.log')).size === 0 && existsSync(join(data, 'logs/server.log.1')), during.text);
  const after = await run('cleanup.sh', data, 'go');
  ok('once it is stopped, the unused one goes too', after.code === 0 && gone(WHO.unused), after);
  const mine = (lines: string[]) => lines.filter(one => ![WHO.deleted, WHO.unused].some(n => one.includes(id(n))) && !one.includes('/logs')).join();
  ok('everything else is still there, and nothing of its own is left', mine(all(data)) === mine(before), readdirSync(data));

  for (const [name, spoil] of [['a damaged database', (data: string) => write(join(data, 'factory.db'), 'This is no database. '.repeat(500))], ['a database without chats', () => {}]] as const) {
    const data = made(name);
    spoil(data);
    write(join(data, 'sandboxes', id(1), 'file.txt'));
    for (const path of ['file.txt', '']) utimesSync(join(data, 'sandboxes', id(1), path), ago(30), ago(30));
    const kept = await run('cleanup.sh', data, 'go');
    ok(`with ${name}, every folder stays`, existsSync(join(data, 'sandboxes', id(1), 'file.txt')) && /The chats could not be read/.test(kept.text), kept);
  }
  const wrong = await Promise.all([run('cleanup.sh', join(T, 'nowhere'), 'go'), run('cleanup.sh', data, '0', 'go')]);
  ok('it stops at a wrong folder or number of days', wrong.map(({ code }) => code).join() === '1,2', wrong);
}

async function idle() {
  const now = Math.floor(Date.now() / 1000);
  /** Asks about a made-up server that gives this answer. Without one, nothing listens at its address. */
  const ask = async (name: string, answer?: string | number, prepare = async (_: string) => {}) => {
    const data = made(`idle ${name}`);
    const server = http.createServer((request, response) => {
      if (answer === undefined) return;
      const key = request.headers.authorization === 'Bearer made-up' && request.url === '/status';
      if (name === 'partial transfer') {
        response.writeHead(200, { 'content-length': 100 });
        response.write(String(answer));
        setTimeout(() => response.destroy(), 25);
        return;
      }
      response.writeHead(typeof answer === 'number' ? answer : key ? 200 : 401).end(typeof answer === 'string' ? answer : '');
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address() as AddressInfo;
    if (name.endsWith('down')) await new Promise(done => server.close(done));
    write(join(data, 'claude/status.curl'), `url = "http://127.0.0.1:${port}/status"\nheader = "Authorization: Bearer made-up"\n`);
    await prepare(data);
    const said = await run('idle.sh', data);
    server.close();
    server.closeAllConnections();
    return said;
  };
  const FREE = /Nothing works and nothing waits\. A restart loses nothing\./, BUSY = /Do not restart now\.\n$/;
  const [nothing, busy, cut, older, down, hangs, run1, starts, crashed] = await Promise.all([
    ask('nothing', 'factory\t0\t0\n'),
    ask('busy', `factory\t1\t1\nagent\t${now}\tBuild the page\nquestion\t${now}\tMay I push?\n`),
    ask('cut off', `factory\t2\t0\nagent\t${now}\tBuild the page\n`),
    ask('older', 404),
    ask('down'),
    ask('hangs'),
    ask('a run, server down', undefined, async data => {
      mkdirSync(join(data, 'claude/run-1'));
      await program(process.execPath, ['-e', 'setTimeout(() => {}, 60_000)', '--', '--mcp-config', `${data}/claude/run-1/mcp.json`]);
    }),
    ask('starting, server down', undefined, async data => void (await program('/bin/bash', [join(app, 'login/run.sh'), data, '1']))),
    ask('nothing after a crash', 'factory\t0\t0\n', async data => write(join(data, 'logs/server.log'), `${new Date(Date.now() - new Date().getTimezoneOffset() * 60_000).toISOString().slice(0, 19).replace('T', ' ')} The server is gone. Starting again.\n`)),
  ]);
  ok('idle: a restart is free when nothing works and nothing waits', nothing!.code === 0 && FREE.test(nothing!.text), nothing);
  ok('it names the agent that works and the question that waits', busy!.code === 1 && /Works since .*: Build the page/.test(busy!.text) && /Waits for you since .*: May I push\?/.test(busy!.text) && BUSY.test(busy!.text), busy);
  ok('half an answer is not enough', cut!.code === 1 && /cut off/.test(cut!.text) && BUSY.test(cut!.text), cut);
  ok('neither is a server that does not know the question', older!.code === 1 && /cannot say what works/.test(older!.text) && BUSY.test(older!.text), older);
  ok('a server that is down loses nothing', down!.code === 0 && /does not run/.test(down!.text) && FREE.test(down!.text), down);
  ok('but one that hangs may still work', hangs!.code === 1 && /did not answer in time/.test(hangs!.text), hangs);
  ok('and so may a run that outlived its server', run1!.code === 1 && /a Claude Code run, title unknown/.test(run1!.text), run1);
  ok('a server that is about to start counts too', starts!.code === 1 && /is starting the server/.test(starts!.text), starts);
  ok('it tells about a crash of today', crashed!.code === 0 && /Note: the server crashed or hung/.test(crashed!.text), crashed);
  for (const [name, answer] of [
    ['partial transfer', 'factory\t0\t0\n'], ['missing count', 'factory\t0\t\n'],
    ['repeated header', 'factory\t0\t0\nfactory\t0\t0\n'],
    ['wrong row kind', `factory\t1\t0\nquestion\t${now}\tWaiting\n`],
  ]) {
    const result = await ask(name!, answer);
    ok(`idle: ${name} cannot permit a restart`, result.code === 1 && BUSY.test(result.text), result);
  }
}

/** These two know only the `.data` beside them, which is a made-up one here. */
async function switches() {
  const file = join(app, '.data/merge.json'), always = join(app, '.data/always.json');
  write(join(app, '.data/logs/merges.log'), 'the last line\n');
  const said = [];
  for (const word of ['', 'on', 'try', 'off', 'yes']) said.push({ word, ...(await run('merge.sh', ...(word ? [word] : []))), file: existsSync(file) ? readFileSync(file, 'utf8') : '' });
  ok('merge: it starts off, turns on and off, and says so', said.map(({ code, text }) => `${code} ${text.split(':')[0]}`).join() === '0 Off,0 On,0 Trial,0 Off,2 Usage' && said.map(one => one.file.trim()).join() === ',{"mode": "on"},{"mode": "try"},{"mode": "off"},{"mode": "off"}', said);
  write(file, '{"mode":"on"}');
  const compact = await run('merge.sh');
  ok('merge: compact JSON agrees with the server', compact.code === 0 && compact.text.startsWith('On:'), compact);
  const alternate = made('alternate merge');
  const switched = await run('merge.sh', 'try', alternate);
  const readBack = await run('merge.sh', '', alternate);
  ok('merge: custom data folders are read and written consistently', switched.code === 0 && readBack.text.startsWith('Trial:') &&
    JSON.parse(readFileSync(join(alternate, 'merge.json'), 'utf8')).mode === 'try' && JSON.parse(readFileSync(file, 'utf8')).mode === 'on', { switched, readBack });
  write(always, JSON.stringify({ 'push made-up/repo sample': 1, 'draft made-up/repo sample': 1 }, null, 2));
  const [shown, off, after] = [await run('always.sh'), await run('always.sh', 'off'), await run('always.sh')];
  ok('always: it shows what is allowed, and takes all of it back', /Push card branches of sample to made-up\/repo\nOpen draft pull requests of sample on made-up\/repo/.test(shown.text) && off.code === 0 && readFileSync(always, 'utf8').trim() === '{}' && /^Nothing\./.test(after.text), { shown, off, after });
}

await Promise.all([backups(), cleanups(), idle(), switches()]);
console.log(bad ? `${bad} FAILED` : 'All passed.');
process.exit(bad ? 1 : 0);
