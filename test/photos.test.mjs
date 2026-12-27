import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync, rmSync, symlinkSync, mkdirSync, writeFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { execFileSync } from 'node:child_process';
import { fixture, id, png } from '../support/fixture.mjs';
import { openApple } from '../plugins/photos/src/apple.mjs';
import { photoKitCatalog } from '../plugins/photos/src/library.mjs';
import { validate, runTool } from '../plugins/photos/src/tools.mjs';

function setup(t) {
  const {root, file} = fixture();
  const original = readFileSync(file);
  const library = openApple(root);
  t.after(() => {
    library.db.close();
    try { assert.deepEqual(readFileSync(file), original); }
    finally { rmSync(root, {recursive:true,force:true}); }
  });
  const call = (name, args = {}) => { validate(name,args); return runTool(library,name,args); };
  return { root, file, library, call, search: args => call('search_photos',args).photos };
}

test('only visible media, including for direct ID lookups, counts, memberships and previews', t => {
  const {call, search, library} = setup(t);
  assert.deepEqual(search().map(m => m.id), [id(3),id(2),id(1)]);
  assert.equal(search({query:'Private'}).length, 0);
  assert.deepEqual(call('find_albums').albums, [{id:'a1',name:'Café',count:2},{id:'a2',name:'Cafe',count:1}]);
  const hidden = [id(4),id(5),id(6)];
  const detail = call('read_photos',{ids:[...hidden,id(2),id(1)]});
  assert.deepEqual(detail.unavailable,hidden);
  assert.deepEqual(detail.photos.map(m => m.id),[id(2),id(1)]);
  assert.deepEqual(detail.photos[1].albums,[{id:'a1',name:'Café'}]);
  assert.doesNotMatch(JSON.stringify(detail), /Private|Trashed|Invisible|filepath|directory|asset_pk|originals/);
  for (const bad of [...hidden,'../../private.png']) assert.throws(() => call('read_image',{id:bad}), /unavailable/);
  assert.throws(() => call('read_image',{id:id(3)}), /edited/);
  assert.equal(call('count_photos').overall.total,3);
  assert.throws(() => library.db.exec('DROP TABLE ZASSET'),/readonly/i);
});

test('case, diacritics, literal wildcards, dates, media flags and album filters', t => {
  const {search} = setup(t);
  for (const query of ['CAFE','BLUE S','trail','100%','_','%']) {
    assert.deepEqual(search({query}).map(m => m.id),[id(1)]);
  }
  assert.equal(search({query:"' OR 1=1 --"}).length,0);
  assert.equal(search({album_id:'a1',favorite:true,live:true})[0].filename,'Sun_100%.png');
  assert.equal(search({kind:'video'})[0].duration_seconds,5.25);
  assert.equal(search({screenshot:true})[0].id,id(3));
  assert.equal(search({album_id:'a3'}).length,0);
  const day = {from:'2024-03-01T13:00:00+01:00', to:'2024-03-02T12:00:00Z'};
  assert.equal(search(day).length,2);
  assert.equal(search({...day,date_field:'added'}).length,3);
  assert.equal(search({order:'oldest'})[0].taken,'2024-03-01T12:00:00.000Z');
});

test('keyset pagination is stable for tied dates and tied album names, bound to filters', t => {
  const {call} = setup(t);
  for (const order of ['newest','oldest']) {
    const first = call('search_photos',{order,limit:1});
    const next = call('search_photos',{order,limit:2,cursor:first.next_cursor});
    assert.equal(next.next_cursor,undefined);
    assert.deepEqual([...first.photos,...next.photos],call('search_photos',{order}).photos);
    assert.throws(() => call('search_photos',{order,kind:'photo',cursor:first.next_cursor}),/cursor/);
  }
  const a = call('find_albums',{name:'cafe',limit:1});
  const b = call('find_albums',{name:'cafe',limit:1,cursor:a.next_cursor});
  assert.deepEqual([a.albums[0].id,b.albums[0].id],['a1','a2']);
  const c = call('count_photos',{interval:'day',limit:1});
  assert.equal(c.buckets[0].total,2);
  assert.equal(c.overall.total,3);
  const d = call('count_photos',{interval:'day',limit:1,cursor:c.next_cursor});
  assert.equal(d.buckets[0].total,1);
  assert.equal(d.next_cursor,undefined);
});

test('invalid inputs fail before a library is opened', () => {
  for (const args of [{limit:101},{limit:0},{from:'2026-02-30'},{from:'2026-12-01T12:00:00'},
    {from:'2024-01-02',to:'2024-01-01'},{favorite:1},{kind:'all'},{query:'  '},{path:'arbitrary'},
    {order:'oldest DESC'},{sql:'SELECT 1'}, JSON.parse('{"__proto__":true}')]) {
    assert.throws(() => validate('search_photos',args));
  }
  assert.throws(() => validate('read_photos',{ids:['same','same']}));
  assert.throws(() => validate('read_image',{id:'x',max_size:2000}));
  assert.throws(() => validate('read_image',{id:'x',approval:'Always allow in every chat'}));
  assert.throws(() => validate('reset_preview_approvals',{always:true}));
  assert.throws(() => validate('read_image',{}));
  assert.throws(() => validate('delete_photos',{}));
});

test('an unrecognizable visibility schema fails closed', t => {
  const {root,file} = fixture();
  t.after(() => rmSync(root,{recursive:true}));
  const db = new DatabaseSync(file);
  db.exec('ALTER TABLE ZASSET RENAME COLUMN ZHIDDEN TO ZUNKNOWN');
  db.close();
  assert.throws(() => openApple(root),/visibility/);
});

test('preview paths reject symlinks and nonmatching originals', {skip:process.platform==='win32'}, t => {
  const {root,library} = setup(t);
  const row = library.db.prepare('SELECT * FROM media WHERE id=?').get(id(1));
  const original = join(root, 'originals','A', id(1)+'.png');
  assert.deepEqual(library.images(row), [original]);
  assert.deepEqual(library.images({...row, filepath:id(4)+'.png'}), []);
  assert.deepEqual(library.images({...row, directory:'..'}), []);
  assert.deepEqual(library.images({...row, adjusted:null}), []);
  const path = join(root,'resources','derivatives','A');
  mkdirSync(path,{recursive:true});
  const cached = join(path,id(1)+'_4_5005_c.jpeg');
  writeFileSync(cached,png);
  assert.deepEqual(library.images(row),[cached,original]);
  unlinkSync(original);
  unlinkSync(cached);
  symlinkSync(join(root,'originals','A',id(4)+'.png'), original);
  symlinkSync('/etc/hosts',cached);
  assert.deepEqual(library.images(row), []);
});

test('PhotoKit snapshot supports repeat queries, keyword and caption search', t => {
  const lib = photoKitCatalog({
    media:[{id:'a',filename:'example.jpg',taken:400,added:450,kind:'photo',favorite:1,
      screenshot:0, live:0, width:20,height:20,duration:0, caption:'Waterfall',keywords:'Hike'}],
    albums:[{id:'b',name:'Summer'}],membership:[{album_id:'b',media_id:'a'}]
  });
  t.after(() => lib.db.close());
  for (const query of ['hike','water']) {
    lib.db.exec('BEGIN');
    assert.equal(runTool(lib,'search_photos',{query,album_id:'b'}).photos[0].id,'a');
    lib.db.exec('ROLLBACK');
  }
  assert.throws(() => lib.db.exec('DROP TABLE albums'),/readonly/i);
});

test('MCP discovery and metadata work without elicitation, but previews fail closed', {skip:process.platform==='win32'}, t => {
  const {root} = setup(t);
  const plugin = join(import.meta.dirname, '..', 'plugins','photos');
  const {command, args} = JSON.parse(readFileSync(join(plugin,'.mcp.json'))).mcpServers.photos;
  const meta = { 'io.modelcontextprotocol/protocolVersion':'2026-07-28' };
  const messages = [
    ['initialize',{protocolVersion:'2025-11-25'}], ['server/discover',{_meta:meta}],
    ['tools/list',{_meta:meta}], ['tools/call',{name:'library_status'}],
    ['tools/call',{name:'search_photos',arguments:{limit:1},_meta:meta}],
    ['tools/call',{name:'read_image',arguments:{id:id(4)}}],
    ['tools/call',{name:'search_photos',arguments:{limit:-1}}],
    ['tools/call',{name:'count_photos'}], ['ping',{}],
    ['tools/call',{name:'read_image',arguments:{id:id(1)}}]
  ].map(([method,params],i) => JSON.stringify({jsonrpc:'2.0',id:i+1,method,params}));
  messages.unshift('not json', JSON.stringify({jsonrpc:'2.0',method:'tools/call',params:{name:'count_photos'}}));
  const output = execFileSync(command,args,{cwd:plugin,
    env:{...process.env,PHOTOS_LIBRARY_PATH:root,HOME:root,USERPROFILE:root,LOCALAPPDATA:root},
    encoding:'utf8', input:messages.join('\n')+'\n'}).trim().split('\n').map(line => JSON.parse(line))
    .sort((a,b) => (a.id ?? 0) - (b.id ?? 0));
  assert.equal(output.length,messages.length-1);
  assert.equal(output[0].error.code,-32700);
  assert.equal(output[1].result.protocolVersion,'2025-11-25');
  assert.equal(output[2].result.resultType,'complete');
  assert.equal(output[3].result.ttlMs,300000);
  assert.ok(output[3].result.tools.some(tool => tool.name === 'reset_preview_approvals'));
  assert.equal(output[4].result.structuredContent.status,'readable');
  assert.equal(output[5].result.structuredContent.photos[0].id,id(3));
  assert.equal(output[6].result.isError,true);
  assert.equal(output[7].result.isError,true);
  assert.equal(output[8].result.structuredContent.overall.total,3);
  assert.deepEqual(output[9].result,{});
  assert.equal(output[10].result.isError,true);
  assert.ok(output[10].result.content.every(part => part.type === 'text'));
});
