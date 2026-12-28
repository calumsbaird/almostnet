# Can git be proxied?

Yes, over HTTPS. `test.sh` runs ordinary `git` against a normal `https://github.com/...` address
with `proxy.py` in between, and checks that:

1. a clone has the same HEAD as real GitHub
2. a push succeeds, to the default branch and to a new one
3. a second clone and a later fetch both show the pushed commit
4. real GitHub's branches are identical before and after

```
pip install mitmproxy
./test.sh calumsbaird/almostnet-demoapp
```

## How it works

Git over HTTPS uses three URLs per repo. The proxy copies the real repo into a local bare mirror the
first time it is asked for, then answers all three from that mirror with `git http-backend`. It has no
code path that forwards a client request, so a push cannot reach GitHub.

## Limits of this test

- **SSH addresses** (`git@github.com:...`) are not covered. Block port 22, or rewrite them to HTTPS
  with git's `insteadOf` setting.
- **Any push is accepted**, without a login. Real GitHub asks for one and rejects people without write access.
- **The mirror is copied once.** Commits made on real GitHub afterwards do not appear.
- **Git LFS** and GitHub's web pages and API are not handled; they get a 403.
