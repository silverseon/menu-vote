import { getStore } from '@netlify/blobs';
import { createHash, randomBytes, scryptSync } from 'node:crypto';

const COLLECTIONS = ['polls', 'menus', 'sides', 'votes', 'orders', 'songs', 'rounds'];
const LIMIT = { polls: 50, menus: 500, sides: 1000, votes: 300, songs: 3000, rounds: 200 };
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
  const state = { polls: {}, menus: {}, sides: {}, votes: {}, orders: {}, songs: {}, rounds: {} };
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
  for (const b of blobs.filter((x) => COLLECTIONS.includes(x.key.split('/')[0])).sort((x, y) => (x.key < y.key ? -1 : 1))) h.update(b.key + b.etag);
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
// 모두의 표를 지우는 것은 그 투표를 만든 사람만
async function resetPoll(store, s, { id, actor }) {
  if (!ID.test(id || '') || !has(s.polls, id)) throw new Bad('poll');
  if (s.polls[id].byName && personId(s.polls[id].byName) !== personId(actor)) throw new Bad('owner');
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

/* ---------- 신청곡 전체 현황은 관리자 비밀번호로 연 기기만 ----------
   닉네임과 상관없이 비밀번호를 맞게 넣은 기기에 전체 신청곡을 보낸다.
   비밀번호를 처음 정하고 바꾸는 것만 운영자 닉네임으로 할 수 있다. 저장소가 공개라서 비밀번호는 코드에 절대 적지 않는다. */
const ADMIN = '438420588a0c75e51088d2bd'; // 운영자 닉네임의 personId
const sha = (v) => createHash('sha256').update(String(v)).digest('hex');
const passHash = (pass, salt) => scryptSync(String(pass).normalize('NFC'), salt, 32).toString('hex');

// 지금 보고 있는 사람. admin: 'new' 비밀번호를 아직 안 정함(운영자에게만), 'locked' 비밀번호 필요, 'open' 열림
async function viewer(store, req, actor) {
  let name = actor;
  if (name === undefined) { try { name = decodeURIComponent(req.headers.get('x-name') || ''); } catch { name = ''; } }
  const id = personId(name), key = req.headers.get('x-key');
  const who = { id, name: str(String(name ?? '').normalize('NFC'), 12), owner: id === ADMIN, admin: 'locked' };
  if (!who.owner && !key) return who;
  const a = await store.get('meta/admin', { type: 'json' });
  if (!a) { if (who.owner) who.admin = 'new'; } else if (key && a.keys.includes(sha(key))) who.admin = 'open';
  return who;
}

// 다른 사람의 신청곡은 화면에서 가리는 게 아니라 아예 보내지 않는다. 불러주셨는지도 운영자만 알 수 있게, 신청자에게는 접수됨으로만 보낸다.
// 부른 노래는 취소할 수 없으므로 취소 단추를 감추라는 표시(fixed)만 붙인다
const forOwner = ({ gotAt, sungAt, ...x }) => ({ ...x, state: x.state ? 'got' : '', ...(x.state === 'sung' ? { fixed: true } : {}) });
function viewFor(who, { rev, state }) {
  const songs = who.admin === 'open' ? state.songs : Object.fromEntries(Object.entries(state.songs).filter(([, x]) => who.id && personId(x.byName) === who.id).map(([id, x]) => [id, forOwner(x)]));
  return { rev: `${rev}-${sha(who.id + who.admin).slice(0, 8)}`, admin: who.admin, owner: who.owner, state: { ...state, songs } };
}

// 비밀번호로 열기. 처음이면 새로 정하고, 이미 연 기기에서는 바꿀 수 있다. 5번 틀리면 10분 동안 막는다
async function unlock(store, who, { pass }) {
  const a = await store.get('meta/admin', { type: 'json' }), key = randomBytes(24).toString('hex');
  if (typeof pass !== 'string' || pass.length > 60) throw new Bad('pass');
  if (who.admin === 'locked') {
    if (!a) throw new Bad('none');
    if (a.until > Date.now()) throw new Bad('wait');
    if (passHash(pass, a.salt) !== a.hash) {
      const miss = (a.miss || 0) + 1;
      await store.setJSON('meta/admin', { ...a, miss: miss >= 5 ? 0 : miss, until: miss >= 5 ? Date.now() + 600000 : 0 });
      throw new Bad(miss >= 5 ? 'wait' : 'pass');
    }
    await store.setJSON('meta/admin', { ...a, miss: 0, until: 0, keys: [...a.keys, sha(key)].slice(-30) });
  } else {
    if (!who.owner) throw new Bad('owner');
    if (pass.length < 6) throw new Bad('short');
    const salt = randomBytes(16).toString('hex');
    await store.setJSON('meta/admin', { salt, hash: passHash(pass, salt), keys: [sha(key)], miss: 0, until: 0 });
  }
  return key;
}

/* ---------- 신청 기간과 중복 신청 ----------
   운영자가 신청을 시작하고 마감한다. 한 기간 안에서는 누가 신청했든 같은 노래를 한 번만 받는다 (이미 부른 노래도 포함). */
const openRound = (s) => Object.keys(s.rounds).find((id) => !s.rounds[id].endAt);
const lastRound = (s) => Object.keys(s.rounds).sort((a, b) => s.rounds[b].no - s.rounds[a].no)[0];

async function round(store, s, who, { act }) {
  if (who.admin !== 'open') throw new Bad('owner');
  const open = openRound(s), last = lastRound(s), now = Date.now();
  if (act === 'start') {
    if (open) throw new Bad('opened');
    if (Object.keys(s.rounds).length >= LIMIT.rounds) throw new Bad('full');
    return store.setJSON(`rounds/r${now}`, { no: last ? s.rounds[last].no + 1 : 1, startAt: now, endAt: 0, ord: now });
  }
  if (act === 'close' && open) return store.setJSON(`rounds/${open}`, { ...s.rounds[open], endAt: now });
  if (act === 'reopen' && !open && last) return store.setJSON(`rounds/${last}`, { ...s.rounds[last], endAt: 0 });
  throw new Bad('round');
}

// 띄어쓰기, 대소문자, 문장 부호, 괄호 안 설명은 빼고 비교한다
const bare = (v) => { const t = String(v || '').normalize('NFC').toLowerCase(), f = (x) => x.replace(/[^\p{L}\p{N}]/gu, ''); return f(t.replace(/\([^)]*\)/g, '')) || f(t) || t.trim(); };
// 'same' 같은 노래, 'maybe' 제목은 같은데 가수나 번호가 비어 있어서 다른 노래인지 알 수 없음, '' 다른 노래
function compare(a, b) {
  if (a.no && b.no && a.no === b.no) return 'same';
  if (bare(a.title) !== bare(b.title)) return '';
  if (a.singer && b.singer) return bare(a.singer) === bare(b.singer) ? 'same' : '';
  return a.no && b.no ? '' : 'maybe';
}
function checkSong(s, who, x, roundId, self) {
  const hits = Object.entries(s.songs).filter(([id, y]) => id !== self && y.roundId === roundId).map(([, y]) => [compare(x, y), y]).filter(([k]) => k);
  if (hits.some(([k, y]) => k === 'same' && personId(y.byName) === who.id)) throw new Bad('mine');
  if (hits.some(([k]) => k === 'same')) throw new Bad('dup');
  if (hits.length) throw new Bad(x.no && x.singer ? 'maybe' : 'fill');
}

// 두 사람이 같은 순간에 같은 노래를 신청해도 하나만 받도록 노래 신청은 한 번에 한 명씩 처리한다
async function inLine(store, job) {
  const key = 'meta/songline', me = randomBytes(8).toString('hex'), end = Date.now() + 7000;
  const holder = () => store.get(key, { type: 'json' });
  while (!((await store.setJSON(key, { t: Date.now(), me }, { onlyIfNew: true })).modified && (await holder())?.me === me)) {
    const held = await holder();
    if (held && Date.now() - held.t > 9000) { await store.delete(key); continue; } // 처리하다 멈춘 것은 치운다
    if (Date.now() > end) throw new Bad('busy');
    await new Promise((r) => setTimeout(r, 60 + Math.random() * 120));
  }
  try { return await job(); } finally { if ((await holder())?.me === me) await store.delete(key); }
}

// 닉네임을 고쳐 적었을 때 그 이름으로 신청한 노래를 새 이름으로 옮긴다
function moveSongs(store, s, who, { to }) {
  const name = str(String(to ?? '').normalize('NFC'), 12);
  if (!who.id || !personId(name)) throw new Bad('name');
  return Promise.all(Object.entries(s.songs).filter(([, x]) => personId(x.byName) === who.id).map(([id, x]) => store.setJSON(`songs/${id}`, { ...x, byName: name })));
}

async function apply(store, s, { op, col, id, data, actor }, who) {
  if (!COLLECTIONS.includes(col) || ['votes', 'orders', 'rounds'].includes(col) || !ID.test(id || '') || id === '__proto__') throw new Bad('path');
  const c = s[col], key = `${col}/${id}`;
  if (op !== 'delete' && !has(c, id) && Object.keys(c).length >= LIMIT[col]) throw new Bad('full');
  // 투표 마감, 다시 열기, 삭제는 만든 사람(닉네임이 완전히 같은 사람)만. 만든 사람 기록이 없는 투표는 누구나 할 수 있다
  if (col === 'polls' && op !== 'set' && has(c, id) && c[id].byName && personId(c[id].byName) !== personId(actor)) throw new Bad('owner');
  // 신청곡: 신청은 본인 이름으로만, 취소는 본인만(부른 노래는 불가), 고치기는 본인과 운영자, 접수와 불러주심 표시는 운영자만
  if (col === 'songs') {
    if (!who.id) throw new Bad('name');
    const boss = who.admin === 'open';
    if (op === 'set') {
      if (!openRound(s)) throw new Bad('closed');
      data = { ...data, byName: who.name, ord: Date.now(), state: '' };
    } else if (has(c, id)) {
      const mine = personId(c[id].byName) === who.id;
      if (op === 'delete' ? !mine : !mine && !boss) throw new Bad('owner');
      if (op === 'delete' && c[id].state === 'sung') throw new Bad('sung');
      if (!boss && op === 'update') {
        if (c[id].state) throw new Bad('got'); // 접수된 뒤에는 운영자만 고칠 수 있다
        data = Object.fromEntries(Object.entries(data || {}).filter(([k]) => ['title', 'singer', 'no'].includes(k)));
      }
    }
  }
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
    if (col === 'songs' && ['title', 'singer', 'no'].some((k) => has(next, k) && next[k] !== c[id][k])) checkSong(s, who, { ...c[id], ...next }, c[id].roundId, id);
    return store.setJSON(key, { ...c[id], ...next });
  }
  if (op !== 'set' || has(c, id)) throw new Bad('op');
  const v = clean(col, data || {});
  if (col !== 'polls' && col !== 'songs' && !has(s.polls, v.pollId)) throw new Bad('poll');
  if (col === 'songs') { if (!v.title) throw new Bad('name'); v.roundId = openRound(s); checkSong(s, who, v, v.roundId, id); }
  if (col === 'sides' && !has(s.menus, v.menuId)) throw new Bad('menu');
  return store.setJSON(key, v);
}

export default async (req) => {
  const store = getStore({ name: 'menu-vote', consistency: 'strong' });
  try {
    if (req.method === 'GET') {
      const out = viewFor(await viewer(store, req), await load(store));
      return json(new URL(req.url).searchParams.get('rev') === out.rev ? { same: true } : out);
    }
    if (req.method !== 'POST') return json({ error: 'method' }, 405);
    const text = await req.text();
    if (text.length > 100000) return json({ error: 'size' }, 413);
    let body; try { body = JSON.parse(text); } catch { return json({ error: 'json' }, 400); }
    const who = await viewer(store, req, body?.actor ?? '');
    if (body?.op === 'unlock') return json({ key: await unlock(store, who, body) });
    if (['round', 'moveSongs'].includes(body?.op) || body?.col === 'songs') {
      await inLine(store, async () => {
        const { state } = await load(store);
        await (body.op === 'round' ? round(store, state, who, body) : body.op === 'moveSongs' ? moveSongs(store, state, who, body) : apply(store, state, body, who));
      });
      return json(viewFor(who, await load(store)));
    }
    const { state } = await load(store);
    if (body?.op === 'vote') await vote(store, state, body);
    else if (body?.op === 'resetPoll') await resetPoll(store, state, body);
    else if (body?.op === 'reorder') await reorder(store, state, body);
    else await apply(store, state, body || {}, who);
    return json(viewFor(who, await load(store)));
  } catch (e) {
    if (e instanceof Bad) return json({ error: e.message }, 400);
    console.error(e);
    return json({ error: 'server' }, 500);
  }
};

export const config = { path: '/api' };
