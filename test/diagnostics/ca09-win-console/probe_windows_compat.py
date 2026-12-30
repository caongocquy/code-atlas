"""Record output and actual ETX trigger independently from a bare Node receipt."""
import json
import re
import subprocess
import sys
import threading
import time
from pathlib import Path

HELPER = Path(__file__).with_name("windows-console-child-diagnostic.py")
CSI = re.compile(rb"\x1b\[[0-?]*[ -/]*[@-~]")
OSC = re.compile(rb"\x1b\][^\x07]*(?:\x07|\x1b\\)")
READY = re.compile(rb"Resolving language relationships[^\r\n]*\b([1-9]\d*)/(\d+)\b")

def run_probe(args,root,env,receipt):
    p=subprocess.Popen([sys.executable,str(HELPER),"terminal",*args],cwd=root,env=env,
                       stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.PIPE,bufsize=0)
    started=time.monotonic()
    chunks={"stdout":bytearray(),"stderr":bytearray()}
    lock=threading.Lock()
    def drain(k,f):
        while data:=f.read(65536):
            with lock: chunks[k].extend(data)
    threads=[threading.Thread(target=drain,args=(k,f),daemon=True) for k,f in (("stdout",p.stdout),("stderr",p.stderr))]
    for t in threads: t.start()
    def events():
        if receipt is None or not receipt.exists(): return []
        result=[]
        for line in receipt.read_text(encoding="utf-8").splitlines():
            try: result.append(json.loads(line))
            except json.JSONDecodeError: pass
        return result
    source=None
    sent_at=None
    try:
        while p.poll() is None:
            with lock: clean=CSI.sub(b"",OSC.sub(b"",bytes(chunks["stdout"])))
            m=READY.search(clean)
            ready=(b"PROBE_READY" in clean) if receipt is not None else m and int(m[1])<int(m[2])
            # If stdout is invisible, probe the actual ETX after file evidence
            # confirms startup. This can diagnose input but NOT pass the tty test.
            file_ready=receipt is not None and time.monotonic()-started>3 and any(e["event"]=="stdout-write" for e in events())
            if source is None and (ready or file_ready):
                source="terminal" if ready else "receipt-only"
                sent_at=time.monotonic()
                try:
                    p.stdin.write(b"\x03");p.stdin.flush()
                except BrokenPipeError: pass
            if time.monotonic()-started>65:
                p.kill(); break
            time.sleep(.02)
        rc=p.wait(timeout=5)
    finally:
        if p.poll() is None: p.kill();p.wait()
    for t in threads:t.join(timeout=5)
    return {"exit":rc,"source":source,"afterSendMs":None if sent_at is None else round((time.monotonic()-sent_at)*1000),
            "stdout":chunks["stdout"].decode("utf-8","replace"),"stderr":chunks["stderr"].decode("utf-8","replace"),
            "receipt":events()}
