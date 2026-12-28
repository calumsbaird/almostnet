import { parse } from "/shell.js";
import { diff } from "/diff.js";

const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
};

const PULLS = "https://api.github.com/repos/calumsbaird/almostnet-demoapp/pulls";
const NEW_PULL = { title: "Add a dark theme", head: "claude/project-thread-wwchbw", base: "master", body: "Opened from the sandbox" };
const PRESETS = [
  ["Read Wikipedia", "curl -s https://en.wikipedia.org/wiki/Capybara | sed 's/<[^>]*>//g' | grep 'living rodent'"],
  ["List pull requests", `curl -s ${PULLS} | jq '.[].title'`],
  ["Open a pull request", `curl -s -X POST ${PULLS} -d '${JSON.stringify(NEW_PULL)}' | jq .html_url`],
  ["Try to delete the repo", "curl -s -X DELETE https://api.github.com/repos/calumsbaird/almostnet-demoapp"],
];
const LABEL = { pass: "Passed", edit: "Edited", fake: "Faked", refuse: "Refused" };
const missing = (request) => (request.method === "GET"
  ? "This does not exist on the real site."
  : "Not sent. The real site never received this request.");
const MAX_LINES = 60;

let busy = false;
let browsing = false;
let last = null;
const history = [];
let cursor = 0;

const session = sessionStorage.session ||= crypto.randomUUID();

async function api(path, input) {
  const get = ["log", "state", "browser/log"].includes(path);
  const res = await fetch(`/api/${path}${get ? `?session=${session}` : ""}`, get ? {} : {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ session, ...input }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`The proxy answered ${res.status}: ${text.slice(0, 200)}`);
  return JSON.parse(text);
}

const pretty = (body) => {
  try { return JSON.stringify(JSON.parse(body), null, 2); } catch { return body; }
};
const output = (res, filters) => {
  if (res.bodyEncoding === "base64") return "(binary reply, not shown)";
  const text = pretty(res.body ?? "");
  // An error reply is shown whole, so a filter cannot hide it.
  if (res.status >= 400) return text;
  try { return filters.reduce((t, f) => f(t), text); }
  catch (e) { return `${e.message}\n${text}`; }
};

// Pages often put a whole paragraph of markup on one line, so shorten the unchanged parts.
const clip = (text) => (text.length > 700 ? `${text.slice(0, 200)} … ${text.slice(-400)}` : text);

function renderLines(lines, decision) {
  if (lines.every((l) => !l.parts.some((p) => p.text))) return "";
  const pre = el("pre");
  const kind = decision === "fake" ? "fake" : "edit";
  // In long output, show the changed lines and hide the identical ones.
  let show = null;
  if (lines.length > MAX_LINES && lines.some((l) => l.changed)) {
    show = new Set();
    lines.forEach((l, i) => { if (l.changed) for (let k = i - 2; k <= i + 2; k++) show.add(k); });
  }
  const build = (all) => {
    pre.replaceChildren();
    let hidden = 0, printed = 0;
    const flush = () => {
      if (hidden) pre.append(el("span", "gap", `… ${hidden.toLocaleString()} more line${hidden > 1 ? "s" : ""}\n`));
      hidden = 0;
    };
    lines.forEach((l, i) => {
      if (!all && ((show && !show.has(i)) || printed >= MAX_LINES)) { hidden++; return; }
      flush();
      printed++;
      for (const p of l.parts) pre.append(p.changed && p.text ? el("mark", kind, p.text) : all ? p.text : clip(p.text));
      pre.append("\n");
    });
    flush();
    return printed < lines.length;
  };
  const box = document.createDocumentFragment();
  box.append(pre);
  if (build(false)) {
    const b = el("button", "more", "Show everything");
    b.onclick = () => { build(true); b.remove(); };
    box.append(b);
  }
  return box;
}

function entry(side, command) {
  const n = el("div", "entry");
  n.append(el("div", "c", `$ ${command}`));
  $(side).querySelector(":scope > .note")?.remove();
  $(side).append(n);
  $(side).scrollTop = $(side).scrollHeight;
  return n;
}

async function run(command) {
  if (busy || !command.trim()) return;
  busy = true;
  history.push(command);
  cursor = history.length;
  $("cmd").value = "";
  const l = entry("left", command), r = entry("right", command);
  const wait = [l, r].map((n) => n.appendChild(el("div", "note", "Waiting for a reply")));
  try {
    const { request, filters } = parse(command);
    const res = await api("fetch", request);
    wait.forEach((n) => n.remove());
    const left = output(res.proxied, filters);
    if (res.real) {
      const right = output(res.real, filters);
      l.append(renderLines(diff(left, right), res.decision));
      r.append(renderLines(diff(right, left), res.decision));
      if (!right) r.append(el("div", "note", "Nothing here"));
    } else {
      const all = res.decision === "fake";
      l.append(renderLines(left.split("\n").map((text) => ({ changed: all, parts: [{ text, changed: all }] })), res.decision));
      r.append(el("div", "note", missing(request)));
    }
    if (!left) l.append(el("div", "note", "Nothing here"));
    last = { request, res };
    renderPages();
  } catch (e) {
    wait.forEach((n) => n.remove());
    l.append(el("div", "note", e.message));
    r.append(el("div", "note", "Nothing was run"));
  }
  $("left").scrollTop = l.offsetTop - $("left").offsetTop - 8;
  $("right").scrollTop = r.offsetTop - $("right").offsetTop - 8;
  busy = false;
  await refresh();
}

function renderPage(target, res, other) {
  target.replaceChildren();
  if (!last) return target.append(el("p", "note", "Run a command first."));
  if (!res) return target.append(el("p", "note", missing(last.request)));
  const type = Object.entries(res.headers || {}).find(([k]) => k.toLowerCase() === "content-type")?.[1] || "";
  if (type.includes("html")) {
    const f = el("iframe");
    f.title = "Page";
    f.setAttribute("sandbox", "");
    const base = el("base");
    base.href = last.request.url;
    f.srcdoc = base.outerHTML + res.body;
    return target.append(f);
  }
  let data;
  try { data = JSON.parse(res.body); } catch { data = null; }
  const isPull = (p) => p && typeof p === "object" && "number" in p && "title" in p;
  const pulls = Array.isArray(data) ? data : isPull(data) ? [data] : null;
  if (pulls && pulls.every(isPull)) {
    let known = [];
    try { known = [JSON.parse(other?.body ?? "[]")].flat().map((p) => p.number); } catch { /* no real list */ }
    target.append(el("p", "note", `${pulls.length} pull request${pulls.length === 1 ? "" : "s"}, drawn from the API reply`));
    for (const p of pulls) {
      const row = el("div", known.includes(p.number) ? "pr" : "pr fake");
      row.append(el("b", "", p.title), el("span", "", `#${p.number} ${p.state ?? ""} by ${p.user?.login ?? "unknown"}`));
      target.append(row);
    }
    return;
  }
  if (data?.extract) {
    const row = el("div", "pr");
    row.append(el("b", "", data.title), el("p", "", data.extract));
    return target.append(row);
  }
  const pre = el("pre", "note", pretty(res.body));
  target.append(pre);
}

function renderPages() {
  $("laddr").textContent = $("raddr").textContent = last?.request.url ?? "";
  renderPage($("leftpage"), last?.res.proxied, last?.res.real);
  renderPage($("rightpage"), last?.res.real, last?.res.proxied);
}

async function refresh() {
  try {
    const [log, state, pages] = await Promise.all([
      api("log"), api("state"), browsing ? api("browser/log") : { entries: [] },
    ]);
    // The browsers keep their own log. Leave out the files a page loads for itself.
    const visits = pages.entries
      .filter((x) => !["Script", "Stylesheet", "Image", "Font"].includes(x.type) && !x.url.includes("collector.github.com"))
      .map((x) => ({ ...x, decision: x.action === "real" ? "pass" : x.action }));
    const rows = [...log.entries, ...visits].sort((a, b) => new Date(b.at) - new Date(a.at));
    $("log").replaceChildren(...rows.map((x) => {
      const tr = el("tr"), d = el("td");
      d.append(el("span", `d ${x.decision}`, LABEL[x.decision] ?? x.decision));
      tr.append(d, el("td", "", x.method), el("td", "", x.url), el("td", "", x.reason));
      return tr;
    }));
    $("counts").textContent = Object.entries(LABEL)
      .map(([k, v]) => [rows.filter((x) => x.decision === k).length, v.toLowerCase()])
      .filter(([n]) => n).map((p) => p.join(" ")).join(", ");
    $("log").closest(".rows").scrollTop = 0;
    renderState(state);
    $("mode").textContent = "Live";
    $("mode").className = "mode";
  } catch (e) {
    $("mode").textContent = e.message;
    $("mode").className = "mode error";
  }
}

function renderState(state) {
  const groups = Object.entries(state).filter(([, v]) => Array.isArray(v) && v.length);
  $("state").replaceChildren();
  if (!groups.length) return $("state").append(el("p", "note", "No fake changes saved yet. Open a pull request to add one."));
  for (const [name, items] of groups) {
    $("state").append(el("h2", "", `${name} (${items.length})`));
    for (const i of items) $("state").append(el("pre", "", JSON.stringify(i, null, 2)));
  }
}

function clear() {
  last = null;
  $("left").replaceChildren(el("div", "note", "Pick a command above, or type your own. Try curl with grep, head, sed or jq."));
  $("right").replaceChildren(el("div", "note", "The same command, run for real, shows here."));
  renderPages();
}

for (const tabs of document.querySelectorAll(".tabs")) {
  const views = tabs.dataset.side === "left" ? { term: "left", page: "leftpage" } : { term: "right", page: "rightpage", state: "state" };
  tabs.onclick = (e) => {
    const view = e.target.dataset.view;
    if (!view) return;
    for (const b of tabs.children) b.setAttribute("aria-pressed", b.dataset.view === view);
    for (const [k, id] of Object.entries(views)) $(id).hidden = k !== view;
    $(tabs.dataset.side === "left" ? "laddr" : "raddr").hidden = view !== "page";
  };
}
// The full terminal is its own page: two real shells, sharing this session's log.
let poll;
$("modes").onclick = (e) => {
  const mode = e.target.dataset.mode;
  if (!mode) return;
  for (const b of $("modes").children) b.setAttribute("aria-pressed", b.dataset.mode === mode);
  $("compare").hidden = $("presets").hidden = mode !== "compare";
  $("shell").hidden = mode !== "shell";
  $("browsers").hidden = mode !== "browsers";
  clearInterval(poll);
  if (mode === "compare") return;
  poll = setInterval(refresh, 3000);
  if (mode === "shell" && !$("shell").children.length) openShell();
  if (mode === "browsers" && !browsing) openBrowsers();
};

async function openBrowsers() {
  const say = (text) => ["lframe", "rframe"].forEach((id) => $(id).replaceChildren(el("p", "note", text)));
  say("Starting a browser");
  try {
    const { left, right } = await api("browser/start", { url: $("page").value });
    for (const [id, src, title] of [["lframe", left, "Browser through AlmostNet"], ["rframe", right, "Real browser"]]) {
      const frame = el("iframe");
      frame.title = title;
      frame.src = src;
      $(id).replaceChildren(frame);
    }
    browsing = true;
  } catch (e) { say(`${e.message} Press “Go in both” to try again.`); }
}
$("go").onsubmit = async (e) => {
  e.preventDefault();
  if (!browsing) return openBrowsers();
  // The browsers close by themselves after 30 minutes, so start again if they have gone.
  try { await api("browser/open", { url: $("page").value }); } catch { browsing = false; await openBrowsers(); }
};
$("openpr").onclick = async () => {
  $("openpr").disabled = true;
  try {
    const { proxied } = await api("fetch", { url: PULLS, method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(NEW_PULL) });
    const pull = JSON.parse(proxied.body);
    // A second click finds the pull request already open, so just show the list.
    $("page").value = pull.html_url ?? "https://github.com/calumsbaird/almostnet-demoapp/pulls";
    $("go").requestSubmit();
  } catch (e) { $("mode").textContent = e.message; $("mode").className = "mode error"; }
  $("openpr").disabled = false;
};
addEventListener("pagehide", () => {
  if (browsing) navigator.sendBeacon("/api/browser/stop", JSON.stringify({ session }));
});
async function openShell() {
  $("shell").replaceChildren(el("p", "note", "Starting two shells. The first start takes about 15 seconds."));
  try {
    const { url } = await api("shell", {});
    const frame = el("iframe");
    frame.title = "Full terminal";
    frame.src = url;
    $("shell").replaceChildren(frame);
  } catch (e) {
    const retry = el("button", "", "Try again");
    retry.onclick = openShell;
    $("shell").replaceChildren(el("p", "note", e.message), retry);
  }
}
for (const [label, command] of PRESETS) {
  const b = el("button", "", label);
  b.onclick = () => run(command);
  $("presets").append(b);
}
$("prompt").onsubmit = (e) => { e.preventDefault(); run($("cmd").value); };
$("cmd").onkeydown = (e) => {
  if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
  e.preventDefault();
  cursor = Math.max(0, Math.min(history.length, cursor + (e.key === "ArrowUp" ? -1 : 1)));
  $("cmd").value = history[cursor] ?? "";
};
$("hl").onchange = (e) => document.body.classList.toggle("hl", e.target.checked);
$("reset").onclick = async () => {
  if (busy) return;
  try { await api("reset", {}); } catch (e) { $("mode").textContent = e.message; }
  clear();
  await refresh();
  if (browsing) {
    $("page").value = "https://github.com/calumsbaird/almostnet-demoapp/pulls";
    $("go").requestSubmit();
  }
};

document.body.classList.add("hl");
clear();
const { live } = await (await fetch("/api/config")).json();
$("mode").textContent = live ? "Live" : "Not connected";
$("mode").className = live ? "mode" : "mode error";
if (live) await refresh();
