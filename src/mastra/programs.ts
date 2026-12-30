/**
 * What a program that stands on the command line or in a here-document writes: `python3 -c "open('a.txt', 'w')"`. This is a look at its text, for
 * Python, JavaScript, Perl, Ruby and PHP. It follows no values, apart from a name that is only ever given a text written out.
 */
export interface Writes {
  /** The files it writes or removes, as far as they are written out. */
  places: string[];
  /** It writes a file whose place is not written out, such as `open(sys.argv[1], 'w')`. Then `named` can be the place. */
  unknown: boolean;
  /** Every text in it. */
  named: string[];
  /** Commands that it gives to a shell. */
  commands: string[];
}

/** A text of its own, without parts that are filled in. */
const TEXT = /^([rbuf]{0,2})(['"`])((?:\\.|(?!\2)[^\\])*)\2$/i;
const TEXTS = /(['"`])((?:\\.|(?!\1)[^\\\n]){1,300})\1/g;
/** What only gives a place back in another form. */
const SAME_PLACE = /^(?:os\.path\.(?:expanduser|abspath|realpath)|(?:pathlib\.)?(?:Pure)?Path|path\.resolve|new URL)\s*\(([^]*)\)$/;
const TIDIED = /\.(?:expanduser|resolve|absolute|as_posix)\(\)$/;
/** The place that an expression stands for, when it is written out. */
function writtenOut(expression: string): string | undefined {
  let left = expression.trim();
  for (let step = 0; step < 6; step++) {
    const text = TEXT.exec(left);
    if (text) return (/f/i.test(text[1]!) && text[3]!.includes('{')) || /\$[{\w]|#\{/.test(text[3]!) ? undefined : text[3];
    const inner = SAME_PLACE.exec(left)?.[1] ?? left.replace(TIDIED, '');
    if (inner === left) return undefined;
    left = inner.trim();
  }
  return undefined;
}

/** The parts between the commas from `at` on, up to the bracket or the `;` that ends them. */
function parts(text: string, at: number): string[] {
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
    } else if (!depth && sign === ';') break;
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
  /\b(?:(?:write|append)File(?:Sync)?|createWriteStream|output(?:File|Json)(?:Sync)?|writeJson(?:Sync)?|(?:unlink|rm|rmdir|truncate|chmod)Sync|file_put_contents|(?:os|fs|fsp|fsPromises|promises|Deno)\.(?:remove|removedirs|unlink|rm|rmdir|truncate|chmod)|shutil\.rmtree|Bun\.write|Deno\.write\w*|(?:File|IO)\.(?:write|binwrite|delete|unlink|truncate)|FileUtils\.(?:rm\w*|touch))\s{0,9}[( ]/g;
/** `unlink` as a word of its own, in Perl and PHP. */
const UNLINK = /(?<![\w.>])unlink\s{0,9}(?=[("'$])\(?/g;
/** These write the file that they are given second. Some also take the first one away. */
const SECOND = /\b(?:(?:copyFile|cp|rename|symlink|link)(?:Sync)?|os\.(?:rename|replace|symlink|link)|shutil\.(?:copy\w*|move)|(?:File|FileUtils)\.(?:rename|cp\w*|mv|ln\w*|symlink|copy)|(?<![\w.])copy)\s{0,9}[( ]/g;
const TAKES_FIRST = /rename|replace|move|mv/;
/** These write the file that they are called on. */
const METHOD = /\.(?:write_text|write_bytes|touch|unlink|symlink_to|hardlink_to|rename|chmod)\s{0,9}\(/g;
/** These start another program. */
const STARTS = /\b(?:os\.(?:system|popen)|subprocess\.\w+|exec(?:File)?Sync|execFile|spawn(?:Sync)?|child_process(?:['"]\))?\.exec|(?<![\w.])(?:exec|system|shell_exec|passthru))\s{0,9}[( ]/g;

/** The program without what stands in texts of several lines, such as the new code that it puts into a file. */
function withoutBlocks(program: string): string {
  let kept = '', at = 0;
  for (;;) {
    const from = program.slice(at).search(/'''|"""/) + at;
    if (from < at) return kept + program.slice(at);
    const sign = program.slice(from, from + 3), to = program.indexOf(sign, from + 3);
    if (to < 0) return kept + program.slice(at);
    const block = program.slice(from, to + 3);
    kept += program.slice(at, from) + (block.includes('\n') ? sign + sign : block);
    at = to + 3;
  }
}
/** What `program` writes. `spent` is called now and then, and may throw when the time is over. */
export function writes(program: string, spent: () => void = () => {}): Writes {
  program = withoutBlocks(program);
  const found: Writes = { places: [], unknown: false, named: [...program.matchAll(TEXTS)].map(one => one[2]!), commands: [] };
  const names = new Map<string, string[] | undefined>();
  /** The texts that a name is given, when it is given nothing else. */
  const given = (name: string) => {
    if (!names.has(name)) {
      const all = [...program.matchAll(new RegExp(`(?<![\\w.$@])${name.replace(/\$/g, '\\$')}\\s*=(?![=>])\\s*`, 'g'))].slice(0, 50).map(one => writtenOut(/^[^\n;]*/.exec(parts(program, one.index + one[0].length)[0] ?? '')![0]));
      names.set(name, all.length && all.every(one => one !== undefined) ? (all as string[]) : undefined);
    }
    return names.get(name);
  };
  const place = (expression = '') => {
    const known = writtenOut(expression), all = known !== undefined ? [known] : /^[$@]?[A-Za-z_]\w*$/.test(expression) ? given(expression) : undefined;
    if (all) found.places.push(...all);
    else found.unknown = true;
  };
  const each = (pattern: RegExp, use: (at: number, from: number, one: RegExpMatchArray) => void) => {
    for (const one of program.matchAll(pattern)) {
      spent();
      use(one.index!, one.index! + one[0].length, one);
    }
  };
  each(OPENS, (at, from, one) => {
    const [first = '', second = '', third] = parts(program, from), sign = /^(['"])\s*\+?[<>]{1,2}[^'"]*\1$/.exec(second) && /^['"]\s*(?:\+<|\+?>{1,2})\s*([^'"]*)/.exec(second);
    if (one[1] && MODE.test(first)) place(owner(program.slice(Math.max(0, at - 200), at)));
    else if (sign) place(sign[1] ? `'${sign[1].replace(/:.*/, '') || sign[1]}'` : third);
    else if (parts(program, from).slice(1).some(part => MODE.test(part))) place(first);
  });
  for (const pattern of [FIRST, UNLINK]) each(pattern, (_, from) => place(parts(program, from)[0]));
  each(SECOND, (_, from, one) => {
    const [first, second] = parts(program, from);
    // With one part it is a method, as in `path.rename(other)`, or no change of a file.
    if (second === undefined) return;
    place(second);
    if (TAKES_FIRST.test(one[0])) place(first);
  });
  each(METHOD, (at, from) => {
    const on = owner(program.slice(Math.max(0, at - 200), at));
    // `os.rename(a, b)` and its kind are read above.
    if (/^(os|fs|fsp|fsPromises|promises|Deno|File|FileUtils|IO)$/.test(on)) return;
    place(on);
    if (program.startsWith('.rename', at)) place(parts(program, from)[0]);
  });
  each(STARTS, (_, from) => {
    const [first = '', second = ''] = parts(program, from), whole = writtenOut(first), list = /^\[/.test(first) ? first : /^\[/.test(second) ? second : '';
    const words = list ? parts(list, 1).map(writtenOut) : [];
    if (whole !== undefined && !list) found.commands.push(whole);
    else if (list) found.commands.push([...(whole === undefined ? [] : [whole]), ...words.map(word => word ?? '$X')].map(word => (word === '$X' ? word : `'${word.replaceAll("'", '')}'`)).join(' '));
  });
  return found;
}

/** The lines of the here-documents in a command. */
export function hereDocuments(text: string): string[] {
  const found: string[] = [], lines = text.split('\n');
  for (let at = 0; at < lines.length; at++) {
    for (const one of lines[at]!.matchAll(/(?<!<)<<(-?)\s*(?:'([^']+)'|"([^"]+)"|\\?([\w.-]+))/g)) {
      const end = one[2] ?? one[3] ?? one[4]!, from = at + 1;
      let to = from;
      while (to < lines.length && (one[1] ? lines[to]!.replace(/^\t+/, '') : lines[to]) !== end) to++;
      found.push(lines.slice(from, to).join('\n'));
      at = to;
    }
  }
  return found;
}
