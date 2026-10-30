import http from "node:http";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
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
  res.writeHead(404).end("not found");
});

// WebRTC offers/answers are several KB each, so allow more than chat alone needs.
const wss = new WebSocketServer({ server, path: "/ws", maxPayload: 64 * 1024 });

const send = (ws, msg) => { if (ws.readyState === 1) ws.send(JSON.stringify(msg)); };
const broadcast = (msg) => { for (const c of wss.clients) send(c, msg); };
const callMembers = () => [...wss.clients].filter((c) => c.inCall);
const sendCounts = () => broadcast({ type: "count", n: wss.clients.size, inCall: callMembers().length });

function leaveCall(ws) {
  if (!ws.inCall) return;
  ws.inCall = false;
  for (const c of callMembers()) send(c, { type: "peer-left", id: ws.id });
  broadcast({ type: "sys", text: `${ws.name} left the call` });
  sendCounts();
}

wss.on("connection", (ws) => {
  ws.id = randomUUID();
  ws.name = "anon";
  ws.inCall = false;
  sendCounts();

  ws.on("message", (raw) => {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    switch (m.type) {
      case "hello":
        if (typeof m.name !== "string") return;
        ws.name = m.name.slice(0, 24) || "anon";
        broadcast({ type: "sys", text: `${ws.name} joined` });
        break;

      case "chat":
        if (typeof m.text !== "string" || !m.text.trim()) return;
        broadcast({ type: "chat", from: ws.name, text: m.text.slice(0, 1000), at: Date.now() });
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
        break;
      }
    }
  });

  ws.on("close", () => {
    leaveCall(ws);
    broadcast({ type: "sys", text: `${ws.name} left` });
    sendCounts();
  });
});

server.listen(PORT, HOST, () => console.log(`listening on http://${HOST}:${PORT}`));
