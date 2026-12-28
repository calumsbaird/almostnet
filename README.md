# AlmostNet

Almost the real internet: an agent can read real websites, but its changes never reach them.

AlmostNet sits between a sandbox and the internet. Reads go to the real site. A change, such as opening a pull request, is
saved in a private copy instead, and shows up whenever the sandbox reads that site again. The aim is to let people test what
an AI agent would do on real sites, without it affecting anyone.

The demo has two pages, each showing the same action through AlmostNet and on the real internet:

- **Browsers:** a fake pull request appears on GitHub's own pages on the left, and does not exist on the right.
- **Terminals:** `curl` returns an edited Wikipedia article on the left, and the real one on the right.

## How it works

Each request gets one of four decisions, and every decision is logged with its reason.

```mermaid
flowchart LR
  A[Request] --> B{What is it?}
  B -->|a read| C[Pass<br>real page]
  B -->|a read of something<br>changed here| D[Edit<br>real page plus fake changes]
  B -->|a change we can copy| E[Fake<br>saved here, nothing sent]
  B -->|any other change| F[Refuse<br>nothing sent]
```

The parts run as four Cloudflare Workers:

```mermaid
flowchart LR
  You[Your browser] --> Demo[demo<br>the web page]
  Demo --> Sandbox[sandbox<br>two terminals]
  Demo --> Browser[browser<br>two live browsers]
  Demo --> Core
  Sandbox --> Core[core<br>decides, fakes and logs]
  Browser --> Core
  Core -->|reads only| Real[Real sites]
  Sandbox -->|reads only| Real
  Browser --> Real
```

| Folder | What it does |
| --- | --- |
| [`core/`](core/) | Decides on each request, and stores each session's fake changes and log |
| [`demo/`](demo/) | The web page |
| [`sandbox/`](sandbox/) | Two shells in containers whose only way out is our handler |
| [`browser/`](browser/) | Two live browsers, with the left one's requests checked and GitHub's pages edited |
| [`experiments/git/`](experiments/git/) | A test showing that `git clone` and `git push` can be proxied to a local copy |

## Try it

The hosted demo needs a private link, because it opens a shell. The core runs on your own machine with Node.js 22 or later:

```sh
cd core
echo 'ALMOSTNET_KEY=dev' > .dev.vars
npx wrangler dev --port 8787
```

In another terminal, open a fake pull request, then list the pull requests:

```sh
ask() { curl -s localhost:8787/fetch -H 'x-almostnet-key: dev' -d "$1"; echo; }

ask '{"session":"me","method":"POST","url":"https://api.github.com/repos/calumsbaird/almostnet-demoapp/pulls","body":"{\"title\":\"Hello\",\"head\":\"claude/project-thread-wwchbw\",\"base\":\"master\"}"}'
ask '{"session":"me","url":"https://api.github.com/repos/calumsbaird/almostnet-demoapp/pulls"}'
```

In the second reply, `proxied` contains the pull request and `real` does not. The full demo also needs a Cloudflare account
with Containers and Browser Run. Each folder's README lists the settings it needs.

## Limits

This is an early prototype.

- **Few sites:** only GitHub pull requests and comments on [one test repo](https://github.com/calumsbaird/almostnet-demoapp) are faked, plus one edit to Wikipedia's capybara article.
- **Unknown changes are refused**, which an agent could notice. That includes merging, GitHub's GraphQL API and, in the demo, `git push`.
- **Reads are really sent.** A site that changes something when it is merely read would still be changed.
- **The right-hand browser is an ordinary one.** It is signed out of GitHub, but nothing filters what you do in it.
- **No simulated people:** nobody replies to a fake pull request.
- **GitHub's rate limit:** without a token, some answers come from a saved copy and others can fail.
- **Testing is mostly by hand.** There is no automated test suite.

Built with Claude Code.
