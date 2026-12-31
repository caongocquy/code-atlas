import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import path from "node:path";
import { SemanticProviderError } from "../../core/semantic/semantic-provider-error.js";

export const NATIVE_EMBEDDING_HELLO = {
  protocol: 1,
  model: "Xenova/all-MiniLM-L6-v2",
  revision: "751bff37182d3f1213fa05d7196b954e230abad9",
  precision: "fp32",
  dimensions: 384,
  batchSize: 32,
  runtimeApi: 30,
  tokenizer: "minilm-js-post-special-truncation-v1",
} as const;

const MAX_FRAME_BYTES = 1024 * 1024;
const failure = (message: string) => new SemanticProviderError("SEMANTIC_RUNTIME_FAILED", `Native embedding worker: ${message}`);

type Pending = { id: number; resolve(value: unknown): void; reject(error: Error): void; cleanup(): void };

/** A developer-only local process. It never interprets a command line or launches a shell. */
export class NativeEmbeddingWorker {
  private child: ChildProcessWithoutNullStreams | undefined;
  private exited: Promise<void> | undefined;
  private pending: Pending | undefined;
  private buffer = Buffer.alloc(0);
  private sequence = 0;
  private busy = false;
  private closing = false;
  private readonly timeoutMs: number;
  private readonly precision: "fp32" | "q8";
  private readonly runtimeDirectory?: string;

  constructor(private readonly executable: string, private readonly args: readonly string[], options: { timeoutMs?: number; precision?: "fp32" | "q8"; runtimeDirectory?: string } = {}) {
    this.timeoutMs = options.timeoutMs ?? 60_000;
    this.precision = options.precision ?? "fp32";
    this.runtimeDirectory = options.runtimeDirectory;
  }

  get pid(): number | undefined { return this.child?.pid; }

  private fail(error: Error) {
    const pending = this.pending;
    this.pending = undefined;
    pending?.cleanup();
    pending?.reject(error);
    void this.close();
  }

  private receive(chunk: Buffer) {
    if (!this.pending || this.buffer.length + chunk.length > MAX_FRAME_BYTES) {
      this.fail(failure("unexpected or oversized response frame")); return;
    }
    this.buffer = Buffer.concat([this.buffer, chunk]);
    const end = this.buffer.indexOf(10);
    if (end < 0) return;
    if (end !== this.buffer.length - 1) { this.fail(failure("multiple response frames")); return; }
    const pending = this.pending;
    const line = this.buffer.subarray(0, end);
    this.buffer = Buffer.alloc(0);
    try {
      const response: unknown = JSON.parse(line.toString("utf8"));
      if (!response || typeof response !== "object" || !("id" in response) || response.id !== pending.id
        || !("protocol" in response) || response.protocol !== NATIVE_EMBEDDING_HELLO.protocol) throw failure("invalid response protocol or request ID");
      this.pending = undefined;
      pending.cleanup();
      pending.resolve(response);
    } catch {
      this.fail(failure("malformed response or mismatched protocol/request ID"));
    }
  }

  private async start(signal?: AbortSignal) {
    if (this.child) return;
    if (this.closing) throw failure("worker is closed");
    let child: ChildProcessWithoutNullStreams;
    try {
      // Do not expose user PATH entries to the Windows native DLL loader.
      const systemRoot = process.env.SystemRoot ?? process.env.WINDIR;
      const env = process.platform === "win32" && this.runtimeDirectory
        ? { PATH: [this.runtimeDirectory, ...(systemRoot ? [path.join(systemRoot, "System32"), systemRoot] : [])].join(path.delimiter),
            SystemRoot: systemRoot, WINDIR: systemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP }
        : { PATH: process.env.PATH ?? "", TMPDIR: process.env.TMPDIR ?? "", SystemRoot: systemRoot };
      child = spawn(this.executable, [...this.args], { shell: false, stdio: "pipe", windowsHide: true, cwd: path.dirname(this.executable), env });
    } catch { throw failure("could not start process"); }
    this.child = child;
    this.exited = new Promise<void>((resolve) => child.once("close", () => {
      this.child = undefined;
      if (this.pending) this.fail(failure("process exited during request"));
      resolve();
    }));
    child.stdout.on("data", (chunk: Buffer) => this.receive(chunk));
    child.stderr.resume(); // Drain without buffering or forwarding untrusted process text.
    child.on("error", () => this.fail(failure("process error")));
    child.stdin.on("error", () => this.fail(failure("request pipe error")));
    const hello = await this.request({ op: "hello" }, signal);
    if (!hello || typeof hello !== "object" || Object.entries({ ...NATIVE_EMBEDDING_HELLO, precision: this.precision }).some(([key, value]) => (hello as Record<string, unknown>)[key] !== value)) {
      await this.close();
      throw failure("incompatible handshake");
    }
  }

  private request(data: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    if (!this.child || this.closing || this.pending) return Promise.reject(failure("process unavailable or busy"));
    if (signal?.aborted) return Promise.reject(failure("request cancelled"));
    const id = ++this.sequence;
    const frame = JSON.stringify({ ...data, protocol: NATIVE_EMBEDDING_HELLO.protocol, id }) + "\n";
    if (Buffer.byteLength(frame) > MAX_FRAME_BYTES) return Promise.reject(failure("request exceeds frame size limit"));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.fail(failure("request timeout")), this.timeoutMs);
      const abort = () => this.fail(failure("request cancelled"));
      const cleanup = () => { clearTimeout(timer); signal?.removeEventListener("abort", abort); };
      this.pending = { id, resolve, reject, cleanup };
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) { abort(); return; }
      this.child!.stdin.write(frame, (error) => { if (error) this.fail(failure("request write failed")); });
    });
  }

  async embed(texts: string[], signal?: AbortSignal): Promise<number[][]> {
    if (texts.length === 0 || texts.length > NATIVE_EMBEDDING_HELLO.batchSize || texts.some(text => typeof text !== "string")) throw failure("invalid batch size or text");
    if (Buffer.byteLength(JSON.stringify(texts)) > MAX_FRAME_BYTES - 128) throw failure("request exceeds frame size limit");
    if (this.busy || this.closing) throw failure("worker is closed or busy");
    this.busy = true;
    try {
      await this.start(signal);
      const response = await this.request({ op: "embed", texts }, signal);
      const vectors = response && typeof response === "object" && "vectors" in response ? response.vectors : undefined;
      if (!Array.isArray(vectors) || vectors.length !== texts.length || vectors.some(row =>
        !Array.isArray(row) || row.length !== NATIVE_EMBEDDING_HELLO.dimensions || row.some(value => typeof value !== "number" || !Number.isFinite(value))
        || Math.abs(row.reduce((sum, value) => sum + value * value, 0) - 1) > 0.01)) throw failure("invalid embedding response shape or values");
      return vectors as number[][];
    } catch (error) {
      await this.close();
      throw error;
    } finally { this.busy = false; }
  }

  async close(): Promise<void> {
    this.closing = true;
    const pending = this.pending;
    this.pending = undefined;
    pending?.cleanup();
    pending?.reject(failure("worker closed"));
    const child = this.child;
    if (!child) return;
    child.stdin.destroy();
    child.kill("SIGTERM");
    const timer = setTimeout(() => child.kill("SIGKILL"), 500);
    try { await this.exited; } finally { clearTimeout(timer); }
  }
}
