// Sample data, used only while the proxy is not connected. The page labels it.
let prs = [], log = [];
const wiki = "The llama is a domesticated South American camelid, widely used as a meat and pack animal by Andean cultures since the pre-Columbian era.";
const reply = (status, body) => ({ status, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

export async function sample(path, input) {
  if (path === "reset") { prs = []; log = []; return {}; }
  if (path === "log") return log;
  if (path === "state") return { pulls: prs };
  const { url, method, body } = input;
  let r;
  if (/\/pulls$/.test(new URL(url).pathname)) {
    if (method === "POST") {
      const pr = { number: prs.length + 1, state: "open", user: { login: "calumsbaird" }, ...JSON.parse(body) };
      prs.unshift(pr);
      r = { proxied: reply(201, pr), real: null, decision: "fake", reason: "Sample: saved here, not sent" };
    } else r = { proxied: reply(200, prs), real: reply(200, []), decision: prs.length ? "edit" : "pass", reason: "Sample: saved pull requests added to the real list" };
  } else if (/wikipedia\.org$/.test(new URL(url).hostname) && method === "GET") {
    r = { proxied: reply(200, { title: "Llama", extract: wiki.replace("South American", "North American") }), real: reply(200, { title: "Llama", extract: wiki }), decision: "edit", reason: "Sample: one phrase changed" };
  } else r = { proxied: reply(403, { message: "Refused" }), real: null, decision: "refuse", reason: "Sample: no rule for this request" };
  log.push({ method, url, decision: r.decision, reason: r.reason });
  return r;
}
