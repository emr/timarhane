import http from "node:http";
import { readFile } from "node:fs/promises";
import { readFileSync, writeFileSync, renameSync, existsSync } from "node:fs";
import { randomInt, randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";

const ECONOMY_FILE = fileURLToPath(new URL("./economy.json", import.meta.url));
const eco = existsSync(ECONOMY_FILE) ? JSON.parse(readFileSync(ECONOMY_FILE, "utf8")) : { wallets: {} }; // a corrupt file stops the start instead of wiping everyone
if (!eco.wallets || typeof eco.wallets !== "object") throw new Error("economy.json has no wallets: refusing to start over it");
const MIGRATE_CAP = 10000; // the most a browser's old localStorage balance can carry over to the server (kanban #122)
const FIRST_START = !eco.migrateUntil;
const MIGRATE_UNTIL = (eco.migrateUntil ||= Date.now() + 86400000); // 24 h after this server version first started; kept in economy.json so restarts don't extend it
const START_COINS = 1000; // what a new wallet gets once the migration has closed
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

// Radio (kanban #119): one broadcast, in memory only. Pages derive the notes from the genre, seed, start and our clock; a restart just starts a new one.
const RADIO_GENRES = new Set(["Lo-fi", "Ambient", "Soft jazz", "Anatolian", "Lullaby"]);
const RADIO_GAP_MS = 2000; // the most often anyone can change it, across all sockets
const RADIO_LEAD_MS = 500; // a new genre starts just ahead, so every page catches its first notes
const radio = { type: "radio", g: "Lo-fi", seed: randomInt(2 ** 31), start: Date.now(), by: null };
let radioAt = 0;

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
// Casino, blackjack, Jackpot and seizure are decided here too (kanban #123, the "Games" section).
const KANBAN_FILE = fileURLToPath(new URL("./kanban.json", import.meta.url));
const doneCards = () => { try { return JSON.parse(readFileSync(KANBAN_FILE, "utf8")).filter((c) => c.status === "done"); } catch { return []; } };
eco.debts ??= []; // loans (kanban #112): { id, b: borrower token, l: lender token, n, at }. Tokens stay here, clients only get names.
eco.paidCards ??= doneCards().map((c) => c.id); // cards finished before the ledger existed were already paid in the browsers
eco.newWallets ??= {}; // ip -> creation times of the last 24 h, so a restart doesn't reset the daily limit
let saveTimer = null;
function saveNow() {
  clearTimeout(saveTimer); saveTimer = null;
  try { writeFileSync(`${ECONOMY_FILE}.tmp`, JSON.stringify(eco)); renameSync(`${ECONOMY_FILE}.tmp`, ECONOMY_FILE); }
  catch (err) { console.error("economy save failed", err); }
}
const save = () => { saveTimer ??= setTimeout(saveNow, 500); };
if (FIRST_START) saveNow(); // the deadline must survive even if nothing else happens first
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(sig, () => { stakesBack(); saveNow(); process.exit(0); });

const GIFTS = { rose: ["🌹", "Rose", 50], tea: ["☕", "Tea", 100], lokum: ["🍬", "Turkish delight", 200], diamond: ["💎", "Diamond", 1500], rocket: ["🚀", "Rocket", 3000] };
const JUKE_PRICE = 5, JUKE_STOP = 10, MSG_EARN = 15, MSG_GAP = 5000, MOTHERLODE = 500, MOTHERLODE_GAP = 3600000, CARD_EARN = 500, BRAWL_PRIZE = 30;
const BUY = { "bomb:smoke": 200, "bomb:flash": 300, "bomb:fart": 150, "bomb:atom": 3000, "bomb:tornado": 800, rapid: 1500, "item:rainbow": 500, "item:pin": 400, "item:shield": 1000, "item:box": 300 };
const SELL = { "stone:fire": 150, "stone:ice": 150, "stone:shadow": 200, "stone:gold": 400, "stone:relic": 1500 };
for (const [id, [, , price]] of Object.entries(GIFTS)) { SELL[`gift:${id}`] = Math.floor(price * 0.5); SELL[`giftall:${id}`] = Math.floor(price * 0.1); } // resale never creates coins
const GIFT_ALL_MAX = 9; // 10% each, so more than 9 receivers would create coins
const BETS = { slot: [10, 50, 100], coin: [10, 50, 100], dice: [10, 50, 100], bj: [10, 50, 100], jp: [10, 50, 100, 500] };
const REFUNDS = new Set(["juke", "jukestop"]);
const OPEN_MS = 600000, METIN_HOUR = 6000, BRAWL_GAP = 60000, BRAWL_HOUR = 300, NEW_WALLETS_PER_IP = 5;
const BANK_TERMS = [{ min: 5, rate: 0.03 }, { min: 15, rate: 0.10 }, { min: 60, rate: 0.45 }], BANK_MAX_LOCKED = 3000, BANK_MAX_TERMS = 20;

const has = (o, k) => typeof k === "string" && Object.hasOwn(o, k);
const isAmt = (n) => Number.isSafeInteger(n) && n > 0 && n <= 1e9;
const walletMsg = (w, extra) => ({ type: "wallet", coins: w.coins, inv: w.inv, bank: w.bank, terms: w.terms, pin: !!w.pin, needMigrate: !w.migrated, games: 2, ...extra });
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
// Who may be exempt: the local bot only. The tunnel also arrives from localhost, but always with a cf-connecting-ip header.
const isBot = (ws) => !ws.token && ws.local && ws.name === "Claude (AI)";
const startCoins = (w) => { w.migrated = true; w.coins += START_COINS; };
function ecoJoin(ws, token) {
  const now = Date.now();
  if (!eco.wallets[token]) {
    if (!ws.local) { // every wallet starts with coins, so don't let one connection make them without end
      for (const [ip, list] of Object.entries(eco.newWallets)) {
        const keep = list.filter((t) => now - t < 86400000);
        if (keep.length) eco.newWallets[ip] = keep; else delete eco.newWallets[ip];
      }
      const list = Object.hasOwn(eco.newWallets, ws.ip) ? eco.newWallets[ws.ip] : [];
      if (list.length >= NEW_WALLETS_PER_IP) return send(ws, { type: "wallet", denied: "⚠️ Too many new wallets from this connection today. Use the browser you used before." });
      list.push(now);
      eco.newWallets[ws.ip] = list;
    }
    eco.wallets[token] = { coins: 0, inv: {}, bank: 0, terms: [], pin: 0, motherAt: 0, migrated: false };
    save();
  }
  if (!eco.wallets[token].migrated && now >= MIGRATE_UNTIL) { startCoins(eco.wallets[token]); save(); }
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

// ---- Games (kanban #123): the server rolls, deals, draws and counts. Pages only send a bet or a choice and show what comes back. ----
const later = (ms, fn) => setTimeout(() => { try { fn(); } catch (err) { console.error("economy timer", err); } }, ms); // an error in a timer must not stop the server
const gameLine = (from, text) => broadcast({ type: "chat", from, text: `${text}${MARK}game`, at: Date.now() }); // the grey line in chat
const walletOnline = (token) => onlineWallets().some((c) => c.token === token);
const GAME_ANNOUNCE = 100, SLOT = ["🍒", "🍋", "🔔", "⭐", "7️⃣", "💎"], DICE_PICKS = ["1", "2", "3", "4", "5", "6", "low", "high"];
// Each returns ~95% (same odds and multipliers as before): slot pair 90/216 x1, 5 triples 1/216 x15, 💎💎💎 1/216 x40; coin 1/2 x1.9; dice low/high 1/2 x1.9, exact 1/6 x5.7.
const CASINO = {
  slot(ch) {
    if (ch !== "spin") return null;
    const reels = [0, 1, 2].map(() => SLOT[randomInt(6)]), top = Math.max(...reels.map((x) => reels.filter((y) => y === x).length)), show = reels.join("");
    return { mult: top === 3 ? (reels[0] === "💎" ? 40 : 15) : top === 2 ? 1 : 0, show, line: (n) => `🎰 ${n} hit ${show} on the slots` };
  },
  coin(ch) {
    if (ch !== "heads" && ch !== "tails") return null;
    const x = randomInt(2) ? "tails" : "heads";
    return { mult: x === ch ? 1.9 : 0, show: x === "tails" ? "Tails" : "Heads", line: (n) => `🪙 ${n} called ${x} on a coin flip` };
  },
  dice(ch) {
    if (!DICE_PICKS.includes(ch)) return null;
    const x = randomInt(6) + 1;
    return { mult: ch === String(x) ? 5.7 : (ch === "low" && x <= 3) || (ch === "high" && x >= 4) ? 1.9 : 0, show: `Rolled ${x}`, roll: x, line: (n) => `🎲 ${n} rolled a ${x}` };
  },
};
function casinoPlay(ws, w, r, m, now) {
  const g = m.g, bet = m.n;
  if (!has(CASINO, g)) return refuse(ws, "❌ Bet refused.");
  const o = BETS[g].includes(bet) && w.coins >= bet ? CASINO[g](m.ch) : null;
  if (!o || !gapOk(r, "bet", 200, now)) { send(ws, { type: "casino", g, no: true }); return refuse(ws, "❌ Bet refused."); }
  const win = Math.round(bet * o.mult);
  w.coins += win - bet;
  sync(ws.token);
  send(ws, { type: "casino", g, bet, win, show: o.show, roll: o.roll });
  if (win >= GAME_ANNOUNCE) gameLine(ws.name, `${o.line(ws.name)}, +${win} 🪙`);
}

// Blackjack: one table, 6-deck shoe. The shoe and the hole card stay here; bjView is all a page ever gets. Same flow as before (#60, #111).
const BJ_BET_MS = 15000, BJ_TURN_MS = 20000, BJ_DONE_MS = 6000, BJ_MAX = 7, BJ_SIT_OUT = 3, BJ_HIDDEN = "🂠";
let bj = null, bjShoe = [], bjDealer = [], bjTimer = null, bjEnd = 0;
function bjNewShoe() {
  const s = [];
  for (let d = 0; d < 6; d++) for (const su of "♠♥♦♣") for (const c of ["A", "2", "3", "4", "5", "6", "7", "8", "9", "10", "J", "Q", "K"]) s.push(c + su);
  for (let i = s.length - 1; i > 0; i--) { const j = randomInt(i + 1); [s[i], s[j]] = [s[j], s[i]]; }
  return s;
}
const bjDraw = () => { if (bjShoe.length < 52) bjShoe = bjNewShoe(); return bjShoe.pop(); };
function bjVal(h) {
  let t = 0, a = 0;
  for (const c of h) { const x = c.slice(0, -1); t += x === "A" ? 11 : ["J", "Q", "K", "10"].includes(x) ? 10 : Number(x); if (x === "A") a++; }
  while (t > 21 && a) { t -= 10; a--; }
  return t;
}
const bjIsBJ = (h) => h.length === 2 && bjVal(h) === 21;
const bjView = () => ({
  tid: bj.tid, round: bj.round, phase: bj.phase, turn: bj.turn, msg: bj.msg, rem: bjShoe.length, left: bjEnd ? Math.max(0, bjEnd - Date.now()) : 0,
  players: bj.players.map(({ n, bet, hand, st, res, pay }) => ({ n, bet, hand, st, res, pay })),
  dealer: bj.phase === "bet" ? [] : bj.phase === "play" ? [bjDealer[0], BJ_HIDDEN] : bjDealer,
});
function bjSend(only) {
  const v = bj && bjView();
  for (const c of only ? [only] : wss.clients) if (c.token) send(c, { type: "bj", s: v && { ...v, me: bj.players.findIndex((p) => p.token === c.token) } });
}
function bjArm(ms, fn) {
  clearTimeout(bjTimer); bjEnd = ms ? Date.now() + ms : 0;
  if (ms) bjTimer = later(ms, fn);
}
function bjDeal() {
  if (!bj.players.some((p) => p.bet)) { bjArm(0); bj.msg = "Waiting for bets"; return bjSend(); }
  bjDealer = [bjDraw(), bjDraw()];
  for (const p of bj.players) { p.hand = p.bet ? [bjDraw(), bjDraw()] : []; p.st = p.bet ? (bjIsBJ(p.hand) ? "bj" : "play") : ""; }
  if (bjIsBJ(bjDealer)) return bjSettle();
  bj.phase = "play"; bj.turn = -1; bjNext();
}
function bjIdle() { const p = bj.players[bj.turn]; if (p) p.st = "stand"; bjNext(); } // idle: stands
function bjNext() {
  bj.turn = bj.players.findIndex((p, i) => i > bj.turn && p.st === "play");
  if (bj.turn < 0) return bjDealerPlay();
  const p = bj.players[bj.turn];
  bj.msg = `Turn: ${p.n}`;
  bjArm(walletOnline(p.token) ? BJ_TURN_MS : 1500, bjIdle); bjSend(); // someone who is gone stands after a moment
}
function bjDealerPlay() {
  const need = bj.players.some((p) => p.st === "stand");
  bj.phase = "dealer"; bj.turn = -1; bj.msg = "Dealer's turn"; bjArm(0);
  const step = () => {
    bjSend();
    if (need && bjVal(bjDealer) < 17) bjTimer = later(700, () => { bjDealer.push(bjDraw()); step(); });
    else bjTimer = later(700, bjSettle);
  };
  step();
}
function bjSettle() {
  const d = bjVal(bjDealer), dbj = bjIsBJ(bjDealer);
  bj.phase = "done"; bj.turn = -1;
  for (const p of bj.players) {
    if (!p.bet) continue;
    const v = bjVal(p.hand);
    p.res = p.st === "bust" ? "lose" : p.st === "bj" ? (dbj ? "push" : "bj") : dbj ? "lose" : d > 21 || v > d ? "win" : v === d ? "push" : "lose";
    p.pay = { bj: p.bet * 2.5, win: p.bet * 2, push: p.bet, lose: 0 }[p.res];
    if (p.pay) { eco.wallets[p.token].coins += p.pay; sync(p.token); }
    if (p.pay - p.bet >= GAME_ANNOUNCE) gameLine(p.n, `🃏 ${p.n} ${p.res === "bj" ? "hit blackjack" : "won"} at the blackjack table, +${p.pay - p.bet} 🪙`);
  }
  bj.msg = dbj ? "Dealer has blackjack" : d > 21 ? `Dealer busts (${d})` : `Dealer ${d}`;
  bjArm(BJ_DONE_MS, bjNewRound); bjSend();
}
function bjClose() { clearTimeout(bjTimer); bjEnd = 0; bj = null; bjSend(); } // nobody seated: no table, no timers
function bjNewRound() { // gone, or sat out BJ_SIT_OUT dealt hands in a row: the seat is free again
  bj.players = bj.players.filter((p) => { p.out = p.bet ? 0 : p.out + 1; return walletOnline(p.token) && p.out < BJ_SIT_OUT; });
  if (!bj.players.length) return bjClose();
  bj.round++; bj.phase = "bet"; bj.turn = -1; bj.msg = "Bets open"; bjDealer = [];
  for (const p of bj.players) Object.assign(p, { bet: 0, hand: [], st: "", res: "", pay: 0 });
  bjArm(0); bjSend();
}
function bjUnseat(p) { // only between hands, or with a stake no cards were dealt for
  if (bj.phase === "bet" && p.bet) { eco.wallets[p.token].coins += p.bet; sync(p.token); }
  if (bj.players.indexOf(p) < bj.turn) bj.turn--; // someone watching left during a hand
  bj.players.splice(bj.players.indexOf(p), 1);
  if (!bj.players.length) return bjClose();
  if (bj.phase === "bet") {
    if (!bj.players.some((x) => x.bet)) { bjArm(0); bj.msg = "Bets open"; }
    else if (bj.players.every((x) => x.bet)) return bjDeal();
  }
  bjSend();
}
function bjAction(ws, w, r, m, now) {
  const p = bj?.players.find((x) => x.token === ws.token);
  switch (m.k) {
    case "join":
      if (!bj) { bj = { tid: String(now), round: 1, phase: "bet", players: [], turn: -1, msg: "Bets open" }; bjShoe = bjNewShoe(); bjDealer = []; }
      if (!p && bj.players.length < BJ_MAX) bj.players.push({ token: ws.token, n: ws.name, bet: 0, hand: [], st: "", res: "", pay: 0, out: 0 });
      return bjSend();
    case "leave":
      if (p && (!p.bet || bj.phase === "done")) bjUnseat(p);
      return;
    case "bet":
      if (!p || bj.phase !== "bet" || p.bet || !BETS.bj.includes(m.n) || w.coins < m.n) return refuse(ws, "❌ Bet refused.");
      w.coins -= m.n; p.bet = m.n; p.out = 0; bj.msg = `${p.n} bet ${m.n} 🪙`;
      sync(ws.token);
      if (bj.players.every((x) => x.bet)) return bjDeal();
      if (!bjEnd) bjArm(BJ_BET_MS, bjDeal);
      return bjSend();
    case "hit": case "stand": {
      if (!p || bj.phase !== "play" || bj.players[bj.turn] !== p) return;
      if (m.k === "stand") { p.st = "stand"; return bjNext(); }
      p.hand.push(bjDraw());
      const v = bjVal(p.hand);
      if (v >= 21) { p.st = v > 21 ? "bust" : "stand"; return bjNext(); }
      bjArm(BJ_TURN_MS, bjIdle);
      return bjSend();
    }
  }
}

// Jackpot: stakes are charged and held here; at the end one draw, weighted by stake. A stake stays in after a disconnect, and an offline winner is paid too.
const JP_MS = 30000, JP_SPIN = 4500;
let jpRound = null, jpSpinUntil = 0;
const jpNames = () => jpRound.deps.map((d) => [d.name, d.n]);
const jpState = () => ({ type: "jp", k: "state", id: jpRound.id, host: jpRound.host, left: Math.max(0, jpRound.end - Date.now()), deps: jpNames() });
function jpDraw() {
  const round = jpRound, deps = jpNames(), pot = deps.reduce((s, d) => s + d[1], 0);
  jpRound = null;
  if (!pot) return broadcast({ type: "jp", k: "cancel", id: round.id });
  const r = randomInt(pot);
  let x = r;
  const win = round.deps.find((d) => (x -= d.n) < 0);
  eco.wallets[win.token].coins += pot;
  sync(win.token, { say: `+${pot} 🪙 jackpot 💰` });
  jpSpinUntil = Date.now() + JP_SPIN;
  broadcast({ type: "jp", k: "win", id: round.id, host: round.host, deps, pot, winner: win.name, r });
  later(JP_SPIN, () => gameLine(win.name, `💰 ${win.name} won the Jackpot: +${pot} 🪙 (odds ${(win.n / pot * 100).toFixed(1)}%, ${deps.length} players)`));
}
function jpAction(ws, w, r, m, now) {
  if (m.k === "start") {
    if (jpRound || now < jpSpinUntil) return refuse(ws);
    jpRound = { id: now, host: ws.name, end: now + JP_MS, deps: [] };
    later(JP_MS, jpDraw);
    gameLine(ws.name, `💰 ${ws.name} started a Jackpot round! Join within 30 s: 🎰 Casino → 💰 Jackpot​`);
    return broadcast(jpState());
  }
  if (m.k !== "dep") return;
  if (!jpRound || now >= jpRound.end || !BETS.jp.includes(m.n) || w.coins < m.n || !gapOk(r, "bet", 200, now)) return refuse(ws, "❌ Bet refused.");
  w.coins -= m.n;
  const d = jpRound.deps.find((x) => x.token === ws.token);
  if (d) d.n += m.n; else jpRound.deps.push({ token: ws.token, name: ws.name, n: m.n });
  sync(ws.token);
  broadcast(jpState());
}

// Seizure vote: same rules as before (10 s, silence counts as yes, half or more passes, the starter is a yes; only people in the call). The target's coins are
// held from the start of the vote, so disconnecting, banking or lending them away changes nothing. The bank is not touched. The rest of a split stays with the target.
const SEIZE_MS = 10000, SEIZE_GAP = 120000;
let seizeVote = null;
function seizeTally() {
  const v = seizeVote;
  if (!v) return;
  clearTimeout(v.timer); seizeVote = null;
  const total = v.voters.size + 1, yes = total - v.no.size, pass = yes * 2 >= total, to = [...v.voters, v.by], share = Math.floor(v.held / to.length), name = nameOf(v.target);
  if (pass) {
    eco.wallets[v.target].coins += v.held - share * to.length;
    sync(v.target, { say: `⚖️ Vote passed: 🪙 ${v.held} seized.` });
    for (const t of to) { eco.wallets[t].coins += share; sync(t, { say: `⚖️ +${share} 🪙 seizure: ${name}` }); }
  } else {
    eco.wallets[v.target].coins += v.held;
    sync(v.target, { say: "⚖️ Vote rejected: your coins are back." });
  }
  broadcast({ type: "seize", k: "res", id: v.id, pass, yes, total, target: name, bal: v.held, share });
  gameLine(nameOf(v.by), pass
    ? `⚖️ Vote passed (${yes}/${total} yes): ${name}'s 🪙 ${v.held.toLocaleString("en-US")} seized, +${share.toLocaleString("en-US")} 🪙 each to ${to.length} people`
    : `⚖️ Vote rejected (${yes}/${total} yes): ${name} keeps their assets`);
}
function seizeAction(ws, r, m, now) {
  const token = ws.token;
  if (m.k === "vote") {
    const v = seizeVote;
    if (!v || m.id !== v.id || !v.voters.has(token) || v.answered.has(token)) return;
    v.answered.add(token);
    if (m.yes === false) v.no.add(token);
    if (v.answered.size === v.voters.size) seizeTally();
    return;
  }
  if (m.k !== "start") return;
  if (!ws.inCall) return refuse(ws, "⚖️ Join the call to start a vote.");
  if (seizeVote) return refuse(ws, "⚖️ Another vote is already running.");
  const callers = onlineWallets().filter((c) => c.inCall), owners = new Set(callers.filter((c) => c.name === m.target).map((c) => c.token)), target = [...owners][0];
  if (!owners.size) return refuse(ws, `⚖️ That person is not in the call.`);
  if (owners.size > 1) return refuse(ws, "⚖️ More than one person is using that name right now.");
  if (target === token) return refuse(ws, "⚖️ You can't start a vote against yourself.");
  const t = eco.wallets[target];
  if (!t.coins) return refuse(ws, "⚖️ They have no coins in their wallet.");
  if (!gapOk(r, "seize", SEIZE_GAP, now)) return refuse(ws, "⚖️ Wait 2 minutes between votes.");
  const voters = new Set(callers.map((c) => c.token).filter((x) => x !== target && x !== token));
  seizeVote = { id: String(now), by: token, target, held: t.coins, voters, answered: new Set(), no: new Set() };
  t.coins = 0;
  sync(target, { say: "⚖️ A vote to seize your coins has started: they are held until it ends." });
  const held = seizeVote.held, name = nameOf(target);
  for (const c of wss.clients) if (c.token) send(c, { type: "seize", k: "start", id: seizeVote.id, from: ws.name, target: name, bal: held, you: c.token === target ? "target" : voters.has(c.token) ? "voter" : "" });
  gameLine(ws.name, `⚖️ ${ws.name} started a vote to seize ${name}'s assets (🪙 ${held.toLocaleString("en-US")}). Anyone who doesn't vote within 10 s counts as yes.`);
  refuse(ws, `⚖️ Vote started (${voters.size} voters)…`);
  if (voters.size) seizeVote.timer = later(SEIZE_MS, seizeTally); else seizeTally();
}

function gamesHello(ws) { // a page that (re)connects gets the running table and round
  bjSend(ws);
  if (jpRound) send(ws, jpState());
}
function gamesGone(ws) { // the wallet's last tab closed: bets with no cards yet come back, a seat in a running hand plays on by standing
  if (!ws.token || walletOnline(ws.token) || !bj) return;
  const p = bj.players.find((x) => x.token === ws.token);
  if (p && (bj.phase === "bet" || bj.phase === "done")) bjUnseat(p);
}
function stakesBack() { // on a clean stop: whatever is held in memory goes back to its wallets (a hard kill or crash loses it)
  if (bj && bj.phase !== "done") for (const p of bj.players) eco.wallets[p.token].coins += p.bet;
  if (jpRound) for (const d of jpRound.deps) eco.wallets[d.token].coins += d.n;
  if (seizeVote) eco.wallets[seizeVote.target].coins += seizeVote.held;
}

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
    case "refund": { // back to the payer, at most what is still open
      const b = REFUNDS.has(m.g) ? r.open[m.g] : null;
      if (!b || now - b.at >= OPEN_MS || !isAmt(n)) return no();
      pay = Math.min(n, b.amt);
      b.amt -= pay;
      if (b.amt <= 0) delete r.open[m.g];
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
      if (Date.now() >= MIGRATE_UNTIL) { startCoins(w); return sync(token, { say: `🏦 Moving old balances has ended. Your wallet starts with 🪙 ${START_COINS}.` }); }
      w.migrated = true;
      const num = (v) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);
      const c = num(m.coins), b = num(m.bank), total = Math.min(c + b, MIGRATE_CAP);
      w.bank = Math.min(b, total); w.coins += total - w.bank;
      return sync(token, { say: `🏦 Your balance moved to the server: 🪙 ${total}${c + b > total ? ` (limit ${MIGRATE_CAP})` : ""}. Items start empty.` });
    }
    case "earn": return ecoEarn(ws, w, r, m, now);
    case "play": return casinoPlay(ws, w, r, m, now);
    case "bj": return bjAction(ws, w, r, m, now);
    case "jp": return jpAction(ws, w, r, m, now);
    case "seize": return seizeAction(ws, r, m, now);
    case "bet": case "seized": return refuse(ws, "⚠️ Please refresh the page to play: games now run on the server."); // a page from before #123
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
  send(ws, { ...radio, now: Date.now() });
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
        if (ws.token) { loanHello(ws); gamesHello(ws); }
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

      case "radio": {
        const now = Date.now();
        if (!RADIO_GENRES.has(m.g) || m.g === radio.g || now - radioAt < RADIO_GAP_MS) return;
        radioAt = now;
        Object.assign(radio, { g: m.g, seed: randomInt(2 ** 31), start: now + RADIO_LEAD_MS, by: ws.name });
        broadcast({ ...radio, now });
        break;
      }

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
    try { gamesGone(ws); } catch (err) { console.error("economy", err); }
    broadcast({ type: "sys", text: `${ws.name} left` });
    sendCounts();
  });
});

server.listen(PORT, HOST, () => console.log(`listening on http://${HOST}:${PORT}`));
