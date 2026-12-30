"""Bounded native ConPTY diagnostics; no product modification or fake success."""
from __future__ import annotations
import argparse
import json
import os
from pathlib import Path
import tempfile
from probe_windows_compat import run_probe

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--node", required=True)
    parser.add_argument("--checkout", type=Path)
    opts = parser.parse_args()
    node = str(Path(opts.node).resolve(strict=True))
    # A side-channel receipt distinguishes 'Node never started' from
    # 'terminal rendering not observable'. It is not a substitute for tty/ETX.
    script = r"""
const fs = require('node:fs');
const receipt = process.env.ATLAS_PROBE_RECEIPT;
function record(event, detail) { fs.appendFileSync(receipt, JSON.stringify({event,detail,pid:process.pid})+'\n'); }
record('entered-js', true);
record('started', {stdin:!!process.stdin.isTTY,stdout:!!process.stdout.isTTY,stderr:!!process.stderr.isTTY});
process.on('SIGINT', () => {record('SIGINT',true); console.log('PROBE_INTERRUPT'); process.exit(130);});
try {fs.writeSync(1,'PROBE_READY\n');record('stdout-write',true)} catch(e) {record('stdout-write',String(e));}
setInterval(() => {}, 1000);
"""
    variants = ["stdhandles"]
    successful = []
    for variant in variants:
        with tempfile.TemporaryDirectory(prefix="atlas-conpty-v2-") as folder:
            root = Path(folder)
            receipt = root/"node-receipt.jsonl"
            env = {**os.environ, "ATLAS_PROBE_VARIANT": variant, "ATLAS_PROBE_TIMEOUT_MS":"12000",
                   "ATLAS_PROBE_RECEIPT": str(receipt), "CI":"false", "NO_COLOR":"1"}
            result = run_probe([node,"-e",script],root,env,receipt)
            result.update(case="bare-node",variant=variant)
            print(json.dumps(result),flush=True)
            events = result["receipt"]
            tty = next((e["detail"] for e in events if e["event"]=="started"), {})
            if all(tty.get(k) is True for k in ("stdin","stdout","stderr")) and result["source"]=="terminal" and result["exit"]==130 and any(e["event"]=="SIGINT" for e in events) and "PROBE_INTERRUPT" in result["stdout"]:
                successful.append(variant)
    if not successful or opts.checkout is None:
        return
    # Only an independently proven real terminal can drive the shipped CLI.
    variant = successful[0]
    checkout = opts.checkout.resolve(strict=True)
    with tempfile.TemporaryDirectory(prefix="atlas-conpty-built-") as folder:
        root = Path(folder)
        for i in range(200):
            previous=(i+199)%200
            calls=" ".join(f"unknown{j}(x);" for j in range(8))
            (root/f"f{i}.ts").write_text(f'import {{ f{previous} }} from "./f{previous}.js";\nexport function f{i}(x:number) {{ {calls} return f{previous}(x); }}\n',encoding="utf-8")
        env={**os.environ,"ATLAS_PROBE_VARIANT":variant,"CI":"false","NO_COLOR":"1","HOME":str(root),
             "CODEX_HOME":str(root/".codex-home"),"XDG_CONFIG_HOME":str(root/".xdg"),"CODE_ATLAS_EVAL_OFFLINE":"1"}
        result=run_probe([node,str(checkout/"dist/cli.js"),"init","--no-guidance","--agent","codex"],root,env,None)
        print(json.dumps({"case":"built-cli","variant":variant,**result}),flush=True)

if __name__=="__main__":
    main()
