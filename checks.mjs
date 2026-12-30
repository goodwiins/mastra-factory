/**
 * Builds and runs the checks in `src`: every file there that ends in `-check.ts`.
 *
 * Usage: node checks.mjs                     build, then run every check that needs nothing else
 *        node checks.mjs <name> [arguments]  build, then run one, such as `risk`
 *        node checks.mjs <name>,<name>       build, then run these side by side
 *        node checks.mjs list                show the names, and what some of them need
 *        node checks.mjs build               build only
 *
 * It ends with code 1 when a check fails. The checks make up their own data in the temporary folder
 * (TMPDIR) and leave it there. Only `risk` makes a folder `.risk-check-…` there and another one in the
 * home folder, and removes both when it ends, or in its next run when it was stopped. None of them needs
 * the running factory.
 */
import { execFileSync, spawn } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const built = join(root, 'checks');
const names = readdirSync(join(root, 'src')).filter(file => file.endsWith('-check.ts')).map(file => file.slice(0, -'-check.ts'.length)).sort();

/** How many checks run side by side. Some of them wait for time limits, so a busy Mac must keep room for them. */
const AT_ONCE = Math.max(1, Math.min(4, availableParallelism() - 1));
const SLOW = ['late', 'gate'];
/** In the run of all, a check that hangs fails after this many minutes, so that the others still get their turn. */
const LIMIT = 5;

/** The parts of `gate` that run with a stand-in for `claude`, so they cost nothing. */
const FREE = ['script', 'always', 'alwaysKey', 'alwaysForged', 'alwaysOff', 'alwaysDraft', 'moved', 'noAnswer', 'newMessage', 'onlyOnce', 'cannotAsk', 'alwaysCopy', 'inCopy', 'copyBusy'];

/**
 * What is special about a check. One that is not listed here runs with the others, so a new check needs no entry.
 * `needs` keeps a check out of the run of all. `usual` are its arguments when none are given.
 */
const SPECIAL = {
  claude: { needs: 'your real `claude` and its login, and uses your plan. It only prints what happened, so read the answers yourself', unjudged: true },
  full: { needs: 'your real `claude` with your own settings, and uses your plan' },
  lock: { needs: 'you to start it: from inside the lock it tries to reach the keychain, Finder, launchctl and the internet, and each try must be blocked', usual: lockFolders },
  start: { needs: 'a few minutes and a copy of this folder without `.data`, such as a worktree: it starts a whole factory of its own, first in watch mode and then from a build' },
  gate: { note: 'without arguments it runs the parts with a stand-in for `claude`. `gate all` runs every part, with your real `claude` and your plan', usual: () => FREE },
};

/** The made-up data folder and project that `lock-check.ts` takes as its two arguments. */
function lockFolders() {
  const folder = mkdtempSync(join(realpathSync(tmpdir()), 'lock-check-'));
  const data = join(folder, 'data'), made = join(folder, 'made-up'), sample = join(made, 'sample');
  for (const path of [data, made, sample]) mkdirSync(path);
  const git = (...args) => execFileSync('/usr/bin/git', ['-C', sample, '-c', 'user.name=T', '-c', 'user.email=t@example.invalid', ...args], { stdio: 'pipe' });
  git('init', '-q', '-b', 'main');
  writeFileSync(join(sample, 'README.md'), 'made up\n');
  git('add', '-A');
  git('commit', '-qm', 'start');
  for (const path of [join(sample, '.env'), join(made, 'key'), join(data, 'secrets')]) writeFileSync(path, 'MADE_UP=1\n');
  return [data, made];
}

function build() {
  // The files import each other with `.js` endings, so plain compiled files find each other. This also checks the types.
  execFileSync(process.execPath, [join(root, 'node_modules', 'typescript', 'bin', 'tsc'), '--noEmit', 'false', '--rootDir', 'src', '--outDir', 'checks'], { cwd: root, stdio: 'inherit' });
  // `gate-check.ts` starts the gate script from beside itself.
  mkdirSync(join(built, 'hooks'), { recursive: true });
  copyFileSync(join(root, 'hooks', 'gate.mjs'), join(built, 'hooks', 'gate.mjs'));
  console.log(`Built ${names.length} checks in checks/.`);
}

/** Runs one check from the factory folder, where some of them look for other files. */
function run(name, given, loud) {
  const { usual, unjudged } = SPECIAL[name] ?? {};
  const args = given.length ? given.filter(word => word !== 'all') : usual?.() ?? [];
  return new Promise(done => {
    const child = spawn(process.execPath, [join(built, `${name}-check.js`), ...args], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
    let text = '';
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding('utf8').on('data', part => {
        text += part;
        if (loud) process.stdout.write(part);
      });
    }
    const limit = loud ? undefined : setTimeout(() => {
      text += `\nIt was stopped after ${LIMIT} minutes.`;
      child.kill('SIGKILL');
    }, LIMIT * 60_000);
    child.on('close', code => {
      clearTimeout(limit);
      // `full-check.ts` ends with code 0 whatever it found, so its lines count too.
      const passed = code === 0 && !/^FAIL\b/m.test(text);
      if (!passed && !loud) console.log(text.trimEnd());
      const last = text.trim().split('\n').at(-1) ?? '';
      console.log(!passed ? 'FAIL' : unjudged ? 'READ' : 'PASS', name, loud ? '' : `(${last.slice(0, 120)})`);
      done(passed);
    });
  });
}

function list() {
  for (const name of names) {
    const { needs, note } = SPECIAL[name] ?? {};
    console.log(`  ${name}${needs ? `: not in the run of all. It needs ${needs}.` : note ? `: ${note}.` : ''}`);
  }
}

async function main([name, ...args]) {
  if (name === 'list') return list();
  const asked = name?.split(',') ?? [];
  const unknown = name !== 'build' && asked.find(one => !names.includes(one));
  if (unknown) {
    console.error(`There is no check named ${unknown}. The names are:`);
    list();
    process.exit(2);
  }
  try {
    build();
  } catch {
    console.error('The build failed, so no check ran.');
    process.exit(1);
  }
  if (name === 'build') return;
  const failed = [];
  const chosen = name ? asked : names.filter(one => !SPECIAL[one]?.needs), loud = asked.length === 1;
  // Side by side: no two checks use the same fixed port. The slow ones start first, so that none of them is left for last.
  const waiting = chosen.toSorted((a, b) => SLOW.includes(b) - SLOW.includes(a));
  const worker = async () => {
    for (let one; (one = waiting.shift()); ) if (!(await run(one, loud ? args : [], loud))) failed.push(one);
  };
  await Promise.all(Array.from({ length: AT_ONCE }, worker));
  if (!name) {
    console.log('\nNot run:');
    for (const one of names) if (SPECIAL[one]?.needs) console.log(`  ${one}: it needs ${SPECIAL[one].needs}.`);
  }
  if (!loud) {
    console.log(`\n${failed.length ? `${failed.length} of ${chosen.length} checks FAILED: ${failed.join(', ')}` : `All ${chosen.length} checks passed.`}`);
  }
  process.exit(failed.length ? 1 : 0);
}

await main(process.argv.slice(2));
