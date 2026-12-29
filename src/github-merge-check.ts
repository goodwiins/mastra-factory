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
const success = { id: 42, name: 'Build', run_attempt: 1, status: 'completed', conclusion: 'success' };
const failed = { ...success, conclusion: 'failure' };
const objection = { user: { login: 'reader' }, state: 'CHANGES_REQUESTED' };
const fullPage = Array(100).fill({ user: { login: 'someone' }, state: 'COMMENTED' });
type Scenario = {
  pages?: unknown[]; flows?: object[]; draft?: boolean; noJobs?: boolean;
  missing?: 'checks' | 'statuses' | 'workflows'; files?: object[];
};

async function check(label: string, expected: string, { pages = [[]], flows = [success], draft = false, noJobs, missing, files = [{ filename: 'src/app.ts' }] }: Scenario) {
  const facts = await mergeFacts('made-up/sample', '7', async (_, path) => {
    const { pathname, searchParams } = new URL(path, 'https://example.invalid/');
    switch (pathname) {
      case '/pulls/7': return { ...request, changed_files: files.length, draft };
      case '/pulls/7/files': return files;
      case '/pulls/7/reviews': return pages[Number(searchParams.get('page')) - 1];
      case `/commits/${sha}/check-runs`: return missing === 'checks' ? { total_count: 0 } : { total_count: noJobs ? 0 : 1, check_runs: noJobs ? [] : [success] };
      case `/commits/${sha}/status`: return missing === 'statuses' ? { total_count: 0 } : missing === 'checks'
        ? { total_count: 1, statuses: [{ context: 'build', state: 'success' }] } : { total_count: 0, statuses: [] };
      case '/actions/runs': return missing === 'workflows' ? { total_count: 0 } : { total_count: flows.length, workflow_runs: flows };
      case `/compare/main...${sha}`: return { behind_by: 0 };
      default: throw new Error(`Unexpected read: ${path}`);
    }
  });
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
await check('a passing workflow alone cannot replace checks', 'wait', { noJobs: true });
await check('unreadable review row', 'wait', { pages: [[{}]] });
await check('an unknown review state cannot hide a request', 'wait', { pages: [[{ ...objection, state: 'UNKNOWN' }]] });
await check('comments and pending reviews do not clear an objection', 'owner', { pages: [[objection, { ...objection, state: 'COMMENTED' }, { ...objection, state: 'PENDING' }]] });
await check('anonymous reviews do not cancel each other', 'owner', { pages: [[{ ...objection, user: null }, { user: null, state: 'APPROVED' }]] });
await check('reused login does not transfer a review', 'owner', { pages: [[{ ...objection, user: { id: 1, login: 'name' } }, { user: { id: 2, login: 'name' }, state: 'APPROVED' }]] });
await check('a renamed reviewer keeps the same ID', 'merge', { pages: [[{ ...objection, user: { id: 1, login: 'before' } }, { user: { id: 1, login: 'after' }, state: 'APPROVED' }]] });
await check('a login-only reviewer can approve after case changes', 'merge', { pages: [[objection, { user: { login: 'Reader' }, state: 'APPROVED' }]] });
for (const missing of ['checks', 'statuses', 'workflows'] as const) {
  await check(`an absent ${missing} list is incomplete even at count zero`, 'wait', { missing });
}
await check('each file must have a name', 'owner', { files: [{ filename: 'src/app.ts' }, {}] });
await check('a list is not a workflow conclusion', 'wait', { flows: [{ ...success, conclusion: ['success'] }] });
