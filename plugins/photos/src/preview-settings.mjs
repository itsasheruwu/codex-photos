import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PhotoError } from './library.mjs';

// Separate from the photo library and the versioned plugin cache. The only
// saved data is one permission bit and a revision to invalidate old prompts.
const initial = { revision: '', everyChat: false };

function settings(write, operation) {
  let db;
  try {
    const base = process.platform === 'win32'
      ? process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local')
      : join(homedir(), 'Library', 'Application Support');
    if (!isAbsolute(base)) throw Error();
    const dir = join(base, 'Photos for Codex');
    const file = join(dir, 'preview-approval.sqlite');
    if (write) mkdirSync(dir, { recursive: true, mode: 0o700 });
    const folder = lstatSync(dir, { throwIfNoEntry: false });
    if (!folder && !write) return initial;
    if (!folder?.isDirectory() || (process.getuid &&
        (folder.uid !== process.getuid() || (folder.mode & 0o022)))) throw Error();
    const info = lstatSync(file, { throwIfNoEntry: false });
    if (!info && !write) return initial;
    if (info && (!info.isFile() || info.nlink !== 1 || (process.getuid &&
        (info.uid !== process.getuid() || (info.mode & 0o022))))) throw Error();
    db = new DatabaseSync(file, { readOnly: !write, allowExtension: false, timeout: 2000 });
    db.exec('PRAGMA trusted_schema=OFF');
    if (write) db.exec(`BEGIN IMMEDIATE;
      CREATE TABLE IF NOT EXISTS approval (
        id INTEGER PRIMARY KEY CHECK(id=1), revision TEXT NOT NULL, allowed INTEGER NOT NULL CHECK(allowed IN (0,1))
      ) STRICT`);
    const row = db.prepare('SELECT revision, allowed FROM approval WHERE id=1').get();
    if (row && (typeof row.revision !== 'string' ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(row.revision) ||
        ![0,1].includes(row.allowed))) throw Error();
    const current = row ? { revision: row.revision, everyChat: row.allowed === 1 } : initial;
    const result = operation(db, current);
    if (write) db.exec('COMMIT');
    return result;
  } catch (error) {
    if (error instanceof PhotoError) throw error;
    throw new PhotoError('Could not ' + (write ? 'save' : 'read') +
      ' Photos preview settings. Check local app data permissions. No image shared.');
  } finally {
    db?.close();
  }
}

export const previewSettings = () => settings(false, (_, current) => current);

// Serializing writes prevents an answer to a form opened before a reset
// from silently restoring access, even in a different MCP server process.
export function setEveryChat(allowed, expectedRevision) {
  settings(true, (db, current) => {
    if (allowed && current.revision !== expectedRevision) {
      throw new PhotoError('Preview approvals changed. No image shared.');
    }
    db.prepare('INSERT OR REPLACE INTO approval VALUES (1, ?, ?)').run(randomUUID(), Number(allowed));
  });
}
