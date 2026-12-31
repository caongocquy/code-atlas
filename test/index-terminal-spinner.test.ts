import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { promisify, stripVTControlCharacters } from "node:util";

test("index terminal spinner keeps moving during synchronous framework and storage work", async () => {
  const tsxLoader = pathToFileURL(createRequire(import.meta.url).resolve("tsx/esm")).href;
  const renderer = pathToFileURL(path.resolve("src/adapters/cli/cli-progress-reporter.ts")).href;
  const script = `
    import { runProgressTask } from ${JSON.stringify(renderer)};
    Object.defineProperty(process.stdout, "isTTY", { value: true });
    Object.defineProperty(process.stdout, "columns", { value: 100 });
    await runProgressTask("Index", reporter => {
      for (const phase of ["Analyzing framework relationships", "Writing framework index", "Publishing index (validating, then atomic commit)"]) {
        reporter.update(phase, true);
        const until = performance.now() + 1300;
        while (performance.now() < until) { /* Simulate a synchronous phase. */ }
      }
      reporter.update("Building lexical documents — 10/20", true);
      return "done";
    }, "default", true);
  `;
  const { stdout } = await promisify(execFile)(process.execPath, ["--import", tsxLoader, "--input-type=module", "-e", script], {
    env: { ...process.env, CI: "false", NO_COLOR: "1" },
    timeout: 15_000,
  });
  const plain = stripVTControlCharacters(stdout);
  for (const phase of ["Analyzing framework relationships", "Writing framework index", "Publishing index (validating, then atomic commit)"]) {
    const frames = [...stdout.matchAll(/([⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]) [^\x1b\r\n]+/g)]
      .filter(match => match[0].includes(phase));
    assert.ok(new Set(frames.map(match => match[1])).size >= 2, `Spinner never rotated during ${phase}: ${plain}`);
    assert.ok(frames.some(match => match[0].includes("1s elapsed")), `No elapsed time during ${phase}`);
  }
  assert.match(plain, /Building lexical documents — 10\/20/);
  assert.match(plain, /Index complete/);
  assert.doesNotMatch(plain, /%/);
});

test("Native terminal renders Unicode spinner frames during synchronous work", async () => {
  const renderer = pathToFileURL(path.resolve("dist/adapters/cli/cli-progress-reporter.js")).href;
  const script = `
    import { runProgressTask } from ${JSON.stringify(renderer)};
    await runProgressTask("Index", reporter => {
      reporter.update("Analyzing framework relationships", true);
      const until = performance.now() + 1400;
      while (performance.now() < until) {}
    }, "default", true);
  `;
  const child = [process.execPath, "--input-type=module", "-e", script];
  const windows = process.platform === "win32";
  const args = windows
    ? [path.resolve("test/helpers/windows-console-child.py"), "terminal", ...child]
    : ["-c", "import os, pty, sys; sys.exit(os.waitstatus_to_exitcode(pty.spawn(sys.argv[1:])))", ...child];
  const { stdout } = await promisify(execFile)(windows ? "python" : "python3", args, {
    env: { ...process.env, CI: "false", NO_COLOR: "1", COLUMNS: "100" }, timeout: 20_000,
  });
  assert.match(stdout, /Analyzing framework relationships/);
  assert.match(stdout, /1s elapsed/);
  assert.match(stdout, /Index complete/);
  assert.ok(new Set(stdout.match(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/g)).size >= 2, "Unicode spinner did not rotate in the native console");
});
