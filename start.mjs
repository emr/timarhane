// `npm start`: runs the chat server and the history recorder together, so a restart brings back
// the whole app with its history. Both inherit PORT (default 8080). If one exits, the other is
// stopped too, so a stray recorder never keeps running and records every message twice.
import { spawn } from "node:child_process";

const cwd = new URL(".", import.meta.url).pathname;
// Relative script names keep `pgrep -f "node history-recorder.mjs"` working.
const kids = ["server.js", "history-recorder.mjs"].map((f) => spawn(process.execPath, [f], { cwd, stdio: "inherit" }));
const stop = () => { for (const k of kids) if (k.exitCode === null && k.signalCode === null) k.kill(); };

for (const k of kids) k.on("exit", (code) => { process.exitCode ||= code ?? 1; stop(); });
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(sig, stop);
