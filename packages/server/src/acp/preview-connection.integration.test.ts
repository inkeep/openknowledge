import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  firstMessageState,
  type ThreadEvent,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import { expect, test } from 'vitest';
import { cleanUpAfterEachTest, makeManager, tmp } from './thread-manager.test-helper.ts';

cleanUpAfterEachTest();

function fixture(
  enabled: boolean | 'default',
  downgrade = false,
  busyOnResume: boolean | 'unknown' | 'reject' | 'start' | 'after-reply' = false,
  readDocText?: () => Promise<string>,
  extraTools = 0,
) {
  const local = tmp(),
    cwd = tmp();
  const executable = join(local, 'preview.mjs');
  const journal = join(local, 'requests');
  writeFileSync(
    executable,
    `
import {createInterface} from 'node:readline';
import {appendFileSync} from 'node:fs';
const sessionId='preview-'+process.pid;
let independent=false;
let lost=false;
let expireOnCancel=false;
let currentId=sessionId;
const send=(...messages)=>process.stdout.write(messages.map(m=>JSON.stringify({jsonrpc:'2.0',...m})+'\\n').join(''));
const updated=update=>({method:'session/update',params:{sessionId:currentId,update}});
const notify=update=>send(updated(update));
let protocolVersion;
let normalTurn;
let pendingPrompt;
for await(const line of createInterface({input:process.stdin})){
 const {method,id,params,result}=JSON.parse(line);
 if(!method&&id==='withdrawn')continue;
 if(!method&&id==='approval'){
   notify({sessionUpdate:'agent_message_chunk',messageId:'permission-result',content:{type:'text',text:result?.outcome?.optionId??'cancelled'}});
   notify({sessionUpdate:'state_update',state:'idle',stopReason:'end_turn'});
   continue;
 }
 appendFileSync(${JSON.stringify(journal)}, JSON.stringify([method,params.protocolVersion])+'\\n');
 const reply=result=>send({id,result});
 if(method==='initialize'){
   if(params.protocolVersion===1&&!params.clientCapabilities?.session?.notices)throw Error('missing notice capability');
   protocolVersion=${downgrade} ? 1 : params.protocolVersion;
   reply(protocolVersion===1 ? {protocolVersion,agentCapabilities:{sessionCapabilities:{resume:{}}}} : {protocolVersion,info:{name:'preview',version:'1'},capabilities:{session:{mcp:{stdio:{},http:{}},title:{},options:{}}}});
 }else if(method==='session/new'||method==='session/resume'){
   if(method==='session/new' && ${JSON.stringify(busyOnResume === 'start')})notify({sessionUpdate:'state_update',state:'running'});
   if(method==='session/new')appendFileSync(${JSON.stringify(journal)},JSON.stringify(['created',sessionId])+'\\n');
   if(method==='session/resume'){
     if(${JSON.stringify(busyOnResume === 'reject')}){send({id,error:{code:-32603,message:'resume rejected'}});continue;}
     currentId=params.sessionId;
     appendFileSync(${JSON.stringify(journal)},JSON.stringify(['resumed',currentId])+'\\n');
     if(protocolVersion===2){
       if(params.replayFrom?.type==='start'){
         notify({sessionUpdate:'user_message',messageId:'remote-user',content:[{type:'text',text:'remember this'}]});
         notify({sessionUpdate:'agent_message',messageId:'offline',content:[{type:'text',text:'hello finished offline'}]});
         notify({sessionUpdate:'tool_call_update',toolCallId:'remote-tool',title:'Offline work',status:'in_progress'});
         notify({sessionUpdate:'terminal_update',terminalId:'remote-terminal',command:'echo',output:{data:Buffer.from('before reconnect').toString('base64')}});
         notify({sessionUpdate:'subagent_update',sessionId:'resumed-child',title:'Earlier child'});
         send({method:'session/update',params:{sessionId:'resumed-child',update:{sessionUpdate:'replay_complete'}}});
         notify({sessionUpdate:'replay_complete'});
         notify({sessionUpdate:'terminal_update',terminalId:'remote-terminal',command:'echo',output:{data:Buffer.from('after reconnect').toString('base64')}});
         notify({sessionUpdate:'tool_call_update',toolCallId:'remote-tool',title:'Latest work',status:'in_progress'});
       }
       notify({sessionUpdate:'state_update',state:${JSON.stringify(busyOnResume === 'unknown' ? 'unknown' : busyOnResume ? 'running' : 'idle')},background:params.replayFrom?[{type:'tool_call',toolCallId:'remote-tool'},{type:'terminal',terminalId:'remote-terminal'}]:[]});
     }
   }
   const opened={id,result:{sessionId,availableCommands:[{type:'command',name:'review',description:'Review'}],configOptions:[{type:'select',configId:'model',name:'Model',category:'model',currentValue:'one',options:[{value:'one',name:'First'},{value:'two',name:'Second'}]}]}};
   if(method==='session/new' && ${JSON.stringify(busyOnResume === 'start' || busyOnResume === 'after-reply')})send(opened,updated({sessionUpdate:'state_update',state:'running'}));
   else send(opened);
 }else if(method==='session/options'){
   reply({configOptions:[],availableCommands:[{type:'command',name:'early',description:'Early'}]});
 }else if(method==='session/set_title'){
   if(params.title==='child')send({id:'approval',method:'session/request_permission',params:{sessionId:'resumed-child',title:'Approve research',options:[{kind:'reject_once',optionId:'no',name:'No'}]}});
   if(params.title==='begin')independent=true;
   if(params.title==='finish')independent=false;
   if(params.title==='lost'){lost=true;notify({sessionUpdate:'state_update',state:'unknown'});}
   if(params.title==='expire'){expireOnCancel=true;notify({sessionUpdate:'state_update',state:'running'});}
   if(params.title==='auth')notify({sessionUpdate:'state_update',state:'idle',stopReason:'error',error:{code:-32000,message:'credentials expired'}});
   if(params.title==='begin')notify({sessionUpdate:'state_update',state:'running'});
   if(params.title==='finish')pendingPrompt=undefined;
   if(params.title==='finish')notify({sessionUpdate:'state_update',state:'idle',stopReason:'end_turn'});
   reply({title:params.title+' saved'});
 }else if(method==='session/set_config_option'){
   if(params.type!=='id'||params.configId!=='model')throw Error('unexpected option');
   reply({configOptions:[{type:'select',configId:'model',name:'Model',category:'model',currentValue:params.value,options:[{value:'one',name:'First'},{value:'two',name:'Second'}]}]});
 }else if(method==='session/prompt'){
   if(independent||pendingPrompt)throw Error('second prompt before idle');
   if(params.prompt[0].text.includes('attached')&&!JSON.stringify(params.prompt.slice(1)).includes('notes.md'))throw Error('missing attachment');
   if(protocolVersion===1){
     notify({sessionUpdate:'agent_message_chunk',content:{type:'text',text:'normal answer'}});
     if(params.prompt[0].text.includes('hold-v1'))normalTurn=reply;
     else reply({stopReason:'end_turn'});
     continue;
   }
   notify({sessionUpdate:'state_update',state:'running'});
   notify({sessionUpdate:'user_message',messageId:'u',content:params.prompt});
   if(params.prompt[0].text.includes('wait-before-insert')){
     pendingPrompt=id;
     notify({sessionUpdate:'agent_thought_chunk',messageId:'waiting',content:{type:'text',text:'preparing'}});
     continue;
   }
   if(params.prompt[0].text.includes('handoff')){
     notify({sessionUpdate:'state_update',state:'idle',stopReason:'end_turn'});
     notify({sessionUpdate:'state_update',state:'running'});
     reply({messageId:'u'});
     continue;
   }
   reply({messageId:'u'});
   if(params.prompt[0].text.includes('unspecified-stop')){
     notify({sessionUpdate:'state_update',state:'idle',stopReason:params.prompt[0].text.includes('custom')?'_paused':null});
     continue;
   }
   if(params.prompt[0].text.includes('disconnect-after-ack')){
     process.stdout.write('',()=>process.exit(0));
     continue;
   }
   if(params.prompt[0].text.includes('terminal-bytes')){
     notify({sessionUpdate:'terminal_update',terminalId:'test',command:'echo',exitStatus:null});
     const bytes=Buffer.from('a💡');
     for(const chunk of [bytes.subarray(0,2),bytes.subarray(2)])notify({sessionUpdate:'terminal_output_chunk',terminalId:'test',data:chunk.toString('base64')});
     notify({sessionUpdate:'terminal_update',terminalId:'test',exitStatus:{exitCode:0}});
     notify({sessionUpdate:'terminal_output_chunk',terminalId:'test',data:Buffer.from('tail').toString('base64')});
     notify({sessionUpdate:'terminal_update',terminalId:'test',command:'echo'});
   }
   if(params.prompt[0].text.includes('expired-sign-in')){
     notify({sessionUpdate:'state_update',state:'idle',stopReason:'error',error:{code:-32000,message:'credentials expired'}});
     continue;
   }
   if(params.prompt[0].text.includes('withdraw')){
     send({id:'withdrawn',method:'session/request_permission',params:{sessionId,title:'Old question',options:[{kind:'reject_once',optionId:'no',name:'No'}]}});
     send({id:'approval',method:'session/request_permission',params:{sessionId,title:'Other question',options:[{kind:'reject_once',optionId:'no',name:'No'}]}});
     continue;
   }
   if(params.prompt[0].text.includes('child-decision')){
     notify({sessionUpdate:'tool_call_update',toolCallId:'same',title:'Parent tool',kind:'execute',rawInput:{command:'parent command'}});
     notify({sessionUpdate:'subagent_update',sessionId:'researcher',title:'Research'});
     send({id:'approval',method:'session/request_permission',params:{sessionId:'researcher',title:'Child approval',subject:{type:'tool_call',toolCall:{toolCallId:'same',kind:'execute'}},options:[{kind:'reject_once',optionId:'no',name:'No'}]}});
     continue;
   }
   if(params.prompt[0].text.includes('no-subject')){
     send({id:'approval',method:'session/request_permission',params:{sessionId,title:'Use the calendar',options:[{kind:'reject_once',optionId:'no',name:'No'}]}});
     continue;
   }
   if(params.prompt[0].text.includes('changed-files')){
     notify({sessionUpdate:'tool_call_update',toolCallId:'edit',kind:'edit',title:'Edit files',status:'in_progress',content:[{type:'diff',changes:[{operation:'modify',path:'/tmp/example.md'}],patch:{format:'git_patch',text:'@@ -1 +1 @@\\n-before\\n+after'}}]});
     notify({sessionUpdate:'tool_call_content_chunk',toolCallId:'edit',content:{type:'diff',changes:[{operation:'move',oldPath:'/tmp/first',path:'/tmp/second'}]}});
     notify({sessionUpdate:'tool_call_update',toolCallId:'edit',status:'completed'});
   }
   if(params.prompt[0].text.includes('ask-permission')){
     notify({sessionUpdate:'state_update',state:'requires_action'});
     send({id:'approval',method:'session/request_permission',params:{sessionId,title:'Inspect example',subject:{type:'command',command:'pwd',cwd:process.cwd()},options:[{kind:'allow_once',optionId:'yes',name:'Allow'},{kind:'reject_once',optionId:'no',name:'Refuse'}]}});
     continue;
   }
   if(params.prompt[0].text.includes('fail-after-insert')){
     notify({sessionUpdate:'state_update',state:'idle',stopReason:'error',error:{code:-32603,message:'failed after insertion'}});
     continue;
   }
   for(let n=0;n<${extraTools};n++)notify({sessionUpdate:'tool_call_update',toolCallId:'extra-'+n,status:'completed',title:'Read file '+n,kind:'read'});
   notify({sessionUpdate:'agent_message_chunk',messageId:'a',content:{type:'text',text:'hello'}});
   notify({sessionUpdate:'tool_call_update',toolCallId:'call',status:'in_progress',title:'Reading'});
   notify({sessionUpdate:'tool_call_update',toolCallId:'call',status:'completed'});
   if(params.prompt[0].text.includes('wait-for-cancel'))continue;
   notify({sessionUpdate:'state_update',state:'idle',stopReason:'end_turn'});
 }else if(method==='session/close'){
   reply({});
 }else if(method==='session/cancel'){
   if(protocolVersion===1){normalTurn({stopReason:'cancelled'});continue;}
   if(lost)continue;
   if(expireOnCancel){notify({sessionUpdate:'state_update',state:'idle',stopReason:'error',error:{code:-32000,message:'credentials expired'}});continue;}
   if(pendingPrompt){
     send({id:pendingPrompt,error:{code:-32800,message:'cancelled'}});
     pendingPrompt='awaiting-idle';
     continue;
   }
   send({method:'$/cancel_request',params:{requestId:'withdrawn'}});
   notify({sessionUpdate:'state_update',state:'idle',stopReason:'cancelled'});
 }else if(id!=null)send({id,error:{code:-32601,message:'unsupported method'}});
}
`,
  );
  writeFileSync(
    join(local, 'acp-agents.json'),
    JSON.stringify([{ id: 'preview', name: 'Preview', command: 'node', args: [executable] }]),
  );
  const boot = (mode: boolean | 'default') =>
    makeManager(cwd, local, {
      acpPreviewAvailable: !!mode,
      acpPreviewDefault: mode === 'default',
      hostFileAccess: false,
      readDocText,
    });
  const manager = boot(enabled);
  const agent = { source: 'custom', id: 'preview' } as const;
  const open = async (preview = true, prompt?: string) => {
    await manager.init();
    const { threadId } = await manager.createThread({
      agent,
      prompt,
      ...(preview ? { acpPreview: true as const } : {}),
    });
    const info = () => manager.getInfo(threadId);
    await expect
      .poll(() => info()?.status, { timeout: 10000 })
      .toBe(busyOnResume === 'start' || busyOnResume === 'after-reply' ? 'running' : 'ready');
    const events: ThreadEvent[] = [];
    await manager.subscribe(threadId, 0, (frame) => {
      if (frame.op === 'event') events.push(frame.event);
      if (frame.op === 'events') events.push(...frame.events);
    });
    return { threadId, info, events };
  };
  return {
    cwd,
    manager,
    open,
    async restart(mode: boolean | 'default' = false) {
      await manager.destroy();
      const next = boot(mode);
      await next.init();
      return next;
    },
    requests: () =>
      (existsSync(journal) ? readFileSync(journal, 'utf8') : '')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line)),
  };
}

test('a host without preview support rejects explicit preview requests', async () => {
  const { open } = fixture(false);
  await expect(open()).rejects.toThrow('ACP preview is unavailable');
});

test('a one-off preview leaves the next ordinary chat on v1', async () => {
  const { open, requests } = fixture(true);
  const first = await open(false);
  expect(first.info()?.acpPreviewAvailable).toBe(true);
  const trial = await open();
  const next = await open(false);
  for (const chat of [first, trial, next]) expect(chat.info()?.acpPreviewDefault).toBeUndefined();
  expect(first.info()?.acpPreview).toBeUndefined();
  expect(trial.info()?.acpPreview).toBe('v2');
  expect(next.info()?.acpPreview).toBeUndefined();
  expect(
    requests()
      .filter(([m]) => m === 'initialize')
      .map(([, version]) => version),
  ).toEqual([1, 2, 1]);
});

test('the launch default requests v2 for ordinary chats, including a prestarted one', async () => {
  const { open, manager, requests } = fixture('default');
  const first = await open(false);
  expect(first.info()?.acpPreview).toBe('v2');
  expect(first.info()?.acpPreviewDefault).toBe(true);
  manager.startOnIntent({ agent: { source: 'custom', id: 'preview' } }, {});
  await expect
    .poll(() => requests().filter(([m]) => m === 'session/new'), { timeout: 10000 })
    .toHaveLength(2);
  const next = await open(false);
  expect(next.info()?.acpPreview).toBe('v2');
  expect(next.info()?.acpPreviewDefault).toBe(true);
  expect(
    requests()
      .filter(([m]) => m === 'initialize')
      .map(([, version]) => version),
  ).toEqual([2, 2]);
});

test('a default v2 request still reports a v1 fallback and sends the prompt once', async () => {
  const { open, requests } = fixture('default', true);
  const { info, events } = await open(false, 'hello');
  expect(info()?.acpPreview).toBe('v1');
  expect(info()?.acpPreviewDefault).toBe(true);
  expect(events.filter((e) => e.kind === 'user_message')).toMatchObject([
    { beforeReady: true, content: 'hello' },
  ]);
  await expect
    .poll(() => events.some((e) => e.kind === 'turn_ended'), { timeout: 10000 })
    .toBe(true);
  expect(
    requests()
      .filter(([m]) => m === 'initialize')
      .map(([, version]) => version),
  ).toEqual([2, 1]);
  expect(requests().filter(([m]) => m === 'session/prompt')).toHaveLength(1);
});

test.each(['start', 'after-reply'] as const)(
  'agent work at launch (%s) leaves the opening prompt pending until its own turn starts',
  async (timing) => {
    const { manager, open, requests } = fixture('default', false, timing);
    const { threadId, events } = await open(false, 'opening prompt');
    expect(events.some((e) => e.kind === 'turn_started')).toBe(true);
    expect(firstMessageState(events).fate).toBe('pending');
    expect(requests().filter(([m]) => m === 'session/prompt')).toHaveLength(0);
    await manager.renameThread(threadId, 'finish');
    await expect
      .poll(() => events.filter((e) => e.kind === 'turn_ended'), { timeout: 10000 })
      .toHaveLength(2);
    expect(firstMessageState(events).fate).toBe('sent');
    expect(requests().filter(([m]) => m === 'session/prompt')).toHaveLength(1);
  },
);

test.each(['stop', 'replace', 'auth'])(
  'startup work ending with %s leaves the prompt only in recovery',
  async (action) => {
    const { manager, open, requests } = fixture('default', false, 'start');
    const { threadId, events, info } = await open(false, 'original');
    if (action === 'stop') manager.cancel(threadId);
    if (action === 'replace') manager.steerPrompt(threadId, 'replacement');
    if (action === 'auth') await manager.renameThread(threadId, 'auth');
    await expect
      .poll(() => info()?.status, { timeout: 10000 })
      .toBe(action === 'auth' ? 'auth_required' : 'ready');
    await expect.poll(() => firstMessageState(events).fate, { timeout: 3000 }).toBe('unsent');
    expect(info()?.queue).toBeUndefined();
    expect(requests().filter(([method]) => method === 'session/prompt')).toHaveLength(
      action === 'replace' ? 1 : 0,
    );
  },
);

test('agent-initiated work queues a prompt until the agent reports idle', async () => {
  const { open, manager, requests } = fixture(true);
  const { threadId, info, events } = await open();
  await manager.renameThread(threadId, 'begin');
  await expect.poll(() => info()?.status).toBe('running');
  manager.sendPrompt(threadId, 'wait behind the agent');
  expect(info()?.queue).toHaveLength(1);
  expect(requests().filter(([m]) => m === 'session/prompt')).toHaveLength(0);
  await manager.renameThread(threadId, 'finish');
  await expect.poll(() => events.filter((e) => e.kind === 'turn_ended').length).toBe(2);
  expect(requests().filter(([m]) => m === 'session/prompt')).toHaveLength(1);
  expect(info()?.status).toBe('ready');
});

test('agent work during attachment preparation waits without rebuilding or re-echoing the prompt', async () => {
  const started = Promise.withResolvers<void>(),
    ready = Promise.withResolvers<string>();
  let reads = 0;
  const { manager, open, cwd, requests } = fixture(true, false, false, async () => {
    reads++;
    started.resolve();
    return ready.promise;
  });
  writeFileSync(join(cwd, 'notes.md'), 'notes');
  const { threadId, events } = await open();
  manager.sendPrompt(threadId, 'attached', [{ kind: 'file', path: 'notes.md', name: 'notes.md' }]);
  await started.promise;
  await manager.renameThread(threadId, 'begin');
  ready.resolve('attached notes');
  await manager.renameThread(threadId, 'waiting');
  expect(requests().filter(([m]) => m === 'session/prompt')).toHaveLength(0);
  await manager.renameThread(threadId, 'finish');
  await expect
    .poll(() => events.filter((e) => e.kind === 'turn_ended'), { timeout: 10000 })
    .toMatchObject([{ stopReason: 'end_turn' }]);
  expect(events.filter((e) => e.kind === 'user_message')).toHaveLength(1);
  expect(reads).toBe(1);
  expect(requests().filter(([m]) => m === 'session/prompt')).toHaveLength(1);
});

test.each(['lost', 'expire'])(
  'stop during admission preserves unsent input on %s',
  async (state) => {
    const started = Promise.withResolvers<void>();
    const ready = Promise.withResolvers<string>();
    const { manager, open, requests, cwd } = fixture(true, false, false, () => {
      started.resolve();
      return ready.promise;
    });
    writeFileSync(join(cwd, 'notes.md'), 'notes');
    const { threadId, info } = await open();
    manager.sendPrompt(threadId, 'attached', [
      { kind: 'file', path: 'notes.md', name: 'notes.md' },
    ]);
    await started.promise;
    await manager.renameThread(threadId, state);
    ready.resolve('attached notes');
    await manager.renameThread(threadId, 'waiting');
    if (state === 'lost') manager.cancel(threadId);
    else manager.steerPrompt(threadId, 'replace me');
    await expect
      .poll(() => info()?.status, { timeout: 10000 })
      .toBe(state === 'lost' ? 'ready' : 'auth_required');
    expect(info()?.queue).toContainEqual(
      expect.objectContaining({
        held: true,
        content: 'attached',
        attachments: [expect.objectContaining({ path: 'notes.md' })],
      }),
    );
    if (state === 'expire')
      expect(info()?.queue).toContainEqual(
        expect.objectContaining({ held: true, content: 'replace me' }),
      );
    expect(requests().some(([m]) => m === 'session/prompt')).toBe(false);
  },
);

test('a new foreground interval before insertion is acknowledged holds the queue', async () => {
  const { manager, open, requests } = fixture(true);
  const { threadId, info, events } = await open();
  manager.sendPrompt(threadId, 'handoff');
  manager.sendPrompt(threadId, 'next message');
  await expect.poll(() => events.some((e) => e.kind === 'turn_ended')).toBe(true);
  expect(info()?.status).toBe('running');
  expect(info()?.queue).toHaveLength(1);
  await manager.renameThread(threadId, 'finish');
  await expect.poll(() => requests().filter(([m]) => m === 'session/prompt')).toHaveLength(2);
  await expect.poll(() => info()?.status).toBe('ready');
});

test.each(['stop', 'replace', 'auth'])(
  'a waiting opening message stays held on %s',
  async (action) => {
    const { manager, open, requests, restart } = fixture(true, false, true);
    const { threadId, info } = await open();
    manager.sendPrompt(threadId, 'before restart');
    await expect.poll(() => info()?.status).toBe('ready');
    const next = await restart();
    await next.resumeThread(threadId, 'held message');
    await expect.poll(() => next.getInfo(threadId)?.status).toBe('running');
    if (action === 'stop') next.cancel(threadId);
    if (action === 'replace') next.steerPrompt(threadId, 'replacement');
    if (action === 'auth') await next.renameThread(threadId, 'auth');
    await expect
      .poll(() => next.getInfo(threadId)?.status)
      .toBe(action === 'auth' ? 'auth_required' : 'ready');
    expect(next.getInfo(threadId)?.queue).toMatchObject([{ held: true, content: 'held message' }]);
    expect(requests().filter(([m]) => m === 'session/prompt')).toHaveLength(
      action === 'replace' ? 2 : 1,
    );
  },
);

test('a rejected reopen never leaves a queued copy of the draft', async () => {
  const { open, manager, restart } = fixture(true, false, 'reject');
  const { threadId, events } = await open();
  manager.sendPrompt(threadId, 'completed');
  await expect.poll(() => events.some((e) => e.kind === 'turn_ended')).toBe(true);
  const next = await restart();
  await expect(next.resumeThread(threadId, 'keep as draft')).rejects.toThrow();
  expect(next.getInfo(threadId)?.archived).toBe(true);
  expect(next.getInfo(threadId)?.queue).toBeUndefined();
});

test('an unknown resume that returns an auth error holds the queued message', async () => {
  const { manager, open, requests, restart } = fixture(true, false, 'unknown');
  const { threadId, events } = await open();
  manager.sendPrompt(threadId, 'before');
  await expect.poll(() => events.some((e) => e.kind === 'turn_ended')).toBe(true);
  const next = await restart();
  await next.resumeThread(threadId, 'wait');
  await next.renameThread(threadId, 'auth');
  await expect.poll(() => next.getInfo(threadId)?.status).toBe('auth_required');
  expect(next.getInfo(threadId)?.queue).toMatchObject([{ content: 'wait', held: true }]);
  expect(requests().filter(([m]) => m === 'session/prompt')).toHaveLength(1);
});

test('a first message waits on unknown resume state and sends once when idle', async () => {
  const { manager, open, requests, restart } = fixture(true, false, 'unknown');
  const { threadId, info } = await open();
  manager.sendPrompt(threadId, 'before restart');
  await expect.poll(() => info()?.status).toBe('ready');
  const next = await restart();
  await next.resumeThread(threadId, 'from archive');
  expect(next.getInfo(threadId)?.queue).toMatchObject([{ content: 'from archive' }]);
  await expect.poll(() => next.getInfo(threadId)?.status).toBe('ready');
  expect(requests().filter(([m]) => m === 'session/prompt')).toHaveLength(1);
  await next.renameThread(threadId, 'finish');
  await expect.poll(() => requests().filter(([m]) => m === 'session/prompt')).toHaveLength(2);
  await expect.poll(() => next.getInfo(threadId)?.status).toBe('ready');
  await next.closeThread(threadId, { byUser: true });
  expect(requests().filter(([m]) => m === 'session/close')).toHaveLength(1);
});

test('a waiting v1 launch cannot be claimed by a preview', async () => {
  const { manager, open, requests } = fixture(true);
  await manager.init();
  manager.startOnIntent({ agent: { source: 'custom', id: 'preview' } }, {});
  await expect
    .poll(() => requests().some(([m]) => m === 'session/new'), { timeout: 10000 })
    .toBe(true);
  const preview = await open();
  expect(preview.info()?.acpPreview).toBe('v2');
  expect(
    requests()
      .filter(([m]) => m === 'initialize')
      .map(([, v]) => v),
  ).toEqual([1, 2]);
});

test('stop and send waits for idle even when insertion has already been cancelled', async () => {
  const { open, manager, requests } = fixture(true);
  const { threadId, events, info } = await open();
  manager.sendPrompt(threadId, 'wait-before-insert');
  await expect
    .poll(() =>
      events.some(
        (e) => e.kind === 'session_update' && e.update.sessionUpdate === 'agent_thought_chunk',
      ),
    )
    .toBe(true);
  manager.steerPrompt(threadId, 'replacement');
  await expect.poll(() => requests().some(([m]) => m === 'session/cancel')).toBe(true);
  await manager.renameThread(threadId, 'finish');
  await expect.poll(() => requests().filter(([m]) => m === 'session/prompt')).toHaveLength(2);
  await expect.poll(() => info()?.status).toBe('ready');
});

test('only the decision withdrawn by the agent is cancelled', async () => {
  const { open, manager } = fixture(true);
  const { threadId, events, info } = await open();
  manager.sendPrompt(threadId, 'withdraw');
  const questions = () => events.filter((e) => e.kind === 'permission_request');
  await expect.poll(questions).toHaveLength(2);
  manager.cancel(threadId);
  const first = questions().find((e) => e.toolCall.title === 'Old question');
  const other = questions().find((e) => e.toolCall.title === 'Other question');
  if (!first || !other) throw Error('expected both approvals');
  await expect
    .poll(() => events.filter((e) => e.kind === 'permission_resolved'))
    .toMatchObject([{ requestId: first.requestId, reason: 'cancelled' }]);
  await expect
    .poll(() => events.some((e) => e.kind === 'turn_ended' && e.pendingDecisions))
    .toBe(true);
  expect(info()?.status).toBe('awaiting_permission');
  manager.respondPermission(threadId, other.requestId, { kind: 'selected', optionId: 'no' });
  await expect
    .poll(() => events.filter((e) => e.kind === 'permission_resolved'))
    .toMatchObject([
      { requestId: first.requestId },
      { requestId: other.requestId, optionId: 'no' },
    ]);
  await expect.poll(() => info()?.status).toBe('ready');
});

test('an unspecified stop or extension reason ends the interval without inventing success or failure', async () => {
  const { open, manager } = fixture(true);
  const { threadId, events, info } = await open();
  manager.sendPrompt(threadId, 'unspecified-stop');
  manager.sendPrompt(threadId, 'custom unspecified-stop');
  await expect
    .poll(() => events.filter((e) => e.kind === 'turn_ended').map((e) => e.stopReason))
    .toEqual(['unknown', 'unknown']);
  expect(info()?.status).toBe('ready');
});

test('v2 authorization errors after insertion open sign-in', async () => {
  const { open, manager } = fixture(true);
  const { threadId, info } = await open();
  manager.sendPrompt(threadId, 'expired-sign-in');
  await expect.poll(() => info()?.status).toBe('auth_required');
});

test('a child approval names its source and cannot inherit parent tool evidence', async () => {
  const { open, manager } = fixture(true);
  const { threadId, info, events } = await open();
  manager.sendPrompt(threadId, 'child-decision');
  const permission = () => events.find((e) => e.kind === 'permission_request');
  await expect
    .poll(permission, { timeout: 10000 })
    .toMatchObject({ toolCall: { title: 'researcher — Child approval' } });
  const question = permission();
  if (!question) throw Error('missing child permission');
  expect(question.toolCall.toolCallId).not.toBe('same');
  expect(question.toolCall.rawInput).toBeUndefined();
  expect(info()?.status).toBe('running');
  manager.respondPermission(threadId, question.requestId, { kind: 'selected', optionId: 'no' });
  await expect.poll(() => info()?.status).toBe('ready');
});

test('a permission without a subject is still presented and can be refused', async () => {
  const { open, manager } = fixture(true);
  const { threadId, events } = await open();
  manager.sendPrompt(threadId, 'no-subject');
  const asked = () => events.find((e) => e.kind === 'permission_request');
  await expect.poll(asked).toMatchObject({ toolCall: { title: 'Use the calendar' } });
  const request = asked();
  if (!request) throw new Error('Permission request missing');
  manager.respondPermission(threadId, request.requestId, { kind: 'selected', optionId: 'no' });
  await expect.poll(() => events.some((e) => e.kind === 'turn_ended')).toBe(true);
});

test('file edits retain their paths and a patch is optional, including streamed moves', async () => {
  const { open, manager } = fixture(true);
  const { threadId, events } = await open();
  manager.sendPrompt(threadId, 'changed-files');
  await expect.poll(() => events.some((e) => e.kind === 'turn_ended')).toBe(true);
  expect(
    events.find((e) => e.kind === 'session_update' && e.update.sessionUpdate === 'tool_call'),
  ).toMatchObject({ preview: true });
  const updates = events.flatMap((e) =>
    e.kind === 'session_update' && 'toolCallId' in e.update && e.update.toolCallId === 'edit'
      ? [e.update]
      : [],
  );
  expect(updates[0]).toMatchObject({
    locations: [{ path: '/tmp/example.md' }],
    content: [
      { _meta: { patchFormat: 'git_patch' }, content: { text: '@@ -1 +1 @@\n-before\n+after' } },
    ],
  });
  expect(updates[1]).toMatchObject({
    locations: [{ path: '/tmp/first' }, { path: '/tmp/second' }],
  });
});

test('an agent terminal streams split UTF-8 without executing a client command', async () => {
  const { open, manager } = fixture(true);
  const { threadId, events } = await open();
  manager.sendPrompt(threadId, 'terminal-bytes');
  await expect.poll(() => events.some((e) => e.kind === 'turn_ended')).toBe(true);
  expect(events.filter((e) => e.kind === 'terminal_created')).toHaveLength(1);
  expect(
    events
      .filter((e) => e.kind === 'terminal_output')
      .map((e) => e.chunk)
      .join(''),
  ).toBe('a💡tail');
  expect(events.find((e) => e.kind === 'terminal_exit')).toMatchObject({
    exitCode: 0,
    terminalId: 'agent:test',
  });
});

test('preview model selection and permission decisions are sent using v2 shapes', async () => {
  const { open, manager } = fixture(true);
  const { threadId, events, info } = await open();
  expect(await manager.setConfigOption(threadId, 'model', 'two')).toBe(true);
  expect(info()?.configOptions?.[0]?.currentValue).toBe('two');
  manager.sendPrompt(threadId, 'ask-permission');
  const permission = () => events.find((e) => e.kind === 'permission_request');
  await expect
    .poll(permission)
    .toMatchObject({ toolCall: { kind: 'execute', rawInput: { command: 'pwd' } } });
  expect(info()?.status).toBe('awaiting_permission');
  const asked = permission();
  if (!asked) throw new Error('missing permission');
  manager.respondPermission(threadId, asked.requestId, { kind: 'selected', optionId: 'no' });
  await expect.poll(() => events.some((e) => e.kind === 'turn_ended')).toBe(true);
  expect(events).toContainEqual(
    expect.objectContaining({
      kind: 'session_update',
      update: expect.objectContaining({ content: { type: 'text', text: 'no' } }),
    }),
  );
});

test('an error after insertion is not a reason to replay a prompt or downgrade', async () => {
  const { open, manager, requests } = fixture(true);
  const { threadId, info } = await open();
  manager.sendPrompt(threadId, 'fail-after-insert');
  await expect.poll(() => info()?.status).toBe('error');
  expect(info()?.acpPreview).toBe('v2');
  expect(requests().filter(([method]) => method === 'session/prompt')).toHaveLength(1);
  expect(requests().filter(([method]) => method === 'initialize')).toHaveLength(1);
});

test('a v1 selection reconnects before setup and never sends a duplicate message', async () => {
  const { open, manager, requests } = fixture(true, true);
  const { threadId, info, events } = await open();
  expect(info()?.acpPreview).toBe('v1');
  expect(events.filter((e) => e.kind === 'status').map((e) => e.status)).not.toContain('exited');
  manager.sendPrompt(threadId, 'test');
  await expect.poll(() => events.some((e) => e.kind === 'turn_ended')).toBe(true);
  expect(requests()).toEqual([
    ['initialize', 2],
    ['initialize', 1],
    ['session/new', null],
    ['created', expect.stringMatching(/^preview-\d+$/)],
    ['session/prompt', null],
  ]);
});

test('the same agent runs v1 and v2 turns concurrently and cancellation stays local', async () => {
  const { manager, open } = fixture(true);
  const [normal, preview] = await Promise.all([open(false), open()]);
  manager.sendPrompt(normal.threadId, 'hold-v1');
  manager.sendPrompt(preview.threadId, 'wait-for-cancel');
  const messages = (events: ThreadEvent[]) =>
    events.flatMap((event) =>
      event.kind === 'session_update' &&
      event.update.sessionUpdate === 'agent_message_chunk' &&
      event.update.content.type === 'text'
        ? [event.update.content.text]
        : [],
    );
  await expect.poll(() => messages(normal.events)).toEqual(['normal answer']);
  await expect.poll(() => messages(preview.events)).toEqual(['hello']);
  expect(normal.info()?.status).toBe('running');
  expect(preview.info()?.status).toBe('running');
  manager.cancel(preview.threadId);
  await expect.poll(() => preview.info()?.status).toBe('ready');
  expect(normal.info()?.status).toBe('running');
  manager.cancel(normal.threadId);
  await expect.poll(() => normal.info()?.status).toBe('ready');
  for (const { events } of [normal, preview]) {
    await expect
      .poll(() => events.filter((e) => e.kind === 'turn_ended').map((e) => e.stopReason))
      .toEqual(['cancelled']);
    expect(events.filter((e) => e.kind === 'user_message')).toHaveLength(1);
  }
});

test('enabling the launch default does not upgrade a saved v1 chat', async () => {
  const { open, manager, restart, requests } = fixture(true);
  const { threadId, events } = await open(false);
  manager.sendPrompt(threadId, 'remember this');
  await expect
    .poll(() => events.some((e) => e.kind === 'turn_ended'), { timeout: 10000 })
    .toBe(true);
  await manager.closeThread(threadId);
  const next = await restart('default');
  await next.resumeThread(threadId);
  await expect.poll(() => next.getInfo(threadId)?.status, { timeout: 10000 }).toBe('ready');
  expect(next.getInfo(threadId)?.acpPreview).toBeUndefined();
  expect(next.getInfo(threadId)?.acpPreviewAvailable).toBe(true);
  expect(next.getInfo(threadId)?.acpPreviewDefault).toBe(true);
  expect(
    requests()
      .filter(([m]) => m === 'initialize')
      .map(([, version]) => version),
  ).toEqual([1, 1]);
});

test('restart with preview disabled keeps each saved protocol and defaults new chats to v1', async () => {
  const { manager, open, restart, requests } = fixture(true);
  const ids: string[] = [];
  for (const preview of [false, true]) {
    const { threadId, events } = await open(preview);
    manager.sendPrompt(threadId, 'remember this');
    await expect.poll(() => events.some((e) => e.kind === 'turn_ended')).toBe(true);
    await manager.closeThread(threadId);
    ids.push(threadId);
  }
  const next = await restart();
  for (const id of ids) {
    expect(next.getInfo(id)?.acpPreviewAvailable).toBeUndefined();
    await next.resumeThread(id);
    await expect.poll(() => next.getInfo(id)?.status).toBe('ready');
    const log: ThreadEvent[] = [];
    await next.subscribe(id, 0, (frame) => {
      if (frame.op === 'events') log.push(...frame.events);
    });
    expect(log.filter((e) => e.kind === 'user_message')).toHaveLength(1);
    expect(next.getInfo(id)?.acpPreview).toBe(id === ids[1] ? 'v2' : undefined);
    if (id === ids[1]) {
      expect(log).toContainEqual(
        expect.objectContaining({ kind: 'terminal_output', chunk: 'before reconnect' }),
      );
      expect(log).toContainEqual(
        expect.objectContaining({
          kind: 'session_update',
          update: expect.objectContaining({
            toolCallId: expect.stringMatching(/:remote-tool$/),
            title: 'Offline work',
          }),
        }),
      );
      expect(next.updateBlockers()).toContainEqual(
        expect.objectContaining({ threadId: id, why: 'working' }),
      );
      expect(log.filter((e) => e.kind === 'terminal_output').at(-1)).toMatchObject({
        chunk: 'after reconnect',
      });
      expect(
        log
          .flatMap((e) =>
            e.kind === 'session_update' && 'toolCallId' in e.update ? [e.update] : [],
          )
          .at(-1),
      ).toMatchObject({ title: 'Latest work' });
      await next.renameThread(id, 'child');
      await expect
        .poll(() => log.find((e) => e.kind === 'permission_request'), { timeout: 10000 })
        .toMatchObject({ toolCall: { title: 'resumed-child — Approve research' } });
      expect(log).toContainEqual(
        expect.objectContaining({
          kind: 'session_update',
          update: expect.objectContaining({
            messageId: 'a',
            _meta: expect.objectContaining({ replaceMessage: true }),
            content: { type: 'text', text: 'hello finished offline' },
          }),
        }),
      );
    }
  }
  const idsFor = (kind: string) =>
    requests()
      .filter(([m]) => m === kind)
      .map(([, id]) => id);
  expect(idsFor('resumed')).toEqual(idsFor('created'));
  const fresh = await next.createThread({ agent: { source: 'custom', id: 'preview' } });
  await expect.poll(() => next.getInfo(fresh.threadId)?.status).toBe('ready');
  expect(
    requests()
      .filter(([m]) => m === 'initialize')
      .map(([, v]) => v),
  ).toEqual([1, 2, 1, 2, 1]);
  expect(requests().filter(([m]) => m === 'session/prompt')).toHaveLength(2);
});

test('a disconnect after acceptance restores the active turn without submitting the prompt again', async () => {
  const { manager, open, requests, restart } = fixture(true, false, true);
  const { threadId, info } = await open();
  manager.sendPrompt(threadId, 'disconnect-after-ack');
  await expect.poll(() => info()?.status, { timeout: 10000 }).toBe('error');
  const next = await restart();
  await next.resumeThread(threadId);
  await expect.poll(() => next.getInfo(threadId)?.status).toBe('running');
  next.cancel(threadId);
  await expect.poll(() => next.getInfo(threadId)?.status).toBe('ready');
  expect(requests().filter(([m]) => m === 'session/prompt')).toHaveLength(1);
});

test('a preview runs beside a normal thread, waits for idle and resumes on its original protocol', async () => {
  const { open, manager, requests } = fixture(true);
  const [normal, preview] = await Promise.all([open(false), open()]);
  expect(normal.info()?.acpPreview).toBeUndefined();
  const { threadId, info, events } = preview;
  expect(info()?.acpPreview).toBe('v2');
  expect(info()?.availableCommands?.map((c) => c.name)).toEqual(['review']);
  expect(info()?.configOptions?.[0]?.id).toBe('model');
  expect(requests()).toContainEqual(['session/options', null]);
  expect((await manager.renameThread(threadId, 'Trial')).title).toBe('Trial saved');
  manager.sendPrompt(threadId, 'wait-for-cancel');
  await expect
    .poll(() =>
      events.some(
        (e) => e.kind === 'session_update' && e.update.sessionUpdate === 'agent_message_chunk',
      ),
    )
    .toBe(true);
  expect(info()?.status).toBe('running');
  expect(events.some((e) => e.kind === 'turn_ended')).toBe(false);
  manager.cancel(threadId);
  await expect
    .poll(() => events.some((e) => e.kind === 'turn_ended' && e.stopReason === 'cancelled'))
    .toBe(true);
  manager.sendPrompt(threadId, 'another message');
  await expect
    .poll(() => events.some((e) => e.kind === 'turn_ended' && e.stopReason === 'end_turn'))
    .toBe(true);
  expect(events.filter((e) => e.kind === 'user_message')).toHaveLength(2);
  expect(
    events.filter(
      (e) => e.kind === 'session_update' && e.update.sessionUpdate === 'user_message_chunk',
    ),
  ).toHaveLength(0);
  expect(
    events.some((e) => e.kind === 'session_update' && e.update.sessionUpdate === 'tool_call'),
  ).toBe(true);
  await manager.closeThread(threadId);
  await manager.resumeThread(threadId);
  expect(info()?.acpPreview).toBe('v2');
  expect(
    requests()
      .filter(([method]) => method === 'initialize')
      .at(-1),
  ).toEqual(['initialize', 2]);
  expect(requests().filter(([method]) => method === 'session/resume')).toHaveLength(1);
});

test('a saved preview turn with more than 512 events still requests replay and recovers its offline completion', async () => {
  const { manager, open, restart, requests } = fixture(true, false, false, undefined, 520);
  const { threadId, events } = await open();
  manager.sendPrompt(threadId, 'remember this');
  await expect
    .poll(() => events.some((e) => e.kind === 'turn_ended'), { timeout: 15_000 })
    .toBe(true);
  await manager.closeThread(threadId);

  const next = await restart();
  await next.resumeThread(threadId);
  await expect.poll(() => next.getInfo(threadId)?.status, { timeout: 15_000 }).toBe('ready');
  const resumed: ThreadEvent[] = [];
  await next.subscribe(threadId, 0, (frame) => {
    if (frame.op === 'events') resumed.push(...frame.events);
  });

  expect(requests().filter(([m]) => m === 'session/prompt')).toHaveLength(1);
  expect(
    resumed.flatMap((e) =>
      e.kind === 'session_update' &&
      e.update.sessionUpdate === 'agent_message_chunk' &&
      e.update.content.type === 'text'
        ? [[e.update.messageId, e.update.content.text]]
        : [],
    ),
  ).toEqual([
    ['a', 'hello'],
    ['a', 'hello finished offline'],
  ]);
});
