import { createHash } from 'node:crypto';
import { PhotoError, preview } from './library.mjs';

const text = (description, maxLength = 256) => ({ type: 'string', minLength: 1, maxLength, description });
const choice = (description, ...values) => ({ type: 'string', enum: values, description });
const flag = description => ({ type: 'boolean', description });
const integer = (description, minimum, maximum) => ({ type: 'integer', minimum, maximum, description });
const paging = {
  limit: integer('Page size. Defaults to 20.', 1, 100),
  cursor: text('Pass the last next_cursor with all original filters.', 2048)
};
const id = text('A stable media ID returned by search_photos.', 128);
const filters = {
  query: text('Literal text in the filename or indexed title, caption or keywords. Does not search pixels.'),
  album_id: text('Exact ID from find_albums.', 128),
  from: text('Inclusive local YYYY-MM-DD or ISO timestamp with UTC offset.', 40),
  to: text('Exclusive local YYYY-MM-DD or ISO timestamp with UTC offset.', 40),
  date_field: choice('Filter and order by capture time (default) or date added.', 'taken', 'added'),
  kind: choice('Omit to include both photos and videos.', 'photo', 'video'),
  favorite: flag('Filter on a known favorite flag, when available.'),
  screenshot: flag('Filter screenshots. Windows uses filenames and folders.'),
  live: flag('Filter on the Live Photo flag (Apple Photos).')
};

function tool(name, description, properties = {}, required = []) {
  return { name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false },
    annotations: { readOnlyHint: !['request_photos_access','reset_preview_approvals'].includes(name), destructiveHint: false,
      idempotentHint: true, openWorldHint: false } };
}

export const tools = [
  tool('library_status', 'Check the local Photos source and permission state without returning any photos or requesting permission.'),
  ...(process.platform === 'darwin' ? [tool('request_photos_access',
    'Show the macOS Photos Reader permission prompt only when the user asks to connect Photos. The user decides in macOS. Returns status only.')] : []),
  tool('find_albums', 'Find ordinary photo albums by partial name. Use album IDs for search and counts. Windows also lists local folders.',
    { name: text('Literal part of an album name.'), ...paging }),
  tool('search_photos', 'Search local Photos metadata, newest first. Returns IDs, dates and filenames. Use read_image for individual previews.',
    { ...filters, order: choice('Time order.', 'newest', 'oldest'), ...paging }),
  tool('read_photos', 'Read metadata and visible album memberships for exact IDs, in the given order. No image bytes or paths.',
    { ids: { type: 'array', items: id, minItems: 1, maxItems: 25, uniqueItems: true } }, ['ids']),
  tool('read_image', 'Show one requested local JPEG preview with one-time, chat or every-chat approval. Use an exact media ID. Respect a skipped preview. No downloads. Video posters depend on availability.',
    { id, max_size: integer('Maximum long edge in pixels. Defaults to 1024.', 128, 1600) }, ['id']),
  tool('reset_preview_approvals', 'Only when asked, clear remembered Photos preview approvals for all chats on this computer. Restores asking for each preview. Does not access the photo library.'),
  tool('count_photos', 'Count all matching items by media type, optionally grouped by local calendar period. Limit and cursor page the nonempty periods only.',
    { ...filters, interval: choice('Default total.', 'total', 'year', 'month', 'day'), ...paging })
];

function verify(rule, value, field) {
  let valid = false;
  if (rule.type === 'string') {
    valid = typeof value === 'string' && value.trim().length && !value.includes('\0') &&
      (rule.enum ? rule.enum.includes(value) : value.length <= rule.maxLength);
  } else if (rule.type === 'integer') {
    valid = Number.isInteger(value) && value >= rule.minimum && value <= rule.maximum;
  } else if (rule.type === 'boolean') valid = typeof value === 'boolean';
  else if (rule.type === 'array' && Array.isArray(value)) {
    valid = value.length >= rule.minItems && value.length <= rule.maxItems && new Set(value).size === value.length;
    if (valid) for (const item of value) verify(rule.items, item, field);
  }
  if (!valid) throw new PhotoError('Invalid argument: ' + field);
}

export function validate(name, args) {
  const schema = tools.find(t => t.name === name)?.inputSchema;
  if (!schema) throw new PhotoError('Unknown Photos tool.');
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new PhotoError('Expected an arguments object.');
  for (const key of Object.keys(args)) {
    if (!Object.hasOwn(schema.properties, key)) throw new PhotoError('Unexpected argument.');
    verify(schema.properties[key], args[key], key);
  }
  for (const key of schema.required) if (!Object.hasOwn(args, key)) throw new PhotoError('Missing argument: ' + key);
  if (args.from || args.to) {
    const from = args.from ? date(args.from) : -Infinity;
    const to = args.to ? date(args.to) : Infinity;
    if (from >= to) throw new PhotoError('from must be earlier than to.');
  }
  if (name === 'count_photos' && (!args.interval || args.interval === 'total') && args.cursor)
    throw new PhotoError('Only grouped counts have cursors.');
}

function date(value) {
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2}))?$/.exec(value);
  const millis = Date.parse(value.length === 10 ? value + 'T00:00:00' : value);
  if (!match || !Number.isFinite(millis) || Number(match[3]) > new Date(Date.UTC(+match[1], +match[2], 0)).getUTCDate())
    throw new PhotoError('Use a valid YYYY-MM-DD or ISO date-time with Z or an offset.');
  return millis / 1000;
}

function pagination(source, name, args) {
  const filters = Object.keys(args).sort().filter(k => !['cursor','limit'].includes(k)).map(k => [k,args[k]]);
  const fingerprint = createHash('sha256').update(JSON.stringify([source,name,filters])).digest('base64url').slice(0, 20);
  let after;
  if (args.cursor) {
    try {
      const [hash, value, id] = JSON.parse(Buffer.from(args.cursor, 'base64url').toString('utf8'));
      if (hash !== fingerprint || !(typeof value === 'string' || Number.isFinite(value)) || typeof id !== 'string') throw Error();
      after = [value, id];
    } catch { throw new PhotoError('Invalid cursor. Use the same tool and original filters.'); }
  }
  const limit = args.limit ?? 20;
  return { after, size: limit + 1, page(rows) {
    if (rows.length <= limit) return {};
    rows.pop();
    const last = rows.at(-1);
    return { next_cursor: Buffer.from(JSON.stringify([fingerprint, last.sort_key, last.id])).toString('base64url') };
  } };
}

function fold(value) {
  return String(value || '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
}

function conditions(args) {
  const where = [];
  const values = [];
  const time = args.date_field === 'added' ? 'm.added' : 'm.taken';
  if (args.from) { where.push(time + ' >= ?'); values.push(date(args.from)); }
  if (args.to) { where.push(time + ' < ?'); values.push(date(args.to)); }
  for (const flag of ['favorite', 'screenshot', 'live']) {
    if (args[flag] !== undefined) { where.push('m.' + flag + ' = ?'); values.push(Number(args[flag])); }
  }
  if (args.kind) { where.push('m.kind = ?'); values.push(args.kind); }
  if (args.album_id) {
    where.push('m.id IN (SELECT media_id FROM membership WHERE album_id = ?)');
    values.push(args.album_id);
  }
  if (args.query) {
    where.push('(' + ['filename','title','caption','keywords'].map(col => 'instr(fold(m.' + col + '), ?) > 0').join(' OR ') + ')');
    values.push(...Array(4).fill(fold(args.query)));
  }
  return { sql: where.join(' AND ') || '1', time, values };
}

const iso = seconds => seconds != null && Math.abs(seconds) < 8640000000000 ? new Date(seconds * 1000).toISOString() : null;
const bool = value => value == null ? null : Boolean(value);
const clip = (value, limit = 256) => typeof value === 'string' ? value.slice(0,limit) : null;
const brief = row => ({
  id: row.id, filename: clip(row.filename), kind: row.kind, taken: iso(row.taken), added: iso(row.added),
  favorite: bool(row.favorite), screenshot: bool(row.screenshot), live: bool(row.live),
  width: row.width, height: row.height, ...(row.kind === 'video' ? { duration_seconds: row.duration } : {})
});

function albums(db, args, paging) {
  const values = [fold(args.name)];
  let after = '';
  if (paging.after) { after = 'AND (fold(g.name), g.id) > (?, ?)'; values.push(...paging.after); }
  const rows = db.prepare(`SELECT g.id, g.name, fold(g.name) AS sort_key,
      (SELECT count(DISTINCT m.id) FROM membership r JOIN media m ON m.id=r.media_id WHERE r.album_id=g.id) AS count
    FROM albums g WHERE instr(fold(g.name), ?) > 0 ${after}
    ORDER BY sort_key, g.id LIMIT ?`).all(...values, paging.size);
  return { ...paging.page(rows), albums: rows.map(r => ({ id:r.id, name:clip(r.name), count:r.count })) };
}

function search(db, args, paging) {
  const { time, sql, values } = conditions(args);
  const asc = args.order === 'oldest';
  const direction = asc ? 'ASC' : 'DESC';
  const key = `coalesce(${time}, ${asc ? '1e15' : '-1e15'})`;
  let after = '';
  if (paging.after) {
    after = `AND (${key},m.id) ${asc ? '>' : '<'} (?,?)`;
    values.push(...paging.after);
  }
  const rows = db.prepare(`SELECT m.id,m.filename,m.taken,m.added,m.kind,m.favorite,m.screenshot,m.live,
    m.width,m.height,m.duration,${key} AS sort_key FROM media m WHERE ${sql} ${after}
    ORDER BY sort_key ${direction},m.id ${direction} LIMIT ?`).all(...values, paging.size);
  return { ...paging.page(rows), photos: rows.map(brief) };
}

function details(db, ids) {
  const get = db.prepare('SELECT * FROM media WHERE id=?');
  const groups = db.prepare(`SELECT DISTINCT g.id, g.name FROM albums g JOIN membership r ON r.album_id=g.id
    WHERE r.media_id=? ORDER BY g.name, g.id LIMIT 51`);
  const photos = [], unavailable = [];
  for (const id of ids) {
    const row = get.get(id);
    if (!row) { unavailable.push(id); continue; }
    const member = groups.all(id);
    photos.push({ ...brief(row), title:clip(row.title), caption:clip(row.caption,1024), keywords:clip(row.keywords),
      albums:member.slice(0,50).map(a => ({id:a.id, name:clip(a.name)})), more_albums:member.length > 50 });
  }
  return { photos, unavailable };
}

function counts(db, args, paging) {
  const { time, sql, values } = conditions(args);
  const columns = "count(*) AS total, count(*) FILTER(WHERE kind='photo') AS photos, count(*) FILTER(WHERE kind='video') AS videos";
  const overall = db.prepare(`SELECT ${columns} FROM media m WHERE ${sql}`).get(...values);
  if (!args.interval || args.interval === 'total') return { overall };
  const format = { year:'%Y', month:'%Y-%m', day:'%Y-%m-%d' }[args.interval];
  const key = `coalesce(strftime('${format}',${time},'unixepoch','localtime'),'unknown')`;
  const rows = db.prepare(`SELECT ${key} AS sort_key, '' AS id, ${columns}
    FROM media m WHERE ${sql} AND ${key} > ? GROUP BY sort_key ORDER BY sort_key LIMIT ?`)
    .all(...values, paging.after?.[0] ?? '', paging.size);
  return { overall, interval:args.interval, time_zone:Intl.DateTimeFormat().resolvedOptions().timeZone,
    ...paging.page(rows), buckets:rows.map(({sort_key, id, ...r}) => ({ period:sort_key, ...r })) };
}

export function runTool(library, name, args) {
  const { db, source } = library;
  const warnings = [...(library.warnings || [])];
  if (library.resolveFile) {
    if (args.live !== undefined) throw new PhotoError('Windows does not provide a Live Photo flag.');
    if (args.favorite !== undefined && db.prepare('SELECT 1 FROM media WHERE favorite IS NULL LIMIT 1').get()) {
      warnings.push('Windows does not report favorite status for every item. Only known values match.');
    }
    if (name !== 'find_albums') warnings.push('Windows uses file modification time when capture time is missing. Added uses file creation time.');
  }
  const paging = pagination(source, name, args);
  if (name === 'read_image') {
    const row = db.prepare('SELECT * FROM media WHERE id=?').get(args.id);
    if (!row) throw new PhotoError('Item unavailable. Search for a visible media ID first.');
    return preview(library, row, args.max_size ?? 1024);
  }
  db.function('fold', { deterministic:true }, fold);
  const result = {
    search_photos: () => search(db, args, paging),
    read_photos: () => details(db, args.ids),
    find_albums: () => albums(db, args, paging),
    count_photos: () => counts(db, args, paging)
  }[name]();
  return { source, ...(warnings?.length ? { warnings } : {}), ...result };
}
