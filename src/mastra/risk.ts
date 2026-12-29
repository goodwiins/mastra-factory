/**
 * Decides whether Claude Code may run a tool call at once, or whether the owner is asked first.
 *
 * `risk` returns nothing when the call may run, and the reason for the question otherwise.
 * When it cannot tell, it asks. It reads the command line only: what a script in the project
 * does when it runs is not seen here.
 */
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { userInfo } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';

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
  /** How many package scripts deep the command being read is. Set by this file only. */
  script?: number;
  /** Set where auto mode reviews every call as well. */
  auto?: boolean;
};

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
  /^(PATH|HOME|SHELL|IFS|ENV|BASH_ENV|ZDOTDIR|CDPATH|PROMPT_COMMAND|PS4|EDITOR|VISUAL|PAGER|BROWSER|GIT_\w+|LD_\w+|DYLD_\w+|NODE_OPTIONS|NODE_PATH|PYTHON\w+|PERL5\w+|PERLLIB|RUBYOPT|RUBYLIB|GEM_\w+|JAVA_TOOL_OPTIONS|npm_config_\w+|XDG_\w+|SSH_\w+|GH_\w+|KUBECONFIG|DOCKER_\w+|AWS_\w+|CLAUDE_\w+|ANTHROPIC_\w+)$/i;
/** The few of those that are part of normal work. */
const STEERING_FINE =
  /^((GIT_)?PAGER=(cat)?|GIT_TERMINAL_PROMPT=\d|GIT_(AUTHOR|COMMITTER)_(NAME|EMAIL|DATE)=.*|(GIT_)?(SEQUENCE_)?EDITOR=(true|:)|PYTHON(UNBUFFERED|DONTWRITEBYTECODE|HASHSEED|IOENCODING|WARNINGS)=.*|GIT_OPTIONAL_LOCKS=0|NPM_CONFIG_(COLOR|PROGRESS|LOGLEVEL|FUND|AUDIT|UPDATE_NOTIFIER)=.*)$/i;
const steers = (word: string) => STEERING.test(word.slice(0, word.indexOf('='))) && !STEERING_FINE.test(word);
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
/** Commands that only run another command. The other command is what counts. */
const WRAPPERS = /^(command|builtin|exec|nohup|time|nice|ionice|caffeinate|timeout|gtimeout|xargs|env|npx|bunx|pnpx|rtk|stdbuf|arch|watch|setsid)$/;
const KEYWORDS = /^(if|then|else|elif|do|while|until|!|\{|\}|fi|done|esac)$/;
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
  let known = path;
  const rest: string[] = [];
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
function matchesSecret(word: string) {
  return word.split('/').some(part => {
    // A pattern of only `*` and `?` says nothing, and matches no name that starts with a dot.
    if (!/[*?[]/.test(part) || !/[^*?.]/.test(part.replace(/\[[^\]]*\]/g, ''))) return false;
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
  const path = home(word, where.cwd);
  return real(resolve(where.cwd, path));
}

/** Why reading this path needs the owner, if it does. */
/** Programs that only show what is in a file. `sed` joins them when its script only prints. */
const PLAIN = /^(cat|head|tail|ls|grep|egrep|fgrep|rg|wc|diff|stat|file)$/;
/**
 * One `sed` step that only prints, deletes, stops or replaces: `28,200p`, `/a/,/b/p`, `5q`, `s/a/b/g`. Nothing that
 * writes, reads another file or runs a program. A `[ ]` part is read as `sed` reads it, so that a `/` inside does
 * not end the pattern. One with another `[` in it, such as `[[:space:]]`, is not followed.
 */
const SED_PLACE = String.raw`(?:\d+|\$|\/(?:\\.|\[\^?[^\]\[\n]+\]|[^\/\\\[\n])*\/)`;
const SED_STEP = new RegExp(
  String.raw`^\s*(?:${SED_PLACE}(?:,(?:\+\d+|${SED_PLACE}))?)?(?:[pdq=]|s([^\w\s\\\[])(?:\\.|\[\^?[^\]\[\n]+\]|(?!\1)[^\\\[\n])*\1(?:\\.|(?!\1)[^\\\n])*\1[gpiI\d]*)[ \t]*(?:[;\n]|$)`,
);
function onlyShows(script: string) {
  let rest = script;
  while (rest.trim()) {
    const step = SED_STEP.exec(rest);
    if (!step) return false;
    rest = rest.slice(step[0].length);
  }
  return script.trim() !== '';
}
/** The places in `args` of the scripts given to `sed`. None when one comes from a file or an option is not known. */
function sedScripts(args: string[]) {
  if (args.some(arg => /^-./.test(arg) && !/^-([nErue]|nE|nr|En|rn|i(\.\w+)?)$/.test(arg))) return [];
  const given = args.flatMap((_, index) => (args[index - 1] === '-e' ? [index] : []));
  const first = args.findIndex((arg, index) => arg !== '' && !arg.startsWith('-') && !/^[<>]/.test(arg) && args[index - 1] !== '-e');
  return given.length ? given : first < 0 ? [] : [first];
}
function plainSed(args: string[]) {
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
  if (matchesSecret(word)) return 'reads files by a pattern that can match a secret';
  if (secretFile(path) || secretFile(word)) return 'reads a file that can hold secrets';
  if (inSandbox(path, where)) {
    // A pattern can match a link that the locked agent made, and a link is only followed here when the path is whole.
    if (!word.includes('{') && (by === 'tool' || (by === 'plain' && !/[*?[]/.test(word)))) return undefined;
    return by === 'plain' || by === 'tool' ? THROUGH_LINKS : by === 'git' ? GIT_IN_SANDBOX : IN_SANDBOX;
  }
  return undefined;
}

/** Why writing this path needs the owner, if it does. */
function writing(word: string, where: Where) {
  if (DEVICES.test(word)) return undefined;
  word = home(word, where.cwd);
  // For a pattern such as `src/*.ts`, the folder before the pattern is what counts.
  const star = word.search(/[*?[{]/);
  if (/[$`]/.test(word) || (star >= 0 && word.slice(star).includes('..'))) return 'writes to a place that is only known when it runs';
  if (star >= 0) word = word.slice(0, word.lastIndexOf('/', star) + 1) || '.';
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

/**
 * Splits a shell command into its simple commands, including those inside `$( )` and backticks.
 * Text in quotes stays inside its word. Returns nothing when the command cannot be read.
 */
export function parse(text: string): Command[] | undefined {
  const commands: Command[] = [];
  /** Reads from `i` to the end, or to the `)` or backtick that closes the part. Returns where it stopped. */
  const read = (i: number, stop?: string): number | undefined => {
    let words: Command = [];
    let word: string | undefined;
    const waiting: { end: string; filled: boolean }[] = [];
    const endWord = () => {
      if (word !== undefined) words.push(word);
      word = undefined;
    };
    const endCommand = () => {
      endWord();
      if (words.length) commands.push(words);
      words = [];
    };
    /** A `$( )`, `<( )` or backtick part is a command of its own. Its place in the word is marked. */
    const inner = (from: number, close: string) => {
      const end = read(from, close);
      word = (word ?? '') + '$(…)';
      return end;
    };
    for (; i < text.length; i++) {
      const c = text[i];
      const next = text[i + 1];
      if (c === stop) {
        if (waiting.length) return undefined;
        endCommand();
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
          i += text[i + 2] === '-' ? 2 : 1;
          const name = /^[ \t]*(?:'([^'\n]*)'|"([^"\n]*)"|(\\?[^\s;&|<>()'"`]+))/.exec(text.slice(i + 1));
          if (!name) return undefined;
          // The shell fills in `$( )` in the lines only when the end word is written without quotes.
          waiting.push({ end: name[1] ?? name[2] ?? name[3].replace('\\', ''), filled: name[3] !== undefined && !name[3].includes('\\') });
          words.push('<<');
          i += name[0].length;
        } else if (c === '<') {
          if (next === '<') i += 2;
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
        }
      } else if (c === '&' && next === '>') {
        endWord();
        words.push('>');
        i += text[i + 2] === '>' ? 2 : 1;
      } else if (c === ' ' || c === '\t' || c === '\r') {
        endWord();
      } else if (c === '\n' && waiting.length) {
        endCommand();
        // The lines of a here-document are text, not commands.
        for (const { end, filled } of waiting.splice(0)) {
          const lines = text.slice(i + 1).split('\n');
          const last = lines.findIndex(line => line.replace(/^\t+/, '') === end);
          if (last < 0) return undefined;
          if (filled && /`|\$\(/.test(lines.slice(0, last).join('\n'))) return undefined;
          i += lines.slice(0, last + 1).join('\n').length + 1;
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
  return read(0) === undefined ? undefined : commands;
}

/** The command's own words, without options: `git -C x push -f` gives `push`. */
const plain = (words: string[]) => words.filter(word => !word.startsWith('-'));
const has = (words: string[], ...flags: (string | RegExp)[]) =>
  words.some(word => flags.some(flag => (typeof flag === 'string' ? word === flag || word.startsWith(flag + '=') : flag.test(word))));

function git(args: string[], where: Where): string | undefined {
  const rest = [...args];
  let odd: string | undefined;
  while (rest[0]?.startsWith('-')) {
    const option = rest.shift()!;
    if (option === '-c' || option.startsWith('--config-env')) {
      const value = rest.shift() ?? '';
      if (!GIT_SETTINGS.test(value)) odd ??= 'sets a git setting for this command, which can start another program';
    } else if (option === '-C' || option === '--git-dir' || option === '--work-tree') {
      const folder = place(rest.shift() ?? '', where);
      if (!within(folder, where.folders.map(real))) odd ??= 'uses git in a folder outside this chat';
      where = { ...where, cwd: folder };
    } else if (/^--(git-dir|work-tree|exec-path)=/.test(option)) {
      odd ??= 'points git at another folder';
      const folder = place(option.slice(option.indexOf('=') + 1), where);
      if (inMain(folder, where)) where = { ...where, cwd: folder };
    }
  }
  const [verb = '', ...more] = rest;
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
  const rest = [...args];
  if (rest.shift() !== 'api') return false;
  const fields: string[] = [];
  let endpoints = 0;
  while (rest.length) {
    const arg = rest.shift()!;
    const glued = /^(?:-[fF]|--(?:field|raw-field)=)([\s\S]+)$/.exec(arg)?.[1];
    if (glued !== undefined) fields.push(glued);
    else if (/^(-[fF]|--(field|raw-field))$/.test(arg)) fields.push(rest.shift() ?? '');
    else if (/^(-[qt]|--(jq|template))$/.test(arg)) rest.shift();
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

function github(args: string[]): string | undefined {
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

/** The nearest folder at or above `from`, inside the chat's folders, that holds `name`. */
function nearest(from: string, name: string, where: Where) {
  const folders = where.folders.map(real);
  for (let folder = real(from); within(folder, folders); folder = dirname(folder)) {
    if (existsSync(resolve(folder, name))) return resolve(folder, name);
    if (dirname(folder) === folder) break;
  }
  return undefined;
}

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

/** Why a package script needs the owner: by its name, or by what its own text would do. */
function script(name: string, args: string[], where: Where): string | undefined {
  const words = plain(args);
  const run = /^(run|run-script)$/.test(words[0] ?? '');
  const title = run ? words[1] : /^(test|start|stop|restart|build|dev|lint|format|typecheck|check|deploy|release)$/.test(words[0] ?? '') || name !== 'npm' ? words[0] : undefined;
  if (!title) return undefined;
  const file = nearest(where.cwd, 'package.json', where);
  let scripts: Record<string, unknown> = {};
  try {
    if (file) scripts = JSON.parse(readFileSync(file, 'utf8')).scripts ?? {};
  } catch {
    return 'runs a package script that could not be read';
  }
  const known = typeof scripts[title] === 'string';
  if (SHIPS.test(title)) return `runs the package script ${title.slice(0, 40)}, whose name says it ships or destroys something`;
  if (!known && !run) return undefined;
  if ((where.script ?? 0) >= 3) return 'runs package scripts that call each other too deeply to read';
  for (const part of [`pre${title}`, title, `post${title}`]) {
    const text = scripts[part];
    if (typeof text !== 'string') continue;
    const reason = shell(text, { ...where, cwd: dirname(file!), script: (where.script ?? 0) + 1 });
    if (reason) return `runs the package script ${part.slice(0, 40)}, which ${reason}`;
  }
  return undefined;
}

/** Why one simple command needs the owner, if it does. `where.cwd` moves with `cd`. */
function command(words: Command, where: Where, piped = false): string | undefined {
  while (words.length && (words[0] === '|' || KEYWORDS.test(words[0]) || /^[A-Za-z_]\w*=/.test(words[0]))) {
    if (words[0] === '|') piped = true;
    else if (words[0].includes('=')) {
      if (steers(words[0])) return STEERS;
      const reason = reading(words[0].slice(words[0].indexOf('=') + 1), where);
      if (reason) return reason;
    }
    words = words.slice(1);
  }
  if (!words.length) return undefined;
  const name = basename(words[0]);
  const args = words.slice(1);
  if (/[$`*?{]|.\[/.test(words[0])) return 'has a command name that is only known when it runs';
  const reader = PLAIN.test(name) || (name === 'sed' && plainSed(args));
  // What is sent out counts before anything else about the command, so that nothing else hides it.
  const inner = WRAPPERS.test(name) ? args.findIndex(arg => /^(git|gh)$/.test(basename(arg))) : -1;
  const sent = name === 'git' ? git(args, where) : name === 'gh' ? github(args) : inner >= 0 ? command(args.slice(inner), { ...where }, piped) : undefined;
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
  for (const [index, word] of words.entries()) {
    const value = word.includes('=') && word.startsWith('-') ? word.slice(word.indexOf('=') + 1) : word;
    if (/\$\{?\w*(KEY|TOKEN|SECRET|PASSW|CREDENTIAL)/i.test(word)) return 'uses a secret from the environment';
    if ((word === '>' || word === '>>') && index + 1 < words.length) {
      const reason = writing(words[index + 1], where);
      if (reason) return reason;
    }
    if (index && !/^[<>]+$/.test(word) && !value.includes('://') && !scripts.includes(index - 1)) {
      const reason = reading(value, where, by);
      if (reason) return reason;
    }
    // An option that names a file to write counts like a redirect, for git and read-only commands too.
    const output = OUTPUT.test(word) ? words[index + 1] : /^--(output|out|outfile|out-file|output-file|log-file)=/.test(word) ? value : undefined;
    if (index && output !== undefined && !(word === '-o' && O_IS_NOT_A_FILE.test(name))) {
      const reason = writing(output, where);
      if (reason) return reason;
    }
  }
  if (/^(export|declare|typeset|local|readonly|env)$/.test(name) && args.some(arg => /^[A-Za-z_]\w*=/.test(arg) && steers(arg))) return STEERS;

  if (FETCHERS.test(name) || (/^(npm|pnpm|yarn|bun)$/.test(name) && /^(dlx|exec|x|create|init)$/.test(plain(args)[0] ?? ''))) {
    const reason = fetched(name, args, where);
    if (reason) return reason;
  }

  if (WRAPPERS.test(name)) {
    if (name === 'rtk' && args[0] === 'bypass') args.shift();
    const next = args.findIndex(arg => !/^(-|\d|\{\})/.test(arg) && !/^[A-Za-z_]\w*=/.test(arg));
    if (next < 0) return name === 'env' ? 'prints the environment, which can hold secrets' : undefined;
    return command(args.slice(next), where, piped || name === 'xargs');
  }
  // A package script that clears its own build folder is normal work. From Claude's own hand, every `rm` asks.
  const clears = where.script && /^(rm|rmdir|rimraf)$/.test(name) && plain(args).every(arg => !writing(arg, where));
  if (name in ALWAYS && !(name === 'defaults' && args[0] === 'read') && !clears) return ALWAYS[name];
  if (name === 'cd' || name === 'pushd') {
    if (!args[0] || /[$`]/.test(args[0])) where.cwd = '/';
    else where.cwd = place(args[0], where);
    return undefined;
  }
  if ((name === 'set' || name === 'export' || name === 'declare' || name === 'typeset') && !plain(args).length) {
    return name === 'set' && args.length ? undefined : 'prints the environment, which can hold secrets';
  }
  if (SHELLS.test(name)) {
    const script = args.find(arg => !arg.startsWith('-'));
    if (has(args, /^-[a-zA-Z]*c$/)) return 'runs text as a command, so its effect cannot be read';
    if (!script || piped || has(args, '<<', '<', '-s') || /[$`]|^\/dev\//.test(script)) return 'runs commands it is given as text, so their effect cannot be read';
  }
  if (name === 'make' || name === 'gmake' || name === 'just' || name === 'task' || name === 'rake') {
    const target = plain(args).find(arg => SHIPS.test(arg) && !arg.includes('='));
    if (target) return `runs the target ${target.slice(0, 40)}, whose name says it ships or destroys something`;
  }
  if (INTERPRETERS.test(name)) {
    const first = args.findIndex(arg => !arg.startsWith('-'));
    const options = first < 0 ? args : args.slice(0, first);
    const inline = name.startsWith('python') ? /^-[a-zA-Z]*c$/ : name === 'php' ? /^-r$/ : /^(-[a-zA-Z]*[eE]|--eval|-p|--print)$/;
    if (has(options, inline, '-') || name === 'osascript' || args[first] === 'eval') return 'runs a program written on the command line, so its effect cannot be read';
    const asks = has(options, '--test', '--version', '-v', '-V', '--help', '-h');
    if ((first < 0 && !asks) || args[first] === '<<' || args[first] === '<') return 'runs a program it is given as text, so its effect cannot be read';
  }
  if (name === 'git') return git(args, where);
  if (name === 'gh') return github(args);
  if (name === 'find') {
    if (has(args, '-delete')) return 'deletes files';
    const run = args.findIndex(arg => /^-(exec|execdir|ok|okdir)$/.test(arg));
    return run < 0 ? undefined : command(args.slice(run + 1), where, true);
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
    const [verb = '', next = ''] = plain(args);
    if (/^(publish|unpublish|login|logout|adduser|token|owner|access|deprecate|dist-tag|whoami)$/.test(verb)) return 'publishes a package or changes the package account';
    if (verb === 'config' && /^(set|delete|edit)$/.test(next)) return 'changes package manager settings';
    if (has(args, '-g', '--global') || verb === 'link') return 'installs outside the project';
    if (/^(dlx|exec|x)$/.test(verb)) return command(args.slice(args.indexOf(verb) + 1).filter(arg => arg !== '--'), where, piped);
    const reason = script(name, args, where);
    if (reason) return reason;
  }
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
  if ((READERS.test(name) && !(name === 'sysctl' && has(args, '-w'))) || reader) return undefined;

  // Any other command may change the files it names, or the folder it runs in.
  for (const [index, word] of args.entries()) {
    if (scripts.includes(index)) continue;
    const value = word.startsWith('-') && word.includes('=') ? word.slice(word.indexOf('=') + 1) : word;
    if (/^[<>|-]/.test(value) || value.includes('://') || (/[$`]/.test(value) && !value.includes('/'))) continue;
    // A link is judged by its name as it stands, and a `sed` script by each place it may write to.
    const found = (name === 'sed' ? value.split(/[\s;]+/) : [value]).map(part => writing(part, where));
    const reason = (name === 'ln' && rulesIn(value)) || found.includes(OWN_RULES) ? OWN_RULES : found.find(Boolean);
    if (reason) return `names ${value.slice(0, 80)}, and so maybe ${reason}`;
  }
  if (!within(real(where.cwd), [...where.folders.map(real), ...SCRATCH])) return "works in a folder outside this chat's project folders";
  return undefined;
}

/** Why a shell command needs the owner, if it does. */
/** Words that can set, change or pass on a variable in ways this file does not follow. With one of them, nothing is filled in. */
const MOVES_VARIABLES =
  /(^|[^A-Za-z0-9_])(eval|source|read|unset|declare|typeset|local|readonly|export|getopts|mapfile|readarray|let|select|trap|printf\s+-v|print\s+-\w*v|wait\s+-\w*p|set\s+[-+]\w*[aA]|integer|float|vared|zparseopts|strftime|sysread|zstat|zstyle|setopt|emulate|alias|coproc)(?![A-Za-z0-9_])|\{\w+\}\s*[<>]|\$['"]|(^|[;&|(\n])\s*\.\s|\(\(|<<|\$\{!|allexport/;
/** Other ways to set a variable: `printf -vX`, `${(P)Y::=z}`, zsh modules. Only `${X}` and `${X[1]}` are followed. */
const HIDES_NAMES =
  /(^|[^\w])(foreach|zformat|zregexparse|zselect|zsocket|ztcp|zpty|zmodload|pcre_match|regexp-replace|enable|autoload|compgen|compadd|fc|hash)(?!\w)|(^|[^\w])(printf|print|wait)\s+(-\S+\s+)*-\w*[vp]|\$\{(?!\w+(\[\w+\])?\})/;
/** Names that the shell itself sets or gives a meaning, so a value given to one may not last. */
const SHELL_SETS =
  /^(_|MATCH|match|MBEGIN|MEND|mbegin|mend|REPLY|reply|PWD|OLDPWD|HOME|argv|status|pipestatus|PIPESTATUS|BASH\w*|ZSH\w*|FUNCNAME|RANDOM|SECONDS|LINENO|OPTARG|OPTIND|COPROC\w*|DIRSTACK|dirstack|path|cdpath|fpath|manpath|module_path|UID|EUID|GID|EGID|USERNAME)$/;
/** Words that start or end a loop, a condition, a function or a group. An assignment after one may not always run. */
const COMPOUND = /(^|[\s;&|()])(if|then|else|elif|fi|for|while|until|do|done|case|esac|function|time|coproc|\{|\})(?=$|[\s;&|()])|\(\s*\)/;
/** A value that means the same typed in place of the variable: no spaces, no pattern, nothing the shell fills in. */
const LITERAL = /^[A-Za-z0-9_./:@%+,-]+$/;

/**
 * Whether the text ends in `&&`, `||` or `|`, so what is on the next line belongs to it: that part may not
 * run, or runs in a shell of its own. Empty lines and comments in between change nothing.
 */
function carriedOn(before: string) {
  for (const line of before.split('\n').reverse()) {
    const code = line.replace(/(^|\s)#.*$/, '');
    if (/(&&|\|&?)\s*$/.test(line) || /(&&|\|&?)\s*$/.test(code)) return true;
    if (code.trim()) return false;
  }
  return false;
}

/**
 * Fills in variables that the same command sets to a plain value, so `P=/a/python; $P -m pytest` is judged
 * as `/a/python -m pytest`. Only where it is certain: the assignment is a statement of its own at the top
 * level, outside any loop, condition, function or group, the name is set once, and every later use is a
 * plain `$X` or `${X}`. In any doubt the text comes back unchanged, and the old rules ask.
 */
export function fillIn(text: string): string {
  if (MOVES_VARIABLES.test(text) || HIDES_NAMES.test(text)) return text;
  // The statements at the top level, split at `;` and line ends outside quotes and brackets.
  const parts: { from: number; to: number }[] = [];
  let quote = '', depth = 0, from = 0;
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
    }
  }
  if (quote || depth) return text;
  parts.push({ from, to: text.length });

  const set: { name: string; value: string; from: number; to: number }[] = [];
  for (const { from, to } of parts) {
    const found = /^\s*([A-Za-z_]\w*)=(?:'([^']*)'|"([^"]*)"|(\S*))\s*$/.exec(text.slice(from, to));
    if (!found) continue;
    const [, name, single, double, bare] = found;
    const value = single ?? double ?? bare ?? '';
    const once = text.split(new RegExp(`(?<![A-Za-z0-9_])${name}\\+?=`)).length === 2;
    const looped = new RegExp(`(^|[\\s;&|(])for\\s+${name}(?![A-Za-z0-9_])`).test(text);
    if (!LITERAL.test(value) || !once || looped || STEERING.test(name) || SHELL_SETS.test(name) || COMPOUND.test(text.slice(0, from)) || carriedOn(text.slice(0, from))) continue;
    set.push({ name: name!, value, from, to });
  }

  let out = text;
  // From the last one back, so the places found above stay right.
  for (const { name, value, from, to } of set.reverse()) {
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
    // Any other way of using the name, such as `$#X`, `${(P)X}` or a `$X` inside single quotes, is not followed.
    if (left || new RegExp(`\\$[^\\s\\w]*\\{?[^\\s\\w}]*${name}(?![A-Za-z0-9_])`).test(rest)) continue;
    // The value stays as a word of `:`, so a value that names a secret still asks, as the assignment did.
    out = `${out.slice(0, from)}: ${value}${rest}`;
  }
  // A value can complete a word, as in `Y=re; ${Y}ad X`. Then nothing is filled in.
  return MOVES_VARIABLES.test(out) || HIDES_NAMES.test(out) ? text : out;
}

/** Why a shell command needs the owner, if it does. */
export function shell(text: string, where: Where): string | undefined {
  const commands = parse(fillIn(text));
  if (!commands) return 'could not be read with certainty';
  // `cd` in one command moves the folder for the commands after it.
  const moving = { ...where };
  const reasons = commands.map(words => command(words, moving)).filter(reason => reason !== undefined);
  // The one that matters most comes first, so `rm a; git push` is seen as a push.
  return reasons.find(reason => OWNER.test(reason)) ?? reasons.find(reason => LOCKED.includes(reason)) ?? reasons[0];
}

/**
 * What the owner is asked about even where Claude Code's auto mode reviews the rest: publishing, and the
 * factory's own keys, files and rules. Auto mode sees a push to the project's own repository as normal.
 */
const OWNER =
  /(^|, which |, and so maybe )(pushes |changes something on GitHub|reads or changes the GitHub login|publishes |reads the factory's|changes the factory's|changes the rules Claude Code works under)|whose name says it ships/;
const SENDS = /^(pushes to a remote|changes something on GitHub|reads or changes the GitHub login)/;
/** What auto mode cannot know: a locked agent can leave a trap in its folder. There is a safe way, so nobody is asked. */
const LOCKED = [GIT_IN_SANDBOX, IN_SANDBOX, THROUGH_LINKS, FROM_SANDBOX, IN_MAIN];
const SAFE_WAY =
  'Not run, and nobody was asked. To use work from a locked agent\'s folder, first bring its branch into the project with `git fetch <that folder> <branch>:<branch>` as a command of its own, with the path written out and no options, then work with the branch there. Reading single files in that folder with Read, cat or grep also works.';
/** Shows that a command may publish, for one that this file cannot read with certainty, such as a script on the command line. */
const MAY_PUBLISH =
  /\bgit\b[\s\S]*(?<!--)\b(push|send-pack)\b(?!\s*\()|\bgh\b(['", \t]+(-R|--repo)['",= \t]+[^\s'",]+)?['", \t]+(pr|release|repo|issue|workflow|run|secret|variable|gist)\b(?!['", \t]+(view|list|status|diff|checks|watch|download|checkout)\b)|\bgh\b['", \t]+auth\b(?!['", \t]+status\b)|\bgh\b['", \t]+api\b[\s\S]*(graphql|(?<![\w-])(-[XfF]|--(method|field|raw-field|input)))|\b(npm|pnpm|yarn|bun|cargo|twine|uv|poetry|gem)\b[\s\S]*\bpublish\b|\b(api|uploads)\.github\.com\b/;
/** Programs that cannot start another one. What they do is known, so a word in the text around them says nothing. */
const KNOWN = /^(gh|rm|rmdir|unlink|cp|mv|mkdir|touch|ln|chmod|tee|sort|uniq|kill|pkill|export|set)$/;
/**
 * Whether a shell command that has some other risk may publish as well. Only a command that this file cannot see
 * into is judged by words, and then by all the text, since a value set elsewhere can be what it runs.
 */
function mayPublish(text: string, where: Where) {
  const commands = parse(fillIn(text));
  if (!commands) return MAY_PUBLISH.test(text);
  const moving = { ...where };
  return commands.some(words => {
    const reason = command(words, moving);
    const from = words.findIndex(word => word !== '|' && !KEYWORDS.test(word));
    const [first = '', ...args] = words.slice(Math.max(from, 0));
    const name = basename(first);
    // A script without a risk of its own can still be one that this same text wrote.
    if (!reason) return (SHELLS.test(name) || INTERPRETERS.test(name) || first.includes('/')) && MAY_PUBLISH.test(text);
    if (reason !== STEERS && !/^[A-Za-z_]\w*=/.test(first)) {
      const scripts = name === 'sed' ? sedScripts(args) : [];
      if (scripts.length && scripts.every(index => onlyShows(args[index]!))) return false;
      const verb = args.find((arg, index) => !arg.startsWith('-') && !/^(-[Cc]|--(git-dir|work-tree|config-env|namespace))$/.test(args[index - 1] ?? ''));
      if (name === 'git' && !/[$`]/.test(verb ?? '')) return /(^|[\s=!'"])(push|send-pack)(?![\w-])/.test(args.join(' '));
      if (KNOWN.test(name) || PLAIN.test(name) || (READERS.test(name) && name !== 'fd')) return reason === RG_RUNS && MAY_PUBLISH.test(text);
    }
    return MAY_PUBLISH.test(text);
  });
}
/** The same for a tool of a connected account, by its name. */
const TOOL_PUBLISHES = /push|merge|pull_?request|publish|release|deploy|create_or_update_file/i;

/**
 * The same question where auto mode reviews every call: ask the owner, block with advice, or leave it to
 * auto mode (nothing).
 */
export function autoRisk(tool: string, input: Record<string, unknown> | undefined, where: Where): { ask: string } | { advice: string } | undefined {
  const reason = risk(tool, input, { ...where, auto: true });
  if (!reason) return undefined;
  if (OWNER.test(reason)) return { ask: reason };
  if (reason === IN_MAIN) return { advice: `It ${reason}. Not run, and nobody was asked. Do the same in ${where.folders.join(' or ')}.` };
  if (LOCKED.includes(reason)) return { advice: `It ${reason}. ${SAFE_WAY}` };
  if (tool.startsWith('mcp__') && TOOL_PUBLISHES.test(tool.split('__').slice(2).join('_'))) return { ask: `${reason}, and may publish something` };
  return typeof input?.command === 'string' && mayPublish(input.command, { ...where, auto: true }) ? { ask: `${reason}, and may publish something` } : undefined;
}

/** Why auto mode blocked a call, in a few words that cannot be mistaken for another part of the question. */
export function blockedReason(why: unknown): string {
  const [, rule = '', rest = ''] = /^\s*(?:\[([^\]]*)\])?\s*([\s\S]*)$/.exec(typeof why === 'string' ? why : '') ?? [];
  const text = /^no rule/i.test(rule) || !(rule + rest).trim() ? 'it gave no reason' : `${rule}${rule && rest ? ': ' : ''}${rest}`;
  return `was blocked by auto mode (${visible(text).replace(/[➜“”()]/g, '').replace(/\s+/g, ' ').slice(0, 220).trim()})`;
}

/** Why this tool call needs the owner, if it does. */
export function risk(tool: string, input: Record<string, unknown> | undefined, where: Where): string | undefined {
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
