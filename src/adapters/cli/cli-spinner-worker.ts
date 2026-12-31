import { writeSync } from "node:fs";
import { isatty, WriteStream } from "node:tty";
import { stripVTControlCharacters } from "node:util";
import { parentPort, workerData } from "node:worker_threads";

// An independent TTY stream avoids forwarding via the blocked main
// event loop. Only this worker renders progress; the parent waits for cleanup
// before writing the completion or error line.
const port = parentPort!;
const data = workerData as { title: string; columns: number; fd: number };
const terminal = isatty(data.fd) ? new WriteStream(data.fd) : undefined;
terminal?.unref();
// On Windows the TTY stream uses Unicode console output; raw bytes do not.
const write = (value: string) => { if (terminal) terminal.write(value); else writeSync(data.fd, value); };
const frames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
let current = data.title;
let columns = data.columns;
let rows = 0;
let frame = 0;
let updatedAt = performance.now();

function clear(): string {
  if (!rows) return "";
  const sequence = "\x1b[1G\x1b[2K" + "\x1b[1A\x1b[2K".repeat(rows - 1);
  rows = 0;
  return sequence;
}

function render(): void {
  const elapsed = Math.floor((performance.now() - updatedAt) / 1000);
  const text = `${frames[frame++ % frames.length]} ${current}${elapsed ? ` — ${elapsed}s elapsed` : ""}`;
  const prefix = clear();
  write(prefix + text);
  rows = stripVTControlCharacters(text).split(/\r?\n/)
    .reduce((count, line) => count + Math.max(1, Math.ceil(line.length / columns)), 0);
}

render();
const timer = setInterval(render, 100);
port.on("message", (message: { text: string; columns: number } | "stop") => {
  if (message === "stop") {
    clearInterval(timer);
    write(clear());
    port.close();
  } else {
    current = message.text;
    columns = message.columns;
    updatedAt = performance.now();
    render();
  }
});
port.postMessage("ready");
