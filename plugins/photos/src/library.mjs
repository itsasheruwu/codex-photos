import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { openApple } from './apple.mjs';
import { openWindows, windowsPreview } from './windows.mjs';

export class PhotoError extends Error {}

const reader = fileURLToPath(new URL('../bin/Photos Reader.app', import.meta.url));
const executable = join(reader, 'Contents/MacOS/PhotosReader');
const granted = status => status === 'authorized' || status === 'limited';

// Launch Services gives the application its own Photos permission identity.
// The private stdout destination is never a path supplied by the MCP caller.
function photoKit(action, ...args) {
  const dir = mkdtempSync(join(tmpdir(), 'photos-reader-'));
  const output = join(dir, 'result');
  try {
    writeFileSync(output, '', { mode: 0o600, flag: 'wx' });
    execFileSync('/usr/bin/open', ['-n', '-W', ...(action === 'authorize' ? [] : ['-g']),
      '--stdout', output, reader, '--args', action, ...args.map(String)],
      { timeout: 100_000, stdio: 'ignore' });
    const result = JSON.parse(readFileSync(output, 'utf8'));
    if (result.error) throw new PhotoError(result.error);
    return result;
  } catch (error) {
    if (error instanceof PhotoError) throw error;
    throw new PhotoError('Photos Reader could not run. Use a logged-in macOS desktop. If needed, rebuild the helper with npm run build:mac and reinstall the plugin.');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function photoKitCatalog({ media, albums, membership }) {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`
      PRAGMA temp_store=MEMORY;
      CREATE TABLE media(id TEXT PRIMARY KEY, filename TEXT, taken REAL, added REAL, kind TEXT,
        favorite INTEGER, screenshot INTEGER, live INTEGER, width INTEGER, height INTEGER,
        duration REAL, title TEXT, caption TEXT, keywords TEXT, filepath TEXT);
      CREATE TABLE albums(id TEXT PRIMARY KEY, name TEXT);
      CREATE TABLE membership(album_id TEXT,media_id TEXT,PRIMARY KEY(album_id,media_id));
      CREATE INDEX by_media ON membership(media_id);
      BEGIN`);
    const insert = db.prepare('INSERT INTO media VALUES(?,?,?,?,?,?,?,?,?,?,?,NULL,?,?,NULL)');
    for (const m of media) {
      insert.run(m.id, m.filename, m.taken, m.added, m.kind, m.favorite, m.screenshot,
        m.live, m.width, m.height, m.duration, m.caption ?? null, m.keywords ?? null);
    }
    const album = db.prepare('INSERT OR IGNORE INTO albums VALUES(?,?)');
    for (const a of albums) album.run(a.id, a.name);
    const link = db.prepare('INSERT OR IGNORE INTO membership VALUES(?,?)');
    for (const pair of membership) link.run(pair.album_id, pair.media_id);
    db.exec('COMMIT; PRAGMA query_only=ON;');
    return { db, source: 'Apple PhotoKit', warnings: [] };
  } catch (error) {
    db.close();
    throw error;
  }
}

function jpeg(result) {
  if (result.jpeg) {
    const data = Buffer.from(result.jpeg, 'base64');
    if (data.length > 3 && data.readUInt16BE(0) === 0xffd8) return data;
  }
  throw new PhotoError('No local preview available.');
}

export function preview(library, row, size) {
  if (library.images) {
    if (row.adjusted !== 0) {
      throw new PhotoError('The current edited version cannot be confirmed in this database. Use Photos Reader with PhotoKit for edited previews.');
    }
    for (const path of library.images(row)) {
      try {
        const result = execFileSync(executable, ['thumbnail', path, String(size)],
          { timeout: 12_000, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 8 * 1024 * 1024 });
        return jpeg(JSON.parse(result));
      } catch { /* A cached derivative may no longer be readable. */ }
    }
  } else if (library.resolveFile) {
    const file = library.resolveFile(row);
    if (file) {
      try { return windowsPreview(file, size); } catch { /* No supported local codec. */ }
    }
  } else {
    return jpeg(photoKit('preview', row.id, size));
  }
  throw new PhotoError('No readable preview for this item. It may be cloud-only or require an additional codec.');
}

const accessHelp = status => status === 'notDetermined'
  ? 'Use request_photos_access to show the macOS permission prompt for Photos Reader.'
  : 'Photos Reader does not have access. Review Photos in System Settings > Privacy & Security.';
const explicitLibrary = () => Boolean(process.env.PHOTOS_LIBRARY_PATH);
const badLibrary = 'The specified Apple Photos library is unreadable or unsupported. Check PHOTOS_LIBRARY_PATH and macOS permissions.';

// Raw database reads require an explicit library path. By default macOS
// authorization always belongs to Photos Reader, including limited access.
function appleSource(request = false) {
  if (process.platform !== 'darwin' && !explicitLibrary()) throw new PhotoError('Use macOS or Windows.');
  if (explicitLibrary()) {
    try { return {library:openApple()}; } catch { throw new PhotoError(badLibrary); }
  }
  return photoKit(request ? 'authorize' : 'status');
}

export function accessStatus(request = false) {
  if (process.platform === 'win32') {
    return { platform: 'windows', source: 'Microsoft Photos / Pictures', status: 'local', requires_photos_prompt: false };
  }
  const { library, status } = appleSource(request);
  if (library) {
    library.db.close();
    return { platform: 'macos', source: library.source, status: 'readable', warnings: library.warnings };
  }
  return { platform: 'macos', source: 'Apple PhotoKit', status,
    ...(granted(status) ? {} : { next_step: accessHelp(status) }) };
}

// Keep only native snapshots briefly in memory. Direct SQLite queries always
// get a fresh read transaction, and PhotoKit permission is checked on every call.
let snapshot;
export function clearSnapshot() {
  if (!snapshot) return;
  clearTimeout(snapshot.expiry);
  snapshot.library.db.close();
  snapshot = undefined;
}

function cached(scope, create) {
  if (snapshot?.scope !== scope) {
    clearSnapshot();
    snapshot = { scope, library: create(), expiry: setTimeout(clearSnapshot, 30_000).unref() };
  }
  return snapshot.library;
}

export function withLibrary(operation, { countOnly = false } = {}) {
  let library;
  if (process.platform === 'win32') {
    try { library = cached('windows', openWindows); } catch {
      throw new PhotoError('Cannot read the local Pictures folder. Check Windows PowerShell and PHOTOS_PICTURES_DIR.');
    }
  } else {
    const source = appleSource();
    library = source.library;
    if (!library) {
      const { status } = source;
      if (!granted(status)) {
        clearSnapshot();
        throw new PhotoError(accessHelp(status));
      }
      if (countOnly) return { source: 'Apple PhotoKit', overall: photoKit('count') };
      const read = () => photoKitCatalog(photoKit('catalog'));
      library = status === 'limited' ? read() : cached(status, read);
    }
  }
  try {
    library.db.exec('BEGIN');
    return operation(library);
  } finally {
    if (library.db.isTransaction) library.db.exec('ROLLBACK');
    if (snapshot?.library !== library) library.db.close();
  }
}
