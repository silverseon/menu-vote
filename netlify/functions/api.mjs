import { getStore } from '@netlify/blobs';
import { createHash } from 'node:crypto';

const COLLECTIONS = ['polls', 'menus', 'sides', 'votes'];
const LIMIT = { polls: 50, menus: 500, sides: 1000, votes: 300 };
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

const SEED = {
  polls: { p1: { title: '저녁 식사', emoji: '🍽️', ord: 1, closed: false } },
  menus: {
    n01: { pollId: 'p1', emoji: '🍕', name: '피자', desc: '', by: '', ord: 1 },
    n02: { pollId: 'p1', emoji: '🍗', name: '치킨', desc: '', by: '', ord: 2 },
    n03: { pollId: 'p1', emoji: '🍖', name: '족발+막국수', desc: '', by: '', ord: 3 },
    n04: { pollId: 'p1', emoji: '🍢', name: '떡볶이', desc: '', by: '', ord: 4 },
  },
};

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });

class Bad extends Error {}
const str = (v, max) => String(v ?? '').trim().slice(0, max);

// 정해진 항목만, 정해진 길이까지만 저장한다
function clean(col, d) {
  const o = {};
  const put = (k, f) => { if (has(d, k)) o[k] = f(d[k]); };
  const num = (v) => (Number.isFinite(v) ? v : Date.now());
  put('emoji', (v) => str(v, 16));
  put('byName', (v) => str(v, 12));
  put('ord', num);
  put('pollId', (v) => str(v, 64));
  if (col === 'polls') { put('title', (v) => str(v, 16)); put('closed', Boolean); }
  if (col === 'menus') {
    put('name', (v) => str(v, 20)); put('desc', (v) => str(v, 30));
    put('link', (v) => { const s = str(v, 500); if (s && !/^https?:\/\//i.test(s)) throw new Bad('link'); return s; });
  }
  if (col === 'sides') { put('name', (v) => str(v, 20)); put('menuId', (v) => str(v, 64)); }
  if ((has(o, 'name') && !o.name) || (has(o, 'title') && !o.title)) throw new Bad('name');
  return o;
}

// 항목 하나를 파일 하나로 저장한다. 여러 명이 동시에 눌러도 서로의 표를 덮어쓰지 않는다.
const cache = new Map(); // key -> { etag, data } : 바뀐 항목만 다시 읽기 위한 메모
let seeded = false;

async function load(store) {
  if (!seeded) {
    if (!(await store.get('meta/seeded'))) {
      await Promise.all(['polls', 'menus'].flatMap((c) => Object.entries(SEED[c]).map(([id, d]) => store.setJSON(`${c}/${id}`, d))));
      await store.set('meta/seeded', '1');
    }
    seeded = true;
  }
  const { blobs } = await store.list();
  const live = new Set(blobs.map((b) => b.key));
  for (const k of cache.keys()) if (!live.has(k)) cache.delete(k);
  const state = { polls: {}, menus: {}, sides: {}, votes: {} };
  const h = createHash('sha256');
  await Promise.all(blobs.map(async ({ key, etag }) => {
    const [col, id] = key.split('/');
    if (!COLLECTIONS.includes(col)) return;
    let c = cache.get(key);
    if (!c || c.etag !== etag) {
      const data = await store.get(key, { type: 'json' });
      if (!data) return;
      c = { etag, data };
      cache.set(key, c);
    }
    state[col][id] = c.data;
  }));
  for (const b of [...blobs].sort((x, y) => (x.key < y.key ? -1 : 1))) h.update(b.key + b.etag);
  return { rev: h.digest('hex').slice(0, 20), state };
}

async function apply(store, s, { op, col, id, data }, me) {
  if (!COLLECTIONS.includes(col) || !ID.test(id || '') || id === '__proto__') throw new Bad('path');
  const c = s[col], key = `${col}/${id}`;
  if (op !== 'delete' && !has(c, id) && Object.keys(c).length >= LIMIT[col]) throw new Bad('full');
  if (col === 'votes') {
    // 투표는 본인 것만 바꿀 수 있다
    if (op !== 'set' || !me || id !== me) throw new Bad('vote');
    const picks = {};
    for (const k of Object.keys(data?.picks || {}).slice(0, 1500)) {
      const real = k.startsWith('s:') ? has(s.sides, k.slice(2)) : has(s.menus, k);
      if (real && data.picks[k] === 'want') picks[k] = 'want';
    }
    return store.setJSON(key, { name: str(data?.name, 12), picks, t: Date.now() });
  }
  if (op === 'delete') {
    const menus = col === 'polls' ? Object.keys(s.menus).filter((m) => s.menus[m].pollId === id) : col === 'menus' ? [id] : [];
    const sides = Object.keys(s.sides).filter((x) => menus.includes(s.sides[x].menuId));
    const keys = new Set([key, ...menus.map((m) => `menus/${m}`), ...sides.map((x) => `sides/${x}`)]);
    return Promise.all([...keys].map((k) => store.delete(k)));
  }
  if (op === 'update') {
    if (!has(c, id)) throw new Bad('missing');
    return store.setJSON(key, { ...c[id], ...clean(col, data || {}) });
  }
  if (op !== 'set' || has(c, id)) throw new Bad('op');
  const v = clean(col, data || {});
  if (col !== 'polls' && !has(s.polls, v.pollId)) throw new Bad('poll');
  if (col === 'sides' && !has(s.menus, v.menuId)) throw new Bad('menu');
  return store.setJSON(key, { ...v, by: me || '' });
}

export default async (req) => {
  const store = getStore({ name: 'menu-vote', consistency: 'strong' });
  const secret = req.headers.get('x-voter') || '';
  // 기기별 비밀값은 저장하지 않고, 되돌릴 수 없는 id로만 쓴다
  const me = secret.length >= 16 ? createHash('sha256').update(secret).digest('hex').slice(0, 24) : null;
  try {
    if (req.method === 'GET') {
      const { rev, state } = await load(store);
      if (new URL(req.url).searchParams.get('rev') === rev) return json({ same: true });
      return json({ me, rev, state });
    }
    if (req.method !== 'POST') return json({ error: 'method' }, 405);
    const text = await req.text();
    if (text.length > 100000) return json({ error: 'size' }, 413);
    let body; try { body = JSON.parse(text); } catch { return json({ error: 'json' }, 400); }
    await apply(store, (await load(store)).state, body || {}, me);
    return json({ me, ...(await load(store)) });
  } catch (e) {
    if (e instanceof Bad) return json({ error: e.message }, 400);
    console.error(e);
    return json({ error: 'server' }, 500);
  }
};

export const config = { path: '/api' };
