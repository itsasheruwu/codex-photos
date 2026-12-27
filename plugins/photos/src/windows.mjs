import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { win32 as path } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// The command is fixed. Filenames (including quotes, $, and brackets) remain data.
function native(action, file = '', size = 0) {
  const shell = path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return execFileSync(shell, [
    '-NoProfile', '-NonInteractive', '-STA', '-Command',
    readFileSync(new URL('./windows.ps1', import.meta.url), 'utf8'),
  ], {
    env: { ...process.env, PHOTOS_ACTION: action, PHOTOS_FILE: file, PHOTOS_SIZE: String(size) },
    windowsHide: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024, timeout: 45_000,
  }).trimEnd();
}

function inventory() {
  try {
    return native('scan').split(/\r?\n/).filter(Boolean);
  } catch {
    throw new Error('Could not scan local Windows Pictures. Check Windows PowerShell and set PHOTOS_PICTURES_DIR to an accessible local folder.');
  }
}

function defaultCatalog() {
  const local = process.env.LOCALAPPDATA;
  return /^[a-z]:\\/i.test(local ?? '') ? path.join(local, 'Packages',
    'Microsoft.Windows.Photos_8wekyb3d8bbwe', 'LocalState', 'MediaDb.v1.sqlite') : null;
}

const key = text => text.toLowerCase();
const opaqueId = (kind, value) => kind + '-' + createHash('sha256').update(value).digest('hex').slice(0, 32);

// Only a verified inventory entry can supply a file path. The app database may
// contain stale, removed, cloud, or out-of-scope items. Never open those paths.
function readCatalog(catalog, files) {
  if (!catalog || !lstatSync(catalog, { throwIfNoEntry: false })?.isFile()) return false;
  const db = new DatabaseSync(catalog, { readOnly: true, timeout: 1500 });
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; BEGIN');
    const columns = table => new Set(db.prepare('SELECT name FROM pragma_table_info(?)')
      .all(table).map(row => key(row.name)));
    const item = columns('Item');
    const folder = columns('Folder');
    const optional = field => item.has(key(field)) ? 'i.' + field : 'NULL';
    const hidden = (columns, prefix) => ['Hidden', 'IsHidden', 'Deleted', 'IsDeleted', 'IsTrashed']
      .map(suffix => prefix + '_' + suffix).filter(field => columns.has(key(field)))
      .map(field => 'coalesce(' + field + ',0)').join(' OR ') || '0';
    const items = new Map();
    const rows = db.prepare(`
      SELECT CAST(i.Item_Id AS TEXT) AS item, f.Folder_Path AS folder, i.Item_FileName AS filename,
        (${hidden(item, 'Item')} OR ${hidden(folder, 'Folder')}) AS excluded,
        ${optional('Item_IsFavorite')} AS favorite, ${optional('Item_Width')} AS width,
        ${optional('Item_Height')} AS height, ${optional('Item_Title')} AS title,
        ${optional('Item_Caption')} AS caption, ${optional('Item_Keywords')} AS keywords,
        ${optional('Item_FileSize')} AS bytes,
        CAST(${optional('Item_DateTaken')} AS REAL) / 10000000.0 - 11644473600 AS taken
      FROM Item i JOIN Folder f ON f.Folder_Id = i.Item_ParentFolderId`);
    for (const row of rows.iterate()) {
      if (typeof row.folder !== 'string' || typeof row.filename !== 'string' ||
          path.basename(row.filename) !== row.filename) continue;
      const file = files.get(key(path.join(row.folder, row.filename)));
      if (!file) continue;
      if (row.excluded) { file.excluded = true; continue; }
      if (row.bytes > 0 && row.bytes !== file.bytes) continue;
      file.meta = row;
      items.set(row.item, file);
    }
    const album = columns('Album');
    if (album.has('album_name') && columns('AlbumItemLink').has('albumitemlink_itemid')) {
      const links = db.prepare(`
        SELECT CAST(l.AlbumItemLink_ItemId AS TEXT) AS item, CAST(a.Album_Id AS TEXT) AS id,
          a.Album_Name AS name
        FROM Album a JOIN AlbumItemLink l ON a.Album_Id=l.AlbumItemLink_AlbumId
        WHERE NOT (${hidden(album, 'Album')})`);
      for (const row of links.iterate()) {
        if (typeof row.name === 'string' && row.name.trim()) {
          items.get(row.item)?.albums.push([opaqueId('wa', row.id), row.name]);
        }
      }
    }
    return items.size > 0;
  } finally {
    db.close();
  }
}

export function openWindows({ lines = inventory(), catalog = defaultCatalog(), check = native } = {}) {
  const files = new Map();
  for (const line of lines) {
    const [file, bytes, modified, created] = line.split('\t');
    const mediaPath = /^[a-z]:\\[^:]+\\[^:]+\.(?:jpe?g|png|gif|tiff?|bmp|webp|heic|heif|avif|dng|mp4|m4v|mov|wmv|avi|mkv|webm)$/i;
    if (!mediaPath.test(file) || path.normalize(file) !== file || /\\(?:\.|\$Recycle\.Bin\\)/i.test(file)) continue;
    if (!(Number(bytes) > 0) || ![modified, created].every(ms => Number.isSafeInteger(Number(ms)))) continue;
    files.set(key(file), {
      file, line, bytes: Number(bytes), modified: Number(modified) / 1000, created: Number(created) / 1000,
      albums: [[opaqueId('wf', key(path.dirname(file))), path.basename(path.dirname(file))]],
    });
  }
  const warnings = [];
  let matched = false;
  try {
    matched = readCatalog(catalog, files);
  } catch {
    warnings.push('Microsoft Photos catalog unavailable or incompatible. Using local Pictures folders.');
    for (const file of files.values()) { file.meta = undefined; file.albums.length = 1; }
  }
  const db = new DatabaseSync(':memory:');
  db.exec(`
    PRAGMA temp_store=MEMORY;
    CREATE TABLE media(id TEXT PRIMARY KEY, filename TEXT, taken REAL, added REAL, kind TEXT,
      favorite INTEGER, screenshot INTEGER, live INTEGER, width INTEGER, height INTEGER,
      duration REAL, title TEXT, caption TEXT, keywords TEXT, filepath TEXT);
    CREATE TABLE albums(id TEXT PRIMARY KEY, name TEXT);
    CREATE TABLE membership(album_id TEXT, media_id TEXT, PRIMARY KEY(album_id, media_id));
    CREATE INDEX by_media ON membership(media_id);
    BEGIN`);
  const add = db.prepare('INSERT INTO media VALUES(?,?,?,?,?,?,?,NULL,?,?,NULL,?,?,?,NULL)');
  const album = db.prepare('INSERT OR IGNORE INTO albums VALUES(?,?)');
  const link = db.prepare('INSERT OR IGNORE INTO membership VALUES(?,?)');
  const index = new Map();
  for (const entry of files.values()) {
    if (entry.excluded) continue;
    const { file, meta = {}, modified, created } = entry;
    const id = opaqueId('w', entry.line);
    const filename = path.basename(file);
    const video = /\.(mp4|m4v|mov|wmv|avi|mkv|webm)$/i.test(filename);
    const shot = !video && (/\\screenshots\\/i.test(file) || /^(?:screenshot|screen shot)/i.test(filename));
    // Windows Photos stores capture dates as 100 ns ticks since 1601. Ignore
    // zero, obviously invalid, or unsupported formats and use file mtime.
    const taken = meta.taken != null && meta.taken >= -5364662400 && meta.taken < 32503680000 ? meta.taken : modified;
    add.run(id, filename, taken, created, video ? 'video' : 'photo',
      [0, 1].includes(meta.favorite) ? meta.favorite : null, Number(shot),
      meta.width || null, meta.height || null, ...[meta.title, meta.caption, meta.keywords]
        .map(field => typeof field === 'string' ? field : null));
    index.set(id, entry.line);
    for (const [albumId, title] of entry.albums) {
      album.run(albumId, title);
      link.run(albumId, id);
    }
  }
  db.exec('COMMIT; PRAGMA query_only=ON');
  return {
    db, source: matched ? 'Microsoft Photos + Pictures' : 'Windows Pictures', warnings,
    resolveFile(row) {
      const original = index.get(row.id);
      if (!original) return null;
      const file = original.split('\t', 1)[0];
      try { return check('check', file) === original ? file : null; }
      catch { return null; }
    },
  };
}

export function windowsPreview(file, maxSize) {
  try {
    const jpeg = Buffer.from(native('preview', file, maxSize), 'base64');
    if (jpeg.readUInt16BE() === 0xffd8) return jpeg;
  } catch { /* Avoid leaking native diagnostics or paths. */ }
  throw new Error('Windows could not generate a local JPEG preview. Check the file and installed image codecs.');
}
