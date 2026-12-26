/**
 * Claude Code runs this before every tool call of a `-my-mac` chat. It sends the call to the
 * factory, which lets it run or asks the owner first.
 *
 * Only a clear "allow" from the factory ends this script with code 0. It then prints nothing, so
 * Claude Code's own permission rules and auto mode still decide, unless the owner allowed this very
 * call. Everything else ends it with code 2, which blocks the call: a Deny, no answer in time, a
 * factory that is stopped, and any error here.
 *
 * It also runs after auto mode blocks a call. The owner is then asked, and an Allow lets Claude Code
 * make that same call once more. Any other end leaves the call blocked.
 *
 * Usage: node gate.mjs <file with the address, the secret and the time limit>
 */
import { readFileSync } from 'node:fs';
import { request } from 'node:http';

function block(why) {
  process.stderr.write(`${why} Do not try it again, and do not do it another way. Go on without it, or say that it is blocked.\n`);
  process.exit(2);
}
process.on('uncaughtException', () => block('The Allow or Deny check failed, so this action is blocked.'));
process.on('unhandledRejection', () => block('The Allow or Deny check failed, so this action is blocked.'));

const { url, secret, deadline } = JSON.parse(readFileSync(process.argv[2], 'utf8'));
setTimeout(() => block('The owner did not answer in time, so this action is blocked.'), deadline);

const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const body = Buffer.concat(chunks);
const headers = { authorization: `Bearer ${secret}`, 'content-type': 'application/json', 'content-length': body.length };
const call = request(url, { method: 'POST', headers }, res => {
  let text = '';
  res.setEncoding('utf8');
  res.on('data', part => (text += part));
  res.on('end', () => {
    const answer = JSON.parse(text);
    if (res.statusCode === 200 && answer.allow === true) {
      if (answer.output) process.stdout.write(JSON.stringify({ hookSpecificOutput: answer.output }), () => process.exit(0));
      else process.exit(0);
      return;
    }
    if (typeof answer.advice === 'string') {
      process.stderr.write(`${answer.advice}\n`);
      process.exit(2);
    }
    block(typeof answer.reason === 'string' ? answer.reason : 'The factory did not allow this action.');
  });
  res.on('close', () => block('The factory stopped answering, so this action is blocked.'));
});
call.on('error', () => block('The factory could not be reached, so this action is blocked.'));
call.end(body);
