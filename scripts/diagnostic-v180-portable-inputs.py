"""One-off, nonpublishing diagnostic. Never populate an Actions cache."""
import hashlib
import io
import json
import os
import re
from pathlib import Path
import subprocess
import sys
import tarfile
import zipfile

REPO = 'caongocquy/code-atlas'
REPO_ID = 1356063502
BASE = '8664274d9b0ce3a2b7933a63490c32ffa5e795f5'
HEAD = 'b9ec10c55e3967447235fe2193dd937be983b889'
RELEASE_BASE = 'ae211d11c6dbd8f1ceed554dbfc39f12743582ca'
RELEASE_BASE_TREE = 'd161e6d2085dba8ea2aa49c69b325e30accb24e9'
PRIOR = '10f1b92e62efbddde719775e30bc9fa191781572'
PRIOR_MERGE = '6e5a2d01cccc015caa2ee62459fd70f57c645caf'
BASE_TREE = '3374188ee6c126324e91bd6793968d2e2fb7ccab'
HEAD_TREE = '8f18521192dfed77c6d779a34bb7d4fab7864157'
PARSER_MERGE = '9ff46e7e987a8608c9bb803b747e491a75206495'
PARSER = (17744218953, 51529245009, HEAD, 'code-atlas-parser-consumer-package', '9a9c4c11f8f1449bf5bb473662eea694face9eb948fd41a43b571f4af0fc03e7', 21026471)
ONNX = (17738024406, 51491673624, PRIOR, 'portable-candidate-darwin-x64', '21779732e0c77e909af956a76e703e71536d384b4d197d37580ef549781e3f4b', 117185211)
ARCHIVE_SHA = '060b42a8e58b161811c30cb33bd9ddb49bfc37f1f5c47b3cb63a93fed288c562'
PREFIX = 'node_modules/onnxruntime-node/bin/napi-v6/darwin/x64/'
NATIVE = {
    'libonnxruntime.1.30.0.dylib': (47815152, 'f51570f63db3649cadbf40a6493e0cd648875a2b5fd91abc39ae7f8c42509838'),
    'onnxruntime_binding.node': (242128, 'a811e0af5074a3ad99449bc034a1459f5fcb6613b68b565de110a1088dee3b16'),
    'libonnxruntime.1.dylib': 'libonnxruntime.1.30.0.dylib',
    'libonnxruntime.dylib': 'libonnxruntime.1.dylib',
}


def check(condition, detail):
    if not condition:
        raise ValueError(detail)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def valid_bearer(token):
    return re.fullmatch(r"[-A-Za-z0-9._~+/]+=*", token, flags=re.ASCII) is not None


def api(endpoint):
    # curl drops Authorization on cross-origin redirects (artifact blob storage).
    token = os.environ['GITHUB_TOKEN']
    check(valid_bearer(token), 'token format')
    config = ('header = "Authorization: Bearer ' + token + '"\n').encode()
    return subprocess.check_output(['curl', '--config', '-', '--fail', '--silent', '--show-error', '--location', '--proto', '=https', '--proto-redir', '=https', '--max-time', '300', '-H', 'Accept: application/vnd.github+json', 'https://api.github.com/repos/' + REPO + '/' + endpoint], input=config)


def info(endpoint):
    return json.loads(api(endpoint))


def fetch(spec):
    aid, rid, head, name, digest, size = spec
    artifact = info(f'actions/artifacts/{aid}')
    run = info(f'actions/runs/{rid}')
    check(artifact['id'] == aid and artifact['name'] == name and not artifact['expired'] and artifact['digest'] == 'sha256:' + digest and artifact['size_in_bytes'] == size, 'artifact identity')
    w = artifact['workflow_run']
    check(w['id'] == rid and w['head_sha'] == head and w['repository_id'] == w['head_repository_id'] == REPO_ID, 'artifact source')
    check(run['id'] == rid and run['head_sha'] == head and run['head_repository']['id'] == run['repository']['id'] == REPO_ID and run['event'] == 'pull_request' and run['status'] == 'completed' and run['run_attempt'] == 1, 'producer identity')
    if spec == PARSER:
        check(run['workflow_id'] == 356270512 and run['path'] == '.github/workflows/release-smoke.yml' and run['conclusion'] == 'success', 'parser producer qualification')
        job = info('actions/jobs/159252681602')
        check(job['run_id'] == rid and job['head_sha'] == head and job['name'] == 'parser-payload / assemble-package' and job['conclusion'] == 'success', 'parser assembly qualification')
        consumer = info('actions/jobs/159253497603')
        check(consumer['run_id'] == rid and consumer['head_sha'] == head and consumer['name'] == 'Verify packed npm consumer' and consumer['conclusion'] == 'success', 'versioned packed consumer qualification')
        check(info('git/commits/' + RELEASE_BASE)['tree']['sha'] == RELEASE_BASE_TREE, 'release base tree')
        check([p['sha'] for p in info('git/commits/' + HEAD)['parents']] == [RELEASE_BASE], 'release candidate parent')
        for commit in [HEAD, PARSER_MERGE]:
            check(info('git/commits/' + commit)['tree']['sha'] == HEAD_TREE, 'parser candidate tree equality')
    else:
        check(run['workflow_id'] == 378316029 and run['path'] == '.github/workflows/portable-packaging-smoke.yml' and run['conclusion'] == 'failure', 'prior run identity (ARM cancellation)')
        job = info('actions/jobs/159133436258')
        check(job['run_id'] == rid and job['head_sha'] == head and job['name'] == 'portable (macos-15-intel, darwin, x64)' and job['conclusion'] == 'success', 'prior Intel job')
        arm = info('actions/jobs/159133436190')
        check(arm['run_id'] == rid and arm['conclusion'] == 'cancelled', 'prior ARM cancellation')
        for step in ['Check out exact ONNX Runtime source and submodules', 'Build full ONNX Runtime 1.30.0 macOS x64 payload', 'Test bundled runtime with isolated HOME and no NODE_PATH', 'Recheck extracted artifact runtime', 'Enforce full-suite regression gate']:
            check(any(s['name'] == step and s['conclusion'] == 'success' for s in job['steps']), 'prior job step ' + step)
        for commit in [BASE, PRIOR, PRIOR_MERGE]:
            check(info('git/commits/' + commit)['tree']['sha'] == BASE_TREE, 'prior reviewed tree equality')
    data = api(f'actions/artifacts/{aid}/zip')
    check(len(data) == size and sha(data) == digest, 'artifact bytes digest')
    return data


def read_zip(data, spec):
    check(len(data) == spec[-1] and sha(data) == spec[-2], 'ZIP integrity')
    z = zipfile.ZipFile(io.BytesIO(data))
    check(len(z.namelist()) == len(set(z.namelist())), 'duplicate ZIP members')
    return z


def parse_parser(data, out):
    with read_zip(data, PARSER) as z:
        name = '.artifact/showdar2112-code-atlas-1.8.0.tgz'
        payload = z.read(name)
        check(len(payload) == 20968572 and sha(payload) == '24ec4014aab52ed136a61b3d2f72cbb5333c5f7b589e659bf354a98f3bce4c32', 'exact versioned parser package bytes')
        out.mkdir(parents=True, exist_ok=False)
        (out / Path(name).name).write_bytes(payload)
        print('Verified exact parser ZIP; tgz SHA256', sha(payload))


def parse_onnx(data, out):
    with read_zip(data, ONNX) as z:
        archive = z.read('portable-candidate.tar.gz')
        check(len(archive) == 111590372 and sha(archive) == ARCHIVE_SHA, 'portable archive digest')
        integrity = json.loads(z.read('.release/integrity.json'))['files']
        metrics = json.loads(z.read('.release/metrics.json'))
        check(metrics['sha256'] == ARCHIVE_SHA and metrics['arch'] == 'x64' and metrics['node'] == 'v24.24.0' and metrics['platform'] == 'darwin', 'portable metrics')
    with tarfile.open(fileobj=io.BytesIO(archive), mode='r:gz') as tar:
        chosen = {}
        for member in tar:
            name = member.name.removeprefix('./')
            if name.startswith(PREFIX):
                key = name[len(PREFIX):]
                check(key in NATIVE and key not in chosen, 'unexpected native archive member')
                chosen[key] = member
        check(set(chosen) == set(NATIVE), 'native membership')
        out.mkdir(parents=True, exist_ok=False)
        for name, expected in NATIVE.items():
            member = chosen[name]
            record = integrity[PREFIX + name]
            target = out / name
            if isinstance(expected, tuple):
                size, digest = expected
                check(member.isreg() and member.size == size and member.mode == 0o755 and record == {'bytes': size, 'sha256': digest, 'executable': 73}, 'native regular metadata')
                payload = tar.extractfile(member).read()
                check(len(payload) == size and sha(payload) == digest, 'native file digest')
                target.write_bytes(payload)
                target.chmod(0o755)
            else:
                check(member.issym() and member.linkname == expected and record == {'target': expected}, 'native symlink metadata')
                target.symlink_to(expected)
    root = out.resolve()
    for path in root.iterdir():
        check(path.resolve().is_relative_to(root) and path.resolve().is_file(), 'native containment')
    print('Verified prior exact ONNX archive and all four native entries; no cache write')


def main():
    mode, destination, *local = sys.argv[1:]
    check(mode in ('parser', 'onnx'), 'input mode')
    spec = PARSER if mode == 'parser' else ONNX
    data = Path(local[0]).read_bytes() if local else fetch(spec)
    (parse_parser if mode == 'parser' else parse_onnx)(data, Path(destination))


if __name__ == '__main__':
    main()
