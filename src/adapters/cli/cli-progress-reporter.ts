import { log, spinner, type Task } from "@clack/prompts";
import { clearScreenDown, cursorTo, moveCursor } from "node:readline";
import { stripVTControlCharacters } from "node:util";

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
  let rows = 0;
  const clear = () => {
    if (rows === 0) return;
    cursorTo(output, 0);
    if (rows > 1) moveCursor(output, 0, 1 - rows);
    clearScreenDown(output);
    rows = 0;
  };
  const render = (message: string) => {
    clear();
    output.write(message);
    const columns = Math.max(1, output.columns ?? 80);
    rows = stripVTControlCharacters(message).split(/\r?\n/)
      .reduce((count, line) => count + Math.max(1, Math.ceil(line.length / columns)), 0);
  };
  let currentMessage = task.title;
  let updatedAt = performance.now();
  let displayedSeconds = 0;
  const update = (message: string) => {
    currentMessage = message;
    updatedAt = performance.now();
    displayedSeconds = 0;
    render(message);
  };
  update(task.title);
  // The cooperative renderer avoids raw stdin; refresh indeterminate work
  // without changing real counts or pretending that atomic writes have a percentage.
  const heartbeat = setInterval(() => {
    const seconds = Math.floor((performance.now() - updatedAt) / 1000);
    if (seconds <= displayedSeconds) return;
    displayedSeconds = seconds;
    render(`${currentMessage} — ${seconds}s elapsed`);
  }, 250);
  heartbeat.unref();
  try {
    const result = await task.task(update);
    clear();
    log.success(typeof result === "string" ? result : task.title);
  } catch (error) {
    clear();
    if (!(error instanceof IndexCancelledError)) log.error(error instanceof Error ? error.message : String(error));
    throw error;
  } finally {
    clearInterval(heartbeat);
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
