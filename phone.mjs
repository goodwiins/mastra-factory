/**
 * Lets the owner's own Tailscale devices reach the factory on this Mac.
 *
 * `tailscale serve` adds the visitor's login to each request and removes one a visitor sends.
 * Any other login, any other address and any request made by another website is refused.
 * Mastra then still asks for the owner's password.
 *
 * It prints one line per request that changes something or fails: time, method, path, result.
 * Never contents, headers or what follows a `?`.
 */
import { readFileSync } from 'node:fs';
import http from 'node:http';

const { login, origin } = JSON.parse(readFileSync(process.argv[2] ?? new URL('.data/phone.json', import.meta.url), 'utf8'));
const port = Number(process.env.PHONE_PORT ?? 4115);
const target = { host: '127.0.0.1', port: Number(process.env.FACTORY_PORT ?? 4111) };
const local = `http://localhost:${target.port}`;
if (!login || !origin?.startsWith('https://')) throw new Error('phone.json needs a login and an https origin.');

function allowed({ headers }) {
  return (
    headers['tailscale-user-login'] === login &&
    headers.host === new URL(origin).host &&
    (!headers.origin || headers.origin === origin) &&
    (!headers['sec-fetch-site'] || ['same-origin', 'none'].includes(headers['sec-fetch-site']))
  );
}

function forward(request) {
  const headers = { ...request.headers, host: new URL(local).host };
  for (const name of Object.keys(headers)) if (/^(tailscale-|x-forwarded-|forwarded$)/.test(name)) delete headers[name];
  if (headers.origin) headers.origin = local;
  if (headers.referer) headers.referer = headers.referer.replace(origin, local);
  // A new connection each time: a kept one can be closed just as it is used again.
  return http.request({ ...target, agent: false, method: request.method, path: request.url, headers });
}

const back = headers =>
  headers.location?.startsWith(local) ? { ...headers, location: headers.location.replace(local, origin) } : headers;

const note = (request, result) => console.log(new Date().toISOString(), request.method, request.url.split('?')[0].slice(0, 200), result);

const server = http.createServer((request, response) => {
  const started = Date.now();
  response.on('close', () => {
    const cut = !response.writableFinished;
    if (cut || response.statusCode >= 400 || !['GET', 'HEAD'].includes(request.method))
      note(request, `${response.headersSent ? response.statusCode : 'no answer'}${cut ? ' cut off' : ''} ${Date.now() - started}ms`);
  });
  if (!allowed(request)) return response.writeHead(403).end('Not allowed.');
  const onward = forward(request);
  onward.on('response', answer => {
    answer.on('error', () => response.destroy());
    answer.on('close', () => { if (!answer.complete) response.destroy(); });
    response.writeHead(answer.statusCode, back(answer.headers));
    answer.pipe(response);
  });
  onward.on('error', () => (response.headersSent ? response.destroy() : response.writeHead(502).end('The factory is not running on your Mac.')));
  response.on('close', () => onward.destroy());
  request.pipe(onward);
});
server.on('upgrade', (request, socket, head) => {
  socket.on('error', () => socket.destroy());
  if (!allowed(request)) return socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
  const onward = forward(request);
  onward.on('upgrade', (answer, far, first) => {
    const lines = Object.entries(answer.headers).map(([name, value]) => `${name}: ${value}`);
    socket.write(`HTTP/1.1 101 Switching Protocols\r\n${lines.join('\r\n')}\r\n\r\n`);
    if (first.length) socket.write(first);
    if (head.length) far.write(head);
    far.on('error', () => socket.destroy()).on('close', () => socket.destroy());
    socket.on('close', () => far.destroy());
    far.pipe(socket).pipe(far);
  });
  onward.on('response', () => socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'));
  onward.on('error', () => socket.destroy());
  onward.end();
});
server.requestTimeout = 0;
// Longer than Tailscale keeps an unused connection, so this side never closes one first.
server.keepAliveTimeout = 120_000;
server.listen(port, '127.0.0.1', () => console.log(`Phone gate on 127.0.0.1:${port}`));
