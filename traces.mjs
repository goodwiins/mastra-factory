/**
 * Lists the newest traces: which agents ran, how long, and how it ended.
 *
 * Usage: node traces.mjs [data folder]            the newest 10
 *        node traces.mjs [data folder] 30         the newest 30
 *        node traces.mjs [data folder] 5d459764   the steps of one trace. The start of its name is enough
 *
 * It only reads, also while the factory runs: it opens a copy of the trace file and removes the copy at the end.
 * It never prints what was said in a chat, only names, times and sizes.
 * With the `-my-mac` models the tools that Claude Code uses by itself are not in the trace file. The steps
 * of one trace show them from Claude Code's own logs under ~/.claude/projects (see `claude-log.mjs`).
 */
import { constants, copyFileSync, existsSync, mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';

import { claudeTools, place } from './claude-log.mjs';

const root = import.meta.dirname;
let data = join(root, '.data');
let newest = 10;
let wanted;
for (const word of process.argv.slice(2)) {
  if (/^[0-9]{1,4}$/.test(word)) newest = Math.max(1, Number(word));
  else if (/^[0-9a-f]{6,32}$/.test(word)) wanted = word;
  else data = word;
}

const stop = (text, code = 1) => {
  console.error(text);
  process.exit(code);
};
const file = join(data, 'home', 'Library', 'Application Support', 'mastracode', 'observability.duckdb');
if (!existsSync(data)) stop(`${data} is not a data folder of the factory.`);
if (!existsSync(file)) stop(`There is no trace file: ${file}\nIt is made when the factory starts with "localTracing": true in settings.json beside it.`);

/** DuckDB comes with Mastra. It is not a package of this folder itself, so it is found the way Mastra finds it. */
function duckdb() {
  try {
    let at = join(root, 'node_modules', '@mastra', 'factory');
    for (const next of ['code-sdk', 'duckdb']) at = join(realpathSync(at), '..', next);
    return createRequire(join(realpathSync(at), 'package.json'))('@duckdb/node-api');
  } catch (error) {
    return stop(`DuckDB was not found in node_modules. Run pnpm install, or see whether a new Mastra version moved it.\n${error.message}`);
  }
}
const { DuckDBInstance } = duckdb();

process.umask(0o077);
const copy = mkdtempSync(join(data, '.traces.'));
process.on('exit', () => rmSync(copy, { recursive: true, force: true }));
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => process.exit(1));

const state = () => [file, `${file}.wal`].map(path => statSync(path, { throwIfNoEntry: false })).map(at => (at ? `${at.ino} ${at.size} ${at.mtimeMs}` : '')).join();

/** The server can write between the copies of the two files. They then do not fit together, so it tries again. */
async function open() {
  let problem;
  for (let attempt = 0; attempt < 10; attempt++) {
    if (attempt) await wait(300);
    const before = state();
    const target = join(copy, `${attempt}.duckdb`);
    try {
      copyFileSync(file, target, constants.COPYFILE_FICLONE);
      if (existsSync(`${file}.wal`)) copyFileSync(`${file}.wal`, `${target}.wal`, constants.COPYFILE_FICLONE);
      if (state() !== before) throw new Error('The server was writing to it.');
      return await (await DuckDBInstance.create(target)).connect();
    } catch (error) {
      problem = error;
    }
  }
  return stop(`The trace file could not be read. Try again in a moment.\n${problem.message}`);
}
const database = await open();
const ask = async sql => (await database.runAndReadAll(sql)).getRowObjectsJson();

const { size } = statSync(file);
const megabytes = Math.ceil((size + (statSync(`${file}.wal`, { throwIfNoEntry: false })?.size ?? 0)) / 1e6);
const tables = await ask("select 1 from information_schema.tables where table_name = 'span_events'");
const traces = tables.length ? await ask(`
  select traceId, epoch_ms(min(timestamp))::double as started from span_events
  ${wanted ? `where starts_with(traceId, '${wanted}')` : ''} group by 1 order by 2 desc limit ${wanted ? 2 : newest}`) : [];
if (!traces.length) stop(wanted ? `There is no trace that starts with ${wanted}.` : 'There are no traces yet. The first agent that runs makes one.', wanted ? 1 : 0);
if (wanted && traces.length > 1) stop(`More than one trace starts with ${wanted}. Give more of its name.`);

// The server writes a step more than once: when it starts, when it learns more about it, and when it ends.
const steps = await ask(`
  select traceId, spanId as id, max(parentSpanId) as parent, max(name) as name, max(spanType) as type,
    epoch_ms(min(timestamp))::double as started, epoch_ms(max(timestamp))::double as seen,
    bool_or(eventType = 'end' or coalesce(isEvent, false)) as ended,
    bool_or(error is not null) as failed, max(outcome) filter (where eventType = 'end') as outcome,
    max(resumedFromSpanId) as resumed, max(model) as model, max(threadId) as thread,
    max(json_extract_string(requestContext, '$.controller.state.projectName')) as project,
    max(try_cast(json_extract_string(attributes, '$.usage.inputTokens') as double)) as input,
    max(try_cast(json_extract_string(attributes, '$.usage.outputTokens') as double)) as output
  from span_events where traceId in (${traces.map(trace => `'${trace.traceId}'`).join()})
  group by 1, 2 order by started`);

const time = ms => new Date(ms).toLocaleString('en-GB', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit' }).replace(',', '');
function took(ms) {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  return seconds < 3600 ? `${Math.floor(seconds / 60)}m ${seconds % 60}s` : `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`;
}
const count = n => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n));
const result = step => (!step.ended ? 'not ended' : step.outcome === 'suspend' ? 'paused' : !step.outcome || step.outcome === 'success' ? 'done' : step.outcome);

function summary({ traceId, started }) {
  const own = steps.filter(step => step.traceId === traceId);
  // A run that paused and went on is one trace. The last part says how it ended.
  const last = own.filter(step => step.type === 'agent_run' && (!step.parent || step.resumed)).at(-1) ?? own[0];
  const errors = own.filter(step => step.failed).length;
  const answers = own.filter(step => step.type === 'model_generation' && step.input !== null);
  const sum = key => count(answers.reduce((total, step) => total + step[key], 0));
  return {
    Started: time(started),
    // Nothing is written while an agent only thinks, so the time so far is not known.
    Took: last.ended ? took(Math.max(...own.map(step => step.seen)) - started) : '-',
    Result: `${result(last)}${errors ? `, ${errors} failed` : ''}`,
    Steps: String(own.length),
    'Tokens in/out': answers.length ? `${sum('input')} / ${sum('output')}` : '-',
    Model: last.model ?? '-',
    Project: own.find(step => step.project)?.project ?? '-',
    Trace: traceId.slice(0, 8),
  };
}

function table(rows) {
  const names = Object.keys(rows[0]);
  const widths = names.map(name => Math.max(name.length, ...rows.map(row => row[name].length)));
  for (const cells of [names, ...rows.map(row => names.map(name => row[name]))]) console.log(cells.map((cell, at) => cell.padEnd(widths[at])).join('  ').trimEnd());
}

table(traces.map(summary));
if (wanted) {
  // Preparing a chat takes dozens of tiny steps, and an answer arrives in many pieces.
  const small = step => ['processor_run', 'model_chunk'].includes(step.type) && !step.failed;
  // With a `-my-mac` model, Claude Code runs its own tools. They are in its own log, not in the trace file.
  let own;
  if (steps.some(step => /-my-mac$/.test(step.model ?? ''))) {
    const { traceId, started } = traces[0];
    const chat = steps.find(step => step.thread)?.thread ?? '';
    // The agent that keeps the memory of the chat can use the same model at the same time. It has a chat id of its own.
    const mine = steps.filter(step => step.thread === chat);
    const answers = mine.filter(step => step.type === 'model_generation' && /-my-mac$/.test(step.model ?? ''));
    // The memory agent can work on after the chat's next run has begun, so the chat's own model steps say when this run ended.
    let to = Math.max(...answers.map(step => step.seen));
    // Nothing is written while the model thinks. When the last model step has not ended, the run goes on until now, or until
    // the next trace of its chat. An earlier one that has not ended was cut off.
    if (answers.at(-1)?.ended === false) {
      const [next] = await ask(`
        select epoch_ms(min(timestamp))::double as started from span_events
        where threadId = '${chat.replaceAll("'", "''")}' and traceId <> '${traceId}'
        group by traceId having epoch_ms(min(timestamp)) > ${started} order by 1 limit 1`);
      to = Math.min(Date.now(), next?.started ?? Infinity);
    }
    own = claudeTools({ chat, from: started, to });
    steps.push(...place(own.calls, mine));
    steps.sort((one, other) => one.started - other.started);
  }
  const byId = new Map(steps.map(step => [step.id, step]));
  const under = Map.groupBy(steps, step => (byId.has(step.parent) ? step.parent : null));
  let hidden = 0;
  console.log('\nAfter     Took      Step');
  const show = (step, depth) => {
    if (small(step)) hidden++;
    else console.log(`${took(step.started - traces[0].started).padEnd(8)}  ${(step.ended ? took(step.seen - step.started) : '-').padEnd(8)}  ${'  '.repeat(depth)}${step.name}${step.failed ? '  FAILED' : result(step) === 'done' ? '' : `  (${result(step)})`}`);
    for (const next of under.get(step.id) ?? []) show(next, small(step) ? depth : depth + 1);
  };
  for (const step of under.get(null) ?? []) show(step, 0);
  if (hidden) console.log(`\n${hidden} small steps are not shown.`);
  if (own) console.log(`${hidden ? '' : '\n'}${own.found ? `${own.calls.length} steps are from Claude Code's own log: its own tools, which are not in the trace file.` : "No log of Claude Code was found under this chat's name, so its own tools are not shown."}`);
} else {
  console.log(`\nThe trace file has ${megabytes} MB. For the steps of one trace: node traces.mjs ${traces[0].traceId.slice(0, 8)}`);
}
// DuckDB can keep the program alive.
process.exit(0);
