// Repeat the longer candidate-only run. The worker creates its own local executable.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {copies} from './workspace.mjs';

const root=process.cwd();
const work=mkdtempSync('/private/tmp/factory-bursts-');
try {
  const {after}=copies(root,work);
  const entry=join(after,'cli.mjs');
  execFileSync(join(root,'node_modules/.bin/esbuild'),[
    'src/mastra/claude-code.ts','--bundle','--platform=node','--format=esm','--packages=external',
    '--log-level=error','--outfile='+entry,
  ],{cwd:after});
  execFileSync(process.execPath,[join(import.meta.dirname,'tools.mjs'),'--worker',entry,after,'400',root],{
    stdio:'inherit',timeout:180000,
    env:{PATH:process.env.PATH,HOME:work,TMPDIR:work,GIT_ALLOW_PROTOCOL:'file',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null'},
  });
  const text=readFileSync(join(after,'measurements.json'));
  const {stats,durations}=JSON.parse(text);
  assert.deepEqual(stats,{calls:2807,questions:401,turns:1604,folders:1});
  for(const sample of Object.values(durations)) assert.equal(sample.length,400);
  writeFileSync(1,text);
} finally { rmSync(work,{recursive:true,force:true}); }
