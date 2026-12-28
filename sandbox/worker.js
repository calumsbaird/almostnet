import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import SHELL from "./shell.py.js";
import PAGE from "./page.html.js";

// Sites the core proxy decides on. Other sites: reads pass through, writes are refused.
const CORE_HOSTS = /(^|\.)(github\.com|wikipedia\.org)$/;
const READ = new Set(["GET", "HEAD", "OPTIONS"]);
const MAX_LIFE = 60 * 60 * 1000;
const enc = new TextEncoder();

async function mac(env, text) {
  const key = await crypto.subtle.importKey("raw", enc.encode(env.TOKEN_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
  return { key, text: enc.encode(text) };
}
async function mint(env, session, hours) {
  if (!/^[\w-]{1,40}$/.test(session)) throw new Error("bad session name");
  const body = `${session}.${Date.now() + hours * 3600e3}`;
  const { key, text } = await mac(env, body);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, text));
  return `${body}.${[...sig].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}
async function verify(env, token) {
  const [session, exp, sig] = (token || "").split(".");
  if (!sig || !/^[0-9a-f]{64}$/.test(sig) || !(Number(exp) > Date.now())) return null;
  const { key, text } = await mac(env, `${session}.${exp}`);
  const ok = await crypto.subtle.verify("HMAC", key, Uint8Array.from(sig.match(/../g), (h) => parseInt(h, 16)), text);
  return ok ? session : null;
}

const b64 = (bytes) => { let s = ""; for (let i = 0; i < bytes.length; i += 32768) s += String.fromCharCode(...bytes.subarray(i, i + 32768)); return btoa(s); };

// Text bodies go as text, so the core can read them. Only binary ones (git) go as base64.
const encodeBody = (bytes) => {
  try { return { body: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes) }; }
  catch { return { body: b64(bytes), bodyEncoding: "base64" }; }
};

// Every HTTP(S) request from a container lands here. props = { session, side }
export class Outbound extends WorkerEntrypoint {
  async fetch(request) {
    const { session, side } = this.ctx.props;
    const url = new URL(request.url);
    const read = READ.has(request.method);
    const log = (decision, reason, status) => {
      if (side === "proxied") this.ctx.waitUntil(this.env.SHELL.getByName(`${session}:proxied`).record({ at: Date.now(), method: request.method, url: request.url, decision, reason, status }));
    };
    const core = CORE_HOSTS.test(url.hostname);
    if (side === "real" && !core) {
      if (!read) return new Response("[not sent: AlmostNet never sends writes to the real site]\n", { status: 403 });
      return this.real(request);
    }
    if (core) {
      // The real side asks under its own session name, so it never sees or changes the saved fakes.
      const r = await this.env.CORE.fetch("https://proxy/fetch", {
        method: "POST",
        headers: { "content-type": "application/json", "x-almostnet-key": this.env.CORE_KEY },
        body: JSON.stringify({ session: side === "real" ? `${session}-real` : session, url: request.url, method: request.method, headers: Object.fromEntries(request.headers), ...(read ? {} : encodeBody(new Uint8Array(await request.arrayBuffer()))) }),
      });
      if (!r.ok) { log("refuse", `Proxy error ${r.status}`, 502); return new Response("[AlmostNet proxy error]\n", { status: 502 }); }
      const { proxied, real, decision, reason } = await r.json();
      const out = side === "real" ? real : proxied;
      if (!out && read) return new Response("[does not exist on the real site]\n", { status: 404 });
      if (!out) return new Response("[not sent: AlmostNet never sends writes to the real site]\n", { status: 403 });
      log(decision, reason, out.status);
      const h = new Headers(out.headers);
      for (const k of ["content-encoding", "content-length", "transfer-encoding"]) h.delete(k);
      return new Response([204, 304].includes(out.status) ? null : out.bodyEncoding === "base64" ? Uint8Array.from(atob(out.body), (c) => c.charCodeAt(0)) : out.body, { status: out.status, headers: h });
    }
    if (!read) {
      log("refuse", "Unknown write, not sent", 403);
      return new Response("[AlmostNet refused this write; nothing was sent]\n", { status: 403 });
    }
    const res = await this.real(request);
    log("pass", "Read, passed through", res.status);
    return res;
  }
  async real(request) {
    const url = new URL(request.url);
    const headers = new Headers(request.headers);
    headers.delete("host");
    const res = await fetch(url, { method: request.method, headers, redirect: "manual" });
    const h = new Headers(res.headers);
    for (const k of ["content-encoding", "content-length", "transfer-encoding"]) h.delete(k);
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
  }
}

// One container per session and side.
export class Shell extends DurableObject {
  async up(session, side) {
    const c = this.ctx.container;
    if (!c.running) {
      const handler = this.ctx.exports.Outbound({ props: { session, side } });
      await c.interceptAllOutboundHttp(handler);
      await c.interceptOutboundHttps("*", handler);
      c.start({ entrypoint: ["python3", "-u", "-c", SHELL], enableInternet: false });
      this.failed = null;
      this.ctx.waitUntil(c.monitor().catch((e) => { this.failed = String(e); }));
      await this.ctx.storage.setAlarm(Date.now() + MAX_LIFE);
    }
    await c.setInactivityTimeout(2 * 60 * 1000);
    for (let i = 0; i < 150; i++) {
      try {
        const r = await c.getTcpPort(8080).fetch("http://container/health", { signal: AbortSignal.timeout(1000) });
        await r.body?.cancel();
        if (r.ok) return;
      } catch (e) { this.last = String(e); }
      if (this.failed) break;
      await scheduler.wait(300);
    }
    throw new Error(`container not ready: ${this.failed || this.last}`);
  }
  async fetch(request) {
    const url = new URL(request.url);
    try {
      this.starting ??= this.up(url.searchParams.get("session"), url.searchParams.get("side")).finally(() => { this.starting = null; });
      await this.starting;
    } catch (e) { return new Response(e.message, { status: 503 }); }
    return this.ctx.container.getTcpPort(8080).fetch(new Request("http://container/", request));
  }
  async record(entry) {
    const log = (await this.ctx.storage.get("log")) || [];
    log.push(entry);
    await this.ctx.storage.put("log", log.slice(-200));
  }
  async log() { return (await this.ctx.storage.get("log")) || []; }
  async alarm() { if (this.ctx.container.running) await this.ctx.container.destroy(); }
}

// For other Workers in this account, through a service binding with entrypoint "Embed". Not reachable from the internet.
export class Embed extends WorkerEntrypoint {
  async url(session, hours = 2) { return `${this.env.ORIGIN}/?t=${await mint(this.env, session, Math.min(hours, 24))}&bare=1`; }
  async log(session) { return this.env.SHELL.getByName(`${session}:proxied`).log(); }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const session = await verify(env, url.searchParams.get("t"));
    if (!session) return new Response("This terminal needs a valid link.", { status: 401 });
    if (url.pathname === "/") return new Response(PAGE, { headers: { "content-type": "text/html; charset=utf-8", "referrer-policy": "no-referrer", "cache-control": "no-store" } });
    if (url.pathname === "/log") return Response.json(await env.SHELL.getByName(`${session}:proxied`).log());
    if (url.pathname === "/ws") {
      const side = url.searchParams.get("side");
      if (!["proxied", "real"].includes(side) || request.headers.get("upgrade") !== "websocket") return new Response("bad request", { status: 400 });
      return env.SHELL.getByName(`${session}:${side}`).fetch(new Request(`https://shell/?session=${session}&side=${side}`, request));
    }
    return new Response("not found", { status: 404 });
  },
};
