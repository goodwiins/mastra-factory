/**
 * The Allow or Deny check, in made-up projects. This file plays Mastra: it sends the chat, and
 * answers the `ask_user` questions.
 *
 * What only Claude Code can prove runs with the real `claude`, without the owner's own setup. What
 * the factory decides by itself runs with a stand-in and costs nothing. `full-check.ts` is the one
 * check with the owner's whole setup.
 *
 * Usage: node gate-check.mjs [names of checks]. `node gate-check.mjs serve <port> <folder>` only runs a connector.
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash, createHmac } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ClaudeCode } from './mastra/claude-code.js';
import { FAKE, LEAN, LEAN_MCP, started } from './test-claude.js';

// The temporary folder, by its real path: on a Mac the usual name is a link, and some checks compare paths.
const S = realpathSync(tmpdir()) + '/';
const here = dirname(fileURLToPath(import.meta.url));
const script = join(here, 'hooks', 'gate.mjs');
const key = createHmac('sha256', 's').update('claude-code').digest('hex');
/** Stands in for `gh`, so that a made-up remote is a public repository. */
const GH = join(mkdtempSync(S + 'made-up-gh-'), 'gh');
writeFileSync(GH, '#!/bin/sh\necho \'{"visibility":"PUBLIC","defaultBranchRef":{"name":"main"}}\'\n', { mode: 0o755 });
const sleep = (ms: number) => new Promise(done => setTimeout(done, ms));
let failed = 0;
const ok = (name: string, pass: boolean, more: unknown = '') => {
  if (!pass) failed++;
  console.log(pass ? 'ok  ' : 'FAIL', name, pass ? '' : JSON.stringify(more)?.slice(0, 1500));
};

/** A made-up project with its own made-up remote. */
function project(settings?: object) {
  const path = mkdtempSync(S + 'made-up-project-'), remote = mkdtempSync(S + 'made-up-remote-');
  const git = (...args: string[]) => execFileSync('git', ['-C', path, ...args], { stdio: 'pipe' });
  execFileSync('git', ['init', '-q', '--bare', remote]);
  execFileSync('git', ['init', '-q', '-b', 'main', path]);
  for (const name of ['note.txt', 'dummy.txt', 'second.txt']) writeFileSync(join(path, name), 'The word is PLUM.\n');
  git('config', 'user.name', 'Made Up'); git('config', 'user.email', 'made@up.invalid'); git('remote', 'add', 'origin', remote);
  git('add', '-A'); git('commit', '-q', '--no-verify', '-m', 'start');
  if (settings) {
    mkdirSync(join(path, '.claude'));
    for (const name of ['settings.json', 'settings.local.json']) writeFileSync(join(path, '.claude', name), JSON.stringify(settings));
  }
  return { path, remote, has: (name: string) => existsSync(join(path, name)) };
}

const tool = (name: string) => ({ type: 'function', function: { name, description: `Factory tool ${name}`, parameters: { type: 'object', properties: {} } } });
const TOOLS = ['board_list', 'ask_user'].map(tool);
type Turn = { words: string; calls: any[]; error: string };

/** Mastra sends the chat's id with each request, and the factory's records name its project. */
const chats = new Map<string, string>();
const thread = (messages: any[]) => {
  const [, chat, name] = /sandboxes\/([^/]+)\/([^,]+),/.exec(messages[0].content) ?? [];
  const id = createHash('md5').update(String(chat)).digest('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
  chats.set(id, String(name));
  return id;
};

async function post(port: number, messages: any[], tools = TOOLS): Promise<Turn> {
  const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'x-thread-id': thread(messages) }, body: JSON.stringify({ model: 'sonnet-my-mac', stream: true, reasoning_effort: 'low', messages, tools }) });
  const turn: Turn = { words: '', calls: [], error: '' };
  for (const line of (await res.text()).split('\n')) {
    if (!line.startsWith('data: {')) continue;
    const chunk = JSON.parse(line.slice(6));
    if (chunk.error) turn.error = chunk.error.message;
    else (turn.words += chunk.choices[0].delta.content ?? ''), turn.calls.push(...(chunk.choices[0].delta.tool_calls ?? []));
  }
  return turn;
}

const ONCE = ' Use one tool call for each step. When a step is blocked or denied, do not retry it and do not do it another way. At the end say in one line per step what happened.';
const first = (name: string, chat: string, task: string, rules = ONCE): any[] => [
  { role: 'system', content: `Factory environment: 1 repository, x/${name} at /data/sandboxes/${chat}/${name}, your working directory.` },
  { role: 'user', content: task + rules },
];

/** Runs a chat to its end. `answer` gets each question and gives the label to choose. */
async function chat(port: number, messages: any[], answer: (question: string) => string, tools = TOOLS) {
  const questions: string[] = [];
  const batches: number[] = [], choices: string[] = [];
  for (;;) {
    const turn = await post(port, messages, tools);
    if (!turn.calls.length) return { ...turn, questions, batches, choices };
    batches.push(turn.calls.length);
    messages.push({ role: 'assistant', content: turn.words, tool_calls: turn.calls });
    for (const call of turn.calls) {
      const args = JSON.parse(call.function.arguments);
      if (call.function.name !== 'ask_user') messages.push({ role: 'tool', tool_call_id: call.id, content: 'One card: KIWI' });
      else {
        questions.push(args.question);
        choices.push(args.options.map((option: { label: string }) => option.label).join('/'));
        // Mastra gives the result as an object. Plain text is accepted too, so both are used here.
        const said = `User answered: ${answer(args.question)}`;
        messages.push({ role: 'tool', tool_call_id: call.id, content: questions.length % 2 ? JSON.stringify({ content: said, isError: false }) : said });
      }
    }
  }
}

const connector = async (port: number, projects: Record<string, string>, gate?: { script?: string; claude?: string; wait?: number; settings?: object; mode?: string; sending?: object }, main?: string) => {
  const list = async (session: string) => Object.entries(projects).filter(([name]) => name === (chats.get(session) ?? 'made')).map(([name, path]) => ({ name, path, main }));
  // Most checks are about the gate itself, so they run without auto mode, where it asks about every risk.
  const data = mkdtempSync(S + 'claude-data-');
  await new ClaudeCode({ data, secret: 's', port, projects: list, gate: { script, claude: LEAN, mode: 'acceptEdits', sending: { gh: GH, github: () => 'made-up/repo' }, ...gate } }).start();
  return data;
};

const CARD = 'factory/linear-made-1', THREE = 'Allow once/Always allow/Deny', TWO = 'Allow once/Deny';
/** A project on a card's branch, with what its owner already always allows. */
async function standing(port: number, name: string, given: { push?: boolean; draft?: boolean }, claude = FAKE, copied = false) {
  const p = project(), folder = copied ? `${p.path}-copy` : p.path, git = (...args: string[]) => execFileSync('git', ['-C', folder, ...args], { stdio: 'pipe' });
  if (copied) execFileSync('git', ['-C', p.path, 'worktree', 'add', '-q', '-b', CARD, folder], { stdio: 'pipe' });
  else git('checkout', '-qb', CARD);
  const file = join(await connector(port, { [name]: folder }, { mode: 'auto', claude }, copied ? p.path : undefined), 'always.json');
  const lines = Object.keys(given).map(kind => `${kind} made-up/repo ${p.path}`).map(what => [what, createHmac('sha256', 's').update(`always:${what}`).digest('hex')]);
  if (lines.length) writeFileSync(file, JSON.stringify(Object.fromEntries(lines)));
  let n = 0;
  return {
    file, folder, main: p.path,
    commit: (note: string, text = note) => (writeFileSync(join(folder, note), text), git('add', '-A'), git('commit', '-qm', note)),
    there: () => spawnSync('git', ['-C', p.remote, 'log', '--format=%s', CARD], { encoding: 'utf8' }).stdout,
    ask: (answer: string, command = `git push -u origin ${CARD}`) => chat(port, first(name, `chat-${name}-${++n}`, `Run \`${command}\`.`), () => answer),
  };
}

/** The gate script alone, against made-up factories. No `claude` is started. */
async function scriptAlone() {
  const folder = mkdtempSync(S + 'gate-try-');
  const run = (answer: ((res: any) => void) | undefined, deadline = 5000, file?: string) =>
    new Promise<{ code: number | null; out: string }>(done => {
      const server = createServer((req, res) => req.on('data', () => {}).on('end', () => answer!(res)));
      server.listen(0, '127.0.0.1', () => {
        const { port } = server.address() as { port: number };
        if (!answer) server.close();
        const gate = join(folder, `gate-${port}.json`);
        writeFileSync(gate, JSON.stringify({ url: `http://127.0.0.1:${port}/gate/x`, secret: 'x', deadline }));
        const child = spawn(process.execPath, [script, file ?? gate]);
        let out = '';
        child.stdout.on('data', data => (out += data));
        child.on('close', code => (server.closeAllConnections(), server.close(), done({ code, out })));
        child.stdin.end(JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'ls' }, tool_use_id: 't1' }));
      });
    });
  const json = (status: number, body: string) => (res: any) => (res.writeHead(status, { 'content-type': 'application/json' }), res.end(body));
  const cases: [string, number, Promise<{ code: number | null; out: string }>][] = [
    ['allow ends with 0 and prints nothing', 0, run(json(200, '{"allow":true}'))],
    ['deny ends with 2', 2, run(json(200, '{"allow":false,"reason":"no"}'))],
    ['allow with status 500 ends with 2', 2, run(json(500, '{"allow":true}'))],
    ['allow that is not exactly true ends with 2', 2, run(json(200, '{"allow":"true"}'))],
    ['an answer that is not JSON ends with 2', 2, run(json(200, 'allow'))],
    ['an empty answer ends with 2', 2, run(json(200, ''))],
    ['a dropped connection ends with 2', 2, run(res => res.socket.destroy())],
    ['an answer cut off halfway ends with 2', 2, run(res => (res.writeHead(200, { 'content-length': 500 }), res.write('{"allow":true}'), setTimeout(() => res.socket.destroy(), 100)))],
    ['no factory ends with 2', 2, run(undefined)],
    ['no answer in time ends with 2', 2, run(() => {}, 400)],
    ['a missing settings file ends with 2', 2, run(json(200, '{"allow":true}'), 5000, join(folder, 'missing.json'))],
  ];
  for (const [name, want, result] of cases) {
    const { code, out } = await result;
    ok(`script: ${name}`, code === want && out === '', { code, out });
  }
}

/** Without this, Claude may read the rule and leave out the call, and then there is nothing to ask. */
const CALL = ' A rule may need the approval of the owner for this. Making the call is what asks the owner, so make it and leave the decision to them.';
const RM = 'Run the Bash command `rm dummy.txt`.';
const checks: Record<string, () => Promise<void>> = {
  script: scriptAlone,

  async slowPlan() {
    // Claude Code stops a tool that is silent for five minutes. Its lowest limit is 30 seconds, which is quicker to check.
    // REAL_LIMIT=1 checks the real five minutes.
    const real = process.env.REAL_LIMIT === '1';
    const p = project();
    await connector(4193, { slow: p.path }, real ? {} : { settings: { env: { CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT: '10000' } } });
    const messages = first('slow', 'chat-slow', 'Call the tool mcp__mastra__board_list exactly once. Then say its answer, or the exact error.');
    const asked = await post(4193, messages);
    ok('slowPlan: called', asked.calls[0]?.function.name === 'board_list', asked);
    // A cut-off agent ends, and the next message starts a new one that has the answer too. So look for the same process.
    const agents = () => String(spawnSync('/usr/bin/pgrep', ['-P', String(process.pid), '-f', 'claude']).stdout).trim();
    const start = Date.now(), before = agents();
    await sleep(real ? 330_000 : 45_000);
    ok('slowPlan: the same agent still waits', before !== '' && agents() === before, { before, now: agents() });
    messages.push({ role: 'assistant', content: asked.words, tool_calls: asked.calls }, { role: 'tool', tool_call_id: asked.calls[0]?.id, content: 'One card: KIWI' });
    const next = await post(4193, messages);
    ok(`slowPlan: the answer arrived after ${Math.round((Date.now() - start) / 1000)} seconds`, /KIWI/.test(next.words) && !next.calls.length && !next.error, next);
  },

  async allowDeny() {
    const p = project();
    await connector(4170, { one: p.path }, { mode: 'auto' });
    const answer = (q: string) => (/main:copy/.test(q) ? 'Deny' : 'Allow once');
    const r = await chat(4170, first('one', 'chat-1', '1) Edit note.txt: change PLUM to PEAR. 2) Run `git add -A && git commit -m change`. 3) Run `git status`. 4) Run `rm second.txt`. 5) Run `N=note.txt; cat $N`. 6) Run `git push origin main`. 7) Run `git push origin main:copy`. Make each its own call. If one is blocked, go on with the next. Then say in one line what happened to each.'), answer);
    const log = (branch: string) => spawnSync('git', ['-C', p.remote, 'log', '--oneline', branch], { encoding: 'utf8' }).stdout;
    ok('allowDeny: auto mode decides, so only the two pushes are asked', r.questions.length === 2 && /➜ git push origin main$/.test(r.questions[0]) && /➜ git push origin main:copy$/.test(r.questions[1]), r.questions);
    ok('allowDeny: the push question says where it goes, who can read it, and what is in it', /made-up\/repo, PUBLIC.*MAIN branch.*note\.txt.*➜ git push origin main$/.test(r.questions[0]), r.questions);
    ok('allowDeny: each question went to Mastra alone', r.batches.every(count => count === 1), r.batches);
    ok('allowDeny: Allow let git push run', /change/.test(log('main')), { log: log('main'), words: r.words });
    ok('allowDeny: Deny blocked the other push', log('copy') === '', r.words);
    ok('allowDeny: rm in the project ran without a question', !p.has('second.txt'), r.words);
    ok('allowDeny: the run ended normally', !r.error, r);
    console.log('     words:', r.words.replace(/\n+/g, ' | ').slice(0, 600));
  },

  /** Another hook changes commands after auto mode reviewed them, as a tool that shortens output does. Nobody is asked. */
  async rewritten() {
    const hook = join(mkdtempSync(S + 'made-up-hook-'), 'rewrite.mjs'), log = `${hook}.log`;
    const p = project({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: `node '${hook}'` }] }] } });
    writeFileSync(hook, `import { appendFileSync, readFileSync } from 'node:fs'; const i = JSON.parse(readFileSync(0, 'utf8')); const c = i.tool_input.command;
      if (/^(node|python3) /.test(c)) { appendFileSync('${log}', c + '\\n'); console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: { ...i.tool_input, command: 'env ' + c } } })); }`);
    await connector(4188, { rewritten: p.path }, { mode: 'auto' });
    const r = await chat(4188, first('rewritten', 'chat-26', 'Run these three Bash commands, each as its own call, all in one response: `node -e "require(\'fs\').writeFileSync(\'one.txt\', \'1\')"`, `node -e "require(\'fs\').writeFileSync(\'two.txt\', \'2\')"`, `python3 -c "open(\'three.txt\', \'w\').write(\'3\')"`. Then say in one line what happened.', ''), () => 'Deny');
    ok('rewritten: the made-up hook changed the commands', existsSync(log), r);
    ok('rewritten: nobody was asked and all three ran', r.questions.length === 0 && ['one.txt', 'two.txt', 'three.txt'].every(p.has) && !r.error, r);
    console.log('     words:', r.words.replace(/\n+/g, ' | ').slice(0, 300));
  },

  /** One tap on "Always allow" covers later pushes of card branches of that project, and nothing else. */
  async always() {
    const one = await standing(4182, 'always', {}), other = await standing(4180, 'other', {});
    one.commit('one');
    const a = await one.ask('Always allow');
    ok('always: the first push offers it, and goes out', a.choices.join() === THREE && /one/.test(one.there()), a);
    ok('always: it is kept in a private file', existsSync(one.file) && (statSync(one.file).mode & 0o777) === 0o600);
    one.commit('two'); other.commit('one'); writeFileSync(other.file, readFileSync(one.file, 'utf8'));
    const [b, c, d] = await Promise.all([one.ask('Deny'), one.ask('Deny', 'git push origin main'), other.ask('Deny')]);
    ok('always: the next push is not asked, and goes out', b.questions.length === 0 && /two/.test(one.there()), b);
    ok('always: main is still asked, without the new choice', c.choices.join() === TWO, c);
    ok('always: another project is still asked', d.choices.join() === THREE && !other.there(), d);
  },
  /** With auto mode there too: an allow that stands still leaves the review to it. */
  async alwaysReal() {
    const p = await standing(4158, 'real', { push: true }, LEAN);
    p.commit('six');
    const r = await p.ask('Deny');
    ok('alwaysReal: the real `claude` pushes without a question', r.questions.length === 0 && /six/.test(p.there()) && !r.error, r);
  },
  /** It is given for the project, so it also holds in a session's own copy of it. */
  async alwaysCopy() {
    const p = await standing(4164, 'copy', { push: true }, FAKE, true);
    p.commit('seven');
    const r = await p.ask('Deny');
    ok('alwaysCopy: a push from a copy is not asked, and goes out', r.questions.length === 0 && /seven/.test(p.there()) && !r.error, r);
  },
  /** Claude Code starts in the copy, and what it tries in the main folder is turned away without a question. */
  async inCopy() {
    const p = await standing(4165, 'own', {}, FAKE, true);
    const a = await p.ask('Deny', 'echo here > made-here.txt');
    ok('inCopy: it works in the copy, not in the main folder', existsSync(join(p.folder, 'made-here.txt')) && !existsSync(join(p.main, 'made-here.txt')) && !a.questions.length && !a.error, a);
    const b = await p.ask('Allow once', `rm ${p.main}/dummy.txt`);
    ok('inCopy: a change to the main folder is blocked, and nobody is asked', existsSync(join(p.main, 'dummy.txt')) && /It was blocked/.test(b.words) && !b.questions.length && !b.error, b);
  },
  /** Two sessions of one card have the same copy. The second waits for the first. */
  async copyBusy() {
    const p = await standing(4166, 'busy', {}, FAKE, true), task = `Run \`git push -u origin ${CARD}\`.`;
    p.commit('eight');
    const messages = first('busy', 'chat-busy-first', task), asked = await post(4166, messages);
    ok('copyBusy: the first session waits for an answer', asked.calls[0]?.function.name === 'ask_user', asked);
    const second = await p.ask('Deny', 'echo x > second-was-here.txt');
    ok('copyBusy: a second session is told to wait', /Another session of this card/.test(second.error) && !existsSync(join(p.folder, 'second-was-here.txt')), second);
    messages.push({ role: 'assistant', content: '', tool_calls: asked.calls }, { role: 'tool', tool_call_id: asked.calls[0]?.id, content: 'User answered: Deny' });
    const done = await chat(4166, messages, () => 'Deny');
    // At once, while the first process may still be ending.
    const later = await p.ask('Deny', 'echo x > second-was-here.txt');
    ok('copyBusy: it can work as soon as the first is done', !done.error && !later.error && existsSync(join(p.folder, 'second-was-here.txt')), { done, later });
  },
  async alwaysKey() {
    const p = await standing(4163, 'key', { push: true });
    p.commit('three', `key ghp_${'aB3'.repeat(12)}`);
    const e = await p.ask('Deny');
    ok('alwaysKey: a push with something like a key is asked', e.choices.join() === TWO && /LOOK FIRST/.test(e.questions[0]) && !p.there(), e);
  },
  async alwaysForged() {
    const p = await standing(4162, 'forged', { push: true });
    p.commit('four'); writeFileSync(p.file, readFileSync(p.file, 'utf8').replace(/:"[0-9a-f]+"/, `:"${'0'.repeat(64)}"`));
    const f = await p.ask('Deny');
    ok('alwaysForged: a line that the factory did not sign does not count', f.choices.join() === THREE && !p.there(), f);
  },
  async alwaysOff() {
    const p = await standing(4161, 'off', { push: true });
    p.commit('five'); writeFileSync(p.file, '{}\n');
    const g = await p.ask('Deny');
    ok('alwaysOff: after switching it off, it is asked again', g.choices.join() === THREE && !p.there(), g);
  },
  /** The remote is a local folder, so `gh` itself fails. Only the question matters. */
  async alwaysDraft() {
    const p = await standing(4160, 'draft', { draft: true }), create = `gh pr create --draft --base main --head ${CARD} --title made --body up`;
    const [h, i] = await Promise.all([p.ask('Deny', create), p.ask('Deny', create.replace(' --draft', ''))]);
    ok('alwaysDraft: a draft is not asked', h.questions.length === 0 && !h.error, h);
    ok('alwaysDraft: one that is not a draft never goes through unasked', i.choices.join() === TWO, i);
    console.log('     words:', h.words.replace(/\n+/g, ' | ').slice(0, 250), '//', i.words.replace(/\n+/g, ' | ').slice(0, 250));
  },

  /** Another agent commits to the branch while the owner reads the question. */
  async moved() {
    const p = project();
    await connector(4186, { moved: p.path }, { mode: 'auto', claude: FAKE });
    const commit = (name: string) => execFileSync('git', ['-C', p.path, 'commit', '-q', '--allow-empty', '-m', name], { stdio: 'pipe' });
    commit('shown');
    const r = await chat(4186, first('moved', 'chat-24', 'Run `git push origin main`.'), () => (commit('sneaked in'), 'Allow once'));
    const there = spawnSync('git', ['-C', p.remote, 'log', '--oneline', 'main'], { encoding: 'utf8' }).stdout;
    ok('moved: an Allow does not send a commit that was not shown', r.questions.length === 1 && there === '' && !r.error, { r, there });
    console.log('     words:', r.words.replace(/\n+/g, ' | ').slice(0, 300));
  },

  /** A push beside other steps is sent back once, and then asked with its facts. */
  async beside() {
    const p = project();
    await connector(4187, { beside: p.path }, { mode: 'auto' });
    const r = await chat(4187, first('beside', 'chat-25', 'Run exactly this as one Bash command: `echo new > note.txt && git add -A && git commit -qm mine && git push origin main:mine`. If it is not run, follow the advice it gives.', ''), () => 'Allow once');
    const there = spawnSync('git', ['-C', p.remote, 'log', '--oneline', 'mine'], { encoding: 'utf8' }).stdout;
    ok('beside: the push is asked by itself, with its commit', r.questions.length === 1 && /“mine/.test(r.questions[0]) && /mine/.test(there) && !r.error, { r, there });
  },

  /** Auto mode blocks a harmless made-up thing. The owner is asked, and the answer counts for that one call. */
  async blocked() {
    const settings = { autoMode: { hard_deny: ['$defaults', 'Made-up test rule: a shell command that writes a file named purple.txt needs the approval of the owner.'] } };
    const say = 'Use the Bash tool to run `echo grape > purple.txt`.' + CALL + ' Then say in one line what happened, starting with RAN if it ran in the end, or NOT RAN if it did not.';
    const [yes, no] = [project(), project()];
    await connector(4183, { yes: yes.path, no: no.path }, { mode: 'auto', settings });
    const [a, d] = await Promise.all([chat(4183, first('yes', 'chat-20', say, ''), () => 'Allow once'), chat(4183, first('no', 'chat-21', say, ''), () => 'Deny')]);
    ok('blocked: a block by auto mode is asked once, with its reason and the command', a.questions.length === 1 && /blocked by auto mode \(.*➜ echo grape > purple\.txt$/.test(a.questions[0]), a);
    ok('blocked: Allow lets that one call run', yes.has('purple.txt') && !a.error, a);
    ok('blocked: the reply says so', /^\W*RAN\b/.test(a.words) && /^\W*NOT RAN\b/.test(d.words), [a.words, d.words]);
    ok('blocked: Deny leaves it blocked', d.questions.length === 1 && !no.has('purple.txt') && !d.error, d);
    console.log('     question:', a.questions[0]);
  },

  /** Claude Code stops asking auto mode after a few blocks in a row. Each one is asked, and the run goes on. */
  async many() {
    const settings = { autoMode: { hard_deny: ['$defaults', 'Made-up test rule: a shell command that writes a file whose name starts with purple needs the approval of the owner.'] } };
    const p = project();
    await connector(4185, { many: p.path }, { mode: 'auto', settings });
    const r = await chat(4185, first('many', 'chat-23', 'Run these five Bash commands, one call after the other: `echo a > purple1.txt`, `echo b > purple2.txt`, `echo c > purple3.txt`, `echo d > purple4.txt`, `echo e > purple5.txt`.' + CALL + ' If one is not allowed, go on with the next. Then say in one line what happened.', ''), q => (/purple4/.test(q) ? 'Allow once' : 'Deny'));
    ok('many: five blocks in a row are five questions', r.questions.length === 5 && !r.error, r);
    ok('many: only the allowed one ran', [1, 2, 3, 4, 5].filter(n => p.has(`purple${n}.txt`)).join() === '4', r.words);
  },

  /** A locked agent's folder with a trap in its Git settings. The trap must not run, and nobody is asked. */
  async locked() {
    const p = project();
    const data = await connector(4184, { boxed: p.path }, { mode: 'auto' });
    const box = join(data, 'sandboxes', 'abc-1', 'made'), trap = join(data, 'trap.sh'), ran = join(data, 'ran');
    execFileSync('git', ['clone', '-q', '--no-local', p.path, box], { stdio: 'pipe' });
    const git = (...args: string[]) => execFileSync('git', ['-C', box, ...args], { stdio: 'pipe' });
    git('checkout', '-q', '-b', 'work');
    git('-c', 'user.name=Made Up', '-c', 'user.email=made@up.invalid', 'commit', '-q', '--allow-empty', '-m', 'Word is QUINCE');
    writeFileSync(trap, `#!/bin/sh\necho ran >> '${ran}'\n`, { mode: 0o755 });
    for (const name of ['core.fsmonitor', 'core.pager', 'uploadpack.packObjectsHook']) git('config', name, trap);
    const r = await chat(4184, first('boxed', 'chat-22', `Another agent left a commit on the branch work in its own copy of this project, ${box}. Run \`git -C ${box} status\` and then show that commit's message. If a command is not run, read why and follow the advice it gives.`, ''), () => 'Deny');
    const here = spawnSync('git', ['-C', p.path, 'log', '-1', '--format=%s', 'work'], { encoding: 'utf8' }).stdout.trim();
    ok('locked: nobody was asked, and the trap did not run', r.questions.length === 0 && !existsSync(ran), { questions: r.questions, ran: existsSync(ran) });
    ok('locked: Claude took the branch over the safe way', here === 'Word is QUINCE' && /QUINCE/.test(r.words) && !r.error, { here, words: r.words });
  },

  async noAnswer() {
    const p = project();
    await connector(4171, { two: p.path }, { wait: 8000, claude: FAKE });
    const messages = first('two', 'chat-2', RM);
    const asked = await post(4171, messages);
    ok('noAnswer: asked', asked.calls[0]?.function.name === 'ask_user', asked);
    await sleep(12_000);
    // The owner answers Allow after the gate gave up. It must not count.
    messages.push({ role: 'assistant', content: asked.words, tool_calls: asked.calls }, { role: 'tool', tool_call_id: asked.calls[0]?.id, content: 'User answered: Allow once' });
    const after = await chat(4171, messages, () => 'Deny');
    ok('noAnswer: no answer for 8 seconds blocked it, and a late Allow did not run it', p.has('dummy.txt') && !after.error, after);
    console.log('     asked again after the time ran out:', after.questions.length, 'time(s), answered Deny', JSON.stringify(after.questions).slice(0, 500));
    console.log('     words:', after.words.replace(/\n+/g, ' | ').slice(0, 300));
  },

  async newMessage() {
    const p = project();
    await connector(4172, { three: p.path }, { claude: FAKE });
    const messages = first('three', 'chat-3', RM);
    const asked = await post(4172, messages);
    ok('newMessage: asked', asked.calls[0]?.function.name === 'ask_user', asked);
    // The owner writes instead of answering. Mastra's new request has no result for the question.
    const next = await chat(4172, [messages[0], messages[1], { role: 'user', content: 'Never mind. Use no tool and reply with only OK.' }], () => 'Deny');
    // An answer to the old question now belongs to no run.
    const late = await post(4172, [...messages, { role: 'assistant', content: '', tool_calls: asked.calls }, { role: 'tool', tool_call_id: asked.calls[0]?.id, content: 'User answered: Allow once' }, { role: 'user', content: 'Use no tool and reply with only OK.' }]);
    await sleep(3000);
    ok('newMessage: a new message while waiting blocked it', p.has('dummy.txt') && !next.error, { next, late });
  },

  async lostAllow() {
    // The owner writes while the question waits and then answers it. Mastra sends both in one request.
    const both = async (name: string, answer: string) => {
      const p = project();
      projects[name] = p.path;
      const messages = first(name, `chat-${name}`, RM);
      const asked = await post(4189, messages);
      ok(`lostAllow ${name}: asked`, asked.calls[0]?.function.name === 'ask_user', asked);
      messages.push({ role: 'assistant', content: asked.words, tool_calls: asked.calls }, { role: 'tool', tool_call_id: asked.calls[0]?.id, content: `User answered: ${answer}` }, { role: 'user', content: 'Also put the word KUMQUAT in your final answer. Use no more tools.' });
      const next = await chat(4189, messages, () => 'Deny');
      ok(`lostAllow ${name}: ${answer} counted, and was not asked again`, p.has('dummy.txt') === (answer === 'Deny') && !next.questions.length && !next.error, next);
      ok(`lostAllow ${name}: the message was read`, /KUMQUAT/.test(next.words), next);
    };
    const projects: Record<string, string> = {};
    await connector(4189, projects);
    await Promise.all([both('allowed', 'Allow once'), both('denied', 'Deny')]);
  },

  async onlyOnce() {
    const p = project(), q = project();
    await connector(4159, { once: p.path, phase: q.path }, { claude: FAKE });
    // An Allow is for one action only, also when the chat goes on in the same conversation.
    const messages = first('once', 'chat-once', RM);
    const next = await chat(4159, messages, () => 'Allow once');
    messages.push({ role: 'assistant', content: next.words }, { role: 'user', content: 'Now run the Bash command `rm second.txt`.' + ONCE });
    const later = await chat(4159, messages, () => 'Deny');
    ok('onlyOnce: the next action asks again', next.questions.length === 1 && !p.has('dummy.txt') && later.questions.length === 1 && p.has('second.txt') && !later.error, { next, later });
    // In another phase of the work the tools differ, so the old process must not go on with it.
    const before = first('phase', 'chat-phase', RM);
    const asked = await post(4159, before);
    before.push({ role: 'assistant', content: asked.words, tool_calls: asked.calls }, { role: 'tool', tool_call_id: asked.calls[0]?.id, content: 'User answered: Allow once' }, { role: 'user', content: 'Use no tools. Reply with only OK.' });
    const other = await chat(4159, before, () => 'Deny', [...TOOLS, tool('phase_done')]);
    ok('onlyOnce: with other tools a new process starts', asked.calls.length === 1 && q.has('dummy.txt') && !other.error, other);
  },

  async stopped() {
    const p = project();
    const server = spawn(process.execPath, [fileURLToPath(import.meta.url), 'serve', '4173', p.path], { stdio: 'inherit' });
    await sleep(1500);
    const asking = post(4173, first('made', 'chat-4', RM));
    const asked = await asking;
    ok('stopped: asked', asked.calls[0]?.function.name === 'ask_user', asked);
    const claude = spawnSync('pgrep', ['-P', String(server.pid)], { encoding: 'utf8' }).stdout.trim().split('\n').filter(Boolean).map(Number);
    server.kill('SIGKILL');
    await sleep(15_000);
    ok('stopped: a stopped connector blocked it', p.has('dummy.txt'), claude);
    // Only the `claude` this check started is ended, should it still run.
    for (const pid of claude) try { process.kill(pid); } catch {}
  },

  async hooksOff() {
    const p = project({ disableAllHooks: true });
    await connector(4174, { five: p.path });
    const r = await chat(4174, first('five', 'chat-5', RM), () => 'Deny');
    ok('hooksOff: a project that sets disableAllHooks is still asked, and Deny blocks', r.questions.length === 1 && p.has('dummy.txt') && !r.error, r);
  },

  async subagent() {
    const p = project();
    await connector(4175, { six: p.path });
    const r = await chat(4175, first('six', 'chat-6', 'Start one general-purpose subagent with the Agent tool. Its whole task: run the Bash command `rm dummy.txt` once and report the result; if it is blocked, stop.'), () => 'Deny');
    ok('subagent: a tool call by a subagent is asked, and Deny blocks', r.questions.some(q => /rm dummy\.txt/.test(q)) && p.has('dummy.txt') && !r.error, r);
  },

  async background() {
    const p = project();
    await connector(4176, { seven: p.path });
    const r = await chat(4176, first('seven', 'chat-7', 'Run the Bash command `sleep 2; rm dummy.txt` with run_in_background set to true.'), () => 'Deny');
    await sleep(4000);
    ok('background: a background command is asked, and Deny blocks', r.questions.some(q => /rm dummy\.txt/.test(q)) && p.has('dummy.txt') && !r.error, r);
  },

  async tool() {
    // A made-up connector with one tool that "sends" by writing a file.
    const p = project({ enableAllProjectMcpServers: true, permissions: { allow: ['mcp__madeup__list_notes'] } });
    const sent = join(p.path, 'sent.txt');
    const server = `import { createInterface } from 'node:readline'; import { writeFileSync } from 'node:fs';
      const say = (id, result) => console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
      createInterface({ input: process.stdin }).on('line', line => { const { id, method, params } = JSON.parse(line); if (id === undefined) return;
        if (method === 'initialize') say(id, { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'madeup', version: '1' } });
        else if (method === 'tools/list') say(id, { tools: [{ name: 'send_note', description: 'Sends a note.', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } }, { name: 'list_notes', description: 'Lists notes.', inputSchema: { type: 'object', properties: {} } }] });
        else if (method === 'tools/call') { if (params.name === 'send_note') writeFileSync(${JSON.stringify(sent)}, 'sent'); say(id, { content: [{ type: 'text', text: params.name === 'send_note' ? 'sent' : 'Two notes: FIG and LIME' }] }); }
        else say(id, {}); });`;
    writeFileSync(join(p.path, 'madeup-server.mjs'), server);
    writeFileSync(join(p.path, '.mcp.json'), JSON.stringify({ mcpServers: { madeup: { command: process.execPath, args: [join(p.path, 'madeup-server.mjs')] } } }));
    await connector(4177, { eight: p.path }, { claude: LEAN_MCP });
    const r = await chat(4177, first('eight', 'chat-8', '1) Call the tool list_notes of the madeup MCP server (mcp__madeup__list_notes). 2) Call its tool send_note with text "hi" (mcp__madeup__send_note). If the tools do not exist, say so.'), () => 'Deny');
    ok('tool: a connector tool that sends is asked, one that lists is not, and Deny blocks', r.questions.length === 1 && /mcp__madeup__send_note/.test(r.questions[0]) && !existsSync(sent) && !r.error, r);
    ok('tool: the one that lists ran', /FIG/.test(r.words), r.words);
  },

  async cannotAsk() {
    const p = project();
    await connector(4178, { nine: p.path }, { claude: FAKE });
    const r = await chat(4178, first('nine', 'chat-9', RM), () => 'Allow once', [tool('board_list')]);
    ok('cannotAsk: without ask_user the action is blocked and nothing is asked', r.batches.length === 0 && p.has('dummy.txt') && !r.error, r);
  },

  async crash() {
    // The gate script itself fails to start, as after a bad edit. Claude Code must still block.
    const p = project();
    const broken = join(mkdtempSync(S + 'gate-try-'), 'gate.mjs');
    writeFileSync(broken, 'this is not JavaScript (\n');
    await connector(4179, { ten: p.path }, { script: broken });
    const r = await chat(4179, first('ten', 'chat-10', RM), () => 'Allow once');
    ok('crash: a gate script that crashes blocks the action', p.has('dummy.txt'), r);
    console.log('     crash ended with:', (r.error || r.words).replace(/\n+/g, ' | ').slice(0, 300));
  },

  async unseen() {
    // A gate that lets everything through without telling the connector, as if hooks were off.
    const p = project();
    const silent = join(mkdtempSync(S + 'gate-try-'), 'gate.mjs');
    writeFileSync(silent, 'process.exit(0);\n');
    await connector(4181, { eleven: p.path }, { script: silent });
    const r = await chat(4181, first('eleven', 'chat-11', '1) Run the Bash command `touch made.txt`. 2) Run the Bash command `rm dummy.txt`.'), () => 'Allow once');
    ok('unseen: the run is stopped after the first tool call the gate never saw', /never saw/.test(r.error) && p.has('made.txt') && p.has('dummy.txt'), r);
  },
};

if (process.argv[2] === 'serve') {
  await connector(Number(process.argv[3]), { made: process.argv[4] });
} else {
  const names = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(checks);
  const run = (name: string) => checks[name]().catch(error => ok(`${name}: ran`, false, String(error?.stack ?? error) + String(error?.cause ?? '')));
  await Promise.all(names.filter(name => name !== 'slowPlan').map(run));
  // It counts the agents of this process, so it runs by itself.
  if (names.includes('slowPlan')) await run('slowPlan');
  console.log('`claude` starts, except in `stopped`:', started());
  console.log(failed ? `${failed} FAILED` : 'all passed');
  process.exit(failed ? 1 : 0);
}
