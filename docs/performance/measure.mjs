// Run from the project root on macOS. No live database, agent, owner login, GitHub or external endpoint.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { copies } from './workspace.mjs';
import { measurePublish } from './publish.mjs';
import { measureTools } from './tools.mjs';
import { measureRecovery, measureHandoff, measureVisible } from './reviews.mjs';
import { measureJobs } from './jobs.mjs';
import { measureFull } from './full-chat.mjs';
import { measureChat } from './stream.mjs';
import { measureSessions } from './sessions.mjs';

const {values} = parseArgs({options: {
  samples: {type: 'string', default: '25'}, suite: {type: 'string', default: 'session,cold,chat,cold-chat,upgrade,review,handoff,publish,tools,jobs'},
  before: {type: 'string'}, after: {type: 'string'},
}});
const samples = Number(values.samples);
assert(!values.suite.split(',').includes('visible') || !values.suite.split(',').includes('handoff'), 'Run the longer visible control separately from handoff.');
assert(Number.isSafeInteger(samples) && samples >= 1 && samples <= 200);
const root = process.cwd(), work = realpathSync(mkdtempSync(join(tmpdir(), 'factory-paired-')));
const sides = ['before', 'after'];
const modules = join(root, 'node_modules');
const folder = (...parts) => join(work, ...parts);
const hash = input => createHash('sha256').update(input).digest('hex');
const measurements = {}, meta = {samples, suite: values.suite, at: new Date(), node: process.version, arch: process.arch};
const note = (key, value) => { meta[key] = value; };
const record = (key, side, ms) => {
  assert(Number.isFinite(ms) && ms >= 0);
  (measurements[key] ??= {before:[], after:[]})[side].push(ms);
};
const order = i => i % 2 === 0 ? sides : ['after','before'];
const summary = () => Object.fromEntries(Object.entries(measurements).map(([key, pair]) => {
  const out = {};
  for (const side of sides) {
    const a = pair[side].toSorted((a,b) => a-b);
    assert.equal(a.length, samples, key + ' count for ' + side);
    out[side] = {p50: a[Math.ceil(a.length*.5)-1], p95: a[Math.ceil(a.length*.95)-1]};
  }
  out.speedup = out.before.p50 / out.after.p50;
  out.meets = out.speedup >= 2 && out.before.p95 >= out.after.p95;
  return [key,out];
}));

function sources() {
  if (values.before || values.after) {
    assert(values.before && values.after, 'Pass both --before and --after');
    return {before: resolve(values.before), after: resolve(values.after)};
  }
  return copies(root,work);
}

function bundle(side, entry, source) {
  const out = folder(side, entry.split('/').at(-1).replace('.ts','.mjs'));
  execFileSync(join(modules,'.bin/esbuild'), [
    ...(source === undefined ? [entry] : ['--loader=ts','--sourcefile='+entry]),
    '--bundle','--platform=node','--format=esm','--packages=external','--outfile='+out,'--log-level=error',
  ], {cwd: join(dirs[side],'src',source === undefined ? '.' : dirname(entry)), input:source, stdio:'pipe'});
  (meta.bundles ??= {})[side + '/' + entry + (source!==undefined && entry.includes('claude-code') ? '#scratch-home' : '')] = hash(readFileSync(out));
  return out;
}
let dirs;
try {
  symlinkSync(modules, folder('node_modules'), 'dir');
  for (const part of [...sides, 'home', 'tmp']) mkdirSync(folder(part));
  Object.assign(process.env, {
    HOME: folder('home'), TMPDIR: folder('tmp'), GIT_CONFIG_GLOBAL:'/dev/null', GIT_CONFIG_NOSYSTEM:'1',
    GIT_TERMINAL_PROMPT:'0', GIT_ALLOW_PROTOCOL:'file', GIT_NO_LAZY_FETCH:'1', MASTRA_TELEMETRY_DISABLED:'1',
  });
  dirs = sources();
  console.log = console.error;
  for (const item of ['core','factory']) note(item, JSON.parse(readFileSync(join(modules,'@mastra',item,'package.json'))).version);
  const context = {root, modules, folder, samples, sides, dirs, record, note, order, hash, bundle, load: path => import(pathToFileURL(path).href)};
  for (const suite of values.suite.split(',')) {
    if (suite === 'session' || suite === 'cold') await measureSessions(context, suite === 'cold');
    else if (suite === 'chat' || suite === 'cold-chat') await measureChat(context, suite === 'cold-chat');
    else if (suite === 'upgrade') await measureChat(context,false,true);
    else if (suite === 'publish') await measurePublish(context);
    else if (suite === 'full') measureFull(context);
    else if (suite === 'jobs') await measureJobs(context);
    else if (suite === 'tools') measureTools(context);
    else if (suite === 'quiet-tools') measureTools(context,180);
    else if (suite === 'visible') await measureVisible(context);
    else if (suite === 'review') await measureRecovery(context);
    else if (suite === 'handoff') await measureHandoff(context);
    else throw Error('Unknown suite ' + suite);
  }
  writeFileSync(1, JSON.stringify({meta, summary:summary(), measurements}, (key, value) =>
    typeof value === 'number' ? Math.round(value*10000)/10000 : value, 2));
} finally {
  rmSync(work, {recursive:true, force:true});
}
