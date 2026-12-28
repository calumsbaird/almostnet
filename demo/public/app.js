const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
};

const REPO = "calumsbaird/almostnet-demoapp";
const API = `https://api.github.com/repos/${REPO}`;
const PULLS_PAGE = `https://github.com/${REPO}/pulls`;
const CAPYBARA = "https://en.wikipedia.org/wiki/Capybara";
const NEW_PULL = JSON.stringify({ title: "Add a tea timer", head: "claude/project-thread-wwchbw", base: "master" });
const LABEL = { pass: "Passed", edit: "Edited", fake: "Faked", refuse: "Refused" };

// What each button types into the two shells.
const COMMANDS = {
  wikipedia: `curl -s ${CAPYBARA} | sed 's/<[^>]*>//g' | grep --color -E '(smallest|largest) living rodent'`,
  list: `curl -s ${API}/pulls | grep -oE '"(number|title)": *[^,]+'`,
  open: `curl -s ${API}/pulls -d '${NEW_PULL}' | head -5`,
};

const session = sessionStorage.session ||= crypto.randomUUID();
let browsing = false;
let starting = null;

async function api(path, input) {
  const res = await fetch(`/api/${path}${input ? "" : `?session=${session}`}`, input && {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ session, ...input }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`The proxy answered ${res.status}: ${text.slice(0, 200)}`);
  return JSON.parse(text);
}

// ---- Terminals: one frame holding two real shells, each command goes to both.

async function openShells() {
  $("terminals").replaceChildren(el("p", "note", "Starting two shells. This can take up to 30 seconds."));
  const { url } = await api("shell", {});
  const frame = el("iframe");
  frame.title = "Two terminals, through AlmostNet and on the real internet";
  frame.src = url;
  const loaded = new Promise((done) => { frame.onload = done; });
  $("terminals").replaceChildren(frame);
  await loaded;
  return (command) => frame.contentWindow.postMessage({ type: "run", command }, new URL(url).origin);
}
let shells;
const type = async (command) => {
  shells ??= openShells().catch((e) => { shells = undefined; throw e; });
  const send = await shells;
  if (command) send(command);
};

// ---- Browsers: two live browsers sent to the same address.

async function startBrowsers(url) {
  for (const id of ["left", "right"]) $(id).replaceChildren(el("p", "note", "Starting a browser"));
  try {
    // Ask for pages that fit the pane. The browser's own toolbar and margins take up the rest.
    const { width, height } = $("left").getBoundingClientRect();
    const fit = (size, min, max) => Math.round(Math.min(max, Math.max(min, size)));
    const started = await api("browser/start", { url, width: fit(width - 32, 320, 1920), height: fit(height - 109, 240, 1200) });
    for (const [id, title] of [["left", "Browser through AlmostNet"], ["right", "Real browser"]]) {
      const frame = el("iframe");
      frame.title = title;
      frame.src = started[id];
      $(id).replaceChildren(frame);
    }
    browsing = true;
  } catch (e) {
    for (const id of ["left", "right"]) $(id).replaceChildren(el("p", "note", "The browser did not start. Press “Go in both” to try again."));
    throw e;
  }
}
async function visit(url) {
  $("address").value = url;
  await starting?.catch(() => {});
  if (browsing) {
    // They close by themselves after 30 minutes, so start again if they have gone.
    try { return await api("browser/open", { url }); } catch { browsing = false; }
  }
  starting = startBrowsers(url).finally(() => { starting = null; });
  await starting;
}
const BROWSE = {
  wikipedia: () => visit(CAPYBARA),
  list: () => visit(PULLS_PAGE),
  async open() {
    const { proxied } = await api("fetch", {
      method: "POST", url: `${API}/pulls`, headers: { "content-type": "application/json" }, body: NEW_PULL,
    });
    // Pressed twice, GitHub's reply is that the pull request exists, so show the list.
    await visit(JSON.parse(proxied.body).html_url ?? PULLS_PAGE);
  },
};

// ---- Pages, buttons and the log

const page = () => (location.hash === "#browsers" ? "browsers" : "terminals");

async function attempt(work) {
  $("error").textContent = "";
  try { await work(); } catch (e) { $("error").textContent = e.message; }
}
function show() {
  for (const id of ["terminals", "browsers"]) $(id).hidden = id !== page();
  $("go").hidden = page() !== "browsers";
  for (const a of $("pages").children) {
    if (a.hash === `#${page()}`) a.setAttribute("aria-current", "page");
    else a.removeAttribute("aria-current");
  }
  attempt(() => {
    if (page() === "terminals") return type();
    if (!browsing && !starting) return visit($("address").value);
  });
}
addEventListener("hashchange", show);

$("actions").onclick = async (e) => {
  const button = e.target.closest("[data-action]");
  if (!button) return;
  const { action } = button.dataset;
  button.disabled = true;
  await attempt(() => (page() === "terminals" ? type(COMMANDS[action]) : BROWSE[action]()));
  button.disabled = false;
  await refresh();
};
$("go").onsubmit = (e) => { e.preventDefault(); attempt(() => visit($("address").value)); };
$("reset").onclick = () => attempt(async () => {
  await api("reset", {});
  cleared = latest;
  if (shells) await type("clear");
  if (browsing) await visit(PULLS_PAGE);
  await refresh();
});

function panel(name) {
  for (const b of $("panels").children) b.setAttribute("aria-pressed", b.dataset.panel === name);
  $("log").hidden = name !== "log";
  $("state").hidden = name !== "state";
}
$("panels").onclick = (e) => { if (e.target.dataset.panel) panel(e.target.dataset.panel); };

// Loading one web page sends many requests of its own: data, statistics, badges. These are hidden
// unless asked for, so that the pages opened and the changes made are easy to see.
// "Invalid InterceptionId" is a request the browser dropped, for example because the page changed.
const isBackground = (x) => (x.type !== undefined && x.type !== "Document")
  || /Invalid InterceptionId/.test(x.reason ?? "");
let background = false;
$("background").onchange = (e) => { background = e.target.checked; refresh(); };

let shown = "";
let latest = "";
let cleared = ""; // The browsers' log is not emptied by a reset, so skip what came before it.
async function refresh() {
  const [log, state, visits] = await Promise.all([
    api("log"), api("state"), browsing ? api("browser/log") : { entries: [] },
  ]);
  // The browsers keep their own log, newest first like the proxy's.
  latest = visits.entries[0]?.at ?? latest;
  const pages = visits.entries.filter((x) => x.at > cleared)
    .map((x) => ({ ...x, decision: x.action === "real" ? "pass" : x.action }));
  const quiet = pages.filter(isBackground).length;
  $("background").hidden = !quiet;
  $("background").querySelector("span").textContent = `Show ${quiet} background request${quiet === 1 ? "" : "s"}`;
  const rows = [...log.entries, ...pages.filter((x) => background || !isBackground(x))]
    .sort((a, b) => new Date(b.at) - new Date(a.at));
  // Redraw only on a change, so that reading or selecting the log is not interrupted.
  const now = JSON.stringify([rows.length, rows[0], state]);
  if (now === shown) return;
  shown = now;
  $("entries").replaceChildren(...rows.map((x) => {
    const tr = el("tr"), d = el("td");
    d.append(el("span", `d ${x.decision}`, LABEL[x.decision] ?? x.decision));
    const url = el("td", "", x.url);
    url.title = x.url;
    tr.append(d, el("td", "", x.method), url, el("td", "", x.reason));
    return tr;
  }));
  $("counts").textContent = Object.entries(LABEL)
    .map(([k, v]) => [rows.filter((x) => x.decision === k).length, v.toLowerCase()])
    .filter(([n]) => n).map((p) => p.join(" ")).join(", ");

  const saved = [
    ...state.pulls.map((p) => [`Pull request #${p.number}: ${p.title}`, `${p.head.ref} into ${p.base.ref}, ${p.state}`]),
    ...state.comments.map((c) => [`Comment on #${c.number}`, c.body]),
  ];
  $("state").replaceChildren(...(saved.length ? saved : [["No fake changes saved yet", "Open a pull request to add one."]])
    .map(([title, text]) => { const d = el("div", "saved"); d.append(el("b", "", title), el("span", "", text)); return d; }));
}

addEventListener("pagehide", () => {
  if (browsing) navigator.sendBeacon("/api/browser/stop", JSON.stringify({ session }));
});
show();
attempt(refresh);
setInterval(() => { if (!document.hidden) refresh().catch(() => {}); }, 2000);
