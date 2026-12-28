// Sits between a Chrome browser and the network using the DevTools protocol.
// Works with any WebSocket already connected to a browser-level endpoint.
import { decide } from './github.js';

const bytes = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
const decode = (b64) => new TextDecoder().decode(bytes(b64));
function encode(text) {
  let out = '';
  const data = new TextEncoder().encode(text);
  for (let i = 0; i < data.length; i += 32768) out += String.fromCharCode(...data.subarray(i, i + 32768));
  return btoa(out);
}
const headerList = (headers) => Object.entries(headers).map(([name, value]) => ({ name, value: String(value) }));
const header = (headers, name) => Object.entries(headers || {}).find(([k]) => k.toLowerCase() === name)?.[1];

export class Cdp {
  constructor(ws) {
    this.ws = ws; this.next = 0; this.waiting = new Map(); this.handlers = {};
    ws.addEventListener('message', (event) => {
      const m = JSON.parse(typeof event.data === 'string' ? event.data : new TextDecoder().decode(event.data));
      if (m.id) {
        const w = this.waiting.get(m.id);
        this.waiting.delete(m.id);
        if (m.error) w?.reject(new Error(m.error.message)); else w?.resolve(m.result);
      } else this.handlers[m.method]?.(m.params, m.sessionId);
    });
    ws.addEventListener('close', () => { for (const w of this.waiting.values()) w.reject(new Error('browser disconnected')); this.waiting.clear(); });
  }
  on(method, fn) { this.handlers[method] = fn; }
  send(method, params = {}, sessionId) {
    const id = ++this.next;
    return new Promise((resolve, reject) => {
      this.waiting.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params, sessionId }));
    });
  }
}

/** Every page, frame and worker is paused as it opens until its requests are being checked. */
export async function intercept(cdp, { state, template, onDecision }) {
  const attach = { autoAttach: true, waitForDebuggerOnStart: true, flatten: true };

  const seen = new Set();
  cdp.on('Target.targetDestroyed', ({ targetId }) => seen.delete(targetId));
  cdp.on('Target.attachedToTarget', async ({ sessionId, targetInfo }) => {
    const send = (method, params) => cdp.send(method, params, sessionId);
    // A second connection to the same page would edit its pages twice.
    if (seen.has(targetInfo.targetId)) return send('Runtime.runIfWaitingForDebugger').catch(() => {});
    seen.add(targetInfo.targetId);
    try {
      await send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
      await send('Network.enable', {});
      await send('Network.setCacheDisabled', { cacheDisabled: true });
      await send('Network.setBypassServiceWorker', { bypass: true }).catch(() => {});
      await send('Target.setAutoAttach', attach);
    } catch (error) {
      // Targets such as workers without their own network go through the page that owns them.
      if (['page', 'iframe'].includes(targetInfo.type)) {
        await cdp.send('Target.closeTarget', { targetId: targetInfo.targetId }).catch(() => {});
        return;
      }
    }
    await send('Runtime.runIfWaitingForDebugger').catch(() => {});
  });

  cdp.on('Fetch.requestPaused', async (event, sessionId) => {
    const send = (method, params) => cdp.send(method, { requestId: event.requestId, ...params }, sessionId);
    try {
      await answer(event, send, sessionId);
    } catch (error) {
      onDecision({ action: 'refuse', method: event.request.method, url: event.request.url, reason: `error: ${error.message}` });
      await send('Fetch.failRequest', { errorReason: 'Failed' }).catch(() => {});
    }
  });

  const pending = new Map();
  async function answer(event, send, sessionId) {
    if (event.responseStatusCode !== undefined || event.responseErrorReason) {
      const change = pending.get(event.requestId);
      pending.delete(event.requestId);
      const type = event.responseHeaders?.find((h) => h.name.toLowerCase() === 'content-type')?.value || '';
      if (!change) return send('Fetch.continueResponse');
      const ok = event.responseStatusCode === 200;
      if (!ok && change.action !== 'fake') return send('Fetch.continueResponse');
      const { body, base64Encoded } = ok ? await send('Fetch.getResponseBody') : { body: '' };
      const text = change.edit(base64Encoded ? decode(body) : body, type);
      if (change.action === 'fake') {
        // Not the real page's headers: its script policy only allows the scripts of that exact page.
        return send('Fetch.fulfillRequest', { responseCode: 200, body: encode(text), responseHeaders: headerList({ 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }) });
      }
      const drop = /^(content-length|content-encoding|transfer-encoding|etag|cache-control)$/i;
      return send('Fetch.fulfillRequest', {
        responseCode: 200, body: encode(text),
        responseHeaders: [...event.responseHeaders.filter((h) => !drop.test(h.name)), { name: 'cache-control', value: 'no-store' }],
      });
    }

    const { method, url, headers, postData, postDataEntries } = event.request;
    const body = postDataEntries?.map((e) => decode(e.bytes || '')).join('') ?? postData ?? '';
    const request = { method, url, body, accept: header(headers, 'accept') || '', type: event.resourceType };
    await state.refresh?.(request);
    const result = await decide(request, state, template);
    onDecision({ action: result.action, method, url, reason: result.reason, type: event.resourceType });

    if (result.action === 'real') return send('Fetch.continueRequest');
    if (result.edit) {
      pending.set(event.requestId, result);
      return send('Fetch.continueRequest', { interceptResponse: true, url: result.source });
    }
    if (result.navigate) {
      await send('Fetch.failRequest', { errorReason: 'Aborted' });
      return cdp.send('Page.navigate', { url: result.navigate }, sessionId);
    }
    const { status, headers: h, body: text } = result.response;
    return send('Fetch.fulfillRequest', { responseCode: status, responseHeaders: headerList(h), body: encode(text) });
  }

  await cdp.send('Target.setAutoAttach', attach);
}
