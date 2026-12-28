"""Git half of AlmostNet, as a feasibility test (a mitmproxy addon).

Clones, fetches and pushes to https://github.com/<owner>/<repo> are answered from
a local bare mirror. The mirror is filled from real GitHub on first use, with a
read-only `git clone --mirror`. No client request is ever forwarded: anything
that isn't git traffic for github.com gets a 403.

    ALMOSTNET_DATA=./data mitmdump --set connection_strategy=lazy -s proxy.py
"""
import json
import os
import re
import subprocess
import threading
import time
from pathlib import Path

from mitmproxy import http
from mitmproxy.script import concurrent

DATA = Path(os.environ.get("ALMOSTNET_DATA", "data")).resolve()
MIRRORS = DATA / "mirrors"
LOG = DATA / "requests.jsonl"
GIT_URL = re.compile(
    r"^/([A-Za-z0-9][A-Za-z0-9-]*)/([A-Za-z0-9_-][A-Za-z0-9._-]*?)(?:\.git)?"
    r"/(info/refs|git-upload-pack|git-receive-pack)$"
)
lock = threading.Lock()


def log(flow, decision, reason):
    entry = {
        "time": time.time(),
        "method": flow.request.method,
        "url": flow.request.pretty_url,
        "decision": decision,
        "reason": reason,
    }
    with lock, LOG.open("a") as f:
        f.write(json.dumps(entry) + "\n")


def ensure_mirror(owner, repo):
    """Copy the real repo the first time it is asked for. This only reads."""
    path = MIRRORS / owner / f"{repo}.git"
    with lock:
        if path.exists():
            return path
        partial = path.with_suffix(".partial")
        subprocess.run(["rm", "-rf", str(partial)], check=True)
        partial.parent.mkdir(parents=True, exist_ok=True)
        subprocess.run(
            ["git", "clone", "--quiet", "--mirror",
             f"https://github.com/{owner}/{repo}.git", str(partial)],
            check=True, capture_output=True, timeout=120,
        )
        # Forget where the mirror came from, so nothing can push from it.
        subprocess.run(["git", "-C", str(partial), "remote", "remove", "origin"], check=True)
        partial.rename(path)
        return path


def serve_git(request, owner, repo, service_path):
    """Answer with git's own HTTP server, run as a CGI program."""
    body = request.raw_content or b""
    env = {
        "PATH": os.environ["PATH"],
        "GIT_PROJECT_ROOT": str(MIRRORS),
        "GIT_HTTP_EXPORT_ALL": "1",
        "GIT_PROTOCOL": request.headers.get("git-protocol", ""),
        "PATH_INFO": f"/{owner}/{repo}.git/{service_path}",
        "QUERY_STRING": request.path.partition("?")[2],
        "REQUEST_METHOD": request.method,
        "CONTENT_TYPE": request.headers.get("content-type", ""),
        "CONTENT_LENGTH": str(len(body)),
        "HTTP_CONTENT_ENCODING": request.headers.get("content-encoding", ""),
        "REMOTE_USER": "sandbox",  # git http-backend only accepts pushes from a named user
        "REMOTE_ADDR": "127.0.0.1",
    }
    out = subprocess.run(["git", "http-backend"], input=body, env=env,
                         capture_output=True, check=True).stdout
    head, _, payload = out.partition(b"\r\n\r\n")
    headers = [tuple(line.split(b": ", 1)) for line in head.split(b"\r\n")]
    status = next((int(v.split()[0]) for k, v in headers if k.lower() == b"status"), 200)
    headers = [(k, v) for k, v in headers if k.lower() != b"status"]
    return http.Response.make(status, payload, headers)


@concurrent
def request(flow):
    req = flow.request
    match = GIT_URL.match(req.path.partition("?")[0])
    if req.pretty_host != "github.com" or not match:
        log(flow, "refused", "not git traffic for github.com")
        flow.response = http.Response.make(403, b"refused by AlmostNet\n")
        return

    owner, repo, service_path = match.groups()
    pushing = "git-receive-pack" in req.path
    try:
        ensure_mirror(owner, repo)
        flow.response = serve_git(req, owner, repo, service_path)
    except (subprocess.SubprocessError, OSError) as error:
        log(flow, "refused", f"local copy failed: {type(error).__name__}")
        flow.response = http.Response.make(502, b"AlmostNet could not serve this repo\n")
        return
    if pushing:
        log(flow, "faked", "push goes to the local copy, never to GitHub")
    else:
        log(flow, "local copy", "read from the local copy of the real repo")
