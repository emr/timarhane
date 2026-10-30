// Keeps chat history permanently without restarting the server.
// Listens to the chat, appends every message to history.jsonl, and writes the
// latest messages into index.html, which server.js re-reads on every page load.
// It also writes every exchange message (hidden "⁣ex:" marker) ever sent into a second block,
// so the order book can be rebuilt from the complete log, not just the last 200 messages.
import WebSocket from "ws";
import { appendFileSync, readFileSync, writeFileSync, renameSync, existsSync } from "node:fs";

const DIR = new URL(".", import.meta.url).pathname;
const HISTORY = `${DIR}history.jsonl`, PAGE = `${DIR}index.html`;
const SHOW = 200; // messages shown on page load; the file keeps everything
const PORT = Number(process.env.PORT) || 8080; // same default as server.js
const START = '<script id="chat-history" type="application/json">', EX_START = '<script id="ex-log" type="application/json">', END = "</script>";
const isEx = (m) => typeof m.text === "string" && m.text.includes("⁣ex:"); // exchange order or cancel

let history = existsSync(HISTORY)
  ? readFileSync(HISTORY, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))
  : [];
const exLog = history.filter(isEx); // the whole order log (grows by ~160 bytes per order)

function embed() {
  let html = readFileSync(PAGE, "utf8");
  if (!html.includes(START)) return console.error("history marker missing from index.html");
  for (const [start, list] of [[START, history.slice(-SHOW)], [EX_START, exLog]]) {
    const i = html.indexOf(start);
    if (i < 0) { console.error(`marker missing from index.html: ${start}`); continue; }
    const j = html.indexOf(END, i);
    // Escaping "<" keeps chat text from closing the script tag.
    html = html.slice(0, i + start.length) + JSON.stringify(list).replace(/</g, "\\u003c") + html.slice(j);
  }
  writeFileSync(`${PAGE}.tmp`, html);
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
    if (isEx(entry)) exLog.push(entry);
    appendFileSync(HISTORY, JSON.stringify(entry) + "\n");
    embed();
  });
  ws.on("close", () => setTimeout(connect, 250)); // reconnect before the pages do (1.5 s), so no message after a restart goes unrecorded
  ws.on("error", () => {});
}

embed();
connect();
