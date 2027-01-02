import { pool } from './db.js';

/**
 * Photo and video adverts on the hotspot login page.
 *
 * The operator uploads a picture or a short video in Hotspot → Adverts; every active one is shown on the login page, above the
 * bundles, one after another. The file is kept in the database (like the logo), so it is served by this API from the ISP's own
 * address, which every hotspot already lets guests reach before they pay (the walled garden): nothing else has to be opened up
 * on the routers, and a guest with no internet yet still sees it.
 *
 * Views are counted when the file is fetched from the start (a video's later range requests are not new views); clicks when the
 * guest taps an advert with a link, through /hotspot/ad/:id/go.
 */

export const LIMITS = { image: 2 * 1024 * 1024, video: 12 * 1024 * 1024 };
const MIME = {
  'image/jpeg': 'image', 'image/png': 'image', 'image/webp': 'image', 'image/gif': 'image',
  'video/mp4': 'video', 'video/webm': 'video',
};
const MAX_ADS = 10;

const bad = (msg, code = 400) => Object.assign(new Error(msg), { httpStatus: code });

function cleanUrl(v) {
  const s = String(v ?? '').trim();
  if (!s) return null;
  const u = /^https?:\/\//i.test(s) ? s : `https://${s}`;
  try { const x = new URL(u); return /^https?:$/.test(x.protocol) ? x.toString().slice(0, 500) : null; } catch { return null; }
}

export async function list(tenantId) {
  const { rows } = await pool.query(
    `select id, kind, mime, bytes, title, link_url, active, sort, views, clicks, created_at, updated_at
       from hotspot_ads where tenant_id=$1 order by sort, created_at`, [tenantId]);
  return rows;
}

export async function create(tenantId, body) {
  const m = /^data:([\w./+-]+);base64,(.+)$/s.exec(String(body?.dataUrl ?? ''));
  if (!m) throw bad('Choose a photo or a video file.');
  const kind = MIME[m[1]];
  if (!kind) throw bad('Use a JPG, PNG, WebP or GIF photo, or an MP4 or WebM video.');
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length > LIMITS[kind]) {
    throw bad(kind === 'video'
      ? 'That video is too large. Keep it under 12 MB: a short clip of 15 to 30 seconds is best on a slow connection.'
      : 'That photo is too large. Keep it under 2 MB.');
  }
  const { rows: [{ n }] } = await pool.query('select count(*)::int as n from hotspot_ads where tenant_id=$1', [tenantId]);
  if (n >= MAX_ADS) throw bad(`You can have up to ${MAX_ADS} adverts. Delete one first.`);
  const { rows: [ad] } = await pool.query(
    `insert into hotspot_ads (tenant_id, kind, mime, data, bytes, title, link_url, sort)
     values ($1,$2,$3,$4,$5,$6,$7,$8)
     returning id, kind, mime, bytes, title, link_url, active, sort, views, clicks, created_at, updated_at`,
    [tenantId, kind, m[1], buf, buf.length, String(body?.title ?? '').trim().slice(0, 80) || null, cleanUrl(body?.linkUrl), n]);
  return ad;
}

export async function update(tenantId, id, body) {
  const sets = []; const vals = [tenantId, id];
  const add = (sql, v) => { vals.push(v); sets.push(sql.replace('?', `$${vals.length}`)); };
  if (body?.title !== undefined) add('title = ?', String(body.title ?? '').trim().slice(0, 80) || null);
  if (body?.linkUrl !== undefined) {
    const u = cleanUrl(body.linkUrl);
    if (String(body.linkUrl ?? '').trim() && !u) throw bad('That link does not look like a web address.');
    add('link_url = ?', u);
  }
  if (body?.active !== undefined) add('active = ?', !!body.active);
  if (body?.sort !== undefined && Number.isInteger(Number(body.sort))) add('sort = ?', Number(body.sort));
  if (!sets.length) throw bad('Nothing to change.');
  const { rows: [ad] } = await pool.query(
    `update hotspot_ads set ${sets.join(', ')}, updated_at = now() where tenant_id=$1 and id=$2
     returning id, kind, mime, bytes, title, link_url, active, sort, views, clicks, created_at, updated_at`, vals);
  if (!ad) throw bad('No such advert.', 404);
  return ad;
}

export async function remove(tenantId, id) {
  const { rowCount } = await pool.query('delete from hotspot_ads where tenant_id=$1 and id=$2', [tenantId, id]);
  if (!rowCount) throw bad('No such advert.', 404);
}

/** The active adverts, as the login page needs them (no file bytes). */
export async function forPage(tenantId) {
  const { rows } = await pool.query(
    `select id, kind, title, link_url, extract(epoch from updated_at)::bigint as v
       from hotspot_ads where tenant_id=$1 and active order by sort, created_at limit ${MAX_ADS}`, [tenantId]);
  return rows;
}

/**
 * The file itself, with byte ranges: Safari on an iPhone will not play a video served without them. The tenant is the one whose
 * address was asked for, so one ISP's advert id cannot be read through another's.
 */
export async function serve(tenantId, id, req, res) {
  if (!/^[0-9a-f-]{36}$/i.test(String(id))) return res.status(404).end();
  const { rows: [meta] } = await pool.query(
    'select mime, bytes from hotspot_ads where tenant_id=$1 and id=$2', [tenantId, id]);
  if (!meta) return res.status(404).end();
  res.set('Cache-Control', 'public, max-age=86400');
  res.set('Accept-Ranges', 'bytes');
  res.type(meta.mime);
  const range = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range ?? ''));
  let start = 0; let end = meta.bytes - 1;
  if (range) {
    if (range[1] === '' && range[2] !== '') { start = Math.max(0, meta.bytes - Number(range[2])); } else {
      start = Number(range[1] || 0);
      if (range[2] !== '') end = Math.min(end, Number(range[2]));
    }
    if (start > end || start >= meta.bytes) { res.set('Content-Range', `bytes */${meta.bytes}`); return res.status(416).end(); }
  }
  // substring on bytea is 1-based.
  const { rows: [part] } = await pool.query(
    'select substring(data from $3 for $4) as chunk from hotspot_ads where tenant_id=$1 and id=$2',
    [tenantId, id, start + 1, end - start + 1]);
  if (!part) return res.status(404).end();
  if (start === 0 && req.method !== 'HEAD') pool.query('update hotspot_ads set views = views + 1 where id=$1', [id]).catch(() => {});
  if (range) {
    res.status(206).set('Content-Range', `bytes ${start}-${end}/${meta.bytes}`);
  }
  res.set('Content-Length', String(part.chunk.length));
  if (req.method === 'HEAD') return res.end();
  return res.end(part.chunk);
}

/** A tap on an advert: counted, then on to the advertiser's page. */
export async function click(tenantId, id, res) {
  if (!/^[0-9a-f-]{36}$/i.test(String(id))) return res.status(404).end();
  const { rows: [ad] } = await pool.query(
    'update hotspot_ads set clicks = clicks + 1 where tenant_id=$1 and id=$2 and link_url is not null returning link_url', [tenantId, id]);
  if (!ad) return res.status(404).send('This advert has no link.');
  return res.redirect(302, ad.link_url);
}
