/** Checks when an approved pull request is merged. Everything is made up: no network, no GitHub, no real data. */
import { existsSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { decide, judge, Merger, replaced, type MergeFacts } from './mastra/merge.js';

let bad = 0;
const ok = (name: string, good: unknown, detail: unknown = '') => {
  if (!good) bad++;
  console.log(good ? 'PASS' : 'FAIL', name, good ? '' : JSON.stringify(detail));
};

const commit = 'a'.repeat(40);
const good: MergeFacts = {
  repositoryId: 11, open: true, draft: false, own: true, author: 'owner', title: 'Made-up change', body: 'Fixes X-1', labels: [], headSha: commit,
  state: 'clean', files: ['backend/src/search.py', 'frontend/src/App.tsx'], checks: [{ name: 'Tests', state: 'green' }], objections: [], moved: [],
  ciRevision: ['job:8', 'run:1:1', 'status:lint:3'],
};
const is = (name: string, act: string, more: Partial<MergeFacts>) => {
  const answer = decide({ ...good, ...more }, commit, 'Owner');
  ok(`${name}: ${act}`, answer.act === act, answer);
};
is('approved and green', 'merge', {});
is('a draft', 'ready', { draft: true });
is('a newer commit', 'owner', { headSha: 'b'.repeat(40) });
is('another repository or branch', 'owner', { own: false });
is('another author', 'owner', { author: 'someone' });
is('no author', 'owner', { author: null });
is('a hold label', 'owner', { labels: ['Do not merge'] });
is('changes asked for on GitHub', 'owner', { objections: ['someone'] });
is('text that skips the checks', 'owner', { body: 'x [skip ci]' });
is('an unreadable list of files', 'owner', { files: undefined });
is('no files', 'owner', { files: [] });
is('a failed check', 'owner', { checks: [{ name: 'Tests', state: 'green' }, { name: 'Gate', state: 'failed' }] });
is('a failed check on a draft', 'owner', { draft: true, checks: [{ name: 'Gate', state: 'failed' }] });
is('a running check', 'wait', { checks: [{ name: 'Tests', state: 'pending' }] });
is('no checks', 'wait', { checks: [] });
is('conflicts', 'owner', { state: 'dirty' });
for (const state of ['blocked', 'unknown', 'behind', 'unstable']) is(`GitHub says ${state}`, 'wait', { state });
is('the main branch changed the same file', 'owner', { moved: ['frontend/src/App.tsx'] });
is('the main branch changed other files', 'merge', { moved: ['docs/a.md'] });
is('unknown changes in the main branch', 'owner', { moved: undefined });
for (const file of [
  'supabase/migrations/20260101_x.sql', 'backend/alembic/versions/1.py', 'database/schema.sql', '.github/workflows/test-pipeline.yml', 'infrastructure/helm/a/values.yaml',
  'config/docker-compose/docker-compose.prod.yml', 'docker-compose.yml', 'compose.yaml', 'backend/Dockerfile', '.env.nous-home.example', '.infisical.json', '.gitleaks.toml',
  'backend/docker/start-production.sh', '.macroscope/check-run-agents/a.md', '.travis.yml', 'payload/agents/a.md', 'skills/a/SKILL.md', '.codex/config.toml', 'codex/hooks.json', 'Tools/package.sh', 'scripts/ci/run.sh', 'scripts/deploy_dev.sh', 'vercel.json', 'trigger.config.ts', 'CLAUDE.md', 'backend/AGENTS.md', 'AGENTS.override.md', '.claude/settings.json', 'Makefile', 'deployment/a.txt', '.pre-commit-config.yaml',
]) is(file, 'owner', { files: ['frontend/src/App.tsx', file] });
for (const file of ['backend/src/config/settings.py', 'frontend/src/lib/supabase/client.ts', 'docs/deploy.md', 'backend/tests/test_secret_scan.py']) console.log('NOTE', file, decide({ ...good, files: [file] }, commit, 'owner').act);

ok('a cancelled check is not green', judge('cancelled') === 'failed' && judge(null) === 'pending' && judge('success') === 'green');
const old = { id: 1, name: 'Tests', conclusion: 'cancelled', app: { id: 5 } };
ok('unless the same check ran again', replaced(old, [old, { ...old, id: 2, conclusion: 'success' }]) && !replaced(old, [old, { ...old, id: 2, name: 'Other' }]) && !replaced({ ...old, conclusion: 'failure' }, [old, { ...old, id: 2 }]));

// The rounds.
const data = mkdtempSync(join(tmpdir(), 'merge-check-'));
const reviews = (...numbers: string[]) => ({
  approved: () => numbers.map(pullRequestId => ({ sourceId: 'made-up/sample', pullRequestId, verdicts: [] })),
  verdicts: () => [],
});
const done: string[] = [];
let facts: Record<string, MergeFacts | undefined> = { 1: good, 2: good }, waits = true, reads = 0, during = () => {};
const merger = new Merger({
  data,
  reviews: reviews('1', '2'),
  commit: async () => (waits ? commit : undefined),
  facts: async (_source, number) => {
    reads++;
    during();
    return facts[number];
  },
  owner: async () => 'owner', second: async () => ({ state: 'approved' }) as any,
  ready: async (_source, number) => void done.push(`ready ${number}`),
  merge: async (_source, number, sha) => {
    if (number === '2') throw new Error('GitHub refused.');
    done.push(`merge ${number} ${sha === commit}`);
    facts[number] = { ...good, open: false };
  },
});
const log = () => (existsSync(join(data, 'logs', 'merges.log')) ? readFileSync(join(data, 'logs', 'merges.log'), 'utf8') : '');
const turn = (text: string) => writeFileSync(join(data, 'merge.json'), text);
await merger.round();
ok('without a setting it is off, and GitHub is not even read', !done.length && !reads);
for (const text of ['{"mode": "off"}', '{"mode": true}', 'broken']) {
  turn(text);
  await merger.round();
}
ok('anything but a plain yes is off', !done.length && !reads);
turn('{"mode": "try"}');
await merger.round();
ok('a trial only logs', !done.length && /#1 would be merged at a{40}/.test(log()), { done, log: log() });
turn('{"mode": "on"}');
waits = false;
await merger.round();
ok('a card that does not wait as approved is left alone', !done.length);
waits = true;
during = () => turn('{"mode": "off"}');
await merger.round();
ok('turned off while GitHub was read: nothing happens', !done.length);
during = () => {};
turn('{"mode": "on"}');
await Promise.all([merger.round(), merger.round()]);
ok('one merge in a round, of the reviewed commit', done.join() === 'merge 1 true', done);
await merger.round();
await merger.round();
ok('a refusal is logged once and the first one is not merged again', done.length === 1 && log().match(/failed: GitHub refused/g)?.length === 1 && /#1 MERGED/.test(log()), { done, log: log() });
facts = { 2: { ...good, draft: true } };
await merger.round();
ok('a draft is first marked ready, and not merged in that round', done.at(-1) === 'ready 2' && done.length === 2, done);
facts = { 2: { ...good, files: ['supabase/migrations/1.sql'] } };
await merger.round();
ok('a migration waits for the owner, and the log says why', done.length === 2 && /needs you: It changes supabase\/migrations\/1\.sql/.test(log()), log());

facts = { 1: { ...good }, 2: { ...good } };
const clock = Date.now, count = done.length;
await merger.round();
ok('a closed pull request is not looked at again at once', done.length === count);
Date.now = () => clock() + 2 * 60 * 60_000;
await merger.round();
ok('but it is later, and a failed one does not hold it up', done.length === count + 1 && done.at(-1) === 'merge 1 true', done);
Date.now = clock;
facts = { 2: { ...good }, 3: { ...good } };
let tried = 0;
const slow = new Merger({
  data, reviews: reviews('2', '3'), commit: async () => commit, facts: async (_source, number) => facts[number],
  owner: async () => 'owner', second: async () => ({ state: 'approved' }) as any, ready: async () => {}, merge: async () => { tried++; throw new Error('No answer.'); },
});
await slow.round();
ok('no second merge in a round when GitHub does not answer the first', tried === 1, tried);

const attempts: string[] = [];
const retry = new Merger({
  data, reviews: reviews('1', '2'), commit: async () => commit, facts: async () => good,
  owner: async () => 'owner', second: async () => ({ state: 'approved' }) as any, ready: async () => {},
  merge: async (_, number) => {
    attempts.push(number);
    if (number === '1' || attempts.length === 2) throw new Error('No answer.');
  },
});
for (let i = 0; i < 4; i++) await retry.round();
ok('two failures rotate so the second PR can recover', attempts.join() === '1,2,1,2', attempts);

// A second opinion can finish after GitHub or the local board has changed.
const changes: [string, boolean, Partial<MergeFacts> | undefined, string?][] = [
  ['hold', false, { labels: ['hold'] }],
  ['objection', false, { objections: ['other'] }],
  ['incomplete reviews', false, { objections: undefined }],
  ['new check', false, { checks: [{ name: 'Tests', state: 'pending' }] }],
  ['a new green workflow attempt', false, { ciRevision: ['job:8', 'run:1:2', 'status:lint:3'] }],
  ['a new green job on a draft', true, { ciRevision: ['job:9', 'run:1:1', 'status:lint:3'] }],
  ['a replacement green status', false, { ciRevision: ['job:8', 'run:1:1', 'status:lint:4'] }],
  ['closed', false, { open: false }],
  ['missing', false, undefined],
  ['repository changed', false, { repositoryId: 12 }],
  ['back to draft', false, { draft: true }],
  ['no longer draft', true, { draft: false }],
  ['draft head changed', true, { headSha: 'b'.repeat(40) }],
  ['unchanged draft', true, {}, 'ready'],
  ['unchanged PR', false, {}, 'merge'],
];
for (const [name, draft, change, expected = ''] of changes) {
  let remote: MergeFacts | undefined = { ...good, draft }, reads = 0, opinions = 0;
  const sent: string[] = [];
  await new Merger({
    data, reviews: reviews('7'), commit: async () => commit,
    facts: async () => { reads++; return remote; },
    owner: async () => 'owner',
    second: async () => {
      opinions++;
      remote = change && { ...good, draft, ...change };
      return { state: 'approved' } as any;
    },
    ready: async () => void sent.push('ready'), merge: async () => void sent.push('merge'),
  }).round();
  ok(`fresh decision after review: ${name}`, reads === 2 && opinions === 1 && sent.join() === expected, { reads, opinions, sent });
}

// A switch applies to work that has not started yet, including a paid second opinion.
for (const [point, expected] of [
  ['facts', 'facts'], ['owner', 'facts,owner'], ['opinion', 'facts,owner,opinion'],
  ['trial', 'facts'], ['refresh', 'facts,owner,opinion,refresh'], ['final check', 'facts,owner,opinion,refresh,final check'],
]) {
  const actions: string[] = [];
  let checked = false;
  turn(JSON.stringify({ mode: point === 'trial' ? 'try' : 'on' }));
  const switchAt = (step: string) => {
    actions.push(step);
    if (step === point) turn('{"mode":"off"}');
    if (step === 'facts' && point === 'trial') turn('{"mode":"on"}');
  };
  await new Merger({
    data, reviews: reviews('1', '2'),
    commit: async () => {
      if (checked) switchAt('final check');
      checked = true;
      return commit;
    },
    facts: async () => { switchAt(checked ? 'refresh' : 'facts'); return good; },
    owner: async () => { switchAt('owner'); return 'owner'; },
    second: async () => { switchAt('opinion'); return { state: 'approved' } as any; },
    ready: async () => switchAt('ready'), merge: async () => switchAt('merge'),
  }).round();
  ok(`changing mode during ${point} stops this round before further work`, actions.join() === expected, actions);
}

turn('{"mode":"on"}');
const restarted: string[] = [];
let switched = false;
const toggle = new Merger({
  data, reviews: reviews('6'), commit: async () => commit, facts: async () => good,
  owner: async () => {
    if (!switched) {
      switched = true;
      for (const mode of ['off', 'on']) {
        writeFileSync(join(data, 'merge.json.new'), JSON.stringify({ mode }));
        renameSync(join(data, 'merge.json.new'), join(data, 'merge.json'));
      }
    }
    return 'owner';
  },
  second: async () => { restarted.push('review'); return { state: 'approved' } as any; },
  ready: async () => {}, merge: async () => { restarted.push('merge'); },
});
await toggle.round();
ok('an off and on switch cancels the old round', restarted.length === 0, restarted);
await toggle.round();
ok('a new round can use the new setting', restarted.join() === 'review,merge', restarted);

let requests = 0, merges = 0;
const unavailable = new Merger({
  data, reviews: reviews('8'), commit: async () => commit, facts: async () => ++requests === 1 ? undefined : good,
  owner: async () => 'owner', second: async () => ({ state: 'approved' }) as any,
  ready: async () => {}, merge: async () => { merges++; },
});
await unavailable.round();
await unavailable.round();
ok('a missing PR is checked next round instead of being cached as closed for an hour', requests === 3 && merges === 1, { requests, merges });

console.log(bad ? `${bad} FAILED` : 'All passed.');
process.exit(bad ? 1 : 0);
