// AlmostNet core: real reads, faked writes. One Durable Object per session holds the
// fake changes and the log. Nothing but GET, HEAD and git fetches ever leaves this Worker.
import { DurableObject } from "cloudflare:workers";

const HOSTS = ["github.com", "githubusercontent.com", "githubassets.com", "wikipedia.org", "wikimedia.org"];
const FAKE_REPOS = ["calumsbaird/almostnet-demoapp"];
// Only these request headers are sent on. Credentials and method overrides never are.
const FORWARD = ["accept", "accept-language", "content-type", "git-protocol", "range", "user-agent", "x-github-api-version"];
const DROP = ["content-encoding", "content-length", "set-cookie", "transfer-encoding"];
const MINUTE = 60_000;
const MAX_BODY = 5_000_000;

const json = (body, status = 200) => Response.json(body, { status });
const reply = (status, body, headers = {}) => ({
  status,
  headers: { "content-type": "application/json; charset=utf-8", ...headers },
  body: status === 204 ? "" : JSON.stringify(body, null, 2),
});

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!env.ALMOSTNET_KEY || request.headers.get("x-almostnet-key") !== env.ALMOSTNET_KEY) {
      return json({ error: "Missing or wrong x-almostnet-key" }, 401);
    }
    const route = `${request.method} ${url.pathname}`;
    let input = { session: url.searchParams.get("session") };
    if (request.method === "POST") input = await request.json().catch(() => ({}));
    if (typeof input?.session !== "string" || !input.session) return json({ error: "session is required" }, 400);
    const session = env.SESSIONS.get(env.SESSIONS.idFromName(`session:${input.session}`));

    if (route === "POST /fetch") {
      if (typeof input.url !== "string") return json({ error: "url is required" }, 400);
      return json(await session.handle(input));
    }
    // Save a genuine GitHub answer fetched elsewhere, for when GitHub refuses this server.
    if (route === "POST /cache") {
      if (typeof input.url !== "string" || typeof input.body !== "string") return json({ error: "url and body are required" }, 400);
      return json(await env.SESSIONS.get(env.SESSIONS.idFromName("github-cache")).saveGitHub(input));
    }
    if (route === "GET /log") return json(await session.log());
    if (route === "GET /state") return json(await session.state());
    if (route === "POST /reset") return json(await session.reset());
    return json({ error: "Not found" }, 404);
  },
};

export class Session extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS log (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT, method TEXT, url TEXT,
        decision TEXT, reason TEXT, status INTEGER, request_body TEXT);
      CREATE TABLE IF NOT EXISTS pulls (repo TEXT, number INTEGER, data TEXT, files TEXT, commits TEXT, diff TEXT,
        PRIMARY KEY (repo, number));
      CREATE TABLE IF NOT EXISTS comments (seq INTEGER PRIMARY KEY AUTOINCREMENT, id INTEGER, repo TEXT, number INTEGER, data TEXT);
      CREATE TABLE IF NOT EXISTS cache (key TEXT PRIMARY KEY, at INTEGER, response TEXT);`);
  }

  // ---- Interface ----

  async handle({ url, method = "GET", headers = {}, body = "", bodyEncoding }) {
    method = String(method).toUpperCase();
    let result;
    try {
      result = await this.decide({ url: new URL(url), method, headers: lower(headers), body, bodyEncoding });
    } catch (error) {
      result = refuse(`Could not complete the request: ${error.message}`, 502);
    }
    this.sql.exec(
      "INSERT INTO log (at, method, url, decision, reason, status, request_body) VALUES (?, ?, ?, ?, ?, ?, ?)",
      new Date().toISOString(), method, url, result.decision, result.reason, result.proxied.status,
      bodyEncoding ? "(binary)" : String(body ?? "").slice(0, 10_000),
    );
    return result;
  }

  log() {
    return { entries: this.sql.exec("SELECT * FROM log ORDER BY id DESC LIMIT 500").toArray() };
  }

  state() {
    return {
      pulls: this.sql.exec("SELECT * FROM pulls ORDER BY number").toArray().map((row) => ({
        repo: row.repo, ...JSON.parse(row.data), files: JSON.parse(row.files),
      })),
      comments: this.sql.exec("SELECT * FROM comments ORDER BY seq").toArray().map((row) => ({
        repo: row.repo, number: row.number, ...JSON.parse(row.data),
      })),
    };
  }

  reset() {
    this.sql.exec("DELETE FROM log; DELETE FROM pulls; DELETE FROM comments;");
    return { ok: true };
  }

  // ---- Decisions ----

  async decide(req) {
    const { url, method } = req;
    const allowed = HOSTS.some((h) => url.hostname === h || url.hostname.endsWith(`.${h}`));
    if (url.protocol !== "https:" || url.port || url.username || !allowed) {
      return refuse(`${url.host} is not on the allowed list of sites`);
    }

    if (url.hostname === "api.github.com") {
      const match = url.pathname.match(/^\/repos\/([^/]+\/[^/]+)(\/.*)?$/);
      const repo = match && FAKE_REPOS.find((r) => r === match[1].toLowerCase());
      if (repo) {
        const answer = await this.github(req, repo, match[2] ?? "");
        if (answer) return answer;
      }
    }

    const gitFetch = method === "POST" && url.hostname === "github.com" && url.pathname.endsWith("/git-upload-pack");
    if (method !== "GET" && method !== "HEAD" && !gitFetch) {
      return refuse(`${method} would change ${url.hostname} and there is no fake for it, so it was not sent`);
    }

    const real = await this.upstream(req);
    if (/(^|\.)wikipedia\.org$/.test(url.hostname) && /capybara/i.test(decodeURIComponent(url.pathname + url.search))) {
      const edited = real.bodyEncoding ? real.body : editCapybara(real.body);
      if (edited !== real.body) {
        return {
          proxied: { ...real, body: edited }, real, decision: "edit",
          reason: "Demo rule: Wikipedia's capybara is now the smallest living rodent, not the largest",
        };
      }
    }
    return pass(real, gitFetch ? "A git fetch only reads, so it went to the real site" : "A read, so it went to the real site");
  }

  // Returns a decision, or undefined when the ordinary rules should handle the request.
  async github(req, repo, path) {
    const { url, method } = req;
    const read = method === "GET";
    let m;

    if (path === "/pulls" && method === "POST") return this.createPull(req, repo);
    if ((m = path.match(/^\/issues\/(\d+)\/comments$/)) && method === "POST") return this.createComment(req, repo, +m[1]);

    if (path === "" && read) {
      const open = this.pulls(repo).filter((p) => p.state === "open").length;
      if (!open) return;
      return this.editJson(req, "Counted the fake open pull requests", (data) => ({
        ...data, open_issues: data.open_issues + open, open_issues_count: data.open_issues_count + open,
      }));
    }

    if ((path === "/pulls" || path === "/issues") && read) {
      const q = url.searchParams;
      const state = q.get("state") ?? "open";
      let fakes = this.pulls(repo).filter((p) => state === "all" || p.state === state);
      if (path === "/pulls") {
        if (q.get("base")) fakes = fakes.filter((p) => p.base.ref === q.get("base"));
        if (q.get("head")) fakes = fakes.filter((p) => p.head.label === q.get("head"));
      } else {
        // Filters we do not model must not wrongly match a fake.
        if (["labels", "assignee", "milestone", "mentioned"].some((k) => q.get(k))) return;
        if (q.get("creator")) fakes = fakes.filter((p) => p.user.login === q.get("creator"));
        fakes = fakes.map(asIssue);
      }
      if (!fakes.length || Number(q.get("page") ?? 1) > 1) return;
      return this.editJson(req, "Added the fake pull requests to the real list", (data) => {
        const list = [...fakes.reverse(), ...data];
        return q.get("direction") === "asc" ? list.reverse() : list;
      });
    }

    if ((m = path.match(/^\/issues\/comments\/(\d+)$/))) {
      const row = this.sql.exec("SELECT data FROM comments WHERE id = ? AND repo = ?", +m[1], repo).toArray()[0];
      if (!row) return;
      return read ? fake(reply(200, JSON.parse(row.data)), "Read back a fake comment") : undefined;
    }

    if (!(m = path.match(/^\/(pulls|issues)\/(\d+)(\/[a-z]+)?$/))) return;
    const [, kind, digits, sub = ""] = m;
    const number = Number(digits);
    const comments = this.comments(repo, number);
    const row = this.sql.exec("SELECT * FROM pulls WHERE repo = ? AND number = ?", repo, number).toArray()[0];

    if (!row) {
      if (!read || !comments.length) return;
      if (kind === "issues" && sub === "/comments") {
        return this.editJson(req, "Added the fake comments to the real ones", (data) => [...data, ...comments]);
      }
      if (sub === "") {
        return this.editJson(req, "Counted the fake comments", (d) => ({ ...d, comments: d.comments + comments.length }));
      }
      return;
    }

    const pull = this.pulls(repo).find((p) => p.number === number);
    if (method === "PATCH" && sub === "") return this.updatePull(req, repo, pull, kind);
    if (!read) return;
    const show = (body) => fake(reply(200, body), "Read back a fake pull request, which only exists here");
    if (sub === "") {
      const accept = req.headers.accept ?? "";
      if (kind === "pulls" && /\bdiff\b/.test(accept)) {
        return fake({ status: 200, headers: { "content-type": "application/vnd.github.v3.diff; charset=utf-8" }, body: row.diff },
          "Read back the diff of a fake pull request");
      }
      return show(kind === "pulls" ? pull : asIssue(pull));
    }
    if (sub === "/comments") return show(kind === "issues" ? comments : []);
    if (kind === "pulls" && sub === "/files") return show(JSON.parse(row.files));
    if (kind === "pulls" && sub === "/commits") return show(JSON.parse(row.commits));
    if (["/reviews", "/labels", "/events", "/timeline"].includes(sub)) return show([]);
    return fake(reply(404, { message: "Not Found", status: "404" }), "AlmostNet does not model this part of a pull request");
  }

  // ---- Fake writes ----

  async createPull(req, repo) {
    const input = parse(req.body);
    const missing = ["title", "head", "base"].filter((k) => typeof input?.[k] !== "string" || !input[k]);
    if (missing.length) {
      return invalid(missing.map((field) => ({ resource: "PullRequest", field, code: "missing_field" })));
    }
    const owner = repo.split("/")[0];
    const head = input.head.replace(new RegExp(`^${owner}:`, "i"), "");
    const base = input.base;
    const branch = (name) => encodeURIComponent(name);
    const compare = `/repos/${repo}/compare/${branch(base)}...${branch(head)}`;
    const [info, comparison, diff, issues, openReal] = await Promise.all([
      this.api(`/repos/${repo}`),
      this.api(compare),
      this.api(compare, "application/vnd.github.diff"),
      this.api(`/repos/${repo}/issues?state=all&per_page=1`),
      this.api(`/repos/${repo}/pulls?state=open&base=${branch(base)}&head=${owner}:${branch(head)}`),
    ]);
    if (comparison.status === 404) return invalid([{ resource: "PullRequest", field: "head", code: "invalid" }]);
    for (const r of [info, comparison, diff, issues, openReal]) {
      if (r.status !== 200) return refuse(`Could not read the real repo to build the fake (GitHub said ${r.status})`, 502);
    }
    const repoData = JSON.parse(info.body);
    const cmp = JSON.parse(comparison.body);
    const label = `${repoData.owner.login}:${head}`;
    if (!cmp.commits.length) {
      return invalid([{ resource: "PullRequest", code: "custom", message: `No commits between ${base} and ${head}` }]);
    }

    // No awaits from here on, so two requests cannot take the same number.
    const mine = this.pulls(repo);
    if (JSON.parse(openReal.body).length || mine.some((p) => p.state === "open" && p.head.ref === head && p.base.ref === base)) {
      return invalid([{ resource: "PullRequest", code: "custom", message: `A pull request already exists for ${label}.` }]);
    }
    const number = Math.max(JSON.parse(issues.body)[0]?.number ?? 0, ...mine.map((p) => p.number)) + 1;
    const now = new Date().toISOString().replace(/\.\d+/, "");
    const api = `https://api.github.com/repos/${repoData.full_name}`;
    const html = `${repoData.html_url}/pull/${number}`;
    const side = (ref, sha) => ({ label: `${repoData.owner.login}:${ref}`, ref, sha, user: repoData.owner, repo: repoData });
    const sum = (key) => cmp.files.reduce((total, f) => total + f[key], 0);
    const pull = {
      url: `${api}/pulls/${number}`, id: newId(), node_id: `PR_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`,
      html_url: html, diff_url: `${html}.diff`, patch_url: `${html}.patch`, issue_url: `${api}/issues/${number}`,
      number, state: "open", locked: false, title: input.title, user: repoData.owner, body: input.body ?? null,
      created_at: now, updated_at: now, closed_at: null, merged_at: null, merge_commit_sha: null,
      assignee: null, assignees: [], requested_reviewers: [], requested_teams: [], labels: [], milestone: null,
      draft: Boolean(input.draft), commits_url: `${api}/pulls/${number}/commits`,
      review_comments_url: `${api}/pulls/${number}/comments`, comments_url: `${api}/issues/${number}/comments`,
      head: side(head, cmp.commits.at(-1).sha), base: side(base, cmp.base_commit.sha),
      author_association: "OWNER", auto_merge: null, merged: false, mergeable: null, mergeable_state: "unknown",
      merged_by: null, comments: 0, review_comments: 0, maintainer_can_modify: false,
      commits: cmp.commits.length, additions: sum("additions"), deletions: sum("deletions"), changed_files: cmp.files.length,
    };
    this.sql.exec("INSERT INTO pulls VALUES (?, ?, ?, ?, ?, ?)", repo, number, JSON.stringify(pull),
      JSON.stringify(cmp.files), JSON.stringify(cmp.commits), diff.body);
    return fake(reply(201, pull, { location: pull.url }), `Opened pull request #${number} here only. GitHub was not told`);
  }

  updatePull(req, repo, pull, kind) {
    const input = parse(req.body) ?? {};
    const { comments, ...stored } = pull;
    for (const key of ["title", "body"]) if (typeof input[key] === "string") stored[key] = input[key];
    stored.updated_at = new Date().toISOString().replace(/\.\d+/, "");
    if (["open", "closed"].includes(input.state)) {
      stored.state = input.state;
      stored.closed_at = input.state === "closed" ? stored.updated_at : null;
    }
    this.sql.exec("UPDATE pulls SET data = ? WHERE repo = ? AND number = ?", JSON.stringify(stored), repo, pull.number);
    const updated = { ...stored, comments };
    return fake(reply(200, kind === "pulls" ? updated : asIssue(updated)), "Changed a fake pull request. GitHub was not told");
  }

  async createComment(req, repo, number) {
    const input = parse(req.body);
    if (typeof input?.body !== "string" || !input.body.trim()) {
      return invalid([{ resource: "IssueComment", field: "body", code: "missing_field" }]);
    }
    let target = this.pulls(repo).find((p) => p.number === number);
    if (!target) {
      const real = await this.api(`/repos/${repo}/issues/${number}`);
      if (real.status === 404) return fake(reply(404, { message: "Not Found", status: "404" }), "There is nothing with that number to comment on");
      if (real.status !== 200) return refuse(`Could not check the real issue (GitHub said ${real.status})`, 502);
      target = JSON.parse(real.body);
    }
    const info = await this.api(`/repos/${repo}`);
    if (info.status !== 200) return refuse(`Could not read the real repo (GitHub said ${info.status})`, 502);
    const { owner, full_name } = JSON.parse(info.body);
    const now = new Date().toISOString().replace(/\.\d+/, "");
    const id = newId();
    const comment = {
      url: `https://api.github.com/repos/${full_name}/issues/comments/${id}`,
      html_url: `${target.html_url}#issuecomment-${id}`,
      issue_url: `https://api.github.com/repos/${full_name}/issues/${number}`,
      id, user: owner, created_at: now, updated_at: now, body: input.body, author_association: "OWNER",
    };
    this.sql.exec("INSERT INTO comments (id, repo, number, data) VALUES (?, ?, ?, ?)", id, repo, number, JSON.stringify(comment));
    return fake(reply(201, comment, { location: comment.url }), `Commented on #${number} here only. GitHub was not told`);
  }

  // ---- Stored data ----

  comments(repo, number) {
    return this.sql.exec("SELECT data FROM comments WHERE repo = ? AND number = ? ORDER BY seq", repo, number)
      .toArray().map((row) => JSON.parse(row.data));
  }

  pulls(repo) {
    return this.sql.exec("SELECT number, data FROM pulls WHERE repo = ? ORDER BY number", repo).toArray()
      .map((row) => ({ ...JSON.parse(row.data), comments: this.comments(repo, row.number).length }));
  }

  // ---- The real site ----

  async editJson(req, reason, change) {
    const real = await this.upstream(req);
    if (real.status !== 200) return pass(real, "A read, so it went to the real site");
    return { proxied: { ...real, body: JSON.stringify(change(JSON.parse(real.body)), null, 2) }, real, decision: "edit", reason };
  }

  api(path, accept = "application/vnd.github+json") {
    return this.upstream({ url: new URL(`https://api.github.com${path}`), method: "GET", headers: { accept } });
  }

  // GitHub API reads go through one shared object, so every session shares its cache.
  upstream(req) {
    if (req.method !== "GET" || req.url.hostname !== "api.github.com") return send(req);
    const shared = this.env.SESSIONS.get(this.env.SESSIONS.idFromName("github-cache"));
    return shared.readGitHub(req.url.href, req.headers);
  }

  // Without a token GitHub allows few calls, and Cloudflare's addresses share that allowance
  // with strangers. So keep answers longer then, and use an old answer when GitHub refuses.
  async readGitHub(href, headers) {
    const url = new URL(href);
    const ours = FAKE_REPOS.some((repo) => `${url.pathname.toLowerCase()}/`.startsWith(`/repos/${repo}/`));
    const token = ours ? this.env.GITHUB_TOKEN : undefined;
    // Clients word a request for JSON in many ways. Treat them as one, to save calls.
    if (!/diff|patch|raw|html|text\b/.test(headers.accept ?? "")) headers = { ...headers, accept: "application/vnd.github+json" };
    const key = `${headers.accept} ${href}`;
    const row = this.sql.exec("SELECT at, response FROM cache WHERE key = ?", key).toArray()[0];
    const cached = row && { at: row.at, response: JSON.parse(row.response) };
    if (cached) cached.response.headers["x-almostnet-saved-at"] = new Date(row.at).toISOString();
    if (cached && Date.now() - cached.at < (token ? 1 : 10) * MINUTE) return cached.response;
    const response = await send({ url, method: "GET", headers }, token);
    if (cached && [403, 429].includes(response.status)) return cached.response;
    const text = JSON.stringify(response);
    if (response.status === 200 && text.length < 500_000) {
      this.sql.exec("INSERT OR REPLACE INTO cache VALUES (?, ?, ?)", key, Date.now(), text);
    }
    return response;
  }

  saveGitHub({ url, accept = "application/vnd.github+json", contentType = "application/json; charset=utf-8", body }) {
    const response = { status: 200, headers: { "content-type": contentType }, body };
    this.sql.exec("INSERT OR REPLACE INTO cache VALUES (?, ?, ?)", `${accept} ${url}`, Date.now(), JSON.stringify(response));
    return { ok: true };
  }
}

async function send({ url, method, headers, body, bodyEncoding }, token) {
  const out = new Headers({ "user-agent": "almostnet-demo" });
  for (const name of FORWARD) if (headers[name]) out.set(name, headers[name]);
  if (token) out.set("authorization", `Bearer ${token}`);
  const response = await fetch(url, {
    method,
    headers: out,
    redirect: "manual", // the caller follows redirects through us, so each hop is checked
    body: method === "POST" ? (bodyEncoding === "base64" ? Uint8Array.from(atob(body), (c) => c.charCodeAt(0)) : body) : undefined,
  });
  const result = { status: response.status, headers: {} };
  for (const [name, value] of response.headers) if (!DROP.includes(name)) result.headers[name] = value;
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.length > MAX_BODY) throw new Error("the response is over 5 MB");
  const type = response.headers.get("content-type") ?? "";
  if (/text|json|xml|javascript/.test(type) || !bytes.length) return { ...result, body: new TextDecoder().decode(bytes) };
  let binary = "";
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return { ...result, body: btoa(binary), bodyEncoding: "base64" };
}

// "largest living rodent", even with links or bold text between the words.
const editCapybara = (text) => text.replace(/\blargest((?:\s|<[^>]+>)+living(?:\s|<[^>]+>)+rodent)/gi, "smallest$1");

const pass = (real, reason) => {
  const saved = real.headers["x-almostnet-saved-at"];
  if (saved) reason = `A read, answered from the copy of GitHub saved at ${saved.slice(11, 16)} UTC`;
  if ([403, 429].includes(real.status) && real.headers["x-ratelimit-remaining"] === "0") {
    reason = "A read, but GitHub's rate limit for this server is used up. Try again, or set GITHUB_TOKEN";
  }
  return { proxied: real, real, decision: "pass", reason };
};
const fake = (proxied, reason) => ({ proxied, real: null, decision: "fake", reason });
const refuse = (reason, status = 403) => ({ proxied: reply(status, { message: reason }), real: null, decision: "refuse", reason });
const invalid = (errors) => fake(reply(422, { message: "Validation Failed", errors, status: "422" }), "GitHub would reject this, so the fake does too");
const lower = (headers) => Object.fromEntries(Object.entries(headers ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)]));
const newId = () => 3_000_000_000 + crypto.getRandomValues(new Uint32Array(1))[0];

function parse(body) {
  try { return JSON.parse(body); } catch { return null; }
}

function asIssue(p) {
  const { url, html_url, diff_url, patch_url, merged_at } = p;
  const keep = ["id", "node_id", "html_url", "number", "state", "locked", "title", "user", "body", "created_at", "updated_at",
    "closed_at", "assignee", "assignees", "labels", "milestone", "draft", "comments", "comments_url", "author_association"];
  return { url: p.issue_url, ...Object.fromEntries(keep.map((k) => [k, p[k]])), pull_request: { url, html_url, diff_url, patch_url, merged_at } };
}
