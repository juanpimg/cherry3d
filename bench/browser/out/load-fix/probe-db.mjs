import fs from 'node:fs'; import path from 'node:path';
import { launch } from '/home/jp/.cache/c3d-wt/fix-load/js/web/test/wgpu-harness.mjs';
const REPO='/home/jp/.cache/c3d-wt/fix-load';
const SMALL='/home/jp/.cache/c3d-wt/tmp/repodb';
fs.rmSync(SMALL,{recursive:true,force:true}); fs.mkdirSync(path.join(SMALL,'js/web'),{recursive:true});
let idx=fs.readFileSync(path.join(REPO,'js/web/index.js'),'utf8');
idx=idx.replace('i=67108864','i=8388608');
fs.writeFileSync(path.join(SMALL,'js/web/index.js'),idx);
const tree=(root)=>{const all=[],todo=[root];while(todo.length){const pid=todo.pop();all.push(pid);try{for(const t of fs.readdirSync(`/proc/${pid}/task`))todo.push(...fs.readFileSync(`/proc/${pid}/task/${t}/children`,'utf8').split(' ').filter(Boolean));}catch{}}return all;};
const pss=(root)=>tree(root).reduce((sum,pid)=>{try{return sum+ +/^Pss:\s+(\d+)/m.exec(fs.readFileSync(`/proc/${pid}/smaps_rollup`,'utf8'))[1];}catch{return sum;}},0);
const children=()=>{let out=[];try{for(const t of fs.readdirSync(`/proc/${process.pid}/task`))out.push(...fs.readFileSync(`/proc/${process.pid}/task/${t}/children`,'utf8').split(' ').filter(Boolean));}catch{}return out;};
async function run(prefix){
 const PAGE=`<!doctype html><html><head><meta charset="utf-8"></head><body><script type="module">
import { mount } from '${prefix}/js/web/index.js';
window.go=async()=>{const c=document.createElement('canvas'); c.width=320;c.height=180; document.body.append(c);
 const t0=performance.now(); const b=await mount(c,'/repo/js/web/dist/cherry3d-core.wasm'); b.pause(); b.frame(0);
 const ms=+(performance.now()-t0).toFixed(2); const mem=b.exports.memory.buffer.byteLength; window.b=b; return {ms,mem};};
window.ready=true;</script></body></html>`;
 const sess=await launch({'/repo':REPO,'/small':SMALL},{pages:{'/page.html':PAGE}});
 await sess.goto('/page.html','window.ready === true');
 await new Promise(r=>setTimeout(r,200));
 const pid=children().find(p=>fs.existsSync(`/proc/${p}/cmdline`)&&fs.readFileSync(`/proc/${p}/cmdline`,'utf8').includes('chrome'));
 const before=pss(pid);
 const r=await sess.evalJS('window.go()');
 await new Promise(r=>setTimeout(r,200));
 const after=pss(pid);
 await sess.evalJS('window.b.dispose()');
 await new Promise(r=>setTimeout(r,200));
 const afterDispose=pss(pid);
 await sess.close();
 return {prefix,pid,ms:r.ms,wasmMem:r.mem,pssBeforeMiB:Math.round(before/1024),pssAfterMiB:Math.round(after/1024),pssDisposeMiB:Math.round(afterDispose/1024),deltaMiB:Math.round((after-before)/1024)};
}
for(const p of ['/repo','/small']) console.log(await run(p));
