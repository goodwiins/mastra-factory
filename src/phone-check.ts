/**
 * Checks who gets in from the iPhone, and what the factory then sees. The real `phone.mjs` runs, in front of a
 * made-up factory. There is no Tailscale here: this file sends the header that `tailscale serve` adds.
 *
 * Usage: node phone-check.js   (from the folder with `phone.mjs`)
 */
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';

const LOGIN = 'owner@made-up.example', HOST = 'mac.made-up.example', ORIGIN = `https://${HOST}`;
const T = mkdtempSync(join(tmpdir(), 'phone-check-'));
let bad = 0;
const ok = (name: string, good: unknown, detail: unknown = '') => {
  if (!good) bad++;
  console.log(good ? 'PASS' : 'FAIL', name, good ? '' : JSON.stringify(detail)?.slice(0, 800));
};
const until = async (what: () => unknown, ms = 5_000) => {
  for (const stop = Date.now() + ms; Date.now() < stop && !what(); ) await new Promise(done => setTimeout(done, 20));
  return Boolean(what());
};

/** The made-up factory. It remembers what reached it. */
const seen: { method?: string; url?: string; headers: http.IncomingHttpHeaders; body: string }[] = [];
const lines: { url?: string; headers: http.IncomingHttpHeaders; heard: string; closed: boolean }[] = [];
let streamLeft = false;
const factory = http.createServer(async (request, response) => {
  const { method, url, headers } = request;
  let body = '';
  for await (const part of request) body += part;
  seen.push({ method, url, headers, body });
  if (url === '/moved') return void response.writeHead(302, { location: `${local}/next?x=1` }).end();
  if (url === '/away') return void response.writeHead(302, { location: 'https://elsewhere.example/' }).end();
  if (url === '/stream') return void response.on('close', () => (streamLeft = true)).write('first words');
  if (url === '/cut') {
    response.writeHead(200, { 'content-length': 100 });
    response.write('first words');
    return void setTimeout(() => response.destroy(), 30);
  }
  response.writeHead(url === '/broken' ? 500 : 200, { 'set-cookie': ['a=1', 'b=2'] }).end(`factory heard ${body}`);
});
factory.on('upgrade', (request, socket, head) => {
  if (request.url === '/no-line') return void socket.end('HTTP/1.1 404 Not Found\r\ncontent-length: 0\r\n\r\n');
  const line = { url: request.url, headers: request.headers, heard: String(head), closed: false };
  lines.push(line);
  // The first words leave together with the answer, as they can in real life.
  socket.write('HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\n\r\nhello');
  socket.on('data', part => socket.write(`back ${(line.heard += part)}`));
  socket.on('error', () => {}).on('end', () => (socket.end(), (line.closed = true)));
});
factory.listen(0, '127.0.0.1');
await once(factory, 'listening');
const { port } = factory.address() as AddressInfo, local = `http://localhost:${port}`;

const spare = net.createServer().listen(0, '127.0.0.1');
await once(spare, 'listening');
const gate = (spare.address() as AddressInfo).port;
spare.close();
await once(spare, 'close');

function start(settings: object) {
  const file = join(T, `phone-${Math.random()}.json`);
  writeFileSync(file, JSON.stringify(settings));
  const child = spawn(process.execPath, ['phone.mjs', file], { env: { PATH: process.env.PATH, PHONE_PORT: String(gate), FACTORY_PORT: String(port) }, stdio: ['ignore', 'pipe', 'pipe'] });
  const said = { text: '' };
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', part => (said.text += part));
  process.on('exit', () => child.kill());
  return { child, said };
}

for (const [name, settings] of [['no login', { origin: ORIGIN }], ['an address without https', { login: LOGIN, origin: `http://${HOST}` }], ['no address', { login: LOGIN }]] as const) {
  const { child, said } = start(settings);
  const [code] = await once(child, 'close');
  ok(`it does not start with ${name}`, code === 1 && /phone\.json needs a login and an https origin/.test(said.text), said.text);
}

const { said } = start({ login: LOGIN, origin: ORIGIN });
ok('it starts', await until(() => said.text.includes(`127.0.0.1:${gate}`)), said.text);

type Extra = Record<string, string | string[] | undefined>;
const headersOf = (extra: Extra) =>
  Object.fromEntries(Object.entries({ host: HOST, 'tailscale-user-login': LOGIN, ...extra }).filter(([, value]) => value !== undefined)) as http.OutgoingHttpHeaders;
function visit(path: string, { method = 'GET', headers = {}, body = '' }: { method?: string; headers?: Extra; body?: string } = {}) {
  return new Promise<{ status?: number; headers: http.IncomingHttpHeaders; text: string }>((done, failed) => {
    const request = http.request({ host: '127.0.0.1', port: gate, agent: false, path, method, headers: headersOf(headers) }, async response => {
      let text = '';
      for await (const part of response) text += part;
      done({ status: response.statusCode, headers: response.headers, text });
    });
    request.on('error', failed).end(body);
  });
}
/** Opens a line that stays open, as the page does for live updates. `early` leaves together with the request. */
function open(path: string, headers: Extra = {}, early = '') {
  const socket = net.connect(gate, '127.0.0.1'), line = { socket, text: '', closed: false };
  socket.setEncoding('utf8').on('data', part => (line.text += part)).on('error', () => {}).on('close', () => (line.closed = true));
  const all = Object.entries(headersOf({ connection: 'Upgrade', upgrade: 'websocket', ...headers })).flatMap(([name, value]) => [value].flat().map(one => `${name}: ${one}\r\n`));
  socket.write(`GET ${path} HTTP/1.1\r\n${all.join('')}\r\n${early}`);
  return line;
}

/** Who stays out. The factory must not even hear of it. */
const strangers: [string, Extra][] = [
  ['without a Tailscale login', { 'tailscale-user-login': undefined }],
  ['with another login', { 'tailscale-user-login': 'guest@made-up.example' }],
  ['with the right login and another one beside it', { 'tailscale-user-login': [LOGIN, 'guest@made-up.example'] }],
  ['to another address', { host: 'other.made-up.example' }],
  ['to the plain port of this Mac', { host: `127.0.0.1:${gate}` }],
  ['from another website', { origin: 'https://elsewhere.example' }],
  ['from a page that hides its address', { origin: 'null' }],
  ['from the same name without https', { origin: `http://${HOST}` }],
  ['that the browser calls cross-site', { 'sec-fetch-site': 'cross-site' }],
  ['that the browser calls same-site', { 'sec-fetch-site': 'same-site' }],
];
for (const [name, headers] of strangers) {
  const { status, text } = await visit('/api/refused?code=hidden-1', { method: 'POST', headers, body: 'hidden-2' });
  ok(`refused: a request ${name}`, status === 403 && text === 'Not allowed.' && !seen.length, { status, text, seen });
  const line = open('/live', headers);
  ok(`refused: a live line ${name}`, (await until(() => line.closed)) && line.text.startsWith('HTTP/1.1 403') && !lines.length, { text: line.text, lines });
}

/** Who gets in. */
const cut = { closed: false, error: false, complete: false, text: '' };
const interrupted = http.get({ host: '127.0.0.1', port: gate, path: '/cut', headers: headersOf({}), agent: false }, response => {
  response.setEncoding('utf8').on('data', part => { cut.text += part; });
  response.on('error', () => { cut.error = true; });
  response.on('close', () => { cut.closed = true; cut.complete = response.complete; });
});
interrupted.on('error', () => { cut.error = true; });
ok('a response aborted after headers closes the phone response', await until(() => cut.closed) && cut.error && !cut.complete && cut.text === 'first words', cut);
interrupted.destroy();
for (const [name, headers] of [
  ['opened by hand', { 'sec-fetch-site': 'none' }], ['from its own page', { origin: ORIGIN, 'sec-fetch-site': 'same-origin' }], ['from an older browser', {}],
] as [string, Extra][]) {
  const { status, text } = await visit('/page', { headers });
  ok(`allowed: a request ${name}`, status === 200 && text === 'factory heard ', { status, text });
}

const answer = await visit('/api/save?code=hidden-3', {
  method: 'POST', body: 'hidden-4',
  headers: {
    origin: ORIGIN, referer: `${ORIGIN}/page?a=1`, cookie: 'c=hidden-5', 'x-kept': 'yes',
    'tailscale-user-name': 'Owner', 'x-forwarded-for': '192.0.2.1', 'x-forwarded-proto': 'https', 'x-forwarded-host': HOST, forwarded: 'for=192.0.2.1',
  },
});
const got = seen.at(-1)!;
ok('the factory gets the whole request', got.method === 'POST' && got.url === '/api/save?code=hidden-3' && got.body === 'hidden-4' && got.headers.cookie === 'c=hidden-5' && got.headers['x-kept'] === 'yes', got);
ok('as if it came from this Mac', got.headers.host === `localhost:${port}` && got.headers.origin === local && got.headers.referer === `${local}/page?a=1`, got.headers);
ok('without what Tailscale added', !Object.keys(got.headers).some(name => /^(tailscale-|x-forwarded-|forwarded$)/.test(name)), got.headers);
ok('and its whole answer comes back', answer.status === 200 && answer.text === 'factory heard hidden-4' && answer.headers['set-cookie']?.join() === 'a=1,b=2', answer);
ok('an error of the factory comes back too', (await visit('/broken')).status === 500);
ok('a redirect stays on the address of the phone', (await visit('/moved')).headers.location === `${ORIGIN}/next?x=1`);
ok('a redirect to somewhere else is not changed', (await visit('/away')).headers.location === 'https://elsewhere.example/');

/** Answers that come bit by bit, such as a chat. */
const chat = http.get({ host: '127.0.0.1', port: gate, agent: false, path: '/stream', headers: headersOf({}) });
const [stream] = (await once(chat, 'response')) as [http.IncomingMessage];
const [words] = await once(stream, 'data');
ok('words arrive while the answer goes on', String(words) === 'first words' && !stream.complete && !streamLeft);
stream.on('error', () => {});
chat.on('error', () => {}).destroy();
ok('the factory notices when the phone leaves', await until(() => streamLeft));

const live = open('/live?code=hidden-6', { origin: ORIGIN }, 'early');
ok('a live line opens, and the first words on both sides arrive', (await until(() => live.text.endsWith('helloback early'))) && live.text.startsWith('HTTP/1.1 101'), { text: live.text, lines });
live.socket.write(' later');
ok('it carries words both ways', await until(() => live.text.endsWith('back early later')), live.text);
ok('and hides Tailscale as well', lines[0]?.headers.host === `localhost:${port}` && lines[0].headers.origin === local && !lines[0].headers['tailscale-user-login'], lines[0]?.headers);
live.socket.destroy();
ok('it ends on both sides', await until(() => lines[0]?.closed));
const none = open('/no-line');
ok('a live line that the factory refuses ends', (await until(() => none.closed)) && none.text.startsWith('HTTP/1.1 502'), none.text);

/** Only `tailscale serve`, on this Mac, may talk to it. */
const others = Object.values(networkInterfaces()).flat().filter(one => one && !one.internal && one.family === 'IPv4').map(one => one!.address);
const reached = await Promise.all(others.map(address => new Promise<boolean>(done => {
  const socket = net.connect({ port: gate, host: address, timeout: 2_000 });
  socket.on('connect', () => (socket.destroy(), done(true))).on('error', () => done(false)).on('timeout', () => (socket.destroy(), done(false)));
})));
ok(`it does not listen on the network (${others.length} addresses tried)`, !reached.includes(true), others.filter((_, index) => reached[index]));

factory.close();
factory.closeAllConnections();
const down = await visit('/page');
ok('it says so when the factory does not run', down.status === 502 && down.text === 'The factory is not running on your Mac.', down);
const dead = open('/live');
ok('and a live line does not hang then', await until(() => dead.closed), dead.text);

/** The log. */
await until(() => / 502 /.test(said.text));
const log = said.text.split('\n').slice(1).filter(Boolean);
const has = (what: RegExp) => log.some(line => what.test(line));
ok('the log names what changed or failed', has(/ POST \/api\/save 200 \d+ms$/) && has(/ POST \/api\/refused 403 \d+ms$/) && has(/ GET \/broken 500 /) && has(/ GET \/stream 200 cut off /) && has(/ GET \/page 502 /), log);
ok('and not each page that opens', !has(/ GET \/page 200 /) && !has(/ GET \/moved /), log);
ok('it never holds contents, headers or what follows a `?`', !/hidden|\?|made-up\.example/.test(log.join('\n')), log);

console.log(bad ? `${bad} FAILED` : 'All passed.');
process.exit(bad ? 1 : 0);
