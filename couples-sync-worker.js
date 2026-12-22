// couples-sync：321夫妻同行 的夫妻配對與同步（Cloudflare Worker + D1，綁定名稱 DB）
// 資料表會自動建立。首頁回傳 {"ok":true,"service":"couples-sync","v":3,"group":true,"survey":true}
const V = 3;
const ALLOW = ['https://spch321-sudo.github.io'];
const CODE_MS = 10 * 60 * 1000;
let inited = false;

async function init(db) {
  if (inited) return;
  await db.batch([
    db.prepare('CREATE TABLE IF NOT EXISTS couple (id TEXT PRIMARY KEY, start TEXT, code TEXT, code_exp INTEGER, created INTEGER)'),
    db.prepare('CREATE TABLE IF NOT EXISTS member (tok TEXT PRIMARY KEY, cid TEXT, who INTEGER, name TEXT, seen INTEGER)'),
    db.prepare('CREATE TABLE IF NOT EXISTS item (cid TEXT, k TEXT, who INTEGER, v TEXT, ts INTEGER, PRIMARY KEY (cid, k, who))'),
    db.prepare('CREATE INDEX IF NOT EXISTS item_ts ON item (cid, ts)'),
    db.prepare('CREATE TABLE IF NOT EXISTS tries (ip TEXT, ts INTEGER)'),
    db.prepare('CREATE TABLE IF NOT EXISTS grp (id TEXT PRIMARY KEY, code TEXT UNIQUE, name TEXT, at TEXT, link TEXT, created INTEGER)'),
    db.prepare('CREATE TABLE IF NOT EXISTS gmem (tok TEXT PRIMARY KEY, gid TEXT, fam TEXT, name TEXT, role TEXT, sum TEXT, ts INTEGER)'),
    db.prepare('CREATE TABLE IF NOT EXISTS gmsg (id INTEGER PRIMARY KEY AUTOINCREMENT, gid TEXT, fam TEXT, name TEXT, text TEXT, ts INTEGER)'),
    db.prepare('CREATE INDEX IF NOT EXISTS gmsg_g ON gmsg (gid, id)'),
    db.prepare('CREATE TABLE IF NOT EXISTS survey (aid TEXT, t TEXT, a TEXT, ts INTEGER, PRIMARY KEY (aid, t))')
  ]);
  inited = true;
}
function cors(req) {
  const o = req.headers.get('Origin') || '';
  const h = { 'Access-Control-Allow-Methods': 'GET,POST,DELETE,OPTIONS', 'Access-Control-Allow-Headers': 'Content-Type,Authorization', 'Access-Control-Max-Age': '86400', 'Vary': 'Origin' };
  if (ALLOW.indexOf(o) >= 0 || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(o)) h['Access-Control-Allow-Origin'] = o;
  return h;
}
function out(req, obj, status) {
  const h = cors(req); h['Content-Type'] = 'application/json; charset=utf-8'; h['Cache-Control'] = 'no-store';
  return new Response(JSON.stringify(obj), { status: status || 200, headers: h });
}
function rnd(n) { const a = new Uint8Array(n); crypto.getRandomValues(a); return Array.from(a, b => b.toString(16).padStart(2, '0')).join(''); }
async function sha(s) { const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)); return Array.from(new Uint8Array(d), b => b.toString(16).padStart(2, '0')).join(''); }
function str(v, max) { return String(v == null ? '' : v).slice(0, max); }
function okDate(s) { return /^\d{4}-\d{2}-\d{2}$/.test(s || ''); }
async function auth(req, db) {
  const m = /^Bearer ([0-9a-f]{64})$/.exec(req.headers.get('Authorization') || '');
  if (!m) return null;
  return await db.prepare('SELECT tok, cid, who, name FROM member WHERE tok = ?').bind(await sha(m[1])).first();
}
async function newCode(db, now) {
  for (let i = 0; i < 8; i++) {
    const a = new Uint32Array(1); crypto.getRandomValues(a);
    const code = String(a[0] % 1000000).padStart(6, '0');
    const hit = await db.prepare('SELECT id FROM couple WHERE code = ? AND code_exp > ?').bind(code, now).first();
    if (!hit) return code;
  }
  return null;
}
// 個人項目（只有本人能寫）與夫妻共用項目
function slot(k, who) {
  if (/^(done:[1-8]-[1-7]|rev:[1-8]|dep:[0-9a-z]{6,24})$/.test(k)) return who;
  if (/^(date:[1-8]|meet:\d{10,15}|vow)$/.test(k)) return 9;
  return -1;
}

// ---------- 小家：聚會資訊、本週完成、文字聊天、陪伴員看板 ----------
const GCH = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
async function limited(req, db, now) {
  const ip = req.headers.get('CF-Connecting-IP') || 'x';
  await db.prepare('DELETE FROM tries WHERE ts < ?').bind(now - CODE_MS).run();
  const n = await db.prepare('SELECT COUNT(*) AS n FROM tries WHERE ip = ?').bind(ip).first();
  if (n && n.n >= 10) return true;
  await db.prepare('INSERT INTO tries (ip, ts) VALUES (?,?)').bind(ip, now).run();
  return false;
}
function cleanSum(x) {
  if (!x || typeof x !== 'object') return '';
  const n01 = (v) => (v ? 1 : 0), n05 = (v) => Math.max(0, Math.min(5, Number(v) || 0));
  const pr = Array.isArray(x.prac) ? x.prac : [], rv = Array.isArray(x.rev) ? x.rev : [];
  return JSON.stringify({ w: Math.max(0, Math.min(9, Number(x.w) || 0)), n: x.n === 1 ? 1 : 2, prac: [n05(pr[0]), n05(pr[1])], date: n01(x.date), rev: [n01(rv[0]), n01(rv[1])] });
}
function okLink(s) { s = str(s, 300); return /^https:\/\/[^\s<>"']+$/.test(s) ? s : ''; }
async function gauth(req, db) {
  const m = /^Bearer ([0-9a-f]{64})$/.exec(req.headers.get('Authorization') || '');
  if (!m) return null;
  return await db.prepare('SELECT tok, gid, fam, name, role FROM gmem WHERE tok = ?').bind(await sha(m[1])).first();
}
async function group(req, db, p, b, now) {
  if (p === '/g/new') {
    if (await limited(req, db, now)) return out(req, { ok: false, err: 'slow' }, 429);
    const name = str(b.gname, 20).trim();
    if (!name) return out(req, { ok: false, err: 'name' }, 400);
    let code = '';
    for (let i = 0; i < 8 && !code; i++) {
      const a = new Uint8Array(6); crypto.getRandomValues(a);
      const c = Array.from(a, x => GCH[x % GCH.length]).join('');
      if (!(await db.prepare('SELECT id FROM grp WHERE code = ?').bind(c).first())) code = c;
    }
    if (!code) return out(req, { ok: false, err: 'busy' }, 503);
    const gid = rnd(8), tok = rnd(32);
    await db.batch([
      db.prepare('INSERT INTO grp (id, code, name, at, link, created) VALUES (?,?,?,?,?,?)').bind(gid, code, name, str(b.at, 40), okLink(b.link), now),
      db.prepare('INSERT INTO gmem (tok, gid, fam, name, role, sum, ts) VALUES (?,?,?,?,?,?,?)').bind(await sha(tok), gid, str(b.fam, 40) || rnd(8), str(b.name, 30), 'L', '', now)
    ]);
    return out(req, { ok: true, gtok: tok, role: 'L', code: code });
  }
  if (p === '/g/join') {
    if (await limited(req, db, now)) return out(req, { ok: false, err: 'slow' }, 429);
    const code = str(b.code, 6).toUpperCase();
    const g = /^[A-Z2-9]{6}$/.test(code) ? await db.prepare('SELECT id FROM grp WHERE code = ?').bind(code).first() : null;
    if (!g) return out(req, { ok: false, err: 'code' }, 404);
    const n = await db.prepare('SELECT COUNT(*) AS n FROM gmem WHERE gid = ?').bind(g.id).first();
    if (n && n.n >= 40) return out(req, { ok: false, err: 'full' }, 409);
    const tok = rnd(32);
    await db.prepare('INSERT INTO gmem (tok, gid, fam, name, role, sum, ts) VALUES (?,?,?,?,?,?,?)').bind(await sha(tok), g.id, str(b.fam, 40) || rnd(8), str(b.name, 30), 'M', '', now).run();
    return out(req, { ok: true, gtok: tok, role: 'M', code: code });
  }
  const me = await gauth(req, db);
  if (!me) return out(req, { ok: false, err: 'auth' }, 401);
  const g = await db.prepare('SELECT id, code, name, at, link FROM grp WHERE id = ?').bind(me.gid).first();
  if (!g) return out(req, { ok: false, err: 'auth' }, 401);

  if (p === '/g/poll') {
    const fam = str(b.fam, 40) || me.fam, name = str(b.name != null ? b.name : me.name, 30);
    await db.prepare('UPDATE gmem SET fam = ?, name = ?, sum = ?, ts = ? WHERE tok = ?').bind(fam, name, cleanSum(b.sum), now, me.tok).run();
    const ms = await db.prepare('SELECT fam, name, role, sum, ts FROM gmem WHERE gid = ? ORDER BY ts').bind(g.id).all();
    const by = {};
    for (const m of (ms.results || [])) { const o = by[m.fam] || (by[m.fam] = { fam: m.fam, lead: 0 }); o.name = m.name || o.name || ''; if (m.sum) o.sum = m.sum; o.ts = m.ts; if (m.role === 'L') o.lead = 1; }
    const fams = [];
    for (const k in by) {
      const o = by[k]; let sm = null; try { sm = o.sum ? JSON.parse(o.sum) : null; } catch (e) {}
      if (me.role === 'L') fams.push({ fam: o.fam, name: o.name, lead: o.lead, sum: sm, ts: o.ts });
      else fams.push({ fam: o.fam, name: o.name, lead: o.lead, date: sm && sm.date ? 1 : 0 });
    }
    const after = Number(b.after) || 0;
    const rows = await db.prepare('SELECT id, fam, name, text, ts FROM gmsg WHERE gid = ? AND id > ? ORDER BY id DESC LIMIT 80').bind(g.id, after).all();
    return out(req, { ok: true, role: me.role, g: { code: g.code, name: g.name, at: g.at || '', link: g.link || '' }, fams: fams, msgs: (rows.results || []).reverse() });
  }
  if (p === '/g/send') {
    const text = str(b.text, 600).trim();
    if (!text) return out(req, { ok: false, err: 'empty' }, 400);
    const n = await db.prepare('SELECT COUNT(*) AS n FROM gmsg WHERE gid = ? AND ts > ?').bind(g.id, now - 86400000).first();
    if (n && n.n >= 500) return out(req, { ok: false, err: 'full' }, 429);
    await db.batch([
      db.prepare('DELETE FROM gmsg WHERE gid = ? AND ts < ?').bind(g.id, now - 120 * 86400000),
      db.prepare('INSERT INTO gmsg (gid, fam, name, text, ts) VALUES (?,?,?,?,?)').bind(g.id, me.fam, str(b.name != null ? b.name : me.name, 30), text, now)
    ]);
    return out(req, { ok: true });
  }
  if (p === '/g/del') {
    const id = Number(b.id) || 0;
    const m = await db.prepare('SELECT fam FROM gmsg WHERE id = ? AND gid = ?').bind(id, g.id).first();
    if (!m) return out(req, { ok: true });
    if (me.role !== 'L' && m.fam !== me.fam) return out(req, { ok: false, err: 'deny' }, 403);
    await db.prepare('DELETE FROM gmsg WHERE id = ? AND gid = ?').bind(id, g.id).run();
    return out(req, { ok: true });
  }
  if (p === '/g/set') {
    if (me.role !== 'L') return out(req, { ok: false, err: 'deny' }, 403);
    await db.prepare('UPDATE grp SET name = ?, at = ?, link = ? WHERE id = ?').bind(str(b.gname, 20).trim() || g.name, str(b.at, 40), okLink(b.link), g.id).run();
    return out(req, { ok: true });
  }
  if (p === '/g/leave') {
    await db.prepare('DELETE FROM gmem WHERE tok = ?').bind(me.tok).run();
    const left = await db.prepare('SELECT COUNT(*) AS n FROM gmem WHERE gid = ?').bind(g.id).first();
    if (!left || !left.n) await db.batch([db.prepare('DELETE FROM gmsg WHERE gid = ?').bind(g.id), db.prepare('DELETE FROM grp WHERE id = ?').bind(g.id)]);
    return out(req, { ok: true });
  }
  return out(req, { ok: false, err: 'notfound' }, 404);
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url), p = url.pathname, now = Date.now();
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(req) });
    if (!env.DB) return out(req, { ok: false, err: 'nodb' }, 500);
    try {
      const db = env.DB;
      await init(db);
      if (req.method === 'GET' && p === '/') return out(req, { ok: true, service: 'couples-sync', v: V, group: true, survey: true });
      let b = {};
      if (req.method === 'POST') { try { b = await req.json(); } catch (e) { return out(req, { ok: false, err: 'json' }, 400); } }

      if (req.method === 'POST' && p === '/survey') {
        // 匿名前後測：不含暱稱，也不與夫妻或小家資料相連
        if (await limited(req, db, now)) return out(req, { ok: false, err: 'slow' }, 429);
        const aid = str(b.aid, 40), t = str(b.t, 4), a = Array.isArray(b.a) ? b.a.slice(0, 10).map(x => Math.max(1, Math.min(5, Number(x) || 0))) : [];
        if (!/^[0-9a-z]{8,40}$/.test(aid) || ['pre', 'post', 'fu'].indexOf(t) < 0 || a.length !== 10) return out(req, { ok: false, err: 'bad' }, 400);
        await db.prepare('INSERT INTO survey (aid, t, a, ts) VALUES (?,?,?,?) ON CONFLICT(aid, t) DO UPDATE SET a = excluded.a, ts = excluded.ts').bind(aid, t, JSON.stringify(a), now).run();
        return out(req, { ok: true });
      }

      if (req.method === 'POST' && p.indexOf('/g/') === 0) return await group(req, db, p, b, now);

      if (req.method === 'POST' && p === '/pair/new') {
        const code = await newCode(db, now);
        if (!code) return out(req, { ok: false, err: 'busy' }, 503);
        const cid = rnd(12), tok = rnd(32);
        await db.batch([
          db.prepare('INSERT INTO couple (id, start, code, code_exp, created) VALUES (?,?,?,?,?)').bind(cid, okDate(b.start) ? b.start : '', code, now + CODE_MS, now),
          db.prepare('INSERT INTO member (tok, cid, who, name, seen) VALUES (?,?,?,?,?)').bind(await sha(tok), cid, 0, str(b.name, 12), now)
        ]);
        return out(req, { ok: true, tok: tok, who: 0, code: code, exp: now + CODE_MS, cid: cid });
      }

      if (req.method === 'POST' && p === '/pair/use') {
        const ip = req.headers.get('CF-Connecting-IP') || 'x';
        await db.prepare('DELETE FROM tries WHERE ts < ?').bind(now - CODE_MS).run();
        const n = await db.prepare('SELECT COUNT(*) AS n FROM tries WHERE ip = ?').bind(ip).first();
        if (n && n.n >= 10) return out(req, { ok: false, err: 'slow' }, 429);
        await db.prepare('INSERT INTO tries (ip, ts) VALUES (?,?)').bind(ip, now).run();
        const code = str(b.code, 6);
        if (!/^\d{6}$/.test(code)) return out(req, { ok: false, err: 'code' }, 400);
        const c = await db.prepare('SELECT id, start FROM couple WHERE code = ? AND code_exp > ?').bind(code, now).first();
        if (!c) return out(req, { ok: false, err: 'code' }, 404);
        const two = await db.prepare('SELECT tok FROM member WHERE cid = ? AND who = 1').bind(c.id).first();
        if (two) return out(req, { ok: false, err: 'full' }, 409);
        const first = await db.prepare('SELECT name FROM member WHERE cid = ? AND who = 0').bind(c.id).first();
        const tok = rnd(32);
        await db.batch([
          db.prepare('INSERT INTO member (tok, cid, who, name, seen) VALUES (?,?,?,?,?)').bind(await sha(tok), c.id, 1, str(b.name, 12), now),
          db.prepare('UPDATE couple SET code = NULL, code_exp = 0 WHERE id = ?').bind(c.id)
        ]);
        return out(req, { ok: true, tok: tok, who: 1, start: c.start || '', partner: first ? first.name : '', cid: c.id });
      }

      const me = await auth(req, db);
      if (!me) return out(req, { ok: false, err: 'auth' }, 401);

      if (req.method === 'POST' && p === '/pair/code') {
        const two = await db.prepare('SELECT tok FROM member WHERE cid = ? AND who = 1').bind(me.cid).first();
        if (two) return out(req, { ok: false, err: 'full' }, 409);
        const code = await newCode(db, now);
        if (!code) return out(req, { ok: false, err: 'busy' }, 503);
        await db.prepare('UPDATE couple SET code = ?, code_exp = ? WHERE id = ?').bind(code, now + CODE_MS, me.cid).run();
        return out(req, { ok: true, code: code, exp: now + CODE_MS });
      }

      if (req.method === 'POST' && p === '/sync') {
        const items = Array.isArray(b.items) ? b.items.slice(0, 200) : [];
        const st = [];
        for (const it of items) {
          const k = str(it && it.k, 40), w = slot(k, me.who);
          if (w < 0) continue;
          st.push(db.prepare('INSERT INTO item (cid, k, who, v, ts) VALUES (?,?,?,?,?) ON CONFLICT(cid, k, who) DO UPDATE SET v = excluded.v, ts = excluded.ts').bind(me.cid, k, w, str(it.v, 4000), now));
        }
        st.push(db.prepare('UPDATE member SET name = ?, seen = ? WHERE tok = ?').bind(str(b.name != null ? b.name : me.name, 12), now, me.tok));
        if (me.who === 0 && okDate(b.start)) st.push(db.prepare('UPDATE couple SET start = ? WHERE id = ?').bind(b.start, me.cid));
        await db.batch(st);
        const since = Number(b.since) || 0;
        const rows = await db.prepare('SELECT k, who, v, ts FROM item WHERE cid = ? AND ts >= ? ORDER BY ts LIMIT 1000').bind(me.cid, since).all();
        const ms = await db.prepare('SELECT who, name FROM member WHERE cid = ?').bind(me.cid).all();
        const c = await db.prepare('SELECT start FROM couple WHERE id = ?').bind(me.cid).first();
        const names = ['', '']; let paired = false;
        for (const m of (ms.results || [])) { names[m.who] = m.name || ''; if (m.who === 1) paired = true; }
        return out(req, { ok: true, now: now, items: rows.results || [], names: names, start: c ? c.start : '', paired: paired, cid: me.cid });
      }

      if (req.method === 'DELETE' && p === '/me') {
        await db.batch([
          db.prepare('DELETE FROM item WHERE cid = ? AND who = ?').bind(me.cid, me.who),
          db.prepare('DELETE FROM member WHERE tok = ?').bind(me.tok)
        ]);
        const left = await db.prepare('SELECT COUNT(*) AS n FROM member WHERE cid = ?').bind(me.cid).first();
        if (!left || !left.n) {
          await db.batch([db.prepare('DELETE FROM item WHERE cid = ?').bind(me.cid), db.prepare('DELETE FROM couple WHERE id = ?').bind(me.cid)]);
        }
        return out(req, { ok: true });
      }
      return out(req, { ok: false, err: 'notfound' }, 404);
    } catch (e) {
      return out(req, { ok: false, err: 'server', msg: String(e && e.message || e) }, 500);
    }
  }
};
