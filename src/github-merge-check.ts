/** Exercise the GitHub response handling and the decision together. No network or real PRs. */
import { strict as assert } from 'node:assert';

import { mergeFacts } from './mastra/github-merge.js';
import { decide } from './mastra/merge.js';

const sha = 'a'.repeat(40);
const repo = { id: 11, default_branch: 'main' };
const request = {
  state: 'open', changed_files: 1, head: { repo, sha }, base: { repo, ref: 'main' },
  user: { login: 'owner' }, labels: [], mergeable_state: 'clean',
};
const success = { id: 42, name: 'Build', app: { id: 10 }, run_attempt: 1, status: 'completed', conclusion: 'success' };
const failed = { ...success, conclusion: 'failure' };
const objection = { user: { login: 'reader' }, state: 'CHANGES_REQUESTED' };
const fullPage = Array(100).fill({ user: { login: 'someone' }, state: 'COMMENTED' });
type Scenario = {
  pages?: unknown[]; flows?: object[]; draft?: boolean; jobs?: object[]; statuses?: object[];
  missing?: 'checks' | 'statuses' | 'workflows'; files?: object[]; moved?: object[];
  duringRead?: object;
};

async function check(label: string, expected: string, scenario: Scenario) {
  const { pages = [[]], flows = [success], draft = false, missing, jobs = [success], statuses = [], files = [{ filename: 'src/app.ts' }], moved } = scenario;
  let readFiles = false;
  const facts = await mergeFacts('made-up/sample', '7', async (_, path) => {
    const { pathname, searchParams } = new URL(path, 'https://example.invalid/');
    const offset = (Number(searchParams.get('page') ?? '1') - 1) * 100;
    const page = (key: string, values: object[]) => ({ total_count: values.length, [key]: values.slice(offset, offset + 100) });
    switch (pathname) {
      case '/pulls/7': return { ...request, changed_files: files.length, draft, ...(readFiles && scenario.duringRead) };
      case '/pulls/7/files': readFiles = true; return files;
      case '/pulls/7/reviews': return pages[Number(searchParams.get('page')) - 1];
      case `/commits/${sha}/check-runs`: return missing === 'checks' ? { total_count: 0 } : page('check_runs', jobs);
      case `/commits/${sha}/status`: return missing === 'statuses' ? { total_count: 0 } : page('statuses', statuses);
      case '/actions/runs': return missing === 'workflows' ? { total_count: 0 } : page('workflow_runs', flows);
      case `/compare/main...${sha}`: return moved ? { behind_by: 1, merge_base_commit: { sha: 'b'.repeat(40) } } : { behind_by: 0 };
      case `/compare/${'b'.repeat(40)}...main`: return { files: moved };
      default: throw new Error(`Unexpected read: ${path}`);
    }
  }, !!scenario.duringRead);
  if (expected === 'incomplete') {
    assert.equal(facts, undefined, label);
    console.log('PASS', label);
    return;
  }
  assert.ok(facts);
  const answer = decide(facts, sha, 'owner');
  if (answer.act !== expected) {
    console.error('FAIL', label, answer.act, answer.why);
    process.exitCode = 1;
    return;
  }
  console.log('PASS', label);
}

await check('empty review list', 'merge', {});
const many = Array.from({ length: 101 }, (_, id) => ({ ...success, id: id + 1, name: `job-${id}`, context: `status-${id}`, state: 'success' }));
await check('all CI collections can exceed one page', 'merge', { jobs: many, statuses: many, flows: many });
await check('a check failure on page two counts', 'owner', { jobs: [...many.slice(0, 100), { ...many[100], conclusion: 'failure' }] });
await check('a status failure on page two counts', 'owner', { statuses: [...many.slice(0, 100), { ...many[100], state: 'failure' }] });
await check('a workflow failure on page two counts', 'owner', { flows: [...many.slice(0, 100), { ...many[100], conclusion: 'failure' }] });
await check('duplicate check identities do not count as complete CI', 'wait', { jobs: [success, success] });
await check('duplicate workflow attempts do not count as complete CI', 'wait', { flows: [success, success] });
await check('confirm an unchanged draft after reading the files', 'ready', { draft: true, duringRead: {} });
await check('a hold while reading the files still counts', 'owner', { duringRead: { labels: [{ name: 'hold' }] } });
await check('a changed draft head invalidates earlier checks', 'incomplete', { draft: true, duringRead: { head: { repo, sha: 'c'.repeat(40) } } });
await check('a change to main invalidates earlier comparisons', 'incomplete', { duringRead: { base: { ...request.base, sha: 'd'.repeat(40) } } });
await check('missing draft state cannot authorize a merge', 'incomplete', { duringRead: { draft: undefined } });

// A rerun does not change the PR's head, base, draft flag or file count.
for (const draft of [true, false]) for (const restart of ['files', 'reviews']) {
  let restarted = false;
  const facts = await mergeFacts('made-up/sample', '7', async (_, path) => {
    const { pathname, searchParams } = new URL(path, 'https://example.invalid/');
    const second = searchParams.get('page') === '2';
    if (pathname === `/pulls/7/${restart}` && second) restarted = true;
    const run = restarted ? { ...success, run_attempt: 2, status: 'in_progress', conclusion: null } : success;
    switch (pathname) {
      case '/pulls/7': return { ...request, changed_files: 101, draft };
      case '/pulls/7/files': return Array.from({ length: second ? 1 : 100 }, (_, i) => ({ filename: `src/${second}-${i}.ts` }));
      case '/pulls/7/reviews': return second ? [] : fullPage;
      case `/commits/${sha}/check-runs`: return { total_count: 1, check_runs: [success] };
      case `/commits/${sha}/status`: return { total_count: 0, statuses: [] };
      case '/actions/runs': return { total_count: 1, workflow_runs: [run] };
      case `/compare/main...${sha}`: return { behind_by: 0 };
      default: throw new Error(`Unexpected read: ${path}`);
    }
  }, true);
  assert(restarted && facts);
  assert.equal(decide(facts, sha, 'owner').act, 'wait', `CI restarted on page two of ${restart} (draft=${draft})`);
}
console.log('PASS a rerun during file or review pagination stops both ready and merge');

await check('first review page missing', 'wait', { pages: [null] });
await check('last review page missing on a draft', 'wait', { pages: [fullPage, null], draft: true });
await check('invalid page shape', 'wait', { pages: [{}] });
await check('last review page empty', 'merge', { pages: [fullPage, []] });
await check('changes requested on page two', 'owner', { pages: [fullPage, [objection]] });
await check('a later approval clears an objection', 'merge', { pages: [[objection, { ...objection, state: 'APPROVED' }]] });
await check('failed workflow with green jobs', 'owner', { flows: [failed] });
await check('cancelled workflow cannot mark a draft ready', 'owner', { flows: [{ ...failed, conclusion: 'cancelled' }], draft: true });
await check('unrecognized conclusion', 'wait', { flows: [{ ...failed, conclusion: 'unknown' }] });
await check('unfinished workflow', 'wait', { flows: [{ ...success, status: 'queued' }] });
await check('a rerun of the same run can pass', 'merge', { flows: [{ ...success, run_attempt: 2 }, failed] });
await check('a different run of the same name cannot clear a failure', 'owner', { flows: [failed, { ...success, id: 43, run_attempt: 2 }] });
await check('a passing workflow alone cannot replace checks', 'wait', { jobs: [] });
await check('unreadable review row', 'wait', { pages: [[{}]] });
await check('an unknown review state cannot hide a request', 'wait', { pages: [[{ ...objection, state: 'UNKNOWN' }]] });
await check('comments and pending reviews do not clear an objection', 'owner', { pages: [[objection, { ...objection, state: 'COMMENTED' }, { ...objection, state: 'PENDING' }]] });
await check('anonymous reviews do not cancel each other', 'owner', { pages: [[{ ...objection, user: null }, { user: null, state: 'APPROVED' }]] });
await check('reused login does not transfer a review', 'owner', { pages: [[{ ...objection, user: { id: 1, login: 'name' } }, { user: { id: 2, login: 'name' }, state: 'APPROVED' }]] });
await check('a renamed reviewer keeps the same ID', 'merge', { pages: [[{ ...objection, user: { id: 1, login: 'before' } }, { user: { id: 1, login: 'after' }, state: 'APPROVED' }]] });
await check('a login-only reviewer can approve after case changes', 'merge', { pages: [[objection, { user: { login: 'Reader' }, state: 'APPROVED' }]] });
const passed = { id: 3, context: 'build', state: 'success' };
for (const missing of ['checks', 'statuses', 'workflows'] as const) {
  await check(`an absent ${missing} list is incomplete even at count zero`, 'wait', { missing, statuses: [passed] });
}
await check('each file must have a name', 'owner', { files: [{ filename: 'src/app.ts' }, {}] });
await check('a list is not a workflow conclusion', 'wait', { flows: [{ ...success, conclusion: ['success'] }] });
const rename = { filename: 'src/updated.ts', status: 'renamed' };
await check('renames need the old PR path', 'owner', { files: [rename] });
await check('renames need the old main branch path', 'owner', { moved: [rename] });
await check('an old path on main can overlap the PR', 'owner', { moved: [{ ...rename, previous_filename: 'src/app.ts' }] });
await check('an unrelated rename is fine', 'merge', { moved: [{ ...rename, previous_filename: 'src/other.ts' }] });
await check('duplicate files cannot hide missing pages', 'owner', { files: [{ filename: 'src/pass.ts' }, { filename: 'src/pass.ts' }] });
await check('malformed reviewer IDs cannot fall back to a shared login', 'wait', { pages: [[
  { ...objection, user: { id: '1', login: 'reader' } }, { user: { id: '2', login: 'reader' }, state: 'APPROVED' },
]] });
await check('a missing attempt cannot be overruled by a success', 'wait', { flows: [{ ...failed, run_attempt: null }, success] });
await check('a status must identify its context', 'wait', { jobs: [], statuses: [{ id: 3, state: 'success' }] });
await check('a status must identify its attempt', 'wait', { jobs: [], statuses: [{ context: 'lint', state: 'success' }] });
await check('a status with a context and ID can be the only job', 'merge', { jobs: [], statuses: [passed] });
const cancelled = { ...success, id: 41, conclusion: 'cancelled' };
await check('unnamed jobs cannot count as a rerun', 'wait', { jobs: [{ ...cancelled, name: undefined }, { ...success, name: undefined }] });
await check('a nonnumeric job ID cannot count as a rerun', 'wait', { jobs: [{ ...cancelled, id: '41' }, success] });
await check('unknown apps cannot cancel one another’s checks', 'owner', { jobs: [{ ...cancelled, app: null }, { ...success, app: null }] });
await check('the same identified job can replace its cancelled run', 'merge', { jobs: [cancelled, success] });
