"""Diagnostic only. Run on Windows; no product changes, no unrelated process signals."""
from __future__ import annotations
import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import threading
import time

HELPER = Path(__file__).with_name("windows-console-child-diagnostic.py")
CSI = re.compile(rb"\x1b\[[0-?]*[ -/]*[@-~]")
OSC = re.compile(rb"\x1b\][^\x07]*(?:\x07|\x1b\\)")
READY = re.compile(rb"Resolving language relationships[^\r\n]*\b([1-9]\d*)/(\d+)\b")
PROBE = """
process.on('SIGINT', () => { console.log('PROBE_INTERRUPT'); process.exit(130); });
console.log('PROBE_READY', JSON.stringify({stdin:!!process.stdin.isTTY,stdout:!!process.stdout.isTTY,stderr:!!process.stderr.isTTY}));
setInterval(() => {}, 1000);
"""

def run(mode, args, root, env, probe):
    proc = subprocess.Popen([sys.executable, str(HELPER), mode, *args], cwd=root,
                            env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, bufsize=0)
    chunks = {"stdout": bytearray(), "stderr": bytearray()}
    lock = threading.Lock()
    sent = None
    started = time.monotonic()

    def drain(key, pipe):
        nonlocal sent
        while data := pipe.read(65536):
            with lock:
                chunks[key].extend(data)
                clean = CSI.sub(b"", OSC.sub(b"", bytes(chunks["stdout"]) + bytes(chunks["stderr"])))
                m = READY.search(clean)
                ready = b"PROBE_READY" in clean if probe else m is not None and int(m[1]) < int(m[2])
                if sent is None and ready:
                    sent = time.monotonic()
                    try:
                        proc.stdin.write(b"\x03")
                        proc.stdin.flush()
                    except BrokenPipeError:
                        pass
    threads = [threading.Thread(target=drain, args=(key, pipe), daemon=True)
               for key, pipe in (("stdout", proc.stdout), ("stderr", proc.stderr))]
    for t in threads:
        t.start()
    try:
        rc = proc.wait(timeout=70)
    except subprocess.TimeoutExpired:
        proc.kill()
        rc = proc.wait()
    for t in threads:
        t.join(timeout=5)
    return {"mode": mode, "args": args[1:], "exit": rc,
            "sent": sent is not None, "wallMs": round((time.monotonic()-started)*1000),
            "afterSendMs": None if sent is None else round((time.monotonic()-sent)*1000),
            "stdout": chunks["stdout"].decode("utf-8", "replace"),
            "stderr": chunks["stderr"].decode("utf-8", "replace")}

def main():
    if os.name != "nt":
        raise SystemExit("Run only on Windows")
    parser = argparse.ArgumentParser()
    parser.add_argument("--node", required=True)
    parser.add_argument("--checkout", type=Path)
    opts = parser.parse_args()
    node = str(Path(opts.node).resolve(strict=True))
    # A bare Node child separates Windows console behavior from CodeAtlas and TSX.
    with tempfile.TemporaryDirectory(prefix="atlas-console-probe-") as folder:
        root = Path(folder)
        env = {**os.environ, "HOME": str(root), "CODEX_HOME": str(root/".codex-home"),
               "XDG_CONFIG_HOME": str(root/".xdg"), "CODE_ATLAS_EVAL_OFFLINE": "1", "NO_COLOR": "1"}
        for mode in ("pipe", "terminal"):
            env["CI"] = "false" if mode == "terminal" else "true"
            print(json.dumps({"case": "bare-node", **run(mode, [node, "-e", PROBE], root, env, True)}), flush=True)
    if opts.checkout is None:
        return
    checkout = opts.checkout.resolve(strict=True)
    # Compare actual built CLI with tsx-loader source, on fresh synthetic fixtures only.
    loader = subprocess.check_output([node, "--input-type=module", "-e",
      "import {createRequire} from 'node:module';import {pathToFileURL} from 'node:url';console.log(pathToFileURL(createRequire(import.meta.url).resolve('tsx/esm')).href)"], cwd=checkout, text=True).strip()
    cases = [("tsx-source", ["--import", loader, str(checkout/"src/cli.ts")])]
    if (checkout/"dist/cli.js").is_file():
        cases.append(("built-cli", [str(checkout/"dist/cli.js")]))
    for name, prefix in cases:
        for mode in ("pipe", "terminal"):
            with tempfile.TemporaryDirectory(prefix="atlas-console-probe-") as folder:
                root = Path(folder)
                for i in range(200):
                    prev = (i + 199) % 200
                    calls = " ".join(f"unknown{j}(x);" for j in range(8))
                    (root/f"f{i}.ts").write_text(f'import {{ f{prev} }} from "./f{prev}.js";\nexport function f{i}(x:number) {{ {calls} return f{prev}(x); }}\n',encoding="utf-8")
                env = {**os.environ, "HOME": str(root), "CODEX_HOME": str(root/".codex-home"),
                       "XDG_CONFIG_HOME": str(root/".xdg"), "CODE_ATLAS_EVAL_OFFLINE": "1",
                       "NO_COLOR": "1", "CI": "false" if mode == "terminal" else "true"}
                print(json.dumps({"case": name, **run(mode, [node,*prefix,"init","--no-guidance","--agent","codex"], root, env, False)}), flush=True)

if __name__ == "__main__":
    main()
