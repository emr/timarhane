import http from "node:http";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";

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

wss.on("connection", (ws) => {
  ws.isAlive = true;
  ws.on("pong", () => { ws.isAlive = true; });
  ws.id = randomUUID();
  ws.name = "anon";
  ws.inCall = false;
  sendCounts();
  send(ws, jam);

  ws.on("message", (raw) => {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    switch (m?.type) { // m?. because "null" is valid JSON
      case "hello":
        if (typeof m.name !== "string") return;
        ws.name = m.name.slice(0, 24) || "anon";
        broadcast({ type: "sys", text: `${ws.name} joined` });
        break;

      case "chat":
        if (typeof m.text !== "string" || !m.text.trim()) return;
        broadcast({ type: "chat", from: ws.name, text: m.text.slice(0, 1000), at: Date.now() });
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
