#!/usr/bin/env bash
# Proves that clone, push and fetch work through proxy.py while real GitHub stays unchanged.
# Usage: ./test.sh [owner/repo]     Needs git and mitmproxy (pip install mitmproxy).
set -euo pipefail
repo=${1:-calumsbaird/almostnet-demoapp}
url=https://github.com/$repo.git
port=${PORT:-8899}
here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
trap 'kill "${proxy_pid:-}" 2>/dev/null || true; rm -rf "$work"' EXIT

real_refs() { git ls-remote "$url"; }

# git as the sandbox sees it: a clean environment whose only way out is the proxy.
sandbox_git() {
  env -i PATH="$PATH" HOME="$work/home" GIT_TERMINAL_PROMPT=0 \
    HTTPS_PROXY="http://127.0.0.1:$port" GIT_SSL_CAINFO="$work/ca/mitmproxy-ca-cert.pem" \
    git -c user.name=Sandbox -c user.email=sandbox@example.com "$@"
}

mkdir -p "$work/home" "$work/data"
real_refs > "$work/before"

ALMOSTNET_DATA="$work/data" mitmdump -q --listen-host 127.0.0.1 -p "$port" \
  --set confdir="$work/ca" --set connection_strategy=lazy -s "$here/proxy.py" &
proxy_pid=$!
for _ in $(seq 50); do
  [ -f "$work/ca/mitmproxy-ca-cert.pem" ] && (: > "/dev/tcp/127.0.0.1/$port") 2>/dev/null && break
  sleep 0.2
done

echo "1. Clone $url through the proxy"
sandbox_git clone --quiet "$url" "$work/a"
real_head=$(git ls-remote "$url" HEAD | cut -f1)
[ "$(git -C "$work/a" rev-parse HEAD)" = "$real_head" ]
echo "   ok: same HEAD as real GitHub ($real_head)"

echo "2. Commit and push, to the default branch and to a new one"
echo "never on GitHub" > "$work/a/almostnet-test.txt"
sandbox_git -C "$work/a" add .
sandbox_git -C "$work/a" commit --quiet -m "AlmostNet test commit"
sha=$(git -C "$work/a" rev-parse HEAD)
sandbox_git -C "$work/a" push origin HEAD HEAD:refs/heads/almostnet-test

echo "3. A second clone and a fetch both show the commit"
sandbox_git clone --quiet "$url" "$work/b"
[ "$(git -C "$work/b" rev-parse HEAD)" = "$sha" ]
sandbox_git -C "$work/a" fetch --quiet origin
[ "$(git -C "$work/a" rev-parse origin/almostnet-test)" = "$sha" ]
echo "   ok: $sha"

echo "4. Real GitHub is unchanged"
real_refs > "$work/after"
diff "$work/before" "$work/after"
! grep -q "$sha" "$work/after"
echo "   ok: refs identical before and after, and the commit is not there"

echo "Proxy log:"
cat "$work/data/requests.jsonl"
