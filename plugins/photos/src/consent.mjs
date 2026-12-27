import { randomUUID } from 'node:crypto';
import { PhotoError, withLibrary } from './library.mjs';
import { runTool } from './tools.mjs';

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

function confirm(result, thread) {
  const body = result?.content;
  const accepted = result?.action === 'accept' && record(body) &&
    (thread ? Object.keys(body).every(k => k === 'always') &&
       (body.always === undefined || typeof body.always === 'boolean') :
       body.show === true && Object.keys(body).length === 1);
  if (!accepted) throw new PhotoError(skipped);
  return Boolean(thread && body.always === true);
}

export function previewConsent(send, timeoutMs = 110_000) {
  const pending = new Map();
  const allowed = new Set();
  let legacyForms = false;

  function take(key) {
    const p = pending.get(key);
    if (!p) return;
    clearTimeout(p.timer);
    pending.delete(key);
    return p;
  }
  function expire(key) { take(key)?.resolve?.(null); }
  function reset() {
    for (const key of pending.keys()) expire(key);
    allowed.clear();
    legacyForms = false;
  }
  return {
    reset,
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
      let item, answer;
      if (requestState !== undefined || inputResponses !== undefined) {
        // A modern retry must redeem one outstanding, unexpired request. Keep
        // the identity in this process and give the client only a random handle.
        const p = modern && take(requestState);
        if (!p || p.resolve || p.scope !== scope || Date.now() >= p.expires) {
          if (p?.resolve) p.resolve(null);
          throw new PhotoError(skipped);
        }
        item = p.item;
        answer = inputResponses?.preview;
      } else {
        if (thread && allowed.has(thread)) return withLibrary(read);
        if (pending.size >= 16 || [...pending.values()].some(p => p.callId === callId)) {
          throw new PhotoError('Another preview is awaiting confirmation.');
        }
        // Close the read transaction before waiting for a person.
        item = withLibrary(lib => describe(lib,args.id));
        const id = randomUUID();
        const properties = thread
          ? {always:{type:'boolean',title:'Always allow previews in this chat',default:false}}
          : {show:{type:'boolean',title:'Show this preview once',default:false}};
        const prompt = {method:'elicitation/create',params:{
          mode:'form',message:item.message,requestedSchema:{type:'object',properties,required:thread ? [] : ['show']}
        }};
        const timer = setTimeout(() => expire(id), timeoutMs).unref();
        const entry = {callId,scope,item,timer,expires:Date.now()+timeoutMs};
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
      const remember = confirm(answer,thread);
      const image = withLibrary(lib => {
        if (describe(lib,args.id).identity !== item.identity) {
          throw new PhotoError('Photo details changed. Please select the photo again.');
        }
        return read(lib);
      });
      if (remember) allowed.add(thread);
      return image;
    }
  };
}
