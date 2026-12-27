import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { clearSnapshot } from '../plugins/photos/src/library.mjs';
import { openWindows, windowsPreview } from '../plugins/photos/src/windows.mjs';

const line = file => [file, 300, 1700000000000, 1710000000000].join('\t');
function temp(t, parent = tmpdir()) {
  const path = mkdtempSync(join(parent, 'photos-test-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

test('Windows matches only present, visible files to the read-only Photos database', t => {
  const catalog = join(temp(t), 'MediaDb.v1.sqlite');
  const source = new DatabaseSync(catalog);
  source.exec([
    'CREATE TABLE Folder(Folder_Id INTEGER PRIMARY KEY, Folder_Path TEXT)',
    'CREATE TABLE Item(Item_Id INTEGER, Item_ParentFolderId INTEGER, Item_FileName TEXT, Item_DateTaken INTEGER, Item_Width INTEGER, Item_IsFavorite INTEGER, Item_IsDeleted INTEGER, Item_IsHidden INTEGER)',
    'CREATE TABLE Album(Album_Id INTEGER, Album_Name TEXT, Album_IsHidden INTEGER)',
    'CREATE TABLE AlbumItemLink(AlbumItemLink_ItemId INTEGER, AlbumItemLink_AlbumId INTEGER)',
    "INSERT INTO Folder VALUES(1,'C:\\Pictures\\Trip'),(2,'C:\\Other')",
    "INSERT INTO Item VALUES(1,1,'PHOTO.jpg',132223104000000000,1600,1,0,0), (2,1,'gone.png',0,0,0,0,0), (3,1,'deleted.jpg',0,0,0,1,0), (4,2,'outside.jpg',0,0,0,0,0), (5,1,'hidden.jpg',0,0,0,0,1)",
    "INSERT INTO Album VALUES(1,'Family',0),(2,'Missing files',0),(3,'Hidden album',1)",
    'INSERT INTO AlbumItemLink VALUES(1,1),(2,2),(3,2),(4,2),(5,2),(1,3)',
  ].join(';'));
  source.close();
  const original = readFileSync(catalog);
  const lines = ['photo.jpg', 'deleted.jpg', 'hidden.jpg'].map(f => line('C:\\Pictures\\Trip\\' + f));
  const { db, source: name } = openWindows({ lines, catalog });
  t.after(() => db.close());
  assert.equal(name, 'Microsoft Photos + Pictures');
  const rows = db.prepare('SELECT * FROM media').all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].filename, 'photo.jpg');
  assert.equal(rows[0].taken, Date.UTC(2020, 0, 1) / 1000);
  assert.equal(rows[0].width, 1600);
  assert.equal(rows[0].favorite, 1);
  assert.equal(rows[0].keywords, null);
  assert.deepEqual(db.prepare('SELECT name FROM albums ORDER BY name').all().map(a => a.name), ['Family', 'Trip']);
  assert.equal(db.prepare('SELECT count(*) AS n FROM membership WHERE media_id=?').get(rows[0].id).n, 2);
  assert.throws(() => db.exec('DELETE FROM media'), /readonly/i);
  assert.deepEqual(readFileSync(catalog), original);
});

test('Windows directory fallback uses stable IDs and revalidates files before previewing', t => {
  const photo = "D:\\Pictures\\Screenshots\\it's [one] $(test).png";
  const lines = [
    photo, 'D:\\Pictures\\movie.MOV', '\\\\host\\Pictures\\share.jpg', 'C:\\Pictures\\.private\\a.jpg',
    'C:\\$Recycle.Bin\\gone.jpg', 'C:\\Pictures\\..\\secret.jpg', 'C:\\Pictures\\file.jpg:hidden.jpg',
    'C:\\Pictures\\document.docx',
  ].map(line);
  let current = line(photo);
  const catalog = join(temp(t), 'incompatible.sqlite');
  writeFileSync(catalog, 'not SQLite');
  const library = openWindows({ lines, catalog, check: (action, file) => file === photo && current });
  const fallback = openWindows({ lines: lines.toReversed(), catalog: null });
  t.after(() => { library.db.close(); fallback.db.close(); });
  assert.equal(library.source, 'Windows Pictures');
  assert.equal(library.warnings.length, 1);
  const read = ({ db }) => db.prepare('SELECT * FROM media ORDER BY kind').all();
  const rows = read(library);
  assert.deepEqual(rows, read(fallback));
  assert.equal(rows.length, 2);
  assert.equal(rows[0].screenshot, 1);
  assert.equal(rows[0].taken, 1700000000);
  assert.equal(rows[0].added, 1710000000);
  assert.equal(rows[0].favorite, null);
  assert.equal(rows[1].kind, 'video');
  assert.equal(library.resolveFile({ id: 'missing', filepath: photo }), null);
  assert.equal(library.resolveFile({ id: rows[0].id, filepath: 'untrusted' }), photo);
  current = current.replace('\t300\t', '\t301\t');
  assert.equal(library.resolveFile(rows[0]), null);
});

test('Windows PowerShell scans and decodes a real test image', { skip: process.platform !== 'win32' }, async t => {
  const root = temp(t, process.cwd());
  const home = temp(t);
  // Isolate the Photos catalog and saved approvals before importing the gate.
  for (const [key,value] of Object.entries({
    PHOTOS_PICTURES_DIR:root, HOME:home, USERPROFILE:home, LOCALAPPDATA:home
  })) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  const { previewConsent } = await import('../plugins/photos/src/consent.mjs');
  t.after(clearSnapshot);
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  const file = join(root, "test é [1] ' $(1).png");
  writeFileSync(file, png);
  writeFileSync(join(root, '.hidden.png'), png);
  const { db, resolveFile } = openWindows({ catalog: null });
  t.after(() => db.close());
  const rows = db.prepare('SELECT id FROM media').all();
  assert.equal(rows.length, 1);
  assert.equal(resolveFile(rows[0]), file);
  const jpeg = windowsPreview(file, 256);
  assert.equal(jpeg.readUInt16BE(0), 0xffd8);
  assert.equal(jpeg.readUInt16BE(jpeg.length - 2), 0xffd9);
  const gate = previewConsent(() => assert.fail('unexpected legacy prompt'));
  const params = {arguments:{id:rows[0].id,max_size:256},_meta:{
    threadId:'sample-chat', 'io.modelcontextprotocol/protocolVersion':'2026-07-28',
    'io.modelcontextprotocol/clientCapabilities':{elicitation:{form:{}}}
  }};
  const first = await gate.read(1,params);
  assert.equal(first.resultType,'input_required');
  const field = first.inputRequests.preview.params.requestedSchema.properties.approval;
  const choices = ['Allow once','Always allow in this chat','Always allow in every chat'];
  assert.equal(field.default,choices[0]);
  assert.deepEqual(field.enum,choices);
  await assert.rejects(gate.read(2,{...params,requestState:first.requestState,
    inputResponses:{preview:{action:'decline',content:null}}}),/skipped/);
  let seq = 3;
  async function approve(approval,request) {
    const prompt = await gate.read(seq++,request);
    assert.equal(prompt.resultType,'input_required');
    const accepted = await gate.read(seq++,{...request,requestState:prompt.requestState,
      inputResponses:{preview:{action:'accept',content:{approval}}}});
    assert.equal(accepted.readUInt16BE(0),0xffd8);
  }
  await approve(choices[0],params);
  await approve(choices[1],params);
  assert.ok(Buffer.isBuffer(await gate.read(seq++,params)));
  await approve(choices[2],{...params,_meta:{...params._meta,threadId:'another-chat'}});
  const fresh = previewConsent(() => assert.fail('unexpected legacy prompt'));
  assert.ok(Buffer.isBuffer(await fresh.read(seq++,params)));
  renameSync(file, join(root, 'renamed.png'));
  assert.equal(resolveFile(rows[0]), null);
});
