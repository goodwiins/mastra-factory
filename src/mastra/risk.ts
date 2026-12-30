/**
 * Decides whether Claude Code may run a tool call at once, or whether the owner is asked first.
 *
 * `risk` returns nothing when the call may run, and the reason for the question otherwise.
 * When it cannot tell, it asks. It reads the command line, and a script file that the command runs: a shell
 * script as commands, other code only for a push or a change on GitHub. What that code does beyond that is not seen.
 */
import { closeSync, constants, existsSync, fstatSync, lstatSync, opendirSync, openSync, readSync, realpathSync, statSync } from 'node:fs';
import { userInfo } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { joined, languageOf, writes } from './programs.js';

export type Where = {
  /** The folder the call runs in. */
  cwd: string;
  /** The chat's own project folders. */
  folders: string[];
  /** The owner's main folders of those projects, when the chat has copies of its own. */
  main?: string[];
  /** The factory's data folder. It holds keys, so reading it also asks. */
  data: string;
  /** The factory's source folder. */
  source: string;
  /** The scripts that the command being read stands in, package scripts and script files alike, the outermost first. Set by this file only. */
  scripts?: string[];
  /** What this tool call may still cost to read, and what it writes. Set by this file only. */
  budget?: Budget;
  /** A launcher can change the child's working directories without changing the shell's. */
  childFolders?: Set<string>;
  /** Where the text being read was before `cwd`: the last folder, and those that `pushd` keeps. Set by this file only. */
  been?: { last?: string; stack: string[] };
  /** Set where auto mode reviews every call as well. */
  auto?: boolean;
};
/** One for a whole tool call, so that no script in it starts anew. */
type Budget = {
  /** When the reading ends, by `performance.now()`. */
  until: number;
  /** How many bytes of script files have been judged. */
  bytes: number;
  /** The paths that the call's own commands may write, in small letters, each with the files on the disk that it can become a copy of. */
  wrote: Map<string, Set<string>>;
  /** What the call puts into such a path, as far as it stands in the call: a here-document, or what `echo` prints. */
  texts: Map<string, string[]>;
  /** Every folder that a part of the call may run in. */
  folders: Set<string>;
  /** Whether the call, or a script that it runs, shows a push. */
  pushes: boolean;
  /** What `inside` found in each script. Many packages have the same few, which call each other. */
  read: Map<string, string | undefined>;
};
/** How long one tool call may be read, in milliseconds. */
const TIME_MAX = 2000;
const newBudget = (time = TIME_MAX): Budget => ({ until: performance.now() + time, bytes: 0, wrote: new Map(), texts: new Map(), folders: new Set(), pushes: false, read: new Map() });
/** For several commands that are judged one by one: together they get this many milliseconds. */
export const sharing = (where: Where, time: number): Where => ({ ...where, budget: newBudget(time) });
/** Ends the reading when it takes too long. `shell`, `mayPublish` and `risk` then treat what they were given as something that cannot be read. */
function inTime({ budget }: Where) {
  if (budget && performance.now() > budget.until) throw new Error('takes too long to read');
}

/** The owner's home. The server's own HOME is another folder, and Claude Code runs with the owner's. */
const HOME = userInfo().homedir;
/** Places for throwaway files. Writing there is normal work. */
const SCRATCH = ['/tmp', '/private/tmp', '/var/folders', '/private/var/folders'];
const DEVICES = /^\/dev\/(null|stdout|stderr|tty|fd\/\d+)$/;

/** Built-in tools that only read, plan or start other calls. Those other calls are checked themselves. */
const QUIET =
  /^(Glob|Grep|LS|WebFetch|WebSearch|TodoWrite|Task|Agent|Task(Create|Update|List|Get|Output|Stop)|Skill|ToolSearch|EnterPlanMode|ExitPlanMode|BashOutput|KillShell|KillBash|ListMcpResourcesTool|ReadMcpResourceTool|SendMessage|LSP|AskUserQuestion)$/;
const WRITERS = /^(Write|Edit|MultiEdit|NotebookEdit)$/;

/** Words in a connector tool's name. A tool runs unasked only with a reading word and no changing word. */
const READS = /^(get|list|search|read|fetch|query|describe|find|view|inspect|show|lookup|resolve|check|count|whoami|status|retrieve|about|guide|aggregate|compare|explain|context)$/;
const CHANGES =
  /^(create|update|delete|send|write|post|put|set|add|remove|trash|untrash|share|apply|deploy|execute|run|merge|cancel|kill|push|upload|edit|move|start|stop|publish|reply|forward|label|unlabel|mark|unmark|approve|reject|submit|save|restore|reset|rename|copy|duplicate|invite|comment|draft|pause|unpause|buy|install|uninstall|import|fork|sql|migration|click|type|key|act|navigate|open|close)$/;

/** A tool with one of these words can hand out a secret or open access, even when it only reads. */
const GUARDED = /^(envs?|secrets?|tokens?|keys?|credentials?|passwords?|access|auth|cookies?|login|otp|vault)$/;

/** Variables that can make a program start another one, or load other code. */
const STEERING =
  /^(PATH|HOME|SHELL|IFS|ENV|BASH_ENV|ZDOTDIR|CDPATH|OLDPWD|DIRSTACK|PROMPT_COMMAND|PS4|EDITOR|VISUAL|PAGER|BROWSER|GIT_\w+|LD_\w+|DYLD_\w+|NODE_OPTIONS|NODE_PATH|PYTHON\w+|PERL5\w+|PERLLIB|RUBYOPT|RUBYLIB|GEM_\w+|JAVA_TOOL_OPTIONS|npm_config_\w+|XDG_\w+|SSH_\w+|GH_\w+|KUBECONFIG|DOCKER_\w+|AWS_\w+|CLAUDE_\w+|ANTHROPIC_\w+)$/i;
/** The few of those that are part of normal work. */
const STEERING_FINE =
  /^((GIT_)?PAGER=(cat)?|GIT_TERMINAL_PROMPT=\d|GIT_(AUTHOR|COMMITTER)_(NAME|EMAIL|DATE)=.*|(GIT_)?(SEQUENCE_)?EDITOR=(true|:)|PYTHON(UNBUFFERED|DONTWRITEBYTECODE|HASHSEED|IOENCODING|WARNINGS)=.*|GIT_OPTIONAL_LOCKS=0|NPM_CONFIG_(COLOR|PROGRESS|LOGLEVEL|FUND|AUDIT|UPDATE_NOTIFIER)=.*)$/i;
const steers = (word: string) => STEERING.test(word.slice(0, word.search(/\+?=/))) && !STEERING_FINE.test(word);
const OWN_RULES = 'changes the rules Claude Code works under';
const STEERS = 'changes a setting that can make a program run something else';

/** Programs that fetch a package and run it. `npx` and its kind do so only when the project does not have the program. */
const FETCHERS = /^(npx|bunx|pnpx|uvx|pipx)$/;
/** Development tools that `npx` is used for every day. */
const KNOWN_TOOLS =
  /^(tsc|tsx|ts-node|eslint|prettier|vitest|jest|mocha|playwright|esbuild|vite|next|biome|turbo|nx|rollup|webpack|tsup|swc|babel|rimraf|husky|lint-staged|stylelint|oxlint|knip|depcheck|madge|tailwindcss|postcss|astro|svelte-check|vue-tsc|nodemon|cypress|storybook|typedoc|c8|nyc|ava|tap|prisma|drizzle-kit|mastra)$/;
/** Words in the name of a script or build target that say it ships, publishes or destroys something. */
const SHIPS = /deploy|release|publish|push|prod|destroy|migrat|rollback|teardown|upload|ship/i;
/** Options that name a file to write, for most commands. */
const OUTPUT = /^(-o|--output|--out|--outfile|--out-file|--output-file|--outdir|--out-dir|--output-dir|--output-document|--log-file|--logfile|--report-file|--target-directory)$/;
/** Commands where `-o` means something else. */
const O_IS_NOT_A_FILE = /^(grep|egrep|fgrep|rg|ag|ls|ps|pgrep|lsof|stat|ssh|mount|set|netstat|top|find|fd)$/;
/** File names a pattern is tried against, to see whether it can match a secret. */
const SECRET_NAMES = ['.env', '.env.local', '.env.production', '.netrc', '.npmrc', '.pypirc', '.git-credentials', '.ssh', '.aws', '.gnupg', '.kube', 'id_rsa', 'id_ed25519', 'credentials', 'credentials.json', 'secrets', 'secrets.json', 'secret.txt', 'server.pem', 'server.key', 'cert.p12'];

const SHELLS = /^(bash|sh|zsh|dash|ksh|fish)$/;
const INTERPRETERS = /^(python[\d.]*|node|nodejs|deno|bun|perl|ruby|php|osascript|tclsh|lua)$/;
/** The options of an interpreter that take the next word as their value, so that the value is not taken for the script. */
const INTERPRETER_VALUES: Record<string, RegExp> = {
  python: /^(-[a-zA-Z]*[WX]|--check-hash-based-pycs)$/,
  node: /^(-[rC]|--(require|import|(experimental-)?loader|conditions|env-file(-if-exists)?|input-type|title|watch-path|disable-warning|unhandled-rejections|dns-result-order|max-http-header-size|openssl-config|localstorage-file|redirect-warnings|diagnostic-dir|(cpu|heap)-prof-\w+|test-(\w+-pattern|coverage-\w+|reporter|reporter-destination|concurrency|timeout|shard|global-setup)))$/,
  tsx: /^(-[rCPO]|--(tsconfig|project|require|import|loader|conditions|env-file|input-type|compiler-options|compilerOptions))$/,
  deno: /^(-[cL]|--(config|import-map|lock|cert|location|seed|ext|log-level|preload|require|import))$/,
  bun: /^(-[rdlF]|--(preload|require|import|define|loader|filter|env-file|cwd|port|conditions|shell|title))$/,
  ruby: /^-[rIC]$/, perl: /^-I$/, php: /^-[cdz]$/, lua: /^-l$/,
};
/** Those of them that name code to load beside the script, with its name when that stands in the same word: `--import=./a.mjs`, `-r./a.rb`. */
const LOADS = /^(?:-r|--(?:require|import|preload|(?:experimental-)?loader|test-reporter|test-global-setup)(?==|$))=?(.*)$/;
/** The options of a shell that stand alone, and those that take the next word as their value, as in `bash -eo pipefail x.sh`. There are others, such as `--rcfile x`. */
const SHELL_FLAGS = /^([-+][abefhiklmnprtuvxBCEHP]*|--(login|noprofile|norc|posix|verbose))$/;
const SHELL_VALUES = /^[-+][abefhiklmnprtuvxBCEHP]*[oO]$/;
/** Commands that only run another command. The other command is what counts. */
const WRAPPERS = /^(command|builtin|exec|noglob|nocorrect|nohup|time|nice|ionice|caffeinate|timeout|gtimeout|xargs|env|npx|bunx|pnpx|rtk|stdbuf|arch|watch|setsid)$/;
/** What can stand between such a command and the one that it runs: options, numbers and variables. */
const BEFORE_COMMAND = /^(-|\d|\{\}|[A-Za-z_]\w*=)/;
/** Their options that take the next word as a value, so that the value is not taken for the command: `timeout -s KILL 5 rm x`. */
const WRAPPER_VALUES: Record<string, RegExp> = {
  timeout: /^(-[fpv]*[sk]|--(signal|kill-after))$/, gtimeout: /^(-[fpv]*[sk]|--(signal|kill-after))$/,
  env: /^(-[0iv]*[uCPa]|--(unset|chdir|argv0))$/, exec: /^-[cl]*a$/, nice: /^(-n|--adjustment)$/, ionice: /^(-t?[cnpPu]|--(class|classdata))$/,
  stdbuf: /^(-[ioe]|--(input|output|error))$/, caffeinate: /^-[dimsu]*[tw]$/, arch: /^-(arch|[de])$/,
  xargs: /^(-[0oprtx]*[aEIJLnPRSsd]|--(arg-file|delimiter|max-args|max-procs|max-chars|process-slot-var))$/,
  time: /^(-[ahlpqv]*[of]|--(output|format))$/, watch: /^(-[bcCdefgprtwx]*[nqs]|--(interval|equexit|shotsdir))$/,
  uvx: /^(-p|--(from|with|python|index|index-url))$/, npx: /^(-[pw]|--(package|workspace))$/, bunx: /^(-p|--package)$/, pnpx: /^(-p|--package)$/,
  sudo: /^(-[ABbEHikKlnNPSsvV]*[CDghpRrtTUu]|--(close-from|chdir|group|host|prompt|chroot|role|type|command-timeout|other-user|user))$/, doas: /^-[nLs]*[uC]$/,
};
/** The options with which `command` only tells what a name stands for, and runs nothing. */
const TELLS = /^-[pvV]*[vV][pvV]*$/;
/** The options that give `env` its command as one text. */
const ENV_TEXT = /^(?:-[0iv]*S|--split-string(?:=|$))/;
const KEYWORDS = /^(if|then|else|elif|do|while|until|!|\{|\}|fi|done|esac)$/;
/** A variable that is set, by itself or before a command. */
const ASSIGNS = /^[A-Za-z_]\w*\+?=/;
const BY_TEXT = 'runs text as a command, so its effect cannot be read';
const AS_TEXT = 'runs commands it is given as text, so their effect cannot be read';
/** The options that give an interpreter its program on the command line. */
const inline = (name: string) => (name.startsWith('python') ? /^-[a-zA-Z]*c$/ : name === 'php' ? /^-r$/ : /^(-[a-zA-Z]*[eE]|--eval(=[^]*)?|-p|--print(=[^]*)?)$/);
/** The options of `uv run` and its kind that take the next word as their value. */
const RUN_VALUES = /^(-[npCP]|--(name|prefix|cwd|with|with-editable|with-requirements|python|extra|group|only-group|no-group|env-file|directory|project|package|index|index-url|env))$/;
const STARTS_RUN = /^(uv|poetry|pipenv|pdm|hatch|conda|rye|pixi)$/;
/** The place of what `uv run` and its kind start. */
function startAt(words: Command) {
  let at = words.indexOf('run') + 1;
  while (words[at]?.startsWith('-') && words[at] !== '-') at += RUN_VALUES.test(words[at]!) ? 2 : 1;
  return at;
}
/** The same as a command of its own. Any other command stays as it is. */
function started(words: Command): Command {
  if (!STARTS_RUN.test(basename(words[0] ?? '')) || !words.includes('run')) return words;
  const rest = words.slice(startAt(words));
  return rest[0] === '-' || /\.py$/.test(rest[0] ?? '') ? ['python3', ...rest] : rest;
}
/** `npx tsx@4` starts `tsx`. */
const unversioned = (name: string) => name.replace(/(?<=.)@[^/@]*$/, '');
const interpreterValues = (name: string) => INTERPRETER_VALUES[/^(tsx|ts-node)$/.test(name) ? 'tsx' : name.replace(/js$|[\d.]+$/, '')];
/** A word in front of the script that is no script: `bun run a.ts`, `tsx watch a.ts`. */
const isVerb = (name: string, word: string) => (word === 'run' && /^(deno|bun)$/.test(name)) || (word === 'watch' && name === 'tsx');
/** What runs a program that it is given as text. */
const runsPrograms = (word: string) => INTERPRETERS.test(basename(word)) || /^(tsx|ts-node)$/.test(basename(word));
/** Commands that only read what they are given. They may name paths outside the project. */
const READERS =
  /^(cat|ls|ll|grep|egrep|fgrep|rg|ag|head|tail|wc|stat|file|du|df|diff|cmp|which|whereis|type|echo|printf|pwd|date|test|\[|\[\[|cut|tr|jq|yq|less|more|bat|tree|realpath|dirname|basename|readlink|cd|pushd|popd|true|false|:|sleep|wait|ps|pgrep|lsof|uname|whoami|id|hostname|sw_vers|nproc|sysctl|md5|md5sum|shasum|sha256sum|column|comm|nl|tac|rev|seq|strings|xxd|hexdump|od|fd|for|case|function|local|return|break|continue|read|shift|exit)$/;

const ALWAYS: Record<string, string> = {
  eval: 'runs text as a command, so its effect cannot be read',
  source: 'runs a file inside this shell, so its effect cannot be read',
  '.': 'runs a file inside this shell, so its effect cannot be read',
  alias: 'changes what later commands mean',
  trap: 'sets a command to run later',
  sudo: 'runs as the administrator',
  doas: 'runs as the administrator',
  su: 'runs as another user',
  rm: 'deletes files',
  rmdir: 'deletes folders',
  unlink: 'deletes a file',
  shred: 'destroys a file',
  truncate: 'empties or cuts a file',
  srm: 'destroys a file',
  trash: 'deletes files',
  dropdb: 'drops a database',
  kill: 'stops a running program',
  pkill: 'stops running programs',
  killall: 'stops running programs',
  ssh: 'works on another computer',
  scp: 'copies files to or from another computer',
  sftp: 'copies files to or from another computer',
  ftp: 'sends files to another computer',
  nc: 'opens a network connection',
  ncat: 'opens a network connection',
  telnet: 'opens a network connection',
  mail: 'sends mail',
  sendmail: 'sends mail',
  msmtp: 'sends mail',
  security: 'reads or changes the keychain',
  printenv: 'prints the environment, which can hold secrets',
  op: 'reads the password manager',
  pass: 'reads the password manager',
  crontab: 'changes scheduled jobs',
  at: 'schedules a job',
  launchctl: 'changes background services',
  defaults: 'changes settings of this Mac',
  diskutil: 'changes disks',
  dd: 'writes raw data',
  mkfs: 'formats a disk',
  chflags: 'changes file protection',
  shutdown: 'shuts the Mac down',
  reboot: 'restarts the Mac',
};
for (const name of 'claude codex agy gemini aider opencode cursor-agent amp goose droid copilot qwen crush cline'.split(' ')) {
  ALWAYS[name] = 'starts another agent, which this check cannot see into';
}
for (const name of 'parallel tmux screen expect script watchexec entr busybox flock chroot batch uvx pipx'.split(' ')) {
  ALWAYS[name] = 'runs other commands or downloaded code in a way that cannot be read here';
}
for (const name of 'vercel doctl helm terraform tofu pulumi aws gcloud az fly flyctl heroku netlify wrangler firebase supabase railway ansible ansible-playbook serverless sls cdk eas fastlane'.split(' ')) {
  ALWAYS[name] = 'deploys or changes cloud services';
}

/** Git commands that only read, or change only this project in a way a later commit can undo. */
const GIT_QUIET =
  /^(status|diff|log|show|add|commit|fetch|blame|grep|ls-files|ls-tree|ls-remote|rev-parse|rev-list|describe|shortlog|cat-file|merge-base|name-rev|show-ref|for-each-ref|check-ignore|diff-tree|diff-index|count-objects|version|help|init|mv|cherry-pick|revert|bisect|whatchanged|range-diff|show-branch|check-attr|verify-commit|difftool|format-patch|apply|am)$/;
const GIT_READS = /^(status|diff|log|show|blame|grep|ls-files|ls-tree|rev-parse|rev-list|describe|shortlog|cat-file|merge-base|show-ref|for-each-ref|branch|tag|remote|config|stash|reflog|worktree|version|help)$/;
/** Git settings that cannot start another program. */
const GIT_SETTINGS = /^(user\.(name|email)|color\.\w+|core\.(quotepath|pager=cat)|advice\.\w+|commit\.gpgsign)=/i;

export const secretFile = (path: string) => {
  const name = basename(path);
  if (/^\.env(\.|$)/.test(name)) return !/\.(example|sample|template|dist)$/.test(name);
  return (
    /\.(pem|key|p12|pfx|keystore|jks|kdbx)$/i.test(name) ||
    /^id_(rsa|dsa|ecdsa|ed25519)/.test(name) ||
    /^\.?(secrets?|credentials?)(\.(json|ya?ml|toml|txt|env|ini))?$/i.test(name) ||
    /^(\.netrc|\.npmrc|\.pypirc|\.git-credentials|\.claude\.json|\.pgpass|\.my\.cnf)$/.test(name) ||
    /(^|\/)(\.ssh|\.aws|\.gnupg|\.kube|\.azure|Keychains|\.config\/(gh|gcloud|op))(\/|$)|\.docker\/config\.json$/.test(path)
  );
};

/**
 * Two places under a `.claude` folder that hold work and no rules: the worktrees that Claude Code makes, each a
 * copy of the project, and the records of the owner's own factory engine (not its programs in `bin`). What a worktree has as rules of
 * its own, such as `.claude/worktrees/x/.claude/settings.json`, still counts.
 */
const WORKTREE = /(^|\/)\.claude\/worktrees\/(?!\.\.?(\/|$))[^/]+(?=\/(?!\.git$)|$)/gi;
const RECORDS = ['jobs', 'verify', 'review-digest.md'].map(name => join(HOME, '.claude', 'factory', name));
const ownRules = (path: string) => {
  const record = /(^|\/)\.\.(\/|$)/.test(path) ? undefined : RECORDS.find(folder => within(path, [folder]));
  return rulesIn(record ? path.slice(record.length) : path.replace(WORKTREE, ''));
};
/** This Mac's disk takes `.CLAUDE` for `.claude`, so capitals make no difference here. */
const rulesIn = (path: string) =>
  /(^|\/)\.claude(\/|$)/i.test(path) ||
  /(^|\/)\.git\/(hooks(\/|$)|config$)/i.test(path) ||
  /(^|\/)(\.mcp\.json|\.gitconfig)$/i.test(path) ||
  /(^|\/)\.(zshrc|zprofile|zshenv|zlogin|zlogout|bashrc|bash_profile|bash_login|profile)$/i.test(path) ||
  /(^|\/)(\.config\/fish|Library\/Launch(Agents|Daemons))(\/|$)/i.test(path);

const within = (path: string, folders: string[]) => folders.some(folder => path === folder || path.startsWith(folder + sep));

/** The real place of a path, with links followed as far as the path exists. */
function real(path: string): string {
  // No system opens a longer path, so the part after this cannot be there, and each folder in it need not be tried.
  const cut = path.length > 4096 ? path.lastIndexOf(sep, 4096) : path.length;
  let known = path.slice(0, cut) || sep;
  const rest: string[] = cut < path.length ? [path.slice(cut + 1)] : [];
  while (!existsSync(known) && dirname(known) !== known) {
    rest.unshift(basename(known));
    known = dirname(known);
  }
  try {
    return resolve(realpathSync(known), ...rest);
  } catch {
    return path;
  }
}

/** `$HOME`, `${HOME}` and `~` are the same place. `$PWD` is the folder the command runs in. */
const home = (word: string, cwd: string) =>
  word.replace(/^(~(?=\/|$)|\$HOME(?![A-Za-z0-9_])|\$\{HOME\})/, HOME).replace(/^(\$PWD(?![A-Za-z0-9_])|\$\{PWD\})/, cwd);

/** Whether a pattern such as `.e*`, in any part of a path, can match the name of a secret file. */
function matchesSecret(word: string, where: Where) {
  return word.split('/').some(part => {
    inTime(where);
    // A pattern of only `*` and `?` says nothing, and matches no name that starts with a dot. No `[ ]` ends after the last `]`.
    const last = part.lastIndexOf(']') + 1;
    if (!/[*?[]/.test(part) || !/[^*?.]/.test(part.slice(0, last).replace(/\[[^\]]*\]/g, '') + part.slice(last))) return false;
    const source = part.replace(/[.+^$(){}|\\]/g, '\\$&').replace(/\*+/g, '.*').replace(/\?/g, '.');
    try {
      const pattern = new RegExp(`^${source}$`);
      return SECRET_NAMES.some(name => pattern.test(name) && (name[0] !== '.' || part[0] === '.'));
    } catch {
      return true;
    }
  });
}

function place(word: string, where: Where) {
  inTime(where);
  const path = home(word, where.cwd);
  return real(resolve(where.cwd, path));
}

/** Commands that move the folder. */
const MOVES = /^(cd|pushd|popd)$/;
/** Moves the folder for what comes after such a command. A folder that is only known as the command runs is taken for one outside the chat's own. */
function go(name: string, args: string[], where: Where) {
  const { last, stack } = where.been ?? { stack: [] };
  const [to] = apart(args).own.filter(arg => !/^-([LPeqs@]+|-)$/.test(arg));
  // `popd` goes back to the folder that `pushd` kept last, and a bare `pushd` changes places with it. With a word behind it, `popd` does not move.
  if (name === 'popd' && (to !== undefined || !stack.length)) return;
  const back = name !== 'cd' && to === undefined, kept = back ? stack.slice(0, -1) : stack;
  workingFolders(where).add(where.cwd);
  where.been = { last: where.cwd, stack: name === 'pushd' ? [...kept, where.cwd] : kept };
  where.cwd = (back ? stack.at(-1) : to === '-' ? last : undefined) ?? (!to || /[$`]/.test(to) ? '/' : place(to, where));
}
/** Every folder that a command may run in. It is not always the one that `go` arrives at. */
const workingFolders = (where: Where) => where.childFolders ?? where.budget!.folders;
const mayBeIn = (where: Where) => [...new Set([where.cwd, ...workingFolders(where)])];

/** Programs that only show what is in a file. `sed` joins them when its script only prints. */
const PLAIN = /^(cat|head|tail|ls|grep|egrep|fgrep|rg|wc|diff|stat|file)$/;
/**
 * One `sed` step that only prints, deletes, stops or replaces: `28,200p`, `/a/,/b/p`, `5q`, `s/a/b/g`. Nothing that
 * writes, reads another file or runs a program. A `[ ]` part is read as `sed` reads it, so that a `/` inside does
 * not end the pattern. One with another `[` in it, such as `[[:space:]]`, is not followed. There is one way only to read
 * each part: with two, a step with forty of them would take hours.
 */
const SED_PLACE = String.raw`(?:\d+|\$|\/(?:\\.|\[[^\]\[\n]+\]|[^\/\\\[\n])*\/)`;
const SED_STEP = new RegExp(
  String.raw`\s*(?:${SED_PLACE}(?:,(?:\+\d+|${SED_PLACE}))?)?(?:[pdq=]|s([^\w\s\\\[])(?:\\.|\[[^\]\[\n]+\]|(?!\1)[^\\\[\n])*\1(?:\\.|(?!\1)[^\\\n])*\1[gpiI\d]*)[ \t]*(?:[;\n]|$)`,
  'y',
);
function onlyShows(script: string) {
  const end = script.trimEnd().length;
  for (let at = 0; at < end; at = SED_STEP.lastIndex) {
    SED_STEP.lastIndex = at;
    if (!SED_STEP.test(script)) return false;
  }
  return end > 0;
}
/** The places in `args` of the scripts given to `sed`. None when one comes from a file or an option is not known. */
function sedScripts(args: string[]) {
  if (args.some(arg => /^-./.test(arg) && !/^-([nErue]|nE|nr|En|rn|i(\.\w+)?)$/.test(arg))) return [];
  const given = args.flatMap((_, index) => (args[index - 1] === '-e' ? [index] : []));
  const first = args.findIndex((arg, index) => arg !== '' && !arg.startsWith('-') && !/^[<>]/.test(arg) && args[index - 1] !== '-e');
  return given.length ? given : first < 0 ? [] : [first];
}
/** A place in a `sed` script before a command, and the commands that end with their line, or with `;`. */
const SED_AT = /[\s;{}]*(?:(?:\d+(?:~\d+)?|\$|\/(?:\\[^]|[^\/\\\n])*\/|\\([^\\\n])(?:\\[^]|(?!\1)[^\\\n])*\1)[IM]*\s*,?\s*(?:[+~]\d+)?)*[\s!]*/y;
const SED_LINE = /[aicrRwW#](?:\\[^]|[^\\\n])*|[btTv:][^;\n]*|[dDgGhHnNpPxzF={]|[qQlL][ \t]*\d*/y;
const SED_FLAGS = /([gpiImMe\d]*)(?:w[^\n]*)?/y;
/** A shell variable in a `sed` script. It stands for a number, as in `"${from},${to}p"`. In `$p` and `${e}` the `$` is the last line, and a command follows. */
const SED_VARIABLE = /\$\{(?!e\}\s*(?:[;}]|$))[A-Za-z_]\w*\}|\$[A-Za-z_]\w+(?=,)/g;
/** The place behind the next `end` in a text, or -1. With `brackets` one inside of a `[ ]` does not count. Each sign is looked at once, whatever the text is. */
function past(text: string, at: number, end: string, brackets: boolean) {
  for (; at < text.length; at++) {
    if (text[at] === '\\') at++;
    else if (text[at] === end) return at + 1;
    else if (brackets && text[at] === '[') {
      // A `]` that comes first is a sign like any other.
      if (text[at + 1] === '^') at++;
      if (text[at + 1] === ']') at++;
      at = text.indexOf(']', at + 1);
      if (at < 0) return -1;
    }
  }
  return -1;
}
/**
 * Whether a `sed` script runs a program, as GNU `sed` does with `e` and with an `e` behind `s///`. In a `[ ]` part one `sed` ends the pattern at a `/`
 * and another does not, so the script is read both ways. What is not known counts when an `e` follows.
 */
function sedStarts(given: string) {
  // A script that is only known when it runs.
  if (/^\$(\{[A-Za-z_]\w*\}|[A-Za-z_]\w+)$/.test(given)) return true;
  const script = given.replace(SED_VARIABLE, '1');
  const step = (test: RegExp, at: number) => ((test.lastIndex = at), test.exec(script));
  return [true, false].some(brackets => {
    for (let at = 0; ; ) {
      at += step(SED_AT, at)?.[0].length ?? 0;
      if (at >= script.length) return false;
      if (script[at] === 'e') return true;
      if (/[sy]/.test(script[at]!)) {
        const end = script[at + 1] ?? '', middle = past(script, at + 2, end, brackets), last = middle < 0 ? -1 : past(script, middle, end, false);
        if (last < 0) return script.includes('e', at);
        const flags = step(SED_FLAGS, last)!;
        if (flags[1]!.includes('e')) return true;
        at = last + flags[0].length;
      } else {
        const found = step(SED_LINE, at);
        if (!found) return script.includes('e', at);
        at += found[0].length;
      }
    }
  });
}
/** Whether any script that `sed` is given runs a program. One from a file is not read. */
function sedRuns(args: string[]) {
  const scripts: string[] = [];
  let given = false, first: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const long = /^--expression=([^]*)$/.exec(args[i]!), short = /^-[nEsruz]*e([^]*)$/.exec(args[i]!);
    if (long || short || args[i] === '--expression') {
      given = true;
      scripts.push((long ?? short)?.[1] || (args[++i] ?? ''));
    } else if (/^(-[nEsruz]*[fl]|--file|--line-length)$/.test(args[i]!)) i++;
    // On a Mac the word behind `-i` is the ending of the copy that it keeps.
    else if (args[i] === '-i' && /^(\.[\w.]*)?$/.test(args[i + 1] ?? '-')) i++;
    else if (!args[i]!.startsWith('-')) first ??= args[i];
  }
  return [...scripts, ...(given || first === undefined ? [] : [first])].some(sedStarts);
}

/** The options of `awk` that take a value, and those that take its program, or a part of it, from a file. */
const AWK_VALUES = /^(-[bcCghkMnNOPrsStV]*[FvZ]|--(field-separator|assign|locale))$/;
const AWK_FILES = /^(-[bcCghkMnNOPrsStV]*[fEil]|--(fil|exe|inc|loa))/;
/** One part of an `awk` program: a text, a comment, a space, a word, or any other sign. */
const AWK_PART = /"(?:\\[^]|[^"\\\n])*"|#[^\n]*|\s+|[\w$.]+|\|\||[^]/y;
/**
 * Whether an `awk` program can run another one: with `system()`, a `|` to or from a command, or a function called by its name in a variable. A `|` in a
 * text or a pattern is none. Where a `/` may start a pattern or divide, any `|` counts.
 */
function awkRuns(program: string) {
  const text = program.replace(/\\\r?\n/g, ' ');
  const pipe = /(^|[^|])\|(?!\|)/.test(text), calls = /\bsystem\s*\(|@\s*[A-Za-z_]/.test(text);
  if (!pipe && !calls) return false;
  let before = '';
  for (let at = 0; at < text.length; ) {
    AWK_PART.lastIndex = at;
    if (text[at] === '/') {
      const starts = before === '' || /^([(,~!&|{};\n=?:]|\|\||print|printf|return|in|case|else|do)$/.test(before), divides = /^([\w$.]+|\])$/.test(before);
      // A pattern ends on its own line.
      const end = starts ? past(text, at + 1, '/', true) : divides ? at + 1 : -1;
      if (end < 0 || (starts && text.slice(at, end).includes('\n'))) return true;
      at = end;
      before = starts ? ']' : '/';
      continue;
    }
    const part = AWK_PART.exec(text)![0];
    at = AWK_PART.lastIndex;
    if (part === '|' || part === '@' || (part === 'system' && /^\s*\(/.test(text.slice(at, at + 200)))) return true;
    // A quote with no other to close it.
    if (part === '"') return true;
    if (part.includes('\n') && !part.startsWith('"')) before = '\n';
    else if (!/^[\s#]/.test(part)) before = part.startsWith('"') ? ']' : part;
  }
  return false;
}
/** The same for all that `awk` is given. The file of a program is not read, and nor is a program that is only known when it runs. */
function awkStarts(args: string[]) {
  let program = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (AWK_FILES.test(arg)) return true;
    if (AWK_VALUES.test(arg)) i++;
    else if (/^(-[Fv]|--(field-separator|assign)=)/.test(arg)) continue;
    else if (arg.startsWith('-')) {
      if (awkRuns(arg.replace(/^(-e|--source=)/, ''))) return true;
    } else {
      // Behind the program stand files and variables, such as `OFS='|'`. What an option gives is a part of the program.
      if (!(program && ASSIGNS.test(arg) && !/^(-e|--source)$/.test(args[i - 1] ?? '')) && (awkRuns(arg) || (!program && /^\$\{?(?!NF\}?$)[A-Za-z_]\w*\}?$/.test(arg)))) return true;
      program = true;
    }
  }
  return false;
}
export function plainSed(args: string[]) {
  const scripts = sedScripts(args);
  return scripts.length > 0 && scripts.every(index => onlyShows(args[index]!)) && !args.some(arg => arg.startsWith('-i'));
}
const GIT_IN_SANDBOX = "runs Git in a locked agent's folder, whose settings that agent can change";
const IN_SANDBOX = "uses a locked agent's folder with a program that could run what that agent left there";

/**
 * Whether a path is inside a locked agent's work, `<data>/sandboxes/<id>/<folder>/`. Plain readers may
 * read there. `.home` is not part of it: it holds that agent's Git settings.
 */
function inSandbox(path: string, where: Where) {
  const root = resolve(real(where.data), 'sandboxes');
  if (!within(path, [root]) || path === root) return false;
  const [id = '', folder = ''] = path.slice(root.length + 1).split(sep);
  return /^[A-Za-z0-9_-]+$/.test(id) && folder !== '' && folder !== '.home' && !/[*?[{]/.test(folder) && !path.includes('{');
}
const FROM_SANDBOX = "runs a program from the factory's own data, which a locked agent may have written";
/**
 * `git fetch <locked agent's folder> <branch>:<branch>` and nothing more. Git serves a fetch without the
 * settings and hooks of the folder it reads (see SECURITY in `git help upload-pack`), so this is the safe way
 * to take over a locked agent's commits. A `.git` that is a link or a file could point at another repository.
 */
function bringsOver([verb, from = '', ...branches]: string[], where: Where) {
  if (verb !== 'fetch' || /[$`*?[{]/.test(from) || !branches.length || !branches.every(branch => /^[A-Za-z0-9_][\w./-]*(:[A-Za-z0-9_][\w./-]*)?$/.test(branch))) return false;
  if (!within(real(where.cwd), where.folders.map(real))) return false;
  const folder = place(from, where);
  try {
    return inSandbox(folder, where) && lstatSync(join(folder, '.git')).isDirectory();
  } catch {
    return false;
  }
}
const RG_RUNS = 'makes rg run another program';
const IN_MAIN = "changes the owner's main project folder or another session's copy, and this chat has a copy of its own";
/** Git commands that change nothing where they run. `fetch` only brings in what GitHub has. */
const MAIN_READS = /^(status|diff|log|show|blame|grep|ls-files|ls-tree|ls-remote|rev-parse|rev-list|describe|shortlog|cat-file|merge-base|show-ref|for-each-ref|check-ignore|fetch|version|help)$/;
/** A copy lies inside the main folder, so the chat's own copies are left out. */
function inMain(path: string, where: Where) {
  const at = real(path);
  return !!where.main && within(at, where.main.map(real)) && !within(at, where.folders.map(real));
}
/** Commands that change every file they name, and those that only change the last one. Reading from the main folder is fine. */
const CHANGES_EACH = /^(rm|rmdir|unlink|mv|tee|touch|mkdir|truncate|chmod)$/;
const CHANGES_LAST = /^(cp|ln|install|rsync)$/;
function changesMain(name: string, args: string[], where: Where) {
  const files = args.filter(arg => !/^[-<>|]/.test(arg));
  const each = CHANGES_EACH.test(name) || (name === 'sed' && has(args, /^-[nEr]*i/, '--in-place'));
  const changed = each ? files : CHANGES_LAST.test(name) ? files.slice(-1) : [];
  return changed.some(file => !/[$`]/.test(home(file, where.cwd)) && inMain(place(file, where), where));
}
const THROUGH_LINKS = "reads a locked agent's folder in a way that can follow a link that agent made";
/** Options that make a plain reader follow links it meets below a folder. */
const FOLLOWS: Record<string, RegExp> = {
  grep: /^(-[A-Za-z]*[RSO]|--dereference-recursive)/, egrep: /^(-[A-Za-z]*[RSO]|--dereference-recursive)/, fgrep: /^(-[A-Za-z]*[RSO]|--dereference-recursive)/,
  rg: /^(-[A-Za-z]*L|--follow)/, diff: /^(-[A-Za-z]*[rN]|--recursive|--from-file|--to-file)/, ls: /^(-[A-Za-z]*[LH]|--dereference)/, wc: /^--files0-from/, file: /^(-[A-Za-z]*[fmz]|--files-from|--magic-file|--uncompress)/,
};

/**
 * Why reading this path needs the owner, if it does. `by` is the program that reads: a plain reader,
 * or one of the reading tools, may read a locked agent's work.
 */
function reading(word: string, where: Where, by = '') {
  word = home(word, where.cwd);
  // A path that begins with another variable can lead anywhere.
  if (/^(\$\w+|\$\{\w+\}|\$\(…\))\//.test(word)) return 'reads a path that is only known when it runs';
  if (/[$`]/.test(word)) return undefined;
  const path = place(word, where);
  if (within(path, [real(where.data)]) && !inSandbox(path, where)) return "reads the factory's own data, which holds keys";
  if (matchesSecret(word, where)) return 'reads files by a pattern that can match a secret';
  if (secretFile(path) || secretFile(word)) return 'reads a file that can hold secrets';
  if (inSandbox(path, where)) {
    // A pattern can match a link that the locked agent made, and a link is only followed here when the path is whole.
    if (!word.includes('{') && (by === 'tool' || (by === 'plain' && !/[*?[]/.test(word)))) return undefined;
    return by === 'plain' || by === 'tool' ? THROUGH_LINKS : by === 'git' ? GIT_IN_SANDBOX : IN_SANDBOX;
  }
  return undefined;
}

/** For a pattern such as `src/*.ts`, the folder before the pattern. Any other word stays as it is. */
function folderBefore(word: string) {
  const star = word.search(/[*?[{]/);
  return star < 0 ? word : word.slice(0, word.lastIndexOf('/', star) + 1) || '.';
}
/** Why writing this path needs the owner, if it does. */
function writing(word: string, where: Where) {
  if (DEVICES.test(word)) return undefined;
  word = home(word, where.cwd);
  const star = word.search(/[*?[{]/);
  if (/[$`]/.test(word) || (star >= 0 && word.slice(star).includes('..'))) return 'writes to a place that is only known when it runs';
  word = folderBefore(word);
  const path = place(word, where);
  if (within(path, [real(where.data), real(where.source)])) return "changes the factory's own folder";
  // Before the kinds of file: auto mode may let a write to the main folder's `.env` through.
  if (inMain(path, where)) return IN_MAIN;
  if (secretFile(path) || secretFile(word)) return 'changes a file that can hold secrets';
  if (ownRules(path) || ownRules(word)) return OWN_RULES;
  if (within(path, where.folders.map(real))) return undefined;
  if (within(path, SCRATCH)) return undefined;
  return "writes outside this chat's project folders";
}

/** A simple command is a list of words. `<`, `>`, `>>` and `<<` stay as words of their own, and `|` comes first after a pipe. */
type Command = string[];
/** The body and the text to either side of its redirect on the opening line. */
type HereDocument = { before: string; after: string; program: string };
/** They stand among the commands where a part in `( )`, `$( )` or backticks starts and ends. */
const OPENS: Command = ['('], CLOSES: Command = [')'];

/**
 * Splits a shell command into its simple commands, including those inside `$( )` and backticks.
 * Text in quotes stays inside its word. Returns nothing when the command cannot be read. Of two ways to read it, this is the more likely one.
 */
export const parse = (text: string) => readings(text)[0]?.filter(words => words !== OPENS && words !== CLOSES);
/** Whether there is only one way to read a text, so that `parse` did not have to guess. */
export const unambiguous = (text: string) => readings(text).length === 1;
/**
 * What `parse` gives, together with the brackets, for each way to read a text. There are two ways where a sign can mean two things: the first
 * takes it for what it most likely means there, and the second for what it means everywhere else. Whoever judges a text judges both, so a wrong
 * guess hides nothing.
 */
function readings(text: string, documents?: Map<Command, HereDocument[]>, first = true): (Command[] | undefined)[] {
  const commands: Command[] = [];
  /** How many `case` are open. */
  let cases = 0, unsure = false;
  /** Asked at such a sign. True in the first reading, which is then not the only one. */
  const guess = () => (unsure ||= first);
  /** Reads from `i` to the end, or to the `)` or backtick that closes the part. Returns where it stopped. */
  const read = (i: number, stop?: string): number | undefined => {
    if (stop) commands.push(OPENS);
    const outside = cases;
    let words: Command = [];
    let word: string | undefined;
    const waiting: { end: string; filled: boolean; words: Command; start: number; after: number }[] = [];
    const endWord = () => {
      // A sign in quotes is a word like any other. The backslash keeps the two apart.
      if (word !== undefined) words.push(/^(<<?|>>?)$/.test(word) ? `\\${word}` : word);
      word = undefined;
    };
    const endCommand = () => {
      endWord();
      if (words.length) commands.push(words);
      // The shell takes these two for its own words only in front of a command, or behind others of its own. An `esac` ends no `case` outside its brackets.
      const own = words.find(word => word === 'esac' || (word !== '|' && word !== 'time' && !KEYWORDS.test(word)));
      if (own === 'case') cases++;
      else if (own === 'esac' && cases > outside) cases--;
      words = [];
    };
    /** A `$( )`, `<( )` or backtick part is a command of its own. Its place in the word is marked. */
    const inner = (from: number, close: string) => {
      const end = read(from, close);
      word = (word ?? '') + '$(…)';
      return end;
    };
    /** In zsh `>!` writes over a file, as `>|` does, and both signs can follow `>>` and `&>` as well. */
    const skipForce = () => {
      if (/[|!]/.test(text[i + 1] ?? '') && guess()) i++;
    };
    for (; i < text.length; i++) {
      const c = text[i];
      const next = text[i + 1];
      if (c === stop) {
        if (waiting.length) return undefined;
        endCommand();
        // The bracket behind a pattern of `case` ends only that pattern.
        if (c === ')' && cases > outside && guess()) continue;
        commands.push(CLOSES);
        return i;
      }
      if (c === '\\') {
        if (next !== '\n') word = (word ?? '') + (next ?? '');
        i++;
      } else if (c === "'") {
        const end = text.indexOf("'", i + 1);
        if (end < 0) return undefined;
        word = (word ?? '') + text.slice(i + 1, end);
        i = end;
      } else if (c === '"') {
        word = word ?? '';
        for (i++; text[i] !== '"'; i++) {
          if (i >= text.length) return undefined;
          if (text[i] === '\\' && /["\\$`\n]/.test(text[i + 1] ?? '')) word += text[++i] === '\n' ? '' : text[i];
          else if (text[i] === '`' || (text[i] === '$' && text[i + 1] === '(')) {
            const end = text[i] === '`' ? inner(i + 1, '`') : inner(i + 2, ')');
            if (end === undefined) return undefined;
            i = end;
          } else word += text[i];
        }
      } else if (c === '`' || ((c === '$' || c === '<' || c === '>') && next === '(')) {
        const end = c === '`' ? inner(i + 1, '`') : inner(i + 2, ')');
        if (end === undefined) return undefined;
        i = end;
      } else if (c === '<' || c === '>') {
        // A number just before is the stream's number, not a word.
        if (word !== undefined && /^\d+$/.test(word)) word = undefined;
        endWord();
        if (c === '<' && next === '<' && text[i + 2] !== '<') {
          const start = i;
          i += text[i + 2] === '-' ? 2 : 1;
          const name = /^[ \t]*(?:'([^'\n]*)'|"([^"\n]*)"|(\\?[^\s;&|<>()'"`]+))/.exec(text.slice(i + 1));
          if (!name) return undefined;
          // The shell fills in `$( )` in the lines only when the end word is written without quotes.
          waiting.push({ end: name[1] ?? name[2] ?? name[3].replace('\\', ''), filled: name[3] !== undefined && !name[3].includes('\\'), words, start, after: i + 1 + name[0].length });
          words.push('<<');
          i += name[0].length;
        } else if (c === '<') {
          if (next === '<') i += 2;
          // `<&3` and `<&-` take a stream in place of a file.
          else if (next === '&' && guess()) i++;
          words.push('<');
        } else {
          const twice = next === '>';
          if (twice || next === '|') i++;
          if (text[i + 1] === '&') {
            // `>&2` and `2>&1` join two streams. `>&file` writes a file.
            const stream = /^&(\d+|-)(?![\w./])/.exec(text.slice(i + 1));
            i += stream ? stream[0].length : 1;
            if (stream) continue;
          }
          words.push(twice ? '>>' : '>');
          skipForce();
        }
      } else if (c === '&' && next === '>') {
        endWord();
        words.push('>');
        i += text[i + 2] === '>' ? 2 : 1;
        skipForce();
      } else if (c === ' ' || c === '\t' || c === '\r') {
        endWord();
      } else if (c === '\n' && waiting.length) {
        endCommand();
        // The lines of a here-document are text, not commands.
        for (const { end, filled, words: owner, start, after } of waiting.splice(0)) {
          const first = i + 1;
          let from = first, to = first;
          for (;; from = to + 1) {
            to = text.indexOf('\n', from);
            if (to < 0) to = text.length;
            if (text.slice(from, to).replace(/^\t+/, '') === end) break;
            if (to === text.length) return undefined;
          }
          if (filled && /`|\$\(/.test(text.slice(first, from))) return undefined;
          // Keep the actual command object. Identical interpreter calls can run in different folders.
          if (documents) {
            const bodies = documents.get(owner) ?? [];
            bodies.push({
              before: text.slice(Math.max(0, start - 400), start).split('\n').at(-1)!,
              after: text.slice(after, after + 400).split('\n')[0]!,
              program: text.slice(first, from - 1),
            });
            documents.set(owner, bodies);
          }
          i = to;
        }
        i--;
      } else if (c === '(') {
        endCommand();
        const end = read(i + 1, ')');
        if (end === undefined) return undefined;
        i = end;
      } else if (c === '|' && next !== '|') {
        endCommand();
        words.push('|');
        if (next === '&') i++;
      } else if (c === '\n' || c === ';' || c === '&' || c === '|' || c === ')') {
        endCommand();
        if (c === next) i++;
      } else if (c === '#' && word === undefined) {
        const end = text.indexOf('\n', i);
        i = end < 0 ? text.length : end - 1;
      } else word = (word ?? '') + c;
    }
    if (waiting.length || stop) return undefined;
    endCommand();
    return i;
  };
  const whole = read(0) === undefined ? undefined : commands;
  return unsure ? [whole, ...readings(text, documents, false)] : [whole];
}

/**
 * Each command of a text, with the folder that it runs in. A `cd` moves that folder for the commands after it, up to the end of the brackets
 * that it stands in.
 */
function* walk(commands: Command[], where: Where): Generator<[Command, Where]> {
  const around: Where[] = [];
  let here = { ...where };
  for (const words of commands) {
    if (words === OPENS) {
      around.push(here);
      here = { ...here };
    } else if (words === CLOSES) here = around.pop()!;
    else yield [words, here];
  }
}
/**
 * Takes the redirects out of a command, wherever they stand: `2>err.txt bash >log.txt x.sh` is `bash x.sh`, with two files beside it. `own` are
 * the words that the program is given, and `files` the signs with their files.
 */
export function apart(words: Command): { own: Command; files: Command } {
  const own: Command = [], files: Command = [];
  let open = false;
  for (const word of words) {
    const sign = /^(<<?|>>?)$/.test(word);
    (sign || open ? files : own).push(word);
    // What ends a `<<` is left out by the parser.
    open = sign && word !== '<<';
  }
  return { own, files };
}

/** The command's own words, without options: `git -C x push -f` gives `push`. */
const plain = (words: string[]) => words.filter(word => !word.startsWith('-'));
const has = (words: string[], ...flags: (string | RegExp)[]) =>
  words.some(word => flags.some(flag => (typeof flag === 'string' ? word === flag || word.startsWith(flag + '=') : flag.test(word))));

/** The words that make a git command start another program. Most git commands also take the start of a long option for the whole of it. */
const GIT_STARTS: [verb: RegExp, option: RegExp][] = [
  [/^difftool$/, /^(-[a-zA-Z]*x|--extc)/],
  [/^grep$/, /^(-[abcEFGhHiIlLnopPqrvwWz]*O|--op)/],
  [/^(fetch|ls-remote)$/, /^--(upl|exe)/],
  [/^rebase$/, /^(-[a-zA-Z]*x|--ex)/],
  [/^submodule$/, /^foreach$/],
];
const startsOther = (verb: string, words: string[]) => GIT_STARTS.some(([name, option]) => name.test(verb) && words.some(word => option.test(word)));
function git(args: string[], where: Where): string | undefined {
  // Turned round, since taking the first of many words off a list moves all the others.
  const rest = [...args].reverse();
  let odd: string | undefined;
  while (rest.at(-1)?.startsWith('-')) {
    const option = rest.pop()!;
    if (option === '-c' || option.startsWith('--config-env')) {
      const value = rest.pop() ?? '';
      if (!GIT_SETTINGS.test(value)) odd ??= 'sets a git setting for this command, which can start another program';
    } else if (option === '-C' || option === '--git-dir' || option === '--work-tree') {
      const folder = place(rest.pop() ?? '', where);
      if (!within(folder, where.folders.map(real))) odd ??= 'uses git in a folder outside this chat';
      where = { ...where, cwd: folder };
    } else if (/^--(git-dir|work-tree|exec-path)=/.test(option)) {
      odd ??= 'points git at another folder';
      const folder = place(option.slice(option.indexOf('=') + 1), where);
      if (inMain(folder, where)) where = { ...where, cwd: folder };
    }
  }
  const [verb = '', ...more] = rest.reverse();
  const names = plain(more);
  if (verb === 'push') return 'pushes to a remote';
  if (inMain(where.cwd, where) && !MAIN_READS.test(verb) && !(verb === 'worktree' && names[0] === 'list')) return IN_MAIN;
  if (odd) return odd;
  if (verb === 'merge' || verb === 'pull' || verb === 'rebase') return 'merges or rewrites commits';
  if (verb === 'clean') return has(more, /^-[a-zA-Z]*n/, '--dry-run') ? undefined : 'deletes files that git does not track';
  if (verb === 'reset') return has(more, '--hard', '--merge', '--keep') ? 'discards changes' : undefined;
  if (verb === 'restore') return has(more, '--staged', '-S') && !has(more, '--worktree', '-W') ? undefined : 'discards changes';
  if (verb === 'rm') return has(more, '--cached') ? undefined : 'deletes files';
  if (verb === 'checkout' || verb === 'switch') {
    if (has(more, '--', '.', '-f', '--force', '-B', '-C', '--discard-changes', '-p', '--patch', '--ours', '--theirs')) return 'discards changes';
    if (has(more, '-b', '-c', '--orphan', '--detach', '-d', '-')) return undefined;
    // `git checkout name` changes branch, but discards changes when the name is a file.
    return names.length > 1 || names.some(name => existsSync(resolve(where.cwd, name))) ? 'discards changes' : undefined;
  }
  if (verb === 'branch') return has(more, /^-[a-zA-Z]*[dDfM]/, '--delete', '--force') ? 'deletes or moves a branch' : undefined;
  if (verb === 'tag') return has(more, /^-[a-zA-Z]*[df]/, '--delete', '--force') ? 'deletes or moves a tag' : undefined;
  if (verb === 'stash') return /^(drop|clear)$/.test(names[0] ?? '') ? 'discards stashed changes' : undefined;
  if (verb === 'remote') return !names.length || /^(show|get-url)$/.test(names[0]) ? undefined : 'changes where git pushes and fetches';
  if (verb === 'config') return has(more, '--get', '--get-all', '--get-regexp', '--list', '-l') || (names[0] === 'get' || names[0] === 'list') ? undefined : 'changes git settings';
  if (verb === 'worktree') return names[0] === 'list' ? undefined : 'adds or removes a working folder';
  if (verb === 'reflog') return /^(expire|delete)$/.test(names[0] ?? '') ? 'deletes history' : undefined;
  if (verb === 'commit' && has(more, '--no-verify', /^-[a-zA-Z]*n[a-zA-Z]*$/)) return "skips the project's commit checks";
  if (!GIT_READS.test(verb) && !within(real(where.cwd), where.folders.map(real))) return 'changes a repository outside this chat';
  // What `git bisect run` runs is judged by `acts`.
  if (startsOther(verb, more)) return 'makes git run another program';
  if (GIT_QUIET.test(verb)) return undefined;
  return 'is a git command that can change history, remotes or files';
}

/** Options of `gh api` that take the next word as their value. */
const GH_API_VALUE = /^(-i*[XfFHpqt]|--(method|field|raw-field|input|header|preview|jq|template|hostname|cache))$/;

/**
 * Whether this is `gh api graphql` with one query written out in full, which GitHub only answers. `gh` sends
 * every GraphQL call as a POST, so the text decides: a document that starts as a query can only change
 * something through a second operation, and GitHub runs that one only when `operationName` names it.
 * Every option that is not known here, and every value from a file, counts as unreadable.
 */
function onlyAsks(args: string[]) {
  const rest = [...args].reverse();
  if (rest.pop() !== 'api') return false;
  const fields: string[] = [];
  let endpoints = 0;
  while (rest.length) {
    const arg = rest.pop()!;
    const glued = /^(?:-[fF]|--(?:field|raw-field)=)([\s\S]+)$/.exec(arg)?.[1];
    if (glued !== undefined) fields.push(glued);
    else if (/^(-[fF]|--(field|raw-field))$/.test(arg)) fields.push(rest.pop() ?? '');
    else if (/^(-[qt]|--(jq|template))$/.test(arg)) rest.pop();
    else if (arg === 'graphql') endpoints++;
    else if (!/^(--(jq|template)=[\s\S]*|--paginate|--slurp|--include|-i|--silent)$/.test(arg)) return false;
  }
  const documents: string[] = [];
  for (const field of fields) {
    const [, name, value = ''] = /^([A-Za-z_]\w*)=([\s\S]*)$/.exec(field) ?? [];
    if (!name || name === 'operationName' || value.startsWith('@')) return false;
    if (name === 'query') documents.push(value);
  }
  const [document = ''] = documents;
  return endpoints === 1 && documents.length === 1 && /^\s*(query\b|\{)/.test(document) && !/\b(mutation|subscription)\b|`|\$[({]/i.test(document);
}

function github(given: string[]): string | undefined {
  // A redirect can stand between the words, and says nothing about what `gh` does: `gh 2>/dev/null pr view 5`.
  const args = apart(given).own;
  const [group = '', verb = ''] = plain(args);
  if (group === 'api') {
    if (onlyAsks(args)) return undefined;
    // Every method given, in any spelling: `-X PUT`, `-XPUT`, `-iXPUT`, `--method PUT`, `--method=PUT`.
    const methods = args.flatMap((arg, index) => {
      const glued = /^(?:-i*X=?|--method=)([\s\S]+)$/.exec(arg)?.[1];
      if (glued === undefined && !/^(-i*X|--method)$/.test(arg)) return [];
      // Right after an option that waits for a value, as in `-f --method=GET`, this is that value and not a method.
      return [GH_API_VALUE.test(args[index - 1] ?? '') ? '' : (glued ?? args[index + 1] ?? '')];
    });
    if (methods.length > 1 || methods.some(method => method.toUpperCase() !== 'GET')) return 'changes something on GitHub';
    // With fields, `gh` sends a POST unless it is told to GET.
    if (!methods.length && has(args, '--field', '--raw-field', '--input', /^-i*[fF]/)) return 'changes something on GitHub';
    if (/graphql/.test(args.join(' '))) return 'changes something on GitHub';
    return undefined;
  }
  if (group === 'auth') return verb === 'status' ? undefined : 'reads or changes the GitHub login';
  if (/^(status|search|help|version|--version|browse)$/.test(group)) return undefined;
  if (/^(list|view|status|diff|checks|watch|checkout|download)$/.test(verb)) return undefined;
  return 'changes something on GitHub';
}

/**
 * Whether a path lies in one of these folders, however it is written: this Mac takes `/TMP` for `/tmp`, and shows its disk a second time under
 * `/System/Volumes/Data`. Only for finding a script to read: a write to a path in such a spelling still asks.
 */
function lies(path: string, folders: string[]) {
  const same = (one: string) => {
    try {
      const { dev, ino } = statSync(one);
      return `${dev} ${ino}`;
    } catch {
      return undefined;
    }
  };
  if (within(path, folders)) return true;
  const known = folders.map(same).filter(Boolean);
  // No system opens a longer path.
  for (let at = path.slice(0, 4096); ; at = dirname(at)) {
    if (known.includes(same(at))) return true;
    if (dirname(at) === at) return false;
  }
}
/** The nearest folder at or above `from`, inside the chat's folders, that holds `name`. */
function nearest(from: string, name: string, where: Where, inside = within) {
  const folders = where.folders.map(real);
  for (let folder = real(from); inside(folder, folders); folder = dirname(folder)) {
    inTime(where);
    if (existsSync(resolve(folder, name))) return resolve(folder, name);
    if (dirname(folder) === folder) break;
  }
  return undefined;
}

/** The options of a package manager that take the next word as a value. For pnpm `-w` is the top of the project, and takes none. */
const PACKAGE_VALUES = /^(-[jwCF]|--(workspace|prefix|dir|cwd|filter|filter-prod|registry|loglevel|userconfig|cache|reporter|tag|otp|access|include|exclude|from|jobs))$/;
const takesNext = (name: string, option: string) => PACKAGE_VALUES.test(option) && !(name === 'pnpm' && option === '-w');
/**
 * The words that say what a package manager does, without its options: once as they stand, and once without the values of options as well, as
 * in `pnpm --filter app run x`. Both count, since not every option is known.
 */
function packageWords(name: string, args: string[]): string[][] {
  const all = [plain(args), args.filter((arg, index) => !arg.startsWith('-') && !takesNext(name, args[index - 1] ?? ''))];
  // `yarn workspace app run x` and `yarn workspaces foreach run x`.
  const inside = all.map(words => (words[0] === 'workspace' ? words.slice(2) : words[0] === 'workspaces' ? words.slice(words[1] === 'foreach' ? 2 : 1) : words));
  // Newer versions of yarn publish with `yarn npm publish`, and `yarn npm tag` is the `dist-tag` of npm.
  return inside.map(words => (name !== 'yarn' || words[0] !== 'npm' ? words : words[1] === 'tag' ? ['dist-tag', ...words.slice(2)] : words.slice(1)));
}
/** The place in `words` behind the options at `at` and their values. A `--` ends the options. */
function behindOptions(name: string, words: string[], at: number) {
  while (words[at]?.startsWith('-')) {
    if (words[at] === '--') return at + 1;
    at += takesNext(name, words[at]!) || /^(-p|--(package|spec|python))$/.test(words[at]!) ? 2 : 1;
  }
  return at;
}
/** The word of these that starts a program, as in `pnpm --filter app exec x`. */
const starting = (name: string, args: string[], verbs: RegExp) => (/^(npm|pnpm|yarn|bun)$/.test(name) ? packageWords(name, args).map(([verb = '']) => verb).find(verb => verbs.test(verb)) : undefined);

/** Why `npx name`, `pnpm dlx name` and their kind need the owner: they can download a package and run it. */
function fetched(name: string, args: string[], where: Where): string | undefined {
  const verb = FETCHERS.test(name) ? '' : plain(args)[0];
  const rest = verb ? args.slice(args.indexOf(verb) + 1) : args;
  const fetches = 'downloads a package and runs it';
  if (verb === 'dlx' || verb === 'create' || verb === 'init' || name === 'uvx' || name === 'pipx') return fetches;
  if (has(rest.slice(0, rest.findIndex(arg => !arg.startsWith('-')) + 1 || rest.length), '-y', '--yes', '-p', '--package', '-c', '--call')) return fetches;
  const program = rest.find(arg => arg !== '--' && !arg.startsWith('-'));
  if (!program) return undefined;
  if (/[@/:]/.test(program.slice(1)) || /[$`]/.test(program)) return fetches;
  if (KNOWN_TOOLS.test(program) || nearest(where.cwd, `node_modules/.bin/${program}`, where)) return undefined;
  return `${fetches} unless the project already has ${program.slice(0, 40)}`;
}

/** Only a complete, readable package file can tell us what a script does. */
function readPackage(file: string): { name?: string; scripts?: Record<string, unknown>; workspaces?: unknown } | undefined {
  const found = contents(file);
  if (!found?.text || found.size > LOOK_MAX) return undefined;
  try {
    const value = JSON.parse(found.text);
    return value && typeof value === 'object' && !Array.isArray(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/** npm declares its members in package.json. pnpm keeps them in a separate file. */
function workspacePatterns(manager: string, root: string): unknown {
  if (manager === 'pnpm') {
    const file = join(root, 'pnpm-workspace.yaml');
    if (!within(real(file), [root])) return undefined;
    const found = contents(file);
    if (!found?.text || found.size > 64 * 1024) return undefined;
    try {
      return parseYaml(found.text, { maxAliasCount: 0, logLevel: 'error' })?.packages;
    } catch {
      return undefined;
    }
  }
  const workspaces = readPackage(join(root, 'package.json'))?.workspaces;
  return workspaces && typeof workspaces === 'object' && 'packages' in workspaces ? workspaces.packages : workspaces;
}

/** Match exact workspace names and paths. If the selection is uncertain, keep the root as a possibility. */
function selectedWorkspaces(manager: string, root: string, selectors: string[], where: Where): string[] | undefined {
  const patterns = workspacePatterns(manager, root);
  if (!Array.isArray(patterns) || !patterns.length) return undefined;
  const found = new Set<string>(), matched = new Set<string>();
  const paths = selectors.map(word => manager === 'pnpm' && !word.startsWith('./') ? undefined : place(word, { ...where, cwd: root }));
  let remaining = 256;
  const visit = (dir: string) => {
    inTime(where);
    const file = join(dir, 'package.json');
    if (!existsSync(file) || !within(real(file), [root])) return;
    const name = readPackage(file)?.name;
    selectors.forEach((word, i) => {
      const path = paths[i];
      if (word === name || (path && within(dir, [path]))) {
        found.add(dir);
        matched.add(word);
      }
    });
  };
  if (manager === 'pnpm') visit(root);
  for (const pattern of patterns) {
    inTime(where);
    if (typeof pattern !== 'string' || --remaining < 0) return undefined;
    // Expand only literal paths and a single final star, within the project and the time and directory limits.
    const path = pattern.replace(/\/+$/, ''), star = basename(path) === '*', parent = star ? dirname(path) : path;
    if (/[*?{}[!]/.test(parent)) return undefined;
    const dir = real(resolve(root, parent));
    if (!within(dir, [root])) return undefined;
    if (!star) {
      visit(dir);
      continue;
    }
    if (!existsSync(dir)) continue;
    const entries = opendirSync(dir);
    try {
      for (let entry; (entry = entries.readSync());) {
        if (--remaining < 0) return undefined;
        if (entry.isDirectory() && entry.name !== 'node_modules' && !entry.name.startsWith('.')) visit(join(dir, entry.name));
      }
    } finally {
      entries.closeSync();
    }
  }
  return selectors.every(word => matched.has(word)) ? [...found] : undefined;
}

/** A directory option selects a different root. A workspace or filter selects members of that root. */
function packageFolders(manager: string, args: string[], where: Where): string[] | undefined {
  if (manager !== 'npm' && manager !== 'pnpm') return undefined;
  const npm = manager === 'npm';
  const selectors: string[] = [];
  let prefix: string | undefined, includeRoot = false;
  for (let i = 0; i < args.length && args[i] !== '--'; i++) {
    const arg = args[i]!;
    if (!npm && !arg.startsWith('-')) break;
    if (!npm && /^(?:-w|-r|--workspace-root|--recursive)$/.test(arg)) return undefined;
    if (npm && /^--(?:include-workspace-root|iwr)(?:=true)?$/.test(arg)) includeRoot = true;
    const option = (npm ? /^(-C|-w|--prefix|--workspace)(?:=(.*))?$/ : /^(-C|-F|--dir|--filter)(?:=(.*))?$/).exec(arg);
    if (!option) {
      if (takesNext(manager, arg)) i++;
      continue;
    }
    const value = option[2] ?? args[++i];
    if (!value || /[$`*?{]/.test(value) || (!npm && /[!^\[]|\.\.\./.test(value))) return undefined;
    if (/^(?:--prefix|--dir|-C)$/.test(option[1]!)) prefix = value;
    else selectors.push(value);
  }
  if (!prefix && !selectors.length) return undefined;
  const root = prefix ? place(prefix, where) : real(where.cwd);
  if (!within(root, where.folders.map(real)) || !existsSync(join(root, 'package.json'))) return undefined;
  if (!selectors.length) return [root];
  const selected = selectedWorkspaces(manager, root, selectors, where);
  return selected && includeRoot ? [root, ...selected] : selected;
}

/** Why a package script needs the owner: by its name, or by what its own text would do. */
function script(name: string, args: string[], where: Where): string | undefined {
  const end = args.indexOf('--'), options = end < 0 ? args : args.slice(0, end);
  // An option can name the folder of the package. A value that is none leads to the same package file as without it.
  const values = options.flatMap((arg, index) => (takesNext(name, options[index - 1] ?? '') ? [arg] : (/^--(?:workspace|prefix|dir|cwd|filter)=(.+)$/.exec(arg)?.slice(1) ?? [])));
  let certain = true;
  const from = [...new Set(mayBeIn(where).flatMap(cwd => {
    const here = { ...where, cwd };
    const selected = packageFolders(name, options, here);
    if (!selected) certain = false;
    return selected ?? [cwd, ...values.map(value => place(value, here))];
  }))];
  // A resolved selector such as `-w release` names a package, never a script.
  const choices = packageWords(name, args);
  return strongest((certain ? choices.slice(1) : choices).map(words => scriptOf(name, words, from, where)));
}
function scriptOf(name: string, words: string[], from: string[], where: Where): string | undefined {
  const run = /^(run|run-script)$/.test(words[0] ?? '');
  const title = run ? words[1] : /^(test|start|stop|restart|build|dev|lint|format|typecheck|check|deploy|release)$/.test(words[0] ?? '') || name !== 'npm' ? words[0] : undefined;
  if (!title) return undefined;
  if (SHIPS.test(title)) return `runs the package script ${title.slice(0, 40)}, whose name says it ships or destroys something`;
  const judged = (manifest: string | undefined) => {
    if (!manifest) return undefined;
    const pkg = readPackage(manifest);
    if (!pkg) return 'runs a package script that could not be read, and so maybe pushes to a remote';
    const scripts = pkg.scripts ?? {};
    if (typeof scripts[title] !== 'string' && !run) return undefined;
    const parts = [`pre${title}`, title, `post${title}`].map(part => {
      const text = scripts[part];
      return typeof text === 'string' ? inside(`the package script ${part.slice(0, 40)}`, text, `${manifest} ${part}`, { ...where, cwd: dirname(manifest), childFolders: new Set(), been: undefined }) : undefined;
    });
    return strongest([...parts, tooDeep(where)]);
  };
  return strongest([...new Set(from.map(cwd => nearest(cwd, 'package.json', where, lies)))].map(judged));
}

/** The largest script file that is judged, and the most that one tool call judges in all. Of a larger one only this much is searched for a push. */
const SCRIPT_MAX = 256 * 1024;
const SCRIPTS_MAX = 512 * 1024;
const LOOK_MAX = 1024 * 1024;
/** How many paths are kept of those that one tool call writes. */
const WROTE_MAX = 64;
const ENDINGS: Record<string, string> = { py: 'python3', js: 'node', mjs: 'node', cjs: 'node', ts: 'node', rb: 'ruby', pl: 'perl', php: 'php', lua: 'lua', tcl: 'tclsh' };
/** Which program a script file is for: by its first line, then by its ending. All shells are `shell`. */
function kind(text: string, file: string): string {
  const first = /^#!\s*(\S+)(?:\s+(\S+))?/.exec(text);
  const program = first ? basename(basename(first[1]!) === 'env' ? (first[2] ?? '') : first[1]!) : '';
  if (program) return SHELLS.test(program) ? 'shell' : program;
  return ENDINGS[/\.(\w+)$/.exec(file)?.[1] ?? ''] ?? 'shell';
}
/** A program for this Mac or for Linux by its first bytes, Mach-O or ELF. A real one has a zero byte among them. Without one, a shell runs the file. */
const COMPILED = /^(\xfe\xed\xfa[\xce\xcf]|[\xce\xcf]\xfa\xed\xfe|\xca\xfe\xba\xbe|\x7fELF)[^]*\0/;
/** What a file holds, up to `LOOK_MAX`, without waiting for it. There is no text when it cannot be read, and no answer when no file is there. */
function contents(at: string): { text?: string; size: number; compiled?: boolean } | undefined {
  let fd: number | undefined;
  try {
    // One open file for the check and the read, so the file cannot change between them. Without the second flag, opening a pipe would wait.
    fd = openSync(at, constants.O_RDONLY | constants.O_NONBLOCK);
    const file = fstatSync(fd), bytes = Buffer.alloc(Math.min(file.size, LOOK_MAX));
    if (file.isDirectory()) return undefined;
    if (!file.isFile() || readSync(fd, bytes, 0, bytes.length, 0) < bytes.length) return { size: 0 };
    // A shell skips a zero byte, so `gi\0t` is `git`.
    return { text: bytes.toString('utf8').replaceAll('\0', ''), size: file.size, compiled: COMPILED.test(bytes.toString('latin1', 0, 16)) };
  } catch (error) {
    // A file that is not there runs nothing. Any other error means that there is one.
    return /^(ENOENT|ENOTDIR|ENAMETOOLONG)$/.test((error as NodeJS.ErrnoException).code ?? '') ? undefined : { size: 0 };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
/**
 * The same for a script. There is also no answer for one that is not opened: outside the chat's own folders, the owner's main folders and the
 * temporary folders, or a file that can hold secrets.
 */
function look(named: string, where: Where) {
  // Symlinks are followed first, so a link that leaves the project is not read.
  const at = place(named, where);
  return lies(at, [...[...where.folders, ...(where.main ?? [])].map(real), ...SCRATCH]) && !reading(named, where) ? contents(at) : undefined;
}

const pushesIn = (what: string) => `runs ${what}, which pushes to a remote or changes something on GitHub, as far as its text shows`;
const TOO_DEEP = 'runs scripts that call each other too deeply to read';
/** From the fourth script on it asks in any case. */
const tooDeep = ({ scripts = [] }: Where) => (scripts.length >= 3 ? TOO_DEEP : undefined);
/** Why the text of a script needs the owner. `what` names the script file or the package script, and `key` tells it from all others. */
function inside(what: string, text: string, key: string, where: Where): string | undefined {
  const above = where.scripts ?? [], budget = where.budget!;
  // A script that runs itself is being read already.
  if (above.includes(key)) return TOO_DEEP;
  // What was found before still holds, unless more is known by now of what the call writes and where it goes.
  const known = [above.length, workingFolders(where).size, budget.pushes, [...budget.texts.values()].reduce((sum, one) => sum + one.length, 0), ...[...budget.wrote.values()].map(from => from.size)], id = `${known.join(' ')} ${key}`;
  if (!budget.read.has(id)) budget.read.set(id, insideOnce(what, text, key, where));
  return budget.read.get(id);
}
function insideOnce(what: string, text: string, key: string, where: Where): string | undefined {
  const above = where.scripts ?? [];
  if (above.length >= 10) return `${TOO_DEEP}, and so maybe pushes to a remote`;
  const deeper = { ...where, scripts: [...above, key] };
  const reason = strongest([shell(text, deeper), tooDeep(where)]);
  if (!reason) return undefined;
  // These reasons are compared word for word in auto mode, where they give advice and nobody is asked. They stay as they are.
  if (LOCKED.includes(reason)) return reason;
  // What cannot be read asks by its words, as a command that cannot be read does. Without such words the slower second look is not needed.
  // A line that is only a comment starts nothing, and neither does an alias that the text does not use, as in the settings of a shell.
  const quiet = /^[ \t]*(?:#.*|alias[ \t]+([\w.-]+)=(?:'[^'\n]*'|"[^"\n]*"|[^\s;&|'"]*)[ \t]*(?:[ \t]#.*)?)$/gm, used = new Set(text.replace(quiet, '').match(/[\w.-]+/g));
  // An alias can stand for another one.
  for (let pass = 0; pass < 5; pass++) for (const [line, name] of text.matchAll(quiet)) if (name && used.has(name)) for (const word of line.match(/[\w.-]+/g) ?? []) used.add(word);
  const told = text.replace(quiet, (line, name?: string) => (name && used.has(name) ? line : ''));
  if (!OWNER.test(reason) && publishes(told) && mayPublish(told, deeper)) return pushesIn(what);
  return `runs ${what}, which ${reason}`;
}
/**
 * Why a script file needs the owner, by what is in it now. A shell script is read as a command. Other code is not followed: it asks when
 * its text shows a push or a change on GitHub, or a change of a file with rules. A script that is too large to be judged is only searched for a
 * push. `as` is what runs it: `shell`, or the name of an interpreter.
 */
function onDisk(named: string, where: Where, as?: string): string | undefined {
  // The start files of installed packages are not read: `npx` runs the same ones, and `pnpm` writes them as shell scripts.
  if (/\/node_modules\/\.bin\/[^/]+$/.test(resolve(where.cwd, home(named, where.cwd)))) return undefined;
  const found = look(named, where);
  // A compiled program is not a script, unless a shell is told to run it as one.
  if (!found || (found.compiled && !as)) return undefined;
  const { text, size } = found, what = `the script ${basename(named).slice(0, 40)}`, at = place(named, where), budget = where.budget!;
  if (text === undefined) return `runs ${what}, which could not be read, and so maybe pushes to a remote`;
  const fits = size <= SCRIPT_MAX && budget.bytes + size <= SCRIPTS_MAX, sort = as ?? kind(text, at);
  if (fits) budget.bytes += size;
  if (fits && sort === 'shell') {
    // Many scripts go to their own folder first, by a `cd` whose place is only known when it runs.
    workingFolders(where).add(dirname(at));
    return inside(what, text, `${at} ${where.cwd}`, { ...where, been: undefined });
  }
  if (shows(text, sort)) return pushesIn(what);
  return fits ? programChanges(sort, text, [], where, what) : `runs ${what}, which is too large to read`;
}

/** Commands that write the last file they name, from the others. */
const COPIES = /^(cp|mv|ln|install|rsync)$/;
/**
 * The words of such a command that can name the place it writes to: what `-t` names, and the last word. When that one stands behind an option it
 * can be its value, as in `rsync a b --exclude c`, so the word before counts as well.
 */
function targets(name: string, args: string[]): Set<string> {
  const found = new Set<string>();
  args.forEach((arg, index) => {
    if (arg.startsWith('--target-directory=')) found.add(arg.slice(19));
    else if (name !== 'rsync' && /^(-[a-zA-Z]*t|--target-directory)$/.test(args[index - 1] ?? '')) found.add(arg);
  });
  for (let at = args.length - 1; at >= 0; at--) {
    if (args[at]!.startsWith('-')) continue;
    found.add(args[at]!);
    if (!args[at - 1]?.startsWith('-')) break;
  }
  return found;
}
/**
 * Keeps the folders that a text may be in and the paths that it may write, before any of its commands is judged. Whether a write takes place, and
 * whether it comes before the script runs, is not known: it only adds a reason to ask, and what is in the file now counts as well.
 */
function remember(commands: Command[], text: string, documents: HereDocument[], where: Where) {
  const { wrote, texts } = where.budget!, folders = workingFolders(where), order = new Map(commands.map((words, index) => [words, index]));
  where.budget!.pushes ||= publishes(text);
  const moves = new Set<string>();
  for (const words of commands) {
    const [first = '', ...args] = bare(apart(words).own).self;
    if (MOVES.test(basename(first))) plain(args).forEach(arg => moves.add(arg));
  }
  // A `cd` can fail or move only a part of the line, as in `cd a | b`, and a loop or a function can run it again. So each can start from every
  // folder that one of them leads to. The loop also goes through the folders that it adds.
  folders.add(where.cwd);
  for (const cwd of folders) {
    for (const to of moves) {
      inTime(where);
      const one = place(to, { ...where, cwd });
      if (existsSync(one)) folders.add(one);
    }
  }
  for (const [words, parent] of walk(commands, where)) {
    inTime(where);
    const { own, files } = apart(words), { self } = bare(own), [first = '', ...rest] = self;
    const here = launchedIn(own, self, parent);
    if (MOVES.test(basename(first))) go(basename(first), rest, here);
    const keep = (word: string, from: string[], context = here) => {
      const at = place(word, context).toLowerCase(), known = wrote.get(at) ?? new Set();
      from.forEach(one => known.add(one));
      // Once there are too many, no script is looked up among them any more.
      if (wrote.size <= WROTE_MAX) wrote.set(at, known);
    };
    /** The same with what is put into it. */
    const put = (word: string, context = here) => {
      keep(word, [], context);
      const at = place(word, context).toLowerCase(), name = basename(word);
      const known = [words, ...sources(commands, order.get(words)!, here)].flatMap(one => prints(one, here).texts).concat(documents.filter(one => `${one.before} ${one.after}`.includes(name)).map(one => one.program));
      if (known.length && wrote.size <= WROTE_MAX) texts.set(at, [...new Set([...(texts.get(at) ?? []), ...known])]);
    };
    // The parent shell opens redirected files before the child starts.
    files.forEach((word, index) => /^>>?$/.test(files[index - 1] ?? '') && put(word, parent));
    const [name = '', ...args] = basename(first) === 'git' ? rest : [basename(first), ...rest], named = args.filter(arg => !arg.startsWith('-'));
    if (name === 'tee') named.forEach(word => put(word));
    // `ln -s a/b` makes a link `b` here.
    if (COPIES.test(name) && named.length === 1) args.push(basename(named[0]!));
    if (COPIES.test(name)) {
      // Each of the others can be what is copied, also one that can name the place as well.
      const from = named.flatMap(word => mayBeIn(here).flatMap(cwd => origins(place(folderBefore(word), { ...here, cwd }), here)));
      const known = named.flatMap(word => texts.get(place(word, here).toLowerCase()) ?? []);
      targets(name, args).forEach(word => {
        keep(word, from);
        const at = place(word, here).toLowerCase();
        if (known.length && wrote.size <= WROTE_MAX) texts.set(at, [...new Set([...(texts.get(at) ?? []), ...known])]);
      });
    }
  }
}
/** The paths that the call writes which are this one, or a folder that it lies in. This Mac's disk takes `R.sh` for `r.sh`. */
function above(at: string, { budget }: Where) {
  const small = at.toLowerCase();
  return [...budget!.wrote.keys()].filter(one => within(small, [one]));
}
/**
 * The files on the disk that a path can hold a copy of: the one that is there, and what the call copied to it or to a folder above it. That is
 * the file named for the copy, or the one at the same place below a folder that was.
 */
function origins(at: string, where: Where): string[] {
  inTime(where);
  const found = existsSync(at) ? [at] : [];
  for (const top of above(at, where)) {
    for (const from of where.budget!.wrote.get(top)!) {
      inTime(where);
      found.push(...[from, dirname(from)].map(start => start + at.slice(top.length)).filter(one => existsSync(one)));
    }
  }
  return found;
}
/** Why a script that the same tool call may write needs the owner: what it will hold is not on the disk yet. */
function written(named: string, where: Where, as?: string): string | undefined {
  const at = place(named, where), what = `the script ${basename(named).slice(0, 40)}`;
  if (where.budget!.wrote.size > WROTE_MAX) return `runs ${what}, and writes too many files to tell which of them it is, and so maybe pushes to a remote`;
  if (!above(at, where).length) return undefined;
  const copied = () => origins(at, where).some(one => {
    // What is there now is judged by `onDisk`.
    const found = one === at ? undefined : look(one, where);
    return found && (found.text === undefined || shows(found.text, as ?? kind(found.text, one)));
  });
  if (where.budget!.pushes || copied()) return pushesIn(`${what}, written in this same command`);
  const texts = (where.budget!.texts.get(at.toLowerCase()) ?? []).map((text, index) => {
    const sort = as ?? kind(text, at);
    return sort === 'shell' ? inside(what, text, `${at} ${index} ${where.cwd}`, { ...where, been: undefined }) : programChanges(sort, text, [], where, what);
  });
  const copies = origins(at, where).filter(one => one !== at).map(one => onDisk(one, where, as));
  return strongest([...texts, ...copies, `runs ${what}, which this same command writes`]);
}
/**
 * Why a script file needs the owner, for what is in it now and for what the same call may write to it. Without a whole path it is looked up in
 * every folder that the command may run in.
 */
function file(named: string, where: Where, as?: string): string | undefined {
  const places = home(named, '.').startsWith('/') ? [where] : mayBeIn(where).map(cwd => ({ ...where, cwd }));
  return strongest(places.flatMap(here => {
    // First what is quick, so that a script which takes all the time there is does not also end the reading of the command that runs it.
    const anew = written(named, here, as);
    return [onDisk(named, here, as), anew];
  }));
}

/** The place in `words` of the command that the wrapper at `at` runs, behind its options and their values. */
function behind(words: Command, at: number) {
  const name = basename(words[at]!), values = WRAPPER_VALUES[name];
  // The first word behind the options of `timeout` is the time, also when it is no number, as in `.5`.
  let time = /^g?timeout$/.test(name), next = at + 1;
  if (name === 'rtk' && words[next] === 'bypass') next++;
  for (; next < words.length; next++) {
    const word = words[next]!;
    if (name === 'env' && ENV_TEXT.test(word)) break;
    if (values?.test(word)) next++;
    else if (time && !word.startsWith('-')) time = false;
    else if (!BEFORE_COMMAND.test(word)) break;
  }
  return Math.min(next, words.length);
}
/** The same for `git bisect run`: -1 when this is another git command, or when no command follows. */
function bisected(words: Command, at: number) {
  let next = at + 1;
  while (words[next]?.startsWith('-')) next += /^(-[cC]|--(git-dir|work-tree|config-env|namespace))$/.test(words[next]!) ? 2 : 1;
  return words[next] === 'bisect' && words[next + 1] === 'run' && next + 2 < words.length ? next + 2 : -1;
}
const quoted = (word: string) => `'${word.replaceAll("'", String.raw`'\''`)}'`;
/** The command that the wrapper at `at` is given as text, if it is: `env -S 'git push'`, and all that `watch` runs. */
function asText(words: Command, at: number, next: number): string | undefined {
  const name = basename(words[at]!), word = words[next] ?? '';
  if (name === 'watch' && word.includes(' ')) return words.slice(next).filter(one => !/^[<>]+$/.test(one)).join(' ');
  if (name !== 'env' || !ENV_TEXT.test(word)) return undefined;
  const joined = word.replace(ENV_TEXT, ''), rest = apart(words.slice(next + 1)).own;
  // `env` reads options and variables in that text as its own, and takes `\_` for a space.
  return ['env', (joined || (rest.shift() ?? '')).replaceAll(String.raw`\_`, ' '), ...rest.map(quoted)].join(' ');
}

/** The options that start a command in another folder: `env -C a`, `git -C a bisect run`, `pnpm --dir a exec`, `uv run --directory a`. */
const IN_FOLDER = /^(?:-C|-D|--(?:chdir|directory|dir|cwd|prefix))$/;
/** The folders that the words in front of a command send it to. */
function sentTo(words: Command): string[] {
  return words.flatMap((word, index) => (IN_FOLDER.test(words[index - 1] ?? '') ? [word] : (/^--(?:chdir|directory|dir|cwd|prefix)=(.+)$/.exec(word)?.slice(1) ?? [])));
}
/** Apply working-directory options in launcher order. The child shares the reading budget and writes, but has its own directory history. */
function launchedIn(words: Command, self: Command, parent: Where): Where {
  if (!self.length) return parent;
  const prefix = words.length - self.length;
  const launchers = words.slice(0, prefix), moves = sentTo(launchers);
  if (STARTS_RUN.test(basename(self[0]!)) && self.includes('run')) moves.push(...sentTo(self.slice(1, startAt(self))));
  let here = parent;
  for (const move of moves) {
    const folders = mayBeIn(here).map(cwd => place(move, { ...here, cwd }));
    here = { ...here, cwd: folders[0]!, childFolders: new Set(folders), been: undefined };
  }
  // Package managers can start at the nearest package root when -C names one of its subdirectories.
  if (moves.length && launchers.some(word => /^(npm|pnpm|yarn|bun)$/.test(basename(word)))) {
    for (const cwd of mayBeIn(here)) {
      const manifest = nearest(cwd, 'package.json', here, lies);
      if (manifest) here.childFolders!.add(dirname(manifest));
    }
  }
  return here;
}
/**
 * The command itself, behind what only starts it: `if X=1 nice -n 5 bash a.sh` gives `bash a.sh`. `by` are the programs that start it. `alone`
 * and `acts` step over the same words and judge them on the way. What they learn to step over, this has to learn as well, and the other way round.
 */
function bare(words: Command): { self: Command; by: string[] } {
  const by: string[] = [];
  let at = 0;
  const skip = (test: RegExp) => {
    while (at < words.length && test.test(words[at]!)) at++;
  };
  for (;;) {
    while (words[at] === '|' || KEYWORDS.test(words[at] ?? '') || ASSIGNS.test(words[at] ?? '')) at++;
    const name = basename(words[at] ?? '');
    if (name === 'command' && TELLS.test(words[at + 1] ?? '')) return { self: [], by };
    const next = WRAPPERS.test(name) || name === 'sudo' || name === 'doas' ? behind(words, at) : name === 'git' ? bisected(words, at) : -1;
    if (next >= 0) {
      // A command given as text is judged with its scripts by `acts`.
      if (asText(words, at, next) !== undefined) return { self: [], by };
      by.push(words[at]!);
      at = next;
      continue;
    }
    if (name === 'find') {
      by.push(words[at++]!);
      skip(/^(?!-(exec|execdir|ok|okdir)$)/);
      at++;
      continue;
    }
    if (/^(npm|pnpm|yarn|bun)$/.test(name)) {
      const start = at++;
      at = behindOptions(name, words, at);
      // `yarn workspace app exec x` and `yarn workspaces foreach exec x`.
      if (words[at] === 'workspace') at = behindOptions(name, words, at + 2);
      else if (words[at] === 'workspaces') at = behindOptions(name, words, at + (words[at + 1] === 'foreach' ? 2 : 1));
      if (/^(dlx|exec|x)$/.test(words[at] ?? '')) {
        by.push(words[start]!);
        at = behindOptions(name, words, at + 1);
        continue;
      }
      at = start;
    }
    return { self: words.slice(at), by };
  }
}
/**
 * What a shell is given. `own` are the words that are the shell's and not the script's, so that a `-c` among them starts a command given as
 * text. `files` are the words that can name its script. `unread` when there is no script, or one that is only known when it runs.
 *
 * `certain`: every word up to the first that is no option, and no value of one, is known here. Then these are the shell's own, that word is
 * the script, and what follows is for the script. Otherwise, or with a pattern in place of the script, each word can be the shell's own, and
 * each that is no option can be the script.
 */
function shellWords(name: string, args: string[]): { own: string[]; files: string[]; unread: boolean } {
  const at = args.findIndex((arg, index) => !/^[-+]/.test(arg) && !/^[-+][a-zA-Z]*[oO]$/.test(args[index - 1] ?? ''));
  const options = at < 0 ? args : args.slice(0, at);
  const known = options.every((arg, index) => SHELL_FLAGS.test(arg) || SHELL_VALUES.test(arg) || SHELL_VALUES.test(options[index - 1] ?? ''));
  const certain = known && !(name === 'fish' && options.length) && !/[*?[{]/.test(args[at] ?? '');
  const own = certain ? options : args, files = certain ? args.slice(options.length, options.length + 1) : args.filter(arg => !/^[-+]/.test(arg));
  return { own, files, unread: at < 0 || [...own, ...files].some(word => /^$|[$`]|^\/dev\//.test(word)) };
}
/**
 * Why the scripts that a command runs need the owner: a package script, and each file that it starts by its path or gives to a shell or an
 * interpreter. The command comes without its redirects.
 */
function runs(words: Command, parent: Where): (string | undefined)[] {
  const { self, by } = bare(words), [first = '', ...args] = self, where = launchedIn(words, self, parent);
  const name = unversioned(basename(first));
  const found = by.filter(one => one.includes('/')).map(one => file(one, parent));
  if (first.includes('/')) found.push(file(first, where));
  if (SHELLS.test(name)) {
    const { own, files, unread } = shellWords(name, args);
    // `bash -n x.sh` only checks the script and runs nothing of it.
    if (own.join() !== '-n') found.push(...files.map(one => file(one, where, 'shell')));
    // This finds more than `alone` does, such as `-ce` and a script that is only known when it runs. Added here, it hides no other reason.
    // The text is read too, so that what the owner has to know of in it is not lost.
    if (has(own, /^-[a-zA-Z]*c[a-zA-Z]*$/)) found.push(BY_TEXT, ...files.map(text => shell(text, { ...where })));
    // Behind the script it is the script's own, which can still run what it is given.
    else if (has(args, /^-[a-zA-Z]*c$/) && publishes(args.join(' '))) found.push(BY_TEXT);
    if (unread) found.push(AS_TEXT);
  }
  // `uv run --with x a.py` and `poetry run python a.py`.
  if (STARTS_RUN.test(name) && args.includes('run')) found.push(...runs(started([first, ...args]), where));
  // `source x.sh` runs the file in this shell.
  if (/^(source|\.)$/.test(name) && args[0]) found.push(file(args[0], where, 'shell'));
  if (runsPrograms(name)) {
    const values = interpreterValues(name);
    // `deno run x.ts` and `bun run x.ts` name the file after `run`. A package script of that name is read further down.
    const at = args.findIndex((arg, index) => !arg.startsWith('-') && !values?.test(args[index - 1] ?? '') && !isVerb(name, arg));
    const before = (index: number) => (index < 0 ? args : args.slice(0, index)), options = before(at);
    const typed = (index: number) => has(before(index), inline(name), '-') || name === 'osascript' || args[index] === 'eval';
    // `-m` names a module and not a file, and `node --check x.mjs` runs nothing. What `--import` and its kind load runs in any case.
    const idle = (index: number) => typed(index) || has(before(index), /^-[a-zA-Z]*m$/) || (name === 'node' && index === 1 && /^(--check|-c)$/.test(args[0]!));
    const loads = options.flatMap((option, index) => LOADS.exec(option)?.slice(1).map(one => one || (options[index + 1] ?? '')) ?? []);
    // The first word that is no option is read as well, also when it is the value of one: which options name code is not known for all of them.
    const named = new Set([...loads, ...[args.findIndex(arg => !arg.startsWith('-')), at].map(index => (idle(index) ? '' : (args[index] ?? '')))]);
    found.push(...[...named].filter(Boolean).map(one => file(one, where, name)));
    // With the values of the options known, this finds more than `alone` does.
    if (typed(at)) found.push('runs a program written on the command line, so its effect cannot be read');
    else if (at < 0 && !has(options, '--test', '--version', '-v', '-V', '--help', '-h', 'run')) found.push('runs a program it is given as text, so its effect cannot be read');
  }
  if (/^(npm|pnpm|yarn|bun)$/.test(name)) found.push(script(name, args, where));
  // `pnpm tsx a.ts` starts a program of an installed package.
  if (/^(pnpm|yarn)$/.test(name) && runsPrograms(args[behindOptions(name, args, 0)] ?? '')) found.push(...runs(args.slice(behindOptions(name, args, 0)), where));
  return found;
}

/**
 * Why one simple command needs the owner, for what it does itself or for what a script that it runs does. The reason that matters most
 * wins, so that nothing small on the line hides a push. `where.cwd` moves with `cd`.
 */
function command(words: Command, where: Where): string | undefined {
  // The script is looked up from the folder as it is now, also when it is called `cd`.
  const { own, files } = apart(words), tidy = [...own, ...files], here = { ...where }, typed = { ...where };
  const reasons = [alone(tidy, where)];
  // With a redirect among its words it is judged in their first order as well, and with a sign in quotes as if that were one. It only adds reasons.
  const raw = words.map(word => word.replace(/^\\(?=[<>]+$)/, ''));
  if (tidy.some((word, index) => word !== raw[index])) reasons.push(alone(raw, typed));
  const itself = strongest(reasons), scripts = strongest(runs(own, here));
  if (!itself || !scripts || !OWNER.test(itself)) return strongest([scripts, itself]);
  return OWNER.test(scripts) ? `${scripts}, and ${itself}` : itself;
}
/** The same without the scripts. A redirect in front would hide the program here, so `command` puts them at the end. `bare` steps over the same words. */
function alone(words: Command, where: Where, piped = false): string | undefined {
  inTime(where);
  let set: string | undefined;
  while (words.length && (words[0] === '|' || KEYWORDS.test(words[0]) || ASSIGNS.test(words[0]))) {
    inTime(where);
    if (words[0] === '|') piped = true;
    else if (words[0].includes('=')) set ??= steers(words[0]) ? STEERS : reading(words[0].slice(words[0].indexOf('=') + 1), where);
    words = words.slice(1);
  }
  if (!words.length) return set;
  // The command behind the variable can matter more: `DOCKER_BUILDKIT=1 docker push x`.
  if (set) return weighty([set, alone(words, { ...where }, piped)]);
  const name = basename(words[0]);
  const args = words.slice(1);
  if (/[$`*?{]|.\[/.test(words[0])) return 'has a command name that is only known when it runs';
  const reader = PLAIN.test(name) || (name === 'sed' && plainSed(args));
  // What is sent out counts before anything else about the command, so that nothing else hides it.
  const inner = WRAPPERS.test(name) && !(name === 'command' && TELLS.test(args[0] ?? '')) ? args.findIndex(arg => /^(git|gh)$/.test(basename(arg))) : -1;
  const sent = name === 'git' ? git(args, where) : name === 'gh' ? github(args) : inner >= 0 ? alone(args.slice(inner), { ...where }, piped) : undefined;
  if (sent && (SENDS.test(sent) || sent === IN_MAIN)) return sent;
  if (changesMain(name, args, where)) return IN_MAIN;
  const scripts = name === 'sed' ? sedScripts(args).filter(index => onlyShows(args[index]!)) : [];
  // `cd` and `:` read nothing themselves. What follows a `cd` is judged in the new folder.
  const by = reader || /^(cd|pushd|:)$/.test(name) ? 'plain' : name;
  const boxed = (word: string) => {
    const value = word.startsWith('-') && word.includes('=') ? word.slice(word.indexOf('=') + 1) : word;
    return !/[$`]/.test(value) && inSandbox(place(home(value, where.cwd), where), where);
  };
  // `diff` on a folder compares the files in it, and follows the links among them.
  const whole = (word: string) => {
    try {
      return statSync(place(home(word, where.cwd), where)).isFile();
    } catch {
      return false;
    }
  };
  if (name === 'diff' && args.some(arg => !arg.startsWith('-') && boxed(arg) && !whole(arg))) return THROUGH_LINKS;
  if (reader && FOLLOWS[name] && args.some(arg => FOLLOWS[name]!.test(arg)) && (within(real(where.cwd), [real(where.data)]) || args.some(boxed))) return THROUGH_LINKS;
  if (name === 'rg' && has(args, '--pre', '--pre-glob', '--hostname-bin')) return RG_RUNS;
  if (name === 'git' && where.auto && bringsOver(args, where)) return undefined;
  // A program, or anything but a plain reader, in a locked agent's folder could run what that agent left there.
  if (words[0].includes('/') && within(place(words[0], where), [real(where.data)])) return FROM_SANDBOX;
  if (within(real(where.cwd), [real(where.data)]) && !reader && !/^(cd|pushd|popd|echo|printf|pwd|true|false|:|test|\[)$/.test(name)) {
    return name === 'git' ? GIT_IN_SANDBOX : IN_SANDBOX;
  }

  // Secrets, the factory's own folder and the places a command writes to count for every command.
  const found: (string | undefined)[] = [];
  for (const [index, word] of words.entries()) {
    const value = word.includes('=') && word.startsWith('-') ? word.slice(word.indexOf('=') + 1) : word;
    if (/\$\{?\w*(KEY|TOKEN|SECRET|PASSW|CREDENTIAL)/i.test(word)) found.push('uses a secret from the environment');
    if ((word === '>' || word === '>>') && index + 1 < words.length) found.push(writing(words[index + 1], where));
    if (index && !/^[<>]+$/.test(word) && !value.includes('://') && !scripts.includes(index - 1)) found.push(reading(value, where, by));
    // An option that names a file to write counts like a redirect, for git and read-only commands too.
    const output = OUTPUT.test(word) ? words[index + 1] : /^--(output|out|outfile|out-file|output-file|log-file)=/.test(word) ? value : undefined;
    if (index && output !== undefined && !(word === '-o' && O_IS_NOT_A_FILE.test(name))) found.push(writing(output, where));
  }
  // What the program does can matter more: `cp .env .claude/settings.json` reads a secret, and changes the rules. A `cd` with a reason so far, such
  // as a place that is only known when it runs, does not move the folder.
  const reason = weighty([...found, acts(words, found.some(Boolean) ? { ...where } : where, piped, scripts, reader)]);
  // A smaller reason does not hide a change of the rules: `rm .claude/settings.json`, `perl -pi -e x .claude/settings.json`.
  // Only a word that is one path counts: a text for `ssh` or a program on the command line often only reads such a file.
  const moves = name === 'git' && gitVerb(args) === 'mv', clears = name === 'find' && findChanges(args);
  if ((!reason && !moves && !clears) || (reason && OWNER.test(reason)) || reader || onlyReads(name, args) || JUDGED_BY_WHAT_THEY_RUN.test(name) || WRAPPERS.test(name)) return reason;
  if ((name === 'find' && !clears) || (name === 'git' && GIT_READS.test(gitVerb(args) ?? ''))) return reason;
  // A program given as text is judged by what it writes. Only with `-i` do Perl and Ruby write the files that they are given.
  if (reason?.startsWith('runs a program') && !(/^(perl|ruby)$/.test(name) && has(args, /^-(?![MI])\w*i/))) return reason;
  const spared = sparedWords(name, args);
  for (const [index, word] of args.entries()) {
    inTime(where);
    if (spared.has(index)) continue;
    const value = word.replace(/^(-[^=]*|of)=/, '');
    if (!scripts.includes(index) && !/^[<>|-]|[\s;()'"]/.test(value) && !value.includes('://') && writing(value, where) === OWN_RULES) return `names ${value.slice(0, 80)}, and so maybe ${OWN_RULES}`;
  }
  return reason;
}
const EXECUTES = /^-(exec|execdir|ok|okdir)$/;
/** Whether `find` removes or changes the files that it finds. */
function findChanges(args: string[]) {
  const run = args.findIndex(arg => EXECUTES.test(arg)), program = run < 0 ? '' : basename(args[run + 1] ?? '');
  return has(args, '-delete') || /^(rm|rmdir|unlink|mv|trash|truncate|shred|chmod)$/.test(program) || (/^(g?sed|perl|ruby)$/.test(program) && has(args.slice(run + 2), /^-(?![MI])\w*i/, '--in-place'));
}
/** The places in `args` of words that a command leaves alone: `find . -not -path './.claude/*' -delete`, `git clean -e .claude`. */
function sparedWords(name: string, args: string[]): Set<number> {
  const spared = new Set<number>();
  if (name === 'git') args.forEach((arg, index) => (/^(-e|--exclude)$/.test(args[index - 1] ?? '') || arg.startsWith('--exclude=')) && spared.add(index));
  if (name !== 'find') return spared;
  // The folders to search come first. What `-exec` runs is judged by itself.
  const starts = args.findIndex(arg => /^[-(!]/.test(arg)), pruned = args.lastIndexOf('-prune'), run = args.findIndex(arg => EXECUTES.test(arg));
  let depth = 0;
  args.forEach((arg, index) => {
    if (depth) depth += arg === '(' ? 1 : arg === ')' ? -1 : 0;
    else if (/^(-not|!)$/.test(arg)) {
      if (args[index + 1] === '(') depth = 1;
      else spared.add(index + 1).add(index + 2);
    }
    if (depth || (starts >= 0 && index > starts && index < pruned) || /^-newer/.test(args[index - 1] ?? '') || (run >= 0 && index > run)) spared.add(index);
  });
  return spared;
}
/** Commands whose words belong to something else, which is judged by itself, or that only read the file they name. */
const JUDGED_BY_WHAT_THEY_RUN = /^(ssh|source|\.|sudo|doas|bash|sh|zsh|dash|ksh|npx|bunx|pnpx|uvx|pipx)$/;
/** The word that says what a git command does. */
const gitVerb = (args: string[]) => args.find((arg, index) => !arg.startsWith('-') && !/^(-[Cc]|--(git-dir|work-tree|config-env|namespace))$/.test(args[index - 1] ?? ''));
/** Whether this is a command that only reads, with options that write no file. */
const onlyReads = (name: string, args: string[]) =>
  READERS.test(name) && !(name === 'sysctl' && has(args, '-w')) && !(name === 'yq' && has(args, /^-[a-zA-Z]*i/, '--inplace', '--in-place')) && !(name === 'xxd' && has(args, /^-r/, '-revert'));
/** A program that acts on GitHub, by the path of its file. zsh puts that in the place of `=gh`. */
const PROGRAM = /\/bin\/(?:gh|git)$|^=(?:gh|git)$/;
const COPIES_PROGRAM = 'copies the program gh or git, which under another name hides what it changes';
/** What a command copies, moves or links under another name. Of two or more names the last is the new one, unless an option gives the folder. */
function copied(name: string, args: string[]): string[] {
  const { own, files } = apart(args), read = files.filter((_, index) => files[index - 1] === '<');
  if (name === 'tee') return read;
  if (/^(cat|head|tail)$/.test(name)) return files.some(word => /^>>?$/.test(word)) ? [...own, ...read] : [];
  if (name === 'dd') return own.filter(word => !word.startsWith('of='));
  if (!/^(cp|ln|mv|install|rsync|ditto|scp)$/.test(name)) return [];
  const names = plain(own), inFolder = name !== 'rsync' && has(own, '--target-directory', /^-t/);
  return names.length > 1 && !inFolder ? names.slice(0, -1) : names;
}
/** The path of gh or git, looked up inside of `$( )`, with the variable that takes it if there is one: `G=$(which gh)`, `for g in $(which gh)`. */
const LOOKED_UP = /(?:\b([A-Za-z_]\w*)\+?=["']?|\bfor\s+([A-Za-z_]\w*)\s+in\s+["']?)?(?:\$\(|`)[^()`]*?\b(?:which|whence|type|command\s+-[pvV]+)\s+(?:[\w-]+\s+){0,9}["']?(?:gh|git)(?![\w.-])/g;
/** The start of a command that only tests or shows what it is given. */
const ONLY_ASKS = /^\s*(?:(?:if|elif|while|until|then|else|do|!)\s+)*(?:\[\[?|test|echo|printf)\s/;
/** Whether such a program is copied from a path that the same text looks up: `cp $(which gh) g`. */
function copiesFound(commands: Command[], text: string, where: Where) {
  const IS = /^(gh|git)$/;
  if (!commands.some(words => words.some(word => IS.test(word)))) return false;
  const all = commands.map(words => (inTime(where), { words, ...bare(apart(words).own) }));
  const copies = ({ words, self: [name = '', ...args] }: (typeof all)[number]) => copied(basename(name), [...args, ...apart(words).files]);
  const asks = (at: number) => {
    const before = text.slice(Math.max(0, at - 200), at), start = Math.max(...[...'\n;&|({`'].map(sign => before.lastIndexOf(sign)));
    // Inside of another `$( )` it can still be what is copied: `G=$(echo $(which gh))`.
    return !/[({`]/.test(before[start] ?? '') && (start >= 0 || at <= 200) && ONLY_ASKS.test(before.slice(start + 1));
  };
  const found: (string | undefined)[] = [...text.matchAll(LOOKED_UP)].filter(one => !asks(one.index)).map(one => one[1] ?? one[2]), prints = (word: string) => word.includes('$(…)');
  // Without a variable it can stand in another `$( )`, so then every one counts.
  const any = found.includes(undefined), set = any ? commands.flat().filter(word => ASSIGNS.test(word) && prints(word)).map(word => word.slice(0, word.search(/\+?=/))) : [];
  const held = new Set([...found, ...set]);
  const holds = (word: string) => {
    const whole = /^(?:\$\(…\)|\$\{?([A-Za-z_]\w*)\}?)(?:\/(?:gh|git))?$/.exec(word);
    return !!whole && (whole[1] === undefined ? any : held.has(whole[1]));
  };
  if (found.length && all.some(one => copies(one).some(holds))) return true;
  // `which gh | xargs -I{} cp {} g`
  let looks = false;
  return all.some(one => {
    const { words, self: [name = '', ...args], by } = one, at = words.findIndex((word, index) => word === 'command' && TELLS.test(words[index + 1] ?? ''));
    if (words[0] !== '|') looks = false;
    looks ||= (/^(which|whence|type)$/.test(name) && args.some(arg => IS.test(arg))) || (at >= 0 && words.slice(at + 2).some(arg => IS.test(arg)));
    return looks && by.some(program => basename(program) === 'xargs') && copies(one).length > 0;
  });
}
/**
 * Why a program that is given as text needs the owner, by the files that it writes and the commands that it starts. What it only reads is no
 * reason. `name` runs it, and `given` are the words of its command, which it can use as paths. `what` names a program in a file of its own. That
 * is often longer, so there only a text counts that leads to the place it writes to.
 */
function programChanges(name: string, program: string, given: string[], where: Where, what?: string): string | undefined {
  inTime(where);
  const { places, unknown, named, commands, leading } = writes(program, languageOf(basename(name)), () => inTime(where));
  const kept = (path: string) => {
    inTime(where);
    const reason = writing(path, where);
    return reason && OWNER.test(reason) ? `runs ${what ?? 'a program'} that names ${path.slice(0, 80)}, and so maybe ${reason}` : undefined;
  };
  const counts = (one: string) => !what || (!/\s|\.claude\/worktrees\/?$/.test(one) && (one.includes('/') || joined(program, one)));
  for (const path of places) {
    const reason = kept(path);
    if (reason) return reason;
  }
  // The place of a file that it writes is not known, so it can be any file with rules that it names, or one in the folder where it runs.
  const maybe = unknown ? ([...(what ? leading() : named), ...given.filter(word => !/[\s;()'"]/.test(word))].find(one => ownRules(home(one, where.cwd)) && counts(one)) ?? (kept('x') && where.cwd)) : undefined;
  if (maybe) return `runs ${what ?? 'a program'} that names ${maybe.slice(0, 80)}, and so maybe ${OWN_RULES}`;
  for (const command of commands) {
    const reason = shell(command, { ...where });
    if (reason && OWNER.test(reason)) return `runs ${what ?? 'a program'}, which ${reason}`;
  }
  return undefined;
}
/** Why what the program of a command does needs the owner, by its name, its options and the files that it names. */
function acts(words: Command, where: Where, piped: boolean, scripts: number[], reader: boolean): string | undefined {
  const name = basename(words[0]!), args = words.slice(1);
  if (/^(export|declare|typeset|local|readonly)$/.test(name) && args.some(arg => ASSIGNS.test(arg) && steers(arg))) return STEERS;

  const fetches = starting(name, args, /^(dlx|exec|x|create|init)$/);
  if (FETCHERS.test(name) || fetches) {
    const reason = fetched(name, fetches ? args.slice(args.indexOf(fetches)) : args, where);
    // What the program is given can matter more, and it can be one of this Mac: `npx cp x .claude/settings.json`.
    const next = behind(words, 0);
    const rest = fetches ? args.slice(behindOptions(name, args, args.indexOf(fetches) + 1)) : words.slice(name === 'pipx' && words[next] === 'run' ? behindOptions(name, words, next + 1) : next);
    // `npx npm@latest publish` runs `npm publish`.
    if (reason) return weighty([reason, alone(rest.map((word, index) => (index ? word : word.replace(/(?<=.)@[^/@]*$/, ''))), { ...where }, piped)]);
  }

  if (copied(name, args).some(arg => PROGRAM.test(arg))) return COPIES_PROGRAM;
  // What the administrator is asked to run can matter more.
  if (name === 'sudo' || name === 'doas') return weighty([ALWAYS[name], alone(words.slice(behind(words, 0)), { ...where }, piped)]);
  if (name === 'command' && TELLS.test(args[0] ?? '')) return undefined;
  if (WRAPPERS.test(name)) {
    const next = behind(words, 0), text = asText(words, 0, next);
    // `env` sets variables, and `time` belongs to the shell, so one can be set behind it too.
    const set = words.slice(1, next).some(word => ASSIGNS.test(word) && steers(word)) ? STEERS : undefined;
    if (text !== undefined) return weighty([set, shell(text, where)]);
    if (next >= words.length) return set ?? (name === 'env' ? 'prints the environment, which can hold secrets' : undefined);
    const [folder] = name === 'env' ? sentTo(words.slice(1, next)) : [];
    return weighty([set, alone(words.slice(next), folder ? { ...where, cwd: place(folder, where) } : where, piped || name === 'xargs')]);
  }
  // A package script or a script file that clears its own build folder is normal work. From Claude's own hand, every `rm` asks.
  const clears = where.scripts && /^(rm|rmdir|rimraf)$/.test(name) && plain(args).every(arg => !writing(arg, where));
  if (name in ALWAYS && !(name === 'defaults' && args[0] === 'read') && !clears) return ALWAYS[name];
  if (MOVES.test(name)) {
    go(name, args, where);
    return undefined;
  }
  if ((name === 'set' || name === 'export' || name === 'declare' || name === 'typeset') && !plain(args).length) {
    return name === 'set' && args.length ? undefined : 'prints the environment, which can hold secrets';
  }
  if (SHELLS.test(name)) {
    const { own } = shellWords(name, apart(args).own);
    // The text is no name of a file, so it is not judged as one further down.
    if (has(own, /^-[a-zA-Z]*c$/)) return BY_TEXT;
    if (piped || has(args, '<<', '<') || has(own, '-s')) return AS_TEXT;
  }
  if (name === 'make' || name === 'gmake' || name === 'just' || name === 'task' || name === 'rake') {
    const target = plain(args).find(arg => SHIPS.test(arg) && !arg.includes('='));
    if (target) return `runs the target ${target.slice(0, 40)}, whose name says it ships or destroys something`;
  }
  if (INTERPRETERS.test(name)) {
    const values = interpreterValues(name), first = args.findIndex((arg, index) => !arg.startsWith('-') && !values?.test(args[index - 1] ?? ''));
    const options = first < 0 ? args : args.slice(0, first);
    if (has(options, inline(name), '-') || name === 'osascript' || args[first] === 'eval') return weighty(['runs a program written on the command line, so its effect cannot be read', programChanges(name, args.join('\n'), args, where)]);
    const asks = has(options, '--test', '--version', '-v', '-V', '--help', '-h');
    if ((first < 0 && !asks) || args[first] === '<<' || args[first] === '<') return 'runs a program it is given as text, so its effect cannot be read';
  }
  // `uv run python -c x` starts Python in the project's own surroundings.
  if (STARTS_RUN.test(name) && args.includes('run')) {
    const at = args.findIndex(runsPrograms), changes = at < 0 ? undefined : programChanges(args[at]!, args.slice(at + 1).join('\n'), args, where);
    if (changes) return changes;
  }
  if (/^(tsx|ts-node)$/.test(name) && has(args, inline('node'))) return weighty(['runs a program written on the command line, so its effect cannot be read', programChanges(name, args.join('\n'), args, where)]);
  if (name === 'git') {
    const next = bisected(words, 0);
    // The folder or a setting that git itself is given can matter more.
    return weighty([git(args, where), next < 0 ? undefined : alone(words.slice(next), { ...where })]);
  }
  if (name === 'gh') return github(args);
  if (name === 'find') {
    if (has(args, '-delete')) return 'deletes files';
    const run = args.findIndex(arg => /^-(exec|execdir|ok|okdir)$/.test(arg));
    const out = args.findIndex(arg => /^-f(print0?|printf|ls)$/.test(arg));
    return weighty([out < 0 || !args[out + 1] ? undefined : writing(args[out + 1]!, where), run < 0 ? undefined : alone(args.slice(run + 1), { ...where }, true)]);
  }
  if (name === 'curl' || name === 'wget' || name === 'http' || name === 'https') {
    const local = args.filter(arg => /^https?:\/\//.test(arg)).every(arg => /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])([:/]|$)/.test(arg));
    const sends = has(args, /^-[a-zA-Z]*[XdFTu]/, /^--(request|data|form|upload-file|user|json|post-data|post-file|method|body-data|header|cookie|netrc)/, '-H', '-b', /^(POST|PUT|PATCH|DELETE)$/);
    if (sends && !(local && args.some(arg => /^https?:\/\//.test(arg)))) return 'sends data or a login to a web address';
    const out = args.findIndex(arg => /^(-o|-O|--output|--output-document)$/.test(arg) && name + arg !== 'curl-O');
    return out < 0 || !args[out + 1] ? undefined : writing(args[out + 1], where);
  }
  if (name === 'kubectl' || name === 'oc') {
    const [verb = '', kind = ''] = plain(args);
    if (/^(get|describe|logs|top|version|explain|api-resources|api-versions|cluster-info)$/.test(verb) && !/^secrets?(\/|$)/.test(kind)) return undefined;
    return 'changes a cluster or reads its secrets';
  }
  if (name === 'docker' || name === 'podman') {
    if (has(plain(args), 'push', 'login', 'logout', 'rm', 'rmi', 'prune', 'kill')) return 'pushes an image, signs in or deletes containers and images';
  }
  if (/^(docker|podman|docker-compose|podman-compose)$/.test(name) && has(plain(args), 'down') && has(args, '-v', '--volumes', /^-[a-zA-Z]*v/, '--rmi')) {
    return 'deletes the data volumes of the containers';
  }
  if (/^(npm|pnpm|yarn|bun)$/.test(name)) {
    if (starting(name, args, /^(publish|unpublish|login|logout|adduser|token|owner|access|deprecate|dist-tag|whoami)$/)) return 'publishes a package or changes the package account';
    if (packageWords(name, args).some(([verb, next = '']) => verb === 'config' && /^(set|delete|edit)$/.test(next))) return 'changes package manager settings';
    if (has(args, '-g', '--global') || starting(name, args, /^link$/)) return 'installs outside the project';
    const verb = starting(name, args, /^(dlx|exec|x)$/);
    if (verb) return alone(args.slice(behindOptions(name, args, args.indexOf(verb) + 1)), where, piped);
  }
  if (name === 'gh-pages') return 'pushes to a remote';
  if (/^(cargo|gem|twine|poetry|uv|flit|hatch|pod)$/.test(name) && has(plain(args), 'publish', 'push', 'upload', 'yank', 'login', 'trunk')) return 'publishes a package';
  if (name === 'brew') return /^(list|ls|info|search|outdated|deps|doctor|config|--version|--prefix|leaves|desc|home)$/.test(args[0] ?? '') ? undefined : 'installs or removes programs on this Mac';
  if (name === 'rsync' && args.some(arg => /^[\w.@-]+:/.test(arg))) return 'copies files to or from another computer';
  if (/^(psql|mysql|mariadb|sqlite3|mongosh|mongo|duckdb|redis-cli|pg_restore|clickhouse-client|sqlcmd)$/.test(name)) {
    if (/\b(drop|truncate)\s+(database|table|schema|index|view|collection)\b|\bdelete\s+from\b|\b(flushall|flushdb|dropDatabase)\b|\.drop\(/i.test(args.join(' '))) return 'drops or empties a database or table';
    if (piped || has(args, '<', '<<', '-f', '--file')) return 'runs database commands it is given as text, so their effect cannot be read';
  }
  if (/^(rails|rake|prisma|drizzle-kit|manage\.py|artisan|sequelize|knex|typeorm)$/.test(name) || /manage\.py$/.test(args[0] ?? '')) {
    if (/\b(db:(drop|reset|purge|wipe)|migrate:(reset|fresh)|migrate reset|db push --force-reset|flush|drop)\b/.test(args.join(' '))) return 'drops or empties a database';
  }
  if (onlyReads(name, args) || reader) return undefined;

  // Any other command may change the files it names, or the folder it runs in.
  const named = args.map((word, index) => {
    const value = word.startsWith('-') && word.includes('=') ? word.slice(word.indexOf('=') + 1) : word;
    if (scripts.includes(index) || /^[<>|-]/.test(value) || value.includes('://') || (/[$`]/.test(value) && !value.includes('/'))) return undefined;
    // A link is judged by its name as it stands, and a `sed` script by each place it may write to.
    const places = (name === 'sed' ? value.split(/[\s;]+/) : [value]).map(part => writing(part, where));
    const reason = weighty([name === 'ln' && rulesIn(value) ? OWN_RULES : undefined, ...places]);
    return reason && `names ${value.slice(0, 80)}, and so maybe ${reason}`;
  });
  // Last, so that a file which such a program writes counts first.
  if (/^g?sed$/.test(name) && sedRuns(apart(args).own)) named.push('runs commands from sed, so their effect cannot be read');
  if (/^[gmn]?awk$/.test(name) && awkStarts(apart(args).own)) named.push('runs commands from awk, so their effect cannot be read');
  if (named.some(Boolean)) return weighty(named);
  if (!within(real(where.cwd), [...where.folders.map(real), ...SCRATCH])) return "works in a folder outside this chat's project folders";
  return undefined;
}

/** Words that can set, change or pass on a variable in ways this file does not follow. With one of them, nothing is filled in. */
const MOVES_VARIABLES =
  /(^|[^A-Za-z0-9_])(eval|source|read|unset|declare|typeset|local|readonly|export|getopts|mapfile|readarray|let|select|trap|printf\s+-v|print\s+-\w*v|wait\s+-\w*p|set\s+[-+]\w*[aA]|integer|float|vared|zparseopts|strftime|sysread|zstat|zstyle|setopt|emulate|alias|coproc)(?![A-Za-z0-9_])|\{\w+\}\s*[<>]|\$['"]|(^|[;&|(\n])[^\S\n]*\.\s|\(\(|<<|\$\{!|allexport/;
/** Other ways to set a variable: `${(P)Y::=z}`, zsh modules. Only `${X}` and `${X[1]}` are followed. */
const HIDES_NAMES =
  /(^|[^\w])(foreach|zformat|zregexparse|zselect|zsocket|ztcp|zpty|zmodload|pcre_match|regexp-replace|enable|autoload|compgen|compadd|fc|hash)(?!\w)|\$\{(?!\w+(\[\w+\])?\})/;
/** And by an option with a `v` or a `p`, as in `printf -vX`: all the options after such a program, and the first of these. */
const NAMES_BY_OPTION = /(?<!\w)(?:printf|print|wait)\s+(?:-(?!\w*[vp])\S+\s+)*(-\w*[vp])?/g;
const movesVariables = (text: string) => MOVES_VARIABLES.test(text) || HIDES_NAMES.test(text) || [...text.matchAll(NAMES_BY_OPTION)].some(found => found[1]);
/** Names that the shell itself sets or gives a meaning, so a value given to one may not last. */
const SHELL_SETS =
  /^(_|MATCH|match|MBEGIN|MEND|mbegin|mend|REPLY|reply|PWD|OLDPWD|HOME|argv|status|pipestatus|PIPESTATUS|BASH\w*|ZSH\w*|FUNCNAME|RANDOM|SECONDS|LINENO|OPTARG|OPTIND|COPROC\w*|DIRSTACK|dirstack|path|cdpath|fpath|manpath|module_path|UID|EUID|GID|EGID|USERNAME)$/;
/** Words that start or end a loop, a condition, a function or a group. An assignment after one may not always run. */
const COMPOUND = /(^|[\s;&|()])(if|then|else|elif|fi|for|while|until|do|done|case|esac|function|time|coproc|\{|\})(?=$|[\s;&|()])|\(\s*\)/;
/** A statement that only sets a variable. */
const SETS = /^\s*([A-Za-z_]\w*)=(?:'([^']*)'|"([^"]*)"|(\S*))\s*$/;
/** A value that means the same typed in place of the variable: no spaces, no pattern, nothing the shell fills in. */
const LITERAL = /^(?:\$HOME(?=\/)|\$\{HOME\}(?=\/))?[A-Za-z0-9_./:@%+,-]+$/;

/**
 * Whether the text ends in `&&`, `||` or `|`, so what is on the next line belongs to it: that part may not
 * run, or runs in a shell of its own. Empty lines and comments in between change nothing.
 */
function carriedOn(before: string) {
  for (const line of before.split('\n').reverse()) {
    // `[^]` and not `.`, which stops at a line end from Windows. The search would then start again at each `#`.
    const code = line.replace(/(^|\s)#[^]*$/, '');
    if (/(&&|\|&?)\s*$/.test(line) || /(&&|\|&?)\s*$/.test(code)) return true;
    if (code.trim()) return false;
  }
  return false;
}

/**
 * Fills in variables that the same command sets to a plain value, so `P=/a/python; $P -m pytest` is judged
 * as `/a/python -m pytest`. Only where it is certain: the assignment is a statement of its own at the top
 * level, outside any loop, condition, function or group, the name is set once, and every later use is a
 * plain `$X` or `${X}`. In any doubt the text comes back unchanged, and the old rules ask. So it does when there are
 * too many variables to follow in time: each of them is looked for in all the text.
 */
export function fillIn(text: string, until = performance.now() + TIME_MAX): string {
  if (movesVariables(text)) return text;
  // The statements at the top level, split at `;` and line ends outside quotes and brackets, and at the `&&` behind an assignment.
  const parts: { from: number; to: number }[] = [];
  // With a job in the background, an assignment in front of `&&` can belong to that job.
  let quote = '', depth = 0, from = 0, joined = /(?<![&<>|])&(?![&>])/.test(text);
  const background = joined;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '\\' && quote !== "'") {
      // `re\ad` and `re''ad` are both `read`: a word written in pieces is not followed.
      if (!quote && /\w/.test(text[i + 1] ?? '')) return text;
      i++;
    } else if (quote) {
      if (c === quote) {
        quote = '';
        if (/[\w'"]/.test(text[i + 1] ?? '')) return text;
      }
      // Text the shell fills in inside double quotes has quoting of its own, which is not followed here.
      else if (quote === '"' && (c === '`' || (c === '$' && text[i + 1] === '('))) return text;
    } else if (c === "'" || c === '"') {
      if (/\w/.test(text[i - 1] ?? '')) return text;
      quote = c;
    } else if (c === '`') return text;
    else if (c === '(') depth++;
    else if (c === ')') depth--;
    else if ((c === ';' || c === '\n') && depth === 0) {
      parts.push({ from, to: i });
      from = i + 1;
      joined = background;
    } else if (c === '&' && text[i + 1] === '&' && depth === 0 && !joined) {
      // An assignment does not fail, so what is behind its `&&` runs as well.
      if (SETS.test(text.slice(from, i))) {
        parts.push({ from, to: i });
        from = i + 2;
      } else joined = true;
      i++;
    }
  }
  if (quote || depth) return text;
  parts.push({ from, to: text.length });

  const set: { name: string; value: string; from: number; to: number }[] = [];
  for (const { from, to } of parts) {
    if (performance.now() > until) return text;
    const found = SETS.exec(text.slice(from, to));
    if (!found) continue;
    const [, name, single, double, bare] = found;
    const value = single ?? double ?? bare ?? '';
    const once = text.split(new RegExp(`(?<![A-Za-z0-9_])${name}\\+?=`)).length === 2;
    const looped = new RegExp(`(^|[\\s;&|(])for\\s+${name}(?![A-Za-z0-9_])`).test(text);
    // In single quotes `$HOME` is no variable.
    if (!LITERAL.test(value) || (single !== undefined && value.includes('$')) || !once || looped || STEERING.test(name) || SHELL_SETS.test(name) || COMPOUND.test(text.slice(0, from)) || carriedOn(text.slice(0, from))) continue;
    set.push({ name: name!, value, from, to });
  }

  let out = text;
  // From the last one back, so the places found above stay right.
  for (const { name, value, from, to } of set.reverse()) {
    if (performance.now() > until) return text;
    const use = new RegExp(`\\$(?:${name}(?![A-Za-z0-9_])|\\{${name}\\})`, 'y');
    const other = new RegExp(`\\$\\{?[#!]?${name}(?![A-Za-z0-9_])`, 'y');
    const after = out.slice(to);
    let rest = '', single = false, double = false, left = false;
    for (let i = 0; i < after.length; i++) {
      const c = after[i]!;
      if (c === '\\' && !single) rest += c + (after[++i] ?? '');
      else if (c === "'" && !double) {
        single = !single;
        rest += c;
      } else if (c === '"' && !single) {
        double = !double;
        rest += c;
      } else if (c === '$' && !single) {
        use.lastIndex = other.lastIndex = i;
        const hit = use.exec(after);
        if (hit) {
          rest += value;
          i += hit[0].length - 1;
          // zsh reads `$X[2,3]` and `$X:t` as a part of the value.
          if (/[[:(]/.test(after[i + 1] ?? '')) left = true;
        } else {
          // A use such as `${X:-y}` means the value is not followed everywhere.
          if (other.test(after)) left = true;
          rest += c;
        }
      } else rest += c;
    }
    // Any other way of using the name, such as `$#X`, `${(P)X}` or a `$X` inside single quotes, is not followed: a `$`, any signs, and the name.
    // The name is looked for first, and the `$` from there. The other way round, a long row of `$` is gone through once for each of them.
    if (left || new RegExp(`(?<!\\w)${name}(?!\\w)(?<=\\$[^\\s\\w]*${name})`).test(rest)) continue;
    // The value stays as a word of `:`, so a value that names a secret still asks, as the assignment did.
    out = `${out.slice(0, from)}: ${value}${rest}`;
  }
  // A value can complete a word, as in `Y=re; ${Y}ad X`. Then nothing is filled in.
  return movesVariables(out) ? text : out;
}

/** What stands in a word for the output of a command in brackets, `$(…)` or `<(…)`. That command stands in front of the one with the word. */
const PRINTED = '$(…)';
/** Commands that give on what they read, or a part of it. */
const PASSES = /^(cat|bat|head|tail|tac|g?sed|g?awk|[ef]?grep|rg|tr|cut|sort|uniq|tee|envsubst|iconv)$/;
/** The commands whose output the command at `at` can be given: those in front of it in its pipe, and those in the brackets among its words. */
function sources(commands: Command[], at: number, where: Where): Command[] {
  const found: Command[] = [];
  let i = at;
  const brackets = (words: Command) => {
    // Beside `-` or a here-document it is only a value for the program.
    if (!words.some(word => word.startsWith(PRINTED)) || words.includes('-') || words.includes('<<')) return;
    while (commands[i - 1] === CLOSES) {
      let depth = 0;
      do {
        inTime(where);
        const one = commands[--i]!;
        if (one === CLOSES) depth++;
        else if (one === OPENS) depth--;
        else found.push(one);
      } while (depth && i > 0);
    }
  };
  brackets(commands[at]!);
  // A line can end with the sign of the pipe.
  let piped = commands[at]![0] === '|' || (commands[i - 1]?.length === 1 && commands[--i]![0] === '|');
  while (piped && i > 0) {
    inTime(where);
    const one = commands[--i]!;
    // Behind a group or a loop, all that stands in front can print.
    if (one === CLOSES || /^(\}|done|fi|esac)$/.test(one[0] ?? '')) {
      for (const before of commands.slice(0, i)) if (before !== OPENS && before !== CLOSES) found.push(before);
      break;
    }
    found.push(one);
    piped = one[0] === '|';
    brackets(one);
  }
  return found;
}
/** What a command prints for the next one, as far as its words show it: texts, and files. */
function prints(words: Command, where: Where): { texts: string[]; files: string[] } {
  inTime(where);
  const { own, files } = apart(words), [first = '', ...args] = bare(own).self, name = basename(first), read = files.filter((_, index) => files[index - 1] === '<');
  const lined = (text: string) => text.replaceAll('\\n', '\n').replaceAll('\\t', '\t');
  if (name === 'echo') return { texts: [lined(args.filter(arg => !/^-[neE]+$/.test(arg)).join(' '))], files: [] };
  if (name === 'printf') {
    const format = args[0] ?? '', filled: string[] = [];
    let next = 1;
    do filled.push(format.replace(/%[sbq]/g, () => args[next++] ?? ''));
    while (next > 1 && next < args.length && /%[sbq]/.test(format));
    return { texts: [lined(filled.join(''))], files: [] };
  }
  // `$(<a.sh)` prints the file.
  return PASSES.test(name) || !first ? { texts: read, files: [...plain(args), ...read] } : { texts: [], files: [] };
}
/** These run a text or a file in this shell. */
const TAKES_TEXT = /^(eval|source|\.)$/;
/** Whether a shell or an interpreter runs what it is given as text, since its words name no script: `bash -s`, `python3 -`, `node`. */
function runsGiven([first = '', ...args]: Command): boolean {
  const name = basename(first), given = (word = '') => word === '-' || word === '/dev/stdin' || word.startsWith(PRINTED);
  if (TAKES_TEXT.test(name)) return args.some(given);
  if (SHELLS.test(name)) {
    const { own, files } = shellWords(name, args);
    return own.join() !== '-n' && (!files.length || has(own, /^-[a-zA-Z]*s/) || files.some(given));
  }
  if (!runsPrograms(name)) return false;
  const values = interpreterValues(name), at = args.findIndex((arg, index) => (arg === '-' || !arg.startsWith('-')) && !values?.test(args[index - 1] ?? '') && !isVerb(name, arg));
  const options = at < 0 ? args : args.slice(0, at);
  if (has(options, inline(name))) return given(args[at]);
  return !has(options, /^-[a-zA-Z]*m$/, '--test', '--version', '-v', '-V', '--help', '-h') && (at < 0 || given(args[at]));
}
/** Why what such a program is given needs the owner. */
function givenTo([first = '', ...args]: Command, texts: string[], files: string[], where: Where): (string | undefined)[] {
  const name = basename(first), shells = SHELLS.test(name) || TAKES_TEXT.test(name);
  return [
    ...[...new Set(files)].map(one => file(one, { ...where }, shells ? 'shell' : name)),
    ...[...new Set(texts)].filter(one => one.trim() && one.trim() !== PRINTED).map(one => (shells ? shell(one, { ...where }) : programChanges(name, one, args, where))),
  ];
}
/** A here-document that only goes into a file or a message. When the file is run later, `written` judges it. */
const ONLY_TEXT = /(?:^|[;&|({]|\b(?:do|then|else)\s)\s*(?:sudo\s+)?(?:cat|tee|git|gh)\b[^;&|()]*$/;
const UNREAD = 'could not be read with certainty';
/** Why a shell command needs the owner, if it does. It asks when it cannot be read to the end, for any cause. */
export function shell(text: string, where: Where): string | undefined {
  const moving = { ...where, budget: where.budget ?? newBudget() };
  const reasons: (string | undefined)[] = [];
  try {
    const filled = fillIn(text, moving.budget.until), documents = new Map<Command, HereDocument[]>();
    const attached = (words: Command) => documents.get(words) ?? [];
    for (const commands of readings(filled, documents)) {
      if (!commands) {
        reasons.push(UNREAD);
        continue;
      }
      remember(commands, text, commands.flatMap(attached), moving);
      if (copiesFound(commands, text, moving)) reasons.push(COPIES_PROGRAM);
      const order = new Map(commands.map((words, index) => [words, index]));
      for (const [words, here] of walk(commands, moving)) {
        const { own, files } = apart(words), child = bare(own).self, self = started(child), at = { ...launchedIn(own, child, here) };
        reasons.push(command(words, here));
        const readsInput = runsGiven(self);
        // Judge each body while its interpreter and working directory are still known.
        for (const { program, before } of attached(words)) {
          const runner = runsPrograms(self[0] ?? '') ? self[0] : words.find(runsPrograms);
          if (readsInput && SHELLS.test(basename(self[0]!))) reasons.push(shell(program, { ...at }));
          else if (runner && !ONLY_TEXT.test(before)) reasons.push(programChanges(runner, program, words, at));
        }
        if (!readsInput) continue;
        // The parent shell opens these files, before `env -C a` and its kind go to another folder.
        const from = sources(commands, order.get(words)!, here), all = from.map(one => prints(one, here)), read = files.filter((_, index) => files[index - 1] === '<').map(one => (/[$`]/.test(one) ? one : place(one, here)));
        // One that goes on through a pipe, or that stands in a group in front of it, and not into a file.
        const piped = from.flatMap(attached).filter(one => ONLY_TEXT.test(one.before) && !/>|\btee\b/.test(one.before) && !/^[^|]*>/.test(one.after));
        reasons.push(...givenTo(self, [...all.flatMap(one => one.texts), ...piped.map(one => one.program), ...read.filter(one => !existsSync(place(one, here)))], [...all.flatMap(one => one.files).map(one => (/[$`]/.test(one) ? one : place(one, here))), ...read], at));
      }
    }
  } catch {
    // Too slow, or nested too deeply. A script is then searched for a push. Of a command, the part that was not read can be anything.
    reasons.push(where.scripts ? UNREAD : `${UNREAD}, and so maybe publishes something`);
  }
  return strongest(reasons);
}

/**
 * What the owner is asked about even where Claude Code's auto mode reviews the rest: publishing, and the
 * factory's own keys, files and rules. Auto mode sees a push to the project's own repository as normal.
 */
const OWNER =
  /(^|, which |, and so maybe )(pushes |changes something on GitHub|reads or changes the GitHub login|publishes |copies the program |reads the factory's|changes the factory's|changes the rules Claude Code works under)|whose name says it ships/;
const SENDS = /^(pushes to a remote|changes something on GitHub|reads or changes the GitHub login)/;
/** What auto mode cannot know: a locked agent can leave a trap in its folder. There is a safe way, so nobody is asked. */
const LOCKED = [GIT_IN_SANDBOX, IN_SANDBOX, THROUGH_LINKS, FROM_SANDBOX, IN_MAIN];
/** The reason that matters most, so `rm a; git push` is seen as a push. */
const strongest = (reasons: (string | undefined)[]) => reasons.find(one => one && OWNER.test(one)) ?? reasons.find(one => one && LOCKED.includes(one)) ?? reasons.find(Boolean);
/**
 * The same for the reasons in one command: the first that counts in auto mode as well, so `cp ~/a.json .claude/settings.json` is seen as a change
 * of the rules. What is blocked for a locked agent's folder stays blocked, and does not become a question.
 */
const weighty = (reasons: (string | undefined)[]) => reasons.find(one => one && (OWNER.test(one) || LOCKED.includes(one))) ?? reasons.find(Boolean);
const SAFE_WAY =
  'Not run, and nobody was asked. To use work from a locked agent\'s folder, first bring its branch into the project with `git fetch <that folder> <branch>:<branch>` as a command of its own, with the path written out and no options, then work with the branch there. Reading single files in that folder with Read, cat or grep also works.';
/**
 * Shows that a text may publish, for one that this file cannot read with certainty: a program, and what follows it anywhere in the text.
 * What follows a later place of the program also follows its first one, so only that is looked up. This keeps the search quick on a long text.
 */
const MAY_PUBLISH: [program: RegExp, follows?: RegExp][] = [
  [/\bgit\b/, /(?<!--)\b(push|send-pack)\b(?![ \t]*\()/g],
  [/\bgh\b(['", \t]+(-R|--repo)(['",= \t]*['", \t]|=)[^\s'",]+)?['", \t]+(pr|release|repo|issue|workflow|run|secret|variable|gist)\b(?!['", \t]+(view|list|status|diff|checks|watch|download|checkout)\b)/],
  [/\bgh\b['", \t]+auth\b(?!['", \t]+status\b)/],
  [/\bgh\b['", \t]+api\b/, /graphql|(?<![\w-])(-[XfF]|--(method|field|raw-field|input))/g],
  [/\b(npm|pnpm|yarn|bun|cargo|twine|uv|poetry|gem)\b/, /\bpublish\b/g],
  [/\b(api|uploads)\.github\.com\b/],
];
const publishes = (text: string) =>
  // The second look leaves out the redirects. One can stand between the words: `gh 2>/dev/null pr create`.
  [text, text.replace(/&?\d{0,3}[<>]{1,3}[&|!]?[ \t]*[^\s<>;|&()]+/g, ' ')].some(one =>
    MAY_PUBLISH.some(([program, follows]) => {
      const found = program.exec(one);
      if (!found || !follows) return !!found;
      follows.lastIndex = found.index + found[0].length;
      return follows.test(one);
    }),
  );
/**
 * How far from each other the two words may stand in the text of a code file, in characters. In 156,000 installed files the widest real call had
 * 85 between them: a list of words, made some lines before the call. This is about four lines.
 */
const NEAR = 200;
const near = (a: RegExp, b: RegExp) => new RegExp(`(?:${a.source})[^]{0,${NEAR}}?(?:${b.source})|(?:${b.source})[^]{0,${NEAR}}?(?:${a.source})`);
/** The same for the text of a code file. There `git` and `push` can be words of two different things, so they have to stand near each other, in either order. */
const CODE_PUBLISHES = [
  ...MAY_PUBLISH.map(([program, follows]) => (follows ? near(program, follows) : program)),
  near(/['"`]gh['"`]/, /['"`](pr|release|repo|issue|workflow|run|secret|variable|gist)\b(?!['", \t]+(view|list|status|diff|checks|watch|download|checkout)\b)/),
];
/** Whether the text of a script file shows a push. */
function shows(text: string, sort: string) {
  if (sort === 'shell') return publishes(text);
  // A list over some lines is read as one on a command line. A `gh api` call that says GET only asks.
  const line = text.replace(/[[\]\s]+/g, ' ').replace(/(-X|--method)\W{0,4}GET\b/g, ' ');
  return CODE_PUBLISHES.some(pattern => pattern.test(line));
}
/** Programs that cannot start another one. What they do is known, so a word in the text around them says nothing. */
const KNOWN = /^(gh|rm|rmdir|unlink|cp|mv|mkdir|touch|ln|chmod|tee|sort|uniq|kill|pkill|export|set)$/;
/**
 * Whether a shell command that has some other risk may publish as well. Only a command that this file cannot see
 * into is judged by words, and then by all the text, since a value set elsewhere can be what it runs.
 */
function mayPublish(text: string, where: Where) {
  const shown = publishes(text);
  const may = (words: Command, here: Where) => {
    const reason = command(words, here);
    const { own, files } = apart(words), at = Math.max(own.findIndex(word => word !== '|' && !KEYWORDS.test(word)), 0);
    const [first = '', ...args] = [...own, ...files].slice(at);
    // A file that is started by its path is no known program, whatever its name: `./tools/rm` can do anything. Behind a redirect none counts as known.
    const name = first.includes('/') || first !== words[at] ? '' : first;
    // A script without a risk of its own can still be one that this same text wrote. Not guessed inside a script file, which often only tells about a push.
    if (!reason) return !where.scripts && (SHELLS.test(first) || INTERPRETERS.test(first) || first.includes('/')) && shown;
    if (reason !== STEERS && !ASSIGNS.test(first)) {
      const scripts = name === 'sed' ? sedScripts(args) : [];
      if (scripts.length && scripts.every(index => onlyShows(args[index]!))) return false;
      const verb = gitVerb(args);
      if (name === 'git' && !/[$`]/.test(verb ?? '')) {
        if (/(^|[\s=!'"])(push|send-pack)(?![\w-])/.test(args.join(' '))) return true;
        // What git starts can also publish, or change something on GitHub.
        // A setting can name such a program too, whatever else is said of the command.
        const told = args.join(' ');
        // The setting has to stand first: `git config --comment user.name alias.x …` sets an alias.
        const harmless = GIT_SETTINGS.test(`${args.slice(args.indexOf(verb ?? '') + 1).find(arg => !/^(--(global|local|worktree|add|replace-all)|set)$/.test(arg)) ?? ''}=`);
        const sets = (verb === 'config' && !harmless && (publishes(told) || /[$`]/.test(told))) || (/^(uses git in|points git at) /.test(reason) && args.slice(0, args.indexOf(verb ?? '')).some(arg => /^(-c$|--config-env)/.test(arg)));
        return shown && (sets || /^(runs |makes git run |sets a git setting )/.test(reason) || verb === 'filter-branch' || startsOther(verb ?? '', args));
      }
      if (KNOWN.test(name) || PLAIN.test(name) || (READERS.test(name) && name !== 'fd')) return reason === RG_RUNS && shown;
    }
    return shown;
  };
  try {
    return readings(fillIn(text, where.budget?.until)).some(commands => {
      if (!commands) return shown;
      for (const [words, here] of walk(commands, where)) if (may(words, here)) return true;
      return false;
    });
  } catch {
    return shown;
  }
}
/** The same for a tool of a connected account, by its name. */
const TOOL_PUBLISHES = /push|merge|pull_?request|publish|release|deploy|create_or_update_file/i;

/**
 * The same question where auto mode reviews every call: ask the owner, block with advice, or leave it to
 * auto mode (nothing).
 */
export function autoRisk(tool: string, input: Record<string, unknown> | undefined, where: Where): { ask: string } | { advice: string } | undefined {
  const from = { ...where, auto: true, budget: newBudget() };
  const reason = risk(tool, input, from);
  if (!reason) return undefined;
  if (OWNER.test(reason)) {
    // The owner also hears of a push beside it. Most of these reasons speak of one already.
    const beside = !/pushes |publishes |GitHub/.test(reason) && typeof input?.command === 'string' && mayPublish(input.command, from);
    return { ask: beside ? `${reason}, and may publish something` : reason };
  }
  if (reason === IN_MAIN) return { advice: `It ${reason}. Not run, and nobody was asked. Do the same in ${where.folders.join(' or ')}.` };
  if (LOCKED.includes(reason)) return { advice: `It ${reason}. ${SAFE_WAY}` };
  if (tool.startsWith('mcp__') && TOOL_PUBLISHES.test(tool.split('__').slice(2).join('_'))) return { ask: `${reason}, and may publish something` };
  return typeof input?.command === 'string' && mayPublish(input.command, from) ? { ask: `${reason}, and may publish something` } : undefined;
}

/** Why auto mode blocked a call, in a few words that cannot be mistaken for another part of the question. */
export function blockedReason(why: unknown): string {
  const [, rule = '', rest = ''] = /^\s*(?:\[([^\]]*)\])?\s*([\s\S]*)$/.exec(typeof why === 'string' ? why : '') ?? [];
  const text = /^no rule/i.test(rule) || !(rule + rest).trim() ? 'it gave no reason' : `${rule}${rule && rest ? ': ' : ''}${rest}`;
  return `was blocked by auto mode (${visible(text).replace(/[➜“”()]/g, '').replace(/\s+/g, ' ').slice(0, 220).trim()})`;
}

/** Why this tool call needs the owner, if it does. */
export function risk(tool: string, input: Record<string, unknown> | undefined, where: Where): string | undefined {
  try {
    return judge(tool, input, { ...where, budget: where.budget ?? newBudget() });
  } catch {
    // A path can be too long to read as well. It can then lead anywhere.
    return `names a path that ${UNREAD}, and so maybe reads the factory's own data`;
  }
}
function judge(tool: string, input: Record<string, unknown> | undefined, where: Where): string | undefined {
  const given = input ?? {};
  const path = given.file_path ?? given.notebook_path ?? given.path;
  if (tool.startsWith('mcp__mastra__')) return undefined;
  if (tool.startsWith('mcp__')) {
    const words = tool.split('__').slice(2).join('_').replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase().split(/[^a-z]+/).filter(Boolean);
    if (words.some(word => GUARDED.test(word))) return 'uses a connected account, and may hand out a secret or open access';
    return words.some(word => READS.test(word)) && !words.some(word => CHANGES.test(word)) ? undefined : 'uses a connected account, and may send or change something there';
  }
  if (typeof given.command === 'string') return shell(given.command, where);
  if (tool === 'Bash' || tool === 'Monitor') return 'has no command that can be read';
  if (WRITERS.test(tool)) return typeof path === 'string' ? writing(path, where) : 'names no file';
  if (/^(Read|NotebookRead|Glob|Grep)$/.test(tool)) {
    // For a search, the folder and the file name pattern count. The text searched for does not.
    for (const value of [path, given.glob, tool === 'Glob' ? given.pattern : undefined]) {
      if (typeof value !== 'string') continue;
      const reason = reading(value, where, 'tool');
      if (reason) return reason;
      if (tool !== 'Read' && /(^|[/*{,])\.env/.test(value)) return 'reads a file that can hold secrets';
    }
    return undefined;
  }
  if (QUIET.test(tool)) return undefined;
  return 'is a tool the factory does not know';
}

const HIDDEN = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u061c\u200b-\u200f\u2028-\u202f\u205f-\u206f\ufeff\ufff9-\ufffb]/g;
/** Shows characters that could hide or reorder text as their code, so the owner sees them. */
export const visible = (text: string) => text.replace(HIDDEN, c => `⟦U+${c.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}⟧`);

const LONGEST = 1500;

/**
 * The question the owner sees. The page drops line breaks, so the action comes last and its own line
 * breaks are drawn: nothing inside it can pose as the factory's words.
 */
export function question(tool: string, input: Record<string, unknown> | undefined, reason: string, cwd: string, facts?: string): string {
  const given = input ?? {};
  const command = typeof given.command === 'string';
  const whole = command ? String(given.command) : String(given.file_path ?? given.notebook_path ?? given.path ?? JSON.stringify(given));
  // What gets published is shown nearly whole: its text becomes readable for others.
  const cut = whole.length > (facts === undefined ? LONGEST : 6000);
  const shown = cut ? `${whole.slice(0, 1000)} [… ${whole.length - 1300} characters left out here …] ${whole.slice(-300)}` : whole;
  const lines = whole.split('\n').length;
  const kind = command ? 'run a command' : WRITERS.test(tool) ? 'change a file' : tool === 'Read' ? 'read a file' : `use the tool ${visible(tool).slice(0, 120)}`;
  const folder = cwd === HOME || cwd.startsWith(HOME + sep) ? `~${cwd.slice(HOME.length)}` : cwd;
  return [
    `Claude Code wants to ${kind} in ${visible(folder)}.`,
    `Asked because it ${reason}.`,
    facts ?? '',
    typeof given.description === 'string' && given.description.trim() ? `Claude's own words for it, not checked: “${visible(given.description).replace(/\s+/g, ' ').slice(0, 200)}”.` : '',
    lines > 1 ? `It has ${lines} lines.` : '',
    cut ? `It was shortened: it is ${whole.length} characters long. Deny if the hidden part matters.` : '',
    `Everything after this arrow is the ${command ? 'command' : WRITERS.test(tool) || tool === 'Read' ? 'file' : 'input'} ➜ ${visible(shown).replace(/\n/g, ' ⏎ ')}`,
  ].filter(Boolean).join(' ');
}
