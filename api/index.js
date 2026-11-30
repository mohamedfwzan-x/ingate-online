'use strict';
/* InGate API on Vercel + Supabase. Same endpoints as the old server.js. */
const crypto = require('crypto');
const { createClient } = require('@supabase/supabase-js');

const ACCESS_CODE = process.env.ACCESS_CODE || '';
const sb = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false }
});

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const norm = (n) => String(n || '').trim().replace(/\s+/g, ' ').toLowerCase();
const lower = (v) => String(v).toLowerCase();

function recount(ev) {
  const ids = {};
  (ev.log || []).forEach((r) => { if (r.status !== 'denied') ids[lower(r.id)] = true; });
  ev.guestCount = Object.keys(ev.guests.guests).length;
  ev.checkedIn = Object.keys(ids).length;
  ev.scanCount = (ev.log || []).length;
}
function validGuests(g) {
  return g && typeof g === 'object' && g.guests && typeof g.guests === 'object' && !Array.isArray(g.guests) && Array.isArray(g.order);
}
function authorised(req) {
  if (!ACCESS_CODE) return true;
  const a = Buffer.from(String(req.headers['x-access-code'] || '')), b = Buffer.from(ACCESS_CODE);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
const send = (res, code, obj) => {
  res.setHeader('Cache-Control', 'no-store');
  res.status(code).json(obj);
};
async function dbErr(r) { if (r.error) throw new Error(r.error.message); return r.data; }

async function bump() { return Number(await dbErr(await sb.rpc('bump_rev'))); }
async function getRev() {
  const d = await dbErr(await sb.from('app_state').select('value').eq('key', 'meta').single());
  return d.value.rev;
}
async function getCurrent() {
  const d = await dbErr(await sb.from('app_state').select('value').eq('key', 'current').single());
  return d.value.eventId || null;
}
async function setCurrent(id) {
  await dbErr(await sb.from('app_state').upsert({ key: 'current', value: { eventId: id } }));
}
async function getEvent(id) {
  const d = await dbErr(await sb.from('events').select('data,version').eq('id', id).maybeSingle());
  return d ? { ev: d.data, version: d.version } : null;
}
async function nameTaken(name, exceptId) {
  const rows = await dbErr(await sb.from('events').select('id,data->>name'));
  const n = norm(name);
  return rows.some((r) => r.id !== exceptId && norm(r.name) === n);
}
/* optimistic save: returns false if someone else changed the event meanwhile */
async function saveEvent(ev, expectedVersion) {
  if (expectedVersion === null) {
    const r = await sb.from('events').insert({ id: ev.id, data: ev, version: 1 });
    if (r.error) { if (r.error.code === '23505') return false; throw new Error(r.error.message); }
    return true;
  }
  const r = await sb.from('events').update({ data: ev, version: expectedVersion + 1, updated_at: new Date().toISOString() })
    .eq('id', ev.id).eq('version', expectedVersion).select('id');
  if (r.error) throw new Error(r.error.message);
  return r.data.length === 1;
}
async function withRetry(fn) {
  for (let i = 0; i < 8; i++) { const out = await fn(); if (out !== 'retry') return out; await new Promise((r) => setTimeout(r, 30 + Math.random() * 80)); }
  throw new Error('busy');
}

async function readBody(req) {
  let b = req.body;
  if (b && typeof b === 'object' && !Buffer.isBuffer(b)) return b;
  if (Buffer.isBuffer(b)) b = b.toString('utf8');
  if (typeof b === 'string' && b.length) { try { return JSON.parse(b); } catch (e) { return {}; } }
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'DELETE') return {};
  // body not pre-parsed: read the raw stream
  try {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString('utf8');
    return raw ? JSON.parse(raw) : {};
  } catch (e) { return {}; }
}

module.exports = async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const viaRewrite = url.searchParams.get('p');
    let apiPath;
    if (viaRewrite !== null) {
      apiPath = '/' + viaRewrite.replace(/^\/+|\/+$/g, '');
    } else {
      const p = url.pathname.replace(/\/+$/, '');
      apiPath = p.slice(p.indexOf('/api/') + 4);
    }
    const body = await readBody(req);

    if (req.method === 'GET' && apiPath === '/health') return send(res, 200, { ok: true });
    if (req.method === 'GET' && apiPath === '/keepalive') {
      /* daily ping (Vercel Cron) - does a tiny database read so Supabase free plan never pauses; returns no data */
      await getRev();
      return send(res, 200, { ok: true, alive: true });
    }
    if (!authorised(req)) return send(res, 401, { error: 'access code required' });

    if (req.method === 'GET' && apiPath === '/sync') {
      const since = parseInt(url.searchParams.get('since'), 10);
      const rev = await getRev();
      if (since === rev) return send(res, 200, { rev, unchanged: true });
      const rows = await dbErr(await sb.from('events').select('data'));
      return send(res, 200, { rev, current: await getCurrent(), events: rows.map((r) => r.data) });
    }

    if (req.method === 'POST' && apiPath === '/current') {
      if (body.eventId === null) await setCurrent(null);
      else if (typeof body.eventId === 'string' && await getEvent(body.eventId)) await setCurrent(body.eventId);
      else return send(res, 404, { error: 'unknown event' });
      return send(res, 200, { ok: true, rev: await bump() });
    }

    let m = apiPath.match(/^\/events\/([^/]+)$/);
    if (m) {
      const id = decodeURIComponent(m[1]);
      if (!ID_RE.test(id)) return send(res, 400, { error: 'bad id' });

      if (req.method === 'PUT') {
        const out = await withRetry(async () => {
          const found = await getEvent(id);
          const isNew = !found;
          let ev = found ? found.ev : null;
          if (isNew) {
            if (!validGuests(body.guests)) return { code: 400, obj: { error: 'guests required', got: Object.keys(body || {}) } };
            ev = { id, name: '', createdAt: Date.now(), updatedAt: Date.now(), sourceFile: '', rev: 0, guests: { guests: {}, order: [] }, log: [] };
          }
          if (typeof body.name === 'string') {
            const name = body.name.trim().slice(0, 120);
            if (!name) return { code: 400, obj: { error: 'name required' } };
            if (await nameTaken(name, id)) return { code: 409, obj: { error: 'name_taken' } };
            ev.name = name;
          }
          if (isNew && !ev.name) return { code: 400, obj: { error: 'name required' } };
          if (typeof body.createdAt === 'number') ev.createdAt = body.createdAt;
          if (typeof body.sourceFile === 'string') ev.sourceFile = body.sourceFile.slice(0, 200);
          if (body.guests !== undefined) {
            if (!validGuests(body.guests)) return { code: 400, obj: { error: 'bad guests' } };
            ev.guests = { guests: body.guests.guests, order: body.guests.order };
          }
          if (body.log !== undefined) {
            if (!Array.isArray(body.log)) return { code: 400, obj: { error: 'bad log' } };
            ev.log = body.log;
          }
          if (body.fixedDate && typeof body.updatedAt === 'number') { ev.updatedAt = body.updatedAt; ev.fixedDate = true; }
          else if (body.importDate && typeof body.updatedAt === 'number') { ev.updatedAt = body.updatedAt; }
          else if (!ev.fixedDate) ev.updatedAt = Date.now();
          ev.rev = (ev.rev || 0) + 1;
          recount(ev);
          const ok = await saveEvent(ev, found ? found.version : null);
          return ok ? { code: 200, ev } : 'retry';
        });
        if (out.code !== 200) return send(res, out.code, out.obj);
        return send(res, 200, { ok: true, rev: await bump(), event: out.ev });
      }

      if (req.method === 'DELETE') {
        await dbErr(await sb.from('events').delete().eq('id', id));
        if (await getCurrent() === id) await setCurrent(null);
        return send(res, 200, { ok: true, rev: await bump() });
      }
    }

    m = apiPath.match(/^\/events\/([^/]+)\/rows$/);
    if (m && req.method === 'POST') {
      const id = decodeURIComponent(m[1]);
      const rows = Array.isArray(body.rows) ? body.rows : [];
      const out = await withRetry(async () => {
        const found = await getEvent(id);
        if (!found) return { code: 404 };
        const ev = found.ev; ev.log = ev.log || [];
        const have = {};
        ev.log.forEach((r) => { if (r.rid) have[r.rid] = true; });
        for (const raw of rows) {
          if (!raw || typeof raw !== 'object') continue;
          if (raw.rid && have[raw.rid]) continue;
          const row = Object.assign({}, raw);
          const key = lower(row.id);
          const alreadyIn = ev.log.some((r) => lower(r.id) === key && r.status === 'invited');
          if (row.status === 'invited' && alreadyIn) {
            if (row.exception) continue;
            row.status = 'repeat';
          } else if (row.status === 'repeat' && !alreadyIn) {
            row.status = 'invited';
          }
          if (row.rid) have[row.rid] = true;
          ev.log.push(row);
        }
        if (!ev.fixedDate) ev.updatedAt = Date.now();
        ev.rev = (ev.rev || 0) + 1;
        recount(ev);
        return (await saveEvent(ev, found.version)) ? { code: 200, ev } : 'retry';
      });
      if (out.code === 404) return send(res, 404, { error: 'unknown event' });
      return send(res, 200, { ok: true, rev: await bump(), event: out.ev });
    }

    return send(res, 404, { error: 'not found' });
  } catch (e) {
    console.error('API error', req.method, req.url, e && e.stack || e);
    return send(res, 500, { error: 'server error', detail: String(e && e.message || e).slice(0, 300) });
  }
};
