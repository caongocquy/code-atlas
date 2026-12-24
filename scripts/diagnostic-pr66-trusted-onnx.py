"""Nonpublishing exact PR66 consumer diagnostic; no cache population."""
import hashlib
import io
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import zipfile

REPO = "caongocquy/code-atlas"
REPO_ID = 1356063502
HEAD = "cfd40ebfc05eefb13629a00f7885146c9191870e"
BASE = "82134defc98ab3544ab2e55b0531b4929e0f046b"
MERGE = "96f6b2451b109e29e08f4c1e0fab78602a81f41b"
TREE = "72482363908a3e0b69390678f553d9c8a1e6cca8"
BRANCH = "fix/release-portable-asset-filter"
KEY = "a28dc3863e70c85dffeec60e3a7b9a16a265b2e44380fda01031a3071997282f"
PARSER = (17770702588, 51589796033, HEAD, BRANCH, "code-atlas-parser-consumer-package",
          "abba97c3ce56f9da20684b502f01ba14f3ef578d5d6dd3028cbc0cd8f7347606", 21026427)
ONNX = (17766969676, 51555511770, BASE, "master", f"onnx-native-v1-{KEY}-attempt-2",
        "5ccb519c8cf8f40f62cf563bf165deb2f47f152a53924bd4fb26b00f7a6fadbd", 48061439)
TARBALL = ".artifact/showdar2112-code-atlas-1.8.0.tgz"
TAR_SHA = "aa17b2cedac68338142a69da93881de34a72fea274f95ea6ed6baf9b0763d73b"
NATIVE = {
    "libonnxruntime.1.30.0.dylib": (47815152, "59545f60d4a6ba210c027dae19892c121bedef27cecc4242c7534864fa00bb41"),
    "onnxruntime_binding.node": (242128, "a811e0af5074a3ad99449bc034a1459f5fcb6613b68b565de110a1088dee3b16"),
    "libonnxruntime.1.dylib": "libonnxruntime.1.30.0.dylib",
    "libonnxruntime.dylib": "libonnxruntime.1.dylib",
}


def check(condition, detail):
    if not condition:
        raise ValueError(detail)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def valid_bearer(token):
    return re.fullmatch(r"[-A-Za-z0-9._~+/]+=*", token, flags=re.ASCII) is not None


def api(endpoint):
    token = os.environ["GITHUB_TOKEN"]
    check(valid_bearer(token), "token format")
    config = ('header = "Authorization: Bearer ' + token + '"\n').encode()
    # curl strips Authorization on cross-origin redirects to artifact storage.
    return subprocess.check_output([
        "curl", "--config", "-", "--fail", "--silent", "--show-error", "--location",
        "--proto", "=https", "--proto-redir", "=https", "--max-time", "300",
        "-H", "Accept: application/vnd.github+json", "https://api.github.com/repos/" + REPO + ("/" + endpoint if endpoint else ""),
    ], input=config)


def info(endpoint):
    return json.loads(api(endpoint))


def verify_artifact(spec, workflow, workflow_id, attempt, event):
    aid, rid, head, branch, name, digest, size = spec
    artifact = info(f"actions/artifacts/{aid}")
    run = info(f"actions/runs/{rid}")
    check(artifact["id"] == aid and artifact["name"] == name and not artifact["expired"]
          and artifact["digest"] == "sha256:" + digest and artifact["size_in_bytes"] == size, "artifact identity")
    identity = artifact["workflow_run"]
    check(identity["id"] == rid and identity["head_sha"] == head and identity["head_branch"] == branch
          and identity["repository_id"] == identity["head_repository_id"] == REPO_ID, "artifact source")
    check(run["id"] == rid and run["head_sha"] == head and run["head_branch"] == branch
          and run["head_repository"]["id"] == run["repository"]["id"] == REPO_ID
          and run["event"] == event and run["status"] == "completed" and run["conclusion"] == "success"
          and run["run_attempt"] == attempt and run["workflow_id"] == workflow_id and run["path"] == workflow,
          "successful exact producer identity")
    return run


def verify_pr():
    repo = info("")
    check(repo["id"] == REPO_ID and repo["full_name"] == REPO and repo["default_branch"] == "master", "repository identity")
    pr = info("pulls/66")
    check(pr["number"] == 66 and pr["state"] == "open" and pr["head"]["sha"] == HEAD
          and pr["head"]["ref"] == BRANCH and pr["base"]["sha"] == BASE and pr["base"]["ref"] == "master"
          and pr["head"]["repo"]["id"] == pr["base"]["repo"]["id"] == REPO_ID
          and pr["merge_commit_sha"] == MERGE and pr["mergeable"] is True, "current exact PR identity")
    check(info("git/ref/heads/master")["object"]["sha"] == BASE, "current master drift")
    for commit, parents in [(HEAD, [BASE]), (MERGE, [BASE, HEAD])]:
        data = info("git/commits/" + commit)
        check(data["tree"]["sha"] == TREE and [p["sha"] for p in data["parents"]] == parents, "candidate/PR merge tree")
    run = verify_artifact(PARSER, ".github/workflows/release-smoke.yml", 356270512, 1, "pull_request")
    check(any(p["number"] == 66 and p["head"]["sha"] == HEAD and p["base"]["sha"] == BASE
              for p in run["pull_requests"]), "same-PR parser run")
    for jid, name in [(159458268070, "parser-payload / assemble-package"), (159459160457, "Verify packed npm consumer")]:
        job = info(f"actions/jobs/{jid}")
        check(job["run_id"] == PARSER[1] and job["head_sha"] == HEAD and job["name"] == name
              and job["conclusion"] == "success", "successful exact parser/consumer job")
    verify_artifact(ONNX, ".github/workflows/onnx-native-cache.yml", 466645969, 2, "push")
    print("Verified current exact PR66 head/base/merge tree and successful parser/master producer identities")


def parse_parser(data, out):
    check(len(data) == PARSER[-1] and sha(data) == PARSER[-2], "parser artifact ZIP byte digest")
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        names = archive.namelist()
        check(len(set(names)) == len(names) and [n for n in names if n.endswith(".tgz")] == [TARBALL],
              "unique exact parser tarball")
        payload = archive.read(TARBALL)
    check(len(payload) == 20968526 and sha(payload) == TAR_SHA
          and hashlib.sha1(payload).hexdigest() == "a2d20281e23fcf81b051e0c04a754fe24401cd2d", "parser tarball bytes")
    out.mkdir(parents=True, exist_ok=False)
    (out / Path(TARBALL).name).write_bytes(payload)
    print(f"Verified parser artifact {PARSER[0]} ZIP {PARSER[-2]}, tgz SHA256 {TAR_SHA}")


def verify_restored(root):
    # Read-only postcondition, never provide any payload for the resolver.
    check(root.is_dir() and not root.is_symlink() and {p.name for p in root.iterdir()} == set(NATIVE),
          "restored native inventory")
    for name, expected in NATIVE.items():
        p = root / name
        mode = p.lstat().st_mode
        check(stat.S_IMODE(mode) == 0o755, "restored native mode: " + name)
        if isinstance(expected, tuple):
            check(stat.S_ISREG(mode) and p.stat().st_size == expected[0] and sha(p.read_bytes()) == expected[1],
                  "restored native bytes: " + name)
        else:
            check(stat.S_ISLNK(mode) and os.readlink(p) == expected, "restored native link: " + name)
        check(p.resolve().is_file() and p.resolve().is_relative_to(root.resolve()), "restored link containment")
    print(f"Restored four native entries equal trusted producer run {ONNX[1]} attempt 2 artifact {ONNX[0]} manifest")


if __name__ == "__main__":
    mode, *args = sys.argv[1:]
    if mode == "preflight":
        check(not args, "unexpected preflight args")
        verify_pr()
    elif mode == "parser":
        verify_pr()
        parse_parser(api(f"actions/artifacts/{PARSER[0]}/zip"), Path(args[0]))
    elif mode == "restored":
        verify_restored(Path(args[0]))
    else:
        raise ValueError("unknown diagnostic mode")
