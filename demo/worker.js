// Demo page backend. Serves the static page and forwards /api/* to the
// AlmostNet proxy, keeping the proxy key on this side.
//
// Bindings: ASSETS (static files), DEMO_KEY (link key for this page),
// PROXY (service binding to the proxy Worker), PROXY_KEY, and SANDBOX (service
// binding to the terminal Worker, entrypoint Embed) and BROWSER (service binding
// to the browser Worker, which shares PROXY_KEY).

const ROUTES = {
  "/api/fetch": "POST",
  "/api/log": "GET",
  "/api/state": "GET",
  "/api/reset": "POST",
  "/api/browser/start": "POST",
  "/api/browser/open": "POST",
  "/api/browser/stop": "POST",
  "/api/browser/log": "GET",
};

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // The page can send requests to the proxy, so it is only open to people
    // with the link. The key moves from the URL into a cookie on first visit.
    if (env.DEMO_KEY && url.searchParams.get("k") === env.DEMO_KEY) {
      return new Response(null, {
        status: 302,
        headers: {
          location: url.pathname,
          "set-cookie": `demo=${env.DEMO_KEY}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=2592000`,
        },
      });
    }
    const cookies = (request.headers.get("cookie") || "").split(/;\s*/);
    if (!env.DEMO_KEY || !cookies.includes(`demo=${env.DEMO_KEY}`)) {
      return new Response("Open this demo with the full link you were given.", { status: 401 });
    }

    if (!url.pathname.startsWith("/api/")) return env.ASSETS.fetch(request);
    if (url.pathname === "/api/config") return json({ live: Boolean(env.PROXY) });

    if (url.pathname === "/api/shell" && request.method === "POST") {
      const { session } = await request.json();
      if (!/^[A-Za-z0-9_-]{1,40}$/.test(session)) return json({ error: "Bad session" }, 400);
      return json({ url: await env.SANDBOX.url(session, 2) });
    }
    if (ROUTES[url.pathname] !== request.method) return json({ error: "Not found" }, 404);
    if (!env.PROXY) return json({ error: "The proxy is not connected" }, 503);

    const browser = url.pathname.startsWith("/api/browser/");
    const path = url.pathname.slice(browser ? "/api/browser".length : "/api".length);
    const upstream = await (browser ? env.BROWSER : env.PROXY).fetch(
      new Request("https://almostnet" + path + url.search, {
        method: request.method,
        headers: { "content-type": "application/json", "x-almostnet-key": env.PROXY_KEY },
        body: request.method === "POST" ? await request.text() : undefined,
      }),
    );
    return new Response(upstream.body, {
      status: upstream.status,
      headers: {
        "content-type": upstream.headers.get("content-type") || "application/json",
        "cache-control": "no-store",
      },
    });
  },
};
