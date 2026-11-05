import http from "node:http";
import { readFile } from "node:fs/promises";
import { readFileSync, writeFileSync, renameSync, existsSync } from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";

const MIGRATE_CAP = 10000; // the most a browser's old localStorage balance can carry over to the server (kanban #122)
const PORT = Number(process.env.PORT) || 8080;
const HOST = "127.0.0.1"; // only reachable locally; the tunnel forwards to it

const server = http.createServer(async (req, res) => {
  if (req.url === "/" || req.url === "/index.html") {
    const html = await readFile(new URL("./index.html", import.meta.url));
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    return res.end(html);
  }
  if (req.url === "/history" || req.url.startsWith("/history?")) {
    // Older chat pages for the client (kanban #72): up to `limit` messages with at < before, oldest first.
    const q = new URL(req.url, "http://x").searchParams;
    const before = Number(q.get("before")) || Infinity, limit = Math.min(200, Math.max(1, Number(q.get("limit")) || 100));
    let all = [];
    try {
      all = (await readFile(new URL("./history.jsonl", import.meta.url), "utf8")).split("\n").filter(Boolean)
        .map((l) => { try { return JSON.parse(l); } catch { return null; } })
        .filter((m) => m && m.at < before);
    } catch {}
    const messages = all.slice(-limit).map(({ from, text, at }) => ({ from, text, at }));
    res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
    return res.end(JSON.stringify({ messages, more: all.length > messages.length }));
  }
  if (req.url === "/health") {
    res.writeHead(200, { "content-type": "text/plain" });
    return res.end("ok");
  }
  if (req.method === "GET" && req.url.startsWith("/games/")) return serveGame(req, res);
  res.writeHead(404).end("not found");
});

// Static files for the 🕹️ Arcade (kanban #79): only from ./games, no directory listings.
const GAMES_DIR = fileURLToPath(new URL("./games/", import.meta.url));
const GAME_TYPES = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".json": "application/json", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
  ".svg": "image/svg+xml", ".ogg": "audio/ogg", ".mp3": "audio/mpeg", ".wav": "audio/wav",
  ".woff": "font/woff", ".ttf": "font/ttf", ".eot": "application/vnd.ms-fontobject",
  ".txt": "text/plain; charset=utf-8", ".md": "text/plain; charset=utf-8", ".glsl": "text/plain; charset=utf-8",
  ".vert": "text/plain; charset=utf-8", ".frag": "text/plain; charset=utf-8", "": "text/plain; charset=utf-8",
};
async function serveGame(req, res) {
  const deny = (code) => res.writeHead(code, { "content-type": "text/plain" }).end(code === 403 ? "forbidden" : "not found");
  let rel;
  try { rel = decodeURIComponent(req.url.split("?")[0].slice("/games/".length)); } catch { return deny(403); }
  if (!rel || rel.includes("\0") || rel.includes("\\") || rel.split("/").some((s) => s === ".." || s === ".") || path.isAbsolute(rel)) return deny(403);
  const file = path.resolve(GAMES_DIR, rel);
  if (!file.startsWith(GAMES_DIR)) return deny(403);
  const type = GAME_TYPES[path.extname(file).toLowerCase()];
  if (!type) return deny(404);
  let body;
  try { body = await readFile(file); } catch { return deny(404); } // directories fail with EISDIR -> 404
  res.writeHead(200, {
    "content-type": type,
    "x-content-type-options": "nosniff",
    // The game runs in a sandboxed iframe with an opaque ("null") origin, so its XHR/texture loads are cross-origin.
    "access-control-allow-origin": "*",
    // Keep third-party pages sandboxed even when opened directly in a tab (no access to the chat's storage).
    "content-security-policy": "sandbox allow-scripts allow-pointer-lock",
    "cache-control": "public, max-age=3600",
  });
  res.end(body);
}

// WebRTC offers/answers are several KB each, so allow more than chat alone needs.
const wss = new WebSocketServer({ server, path: "/ws", maxPayload: 64 * 1024 });

const send = (ws, msg) => { if (ws.readyState === 1) ws.send(JSON.stringify(msg)); };
const broadcast = (msg) => { for (const c of wss.clients) send(c, msg); };
const callMembers = () => [...wss.clients].filter((c) => c.inCall);
const sendCounts = () => broadcast({ type: "count", n: wss.clients.size, inCall: callMembers().length });

// Music jam (kanban #94): one shared pattern, in memory only. Every change resends all of it, so it can't drift.
const JAM_ROWS = 8, JAM_STEPS = 16;
const jam = { type: "jam", grid: Array.from({ length: JAM_ROWS }, () => Array(JAM_STEPS).fill(null)), bpm: 110, canSet: true, applied: null };
// "Use this" in Jam Polish (kanban #97): a whole pattern at once. A cell is null, true (a new note: it becomes the sender's) or a name kept from before.
const JAM_LABELS = new Set(["Original", "Earlier", "Groove", "Harmony", "Clean"]);
const jamValidSet = (set) => Array.isArray(set) && set.length === JAM_ROWS && set.every((row) => Array.isArray(row) && row.length === JAM_STEPS
  && row.every((c) => c === null || c === true || (typeof c === "string" && c.length >= 1 && c.length <= 24)));

// Wobble Brawl (kanban #104): a stateless relay. Each browser simulates its own stick figure and reports it here;
// we validate, size-limit and rate-limit, then pass it on. Nothing is stored; only a per-socket "in a round" flag.
const BB_KINDS = new Set(["open", "join", "lobby", "start", "pos", "bonk", "out", "leave"]);
const bbInt = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;
const bbNum = (v, lim) => typeof v === "number" && Number.isFinite(v) && Math.abs(v) <= lim;
function brawlClean(m) {
  if (!bbInt(m.r, 1, 1e9) || typeof m.k !== "string" || !BB_KINDS.has(m.k)) return null;
  const o = { k: m.k, r: m.r };
  if (m.k === "pos") {
    if (!(bbNum(m.x, 2000) && bbNum(m.y, 2000) && bbNum(m.vx, 3000) && bbNum(m.vy, 3000) && (m.f === 1 || m.f === -1) && (m.s === 0 || m.s === 1))) return null;
    Object.assign(o, { x: m.x, y: m.y, vx: m.vx, vy: m.vy, f: m.f, s: m.s });
  } else if (m.k === "bonk") {
    if (!(bbNum(m.x, 2000) && bbNum(m.y, 2000) && (m.f === 1 || m.f === -1))) return null;
    Object.assign(o, { x: m.x, y: m.y, f: m.f });
  } else if (m.k === "lobby" || m.k === "start") {
    if (!Array.isArray(m.p) || m.p.length < 1 || m.p.length > 6) return null;
    o.p = [];
    for (const e of m.p) {
      if (!Array.isArray(e) || typeof e[0] !== "string" || e[0].length > 40 || typeof e[1] !== "string") return null;
      o.p.push([e[0], e[1].slice(0, 24)]);
    }
  }
  return o;
}

// ---- Economy (kanban #122): the server is the only source of truth for coins, items and bank. ----
// A wallet is keyed by a secret token the browser made and sends in hello; tokens are never broadcast.
// Step 1: casino outcomes are still decided by clients, so their payouts are only capped here by bet and rate.
const ECONOMY_FILE = fileURLToPath(new URL("./economy.json", import.meta.url));
const KANBAN_FILE = fileURLToPath(new URL("./kanban.json", import.meta.url));
const eco = existsSync(ECONOMY_FILE) ? JSON.parse(readFileSync(ECONOMY_FILE, "utf8")) : { wallets: {} }; // a corrupt file stops the start instead of wiping everyone
const doneCards = () => { try { return JSON.parse(readFileSync(KANBAN_FILE, "utf8")).filter((c) => c.status === "done"); } catch { return []; } };
eco.debts ??= []; // loans (kanban #112): { id, b: borrower token, l: lender token, n, at }. Tokens stay here, clients only get names.
eco.paidCards ??= doneCards().map((c) => c.id); // cards finished before the ledger existed were already paid in the browsers
let saveTimer = null;
function saveNow() {
  clearTimeout(saveTimer); saveTimer = null;
  try { writeFileSync(`${ECONOMY_FILE}.tmp`, JSON.stringify(eco)); renameSync(`${ECONOMY_FILE}.tmp`, ECONOMY_FILE); }
  catch (err) { console.error("economy save failed", err); }
}
const save = () => { saveTimer ??= setTimeout(saveNow, 500); };
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(sig, () => { if (saveTimer) saveNow(); process.exit(0); });

const GIFTS = { rose: ["🌹", "Rose", 50], tea: ["☕", "Tea", 100], lokum: ["🍬", "Turkish delight", 200], diamond: ["💎", "Diamond", 1500], rocket: ["🚀", "Rocket", 3000] };
const JUKE_PRICE = 5, JUKE_STOP = 10, MSG_EARN = 15, MSG_GAP = 5000, MOTHERLODE = 500, MOTHERLODE_GAP = 3600000, CARD_EARN = 500, BRAWL_PRIZE = 30;
const BUY = { "bomb:smoke": 200, "bomb:flash": 300, "bomb:fart": 150, "bomb:atom": 3000, "bomb:tornado": 800, rapid: 1500, "item:rainbow": 500, "item:pin": 400, "item:shield": 1000, "item:box": 300 };
const SELL = { "stone:fire": 150, "stone:ice": 150, "stone:shadow": 200, "stone:gold": 400, "stone:relic": 1500 };
for (const [id, [, , price]] of Object.entries(GIFTS)) { SELL[`gift:${id}`] = Math.floor(price * 0.5); SELL[`giftall:${id}`] = Math.floor(price * 0.1); } // resale never creates coins
const GIFT_ALL_MAX = 9; // 10% each, so more than 9 receivers would create coins
const BETS = { slot: [10, 50, 100], coin: [10, 50, 100], dice: [10, 50, 100], bj: [10, 50, 100], jp: [10, 50, 100, 500] };
const WIN_MULT = { slot: [1, 15, 40], coin: [1.9], dice: [1.9, 5.7], bj: [1, 2, 2.5] };
const REFUNDS = new Set(["bj", "jp", "juke", "jukestop"]);
const OPEN_MS = 600000, CASINO_NET_HOUR = 6000, METIN_HOUR = 6000, BRAWL_GAP = 60000, BRAWL_HOUR = 300, NEW_WALLETS_PER_IP = 5;
const BANK_TERMS = [{ min: 5, rate: 0.03 }, { min: 15, rate: 0.10 }, { min: 60, rate: 0.45 }], BANK_MAX_LOCKED = 3000, BANK_MAX_TERMS = 20;

const has = (o, k) => typeof k === "string" && Object.hasOwn(o, k);
const isAmt = (n) => Number.isSafeInteger(n) && n > 0 && n <= 1e9;
const walletMsg = (w, extra) => ({ type: "wallet", coins: w.coins, inv: w.inv, bank: w.bank, terms: w.terms, pin: !!w.pin, needMigrate: !w.migrated, ...extra });
function sync(token, extra) { // the new state to every tab of this wallet
  const w = eco.wallets[token];
  for (const c of wss.clients) if (c.token === token) send(c, walletMsg(w, extra));
  save();
}
const refuse = (ws, say) => send(ws, walletMsg(eco.wallets[ws.token], say ? { say } : {})); // also undoes the page's optimistic display
const invAdd = (w, key) => { w.inv[key] = (w.inv[key] || 0) + 1; };
function invTake(w, key) {
  if (!(w.inv[key] > 0)) return false;
  if (--w.inv[key] <= 0) delete w.inv[key];
  return true;
}
const runtime = new Map(); // per token, memory only: open bets and rate limits
function rt(token) {
  if (!runtime.has(token)) runtime.set(token, { open: {}, gap: {}, hour: {} });
  return runtime.get(token);
}
function gapOk(r, key, ms, now) {
  if (now - (r.gap[key] || 0) < ms) return false;
  r.gap[key] = now; return true;
}
function capHour(r, key, n, cap, now) { // how much of n still fits in this hour's cap
  let h = r.hour[key];
  if (!h || now - h.t >= 3600000) h = r.hour[key] = { t: now, sum: 0 };
  const ok = Math.max(0, Math.min(n, cap - h.sum));
  h.sum += ok; return ok;
}
function takeOpen(r, g, now) {
  const b = r.open[g];
  delete r.open[g];
  return b && now - b.at < OPEN_MS ? b : null;
}
// Jackpot and seizure are zero-sum: payouts come only out of what was really paid in, so they can move coins but not create them.
let jpPool = 0, jpAt = 0, seizePool = 0, seizeAt = 0;

// Who may be exempt: the local bot only. The tunnel also arrives from localhost, but always with a cf-connecting-ip header.
const isBot = (ws) => !ws.token && ws.local && ws.name === "Claude (AI)";
const newWallets = new Map(); // ip -> creation times (memory only)
function ecoJoin(ws, token) {
  if (!eco.wallets[token]) {
    if (!ws.local) { // every wallet can claim a migration, so don't let one connection make them without end
      const now = Date.now(), list = (newWallets.get(ws.ip) || []).filter((t) => now - t < 86400000);
      newWallets.set(ws.ip, list);
      if (list.length >= NEW_WALLETS_PER_IP) return send(ws, { type: "wallet", denied: "⚠️ Too many new wallets from this connection today. Use the browser you used before." });
      list.push(now);
    }
    eco.wallets[token] = { coins: 0, inv: {}, bank: 0, terms: [], pin: 0, motherAt: 0, migrated: false };
    save();
  }
  ws.token = token;
  send(ws, walletMsg(eco.wallets[token]));
}

// ---- Loans (kanban #112): the lender's coins move at accept and a debt is recorded. No interest, no forced collection: a debt is a promise. ----
const LOAN_MAX = 10000, LOAN_TTL = 60000, LOAN_GAP = 15000, LOAN_HOUR = 10, LOAN_MAX_OPEN = 20, LOAN_PROMPTS = 3;
const loanAsks = new Map(); // id -> { id, b, l, n, exp }, memory only: a restart drops open requests, not debts
const nameOf = (token) => eco.wallets[token]?.name || "?";
const onlineWallets = () => [...wss.clients].filter((c) => c.token && c.readyState === 1);
function debtsMsg(token) { // the only loan data clients get: names and amounts, never tokens
  const online = [...new Set(onlineWallets().filter((c) => c.token !== token).map((c) => c.name))];
  return { type: "debts", online, list: eco.debts.map((d) => ({ id: d.id, from: nameOf(d.b), to: nameOf(d.l), n: d.n, at: d.at, me: d.b === token ? "b" : d.l === token ? "l" : "" })) };
}
function sendDebts() { for (const c of wss.clients) send(c, debtsMsg(c.token)); }
const askMsg = (q) => ({ type: "loan", k: "ask", id: q.id, from: nameOf(q.b), n: q.n, ms: q.exp - Date.now() });
function askGone(q) {
  loanAsks.delete(q.id);
  for (const c of wss.clients) if (c.token === q.l) send(c, { type: "loan", k: "gone", id: q.id });
}
function loanHello(ws) { // after every hello: the wallet's last-used name, the debts, and any prompt still waiting
  eco.wallets[ws.token].name = ws.name;
  save();
  if (eco.debts.some((d) => d.b === ws.token || d.l === ws.token)) sendDebts(); else send(ws, debtsMsg(ws.token));
  for (const q of loanAsks.values()) if (q.l === ws.token) send(ws, askMsg(q));
}
function loanAction(ws, w, r, m, now) {
  const token = ws.token, n = m.n;
  switch (m.a) {
    case "loans": return send(ws, debtsMsg(token));
    case "loanask": {
      if (!isAmt(n) || n > LOAN_MAX) return refuse(ws, `❌ A loan must be 1 to ${LOAN_MAX} coins.`);
      const owners = new Set(onlineWallets().filter((c) => c.name === m.to).map((c) => c.token)), lender = [...owners][0];
      if (!owners.size) return refuse(ws, "❌ That person isn't online.");
      if (owners.size > 1) return refuse(ws, "❌ More than one person is using that name right now.");
      if (lender === token) return refuse(ws, "❌ You can't borrow from yourself.");
      if (eco.debts.filter((d) => d.b === token).length >= LOAN_MAX_OPEN) return refuse(ws, "❌ You have too many open debts.");
      const asks = [...loanAsks.values()];
      if (asks.some((q) => q.b === token)) return refuse(ws, "❌ You already have a request waiting.");
      if (asks.filter((q) => q.l === lender).length >= LOAN_PROMPTS) return refuse(ws, "❌ That person has too many requests waiting.");
      if (!gapOk(r, "loanask", LOAN_GAP, now)) return refuse(ws, "❌ Wait a few seconds before asking again.");
      if (!capHour(r, "loanask", 1, LOAN_HOUR, now)) return refuse(ws, "❌ Too many loan requests this hour.");
      const q = { id: randomUUID(), b: token, l: lender, n, exp: now + LOAN_TTL };
      loanAsks.set(q.id, q); // whether the lender can afford it is checked at accept, so asking can't probe a balance
      for (const c of wss.clients) if (c.token === lender) send(c, askMsg(q));
      return refuse(ws, `🤝 Asked ${nameOf(lender)} for 🪙 ${n}. Waiting for an answer…`);
    }
    case "loanyes": case "loanno": {
      const q = loanAsks.get(m.id);
      if (!q || q.l !== token || q.exp <= now) return refuse(ws, "❌ That request is gone.");
      askGone(q);
      if (m.a === "loanno") { refuse(ws); return sync(q.b, { say: `🤝 ${nameOf(token)} declined your loan request.` }); }
      if (w.coins < q.n) { refuse(ws, "❌ Not enough coins in your wallet for that loan."); return sync(q.b, { say: `🤝 ${nameOf(token)} couldn't lend you 🪙 ${q.n}.` }); }
      w.coins -= q.n; eco.wallets[q.b].coins += q.n;
      eco.debts.push({ id: randomUUID(), b: q.b, l: token, n: q.n, at: now });
      sync(token, { say: `🤝 You lent ${nameOf(q.b)} 🪙 ${q.n}.` }); sync(q.b, { say: `🤝 ${nameOf(token)} lent you 🪙 ${q.n}. You owe it now.` });
      return sendDebts();
    }
    case "loanpay": {
      const d = eco.debts.find((x) => x.id === m.id);
      if (!d || d.b !== token) return refuse(ws, "❌ That isn't your debt.");
      if (!isAmt(n) || n > d.n) return refuse(ws, `❌ Repay 1 to ${d.n} coins.`);
      if (n > w.coins) return refuse(ws, "❌ Not enough coins in your wallet.");
      w.coins -= n; eco.wallets[d.l].coins += n; d.n -= n;
      if (!d.n) eco.debts.splice(eco.debts.indexOf(d), 1);
      sync(token, { say: `🤝 You repaid ${nameOf(d.l)} 🪙 ${n}${d.n ? `, ${d.n} left` : ", all settled"}.` });
      sync(d.l, { say: `🤝 ${nameOf(token)} repaid you 🪙 ${n}${d.n ? `, ${d.n} left` : ", all settled"}.` });
      return sendDebts();
    }
    case "loanforgive": {
      const d = eco.debts.find((x) => x.id === m.id);
      if (!d || d.l !== token) return refuse(ws, "❌ Only the lender can forgive a debt.");
      eco.debts.splice(eco.debts.indexOf(d), 1);
      sync(token); sync(d.b, { say: `🤝 ${nameOf(token)} forgave your debt of 🪙 ${d.n}.` });
      return sendDebts();
    }
  }
}
setInterval(() => { // an unanswered request just expires
  const now = Date.now();
  for (const q of loanAsks.values()) if (q.exp <= now) { askGone(q); sync(q.b, { say: `🤝 ${nameOf(q.l)} didn't answer your loan request.` }); }
}, 5000);

// Metin stones: same tables and hashes as the page, so type and amounts agree; the server rolls the drop.
const METIN_TYPES = [
  { w: 30, emoji: "🪨", name: "Metin stone", hp: 1, drops: [[50, 0, "coins", 60], [25, 0, "inv", "bomb:smoke"], [20, 0, "inv", "item:box"], [5, 1, "inv", "stone:glow"]] },
  { w: 20, emoji: "🔥", name: "Stone of Fire", hp: 1, drops: [[40, 0, "inv", "stone:fire"], [25, 0, "coins", 80], [20, 0, "inv", "bomb:flash"], [8, 1, "inv", "item:rainbow"], [7, 1, "inv", "stone:glow"]] },
  { w: 20, emoji: "❄️", name: "Stone of Ice", hp: 1.2, drops: [[40, 0, "inv", "stone:ice"], [25, 0, "coins", 80], [20, 0, "inv", "bomb:smoke"], [10, 1, "inv", "item:shield"], [5, 1, "inv", "stone:glow"]] },
  { w: 15, emoji: "🌑", name: "Stone of Shadow", hp: 1.3, drops: [[40, 0, "inv", "stone:shadow"], [25, 0, "inv", "bomb:fart"], [20, 0, "inv", "item:box"], [10, 1, "wst", 5], [5, 1, "inv", "stone:glow"]] },
  { w: 10, emoji: "💰", name: "Stone of Gold", hp: 1, hit: 4, bonus: 150, drops: [[50, 0, "coins", 300], [30, 0, "inv", "stone:gold"], [12, 0, "inv", "item:box"], [8, 1, "wst", 10]] },
  { w: 5, emoji: "🗿", name: "Ancient Stone", hp: 2.5, bonus: 200, drops: [[20, 0, "coins", 500], [20, 0, "inv", "item:shield"], [15, 0, "inv", "item:rainbow"], [25, 1, "inv", "stone:relic"], [20, 1, "wst", 20], [20, 1, "inv", "stone:glow"]] },
];
const METIN_HP = 300, METIN_HIT = 2, METIN_BONUS = 50, METIN_EVERY = 300000, METIN_CD = 60000, STONE_MS = 90000; // 60 s life plus clock skew
const metinHash = (str) => { let h = 2166136261; for (const ch of str) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0; return h; };
const metinRng = (seed) => { let s = seed % 2147483647 || 1; return () => (s = s * 16807 % 2147483647) / 2147483647; };
function metinPick(list, x, wt) { let t = list.reduce((a, e) => a + wt(e), 0) * x; for (const e of list) if ((t -= wt(e)) < 0) return e; return list[list.length - 1]; }
const stones = new Map(); // live stone id -> { type, max, lastPaid, by: { token: { hits, loot } } }
let metinCmdAt = 0;
const stoneCmds = new Set();
function stoneGet(id, now) {
  const seed = Number(id);
  if (typeof id !== "string" || !Number.isSafeInteger(seed) || seed <= 0 || String(seed) !== id || Math.abs(now - seed) > STONE_MS) return null;
  if (seed % METIN_EVERY !== 0 && !stoneCmds.has(id)) return null; // every 5 min by the clock, or dropped by a /metin the server relayed
  if (!stones.has(id)) {
    for (const k of stones.keys()) if (now - Number(k) > STONE_MS) stones.delete(k);
    const r = metinRng(seed); r(); r();
    const base = METIN_HP + Math.floor(r() * 5) * 20, type = metinPick(METIN_TYPES, metinRng(metinHash("type:" + seed))(), (e) => e.w);
    stones.set(id, { type, max: Math.round(base * type.hp), lastPaid: false, by: {} });
  }
  return stones.get(id);
}

function ecoEarn(ws, w, r, m, now) {
  const n = m.n, token = ws.token, no = (say = "❌ The server refused this payout.") => refuse(ws, say);
  let pay = 0, say;
  switch (m.reason) {
    case "slot": case "coin": case "dice": case "bj": { // client-decided outcome: must match an open bet and the game's multipliers
      const b = takeOpen(r, m.reason, now);
      if (!b || !isAmt(n) || !WIN_MULT[m.reason].some((x) => Math.round(b.amt * x) === n)) return no();
      const net = n - b.amt, ok = net > 0 ? capHour(r, "casino", net, CASINO_NET_HOUR, now) : 0;
      pay = net > 0 ? b.amt + ok : n;
      if (pay < n) say = `⏱️ Hourly casino win limit reached: paid ${pay} 🪙.`;
      break;
    }
    case "refund": { // back to the payer, at most what is still open
      const b = REFUNDS.has(m.g) ? r.open[m.g] : null;
      if (!b || now - b.at >= OPEN_MS || !isAmt(n)) return no();
      pay = Math.min(n, b.amt);
      if (m.g === "jp") { pay = Math.min(pay, jpPool); jpPool -= pay; }
      b.amt -= pay;
      if (b.amt <= 0) delete r.open[m.g];
      if (!pay) return no();
      break;
    }
    case "jp": { // winner decided by the round's host
      if (!takeOpen(r, "jp", now) || !isAmt(n)) return no();
      pay = Math.min(n, jpPool); jpPool -= pay;
      if (!pay) return no();
      break;
    }
    case "seize": { // outcome decided by the voters' pages; pays only from what a target really gave up
      if (now - seizeAt > 120000) seizePool = 0;
      if (!isAmt(n) || !gapOk(r, "seize", 5000, now)) return no();
      pay = Math.min(n, seizePool); seizePool -= pay;
      if (!pay) return no();
      break;
    }
    case "brawl":
      if (!gapOk(r, "brawl", BRAWL_GAP, now)) return no();
      pay = capHour(r, "brawl", BRAWL_PRIZE, BRAWL_HOUR, now);
      if (!pay) return no();
      break;
    case "motherlode": {
      const wait = w.motherAt + MOTHERLODE_GAP - now;
      if (wait > 0) return no(`⏱️ Wait ${Math.floor(wait / 60000)} min ${Math.ceil(wait % 60000 / 1000)} s more for /motherlode`);
      w.motherAt = now; pay = MOTHERLODE; say = `+${pay} 🪙 motherlode`;
      break;
    }
    case "card": { // once per card ever, to the name on the card
      const c = doneCards().find((x) => x.id === m.id);
      if (!c || c.by !== ws.name || eco.paidCards.includes(c.id)) return;
      eco.paidCards.push(c.id); pay = CARD_EARN; say = `+${pay} 🪙 card done: #${c.id}`;
      break;
    }
    case "hit": case "lasthit": case "loot": {
      const st = stoneGet(m.id, now);
      if (!st) return refuse(ws);
      const me = (st.by[token] ??= { hits: 0, loot: false });
      if (m.reason === "hit") { // a page can't hit faster than a person clicks, nor more often than one person alone could break the stone
        if (!gapOk(r, "hit", 50, now) || me.hits >= Math.ceil(st.max / 5)) return refuse(ws);
        me.hits++;
        pay = capHour(r, "metin", st.type.hit || METIN_HIT, METIN_HOUR, now);
      } else if (m.reason === "lasthit") {
        if (!me.hits || st.lastPaid) return refuse(ws);
        st.lastPaid = true;
        pay = capHour(r, "metin", st.type.bonus || METIN_BONUS, METIN_HOUR, now);
      } else {
        if (!me.hits || me.loot) return refuse(ws);
        me.loot = true;
        const rng = metinRng(metinHash(m.id + ":" + token)), boost = 1 + 3 * Math.min(1, me.hits * 8.5 / st.max);
        rng();
        const [, , kind, val] = metinPick(st.type.drops, rng(), (e) => e[0] * (e[1] ? boost : 1));
        if (kind === "coins") pay = capHour(r, "metin", val, METIN_HOUR, now);
        else if (kind === "inv") invAdd(w, val);
        w.coins += pay;
        return sync(token, { loot: { kind, val, emoji: st.type.emoji, name: st.type.name } });
      }
      break;
    }
    default: return no();
  }
  w.coins += pay;
  sync(token, say ? { say } : {});
}

function ecoAction(ws, m) {
  if (!ws.token) return;
  const now = Date.now();
  if (now - (ws.ecoWin || 0) >= 1000) { ws.ecoWin = now; ws.ecoN = 0; }
  if (++ws.ecoN > 40) return;
  const token = ws.token, w = eco.wallets[token], r = rt(token), n = m.n;
  switch (m.a) {
    case "loans": case "loanask": case "loanyes": case "loanno": case "loanpay": case "loanforgive": return loanAction(ws, w, r, m, now);
    case "migrate": { // once per wallet: the old browser balance, capped; items start empty
      if (w.migrated) return;
      w.migrated = true;
      const num = (v) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);
      const c = num(m.coins), b = num(m.bank), total = Math.min(c + b, MIGRATE_CAP);
      w.bank = Math.min(b, total); w.coins += total - w.bank;
      return sync(token, { say: `🏦 Your balance moved to the server: 🪙 ${total}${c + b > total ? ` (limit ${MIGRATE_CAP})` : ""}. Items start empty.` });
    }
    case "earn": return ecoEarn(ws, w, r, m, now);
    case "bet": { // the stake is charged here; a payout must match it later
      if (!has(BETS, m.g) || !BETS[m.g].includes(n) || w.coins < n || !gapOk(r, "bet", 200, now)) return refuse(ws, "❌ Bet refused.");
      w.coins -= n;
      if (m.g === "jp") {
        if (now - jpAt > 300000) jpPool = 0;
        jpPool += n; jpAt = now;
        r.open.jp = r.open.jp && now - r.open.jp.at < OPEN_MS ? { amt: r.open.jp.amt + n, at: now } : { amt: n, at: now };
      } else r.open[m.g] = { amt: n, at: now };
      return sync(token);
    }
    case "seized": { // the target's page gives up its wallet after a passed vote
      if (!isAmt(n)) return;
      const amt = Math.min(n, w.coins);
      if (now - seizeAt > 120000) seizePool = 0;
      w.coins -= amt; seizePool += amt; seizeAt = now;
      return sync(token);
    }
    case "buy":
      if (!has(BUY, m.key) || w.coins < BUY[m.key]) return refuse(ws, "❌ Not enough coins.");
      w.coins -= BUY[m.key]; invAdd(w, m.key);
      return sync(token);
    case "sell":
      if (!has(SELL, m.key) || !invTake(w, m.key)) return refuse(ws, "❌ You don't have that item.");
      w.coins += SELL[m.key];
      return sync(token);
    case "use": { // items whose effect isn't a chat marker
      if (m.key === "item:pin" && w.pin) return refuse(ws);
      if (!["item:shield", "item:pin", "item:box"].includes(m.key) || !invTake(w, m.key)) return refuse(ws, "❌ You don't have that item.");
      if (m.key === "item:pin") w.pin = 1;
      if (m.key !== "item:box") return sync(token);
      const win = Math.floor(Math.random() ** 2 * 3 * BUY["item:box"]);
      w.coins += win;
      return sync(token, { say: win ? `+${win} 🪙 🎁 mystery box` : "🎁 The mystery box was empty 😅" });
    }
    case "dep":
      if (!isAmt(n) || n > w.coins) return refuse(ws, "❌ Not enough coins.");
      w.coins -= n; w.bank += n;
      return sync(token);
    case "wd":
      if (!isAmt(n) || n > w.bank) return refuse(ws, "❌ Not enough in the bank.");
      w.bank -= n; w.coins += n;
      return sync(token);
    case "lock": {
      const t = Number.isInteger(m.term) ? BANK_TERMS[m.term] : null, act = w.terms.filter((x) => !x.done);
      if (!t || !isAmt(n) || n > w.bank || act.length >= BANK_MAX_TERMS || act.reduce((s, x) => s + x.amt, 0) + n > BANK_MAX_LOCKED) return refuse(ws, "❌ Term deposit refused.");
      w.bank -= n;
      w.terms = act.concat(w.terms.filter((x) => x.done).slice(-10));
      w.terms.push({ id: `${now}-${randomUUID().slice(0, 4)}`, amt: n, min: t.min, rate: t.rate, start: now, end: now + t.min * 60000 });
      return sync(token);
    }
    case "early": {
      const t = w.terms.find((x) => x.id === m.id && !x.done);
      if (!t) return refuse(ws);
      t.done = "early"; t.paid = t.amt; w.bank += t.amt;
      return sync(token);
    }
  }
}
setInterval(() => { // term deposits mature by the clock, online or not
  const now = Date.now();
  for (const [token, w] of Object.entries(eco.wallets)) {
    let paid = 0;
    for (const t of w.terms) if (!t.done && now >= t.end) { t.done = "matured"; t.paid = t.amt + Math.floor(t.amt * t.rate); paid += t.paid; }
    if (!paid) continue;
    w.terms = w.terms.filter((t) => !t.done || now - t.end < 86400000);
    w.bank += paid;
    sync(token, { say: `🏛️ Term deposit matured: +${paid} 🪙 to your bank` });
  }
}, 5000);

// A chat message may carry one hidden marker. Free markers pass; paid ones are charged here, before the relay. Returns a refusal text or null.
const MARK = "⁣", FREE_MARK = /^(sfx:\w+|nudge|share:(on|off)|img|listen:(on|off)|voice)$/;
const REFRESH = "⚠️ Refused: please refresh the page (coins and items now live on the server).";
function chatCharge(ws, text) {
  if (isBot(ws)) return null; // plain text, kb, announce and its jukebox songs: nothing to charge
  const i = text.indexOf(MARK);
  if (i < 0) return null;
  const mark = text.slice(i + 1);
  if (mark.includes(MARK)) return "❌ Refused: bad message.";
  if (FREE_MARK.test(mark)) return null;
  if (!ws.token) return REFRESH;
  const w = eco.wallets[ws.token], r = rt(ws.token), now = Date.now(), poor = "❌ Refused: not enough coins.", noItem = "❌ Refused: you don't have that item.";
  let x;
  if (mark === "game" || /^juke-fail:\d{1,16}$/.test(mark)) return null; // no value: same as typing the text
  if (mark.startsWith("ex:")) return "❌ The exchange is paused while the economy moves to the server.";
  if ((x = /^gift:(\w+):(.*)$/.exec(mark))) {
    if (!has(GIFTS, x[1])) return "❌ Refused: unknown gift.";
    const [emoji, label, price] = GIFTS[x[1]], to = x[2], all = to === "everyone";
    if (w.coins < price) return poor;
    w.coins -= price;
    const got = new Set();
    for (const c of wss.clients) if (c.token && c.token !== ws.token && (all || c.name === to)) got.add(c.token);
    for (const t of [...got].slice(0, all ? GIFT_ALL_MAX : 1)) {
      invAdd(eco.wallets[t], `${all ? "giftall" : "gift"}:${x[1]}`);
      sync(t, { say: `🎒 ${emoji} ${label} from ${ws.name} added to your inventory` });
    }
  } else if (/^juke:[\w-]{11}:\d{1,16}$/.test(mark)) {
    if (w.coins < JUKE_PRICE) return poor;
    w.coins -= JUKE_PRICE; r.open.juke = { amt: JUKE_PRICE, at: now };
  } else if (mark === "juke-stop") {
    if (w.coins < JUKE_STOP) return poor;
    w.coins -= JUKE_STOP; r.open.jukestop = { amt: JUKE_STOP, at: now };
  } else if ((x = /^bomb:(\w+):(.*)$/.exec(mark))) { if (!invTake(w, `bomb:${x[1]}`)) return noItem; }
  else if (/^rapid:.*$/.test(mark)) { if (!invTake(w, "rapid")) return noItem; }
  else if (mark === "rainbow") { if (!invTake(w, "item:rainbow")) return noItem; }
  else if (mark === "glow") { if (!invTake(w, "stone:glow")) return noItem; }
  else if (mark === "pin") { if (!w.pin) return noItem; w.pin = 0; }
  else return "❌ Refused: unknown marker.";
  sync(ws.token);
  return null;
}
function chatRelayed(ws, text, at) { // after a message went out: message coins, and a /metin stone the page will drop
  if (text.trim() === "/metin" && at - metinCmdAt >= METIN_CD) {
    metinCmdAt = at; stoneCmds.add(String(at));
    if (stoneCmds.size > 20) stoneCmds.delete(stoneCmds.values().next().value);
  }
  if (!ws.token || text.includes(MARK) || text.trim().startsWith("/") || !gapOk(rt(ws.token), "msg", MSG_GAP, at)) return;
  eco.wallets[ws.token].coins += MSG_EARN;
  sync(ws.token, { say: `+${MSG_EARN} 🪙 message` });
}

function leaveCall(ws) {
  if (!ws.inCall) return;
  ws.inCall = false;
  for (const c of callMembers()) send(c, { type: "peer-left", id: ws.id });
  broadcast({ type: "sys", text: `${ws.name} left the call` });
  sendCounts();
}

// Keepalive: Cloudflare's tunnel drops WebSockets idle for ~100 s. Ping every 30 s (browsers
// answer automatically) and terminate sockets that missed two pongs in a row (one late pong through the tunnel
// must not kill a live socket and tear down everyone's call; dead sockets are still reaped within ~90 s).
const PING_MS = Number(process.env.PING_MS) || 30000;
const pinger = setInterval(() => {
  for (const c of wss.clients) {
    if (c.isAlive === false && ++c.missed >= 2) { console.log(`${new Date().toTimeString().slice(0, 8)} keepalive: terminating ${c.name} (no pong)`); c.terminate(); continue; }
    if (c.isAlive !== false) c.missed = 0;
    c.isAlive = false;
    try { c.ping(); } catch {}
  }
}, PING_MS);
wss.on("close", () => clearInterval(pinger));
server.on("close", () => clearInterval(pinger));

wss.on("connection", (ws, req) => {
  ws.ip = req.headers["cf-connecting-ip"] || "";
  ws.local = !ws.ip && /^(::ffff:)?127\.0\.0\.1$|^::1$/.test(req.socket.remoteAddress || "");
  ws.isAlive = true;
  ws.on("pong", () => { ws.isAlive = true; });
  ws.id = randomUUID();
  ws.name = "anon";
  ws.inCall = false;
  sendCounts();
  send(ws, jam);
  send(ws, debtsMsg(null));
  send(ws, { type: "brawl", k: "id", id: ws.id }); // lets the client know its own id (and that this server knows Wobble Brawl)

  ws.on("message", (raw) => {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    switch (m?.type) { // m?. because "null" is valid JSON
      case "hello":
        if (typeof m.name !== "string") return;
        ws.name = m.name.slice(0, 24) || "anon";
        if (!ws.token && typeof m.token === "string" && /^[\w-]{20,64}$/.test(m.token)) ecoJoin(ws, m.token);
        if (ws.token) loanHello(ws);
        broadcast({ type: "sys", text: `${ws.name} joined` });
        break;

      case "chat": {
        if (typeof m.text !== "string" || !m.text.trim()) return;
        const text = m.text.slice(0, 1000), no = chatCharge(ws, text), at = Date.now();
        if (no) return ws.token ? refuse(ws, no) : send(ws, { type: "sys", text: no });
        broadcast({ type: "chat", from: ws.name, text, at });
        chatRelayed(ws, text, at);
        break;
      }

      case "eco":
        try { ecoAction(ws, m); } catch (err) { console.error("economy", err); }
        break;

      case "jam":
        if (m.clear === true) { jam.grid.forEach((row) => row.fill(null)); jam.applied = null; }
        else if (jamValidSet(m.set) && JAM_LABELS.has(m.label)) {
          m.set.forEach((row, r) => row.forEach((c, s) => { jam.grid[r][s] = c === true ? ws.name : c; }));
          jam.applied = { by: ws.name, label: m.label };
        }
        else if (Number.isInteger(m.bpm) && m.bpm >= 60 && m.bpm <= 180) jam.bpm = m.bpm;
        else if (Number.isInteger(m.row) && m.row >= 0 && m.row < JAM_ROWS && Number.isInteger(m.step) && m.step >= 0 && m.step < JAM_STEPS && typeof m.on === "boolean") jam.grid[m.row][m.step] = m.on ? ws.name : null;
        else return;
        broadcast(jam);
        break;

      case "brawl": {
        if (!m || typeof m !== "object" || raw.length > 900) return;
        const now = Date.now();
        if (now - (ws.bbWin || 0) >= 1000) { ws.bbWin = now; ws.bbN = 0; }
        if (++ws.bbN > 40) return; // ~15 pos/s per player is expected
        const o = brawlClean(m);
        if (!o) return;
        if (o.k === "open") { if (now - (ws.bbOpenAt || 0) < 5000) return; ws.bbOpenAt = now; ws.brawl = true; }
        else if (o.k === "join") ws.brawl = true;
        else if (!ws.brawl) return;
        o.type = "brawl"; o.from = ws.id; o.name = ws.name;
        for (const c of wss.clients) if (c !== ws && (o.k === "open" || c.brawl)) send(c, o); // "open" is the invite for everyone
        if (o.k === "leave") ws.brawl = false;
        break;
      }

      case "join-call": {
        if (ws.inCall) return;
        // Full mesh: the newcomer sends an offer to everyone already in the call.
        const peers = callMembers().map((c) => ({ id: c.id, name: c.name }));
        ws.inCall = true;
        send(ws, { type: "call-peers", peers });
        broadcast({ type: "sys", text: `${ws.name} joined the call` });
        sendCounts();
        break;
      }

      case "leave-call":
        leaveCall(ws);
        break;

      case "signal": {
        // Relay WebRTC offers, answers and ICE candidates between two call members.
        // Audio and video never pass through this server.
        if (!ws.inCall || typeof m.to !== "string") return;
        const target = callMembers().find((c) => c.id === m.to);
        if (target) send(target, { type: "signal", from: ws.id, name: ws.name, data: m.data });
        // Diagnostics: offers/answers and the candidate types each side sends (host / srflx / relay).
        const kind = m.data?.sdp?.type || / typ (\w+)/.exec(m.data?.candidate?.candidate || "")?.[1] || (m.data?.candidate ? "end" : "other");
        console.log(`${new Date().toTimeString().slice(0, 8)} signal ${ws.name} -> ${target?.name ?? "?"} ${kind}`);
        break;
      }
    }
  });

  ws.on("close", (code) => {
    console.log(`${new Date().toTimeString().slice(0, 8)} close ${ws.name} code ${code}`);
    leaveCall(ws);
    broadcast({ type: "sys", text: `${ws.name} left` });
    sendCounts();
  });
});

server.listen(PORT, HOST, () => console.log(`listening on http://${HOST}:${PORT}`));
