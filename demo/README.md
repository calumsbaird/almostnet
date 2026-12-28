# AlmostNet demo page

Two pages with one action bar: side-by-side terminals and side-by-side browsers, through AlmostNet on the left and on the real internet on the right. Below them is a log of what was passed, edited, faked or refused, and the saved changes. `/docs` has the architecture diagrams.

- `public/` is the static page.
- `worker.js` serves the page and forwards `/api/*` to the proxy, so the proxy key never reaches the browser.

Bindings: `ASSETS` (with `run_worker_first`), `DEMO_KEY` (open the page once with `/?k=<key>`), `PROXY` (service binding), `PROXY_KEY`, `SANDBOX` (service binding to the terminal Worker, entrypoint `Embed`) and `BROWSER` (service binding to the browser Worker).
