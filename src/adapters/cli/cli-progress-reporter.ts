import { log, spinner, type Task } from "@clack/prompts";
import { Worker } from "node:worker_threads";

import {
  formatProgress,
  formatTaskTitle,
} from "./cli-output.js";
import { getTerminalCapabilities } from "./cli-presentation.js";
import type { ProgressKind } from "../../core/progress/progress.types.js";
import { IndexCancelledError } from "../../core/indexing/index-cancellation.js";
import type {
  ProgressReporter,
  ProgressRunner,
  ProgressTask,
} from "../../core/progress/progress.types.js";

const UPDATE_INTERVAL_MS = 80;

export function createProgressTask(
  title: string,
  work: (reporter: ProgressReporter) => void | Promise<void>,
  kind: ProgressKind = "default",
): Task {
  return {
    title: formatTaskTitle(title),
    task: async (message) => {
      let currentTitle = title;
      let lastUpdate = 0;
      let lastMessage = "";

      function publish(value: string, force = false): void {
        const now = Date.now();
        if (value === lastMessage) return;
        if (!force && lastMessage !== "" && now - lastUpdate < UPDATE_INTERVAL_MS) return;
        lastMessage = value;
        lastUpdate = now;
        message(`${formatTaskTitle(currentTitle)} — ${value}`);
      }

      await work({
        setTitle(nextTitle) {
          currentTitle = nextTitle;
          lastUpdate = 0;
          lastMessage = "";
          message(formatTaskTitle(nextTitle));
        },
        update(value, force) {
          publish(value, force);
        },
        setProgress(current, total) {
          publish(formatProgress(current, total, kind), current >= total);
        },
      });

      return `${formatTaskTitle(currentTitle)} complete`;
    },
  };
}

// Clack's spinner puts stdin into raw mode and directly exits on Ctrl+C.
// Index commands need terminal-generated SIGINT and cooperative cleanup instead.
async function runCancellableTerminalTask(task: Task): Promise<void> {
  const output = process.stdout;
  const columns = () => Math.max(1, output.columns ?? 80);
  let worker: Worker | undefined;
  let exited: Promise<void> = Promise.resolve();
  let active = false;
  // The indexer can block the JS event loop (framework analysis, SQLite
  // transactions, native parsing). Keep terminal rendering independent from it.
  // Never put stdin into raw mode or change the engine's cancellation semantics.
  try {
    worker = new Worker(new URL(import.meta.url.endsWith(".ts") ? "./cli-spinner-worker.ts" : "./cli-spinner-worker.js", import.meta.url), {
      execArgv: [],
      workerData: { title: task.title, columns: columns(), fd: output.fd },
    });
    const renderer = worker;
    exited = new Promise<void>(resolve => renderer.once("exit", () => { active = false; resolve(); }));
    active = await new Promise<boolean>(resolve => {
      renderer.once("message", () => resolve(true));
      renderer.on("error", () => { active = false; resolve(false); });
      renderer.once("exit", () => resolve(false));
    });
  } catch {
    // A terminal renderer failure must not prevent indexing.
  }

  const update = (message: string) => {
    if (active) worker?.postMessage({ text: message, columns: columns() });
    else log.message(message);
  };
  const stop = async () => {
    if (active) worker?.postMessage("stop");
    await exited;
  };
  try {
    const result = await task.task(update);
    await stop();
    log.success(typeof result === "string" ? result : task.title);
  } catch (error) {
    await stop();
    if (!(error instanceof IndexCancelledError)) log.error(error instanceof Error ? error.message : String(error));
    throw error;
  }
}

export async function runProgressTasks(tasks: Task[], cooperativeCancellation = false): Promise<void> {
  if (getTerminalCapabilities().interactive) {
    for (const task of tasks) {
      if (cooperativeCancellation) {
        await runCancellableTerminalTask(task);
        continue;
      }
      const taskSpinner = spinner();
      taskSpinner.start(task.title);
      try {
        const result = await task.task((message) => taskSpinner.message(message));
        taskSpinner.stop(typeof result === "string" ? result : task.title);
      } catch (error) {
        if (error instanceof IndexCancelledError) taskSpinner.clear();
        else taskSpinner.error(error instanceof Error ? error.message : String(error));
        throw error;
      }
    }
    return;
  }

  for (const task of tasks) {
    log.step(task.title);
    try {
      const result = await task.task((message) => log.message(message));
      if (typeof result === "string") log.success(result);
    } catch (error) {
      if (!(error instanceof IndexCancelledError)) log.error(error instanceof Error ? error.message : String(error));
      throw error;
    }
  }
}

export async function runProgressTask<T>(
  title: string,
  work: (reporter: ProgressReporter) => Promise<T> | T,
  kind: ProgressKind = "default",
  cooperativeCancellation = false,
): Promise<T> {
  let result!: T;

  await runProgressTasks([
    createProgressTask(title, async (reporter) => {
      result = await work(reporter);
    }, kind),
  ], cooperativeCancellation);

  return result;
}

export function createInlineProgressRunner(parent: ProgressReporter): ProgressRunner {
  return {
    update(message: string, force?: boolean): void {
      parent.update(message, force);
    },
    async run<T>(
      title: string,
      work: (reporter: ProgressReporter) => Promise<T> | T,
      _kind?: ProgressKind,
    ): Promise<T> {
      parent.setTitle?.(title);
      try {
        return await work(parent);
      } finally {
        parent.setTitle?.("Analyzing repository");
      }
    },
    async runAll(tasks) {
      for (const task of tasks) {
        parent.setTitle?.(task.title);
        await task.work(parent);
      }
      parent.setTitle?.("Analyzing repository");
    },
  };
}

export function createCliProgressRunner(cooperativeCancellation = false): ProgressRunner {
  return {
    run: (title, work, kind) => runProgressTask(title, work, kind, cooperativeCancellation),
    runAll(tasks: readonly ProgressTask[]): Promise<void> {
      return runProgressTasks(
        tasks.map((task) => createProgressTask(task.title, task.work, task.kind)),
        cooperativeCancellation,
      );
    },
  };
}

export const cliProgressRunner = createCliProgressRunner();
