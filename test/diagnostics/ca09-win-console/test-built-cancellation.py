"""Run the exact candidate's assertions against its matched built Windows CLI.
Only a disposable checkout's two test files are altered; no production hooks.
"""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys

checkout=Path(sys.argv[1]).resolve(strict=True)
evidence=Path(sys.argv[2]).resolve(strict=True)
probe=[json.loads(line) for line in (evidence/"terminal-v2.jsonl").read_text(encoding="utf-8-sig").splitlines() if line.strip()]
variant="baseline"
for row in probe:
    if row.get("case")!="bare-node": continue
    events=row["receipt"]
    started=next((e["detail"] for e in events if e["event"]=="started"),{})
    if row["source"]=="terminal" and row["exit"]==130 and all(started.get(k) is True for k in ("stdin","stdout","stderr")) and any(e["event"]=="SIGINT" for e in events) and "PROBE_INTERRUPT" in row["stdout"]:
        variant=row["variant"]; break
test=checkout/"test/ca09-index-cancellation.test.ts"
source=test.read_text(encoding="utf-8")
old='const cliArgs=["--import",tsxLoader,cliPath,...args];'
new='const cliArgs=process.platform==="win32"?[path.resolve("dist/cli.js"),...args]:["--import",tsxLoader,cliPath,...args];'
assert source.count(old)==1
source=source.replace(old,new)
# Only strip VT sequences from the progress-marker view; raw output remains
# unchanged for cancellation count, JSON and silence assertions.
old='const match=output.match(/Resolving language relationships'
new='const match=(interactive?output.replace(/\\x1b\\[[0-?]*[ -/]*[@-~]/g,""):output).match(/Resolving language relationships'
assert source.count(old)==1
test.write_text(source.replace(old,new),encoding="utf-8",newline="\n")
shutil.copyfile(Path(__file__).with_name("windows-console-child-diagnostic.py"),checkout/"test/helpers/windows-console-child.py")
assert (checkout/"dist/cli.js").is_file()
diff=subprocess.check_output(["git","diff","--binary"],cwd=checkout)
(evidence/"test-only.patch").write_bytes(diff)
changed=subprocess.check_output(["git","diff","--name-only"],cwd=checkout,text=True).splitlines()
assert sorted(changed)==["test/ca09-index-cancellation.test.ts","test/helpers/windows-console-child.py"],changed
env={**os.environ,"ATLAS_PROBE_VARIANT":variant,"CODE_ATLAS_EVAL_OFFLINE":"1"}
with (evidence/"cancellation.tap").open("wb") as out:
    status=subprocess.run(["node","--import","tsx/esm","--test","--test-reporter=tap","test/ca09-index-cancellation.test.ts"],cwd=checkout,env=env,stdout=out,stderr=subprocess.STDOUT,timeout=240).returncode
(evidence/"cancellation-result.json").write_text(json.dumps({"exit":status,"variant":variant}),encoding="utf-8")
print(f"Actual cancellation TAP exit {status}; variant={variant}. Diagnostic workflow is not qualification.",flush=True)
