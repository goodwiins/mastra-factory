/**
 * What a program writes: `python3 -c "open('a.txt', 'w')"`, or one in a file of its own. This is a look at its text, for Python, JavaScript, Perl,
 * Ruby and PHP. A place is known when it is written out, or when it is a name that is only ever given such texts. For any other `leading` tells
 * which texts lead to it.
 */
export interface Writes {
  /** The files it writes or removes, as far as they are written out. */
  places: string[];
  /** It writes a file whose place is not written out, such as `open(sys.argv[1], 'w')`. Then `named` can be the place. */
  unknown: boolean;
  /** Every text in it, without those of several lines, such as new code that it puts into a file. */
  named: string[];
  /** Commands that it gives to a shell. */
  commands: string[];
  /** The texts that lead to a place that is not written out, by the names, the loops and the calls in between. */
  leading: () => string[];
}

/** A text of its own, without parts that are filled in. */
const TEXT = /^([rbuf]{0,2})(['"`])((?:\\.|(?!\2)[^\\])*)\2$/i;
const TEXTS = /(['"`])((?:\\.|(?!\1)[^\\\n]){0,300})\1/g;
/** The texts in a program. An empty one is found as well, since the next one would be read wrong otherwise, and left out. */
const textsIn = (program: string) => [...program.matchAll(TEXTS)].map(one => one[2]!).filter(Boolean);
/** What only gives a place back in another form. */
const SAME_PLACE = /^(?:os\.path\.(?:expanduser|abspath|realpath)|(?:pathlib\.)?(?:Pure)?Path|path\.resolve|new URL)\s*\(([^]*)\)$/;
const TIDIED = /\.(?:expanduser|resolve|absolute|as_posix)\(\)$/;
/** The place that an expression stands for, when it is written out. */
function writtenOut(expression: string): string | undefined {
  let left = expression.trim();
  for (let step = 0; step < 6; step++) {
    const text = TEXT.exec(left);
    if (text) return (/f/i.test(text[1]!) && text[3]!.includes('{')) || /\$[{\w]|#\{/.test(text[3]!) ? undefined : /r/i.test(text[1]!) ? text[3] : text[3]!.replace(/\\(['"`\\])/g, '$1');
    const inner = SAME_PLACE.exec(left)?.[1] ?? left.replace(TIDIED, '');
    if (inner === left) return undefined;
    left = inner.trim();
  }
  return undefined;
}

/** The parts between the commas from `at` on, up to the bracket or the `;` that ends them, or with `line` up to the end of the line. */
function parts(text: string, at: number, line = false): string[] {
  const found: string[] = [], end = Math.min(text.length, at + 800);
  let depth = 0, from = at, i = at;
  for (; i < end; i++) {
    const sign = text[i]!;
    if (sign === '\\') i++;
    else if (sign === "'" || sign === '"' || sign === '`') {
      const long = text.startsWith(sign.repeat(3), i) ? sign.repeat(3) : sign;
      for (i += long.length; i < end && !text.startsWith(long, i); i++) if (text[i] === '\\') i++;
      i += long.length - 1;
    } else if ('([{'.includes(sign)) depth++;
    else if (')]}'.includes(sign)) {
      if (!depth) break;
      depth--;
    } else if (!depth && (sign === ';' || (line && sign === '\n'))) break;
    else if (!depth && sign === ',') {
      found.push(text.slice(from, i).trim());
      from = i + 1;
    }
  }
  const last = text.slice(from, Math.min(i, end)).trim();
  if (last) found.push(last);
  return found;
}
/** What a method is called on, by the text in front of its dot: a name, a call, or a bracket. */
function owner(before: string): string {
  let at = before.length, depth = 0;
  while (at > 0) {
    const sign = before[at - 1]!;
    if (sign === ')') depth++;
    else if (sign === '(') {
      if (!depth) break;
      depth--;
    } else if (!depth && !/[\w.$]/.test(sign)) break;
    at--;
  }
  return before.slice(at);
}

const OPENS = /(\.?)\b(?:f?open|openSync|ZipFile)(?:\s{0,9}\(|[ \t]{1,9}(?=my\s|\$?\w{1,99}\s{0,9},))/g;
/** How a file is opened, when that can write it: `'w'`, `mode='a'`, `'r+'`, and `'>'` in Perl. */
const MODE = /^(?:(?:mode|flags)\s*[=:]\s*)?(['"])(?=[^'"]*[wax+])[rwaxbtU+]{1,4}(?::\w*)?\1$/;
/** These write or remove the file that they are given first. */
const FIRST =
  /\b(?:(?:write|append)File(?:Sync)?|createWriteStream|output(?:File|Json)(?:Sync)?|writeJson(?:Sync)?|(?:unlink|rm|rmdir|truncate|chmod)Sync|file_put_contents|(?:os|fs|fsp|fsPromises|promises|Deno)\.(?:remove|removedirs|unlink|rm|rmdir|truncate|chmod)(?:Sync)?|shutil\.rmtree|Bun\.write|Deno\.write\w*|(?:File|IO)\.(?:write|binwrite|delete|unlink|truncate)|FileUtils\.(?:rm\w*|touch))\s{0,9}[( ]/g;
/** `unlink` as a word of its own, in Perl and PHP. */
const UNLINK = /(?<![\w.>])unlink\s{0,9}(?=[("'$])\(?/g;
/** These write the file that they are given second. Some also take the first one away. */
const SECOND = /\b(?:(?:copyFile|cp|rename|symlink|link)(?:Sync)?|os\.(?:rename|replace|symlink|link)|shutil\.(?:copy\w*|move)|(?:File|FileUtils)\.(?:rename|cp\w*|mv|ln\w*|symlink|copy)|(?<![\w.$])(copy|move))\s{0,9}[( ]/g;
const TAKES_FIRST = /rename|replace|move|mv/;
/** These write the file that they are called on. */
const METHOD = /\.(?:write_text|write_bytes|touch|unlink|symlink_to|hardlink_to|rename|chmod)\s{0,9}\(/g;
/** The same as a word of its own, when the program imports the module for files, and as a method of that module. */
const IMPORTED = /(?<![\w.$])(rm|rmdir|truncate|chmod)\s{0,9}\(/g;
const IMPORTS = /['"](?:node:)?fs(?:\/promises)?['"]/;
const OF_MODULE = /\.(?:rm|rmdir|unlink|truncate|chmod)\s{0,9}\(/g;
const MODULE = /^require\(\s*['"](?:node:)?fs(?:\/promises)?['"]\s*\)(?:\.promises)?$/;
/** `Path('a').replace('b')` moves a file. With two parts it changes a text. */
const REPLACES = /\.replace\s{0,9}\(/g;
const IN_PLACE = /\bfileinput\.(?:input|FileInput)\s{0,9}\(/g;
/** These start another program. `.exec(` does so when the program names the module for that. */
const STARTS = /\b(?:os\.(?:system|popen)|subprocess\.\w+|exec(?:File)?Sync|execFile|spawn(?:Sync)?|(?<![\w.])(?:exec|system|shell_exec|passthru))\s{0,9}[( ]/g;
const EXEC = /\.exec\s{0,9}\(/g;

export type Language = 'python' | 'javascript' | 'php' | undefined;
/** The language of a program by the name of what runs it. For Perl and Ruby there is none. */
export const languageOf = (name: string): Language => (/^python/.test(name) ? 'python' : /^(node|nodejs|deno|bun|tsx|ts-node)$/.test(name) ? 'javascript' : name === 'php' ? 'php' : undefined);
/** Such a program can run a text as code, itself or by another program that it starts. A `re.compile` or a `model.eval` does not. */
const RUNS_TEXTS = /(?<![\w.])(?:exec|eval|compile)\s{0,9}\(|builtins|\b(?:timeit|(?:create_)?subprocess(?:_\w+)?|runpy|pty|popen|pexpect)\b|\bos\.(?:system|popen|exec|spawn|posix_spawn)|\bsys\.executable\b/;
/**
 * A Python program with spaces in place of its texts and comments, so that a call that only stands in one of them is not taken for code, and its
 * texts. Where the end of a text is not found on its line, its sign is taken for code. A program in another language stays as it is: there a
 * slash or a quote can start more than one thing, and a wrong guess would hide a call.
 */
function codeOf(program: string, language: Language): { code: string; named: string[] } {
  const whole = () => ({ code: program, named: textsIn(program) });
  if (language !== 'python') return whole();
  const kept: string[] = [], named: string[] = [];
  let from = 0, i = 0;
  const blank = (start: number, end: number) => {
    kept.push(program.slice(from, start), ' '.repeat(end - start));
    from = end;
  };
  while (i < program.length) {
    const sign = program[i]!;
    if (sign === '\\') i += 2;
    else if (sign === '#') {
      const end = program.indexOf('\n', i), stop = end < 0 ? program.length : end;
      blank(i, stop);
      i = stop;
    } else if (sign === "'" || sign === '"') {
      const long = program.startsWith(sign.repeat(3), i) ? sign.repeat(3) : sign;
      let end = i + long.length;
      while (end < program.length && !program.startsWith(long, end) && (long !== sign || program[end] !== '\n')) end += program[end] === '\\' ? 2 : 1;
      if (!program.startsWith(long, end)) i++;
      else {
        const text = program.slice(i + long.length, end);
        if (!text.includes('\n') && text && text.length <= 300) named.push(text);
        // What is filled into a text is code, and can hold the same quotes. So nothing is hidden up to the end of that line.
        const filled = text.includes('{') && /[ft]r?$/i.test(program.slice(Math.max(0, i - 2), i)), line = program.indexOf('\n', end);
        if (!filled) blank(i + long.length, end);
        i = !filled ? end + long.length : line < 0 ? program.length : line;
      }
    } else i++;
  }
  kept.push(program.slice(from));
  const code = kept.join('');
  return RUNS_TEXTS.test(code) ? whole() : { code, named };
}
/** The same function, which works out each answer once. */
function remembered<Answer>(work: (text: string) => Answer): (text: string) => Answer {
  const known = new Map<string, Answer>();
  return text => {
    if (!known.has(text)) known.set(text, work(text));
    return known.get(text)!;
  };
}
/** What `program` writes. `spent` is called now and then, and may throw when the time is over. */
export function writes(program: string, language: Language, spent: () => void = () => {}): Writes {
  const { code, named } = codeOf(program, language);
  const found: Writes = { places: [], unknown: false, named, commands: [], leading: () => leading() };
  /** Each place that is not written out, and where in the program it is written. */
  const unknown: [expression: string, at: number][] = [];
  const all = (pattern: string, most = 50) => [...code.matchAll(new RegExp(pattern, 'g'))].slice(0, most).map(one => ({ one, at: one.index, end: one.index + one[0].length }));
  /** Where a name comes from: what it is given, what a loop goes through, what a function of this name gives back, and the functions that take it. */
  const origin = remembered((name: string) => {
    spent();
    const line = (end: number) => parts(program, end, true).join(' '), word = `(?<!\\w)${name}(?!\\w)`;
    return {
      // Also `name=…` in a call, and `name: …` in an object.
      given: all(`(?<!\\w)${name}\\s{0,9}(?::\\s{0,9}[\\w.]{1,40}(?:\\[[^\\]\\n]{0,60}\\])?\\s{0,9})?(?:=(?![=>])\\s{0,99}|:[ \\t]{0,99}(?=\\S))`).map(({ at, end }) => ({ at, text: line(end) })),
      // And `with … as name`.
      loops: [
        ...all(`\\bas\\s{1,9}${word}`).map(({ at }) => ({ at, text: program.slice(Math.max(at - 800, program.lastIndexOf('\n', at) + 1), at) })),
        ...all(`\\bfor(?:each)?\\s{0,9}\\(?[^\\n;]{0,60}${word}[^\\n;]{0,60}?\\s(?:in|of)\\s{1,9}`).map(({ at, end }) => ({ at, text: line(end) })),
        ...all(`\\.(?:forEach|map|flatMap|each)\\s{0,9}\\(\\s{0,9}(?:async\\s{0,9})?\\(?\\s{0,9}${word}`).map(({ at }) => ({ at, text: program.slice(Math.max(at - 800, program.lastIndexOf('\n', at) + 1), at) })),
      ].sort((a, b) => a.at - b.at),
      returns: all(`(?:def|function|sub)\\s{1,9}${name}\\s{0,9}\\(`, 9).flatMap(({ at }) => {
        const body = program.slice(at, at + 800).split(/\n(?=[^\s})])/)[0]!;
        return [...body.matchAll(/\breturn\b/g)].slice(0, 9).map(one => ({ at, text: line(at + one.index + 6) }));
      }),
      // A class is made by its own name, so of one there is no name here.
      takers: all(`(?:(?:def|function|sub)\\s{1,9}(\\w{1,99})\\s{0,9}|(\\w{1,99})\\s{0,9}=\\s{0,9}(?:async\\s{0,9})?|\\bconstructor\\s{0,9})\\((?=[^()]{0,300}${word})`).map(({ one, at, end }) => {
        const made = one[1] ?? one[2], taken = parts(program, end).filter(part => !/^(self|cls)$/.test(part));
        return { at, made: made === '__init__' ? undefined : made, place: taken.findIndex(part => new RegExp(word).test(part)) };
      }),
    };
  });
  const calls = remembered((name: string) => all(`(?<!\\w)${name}\\s{0,9}\\(`).map(({ at, end }) => ({ at, given: parts(program, end) })));
  /** The texts and the names in an expression, without what a list or a test leaves out: `{ ignore: ['.claude/**'] }`, `!f.startsWith('.claude/')`. */
  const read = remembered((expression: string) => {
    const kept = expression.replace(/\b(?:exclude|ignore|skip)\w{0,20}\s{0,9}[:=]\s{0,9}\[[^\]]*\]|\.(?:startsWith|startswith|includes|endsWith|endswith)\(+[^()]*\)+|(['"])[^'"\n]*\1\s{1,9}(?:not\s{1,9})?in\b/gi, ' ');
    return {
      texts: textsIn(kept),
      names: [...new Set([...kept.replace(/\b[rbuft]{1,2}(?=['"`])/gi, '').replace(TEXTS, text => ` ${text.match(/\{[^{}]*\}/g)?.join(' ') ?? ''} `).matchAll(/[A-Za-z_]\w*/g)].map(one => one[0]))].filter(name => !/^(?:skip|ignore|exclude)/i.test(name)),
      temporary: /\bmkd?s?temp|\btmp_?(?:dir|path)|\btempfile\b|TemporaryDirectory/i.test(kept),
    };
  });
  /** The texts that lead to one place. There are none when it is in a temporary folder. */
  const follow = (place: [string, number]) => {
    const texts: string[] = [], seen = new Set<string>(), open = [place];
    for (const [expression, at] of open) {
      const found = read(expression);
      if (found.temporary) return [];
      texts.push(...found.texts);
      for (const name of found.names) {
        if (seen.size > 80 || seen.has(name)) continue;
        seen.add(name);
        spent();
        // Several functions and loops can have the same name. The last one in front of the place is the one around it.
        const { given, loops, returns, takers } = origin(name), before = <One extends { at: number }>(them: One[]) => them.filter(one => one.at <= at).slice(-1);
        // `[p.unlink() for p in found]` has its loop behind the place.
        const behind = loops.filter(one => one.at > at && one.at < at + 800 && !program.slice(at, one.at).includes('\n')).slice(0, 1);
        for (const one of [...given, ...returns, ...before(loops), ...behind]) open.push([one.text, one.at]);
        for (const { made, place } of before(takers)) {
          if (!made) texts.push(...named);
          else for (const call of calls(made)) open.push([call.given[place] ?? '', call.at]);
        }
      }
    }
    return texts;
  };
  const leading = () => (unknown.length > 400 ? named : [...new Set(unknown.flatMap(follow))]);
  const names = new Map<string, { all?: string[]; sets: number[]; others: { at: number; end: number }[] }>();
  /** Where the function, the loop or the line at this place is over: at the next line that starts no further right, brackets and comments aside. */
  const over = (at: number) => {
    spent();
    const deep = /^[ \t]*/.exec(code.slice(code.lastIndexOf('\n', at) + 1, at + 1))![0].length, next = new RegExp(`\\n[ \\t]{0,${deep}}[^\\s{}()[\\]#/*]`, 'g');
    next.lastIndex = at;
    return next.test(code) ? next.lastIndex - 1 : Infinity;
  };
  /** The texts that a name is given, when it is given nothing else. */
  const given = (name: string) => {
    if (!names.has(name)) {
      const all = [...code.matchAll(new RegExp(`(?<![\\w.$@])${name.replace(/\$/g, '\\$')}\\s*=(?![=>])\\s*`, 'g'))].slice(0, 50).map(one => writtenOut(/^[^\n;]*/.exec(parts(program, one.index + one[0].length)[0] ?? '')![0]));
      // A loop, a `with`, a function or `+=` can bind it as well.
      const { loops, takers } = origin(name.replace(/^[$@]/, '')), word = name.replace(/\$/g, '\\$'), places = (pattern: string) => [...code.matchAll(new RegExp(pattern, 'g'))].map(one => one.index);
      names.set(name, {
        all: all.length && all.every(one => one !== undefined) ? (all as string[]) : undefined,
        sets: places(`(?<![\\w.$@])${word}\\s*=(?![=>])`),
        others: [...[...loops, ...takers].map(one => one.at), ...places(`(?<![\\w.])${word}\\s{0,9}(?:[-+*/|&?.:%]{1,2}|\\*\\*|<<|>>)=`)].map(at => ({ at, end: over(at) })),
      });
    }
    // When the last text it was given in front of this place does not stand behind the end of what binds it, its value is not known here.
    spent();
    const { all, sets, others } = names.get(name)!, last = sets.filter(one => one <= now).at(-1) ?? -1;
    return others.some(one => one.at <= now && one.end > last) ? undefined : all;
  };
  const place = (expression = '') => {
    const known = writtenOut(expression), all = known !== undefined ? [known] : /^[$@]?[A-Za-z_]\w*$/.test(expression) ? given(expression) : undefined;
    if (all) found.places.push(...all);
    else {
      found.unknown = true;
      unknown.push([expression, now]);
    }
  };
  let now = 0;
  const each = (pattern: RegExp, use: (at: number, from: number, one: RegExpMatchArray) => void) => {
    for (const one of code.matchAll(pattern)) {
      spent();
      now = one.index!;
      use(one.index!, one.index! + one[0].length, one);
    }
  };
  /** Whether the program has a function of its own with this name. */
  const owned = new Map<string, boolean>();
  const own = (name = '') => {
    if (name && !owned.has(name)) owned.set(name, new RegExp(`(?:function|def|sub)\\s{1,9}${name}\\b|(?<![\\w.$])${name}\\s{0,9}=\\s{0,9}(?:async\\s{1,9})?(?:function\\b|lambda\\b|\\w{1,99}\\s{0,9}=>|\\([^()\\n]{0,200}\\)\\s{0,9}=>)|\\n[ \\t]{0,40}(?:async\\s{1,9})?${name}\\s{0,9}\\([^()\\n]{0,200}\\)\\s{0,9}\\{`).test(code));
    return !!owned.get(name);
  };
  each(OPENS, (at, from, one) => {
    const [first = '', second = '', third] = parts(program, from), sign = /^(['"])\s*\+?[<>]{1,2}[^'"]*\1$/.exec(second) && /^['"]\s*(?:\+<|\+?>{1,2})\s*([^'"]*)/.exec(second);
    if (one[1] && MODE.test(first)) place(owner(program.slice(Math.max(0, at - 200), at)));
    else if (sign) place(sign[1] ? `'${sign[1].replace(/:.*/, '') || sign[1]}'` : third);
    else if (parts(program, from).slice(1).some(part => MODE.test(part))) place(first);
  });
  for (const pattern of [FIRST, UNLINK, ...(IMPORTS.test(program) ? [IMPORTED] : [])]) each(pattern, (_, from, one) => pattern === IMPORTED && own(one[1]) || place(parts(program, from)[0]));
  each(SECOND, (_, from, one) => {
    const [first, second] = parts(program, from);
    // With one part it is a method, as in `path.rename(other)`, or no change of a file.
    if (second === undefined || (one[1] && own(one[1]))) return;
    place(second);
    if (TAKES_FIRST.test(one[0])) place(first);
  });
  each(METHOD, (at, from) => {
    const on = owner(program.slice(Math.max(0, at - 200), at));
    // `os.rename(a, b)` and its kind are read above.
    if (/^(os|fs|fsp|fsPromises|promises|Deno|File|FileUtils|IO)$/.test(on) || MODULE.test(on)) return;
    place(on);
    if (program.startsWith('.rename', at)) place(parts(program, from)[0]);
  });
  each(OF_MODULE, (at, from) => {
    if (MODULE.test(owner(program.slice(Math.max(0, at - 200), at)))) place(parts(program, from)[0]);
  });
  if (language === 'python') each(REPLACES, (at, from) => {
    const [first = '{', second] = parts(program, from);
    // `now.replace(tzinfo=None)`, `text.replace(*pair)`, and a first part that is too long for a path.
    const to = first.replace(/^target\s*=\s*/, '');
    if (second !== undefined || first.length > 400 || /^[{*]|^\w+\s*=(?!=)/.test(to)) return;
    place(owner(program.slice(Math.max(0, at - 200), at)));
    place(to);
  });
  each(IN_PLACE, (_, from) => {
    const [first, ...rest] = parts(program, from);
    if (rest.some(part => /^inplace\s*=\s*(True|1)$/.test(part))) place(first);
  });
  for (const pattern of [STARTS, ...(program.includes('child_process') ? [EXEC] : [])]) each(pattern, (_, from) => {
    const [first = '', second = ''] = parts(program, from), whole = writtenOut(first), list = /^\[/.test(first) ? first : /^\[/.test(second) ? second : '';
    const words = list ? parts(list, 1).map(part => writtenOut(part) ?? (part === 'sys.executable' ? 'python3' : part === 'process.execPath' ? 'node' : undefined) ?? (/^[$@]?[A-Za-z_]\w*$/.test(part) ? given(part)?.[0] : undefined)) : [];
    if (whole !== undefined && !list) found.commands.push(whole);
    else if (list) found.commands.push([...(whole === undefined ? [] : [whole]), ...words.map(word => word ?? '$X')].map(word => (word === '$X' ? word : `'${word.replaceAll("'", `'\\''`)}'`)).join(' '));
  });
  return found;
}

/** Whether `text` is a part of a longer path in the program, as in `join(home, '.claude', name)` or `home / '.claude'`, and no word in a list. */
export function joined(program: string, text: string): boolean {
  for (let at = program.indexOf(text); at >= 0; at = program.indexOf(text, at + 1)) {
    if (/(?:join|joinpath|resolve|expand_path|Path)\s{0,9}\((?:[^()]|\([^()]*\))*['"`]$|\/\s*['"]$/.test(program.slice(Math.max(0, at - 200), at)) || /^['"]\s*\//.test(program.slice(at + text.length, at + text.length + 9))) return true;
  }
  return false;
}

/** A here-document in a command: its lines, and what stands in front of it and behind it on the line that starts it. */
export interface HereDocument {
  before: string;
  after: string;
  program: string;
}
export function hereDocuments(text: string): HereDocument[] {
  const found: HereDocument[] = [], lines = text.split('\n');
  for (let at = 0; at < lines.length; at++) {
    const line = lines[at]!;
    for (const one of line.matchAll(/(?<!<)<<(-?)\s*(?:'([^']+)'|"([^"]+)"|\\?([\w.-]+))/g)) {
      const end = one[2] ?? one[3] ?? one[4]!, from = at + 1;
      let to = from;
      while (to < lines.length && (one[1] ? lines[to]!.replace(/^\t+/, '') : lines[to]) !== end) to++;
      const behind = one.index + one[0].length;
      found.push({ before: line.slice(Math.max(0, one.index - 400), one.index), after: line.slice(behind, behind + 400), program: lines.slice(from, to).join('\n') });
      at = to;
    }
  }
  return found;
}
