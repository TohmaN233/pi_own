import assert from "node:assert/strict";
import {existsSync,mkdirSync,mkdtempSync,readFileSync,rmSync,statSync} from "node:fs";
import {join,resolve} from "node:path";
import {spawnSync} from "node:child_process";
import test from "node:test";

const root=resolve(import.meta.dirname,"..");
test("registration probe builds in an isolated artifact root without changing active output",t=>{
  mkdirSync(join(root,".artifacts"),{recursive:true});const output=mkdtempSync(join(root,".artifacts","registration-probe-test-"));
  t.after(()=>{assert.ok(output.startsWith(join(root,".artifacts")));rmSync(output,{recursive:true,force:true});});
  const active=join(root,"apps/pi-web/runtime/portable-registration-probe.mjs"),before=existsSync(active)?statSync(active).mtimeMs:null;
  const result=spawnSync(process.execPath,[join(root,"scripts/build-portable-registration-probe.mjs"),"--output-root",output],{cwd:root,encoding:"utf8",timeout:30000});
  assert.equal(result.status,0,result.stderr);assert.match(readFileSync(join(output,"portable-registration-probe.mjs"),"utf8"),/PI_OWN_REGISTRATION_PROBE/u);
  assert.equal(existsSync(active)?statSync(active).mtimeMs:null,before);
});
test("registration probe rejects destinations outside .artifacts",()=>{
  const result=spawnSync(process.execPath,[join(root,"scripts/build-portable-registration-probe.mjs"),"--output-root",root],{cwd:root,encoding:"utf8",timeout:30000});
  assert.notEqual(result.status,0);assert.match(result.stderr,/dedicated directory beneath \.artifacts/u);
});
