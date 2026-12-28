# AlmostNet sandbox terminal

Two real shells side by side, each in its own Cloudflare container with no internet access except our handler.
What you type on the left goes through the AlmostNet core. The same keystrokes run on the right against the real sites, except that writes are never sent.

- `worker.js`: signed links, container lifecycle, and the outbound handler that catches all HTTP and HTTPS
- `shell.py`: runs inside the stock `python:3.12` image and serves bash over a WebSocket
- `page.html`: the two terminals (xterm.js)

GitHub and Wikipedia requests go to the core (`CORE` binding). For other sites, reads pass through and writes are refused.

## Embedding

Bind the `Embed` entrypoint (`{ "binding": "SANDBOX", "service": "almostnet-sandbox", "entrypoint": "Embed" }`) and call
`await env.SANDBOX.url(sessionId, hours)` on the server. Use the result as an iframe `src`. Only do this for visitors who have passed an access check, because the link opens a shell.

These links hide the terminal's own buttons and log. To run a command from the page at `https://almostnet.csbaird.com`, post `{ type: "run", command: "..." }` to the iframe. It waits until both shells are ready. Messages from other origins are ignored.

## Deployment

It was deployed through the Cloudflare API, not Wrangler. `shell.py` and `page.html` are uploaded as the modules `shell.py.js` and `page.html.js`, each `export default "<file contents>"`.
Bindings: `SHELL` (Durable Object `Shell`, with a container), `CORE` (service `almostnet-core`), and the secrets `CORE_KEY` and `TOKEN_SECRET`, plus `ORIGIN`.

## Checked on 2026-12-28

From the left shell, `curl`, Python `urllib` and `requests`, `pip` and `git clone` all went through the handler. Ports 22, 53 and 8443, raw UDP, and non-TLS traffic on 443 got nothing back.
DNS answers are made up locally, so lookups do not leave the container.

Limits: a GET is really sent, so a site that changes something on a GET would still be changed. Shells stop after 2 idle minutes or 1 hour.
