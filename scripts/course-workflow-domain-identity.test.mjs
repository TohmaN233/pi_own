import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp,mkdir,copyFile,writeFile,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve,dirname} from 'node:path';
import {spawnSync} from 'node:child_process';

test('course review identity changes with reviewer, evaluator, scorer pin and selection code',async t=>{
  const root=await mkdtemp(join(tmpdir(),'course-domain-identity-'));
  t.after(async()=>{assert(resolve(root).startsWith(resolve(tmpdir())));await rm(root,{recursive:true,force:true});});
  const script=join(root,'scripts/build-course-workflow-domain-identity.mjs');
  await mkdir(dirname(script),{recursive:true});await copyFile(new URL('./build-course-workflow-domain-identity.mjs',import.meta.url),script);
  for(const name of ['course-builder-host','course-host','harness-core']){
    const p=join(root,'packages',name,'src/fixture.ts');await mkdir(dirname(p),{recursive:true});await writeFile(p,`export const ${name.replaceAll('-','_')} = true;`);
  }
  const appNames=['course-workflow-domain','course-workflow-tasks','course-draft-recovery','course-recovery-admission','course-page-repair','course-workflow-rmd-assets','course-quality-review','course-quality-pdf-render','course-workflow-quality-selection','workflow-domain-data','course-production-policy','course-builder-local-materials','course-builder-import','course-builder-interactive-visual','chat-attachments'];
  for(const name of appNames){const p=join(root,`apps/pi-web/lib/${name}.ts`);await mkdir(dirname(p),{recursive:true});await writeFile(p,`// ${name}\n`);}
  const scorer=join(root,'packages/evals/src/course-quality.ts'),pin=join(root,'apps/pi-web/lib/course-quality-scorer-identity.json'),guidance=join(root,'apps/pi-web/lib/course-review-guidance.json');
  await mkdir(dirname(scorer),{recursive:true});await writeFile(scorer,'// evaluator baseline');await writeFile(pin,'{"identity":"one"}');await writeFile(guidance,'{"sha256":"one","text":"guidance"}');
  const build=async()=>{const process=spawnSync(globalThis.process.execPath,[script],{encoding:'utf8',windowsHide:true});assert.equal(process.status,0,process.stderr);return readFile(join(root,'apps/pi-web/lib/course-workflow-domain-identity.ts'),'utf8');};
  let previous=await build();
  for(const file of ['apps/pi-web/lib/course-page-repair.ts','apps/pi-web/lib/course-draft-recovery.ts','apps/pi-web/lib/course-recovery-admission.ts','apps/pi-web/lib/course-workflow-tasks.ts','apps/pi-web/lib/course-quality-review.ts','packages/evals/src/course-quality.ts','apps/pi-web/lib/course-quality-scorer-identity.json','apps/pi-web/lib/course-review-guidance.json','apps/pi-web/lib/course-workflow-quality-selection.ts','apps/pi-web/lib/course-workflow-rmd-assets.ts','apps/pi-web/lib/course-quality-pdf-render.ts']){
    await writeFile(join(root,file),`// changed ${file}`);const next=await build();assert.notEqual(next,previous,`${file} must change review tool identity`);previous=next;
  }
});
