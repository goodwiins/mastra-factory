// Run from the project root with Node 24 on macOS. Only the scratch directory is written.
// The benchmark reads the same three local Git object stores as the app. No server or model starts.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { EventEmitter } from 'node:events';

const root = process.cwd();
const temp = realpathSync(mkdtempSync(join(tmpdir(), 'factory-perf-')));
const file = name => join(temp, name);
const read = name => readFileSync(file(name), 'utf8');
const write = (name, text) => writeFileSync(file(name), text);
const load = name => import(pathToFileURL(file(name)).href);
function edit(text, before, after) {
  assert.equal(text.split(before).length, 2, 'Check the fixture or compiler output for ' + before);
  return text.replace(before, () => after);
}
const median = samples => samples.toSorted((a, b) => a - b)[Math.floor(samples.length / 2)].toFixed(1);

function reviewChecks() {
  let test = edit(read('review-check.js'), 'let rows = [],', 'const seen = []; let rows = [],');
  test = edit(test, 'asked++;', 'asked++; seen.push(branch);');
  test = edit(test, '// A later round must not review', `
for (let i = 0; i < 2; i++) {
  seen.length = 0;
  await engine.retry();
  console.log('PROBE approved', seen.length);
}
// A later round must not review`);
  test = edit(test, 'down = 0;\nawait engine.retry();', `
down = 0;
seen.length = 0;
await engine.retry();
console.log('PROBE successful retry', seen.filter(b => b === 'factory/linear-card-6').length);`);
  test = edit(test, '// The loop has an end.', `
const collision = await newCard('Timestamp collision', 'factory/collision');
rows = [];
await report(collision.id, collision, 'review', {reason: 'Done.'});
const item = await at(collision.id);
const entered = item.stageHistory.filter(e => e.stage === 'execute').at(-1).enteredAt;
await cards.update({orgId, id: collision.id, userId, expectedRevision: item.revision,
  patch: {metadata: {phaseOutcome: {...item.metadata.phaseOutcome, at: entered}}}});
rows = [row(19, 'factory/collision', second)];
await engine.retry();
console.log('PROBE equal timestamp stage', (await at(collision.id)).stages[0], 'then direct runEnded', await end(collision));
await queued();
// The loop has an end.`);
  const variant = edit(read('mastra/review.js'), 'if (said?.bindingId !== bindingId',
    'if (said?.to === stage || said?.bindingId !== bindingId');
  write('mastra/variant.js', edit(variant, 'Date.parse(entered) >= Date.parse(said.at)', 'Date.parse(entered) > Date.parse(said.at)'));
  for (const name of ['review', 'variant']) {
    write('probe.js', edit(test, './mastra/review.js', './mastra/' + name + '.js'));
    const log = execFileSync(process.execPath, [file('probe.js')], {
      cwd: temp, encoding: 'utf8', stdio: 'pipe', env: { ...process.env, TMPDIR: temp }
    });
    console.log(name, log.match(/^PASS /gm)?.length, 'checks passed', log.match(/^PROBE .*/gm));
  }
}

async function sandboxChecks() {
  const entries = [['nous', 'RAG_system'], ['swe-factory', 'swe-factory'], ['swe-factory-app', 'swe-factory-app']];
  const all = entries.map(([name, dir]) => ({ name, path: resolve(root, '..', dir) }));
  // Experimental shortcut for unchanged mirrors. Fall through to the original fetch on mismatch.
  const marker = 'const online = git(';
  write('mastra/compare.js', edit(read('mastra/locked-sandbox.js'), marker, `
    const remote = git('-C', source, 'for-each-ref', '--format=%(refname:strip=3) %(objectname)', 'refs/remotes/origin/')
      .split('\\n').filter(x => x && !x.startsWith('HEAD '));
    const local = git('-C', folder, 'for-each-ref', '--format=%(refname:strip=2) %(objectname)', 'refs/heads/')
      .split('\\n').filter(Boolean);
    if (remote.length && remote.length === local.length && remote.every((x,i) => x === local[i])) return folder;
    ` + marker));
  const { LockedSandbox } = await load('mastra/locked-sandbox.js');
  const { LockedSandbox: Compare } = await load('mastra/compare.js');
  const data = file('sandbox-data');
  const providers = {};
  for (const [key, projects] of Object.entries({ all, nous: all.slice(0, 1), swe: all.slice(1) })) {
    for (const [mode, Provider] of Object.entries({ baseline: LockedSandbox, comparison: Compare })) {
      const id = key + '-' + mode;
      providers[id] = new Provider({ data, projects: () => projects });
      providers[id].create({ sessionId: id });
    }
  }
  const times = {};
  for (let round = 0; round < 9; round++) {
    const keys = Object.keys(providers);
    for (const key of round % 2 ? keys : keys.reverse()) {
      for (const [kind, sessionId] of [['resume', key], ['new', key + round]]) {
        const start = performance.now();
        providers[key].create({ sessionId });
        (times[key + '-' + kind] ??= []).push(performance.now() - start);
      }
    }
  }
  for (const key of Object.keys(times).sort()) console.log(key, median(times[key]), 'ms');
}

async function bridgeChecks() {
  for (const delay of [150, 15]) {
    const name = 'mastra/dispatch-' + delay + '.js';
    write(name, edit(read('mastra/claude-code.js'), 'setTimeout(() => this.#pass(), 150)',
      'setTimeout(() => this.#pass(), ' + delay + ')') + '\nexport { Run };\n');
    const { Run } = await load(name);
    const times = [];
    for (let i = 0; i < 9; i++) {
      const run = new Run([], () => {});
      const start = performance.now();
      const calls = await new Promise(finish => {
        run.attach({res: new EventEmitter(), done: false, finish});
        run.call('view', {}, () => {});
      });
      times.push(performance.now() - start);
      assert.equal(calls.length, 1);
      run.stop();
    }
    console.log('Single call, delay', delay, 'median', median(times), 'ms');
  }
}

try {
  symlinkSync(join(root, 'node_modules'), file('node_modules'), 'dir');
  write('package.json', '{"type":"module"}');
  execFileSync(join(root, 'node_modules/.bin/tsc'), ['--noEmit', 'false', '--outDir', temp, '--rootDir', 'src'], {stdio: 'inherit'});
  process.env.HOME = temp;
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  process.env.GIT_NO_LAZY_FETCH = '1';
  process.env.GIT_ALLOW_PROTOCOL = 'file';
  process.env.MASTRA_TELEMETRY_DISABLED = '1';
  reviewChecks();
  await bridgeChecks();
  await sandboxChecks();
} finally {
  rmSync(temp, { recursive: true, force: true });
}
