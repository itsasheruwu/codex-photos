import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fixture, id } from '../support/fixture.mjs';

// The SQLite fixture exercises the Apple adapter only. No system library is opened.
const apple = { skip:process.platform === 'win32' };
const mac = { skip:process.platform !== 'darwin' };
const accepted = always => ({ action:'accept', content:{always} });

function transport(t) {
  const {root,file} = fixture();
  const child = spawn(process.execPath, ['src/server.mjs'], {
    cwd:join(import.meta.dirname,'..','plugins','photos'), timeout:15_000,
    env:{...process.env, PHOTOS_LIBRARY_PATH:root}
  });
  const closed = once(child,'close');
  const lines = createInterface({input:child.stdout})[Symbol.asyncIterator]();
  t.after(async () => {
    child.kill();
    await closed;
    rmSync(root,{recursive:true,force:true});
  });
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
  return {file,send,receive,request,result};
}

async function client(t) {
  const {file,send,receive,request,result} = transport(t);
  const preview = (threadId,mediaId = id(1)) => request('tools/call',{
    name:'read_image', arguments:{id:mediaId}, _meta:{threadId}
  });
  async function prompt(threadId) {
    const call = preview(threadId);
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
  return {file,send,prompt,preview,result,ping:() => result(request('ping',{}))};
}

// Newer clients discover capabilities and resume a tool call with its input
// responses. No initialize message or server-to-client JSON-RPC call is needed.
async function modernClient(t) {
  const {file,request,result} = transport(t);
  const _meta = {
    threadId:'chat-A', 'io.modelcontextprotocol/protocolVersion':'2026-07-28',
    'io.modelcontextprotocol/clientCapabilities':{elicitation:{form:{}}}
  };
  const discovery = await result(request('server/discover',{_meta}));
  assert.ok(discovery.supportedVersions.includes(_meta['io.modelcontextprotocol/protocolVersion']));
  const params = {name:'read_image',arguments:{id:id(1),max_size:512},_meta};
  const call = input => result(request('tools/call',{...params,...input}));
  async function prompt() {
    const first = await call();
    assert.equal(first.resultType,'input_required');
    assert.ok(first.requestState);
    const form = first.inputRequests.preview;
    assert.equal(form.method,'elicitation/create');
    assert.equal(form.params.mode,'form');
    assert.match(form.params.message,/Sun_100%\.png/);
    assert.equal(form.params.requestedSchema.properties.always.default,false);
    assert.ok(!first.content?.some(part => part.type === 'image'));
    return {requestState:first.requestState,inputResponses:{preview:accepted(false)}};
  }
  return {file,params,call,prompt};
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
  const field = params.requestedSchema.properties.always;
  assert.equal(field.type,'boolean');
  assert.equal(field.title,'Always allow previews in this chat');
  assert.equal(field.default,false);
  reply({action:'decline',content:null});
  denied(await c.result(call));
});

test('cancel, invalid consent and late or unrelated replies never grant a preview', apple, async t => {
  const c = await client(t);
  const first = await c.prompt('chat-A');
  c.send({id:'unrelated-response',result:accepted(true)});
  await c.ping(); // Also verifies the server remains responsive while waiting.
  c.send({method:'notifications/cancelled',params:{requestId:first.call}});
  denied(await c.result(first.call));
  first.reply(accepted(true));
  await c.ping();
  for (const answer of [{action:'cancel',content:null},accepted('true'),{action:'accept',content:null}]) {
    const {call,reply} = await c.prompt('chat-A');
    reply(answer);
    denied(await c.result(call));
  }
});

test('a photo hidden while the form is open cannot be shared', apple, async t => {
  const c = await client(t);
  const {call,reply} = await c.prompt('chat-A');
  const db = new DatabaseSync(c.file);
  try { db.exec('UPDATE ZASSET SET ZHIDDEN=1 WHERE Z_PK=1'); }
  finally { db.close(); }
  reply(accepted(false));
  denied(await c.result(call));
});

test('one-time consent expires immediately and remembered consent stays in one chat', mac, async t => {
  const c = await client(t);
  for (const remember of [false,true]) {
    const {call,reply} = await c.prompt('chat-A');
    reply(accepted(remember));
    jpeg(await c.result(call));
  }
  jpeg(await c.result(c.preview('chat-A')));
  const other = await c.prompt('chat-B');
  other.reply({action:'decline',content:null});
  denied(await c.result(other.call));
});

test('without a chat ID a preview always needs explicit one-time consent', mac, async t => {
  const c = await client(t);
  const once = await c.prompt();
  assert.equal(once.params.requestedSchema.properties.always,undefined);
  assert.equal(once.params.requestedSchema.properties.show.type,'boolean');
  once.reply({action:'accept',content:{show:true}});
  jpeg(await c.result(once.call));
  const again = await c.prompt();
  again.reply(accepted(true));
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
    const resume = await c.prompt();
    denied(await c.call({...resume,...changes}));
  }
});
