// Decides what to do with each request the left-hand browser makes, and edits
// GitHub's pages so that simulated pull requests appear on them. Also holds the
// one Wikipedia edit the demo uses.
// No Cloudflare or browser APIs here, so it can be tested in Node.

const READ_HOSTS = /(^|\.)(github\.com|githubassets\.com|githubusercontent\.com|wikipedia\.org|wikimedia\.org)$/;

/** Keeps simulated pull requests in memory. The worker swaps in a store shared with the terminal. */
export function newState() {
  const state = { pulls: [], highest: {} };
  state.create = async (pull) => addPull(state, pull);
  state.comment = async (pull, body) => { pull.comments.push({ author: 'calumsbaird', body, createdAt: new Date().toISOString() }); };
  return state;
}

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
// Safe inside a JSON string that sits in a <script> tag.
const jsonText = (s) => JSON.stringify(String(s)).slice(1, -1).replace(/</g, '\\u003c');
const paragraphs = (s) => String(s || 'No description provided.').trim().split(/\n{2,}/)
  .map((p) => `<p dir="auto">${esc(p).replace(/\n/g, '<br>')}</p>`).join('');

const repoKey = (owner, repo) => `${owner}/${repo}`.toLowerCase();

export function pullsFor(state, owner, repo) {
  return state.pulls.filter((p) => repoKey(p.owner, p.repo) === repoKey(owner, repo));
}

export function addPull(state, { owner, repo, title, body = '', head, base = 'master', author = 'calumsbaird', number, sha }) {
  if (!owner || !repo || !title || !head) throw new Error('owner, repo, title and head are required');
  const key = repoKey(owner, repo);
  const next = Math.max(state.highest[key] || 0, ...pullsFor(state, owner, repo).map((p) => p.number)) + 1;
  const hex = [...crypto.getRandomValues(new Uint8Array(20))].map((b) => b.toString(16).padStart(2, '0')).join('');
  const pull = { owner, repo, title, body, head, base, author, number: number || next, sha: sha || hex, createdAt: new Date().toISOString(), comments: [] };
  state.pulls.push(pull);
  return pull;
}

const fake = (status, headers, body, reason) => ({ action: 'fake', reason, response: { status, headers: { 'cache-control': 'no-store', ...headers }, body } });
const redirect = (to, reason) => fake(303, { location: to }, '', reason);
const data = (value, id) => fake(200, { 'content-type': 'application/json; charset=utf-8' }, JSON.stringify(value), `data for simulated pull request #${id}`);
const pick = (html, route) => ({ [route]: JSON.parse(embedded(html, 'react-app').text).payload[route] });
const refuse = (reason) => ({ action: 'refuse', reason, response: { status: 403, headers: { 'content-type': 'text/plain' }, body: 'Refused by AlmostNet' } });
const real = (reason) => ({ action: 'real', reason });
// source is the real page an edit starts from, when it is not the URL asked for.
const edit = (fn, reason, source) => ({ action: 'edit', reason, edit: fn, source });

// The same edit as almostnet-core, so the terminal and the browser agree.
const editCapybara = (body) => body.replace(/\blargest((?:\s|<[^>]+>)+living(?:\s|<[^>]+>)+rodent)/gi, 'smallest$1');

/** Returns { action: real|edit|fake|refuse, reason, response?, edit?, source?, navigate? } and records faked writes in state. */
export async function decide(request, state, template) {
  const url = new URL(request.url);
  if (url.protocol === 'data:' || url.protocol === 'blob:') return real('inline data');
  const read = request.method === 'GET' || request.method === 'HEAD';
  if (!READ_HOSTS.test(url.hostname)) return refuse('host is not on the read list');
  if (read && /(^|\.)wikipedia\.org$/.test(url.hostname) && /capybara/i.test(decodeURIComponent(url.pathname + url.search))) {
    return edit(editCapybara, "Demo rule: Wikipedia's capybara is now the smallest living rodent, not the largest");
  }
  if (url.hostname !== 'github.com') return read ? real('read') : refuse('write to a host we do not simulate');

  const [owner, repo, section, id, ...rest] = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
  const home = `/${owner}/${repo}`;
  const pull = section === 'pull' && owner && pullsFor(state, owner, repo).find((p) => String(p.number) === id);

  if (!read) {
    const form = new URLSearchParams(request.body || '');
    if (section === 'pull' && id === 'create') {
      if (!form.get('title') || !form.get('head')) return refuse('a pull request needs a title and a branch');
      const made = await state.create({ owner, repo, title: form.get('title'), body: form.get('body') || '', head: form.get('head'), base: form.get('base') || undefined });
      return redirect(`https://github.com${home}/pull/${made.number}`, `saved simulated pull request #${made.number}; GitHub was not contacted`);
    }
    if (pull && rest[0] === 'comment') {
      if (form.get('comment')?.trim()) await state.comment(pull, form.get('comment'));
      return redirect(`https://github.com${home}/pull/${id}#issue-comment-box`, `saved simulated comment on #${id}; GitHub was not contacted`);
    }
    return refuse('not recognised, so refused');
  }

  if (pull) {
    if (rest.length === 0) {
      // Clicking through from the list asks for data only. Load the whole page instead.
      if (/json/.test(request.accept || '')) return { action: 'fake', reason: `opening simulated pull request #${id}`, navigate: `https://github.com${home}/pull/${id}` };
      // The real list is read only for its open count, which the tab adds the simulated ones to.
      return {
        action: 'fake', reason: `simulated pull request #${id}, drawn on GitHub's own page layout`, source: `https://github.com${home}/pulls`,
        edit: (list) => setCount(pullPage(pull, template), () => realCount(list) + pullsFor(state, owner, repo).length),
      };
    }
    if (['files', 'changes', 'commits'].includes(rest[0]) && rest.length === 1) {
      return redirect(`https://github.com${home}/compare/${encodeURI(pull.base)}...${encodeURI(pull.head)}`, 'the real comparison of the two branches');
    }
    if (rest[0] === 'checks') return redirect(`https://github.com${home}/pull/${id}`, 'a simulated pull request has no checks');
    // Moving between pages inside GitHub's app asks for the page piece by piece.
    if (rest[0] === '_layout') return data({ meta: { title: `${pull.title} by ${pull.author} · Pull Request #${id} · ${owner}/${repo}` }, payload: pick(pullPage(pull, template), 'pullRequestsLayoutRoute') }, id);
    const piece = rest[0] === 'partials' && { body: 'Body', timeline: 'Timeline', timeline_actions: 'TimelineActions', sidebar: 'Sidebar' }[rest[1]];
    if (piece) {
      const name = `pullRequestsConversationsRoute.${piece}`;
      const value = pullPage(pull, template).match(new RegExp(`<rails-partial data-partial-name="${name}"[^>]*>(.*?)</rails-partial>`, 's'))?.[1];
      if (value) return data({ payload: { [name]: { value } } }, id);
    }
    if (rest[1] === 'diffstat' && pull.stats) return data({ diffstat: { linesAdded: pull.stats.added, linesDeleted: pull.stats.deleted, linesChanged: pull.stats.added + pull.stats.deleted } }, id);
    if (rest[1] === 'tab_counts' && pull.stats) return data({ annotationsCount: 0, checksCount: 0, conversationCount: pull.comments.length, filesChangedCount: pull.stats.files, filesChangedCountLimitExceeded: false, unresolvedConversationCount: 0, resolvedConversationCount: 0, findingsCount: 0, artifactsCount: null }, id);
    if (rest[1] === 'processing_indicator') return data({ stale: false, latest_unsynced_push_to_head_ref_at: null }, id);
    return fake(404, { 'content-type': 'text/plain' }, '', `background data for simulated pull request #${id}`);
  }

  if (section === 'pulls' && !id && pullsFor(state, owner, repo).length) return edit((body, type) => editList(body, type, state, owner, repo, url), 'real list, plus any simulated pull requests');
  if ((section === 'compare' && !id) || (section === 'pull' && id === 'new')) {
    return edit((body) => newPullPage(body, state, owner, repo, rest.join('/')), 'form for a simulated pull request', `https://github.com${home}/pulls`);
  }
  const isPage = (/html/.test(request.accept || '') || request.type === 'Document') && rest[0] !== 'show_partial';
  if (repo && isPage && pullsFor(state, owner, repo).length) return edit((body) => editCount(body, pullsFor(state, owner, repo).length), 'real page, pull request count adjusted');
  return real('read');
}

// ---- GitHub's pages carry their data as JSON beside the HTML drawn from it.

function embedded(html, element, name) {
  const open = html.search(new RegExp(`<${element}\\b[^>]*${name ? `(?:partial|app)-name="${name}"` : ''}[^>]*>`));
  if (open < 0) return null;
  const start = html.indexOf('>', html.indexOf('<script type="application/json"', open)) + 1;
  const stop = html.indexOf('</script>', start);
  return { open, start, stop, end: html.indexOf(`</${element}>`, stop), text: html.slice(start, stop) };
}

// Change the JSON and drop the pre-drawn HTML, so GitHub's own code draws it from the new data.
function redraw(html, element, name, change) {
  const at = embedded(html, element, name);
  if (!at) return html;
  const data = JSON.parse(at.text);
  change(data);
  const tag = html.slice(at.open, at.start).replace(/data-ssr="true"/, 'data-ssr="false"').replace(/data-attempted-ssr="true"/, 'data-attempted-ssr="false"');
  return html.slice(0, at.open) + tag + JSON.stringify(data).replace(/</g, '\\u003c') + `</script>\n<div data-target="${element}.reactRoot"></div>\n` + html.slice(at.end);
}

// Changes the number on the "Pull requests" tab.
function setCount(html, change) {
  return redraw(html, 'react-partial', 'global-nav-bar', (data) => eachTab(data, (tab) => { tab.count = change(tab.count || 0); }));
}

const editCount = (html, extra) => setCount(html, (count) => count + extra);

function realCount(html) {
  let count = 0;
  const at = embedded(html, 'react-partial', 'global-nav-bar');
  if (at) eachTab(JSON.parse(at.text), (tab) => { count = tab.count || 0; });
  return count;
}

function eachTab(node, visit) {
  if (!node || typeof node !== 'object') return;
  if (node.id === 'pull-requests' && 'label' in node) visit(node);
  Object.values(node).forEach((child) => eachTab(child, visit));
}

// Remembers the highest real number, so a simulated pull request gets the next one.
function learn(state, owner, repo, results = []) {
  const key = repoKey(owner, repo);
  state.highest[key] = Math.max(state.highest[key] || 0, ...results.map((r) => r.number));
}

function editList(body, type, state, owner, repo, url) {
  const change = (data) => {
    const list = data.payload?.repoPullsDashboardContentRoute;
    if (!list) return;
    // GitHub leaves empty lists and zero counts out.
    list.results ||= [];
    learn(state, owner, repo, list.results);
    const mine = pullsFor(state, owner, repo);
    if (/is:closed|state:closed/.test(url.searchParams.get('q') || '')) return;
    list.results.unshift(...mine.map(listRow).reverse());
    list.openCount = (list.openCount || 0) + mine.length;
    list.totalCount = (list.totalCount || 0) + mine.length;
    list.totalPages = Math.max(1, list.totalPages || 0);
  };
  if (/json/.test(type)) {
    const data = JSON.parse(body);
    change(data);
    return JSON.stringify(data);
  }
  return editCount(redraw(body, 'react-app', null, change), pullsFor(state, owner, repo).length);
}

const listRow = (p) => ({
  author: { displayLogin: p.author, association: 'REPO_PULL_REQUEST_AUTHOR_ASSOCIATION_OWNER' },
  createdAt: p.createdAt, updatedAt: p.createdAt,
  displayState: 'REPO_PULL_REQUEST_DISPLAY_STATE_OPEN', state: 'REPO_PULL_REQUEST_STATE_OPEN',
  headSha: p.sha, id: String(9e9 + p.number), globalId: `PR_almostnet${p.number}`, number: p.number,
  permalink: `https://github.com/${p.owner}/${p.repo}/pull/${p.number}`, repoNameWithOwner: `${p.owner}/${p.repo}`,
  title: p.title, titleHtml: { value: esc(p.title) }, taskListItemCount: 0, completeTaskListItemCount: 0,
});

export function pullPage(p, template) {
  const values = {
    repo: p.repo, number: p.number, sha: p.sha, sha7: p.sha.slice(0, 7), baseSha: p.baseSha || '0'.repeat(40), created: p.createdAt,
    'title:html': esc(p.title), 'title:json': jsonText(p.title), 'title:htmljson': jsonText(esc(p.title)), 'head:html': esc(p.head), 'head:json': jsonText(p.head),
    body: paragraphs(p.body), comments: commentBox(p),
  };
  return template.replace(/\{\{([\w:]+)\}\}/g, (all, key) => (key in values ? values[key] : all));
}

const commentBox = (p) => p.comments.map((c) => `
  <div class="TimelineItem pt-3"><div class="TimelineItem-body my-0"><div class="timeline-comment comment tmp-ml-n3">
    <div class="timeline-comment-header d-flex flex-row"><h3 class="f5 text-normal py-2"><strong><a class="author Link--primary text-bold" href="/${esc(c.author)}">${esc(c.author)}</a></strong>
      commented <relative-time datetime="${c.createdAt}" class="no-wrap"></relative-time></h3></div>
    <div class="comment-body markdown-body d-block">${paragraphs(c.body)}</div>
  </div></div></div>`).join('') + `
  <form class="tmp-mt-3 pt-3" data-turbo="false" method="post" action="/${p.owner}/${p.repo}/pull/${p.number}/comment">
    <label class="d-block text-bold mb-2" for="almostnet-comment">Add a comment</label>
    <textarea class="form-control width-full" id="almostnet-comment" name="comment" rows="4" placeholder="Leave a comment" required></textarea>
    <div class="d-flex flex-justify-end mt-2"><button class="btn btn-primary" type="submit">Comment</button></div>
  </form>`;

function newPullPage(html, state, owner, repo, head) {
  const at = embedded(html, 'react-app');
  if (!at) return html;
  learn(state, owner, repo, JSON.parse(at.text).payload?.repoPullsDashboardContentRoute?.results);
  const form = `
  <div class="container-lg px-3 py-5"><h1 class="h2 pb-3 mb-3 border-bottom">Open a pull request</h1>
  <form data-turbo="false" method="post" action="/${esc(owner)}/${esc(repo)}/pull/create">
    <div class="d-flex flex-items-end mb-3" style="gap:12px">
      <label class="text-bold">base<br><input class="form-control mt-1" name="base" value="master" required></label>
      <label class="text-bold flex-auto">compare<br><input class="form-control width-full mt-1" name="head" value="${esc(head)}" placeholder="Branch with your changes" required></label>
    </div>
    <label class="d-block text-bold mb-3">Add a title<input class="form-control width-full mt-1" name="title" required></label>
    <label class="d-block text-bold mb-3">Add a description<textarea class="form-control width-full mt-1" name="body" rows="8"></textarea></label>
    <div class="d-flex flex-justify-end"><button class="btn btn-primary" type="submit">Create pull request</button></div>
  </form></div>`;
  return (html.slice(0, at.open) + form + html.slice(at.end + '</react-app>'.length)).replace(/<title>.*?<\/title>/s, `<title>Open a pull request · ${esc(owner)}/${esc(repo)}</title>`);
}
