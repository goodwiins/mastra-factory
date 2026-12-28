import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {cpSync, existsSync, lstatSync, mkdirSync, readFileSync, symlinkSync} from 'node:fs';
import {join} from 'node:path';

export const files = JSON.parse(readFileSync(join(import.meta.dirname,'files.json')));
export const changed = Object.keys(files);
if (changed.some(path=>!/^src\/(mastra\/)?[a-z0-9-]+\.ts$/.test(path))) throw Error('Unexpected source path.');

export function verify(root, side) {
  for (const path of changed) {
    const name = join(root,path);
    const entry = lstatSync(name,{throwIfNoEntry:false});
    if(entry && !entry.isFile()) throw Error('Expected a plain source file at '+path);
    const id = entry ? createHash('sha256').update(readFileSync(name)).digest('hex') : null;
    if (id!==files[path][side]) throw Error(path+' differs from the '+side+' version. Revisit the patch before continuing.');
  }
}

// The app directory is watched. All patching and compilation takes place in a
// disposable directory with its own Git repository, even when launched in a checkout.
export function copies(root, scratch) {
  const installed = existsSync(join(root,'src/mastra/clone-template.ts'));
  const original = installed ? 'after' : 'before';
  const other = installed ? 'before' : 'after';
  verify(root,original);
  const dirs = {before:join(scratch,'original'),after:join(scratch,'updated')};
  for(const dir of Object.values(dirs)) {
    mkdirSync(dir);
    for(const item of ['src','hooks','package.json','tsconfig.json','pnpm-lock.yaml','pnpm-workspace.yaml','connect-github.mjs']) {
      cpSync(join(root,item),join(dir,item),{recursive:true});
    }
    symlinkSync(join(root,'node_modules'),join(dir,'node_modules'),'dir');
  }
  const git = (...args) => execFileSync('/usr/bin/git',args,{cwd:dirs[other],stdio:'pipe',env:{
    PATH:'/usr/bin:/bin',GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1',GIT_ALLOW_PROTOCOL:'file',
  }});
  git('init','-q','--template=');
  git('apply','--whitespace=error',...(installed ? ['--reverse'] : []),join(import.meta.dirname,'changes.patch'));
  for(const side of Object.keys(dirs)) verify(dirs[side],side);
  return dirs;
}
