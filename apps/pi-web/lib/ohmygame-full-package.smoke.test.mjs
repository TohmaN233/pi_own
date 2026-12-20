import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import test from "node:test";

const smokeUrl = new URL("./ohmygame-full-package.smoke.mjs", import.meta.url).href;
async function isolated(t, source) {
  const root = mkdtempSync(join(tmpdir(), "ohmygame-full-package-smoke-"));
  t.after(() => {
    const path = relative(resolve(tmpdir()), resolve(root));
    assert.ok(path && !isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`));
    rmSync(root, { recursive: true, force: true });
  });
  const file = join(root, "fixture.mjs");
  writeFileSync(file, `import assert from 'node:assert/strict';import {once} from 'node:events';import http from 'node:http';import net from 'node:net';import {Worker} from 'node:worker_threads';import {installOfflineSmokePolicy,verifyBasicGatewayRequests} from ${JSON.stringify(smokeUrl)};const root=${JSON.stringify(root)};${source}`);
  const environment = { ...process.env };
  delete environment.NODE_OPTIONS;
  for (const name of Object.keys(environment)) if (/(?:API_KEY|TOKEN|SECRET)$/iu.test(name)) delete environment[name];
  const child = spawn(process.execPath, [file], { env: environment, windowsHide: true });
  let stdout = "", stderr = "";
  child.stdout.on("data", (bytes) => { stdout += bytes; });
  child.stderr.on("data", (bytes) => { stderr += bytes; });
  const deadline = setTimeout(() => child.kill(), 15_000);
  const [code] = await once(child, "exit");
  clearTimeout(deadline);
  return { code, stdout, stderr };
}

test("small real Worker fixture exercises project/conversation requests through verified loopback", async (t) => {
  const workerSource = `import http from 'node:http';import {parentPort,workerData} from 'node:worker_threads';
    const server=http.createServer(async(req,res)=>{let raw='';for await(const chunk of req)raw+=chunk;let value;let status=200;
    if(req.url==='/health')value={status:'ok'};
    else if(req.url==='/projects'&&req.method==='POST'){const body=JSON.parse(raw);if(body.type!=='interactive-story')throw Error('wrong project type');status=201;value={id:'project',workspacePath:workerData.workspace};}
    else if(req.url==='/projects/project/conversations'&&req.method==='POST'){status=201;value={id:'conversation'};}
    else if(req.url==='/projects/project/conversations/conversation')value={id:'conversation',messages:[]};
    else {status=404;value={error:'unknown route'};}res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify(value));});
    server.listen(0,'127.0.0.1',()=>parentPort.postMessage(server.address().port));parentPort.on('message',()=>server.close(()=>parentPort.close()));`;
  const result = await isolated(t, `const audit=installOfflineSmokePolicy(root);
    const worker=new Worker(new URL(${JSON.stringify(`data:text/javascript;base64,${Buffer.from(workerSource).toString("base64")}`)}),{execArgv:[],workerData:{workspace:root}});
    const [port]=await once(worker,'message');
    const data=await verifyBasicGatewayRequests(async(method,path,body)=>{const response=await fetch('http://127.0.0.1:'+port+path,{method,...(body===undefined?{}:{body:JSON.stringify(body)})});const text=await response.text();return {status:response.status,text,body:JSON.parse(text)};});
    assert.equal(data.conversation.id,'conversation');assert.equal(audit.stats().workerPreloads,1);assert.equal(audit.stats().blockedNetwork,0);
    const closed=once(worker,'exit');worker.postMessage('close');await closed;audit.assertClean();console.log(JSON.stringify(audit.stats()));`);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).workerPreloads, 1);
});

test("Worker preloads reject outbound endpoints, native addons and subprocesses before package code can use them", async (t) => {
  const source = `import net from 'node:net';import {spawnSync} from 'node:child_process';import {parentPort} from 'node:worker_threads';
    const errors=[];for(const operation of [()=>net.Socket.prototype.connect.call(Object.freeze({}),{host:'203.0.113.1',port:443}),()=>spawnSync(process.execPath,['-e','process.exit(0)']),()=>process.dlopen({},'missing.node')]){try{operation();}catch(error){errors.push(error.message);}}
    parentPort.postMessage(errors);setInterval(()=>{},1000);`;
  const result = await isolated(t, `const audit=installOfflineSmokePolicy(root);const worker=new Worker(new URL(${JSON.stringify(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`)}),{execArgv:[]});
    const [errors]=await once(worker,'message');assert.equal(errors.length,3);assert.ok(errors.every(error=>error.includes('Offline smoke blocked')));await worker.terminate();
    console.log(JSON.stringify(audit.stats()));audit.assertClean();`);
  assert.equal(result.code, 1);
  assert.match(result.stderr, /Offline smoke policy violations/u);
  const audit = JSON.parse(result.stdout);
  assert.equal(audit.workerPreloads, 1);
  assert.equal(audit.blockedNetwork, 1);
  assert.equal(audit.blockedProcesses, 1);
  assert.equal(audit.blockedAddons, 1);
  assert.equal(audit.connections, 0);
});

test("the offline native exception permits only its pinned in-fixture bytes", async (t) => {
  const source = `import {parentPort,workerData} from 'node:worker_threads';import {toNamespacedPath} from 'node:path';
    function load(){try{process.dlopen({},toNamespacedPath(workerData.file));parentPort.postMessage('loaded');}catch(error){parentPort.postMessage(error.message);}}
    parentPort.on('message',load);`;
  const result = await isolated(t, `const {writeFileSync}=await import('node:fs');const {join}=await import('node:path');const {createHash}=await import('node:crypto');
    const file=join(root,'sharp-fixture.node');const bytes=Buffer.from('not a real native addon');writeFileSync(file,bytes);
    const audit=installOfflineSmokePolicy(root,{approvedAddons:[{file,sha256:createHash('sha256').update(bytes).digest('hex')}]});
    const worker=new Worker(new URL(${JSON.stringify(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`)}),{workerData:{file}});
    worker.postMessage('load');const [first]=await once(worker,'message');assert.ok(!first.includes('Offline smoke blocked'));
    writeFileSync(file,'changed');worker.postMessage('load');const [second]=await once(worker,'message');assert.match(second,/Offline smoke blocked addon/);
    await worker.terminate();const stats=audit.stats();assert.equal(stats.approvedAddons,1);assert.equal(stats.blockedAddons,1);console.log('pinned addon checked');`);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /pinned addon checked/u);
});

test("basic request assertions preserve server failure diagnostics", async (t) => {
  const result = await isolated(t, `await assert.rejects(verifyBasicGatewayRequests(async()=>({status:503,text:'fixture daemon unavailable',body:{}})),/fixture daemon unavailable/);console.log('verified');`);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /verified/u);
});

test("the historical experimental archive identity cannot qualify the new smoke", async (t) => {
  const result = await isolated(t, `const {writeFileSync}=await import('node:fs');const {join}=await import('node:path');const {runFullPackageSmoke}=await import(${JSON.stringify(smokeUrl)});
    const hash='sha256:0be022049eee66c3291153e1261b99dcee8c140ed50c276a45174e19c51784ca';const body=Buffer.from(JSON.stringify({packageContentHash:hash,files:[]}));
    const header=Buffer.alloc(512);header.write('manifest.json');header.write(body.length.toString(8).padStart(11,'0')+'\\0',124,'ascii');const archive=join(root,'old.tar');writeFileSync(archive,Buffer.concat([header,body]));
    process.argv.push('--archive='+archive,'--expected-package-hash='+hash);await assert.rejects(runFullPackageSmoke(),/historical experimental archive/);console.log('rejected old identity');`);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /rejected old identity/u);
});

test("the sole exact registration probe remains executable under the offline child policy", async (t) => {
  const result = await isolated(t, `const {writeFileSync}=await import('node:fs');const {join}=await import('node:path');const {execFile}=await import('node:child_process');const {promisify}=await import('node:util');
    const probe=join(root,'probe.mjs');writeFileSync(probe,"console.log('registered safely')");const audit=installOfflineSmokePolicy(root,{registrationProbePath:probe});
    const result=await promisify(execFile)(process.execPath,[probe],{windowsHide:true});assert.match(result.stdout,/registered safely/);assert.equal(audit.stats().registrationProbes,1);audit.assertClean();console.log('probe allowed');`);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /probe allowed/u);
});

const hasPinnedGit = process.platform === "win32" && process.env.ProgramFiles && existsSync(join(process.env.ProgramFiles, "Git", "cmd", "git.exe"));
test("only the exact Host Git metadata query is allowed in private storage with configuration disabled", { skip: !hasPinnedGit }, async (t) => {
  const result = await isolated(t, `const {execFile}=await import('node:child_process');const {promisify}=await import('node:util');
    const audit=installOfflineSmokePolicy(root);
    await assert.rejects(promisify(execFile)('git',['-C',root,'rev-parse','--path-format=absolute','--git-common-dir','--git-dir','--show-toplevel','--abbrev-ref','HEAD']),error=>error.code===128&&error.stderr.includes('not a git repository'));
    assert.equal(audit.stats().gitQueries,1);audit.assertClean();console.log('metadata only');`);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /metadata only/u);
});

test("Git altered commands and outside private paths remain denied", { skip: !hasPinnedGit }, async (t) => {
  const result = await isolated(t, `const {execFile}=await import('node:child_process');const {promisify}=await import('node:util');const {dirname}=await import('node:path');
    const audit=installOfflineSmokePolicy(root);
    for(const args of [['-C',root,'status'],['-C',dirname(root),'rev-parse','--path-format=absolute','--git-common-dir','--git-dir','--show-toplevel','--abbrev-ref','HEAD']])
      await assert.rejects(async()=>promisify(execFile)('git',args),/Offline smoke blocked process/);
    assert.equal(audit.stats().gitQueries,0);assert.equal(audit.stats().blockedProcesses,2);console.log('denied changed scope');`);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /denied changed scope/u);
});
