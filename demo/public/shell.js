// A small command line: curl, optionally piped into grep, head, sed or jq paths.

export function tokenize(line) {
  const out = [];
  let cur = null, quote = null;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quote) {
      if (c === quote) quote = null;
      else if (c === "\\" && quote === '"' && '"\\$`'.includes(line[i + 1])) cur += line[++i];
      else cur += c;
    } else if (c === "'" || c === '"') { quote = c; cur ??= ""; }
    else if (c === "\\" && i + 1 < line.length) cur = (cur ?? "") + line[++i];
    else if (/\s/.test(c)) { if (cur !== null) out.push(cur); cur = null; }
    else if (c === "|") { if (cur !== null) out.push(cur); cur = null; out.push({ pipe: true }); }
    else cur = (cur ?? "") + c;
  }
  if (quote) throw new Error("A quote is not closed");
  if (cur !== null) out.push(cur);
  return out;
}

export function parse(line) {
  const stages = [[]];
  for (const t of tokenize(line)) t.pipe ? stages.push([]) : stages.at(-1).push(t);
  const [curl, ...filters] = stages;
  if (curl[0] !== "curl") throw new Error(`${curl[0] || "that"}: this prompt only runs curl, with grep, head, sed or jq after a pipe`);
  return { request: parseCurl(curl.slice(1)), filters: filters.map(parseFilter) };
}

function parseCurl(args) {
  const req = { url: "", method: "", headers: {}, body: null };
  const header = (h) => {
    const i = h.indexOf(":");
    if (i > 0) req.headers[h.slice(0, i).trim().toLowerCase()] = h.slice(i + 1).trim();
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const value = () => {
      if (i + 1 >= args.length) throw new Error(`curl: option ${a} needs a value`);
      return args[++i];
    };
    if (a === "-X" || a === "--request") req.method = value().toUpperCase();
    else if (/^-X./.test(a)) req.method = a.slice(2).toUpperCase();
    else if (a === "-H" || a === "--header") header(value());
    else if (["-d", "--data", "--data-raw", "--json"].includes(a)) {
      const v = value();
      req.body = req.body === null ? v : req.body + "&" + v;
      if (a === "--json") req.headers["content-type"] = "application/json";
    } else if (/^-[sSLfk]+$/.test(a) || ["--silent", "--location", "--compressed"].includes(a)) continue;
    else if (a.startsWith("-")) throw new Error(`curl: option ${a} is not supported here`);
    else req.url = a;
  }
  if (!req.url) throw new Error("curl: no address given");
  if (!/^[a-z]+:\/\//i.test(req.url)) req.url = "https://" + req.url;
  new URL(req.url);
  req.method ||= req.body === null ? "GET" : "POST";
  if (req.body !== null) req.headers["content-type"] ??= "application/x-www-form-urlencoded";
  return req;
}

function parseFilter([name, ...args]) {
  if (name === "head") {
    const n = Number((args.join(" ").match(/\d+/) || ["10"])[0]);
    return (t) => t.split("\n").slice(0, n).join("\n");
  }
  if (name === "grep") {
    const flags = args.filter((a) => a.startsWith("-")).join("");
    const pattern = args.find((a) => !a.startsWith("-"));
    if (!pattern) throw new Error("grep: no pattern given");
    const re = new RegExp(pattern, flags.includes("i") ? "i" : "");
    if (flags.includes("o")) return (t) => [...t.matchAll(new RegExp(re, re.flags + "g"))].map((m) => m[0]).join("\n");
    return (t) => t.split("\n").filter((l) => re.test(l)).join("\n");
  }
  if (name === "sed") {
    const m = args[0]?.match(/^s(.)(.*?)\1(.*?)\1(g?)$/);
    if (!m) throw new Error("sed: only s/find/replace/ works here");
    const re = new RegExp(m[2], m[4]);
    return (t) => t.split("\n").map((l) => l.replace(re, () => m[3])).join("\n");
  }
  if (name === "jq") {
    const raw = args.includes("-r");
    const path = args.find((a) => !a.startsWith("-")) || ".";
    return (t) => jq(JSON.parse(t), path)
      .map((v) => (raw && typeof v === "string" ? v : JSON.stringify(v, null, 2) ?? "null")).join("\n");
  }
  throw new Error(`${name || "|"}: only grep, head, sed and jq work after a pipe`);
}

function jq(value, path) {
  let vals = [value];
  const steps = path.replace(/\s*\|\s*/g, "").match(/\.?[A-Za-z_]\w*|\.?\[\d*\]|\./g) || [];
  if (steps.join("") !== path.replace(/\s*\|\s*/g, "")) throw new Error("jq: only simple paths such as .[].title work here");
  for (const s of steps) {
    if (s === ".") continue;
    if (s.endsWith("[]")) vals = vals.flatMap((v) => Object.values(v ?? {}));
    else if (s.endsWith("]")) vals = vals.map((v) => v?.[Number(s.match(/\d+/)[0])]);
    else vals = vals.map((v) => v?.[s.replace(".", "")]);
  }
  return vals;
}
