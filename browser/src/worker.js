// Runs the two browsers on Cloudflare Browser Run and hands out Live View links to embed.
//   POST /start {session, url, width, height}  -> {left, right, minutes}
//   POST /open  {session, url}  -> sends both browsers to url
//   GET  /log?session=          -> what was done with each request from the left browser
//   POST /stop  {session}
//   GET  /?key=&session=        -> a plain page with both browsers
// Every call needs the header x-almostnet-key.
import { DurableObject } from 'cloudflare:workers';
import { Cdp, intercept } from './intercept.js';
import { newState, addPull } from './github.js';

const MINUTES = 30;
const HOSTS = ['github.com', '*.github.com', '*.githubassets.com', '*.githubusercontent.com', '*.wikipedia.org', '*.wikimedia.org'];
const DEFAULT_URL = 'https://github.com/calumsbaird/almostnet-demoapp/pulls';
// Optional page size in pixels, so the page fills the pane it is shown in.
// Live View draws it at full size: use the iframe's width less 32 and height less 109.
const size = ({ width, height }) => (+width >= 320 && +width <= 1920 && +height >= 240 && +height <= 1200 ? { width: Math.round(+width), height: Math.round(+height) } : undefined);
const json = (value, status = 200) => Response.json(value, { status });

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const key = request.headers.get('x-almostnet-key') || url.searchParams.get('key');
    if (!env.ALMOSTNET_KEY || key !== env.ALMOSTNET_KEY) return json({ error: 'Missing or wrong key' }, 401);
    const input = request.method === 'POST' ? await request.json().catch(() => ({})) : Object.fromEntries(url.searchParams);
    if (typeof input.session !== 'string' || !input.session) return json({ error: 'session is required' }, 400);
    if (input.url && !/^https:\/\/(github\.com|en\.wikipedia\.org)\//.test(input.url)) return json({ error: 'url must be on https://github.com/ or https://en.wikipedia.org/' }, 400);
    const pair = env.PAIRS.get(env.PAIRS.idFromName(input.session));
    try {
      switch (`${request.method} ${url.pathname}`) {
        case 'POST /start': return json(await pair.start(input.session, input.url || DEFAULT_URL, size(input)));
        case 'POST /open': return json(await pair.open(input.url || DEFAULT_URL));
        case 'POST /stop': return json(await pair.stop());
        case 'GET /log': return json(await pair.log());
        case 'GET /': if (!size(input)) return new Response(measure, { headers: { 'content-type': 'text/html; charset=utf-8', 'referrer-policy': 'no-referrer' } });
          return new Response(page(await pair.start(input.session, input.url || DEFAULT_URL, size(input))), { headers: { 'content-type': 'text/html; charset=utf-8', 'referrer-policy': 'no-referrer' } });
        default: return json({ error: 'Not found' }, 404);
      }
    } catch (error) {
      return json({ error: error.message }, 502);
    }
  },
};

// Finds how big each pane is, less Live View's own margins and toolbar, then loads the page at that size.
const measure = `<!doctype html><script>const u=new URL(location);u.searchParams.set('width',Math.min(1920,Math.max(320,Math.floor(innerWidth/2)-36)));u.searchParams.set('height',Math.min(1200,Math.max(240,innerHeight-142)));location.replace(u)</script>`;

const page = ({ left, right }) => `<!doctype html><meta charset="utf-8"><title>AlmostNet browsers</title>
<style>body{margin:0;display:grid;grid-template:auto 1fr/1fr 1fr;height:100vh;gap:0 8px;font:14px system-ui}b{padding:8px}iframe{width:100%;height:100%;border:0}</style>
<b>Through AlmostNet</b><b>Real internet</b><iframe src="${left}" title="Through AlmostNet"></iframe><iframe src="${right}" title="Real internet"></iframe>`;

export class Pair extends DurableObject {
  entries = [];

  async start(session, url, viewport) {
    await this.stop();
    this.template ||= await fetch(this.env.TEMPLATE_URL).then((r) => { if (!r.ok) throw new Error(`page template: ${r.status}`); return r.text(); });
    this.entries = [];
    this.until = Date.now() + MINUTES * 60_000;
    const [left, right] = await Promise.all([this.launch(), this.launch()]);
    this.left = left;
    this.right = right;
    this.viewport = viewport;
    await this.ctx.storage.put('sessions', [left.id, right.id]);
    await this.ctx.storage.setAlarm(Date.now() + 20_000);
    // If the interception drops, close the browser rather than leave it on the open internet.
    left.socket.addEventListener('close', () => this.env.BROWSER.closeSession(left.id).catch(() => {}));
    await intercept(left.cdp, {
      state: this.shared(session), template: this.template,
      onDecision: (d) => {
        // Hundreds of page assets would push the useful entries out of the log.
        if (d.action === 'real' && ['Script', 'Stylesheet', 'Image', 'Font'].includes(d.type)) return;
        this.entries.unshift({ at: new Date().toISOString(), ...d }); this.entries.length = Math.min(this.entries.length, 500);
      },
    });
    await this.open(url);
    const [l, r] = await Promise.all([left, right].map((b) => this.env.BROWSER.getLiveView(b.id, { mode: 'full', expiresInMs: 600_000 })));
    return { left: l.devtoolsFrontendUrl, right: r.devtoolsFrontendUrl, minutes: MINUTES };
  }

  async launch() {
    const { sessionId, webSocket } = await this.env.BROWSER.launch({ keepAlive: 600_000, guardrails: { allowedDomains: HOSTS } });
    const { webSocket: socket } = await webSocket.fetch('http://host', { headers: { Upgrade: 'websocket' } });
    if (!socket) throw new Error('Browser Run did not return a WebSocket');
    socket.accept();
    return { id: sessionId, socket, cdp: new Cdp(socket) };
  }

  async open(url) {
    if (!this.left) throw new Error('The browsers are not running. Start them first.');
    await Promise.all([this.left, this.right].map(async (b) => {
      if (!b.page) {
        const { targetInfos } = await b.cdp.send('Target.getTargets');
        const target = targetInfos.find((t) => t.type === 'page') || await b.cdp.send('Target.createTarget', { url: 'about:blank' });
        // The same as closing Wikipedia's donation banner, which otherwise covers the article.
        const closed = encodeURIComponent(JSON.stringify({ v: 1, created: Math.floor(Date.now() / 1000), reason: 'close' }));
        await b.cdp.send('Storage.setCookies', { cookies: [{ name: 'centralnotice_hide_fundraising', value: closed, domain: '.wikipedia.org', path: '/' }] });
        b.page = (await b.cdp.send('Target.attachToTarget', { targetId: target.targetId, flatten: true })).sessionId;
      }
      if (this.viewport && !b.sized) {
        await b.cdp.send('Emulation.setDeviceMetricsOverride', { ...this.viewport, deviceScaleFactor: 1, mobile: false }, b.page);
        b.sized = true;
      }
      await b.cdp.send('Page.navigate', { url }, b.page);
    }));
    return { ok: true };
  }

  log() { return { entries: this.entries, running: !!this.left }; }

  async stop() {
    const ids = (await this.ctx.storage.get('sessions')) || [];
    this.left = this.right = undefined;
    await this.ctx.storage.deleteAll();
    await Promise.all(ids.map((id) => this.env.BROWSER.closeSession(id).catch(() => {})));
    return { ok: true };
  }

  // Keeps the browsers and this object awake, and ends them when their time is up.
  async alarm() {
    if (!this.left || Date.now() > this.until) return this.stop();
    try {
      await Promise.all([this.left, this.right].map((b) => b.cdp.send('Browser.getVersion')));
    } catch { return this.stop(); }
    await this.ctx.storage.setAlarm(Date.now() + 20_000);
  }

  // Pull requests live in almostnet-core, so the terminal and this browser see the same ones.
  shared(session) {
    const state = newState();
    const local = [];
    const core = async (path, body) => {
      const r = await this.env.CORE.fetch(`https://core${path}`, {
        method: body ? 'POST' : 'GET', body: body && JSON.stringify(body),
        headers: { 'x-almostnet-key': this.env.ALMOSTNET_KEY, 'content-type': 'application/json' },
      });
      if (!r.ok) throw new Error(`almostnet-core: ${r.status}`);
      return r.json();
    };
    const post = (path, body) => core('/fetch', { session, method: 'POST', url: `https://api.github.com${path}`, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const load = async () => {
      const { pulls, comments } = await core(`/state?session=${encodeURIComponent(session)}`);
      const shared = pulls.filter((p) => p.state === 'open').map((p) => {
        const [owner, repo] = p.html_url.split('/').slice(3, 5);
        return {
          owner, repo, number: p.number, title: p.title, body: p.body || '', head: p.head.ref, base: p.base.ref, sha: p.head.sha, baseSha: p.base.sha,
          author: p.user.login, createdAt: p.created_at, stats: { added: p.additions, deleted: p.deletions, files: p.changed_files },
          comments: comments.filter((c) => c.repo === p.repo && c.number === p.number).map((c) => ({ author: c.user.login, body: c.body, createdAt: c.created_at })),
        };
      });
      state.pulls = [...shared, ...local];
    };
    state.refresh = async (request) => { if (/^https:\/\/github\.com\//.test(request.url)) await load(); };
    state.create = async (pull) => {
      const { proxied, reason } = await post(`/repos/${pull.owner}/${pull.repo}/pulls`, { title: pull.title, body: pull.body, head: pull.head, base: pull.base || 'master' });
      if (proxied.status === 201) { await load(); return JSON.parse(proxied.body); }
      if (proxied.status === 422) throw new Error(`GitHub would reject this pull request: ${reason}`);
      // Core could not read the real branch (rate limits), so keep this one in the browser only.
      const made = addPull(state, pull);
      local.push(made);
      return made;
    };
    state.comment = async (pull, body) => {
      const { proxied } = local.includes(pull) ? {} : await post(`/repos/${pull.owner}/${pull.repo}/issues/${pull.number}/comments`, { body });
      if (proxied?.status !== 201) pull.comments.push({ author: pull.author, body, createdAt: new Date().toISOString() });
    };
    return state;
  }
}
