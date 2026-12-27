import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, renameSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fixture, id } from '../support/fixture.mjs';

// The SQLite fixture exercises the Apple adapter only. No system library is opened.
const apple = { skip:process.platform === 'win32' };
const mac = { skip:process.platform !== 'darwin' };
const single = 'Allow once';
const chat = 'Always allow in this chat';
const every = 'Always allow in every chat';
const accepted = approval => ({ action:'accept', content:{approval} });

function checkChoices(schema) {
  assert.deepEqual(schema.required,['approval']);
  assert.equal(schema.properties.approval.type,'string');
  assert.equal(schema.properties.approval.default,single);
  assert.deepEqual(schema.properties.approval.enum,[single,chat,every]);
}

// Multiple independent servers may share the same test user's home and library.
function sandbox(t) {
  const library = fixture();
  const stops = [];
  t.after(async () => {
    await Promise.all(stops.map(stop => stop()));
    rmSync(library.root,{recursive:true,force:true});
  });
  return {...library,stops};
}

function transport(t, local = sandbox(t)) {
  const {root,file} = local;
  const child = spawn(process.execPath, ['src/server.mjs'], {
    cwd:join(import.meta.dirname,'..','plugins','photos'), timeout:15_000,
    env:{...process.env, PHOTOS_LIBRARY_PATH:root, PHOTOS_PICTURES_DIR:join(root,'Pictures'),
      HOME:root, USERPROFILE:root, LOCALAPPDATA:root}
  });
  const closed = once(child,'close');
  const lines = createInterface({input:child.stdout})[Symbol.asyncIterator]();
  const stop = () => { if (!child.killed) child.kill(); return closed; };
  local.stops.push(stop);
  const send = data => child.stdin.write(JSON.stringify({jsonrpc:'2.0',...data}) + '\n');
  async function receive() {
    const line = await lines.next();
    assert.ok(!line.done,'Photos server exited while waiting for a reply');
    return JSON.parse(line.value);
  }
  let seq = 0;
  function request(method,params) {
    send({id:++seq,method,params});
    return seq;
  }
  async function result(call) {
    const msg = await receive();
    assert.equal(msg.id,call);
    assert.equal(msg.error,undefined);
    return msg.result;
  }
  return {file,stop,send,receive,request,result};
}

async function client(t,local) {
  const {file,stop,send,receive,request,result} = transport(t,local);
  const preview = (threadId,mediaId = id(1)) => request('tools/call',{
    name:'read_image', arguments:{id:mediaId}, _meta:{threadId}
  });
  async function prompt(threadId,mediaId) {
    const call = preview(threadId,mediaId);
    const msg = await receive();
    assert.equal(msg.method,'elicitation/create');
    assert.ok(msg.id != null);
    assert.equal(msg.params.mode,'form');
    return {call,params:msg.params,reply:result => send({id:msg.id,result})};
  }
  await result(request('initialize',{
    protocolVersion:'2025-06-18', capabilities:{elicitation:{form:{}}},
    clientInfo:{name:'preview-test',version:'1'}
  }));
  send({method:'notifications/initialized'});
  return {file,stop,send,prompt,preview,result,ping:() => result(request('ping',{}))};
}

// Newer clients discover capabilities and resume a tool call with its input
// responses. No initialize message or server-to-client JSON-RPC call is needed.
async function modernClient(t,local) {
  const {file,stop,request,result} = transport(t,local);
  const _meta = {
    threadId:'chat-A', 'io.modelcontextprotocol/protocolVersion':'2026-07-28',
    'io.modelcontextprotocol/clientCapabilities':{elicitation:{form:{}}}
  };
  const discovery = await result(request('server/discover',{_meta}));
  assert.ok(discovery.supportedVersions.includes(_meta['io.modelcontextprotocol/protocolVersion']));
  const params = {name:'read_image',arguments:{id:id(1),max_size:512},_meta};
  const call = input => result(request('tools/call',{...params,...input}));
  async function prompt(approval = single) {
    const first = await call();
    assert.equal(first.resultType,'input_required');
    assert.ok(first.requestState);
    const form = first.inputRequests.preview;
    assert.equal(form.method,'elicitation/create');
    assert.equal(form.params.mode,'form');
    assert.match(form.params.message,/Sun_100%\.png/);
    checkChoices(form.params.requestedSchema);
    assert.ok(!first.content?.some(part => part.type === 'image'));
    return {requestState:first.requestState,inputResponses:{preview:accepted(approval)}};
  }
  async function reset() {
    const result = await call({name:'reset_preview_approvals',arguments:{}});
    assert.deepEqual(result.structuredContent,{reset:true});
  }
  return {file,stop,params,call,prompt,reset};
}

function denied(result) {
  assert.equal(result.isError,true);
  assert.ok(result.content.every(part => part.type === 'text'));
}

function jpeg(result) {
  assert.equal(result.content.length,1);
  const [image] = result.content;
  assert.equal(image.type,'image');
  assert.equal(image.mimeType,'image/jpeg');
  assert.equal(Buffer.from(image.data,'base64').readUInt16BE(0),0xffd8);
}

test('only a visible item in a real request triggers a photo-specific form', apple, async t => {
  const c = await client(t);
  c.send({method:'tools/call',params:{name:'read_image',arguments:{id:id(1)}}});
  await c.ping(); // A notification must produce neither an image nor a prompt.
  denied(await c.result(c.preview('chat-A',id(4))));
  const {call,params,reply} = await c.prompt('chat-A');
  assert.match(params.message,/Sun_100%\.png/);
  assert.match(params.message,/200\s*×\s*150/);
  assert.doesNotMatch(params.message,/originals|Mock Photos|Private\.png/);
  checkChoices(params.requestedSchema);
  reply({action:'decline',content:null});
  denied(await c.result(call));
});

test('cancel, invalid consent and late or unrelated replies never grant a preview', apple, async t => {
  const c = await client(t);
  const first = await c.prompt('chat-A');
  c.send({id:'unrelated-response',result:accepted(every)});
  await c.ping(); // Also verifies the server remains responsive while waiting.
  c.send({method:'notifications/cancelled',params:{requestId:first.call}});
  denied(await c.result(first.call));
  first.reply(accepted(every));
  await c.ping();
  for (const answer of [
    {action:'cancel',content:null}, {action:'decline',content:{approval:every}},
    {action:'accept',content:null}, {action:'accept',content:{}}, {action:'accept',content:{always:true}},
    accepted(true), accepted('true'), accepted([every]), accepted(every+' '),
    {action:'accept',content:{approval:every,extra:true}}
  ]) {
    const {call,reply} = await c.prompt('chat-A');
    reply(answer);
    denied(await c.result(call));
  }
});

test('a photo hidden while the form is open cannot be shared or grant future access', apple, async t => {
  const c = await client(t);
  const {call,reply} = await c.prompt('chat-A');
  const db = new DatabaseSync(c.file);
  try { db.exec('UPDATE ZASSET SET ZHIDDEN=1 WHERE Z_PK=1'); }
  finally { db.close(); }
  reply(accepted(every));
  denied(await c.result(call));
  const retry = await c.prompt('chat-A',id(3));
  retry.reply({action:'decline'});
  denied(await c.result(retry.call));
});

test('one-time consent expires immediately and remembered consent stays in one chat', mac, async t => {
  const local = sandbox(t);
  const c = await client(t,local);
  for (const choice of [single,chat]) {
    const {call,reply} = await c.prompt('chat-A');
    reply(accepted(choice));
    jpeg(await c.result(call));
  }
  jpeg(await c.result(c.preview('chat-A')));
  const other = await c.prompt('chat-B');
  other.reply({action:'decline',content:null});
  denied(await c.result(other.call));
  await c.stop();
  const restarted = await modernClient(t,local);
  await restarted.prompt();
});

test('without a chat ID a preview always needs explicit one-time consent', mac, async t => {
  const c = await client(t);
  const once = await c.prompt();
  assert.equal(once.params.requestedSchema.properties.approval,undefined);
  assert.equal(once.params.requestedSchema.properties.show.type,'boolean');
  once.reply({action:'accept',content:{show:true}});
  jpeg(await c.result(once.call));
  const again = await c.prompt();
  again.reply(accepted(every));
  denied(await c.result(again.call));
});

test('a resumed tool call can use one-time approval exactly once', mac, async t => {
  const c = await modernClient(t);
  const resume = await c.prompt();
  const result = await c.call(resume);
  assert.equal(result.resultType,'complete');
  jpeg(result);
  denied(await c.call(resume));
  const next = await c.prompt();
  assert.notDeepEqual(next.requestState,resume.requestState);
  denied(await c.call({...next,inputResponses:{preview:{action:'decline',content:null}}}));
  denied(await c.call(next));
});

test('every-chat approval survives a restart, still requires a host chat and can be revoked', mac, async t => {
  const local = sandbox(t);
  const initial = await modernClient(t,local);
  jpeg(await initial.call(await initial.prompt(every)));
  await initial.stop();

  const restarted = await client(t,local);
  jpeg(await restarted.result(restarted.preview('chat-B')));
  const unknown = await restarted.prompt();
  assert.equal(unknown.params.requestedSchema.properties.show.type,'boolean');
  unknown.reply(accepted(every));
  denied(await restarted.result(unknown.call));
  denied(await restarted.result(restarted.preview('chat-B',id(4))));

  const other = await modernClient(t,local);
  jpeg(await other.call());
  denied(await other.call({_meta:{...other.params._meta,'io.modelcontextprotocol/clientCapabilities':{}}}));
  await other.reset();
  const next = await restarted.prompt('chat-B');
  next.reply({action:'decline'});
  denied(await restarted.result(next.call));
  const fresh = await modernClient(t,local);
  await fresh.prompt();
});

test('reset invalidates active chats and outstanding requests in other servers', mac, async t => {
  const local = sandbox(t);
  const active = await modernClient(t,local);
  const pending = await modernClient(t,local);
  const owner = await modernClient(t,local);
  jpeg(await active.call(await active.prompt(chat)));
  jpeg(await active.call());
  const stale = await pending.prompt(every);
  const own = await owner.prompt(every);
  await owner.reset();
  denied(await pending.call(stale));
  denied(await owner.call(own));
  await active.prompt();
});

test('reset does not open a library or accept arguments to grant access', async t => {
  const c = await modernClient(t);
  renameSync(c.file,c.file+'.unavailable');
  denied(await c.call({name:'reset_preview_approvals',arguments:{approval:every}}));
  await c.reset();
});

test('invalid or redirected preference files cannot grant access', apple, async t => {
  const local = sandbox(t);
  const c = await modernClient(t,local);
  const file = join(local.root,'Library','Application Support','Photos for Codex','preview-approval.sqlite');
  const once = await c.prompt();
  denied(await c.call({...once,inputResponses:{preview:{action:'cancel'}}}));
  assert.equal(existsSync(file),false);
  await c.reset();
  const db = new DatabaseSync(file);
  try { db.exec("UPDATE approval SET revision='invalid', allowed=1"); }
  finally { db.close(); }
  denied(await c.call());
  renameSync(file,file+'.old');
  symlinkSync(local.file,file);
  denied(await c.call());
  denied(await c.call({name:'reset_preview_approvals',arguments:{}}));
});

test('a failed preview never saves the requested every-chat choice', apple, async t => {
  const c = await client(t);
  const edited = await c.prompt('chat-A',id(3));
  edited.reply(accepted(every));
  denied(await c.result(edited.call));
  const next = await c.prompt('chat-B');
  next.reply({action:'decline'});
  denied(await c.result(next.call));
});

test('resumed previews reject forged state and changes to chat, photo or resolution', apple, async t => {
  const c = await modernClient(t);
  // Give the second item a usable original so the wrong-ID case cannot pass
  // simply because edited previews are unavailable.
  const db = new DatabaseSync(c.file);
  try { db.exec('UPDATE ZASSET SET ZADJUSTMENTSSTATE=0 WHERE Z_PK=3'); }
  finally { db.close(); }
  for (const changes of [
    {requestState:'unknown-state'},
    {_meta:{...c.params._meta,threadId:'chat-B'}},
    {arguments:{...c.params.arguments,id:id(3)}},
    {arguments:{...c.params.arguments,max_size:1024}}
  ]) {
    const resume = await c.prompt(every);
    denied(await c.call({...resume,...changes}));
  }
});
