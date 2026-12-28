# AlmostNet demo page

A side-by-side view of the same request through AlmostNet (left) and on the real internet (right), with a log of what was passed, edited, faked or refused.

- `public/` is the static page. `shell.js` understands `curl`, optionally piped into `grep`, `head`, `sed s///` or simple `jq` paths.
- `worker.js` serves the page and forwards `/api/*` to the proxy, so the proxy key never reaches the browser.

Bindings: `ASSETS` (with `run_worker_first`), `DEMO_KEY` (open the page once with `/?k=<key>`), `PROXY` (service binding) `PROXY_KEY`, `SANDBOX` (service binding to the terminal Worker, entrypoint `Embed`) and `BROWSER` (service binding to the browser Worker).
