# browser

Two live browsers in one web page. The left one's traffic is checked request by
request, so simulated pull requests appear on real github.com pages and writes
never leave. The right one is untouched.

- `src/github.js` decides what happens to each request and edits GitHub's pages.
- `src/intercept.js` pauses every request in a Chrome browser over the DevTools protocol.
- `src/worker.js` runs both browsers on Cloudflare Browser Run and returns Live View links to embed. Its endpoints are listed at the top of the file.
- `src/template.html` is a real signed-out pull request page with its details replaced by placeholders, made by `make-template.py`. If GitHub retires the scripts it links to, save a fresh page and make it again.

Pull requests are kept in the `almostnet-core` Worker, so the terminal and the browser share them.

## Test

`node test/local.mjs shots` drives a local Chrome against real GitHub pages, without signing in, and saves screenshots.

## Deploy

Bundle `src/worker.js` as an ES module and upload it with these bindings: `BROWSER` (Browser Run), `PAIRS` (Durable Object class `Pair`), `CORE` (service `almostnet-core`), `ALMOSTNET_KEY` (secret, same value as core) and `TEMPLATE_URL` (raw GitHub link to `src/template.html` at a fixed commit).

## Limits

- Only GitHub and Wikipedia load. The one Wikipedia edit is the same as in `core`: the capybara becomes the smallest living rodent.
- Wikipedia's donation banner is hidden in both browsers, with the cookie it sets when a reader closes it.
- The new pull request form and the comment box are ours. GitHub only shows its own to signed-in people.
- If the interception connection drops, the left browser is closed.
- Simulated pull requests have no checks, reviews or merge box.
