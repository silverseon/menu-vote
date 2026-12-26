import { getStore } from '@netlify/blobs';
import { createHash } from 'node:crypto';

const COLLECTIONS = ['polls', 'menus', 'sides', 'votes', 'orders', 'songs'];
const LIMIT = { polls: 50, menus: 500, sides: 1000, votes: 300, songs: 3000 };
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

const SEED = {
  polls: { p1: { title: '저녁 식사', emoji: '🍽️', ord: 1, closed: false } },
  menus: {
    n01: { pollId: 'p1', emoji: '🍕', name: '피자', desc: '', ord: 1 },
    n02: { pollId: 'p1', emoji: '🍗', name: '치킨', desc: '', ord: 2 },
    n03: { pollId: 'p1', emoji: '🍖', name: '족발+막국수', desc: '', ord: 3 },
    n04: { pollId: 'p1', emoji: '🍢', name: '떡볶이', desc: '', ord: 4 },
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
  if (col === 'polls') { put('title', (v) => str(v, 16)); put('closed', Boolean); if (d.mode === 'order') o.mode = 'order'; }
  if (col === 'menus' || col === 'polls') put('link', (v) => { const s = str(v, 500); if (s && !/^https?:\/\//i.test(s)) throw new Bad('link'); return s; });
  if (col === 'menus') {
    put('name', (v) => str(v, 20)); put('desc', (v) => str(v, 30));
  }
  if (col === 'sides') { put('name', (v) => str(v, 20)); put('menuId', (v) => str(v, 64)); }
  if (col === 'songs') { put('no', (v) => str(v, 8).replace(/\D/g, '')); put('title', (v) => str(v, 80)); put('singer', (v) => str(v, 80)); put('state', (v) => (['got', 'sung'].includes(v) ? v : '')); put('gotAt', num); put('sungAt', num); }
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
  const state = { polls: {}, menus: {}, sides: {}, votes: {}, orders: {}, songs: {} };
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

// 이름이 같으면 기기나 브라우저가 달라도 같은 사람이다. 글자가 완전히 같아야 하고 띄어쓰기, 대소문자도 구분한다 (앞뒤 공백만 제거)
const personId = (name) => {
  const n = str(String(name ?? '').normalize('NFC'), 12);
  return n ? createHash('sha256').update(n).digest('hex').slice(0, 24) : null;
};

// 바뀐 선택만 받아서 합친다. 같은 사람이 두 기기에서 눌러도 다른 기기의 선택이 지워지지 않는다.
async function vote(store, s, { name, changes }) {
  const id = personId(name);
  if (!id || !changes || typeof changes !== 'object') throw new Bad('vote');
  if (!has(s.votes, id) && Object.keys(s.votes).length >= LIMIT.votes) throw new Bad('full');
  const real = (k) => (k.startsWith('s:') ? has(s.sides, k.slice(2)) : has(s.menus, k));
  const merged = { ...(s.votes[id]?.picks || {}) };
  // 정하기 투표는 'want', 주문 받기는 수량(1~99)으로 저장한다
  const isOrder = (k) => s.polls[(k.startsWith('s:') ? s.sides[k.slice(2)] : s.menus[k]).pollId]?.mode === 'order';
  for (const k of Object.keys(changes).slice(0, 1500)) {
    const n = changes[k] === true || changes[k] === 'want' ? 1 : Math.floor(Number(changes[k])) || 0;
    if (n > 0 && real(k)) merged[k] = isOrder(k) ? Math.min(n, 99) : 'want'; else delete merged[k];
  }
  const picks = Object.fromEntries(Object.entries(merged).filter(([k]) => real(k)));
  return store.setJSON(`votes/${id}`, { name: str(name, 12), picks, t: Date.now() });
}

// 한 투표에 딸린 모두의 표를 지운다 (메뉴와 사이드, 다른 투표의 표는 그대로)
async function resetPoll(store, s, { id }) {
  if (!ID.test(id || '') || !has(s.polls, id)) throw new Bad('poll');
  const inPoll = (k) => (k.startsWith('s:') ? s.sides[k.slice(2)] : s.menus[k])?.pollId === id;
  return Promise.all(Object.entries(s.votes).map(([vid, v]) => {
    const keep = Object.fromEntries(Object.entries(v.picks || {}).filter(([k]) => !inPoll(k)));
    return Object.keys(keep).length === Object.keys(v.picks || {}).length ? null : store.setJSON(`votes/${vid}`, { ...v, picks: keep, t: Date.now() });
  }));
}

// 카드 순서는 메뉴와 따로 저장한다. 순서를 바꾸는 동안 다른 사람이 메뉴를 고쳐도 서로 덮어쓰지 않는다
async function reorder(store, s, { id, ids }) {
  if (!ID.test(id || '') || !has(s.polls, id) || s.polls[id].closed || !Array.isArray(ids)) throw new Bad('order');
  const list = [...new Set(ids.slice(0, LIMIT.menus))].filter((m) => typeof m === 'string' && has(s.menus, m) && s.menus[m].pollId === id);
  return store.setJSON(`orders/${id}`, { ids: list });
}

async function apply(store, s, { op, col, id, data, actor }) {
  if (!COLLECTIONS.includes(col) || col === 'votes' || col === 'orders' || !ID.test(id || '') || id === '__proto__') throw new Bad('path');
  const c = s[col], key = `${col}/${id}`;
  if (op !== 'delete' && !has(c, id) && Object.keys(c).length >= LIMIT[col]) throw new Bad('full');
  // 투표 마감, 다시 열기, 삭제는 만든 사람(닉네임이 완전히 같은 사람)만. 만든 사람 기록이 없는 투표는 누구나 할 수 있다
  if (col === 'polls' && op !== 'set' && has(c, id) && c[id].byName && personId(c[id].byName) !== personId(actor)) throw new Bad('owner');
  // 노래 신청 취소는 신청한 사람만
  if (col === 'songs' && op === 'delete' && has(c, id) && c[id].byName && personId(c[id].byName) !== personId(actor)) throw new Bad('owner');
  if (op === 'delete') {
    const menus = col === 'polls' ? Object.keys(s.menus).filter((m) => s.menus[m].pollId === id) : col === 'menus' ? [id] : [];
    const sides = Object.keys(s.sides).filter((x) => menus.includes(s.sides[x].menuId));
    const keys = new Set([key, ...(col === 'polls' ? [`orders/${id}`] : []), ...menus.map((m) => `menus/${m}`), ...sides.map((x) => `sides/${x}`)]);
    return Promise.all([...keys].map((k) => store.delete(k)));
  }
  if (op === 'update') {
    if (!has(c, id)) throw new Bad('missing');
    const next = clean(col, data || {});
    delete next.byName; delete next.mode; // 만든 사람과 방식은 나중에 바꿀 수 없다
    return store.setJSON(key, { ...c[id], ...next });
  }
  if (op !== 'set' || has(c, id)) throw new Bad('op');
  const v = clean(col, data || {});
  if (col !== 'polls' && col !== 'songs' && !has(s.polls, v.pollId)) throw new Bad('poll');
  if (col === 'sides' && !has(s.menus, v.menuId)) throw new Bad('menu');
  return store.setJSON(key, v);
}

export default async (req) => {
  const store = getStore({ name: 'menu-vote', consistency: 'strong' });
  try {
    if (req.method === 'GET') {
      const { rev, state } = await load(store);
      if (new URL(req.url).searchParams.get('rev') === rev) return json({ same: true });
      return json({ rev, state });
    }
    if (req.method !== 'POST') return json({ error: 'method' }, 405);
    const text = await req.text();
    if (text.length > 100000) return json({ error: 'size' }, 413);
    let body; try { body = JSON.parse(text); } catch { return json({ error: 'json' }, 400); }
    const { state } = await load(store);
    if (body?.op === 'vote') await vote(store, state, body);
    else if (body?.op === 'resetPoll') await resetPoll(store, state, body);
    else if (body?.op === 'reorder') await reorder(store, state, body);
    else await apply(store, state, body || {});
    return json(await load(store));
  } catch (e) {
    if (e instanceof Bad) return json({ error: e.message }, 400);
    console.error(e);
    return json({ error: 'server' }, 500);
  }
};

export const config = { path: '/api' };
