# AlmostNet core

A Cloudflare Worker that decides what happens to each request: real reads go through, writes never leave.
Each session has its own Durable Object holding its fake changes and its log.

Every call needs the header `x-almostnet-key`, matching the `ALMOSTNET_KEY` secret.

| Call | What it does |
| --- | --- |
| `POST /fetch` `{session, url, method, headers, body}` | Returns `{proxied, real, decision, reason}`. `decision` is `pass`, `edit`, `fake` or `refuse`. `real` is null when the request was faked or refused. |
| `GET /log?session=` | `{entries}`, newest first |
| `GET /state?session=` | `{pulls, comments}`, the fake changes |
| `POST /reset` `{session}` | Clears that session |
| `POST /cache` `{session, url, accept, contentType, body}` | Saves a genuine GitHub answer for when GitHub refuses this server |

Responses are `{status, headers, body}`. Binary bodies are base64 with `bodyEncoding: "base64"`, which requests can use too.
Redirects are returned, not followed.

## What it fakes

- Pull requests on `calumsbaird/almostnet-demoapp`: create, list, view, edit, close, files, commits, diff.
- Comments on pull requests and issues there.
- Wikipedia's capybara article calls it the smallest living rodent.

Any other write is refused, including merging, GraphQL and `git push`. GitHub's web pages pass through unedited.

## GitHub's rate limit

Without a token, GitHub counts calls per address, and Cloudflare's addresses are shared. Answers are therefore kept for ten
minutes, and an old one is used if GitHub refuses. Set the secret `GITHUB_TOKEN` (public read access is enough) to avoid this.
It is only sent on reads of the demo repo. With it, answers are kept for one minute.

## Deploy

    npx wrangler secret put ALMOSTNET_KEY
    npx wrangler deploy
