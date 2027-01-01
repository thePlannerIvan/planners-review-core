import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createFeedback } from '../scripts/lib/feedback.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'feedback-'));
  t.after(() => rmSync(root, {recursive:true,force:true}));
  const surface = join(root,'surface.json');
  writeFileSync(surface,'{}');
  const origin = {host:'test',thread:'one'};
  const sent=[];
  const deliver=async batch=>{ sent.push(batch); return {state:'queued'}; };
  return {root,surface,origin,deliver,sent};
}
test('same batch across reload is delivered once; another thread receives its own immutable copy', async t=>{
  const f=fixture(t);
  const a=createFeedback(f), b=createFeedback({...f,origin:{host:'test',thread:'two'}});
  a.save('1',{title:'first'});
  a.save('2',{title:'second'});
  b.save('1',{title:'third'});
  await Promise.all([a.submit('1','read'),createFeedback(f).submit('1','read'),b.submit('1','read')]);
  assert.deepEqual(f.sent.map(x=>JSON.parse(readFileSync(x.snapshot)).title),['first','third']);
  assert.equal(a.receipt('1').state,'queued');
  assert.throws(()=>a.save('1',{title:'changed'}),/conflict/);
  assert.throws(()=>b.report('2','processing'),/unknown/);
});

test('retry only confirmed pre-send failures, serialize a conversation, terminal receipts win',async t=>{
  const f=fixture(t), calls=[];
  const deliver=async ({submissionId})=>{
    calls.push(submissionId);
    if(submissionId==='1'&&calls.length<3) return {state:'undelivered',retryable:true};
    if(submissionId==='2') throw Error('timeout');
    return {state:'queued'};
  };
  const a=createFeedback({...f,deliver,delays:[5,5]});
  await Promise.all([a.submit('1','test'),a.submit('2','second')]);
  assert.deepEqual(calls,['1','1','1','2']);
  await a.submit('2','second');
  assert.equal(calls.length,4);
  assert.equal(a.receipt('2').state,'accepted-unverified');
  a.report('1','completed');
  a.report('1','processing');
  assert.equal(a.report('1','failed').state,'completed');
});
test('a command receipt is scoped to the original agent, not the focused window',async t=>{
  const f=fixture(t);
  const a=createFeedback(f);
  await a.submit('id','this is untrusted text');
  const {requestId,message}=f.sent[0];
  assert.ok(message.includes(requestId));
  assert.ok(!message.includes('this is untrusted text'));
  const {reportBatch}=await import('../scripts/lib/feedback.mjs');
  assert.throws(()=>reportBatch({...f,origin:{host:'other',thread:'one'},requestId,state:'completed'}),/origin/);
  assert.equal(reportBatch({...f,requestId,state:'processing'}).state,'processing');
});
test('bound HTTP host isolates generations, sessions and one-shot waiter receipts',async t=>{
  const f=fixture(t);
  const {execFile}=await import('node:child_process');
  const {promisify}=await import('node:util');
  const {fileURLToPath}=await import('node:url');
  const cli=fileURLToPath(new URL('../scripts/review-host.mjs',import.meta.url));
  writeFileSync(f.surface,JSON.stringify({contract_version:'review-surface/2.0.0',id:'test/host',capabilities:['writeSnapshot'],project_root:'.',dir:'.',title:'demo',entry:'index.html',feedback:'feedback.json',wake:{mode:'queue',text:'test'}}));
  writeFileSync(join(f.root,'index.html'),'{{REVIEW_BRIDGE}}');
  function run(thread,...args){
    const env={...process.env,HOME:f.root,CODEX_THREAD_ID:'',ANTIGRAVITY_CONVERSATION_ID:'a0000000-0000-0000-0000-00000000000'+thread,ANTIGRAVITY_LS_ADDRESS:''};
    return promisify(execFile)(process.execPath,[cli,...args],{env}).then(r=>JSON.parse(r.stdout),e=>{throw Error(e.stdout+e.stderr)});
  }
  async function open(n){
    const h=await run(n,'open',f.surface,'--no-open','--bind-origin');
    t.after(()=>fetch(new URL('/__review/shutdown',h.url),{method:'POST',headers:{'content-type':'application/json'}}).catch(()=>{}));
    return h.url;
  }
  const first=await open(1),second=await open(2);
  assert.notEqual(first,second);
  assert.equal((await run(1,'open',f.surface,'--no-open','--bind-origin')).url,first);
  const post=(path,data={},id='',sid='testA')=>fetch(new URL('/__review/'+path,first),{method:'POST',headers:{'content-type':'application/json','x-review-generation':id,'x-review-submission-id':sid},body:JSON.stringify(data)});
  const old=await (await post('attach')).json();
  const next=await (await post('attach')).json();
  assert.equal((await post('write',{demo:true},old.generation)).status,409);
  const target=join(f.root,'feedback.json');
  assert.equal((await post('write-snapshot',{note:'slow'},next.generation,'note')).status,200);
  assert.equal((await post('wake',{submissionId:'note'},next.generation,'note')).status,200);
  mkdirSync(target);
  assert.equal((await post('write',{demo:true},next.generation)).ok,false);
  assert.equal((await post('wake',{submissionId:'testA'},next.generation)).ok,false);
  rmSync(target,{recursive:true});
  assert.equal((await post('write',{demo:true},next.generation)).status,200);
  assert.equal((await (await post('receipt',{submissionId:'testA'},next.generation)).json()).state,'saved');
  assert.equal((await (await post('wake',{submissionId:'testA'},next.generation)).json()).state,'saved');
  assert.equal((await (await post('receipt',{submissionId:'testA'},next.generation)).json()).state,'saved');
  const {readWaiterStatus}=await import('../scripts/review-host.mjs');
  async function listen(thread,...args){
    const previous=readWaiterStatus(f.surface).lease?.waiter_id;
    const done=run(thread,'wait',f.surface,'--timeout','3000','--fallback','100',...args);
    for(let i=0;i<100;i++){
      const {online,lease}=readWaiterStatus(f.surface);
      if(online && lease.waiter_id!==previous) return {done};
      await new Promise(resolve=>setTimeout(resolve,20));
    }
    throw Error('waiter did not start');
  }
  const body={submissionId:'testA'};
  const wake=async()=> (await post('wake',body,next.generation)).json();
  const other=await listen(2);
  assert.equal((await wake()).state,'saved');
  const impostor=await listen(2,'--session','a0000000-0000-0000-0000-000000000001');
  assert.equal((await wake()).state,'saved');
  const legacySurface=join(f.root,'legacy.json');
  writeFileSync(legacySurface,readFileSync(f.surface));
  const legacy=await run(2,'open',legacySurface,'--no-open');
  t.after(()=>fetch(new URL('/__review/shutdown',legacy.url),{method:'POST',headers:{'content-type':'application/json'}}).catch(()=>{}));
  const same=await listen(1);
  const legacyWake=await fetch(new URL('/__review/wake',legacy.url),{
    method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({text:'other surface'}),
  });
  assert.equal((await legacyWake.json()).woke,false);
  const caps=await fetch(new URL('/__review/capabilities',legacy.url));
  assert.equal((await caps.json()).waiter_online,false);
  const waiter_id=readWaiterStatus(f.surface).lease.waiter_id;
  appendFileSync(join(f.root,'wake-log.jsonl'),JSON.stringify({kind:'wake',waiter_id,text:'stale legacy wake'})+'\n');
  await new Promise(resolve=>setTimeout(resolve,180));
  assert.equal(readWaiterStatus(f.surface).lease?.waiter_id,waiter_id);

  const [response,event]=await Promise.all([wake(),same.done]);
  assert.equal((await other.done).event,'superseded');
  assert.equal((await impostor.done).event,'superseded');
  assert.equal(response.via,'waiter');
  assert.equal(response.state,'queued');
  assert.equal(event.event,'wake');
  writeFileSync(target,'{"demo":false}');
  assert.deepEqual(JSON.parse(readFileSync(event.feedback_path)),{demo:true});
  assert.equal(JSON.parse(readFileSync(event.wake.notice)).snapshot,event.feedback_path);
  assert.ok(event.wake.message.includes(event.wake.requestId));
  assert.match(event.wake.message,/--result processing/);
  assert.equal((await (await post('receipt',body,next.generation)).json()).state,'queued');
  const replay=await listen(1);
  assert.equal((await wake()).state,'queued');
  assert.equal((await (await post('retry',body,next.generation)).json()).state,'queued');
  assert.equal((await replay.done).event,'timeout');
  assert.equal((await run(1,'receipt',event.wake.requestId,'--result','processing')).claimed,true);
  assert.equal((await run(1,'receipt',event.wake.requestId,'--result','processing')).claimed,false);

});
test('an explicit retry reuses the saved request only after definite non-delivery',async t=>{
  const f=fixture(t);
  let calls=0;
  const a=createFeedback({...f,deliver:async()=>({state:++calls===1?'undelivered':'queued'})});
  await a.submit('a','read');
  await a.submit('a','read');
  assert.equal(calls,1);
  assert.equal((await a.retry('a')).state,'queued');
  assert.equal((await a.retry('a')).state,'queued');
  assert.equal(calls,2);
});
test('only one processing claim grants permission, even after reload or completion',async t=>{
  const f=fixture(t);
  const a=createFeedback(f);
  await a.submit('claim','feedback');
  assert.equal(f.sent[0].isSettled(),false);
  assert.equal(a.report('claim','processing').claimed,true);
  assert.equal(createFeedback(f).report('claim','processing').claimed,false);
  a.report('claim','completed');
  assert.equal(f.sent[0].isSettled(),true);
  assert.equal(a.report('claim','processing').claimed,false);
  await a.submit('early','feedback');
  a.report('early','failed');
  assert.equal(a.report('early','processing').claimed,false);
});

test('unconfirmed writes cannot dispatch and confirmed saves survive a restart before wake',async t=>{
  const f=fixture(t), box=createFeedback(f);
  box.prepare('id',{value:1});
  await assert.rejects(createFeedback(f).submit('id','read'),/unconfirmed/);
  assert.equal(f.sent.length,0);
  assert.equal(box.receipt('id').state,'unknown');
  box.save('id',{value:1});
  assert.equal(createFeedback(f).receipt('id').state,'saved');
  assert.equal((await createFeedback(f).retry('id')).state,'queued');
  assert.deepEqual(JSON.parse(readFileSync(f.sent[0].snapshot)),{value:1});
});

test('a clock rollback cannot let a later surface overtake an in-flight submission',async t=>{
  const f=fixture(t), calls=[];
  const gate=Promise.withResolvers();
  const entered=Promise.withResolvers();
  t.mock.timers.enable({apis:['Date'],now:2000});
  const deliver=async ({submissionId})=>{
    calls.push(submissionId);
    if(submissionId==='first') {
      entered.resolve();
      await gate.promise;
      calls.push('finished');
    }
    return {state:'queued'};
  };
  const first=createFeedback({...f,deliver}).submit('first','first');
  await entered.promise;
  t.mock.timers.setTime(1000);
  const second=createFeedback({...f,deliver}).submit('second','second');
  await new Promise(resolve=>setImmediate(resolve));
  gate.resolve();
  await Promise.all([first,second]);
  assert.deepEqual(calls,['first','finished','second']);
});
test('Dock prompts request native session-bound receipts without a shell identity override', async t=>{
  const f=fixture(t);
  const box=createFeedback({...f,origin:{host:'dsh',thread:'trusted-host-private-session'}});
  await box.submit('dock','text');
  const {message,requestId}=f.sent[0];
  assert.match(message,/review_receipt/);
  assert.ok(message.includes(requestId));
  assert.doesNotMatch(message,/--dsh-session|trusted-host-private-session|review-host.mjs/);
});
test('non-queue transport waits for previous terminal evidence across workbenches',async t=>{
  const f=fixture(t);
  f.deliver.requiresTerminal=true;
  const a=createFeedback(f);
  const surface=join(f.root,'second.json');
  writeFileSync(surface,'{}');
  const b=createFeedback({...f,surface});
  await a.submit('a','test');
  a.report('a','processing');
  const pending=b.submit('b','test');
  await new Promise(resolve=>setTimeout(resolve,50));
  const before=f.sent.length;
  a.report('a','completed');
  await pending;
  assert.equal(before,1);
  assert.equal(f.sent.length,2);
});

test('a process exiting before its turn leaves a recoverable saved batch, even with concurrent retries', async t=>{
  const f=fixture(t);
  f.deliver.requiresTerminal=true;
  const a=createFeedback(f);
  await a.submit('first','first');
  const {execFileSync}=await import('node:child_process');
  const module=new URL('../scripts/lib/feedback.mjs',import.meta.url);
  execFileSync(process.execPath,['--input-type=module','-e',`
    import {createFeedback} from '${module}';
    const deliver=async()=>{process.exit(2)};
    deliver.requiresTerminal=true;
    const box=createFeedback({...${JSON.stringify({origin:f.origin,surface:f.surface,root:f.root})},deliver});
    box.submit('second','second');
    setImmediate(()=>process.exit(0));
  `]);
  assert.equal(a.receipt('second').state,'saved');
  a.report('first','completed');
  await Promise.all([a.retry('second'),createFeedback(f).retry('second')]);
  assert.deepEqual(f.sent.map(x=>x.submissionId),['first','second']);
  assert.equal(a.receipt('second').state,'queued');
});

test('standalone snapshot cannot confirm a failed feedback write or be reused as one', async t=>{
  const f=fixture(t), box=createFeedback(f), note={text:'slow'};
  box.prepare('failed',note);
  assert.throws(()=>box.saveSnapshot('failed',note),/conflict/);
  await assert.rejects(box.submit('failed','read'),/unconfirmed/);
  assert.equal(box.saveSnapshot('note',note),true);
  assert.equal(createFeedback(f).saveSnapshot('note',note),false);
  assert.throws(()=>box.saveSnapshot('note',{text:'changed'}),/conflict/);
  assert.throws(()=>box.prepare('note',note),/conflict/);
  await box.submit('note','read');
  assert.deepEqual(JSON.parse(readFileSync(f.sent[0].snapshot)),note);
});

test('a claimed batch survives surface removal and releases the next conversation turn',async t=>{
  const f=fixture(t);
  const {reportBatch}=await import('../scripts/lib/feedback.mjs');
  f.deliver.requiresTerminal=true;
  const box=createFeedback(f);
  await box.submit('1','first');
  const request={root:f.root,origin:f.origin,requestId:f.sent[0].requestId};
  assert.equal(reportBatch({...request,state:'processing'}).claimed,true);
  rmSync(f.surface);
  assert.equal(reportBatch(request).state,'processing');
  for(const origin of [{host:'test',thread:'two'},{host:'other',thread:'one'}]){
    assert.throws(()=>reportBatch({...request,origin,state:'completed'}),/origin/);
  }
  assert.equal(reportBatch({...request,state:'completed'}).state,'completed');
  assert.throws(()=>createFeedback(f),/ENOENT/);
  const surface=join(f.root,'other.json');
  writeFileSync(surface,'{}');
  assert.equal((await createFeedback({...f,surface}).submit('2','second')).state,'queued');
});

test('pending batches expose only this origin’s unfinished receipt metadata after a move',async t=>{
  const f=fixture(t);
  const {listPendingBatches}=await import('../scripts/lib/feedback.mjs');
  const box=createFeedback(f);
  await box.submit('a','private text');
  await box.submit('b','second');
  await createFeedback({...f,origin:{host:'test',thread:'two'}}).submit('c','other');
  box.report('b','failed');
  rmSync(f.surface);
  const expected={requestId:f.sent[0].requestId,submissionId:'a',state:'queued',at:box.receipt('a').at};
  assert.deepEqual(listPendingBatches(f),[expected]);
  assert.deepEqual(listPendingBatches({...f,origin:{host:'another',thread:'one'}}),[]);
  box.report('a','completed');
  assert.deepEqual(listPendingBatches(f),[]);
});

test('archive previews completed snapshots and preserves pending batches and replay protection',async t=>{
  const f=fixture(t), home=f.root;
  f.root=join(home,'.local','state','planners-review');
  const {execFileSync}=await import('node:child_process');
  const {fileURLToPath}=await import('node:url');
  const cli=fileURLToPath(new URL('../scripts/review-host.mjs',import.meta.url));
  const archive=(...args)=>JSON.parse(execFileSync(process.execPath,[cli,'archive',...args],{env:{HOME:home}}));
  const box=createFeedback(f);
  for(const id of ['done','queued','processing','failed','unknown','undelivered','saved']){
    box.save(id,{id});
    if(id==='saved') continue;
    const deliver=async batch=>{
      f.sent.push(batch);
      if(id==='unknown') throw Error('timeout');
      return {state:id==='undelivered'?'undelivered':'queued'};
    };
    await createFeedback({...f,deliver}).submit(id,'read');
  }
  box.report('processing','processing');
  box.report('failed','failed');
  const completed=box.report('done','completed');
  const [done,...pending]=f.sent;
  assert.equal(archive().batches.length,0);
  const preview=archive('--days','0');
  assert.deepEqual(preview.batches.map(b=>b.requestId),[done.requestId]);
  assert.equal(preview.bytes,readFileSync(done.snapshot).length);
  assert.deepEqual(archive('--days','0','--apply').batches,preview.batches);
  assert.equal(archive('--days','0').bytes,0);
  for(const batch of pending) assert.equal(JSON.parse(readFileSync(batch.snapshot)).id,batch.submissionId);
  const again=createFeedback(f);
  assert.equal(again.save('done',{id:'done'}),false);
  assert.throws(()=>again.save('done',{id:'changed'}),/conflict/);
  assert.throws(()=>again.saveSnapshot('done',{id:'done'}),/conflict/);
  again.assertConfirmed('done',true);
  assert.deepEqual(await again.submit('done','read'),completed);
  await assert.rejects(again.submit('done','other'),/conflict/);
  assert.deepEqual(await again.retry('done'),completed);
  assert.equal(again.report('done','processing').claimed,false);
  assert.throws(()=>readFileSync(done.snapshot),{code:'ENOENT'});
  assert.equal(f.sent.length,6);
});
