/**
 * Checks which Linear issues stay out because a card of the retired engine stands for them. Everything is made up.
 * Give a factory.db to also count its real cards: they are only read.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { mock } from 'node:test';

import { ReadOnlyLinear } from './mastra/linear.js';
import { SweFactory } from './mastra/swe-factory.js';

let bad = 0;
const ok = (name: string, good: unknown, detail: unknown = '') => {
  if (!good) bad++;
  console.log(good ? 'PASS' : 'FAIL', name, good ? '' : JSON.stringify(detail));
};
const card = (integrationId: string, board: string, issue?: string) => ({ board, externalSource: { integrationId }, metadata: issue ? { issue } : null });
const run = async (cards: unknown[]) => {
  const data = mkdtempSync(join(tmpdir(), 'old-jobs-check-'));
  const db = new DatabaseSync(join(data, 'factory.db'));
  db.exec("create table member (organizationId, userId, role); insert into member values ('o', 'u', 'owner')");
  db.close();
  const engine = new SweFactory({ data, factories: [{ name: 'A', projects: ['a'] }], folders: [{ name: 'a', path: '~/a', base: 'main' }] });
  let before = '';
  try { engine.issues(); } catch (error) { before = (error as Error).message; }
  const made = async (input: any) => ({ id: 'x', ...input });
  engine.routes({
    runtime: { workItems: { listShared: async () => cards, upsert: () => ok('no card is written', false), delete: () => ok('no card is deleted', false) } },
    storage: {
      projects: { list: async () => [], create: made },
      sourceControl: {
        installations: { upsert: made }, repositories: { upsert: made }, connections: { list: async () => [], create: made },
        projectRepositories: { list: async () => [], link: made },
      },
    },
  } as never);
  await engine.start();
  return { engine, before };
};

const { engine, before } = await run([
  card('swe-factory', 'work', 'GOO-1'), card('swe-factory', 'jobs', 'GOO-2'), card('linear', 'work', 'GOO-3'), card('swe-factory', 'work'),
]);
ok('refuses to guess before the cards were read', /not been read/.test(before), before);
ok('only an old job on another board stands for its issue', [...engine.issues()].join() === 'GOO-1', [...engine.issues()]);
ok('a project path starts at the owner\'s home folder', engine.projects()[0]!.path.startsWith('/Users/'), engine.projects());

const linear = new ReadOnlyLinear({ clientId: 'a', clientSecret: 'b', taken: () => engine.issues() });
ok('Linear is asked for reading only', new URL(linear.buildAuthorizeUrl('s', 'http://localhost/x')).searchParams.get('scope') === 'read');

// While Linear is answering, another request puts this issue on the board.
for (const method of ['listItems', 'listIssues'] as const) {
  let taken = new Set<string>();
  const racing = new ReadOnlyLinear({ clientId: 'a', clientSecret: 'b', taken: () => taken });
  mock.method(racing as any, 'loadConnection', async () => ({ accessToken: 'made-up' }));
  mock.method(racing as any, 'getFreshAccessToken', async () => 'made-up');
  mock.method(racing as any, 'listActiveIssues', async () => {
    await Promise.resolve();
    taken = new Set(['GOO-42']);
    return { issues: [{ id: 'issue-42', projectId: 'project', identifier: 'GOO-42', title: 'Already taken' },
      { id: 'issue-43', projectId: 'project', identifier: 'GOO-43', title: 'Still available' }], nextCursor: null };
  });
  const input = { orgId: 'o', connection: { type: 'oauth', accessToken: 'made-up' }, sourceIds: ['project'] };
  const page = await (racing.intake[method] as any)(input);
  const values = method === 'listItems' ? page.items.map((item: any) => item.metadata.identifier) : page.issues.map((item: any) => item.identifier);
  ok(`Linear ${method} filters against the board after the page arrives`, values.join() === 'GOO-43', values);
  mock.restoreAll();
}

if (process.argv[2]) {
  const db = new DatabaseSync(process.argv[2], { readOnly: true });
  const rows = db.prepare('select b.board, b.metadata, s.integration_id as id from factory_board_items b join factory_work_item_sources s on s.work_item_id = b.work_item_id').all() as any[];
  const real = await run(rows.map(row => ({ board: row.board, externalSource: { integrationId: row.id }, metadata: JSON.parse(row.metadata ?? 'null') })));
  console.log(`${rows.length} real cards, ${real.engine.issues().size} issues stay out:`, [...real.engine.issues()].sort().join(' '));
}
console.log(bad ? `${bad} FAILED` : 'All passed.');
process.exit(bad ? 1 : 0);
