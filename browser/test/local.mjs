// Runs the interception against a local Chrome and real GitHub pages. Never logs in.
// usage: node test/local.mjs <screenshot folder>
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import assert from 'node:assert';
import { Cdp, intercept } from '../src/intercept.js';
import { newState, addPull } from '../src/github.js';

const out = process.argv[2] || 'shots';
mkdirSync(out, { recursive: true });
const REPO = 'https://github.com/calumsbaird/almostnet-demoapp';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function browser(port, setup) {
  const args = ['--headless=new', '--no-sandbox', `--remote-debugging-port=${port}`, `--user-data-dir=/tmp/almostnet-${port}-${Date.now()}`, '--window-size=1280,1000', 'about:blank'];
  if (process.env.HTTPS_PROXY) args.unshift(`--proxy-server=${process.env.HTTPS_PROXY}`);
  const child = spawn(process.env.CHROME || 'google-chrome', args, { stdio: 'ignore' });
  let info;
  for (let i = 0; i < 50 && !info; i++) { await sleep(200); info = await fetch(`http://127.0.0.1:${port}/json/version`).then((r) => r.json()).catch(() => null); }
  const ws = new WebSocket(info.webSocketDebuggerUrl);
  await new Promise((r) => ws.addEventListener('open', r));
  const cdp = new Cdp(ws);
  await setup?.(cdp);
  const { targetInfos } = await cdp.send('Target.getTargets');
  const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: targetInfos.find((t) => t.type === 'page').targetId, flatten: true });
  const js = async (expression) => (await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId)).result.value;
  const until = async (expression, ms = 12000) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(200)) if (await js(`!!(${expression})`).catch(() => false)) return sleep(700);
    console.log('timed out waiting for', expression);
  };
  return {
    js, until, close: () => child.kill(),
    go: async (url) => { await js('window.old=1'); await cdp.send('Page.navigate', { url }, sessionId); await until("!window.old && document.readyState==='complete'"); },
    shot: async (name) => writeFileSync(`${out}/${name}.png`, Buffer.from((await cdp.send('Page.captureScreenshot', {}, sessionId)).data, 'base64')),
  };
}

const state = newState(), log = [];
const left = await browser(9331, (cdp) => intercept(cdp, { state, template: readFileSync(new URL('../src/template.html', import.meta.url), 'utf8'), onDecision: (d) => log.push(d) }));
const right = await browser(9332);
try {
  await left.go(`${REPO}/pulls`);
  await left.shot('1-list-before');
  assert.ok(log.some((d) => d.url === `${REPO}/pulls` && d.action === 'real'), 'the list is real until something is faked');
  const tabCount = `+(document.querySelector('a[href$="/pulls"] [data-component="counter"]')?.innerText.match(/\\d+/)?.[0] || 0)`;
  const before = await left.js(tabCount);
  await left.go(`${REPO}/compare`);
  await left.shot('2-form');
  await left.js(`document.querySelector('[name=head]').value='add-greeting';document.querySelector('[name=title]').value='Add a friendly <greeting>';document.querySelector('[name=body]').value='Says hello.\\n\\nSecond paragraph.';document.querySelector('form[action$="/pull/create"] button').click()`);
  await left.until("/pull.\\d+$/.test(location.pathname) && document.readyState==='complete'");
  await left.shot('3-pull');
  const pullUrl = await left.js('location.href');
  await left.until(`${tabCount} === ${before + 1}`);
  assert.equal(await left.js(tabCount), before + 1, 'the tab counts real and simulated');
  const text = await left.js('document.body.innerText');
  assert.match(pullUrl, /^https:\/\/github\.com\/calumsbaird\/almostnet-demoapp\/pull\/\d+$/);
  for (const want of ['Add a friendly <greeting>', 'Second paragraph.', 'add-greeting']) assert.ok(text.includes(want), want);
  await left.js(`document.querySelector('#almostnet-comment').value='Looks good to me';document.querySelector('form[action$="/comment"] button').click()`);
  await left.until("document.body.innerText.includes('Looks good to me') && document.readyState==='complete'");
  assert.ok((await left.js('document.body.innerText')).includes('Looks good to me'));
  await left.shot('4-comment');
  await left.go(`${REPO}/pulls`);
  assert.ok((await left.js('document.body.innerText')).includes('Add a friendly <greeting>'), 'fake pull request is in the list');
  assert.equal(await left.js("document.body.innerText.split('Add a friendly <greeting>').length-1"), 1, 'listed once');
  await left.shot('5-list-after');
  await left.js(`[...document.querySelectorAll('a')].find(a=>a.textContent.includes('friendly')).click()`);
  await left.until("document.body.innerText.includes('Looks good to me')");
  await left.shot('6-clicked');
  assert.ok((await left.js('document.body.innerText')).includes('Looks good to me'), 'clicking through from the list works');
  await right.go(`${REPO}/pulls`);
  assert.ok(!(await right.js('document.body.innerText')).includes('friendly'), 'real GitHub does not list it');
  await right.shot('7-real-list');
  await right.go(pullUrl);
  await right.shot('8-real-pull');
  console.log('real side at the same address:', await right.js('location.href+" | "+document.title'));
  const cap = 'https://en.wikipedia.org/wiki/Capybara';
  await Promise.all([left.go(cap), right.go(cap)]);
  await left.shot('9-capybara');
  assert.match(await left.js('document.body.innerText'), /smallest living rodent/);
  assert.match(await right.js('document.body.innerText'), /largest living rodent/);
  assert.doesNotMatch(await left.js('document.body.innerText'), /largest living rodent/);
  assert.equal(await left.js(`fetch('/w/api.php',{method:'POST',body:'x'}).then(r=>r.status)`), 403, 'Wikipedia writes are refused');
  console.log('ok');
} finally {
  writeFileSync(`${out}/log.txt`, log.map((d) => `${d.action.padEnd(6)} ${d.method} ${d.url.slice(0, 150)}  (${d.reason})`).join('\n'));
  left.close(); right.close();
}
