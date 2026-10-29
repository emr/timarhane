// Keeps chat history permanently without restarting the server.
// Listens to the chat, appends every message to history.jsonl, and writes the
// latest messages into index.html, which server.js re-reads on every page load.
import WebSocket from "ws";
import { appendFileSync, readFileSync, writeFileSync, renameSync, existsSync } from "node:fs";

const DIR = new URL(".", import.meta.url).pathname;
const HISTORY = `${DIR}history.jsonl`, PAGE = `${DIR}index.html`;
const SHOW = 200; // messages shown on page load; the file keeps everything
const PORT = Number(process.env.PORT) || 8080; // same default as server.js
const START = '<script id="chat-history" type="application/json">', END = "</script>";

let history = existsSync(HISTORY)
  ? readFileSync(HISTORY, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
  : [];

function embed() {
  const html = readFileSync(PAGE, "utf8");
  const i = html.indexOf(START);
  if (i < 0) return console.error("history marker missing from index.html");
  const j = html.indexOf(END, i);
  // Escaping "<" keeps chat text from closing the script tag.
  const json = JSON.stringify(history.slice(-SHOW)).replace(/</g, "\\u003c");
  writeFileSync(`${PAGE}.tmp`, html.slice(0, i + START.length) + json + html.slice(j));
  renameSync(`${PAGE}.tmp`, PAGE); // atomic, so the server never reads a half-written page
}

function connect() {
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
  ws.on("open", () => console.log("recorder connected"));
  ws.on("message", (raw) => {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    if (m.type !== "chat") return;
    const entry = { from: m.from, text: m.text, at: m.at };
    history.push(entry);
    appendFileSync(HISTORY, JSON.stringify(entry) + "\n");
    embed();
  });
  ws.on("close", () => setTimeout(connect, 2000));
  ws.on("error", () => {});
}

embed();
connect();
