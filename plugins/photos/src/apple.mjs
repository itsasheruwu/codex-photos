import { DatabaseSync } from 'node:sqlite';
import { lstatSync, realpathSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export function libraryPath() {
  return resolve(process.env.PHOTOS_LIBRARY_PATH || join(homedir(), 'Pictures', 'Photos Library.photoslibrary'));
}

// Only names validated against these exact Core Data patterns enter DDL.
// Core Data renumbers the many-to-many relation when the model changes.
function relationship(tables, columns, suffix, left, right) {
  for (const table of tables) {
    if (!new RegExp('^Z_[0-9]+' + suffix + '$').test(table)) continue;
    const names = [...columns(table)];
    const match = name => names.find(c => new RegExp('^Z_[0-9]+' + name + '$').test(c));
    if (match(left) && match(right)) return { table, left: match(left), right: match(right) };
  }
}

function makeViews(db) {
  const tables = db.prepare("SELECT name FROM main.sqlite_schema WHERE type='table'").all().map(t => t.name);
  const columns = t => new Set(db.prepare('SELECT name FROM pragma_table_info(?)').all(t).map(c => c.name));
  const asset = tables.includes('ZASSET') ? 'ZASSET' : 'ZGENERICASSET';
  const a = columns(asset);
  const extra = columns('ZADDITIONALASSETATTRIBUTES');
  const descriptions = columns('ZASSETDESCRIPTION');
  const albums = columns('ZGENERICALBUM');
  // Refuse a schema without an explicit visibility boundary. The same view
  // backs all tools, including ID lookup, preview resolution and album counts.
  if (!['Z_PK','ZUUID','ZKIND','ZHIDDEN','ZTRASHEDSTATE','ZDATECREATED','ZFILENAME'].every(c => a.has(c)))
    throw new Error('Unsupported Photos database. Cannot establish visibility.');
  const field = name => a.has(name) ? 'a.' + name : 'NULL';
  const x = name => extra.has('ZASSET') && extra.has(name) ? 'x.' + name : 'NULL';
  const caption = x('ZASSETDESCRIPTION') !== 'NULL' && descriptions.has('Z_PK') && descriptions.has('ZLONGDESCRIPTION');
  const tags = relationship(tables, columns, 'KEYWORDS', 'ASSETATTRIBUTES', 'KEYWORDS');
  const kw = columns('ZKEYWORD');
  const hasTags = tags && kw.has('ZTITLE') && kw.has('Z_PK') && x('Z_PK') !== 'NULL';
  const fields = [
    'a.ZUUID AS id',
    `COALESCE(NULLIF(${x('ZORIGINALFILENAME')},''), a.ZFILENAME) AS filename`,
    'a.ZDATECREATED + 978307200.0 AS taken',
    `${field('ZADDEDDATE')} + 978307200.0 AS added`,
    "CASE a.ZKIND WHEN 0 THEN 'photo' ELSE 'video' END AS kind",
    field('ZFAVORITE') + ' AS favorite',
    field('ZKINDSUBTYPE') + ' = 10 AS screenshot',
    field('ZKINDSUBTYPE') + ' = 2 AS live',
    field(a.has('ZADJUSTMENTSSTATE') ? 'ZADJUSTMENTSSTATE' : 'ZHASADJUSTMENTS') + ' AS adjusted',
    field('ZWIDTH') + ' AS width', field('ZHEIGHT') + ' AS height',
    field('ZDURATION') + ' AS duration', x('ZTITLE') + ' AS title',
    (caption ? 'd.ZLONGDESCRIPTION' : 'NULL') + ' AS caption',
    (hasTags ? `(SELECT group_concat(k.ZTITLE, ', ') FROM main.${tags.table} t
       JOIN main.ZKEYWORD k ON k.Z_PK=t.${tags.right} WHERE t.${tags.left}=x.Z_PK)` : 'NULL') + ' AS keywords',
    'a.ZFILENAME AS filepath', field('ZDIRECTORY') + ' AS directory', 'a.Z_PK AS asset_pk'
  ];
  db.exec(`CREATE TEMP VIEW media AS SELECT ${fields.join(', ')} FROM main.${asset} a
    ${extra.has('ZASSET') ? 'LEFT JOIN main.ZADDITIONALASSETATTRIBUTES x ON x.ZASSET=a.Z_PK' : ''}
    ${caption ? 'LEFT JOIN main.ZASSETDESCRIPTION d ON d.Z_PK=x.ZASSETDESCRIPTION' : ''}
    WHERE a.ZHIDDEN=0 AND a.ZTRASHEDSTATE=0 AND a.ZKIND IN (0,1) AND a.ZUUID IS NOT NULL
    ${a.has('ZVISIBILITYSTATE') ? 'AND a.ZVISIBILITYSTATE=0' : ''}`);
  const link = relationship(tables, columns, 'ASSETS', 'ALBUMS', 'ASSETS');
  const canList = link && ['Z_PK','ZUUID','ZTITLE','ZKIND','ZTRASHEDSTATE'].every(c => albums.has(c));
  if (canList) {
    db.exec(`CREATE TEMP VIEW albums AS
        SELECT ZUUID AS id, ZTITLE AS name, Z_PK AS album_pk FROM main.ZGENERICALBUM
        WHERE ZKIND=2 AND ZTRASHEDSTATE=0 AND ZUUID IS NOT NULL AND ZTITLE IS NOT NULL
        ${albums.has('ZHIDDEN') ? 'AND ZHIDDEN=0' : ''};
      CREATE TEMP VIEW membership AS SELECT g.id AS album_id, a.ZUUID AS media_id
        FROM main.${link.table} r JOIN temp.albums g ON g.album_pk=r.${link.left}
        JOIN main.${asset} a ON a.Z_PK=r.${link.right};`);
  } else {
    db.exec('CREATE TEMP VIEW albums AS SELECT NULL AS id,NULL AS name WHERE 0; CREATE TEMP VIEW membership AS SELECT NULL AS album_id,NULL AS media_id WHERE 0');
  }
  return canList ? [] : ['This version of the Photos album schema is unavailable.'];
}

function regular(root, parts, directory = false) {
  let path = root;
  for (const [index, part] of parts.entries()) {
    if (!part || !/^[A-Za-z0-9_.-]+$/.test(part) || part === '.' || part === '..') return null;
    path = join(path, part);
    try {
      const stat = lstatSync(path);
      if (stat.isSymbolicLink()) return null;
      if ((index < parts.length - 1 || directory) ? !stat.isDirectory() : !stat.isFile()) return null;
    } catch { return null; }
  }
  return path;
}

// Original filenames in the metadata are display text, never paths. Require
// an exact UUID stem so a row can't redirect preview reads to a different asset.
export function localImages(root, row) {
  // Cached masters can include content removed by crops or markup.
  // Never guess a current rendition for edited or unknown edit states.
  if (row.adjusted !== 0) return [];
  const id = row.id;
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id)) return [];
  const bucket = row.directory || id[0];
  if (!/^[a-f0-9]$/i.test(bucket)) return [];
  const images = [];
  for (const sub of [['derivatives'], ['derivatives','masters']]) {
    const base = ['resources', ...sub, bucket];
    const dir = regular(root, base, true);
    if (!dir) continue;
    let filenames;
    try { filenames = readdirSync(dir); } catch { continue; }
    const match = new RegExp('^' + id + '_[a-z0-9_-]+\\.(jpe?g|heic|png)$','i');
    for (const name of filenames.filter(n => match.test(n)).sort().reverse().slice(0, 5)) {
      const file = regular(root, [...base, name]);
      if (file) images.push(file);
    }
  }
  if (row.kind === 'photo' && new RegExp('^' + id + '\\.[a-z0-9]+$', 'i').test(row.filepath)) {
    const original = regular(root, ['originals', bucket, row.filepath]);
    if (original) images.push(original);
  }
  return images;
}

export function openApple(library = libraryPath()) {
  const root = realpathSync(library);
  const file = regular(root, ['database', 'Photos.sqlite']);
  if (!file) throw new Error('Photos database unavailable.');
  const db = new DatabaseSync(file, { readOnly: true, allowExtension: false, timeout: 2500 });
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY;');
    const warnings = makeViews(db);
    db.exec('PRAGMA query_only=ON;');
    return { db, source: 'Apple Photos SQLite', warnings, images: row => localImages(root, row) };
  } catch (error) {
    db.close();
    throw error;
  }
}
