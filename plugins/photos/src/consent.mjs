import { randomUUID } from 'node:crypto';
import { PhotoError, withLibrary } from './library.mjs';
import { runTool } from './tools.mjs';
import { previewSettings, setEveryChat } from './preview-settings.mjs';

// Keep raw paths, captions and identifiers out of the prompt. Use only library
// values, never labels or permission decisions supplied as tool arguments.
function describe({ db, source }, id) {
  const row = db.prepare('SELECT id,filename,taken,width,height,favorite,kind FROM media WHERE id=?').get(id);
  if (!row) throw new PhotoError('Item unavailable. Search for a visible media ID first.');
  const filename = String(row.filename || '').split(/[\\/]/).pop()
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu,' ').replace(/[<>\x60[\]]/g,'_').trim();
  const label = (filename.length > 100 ? filename.slice(0,75) + '…' + filename.slice(-20) : filename) ||
    (row.kind === 'video' ? 'Video' : 'Photo');
  const date = new Date(row.taken * 1000);
  const details = [];
  if (row.taken != null && Number.isFinite(date.valueOf())) {
    const day = date.toLocaleDateString('en-US', {month:'long',day:'numeric',year:'numeric'});
    const time = date.toLocaleTimeString('en-US', {hour:'numeric',minute:'2-digit',hour12:true});
    details.push(day + ' at ' + time);
  }
  if (row.width > 0 && row.height > 0) {
    details.push(Number(row.width).toLocaleString('en-US') + ' × ' + Number(row.height).toLocaleString('en-US'));
  }
  return {
    identity:JSON.stringify([source,row]),
    message:['Allow Photos to show this image in the chat?', label + (row.favorite ? ' ❤️' : ''), details.join(' · ')]
      .filter(Boolean).join('\n')
  };
}

const skipped = 'Preview skipped. No image shared. Do not retry unless the user asks again.';
const record = obj => obj && typeof obj === 'object' && !Array.isArray(obj);

function supportsForms(caps) {
  const e = caps?.elicitation;
  return record(e) && (record(e.form) || Object.keys(e).length === 0);
}

const choices = ['Allow once', 'Always allow in this chat', 'Always allow in every chat'];
const [once, thisChat, everyChat] = choices;

function confirm(result, thread) {
  const body = result?.content;
  if (result?.action !== 'accept' || !record(body) || Object.keys(body).length !== 1)
    throw new PhotoError(skipped);
  if (!thread && Object.hasOwn(body,'show') && body.show === true) return once;
  if (thread && Object.hasOwn(body,'approval') && choices.includes(body.approval)) return body.approval;
  throw new PhotoError(skipped);
}

export function previewConsent(send, timeoutMs = 110_000) {
  const pending = new Map();
  const allowed = new Map();
  let legacyForms = false;

  function take(key) {
    const p = pending.get(key);
    if (!p) return;
    clearTimeout(p.timer);
    pending.delete(key);
    return p;
  }
  function expire(key) { take(key)?.resolve?.(null); }
  function clearApprovals() {
    for (const key of pending.keys()) expire(key);
    allowed.clear();
  }
  function reset() {
    clearApprovals();
    legacyForms = false;
  }
  return {
    reset,
    revoke() {
      clearApprovals();
      setEveryChat(false);
      return {reset:true};
    },
    initialize(caps) { reset(); legacyForms = supportsForms(caps); },
    reply(msg) {
      if (pending.get(msg.id)?.resolve) take(msg.id).resolve(Object.hasOwn(msg,'error') ? null : msg.result);
    },
    cancel(callId) {
      for (const [key,p] of pending) if (p.callId === callId) expire(key);
    },
    async read(callId, params) {
      const {arguments:args, _meta:meta, requestState, inputResponses} = params;
      const modern = meta?.['io.modelcontextprotocol/protocolVersion'] === '2026-07-28';
      if (!(modern ? supportsForms(meta['io.modelcontextprotocol/clientCapabilities']) : legacyForms)) {
        throw new PhotoError('Preview requires an MCP client with confirmation forms. No image shared.');
      }
      // Only the host may supply the thread, never a model-controlled tool argument.
      const key = meta?.threadId;
      const thread = typeof key === 'string' && key.trim() && key.length <= 256 ? key : null;
      const read = lib => runTool(lib, 'read_image', args);
      const scope = JSON.stringify([thread,args.id,args.max_size ?? 1024]);
      let item, answer, revision;
      if (requestState !== undefined || inputResponses !== undefined) {
        // A modern retry must redeem one outstanding, unexpired request. Keep
        // the identity in this process and give the client only a random handle.
        const p = modern && take(requestState);
        if (!p || p.resolve || p.scope !== scope || Date.now() >= p.expires) {
          if (p?.resolve) p.resolve(null);
          throw new PhotoError(skipped);
        }
        item = p.item;
        revision = p.revision;
        answer = inputResponses?.preview;
      } else {
        const state = previewSettings();
        revision = state.revision;
        if (thread && (state.everyChat || (allowed.has(thread) && allowed.get(thread) === revision))) {
          const image = withLibrary(read);
          if (previewSettings().revision !== revision) throw new PhotoError(skipped);
          return image;
        }
        if (pending.size >= 16 || [...pending.values()].some(p => p.callId === callId)) {
          throw new PhotoError('Another preview is awaiting confirmation.');
        }
        // Close the read transaction before waiting for a person.
        item = withLibrary(lib => describe(lib,args.id));
        const id = randomUUID();
        const properties = thread
          ? {approval:{type:'string',title:'Preview approval',enum:choices,default:once,
              description:'Every chat applies on this computer until you ask Photos to reset preview approvals.'}}
          : {show:{type:'boolean',title:'Show this preview once',default:false}};
        const prompt = {method:'elicitation/create',params:{
          mode:'form',message:item.message,requestedSchema:{type:'object',properties,required:[thread ? 'approval' : 'show']}
        }};
        const timer = setTimeout(() => expire(id), timeoutMs).unref();
        const entry = {callId,scope,item,revision,timer,expires:Date.now()+timeoutMs};
        if (modern) {
          pending.set(id,entry);
          return {resultType:'input_required', inputRequests:{preview:prompt}, requestState:id};
        }
        answer = await new Promise(resolve => {
          pending.set(id,{...entry,resolve});
          send({jsonrpc:'2.0',id,...prompt});
        });
        if (Date.now() >= entry.expires) throw new PhotoError(skipped);
      }
      const choice = confirm(answer,thread);
      if (previewSettings().revision !== revision) throw new PhotoError(skipped);
      const image = withLibrary(lib => {
        if (describe(lib,args.id).identity !== item.identity) {
          throw new PhotoError('Photo details changed. Please select the photo again.');
        }
        return read(lib);
      });
      if (choice === everyChat) setEveryChat(true,revision);
      else {
        if (previewSettings().revision !== revision) throw new PhotoError(skipped);
        if (choice === thisChat) allowed.set(thread,revision);
      }
      return image;
    }
  };
}
