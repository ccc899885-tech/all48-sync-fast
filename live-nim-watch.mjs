#!/usr/bin/env node
/**
 * live-nim-watch.mjs —— 直播鸡腿榜「实时」主源：直接监听口袋48 直播间云信聊天室的消息推送
 * =====================================================================================
 * 为什么有它（2026-12-31 站长）：
 *   「用了我们的方式监听了，然后更新礼物呗，然后其他的 48fan 可以做成兜底，按之前的逻辑。
 *     重复的就不要统计，就要去重。」
 *
 *   直播间送礼不走房间 IM，它走云信聊天室的长连接推送（谁什么时候送了什么）：
 *     remoteExtension.messageType = PRESENT_*（PRESENT_NORMAL / PRESENT_FULLSCREEN_TWO …）
 *     remoteExtension.giftInfo = { giftId, giftName, giftNum, money, acceptUser:{userId,userName,starName}, sourceId }
 *   之前 live-sse-sync（48fan 转发的同一套消息）是唯一实时源，受 48fan 限流：
 *   跨年夜 429 刷屏 + 在播列表整轮为空，实时只覆盖 27%。用我们自己的 chatroom 客户端
 *   （nim-client/chatroom.cjs，云信 commonlink 协议）直接进在播直播间的聊天室，秒级收礼物消息。
 *
 * 与 48fan 的关系：
 *   · 本脚本是主源，写 /api/lv/all（room=2, ch='nim'）
 *   · live-sse-sync 继续跑（ch='sse'）做兜底
 *   · worker 写入层有「直播跨通道模糊去重」（room=2，±60s，同 mid|gift|num|sn 一对一，ch 不同才判重）
 *     ⇒ 同一笔被两路各报一次只会留一条；本脚本再按 msg.uuid + 同笔短窗(5s) 自去除一次。
 *
 * 在播列表：48fan /api/member-lives（status=2）为主，空则官方 getLiveList 兜底；
 *           liveId → roomId 用官方 getLiveOne（要 POCKET48_TOKEN + SCRAPE_PROXY）。
 *
 * 环境变量：SITE_URL / INGEST_TOKEN / POCKET48_TOKEN / SCRAPE_PROXY
 *           NIM2_ACCID / NIM2_PW（可选；没有就从 /api/live/nimcred 取 525 账号）
 *           ROOMS_MAX（默认 20）  SCAN_MS（默认 60000）  FLUSH_MS（默认 15000）
 *           RUN_MINUTES（0=常驻）  DRY=1 只打日志不上报  PORT（healthz，默认 8791）
 */
import http from 'node:http';
import { createRequire } from 'node:module';
import { postJson } from './lib/api.mjs';
import { priceOf } from './lib/gift-price.mjs';

const require = createRequire(import.meta.url);
const { createNimCommonlinkChatroomClient } = require('./nim-client/chatroom.cjs');

const F48 = process.env.F48_BASE || 'https://48fan.com';
const UA = process.env.F48_UA
  || 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const APPKEY = process.env.NIM_APPKEY || '632feff1f4c838541ab75195d1ceb3fa';
const SITE = (process.env.SITE_URL || '').replace(/\/+$/, '');
const INGEST = process.env.INGEST_TOKEN || '';
const TOKEN = process.env.POCKET48_TOKEN || '';
const DRY = !!process.env.DRY;
const RUN_MINUTES = Math.max(0, Number(process.env.RUN_MINUTES || 0));
const ROOMS_MAX = Math.max(1, Number(process.env.ROOMS_MAX || 20));
const SCAN_MS = Math.max(15000, Number(process.env.SCAN_MS || 60000));
const FLUSH_MS = Math.max(3000, Number(process.env.FLUSH_MS || 15000));
const PORT = Number(process.env.PORT == null ? 8791 : process.env.PORT);
const CH = 'nim';
const BJ = 8 * 3600e3;

const since = Date.now();
const say = (...a) => console.log(new Date(Date.now() + BJ).toISOString().slice(11, 19), ...a);

/* ───────────────────────── 账号 ───────────────────────── */
async function nimCred() {
  const a = String(process.env.NIM2_ACCID || '').trim();
  const p = String(process.env.NIM2_PW || '').trim();
  if (a && p) return { accid: a, pwd: p, from: 'env' };
  try {
    const r = await fetch(SITE + '/api/live/nimcred', {
      headers: { 'x-ingest-token': INGEST, 'user-agent': 'all48-live-nim/1.0' },
      signal: AbortSignal.timeout(15000),
    });
    const j = await r.json();
    if (j && j.ok && j.accid && j.pwd) return { accid: j.accid, pwd: j.pwd, from: 'site' };
    say('取 NIM 凭证失败：' + JSON.stringify(j).slice(0, 120));
  } catch (e) {
    say('取 NIM 凭证异常：' + String((e && e.message) || e).slice(0, 120));
  }
  return null;
}

/* ───────────────────────── 在播列表 ───────────────────────── */
async function f48Json(path, timeout = 25000) {
  const r = await fetch(F48 + path, {
    headers: { 'user-agent': UA, accept: 'application/json', referer: F48 + '/' },
    signal: AbortSignal.timeout(timeout),
  });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return await r.json();
}

/** 48fan 在播列表（status=2 直播中） */
async function lives48fan() {
  const d = await f48Json('/api/member-lives');
  return (d.lives || [])
    .filter((x) => x && x.liveId && Number(x.status) === 2)
    .map((x) => ({ liveId: String(x.liveId), nick: String(x.nickname || '') }));
}

/** 官方在播兜底：getLiveList(record:false) → status=2 */
async function livesOfficial() {
  if (!TOKEN) return [];
  try {
    let list = [];
    try {
      const r = await postJson('/live/api/v1/live/getLiveList', { debug: true, next: '0', record: false }, { token: TOKEN, retries: 1 });
      list = (r && r.content && r.content.liveList) || [];
    } catch (e) { say('  官方在播列表失败：' + String((e && e.message) || e).slice(0, 80)); }
    return list
      .filter((x) => x && x.liveId && Number(x.status) === 2)
      .map((x) => ({
        liveId: String(x.liveId),
        nick: String((x.userInfo && x.userInfo.nickname) || ''),
      }));
  } catch (e) {
    say('  官方在播兜底异常：' + String((e && e.message) || e).slice(0, 80));
    return [];
  }
}

async function fetchLives() {
  let list = [];
  try { list = await lives48fan(); } catch (e) { say('48fan 在播列表失败：' + String((e && e.message) || e).slice(0, 80)); }
  if (!list.length) {
    const off = await livesOfficial();
    if (off.length) { say(`🛟 48fan 在播为空 → 官方 getLiveList 兜底 ${off.length} 场`); list = off; }
  }
  return list;
}

/** liveId → 聊天室 roomId（官方 getLiveOne） */
async function roomIdOf(liveId) {
  if (!TOKEN) return '';
  try {
    const r = await postJson('/live/api/v1/live/getLiveOne', { liveId: String(liveId) }, { token: TOKEN, retries: 1 });
    const c = (r && r.content) || {};
    return String(c.roomId || '');
  } catch (e) {
    return '';
  }
}

/* ───────────────────────── 房间 / 消息 ───────────────────────── */
const rooms = new Map();     // liveId → { liveId, roomId, nick, client, state, giftN, lastEvAt, tries, nextTryAt }
const seenUuid = new Set();  // msg.uuid 去重（重连重放）
const recentGift = new Map();// `${mid}|${g}|${num}|${sn}` → 最近一次记入的 t（同笔防双事件，5s 窗）
let pending = [];            // 待上报 lv:all 行
let totalGift = 0;
let stopped = false;

function onMsg(room, m) {
  const ext = m.remoteExtension || {};
  const mt = String(ext.messageType || '');
  if (!/^PRESENT/i.test(mt)) return;                    // 只要送礼消息
  const gi = ext.giftInfo;
  if (!gi) return;
  const g = String(gi.giftName || '').trim();
  if (!g) return;
  const num = Math.max(1, Math.floor(Number(gi.giftNum) || 1));
  const acc = gi.acceptUser || {};
  const mid = Number(acc.userId) || 0;
  if (!mid) return;
  const uuid = String(m.uuid || '');
  if (uuid) { if (seenUuid.has(uuid)) return; seenUuid.add(uuid); if (seenUuid.size > 20000) seenUuid.clear(); }
  // 时间：m.time 是毫秒（云信服务器时间）；万一缺失用本地时间
  let t = Number(m.time) || 0;
  if (t > 0 && t < 1e12) t *= 1000;                      // 秒级兜底
  if (!t) t = Date.now();
  // 送礼人昵称：与 48fan SSE 的 sn 对齐（它取 sender/senderName），这里多候选兜底
  const sn = String(
    ext.senderName || ext.senderNick || ext.sender
    || (ext.user && (ext.user.nickName || ext.user.nickname || ext.user.userName))
    || m.fromNick || ''
  ).slice(0, 40);
  // 同笔防双事件（同一笔可能同时推 PRESENT_NORMAL + PRESENT_FULLSCREEN_TWO）
  const rk = mid + '|' + g + '|' + num + '|' + sn;
  const rp = recentGift.get(rk) || 0;
  if (Math.abs(t - rp) <= 5000) return;
  recentGift.set(rk, t);
  if (recentGift.size > 5000) recentGift.clear();

  const v = priceOf(String(gi.giftId || ''), g) || Number(gi.money) || 0;
  room.giftN++;
  room.lastEvAt = Date.now();
  totalGift++;
  pending.push({ t, mid, sid: room.liveId, sn, g, num, v, room: 2, ch: CH });
  say(`  🎁 ${String(acc.starName || acc.userName || room.nick || mid)} ${num} 个 ${g} ← ${sn || '?'} [${mt}]`);
}

function attach(room) {
  if (room.state === 'connecting' || room.state === 'live') return;
  room.state = 'connecting';
  room.tries = (room.tries || 0) + 1;
  const cli = createNimCommonlinkChatroomClient({
    appKey: APPKEY, account: room.accid, token: room.pwd, roomId: room.roomId,
    onMessage: (m) => onMsg(room, m),
    onConnected: () => { room.state = 'live'; room.tries = 0; room.lastEvAt = Date.now(); },
    onDisconnected: () => { if (room.state === 'live') room.state = 'dead'; },
    onError: (e) => { if ((room.tries || 0) <= 1) say(`  ⚠️ [${room.nick || room.liveId}] ${String((e && e.message) || e).slice(0, 80)}`); },
  });
  room.client = cli;
  cli.connect().then(() => {
    room.state = 'live';
    room.lastEvAt = Date.now();
    say(`  ● ${room.nick || room.liveId} 聊天室已连上（roomId ${room.roomId}，在线 房间数 ${rooms.size}）`);
  }).catch((e) => {
    room.state = 'dead';
    room.client = null;
    const wait = Math.min(120000, 5000 * Math.pow(1.8, Math.min(room.tries || 1, 6)));
    room.nextTryAt = Date.now() + wait;
    say(`  ✗ ${room.nick || room.liveId} 连接失败：${String((e && e.message) || e).slice(0, 90)}（${Math.round(wait / 1000)}s 后再试）`);
  });
}

async function scan(cred) {
  let lives = [];
  try { lives = await fetchLives(); } catch (e) { say('在播列表异常：' + String((e && e.message) || e).slice(0, 80)); }
  const want = new Map(lives.map((x) => [x.liveId, x]));
  // 下播清理：列表非空才清理（列表为空可能是接口抽风，别把所有连接都断了）
  if (want.size) {
    for (const [id, room] of rooms) {
      if (!want.has(id)) {
        try { room.client?.destroy(); } catch { }
        rooms.delete(id);
        say(`  ○ ${room.nick || id} 下播（本场收 ${room.giftN} 个礼物事件）`);
      }
    }
  }
  let added = 0;
  for (const x of lives) {
    if (rooms.has(x.liveId)) continue;
    if (rooms.size >= ROOMS_MAX) break;
    const roomId = await roomIdOf(x.liveId);
    if (!roomId) continue;
    rooms.set(x.liveId, {
      liveId: x.liveId, roomId, nick: x.nick || '', accid: cred.accid, pwd: cred.pwd,
      client: null, state: 'wait', giftN: 0, lastEvAt: 0, tries: 0, nextTryAt: 0,
    });
    added++;
  }
  if (added) say(`新开播 ${added} 个 → 房间 ${rooms.size}/${ROOMS_MAX}`);
  // 连接 / 重连：每次 scan 只尝试几个未连上的（错峰，不挤爆云信）
  let tryN = 0;
  for (const room of rooms.values()) {
    if (room.state === 'live' || room.state === 'connecting') continue;
    if (Date.now() < (room.nextTryAt || 0)) continue;
    attach(room);
    if (++tryN >= 3) break;
  }
  const liveN = [...rooms.values()].filter((r) => r.state === 'live').length;
  say(`📡 在播 ${lives.length} | 房间 ${rooms.size} | 已连 ${liveN} | 累计礼物 ${totalGift} | 待上报 ${pending.length}`);
}

/* ───────────────────────── 上报 ───────────────────────── */
async function flush() {
  if (!pending.length) return;
  const items = pending;
  pending = [];
  if (DRY || !SITE) { say(`(DRY) 待上报 ${items.length} 条：${JSON.stringify(items.slice(0, 3))}`); return; }
  try {
    const r = await fetch(SITE + '/api/lv/all', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-ingest-token': INGEST, 'user-agent': 'all48-live-nim/1.0' },
      body: JSON.stringify({ ch: CH, items }),
      signal: AbortSignal.timeout(30000),
    });
    const d = await r.json().catch(() => ({}));
    say(`  ⬆ 鸡腿榜 ${items.length} 条 → ${JSON.stringify(d.days || d).slice(0, 160)}`);
  } catch (e) {
    say(`  ⚠️ 上报失败（${String((e && e.message) || e).slice(0, 60)}），${items.length} 条塞回去`);
    pending = items.concat(pending).slice(-4000);
  }
}

/* ───────────────────────── 主循环 ───────────────────────── */
const cred = await nimCred();
if (!cred) { say('没有可用的云信账号，退出'); process.exit(1); }
say(`启动：账号 ${cred.accid.slice(0, 12)}…（${cred.from}）| site=${SITE || '(空)'} | 上限 ${ROOMS_MAX} 间 | RUN ${RUN_MINUTES || '∞'} 分钟${DRY ? ' DRY' : ''}`);

if (PORT) {
  http.createServer((req, res) => {
    if (req.url === '/' || req.url === '/healthz') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        ok: !stopped,
        uptimeSec: Math.round((Date.now() - since) / 1000),
        rooms: [...rooms.values()].map((r) => ({ nick: r.nick, liveId: r.liveId, roomId: r.roomId, state: r.state, gift: r.giftN })),
        totalGift, pending: pending.length,
      }, null, 1));
      return;
    }
    res.writeHead(404); res.end();
  }).listen(PORT, '127.0.0.1', () => say(`healthz http://127.0.0.1:${PORT}/healthz`));
}

let scanBusy = false;
const scanTimer = setInterval(async () => {
  if (scanBusy || stopped) return;
  scanBusy = true;
  try { await scan(cred); } catch (e) { say('scan 异常：' + String((e && e.message) || e).slice(0, 80)); } finally { scanBusy = false; }
}, SCAN_MS);
const flushTimer = setInterval(() => { void flush(); }, FLUSH_MS);

await scan(cred);

if (RUN_MINUTES) {
  setTimeout(async () => {
    stopped = true;
    clearInterval(scanTimer); clearInterval(flushTimer);
    for (const room of rooms.values()) { try { room.client?.destroy(); } catch { } }
    await flush();
    say(`到点 ${RUN_MINUTES} 分钟，退出（共记 ${totalGift} 个礼物事件）`);
    process.exit(0);
  }, RUN_MINUTES * 60000);
}
// 常驻：不主动退出（Actions 里由 RUN_MINUTES 收尾；本机 kill 亦可）
