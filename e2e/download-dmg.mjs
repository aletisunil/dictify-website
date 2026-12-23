// E2E: every download button must download the newest Dictify.dmg directly.
//
//   node e2e/download-dmg.mjs [site-url]     (default: http://localhost:4173)
//
// Clicks each button in headless Chrome. Chrome cancels the download as soon as
// it starts, so the run saves no file. Needs Node 22+ and Google Chrome (set
// CHROME_PATH to use a different binary).
//
// Failures this catches:
//   - a button opens a GitHub page, or leaves an extra tab open
//   - a button moves the visitor away from the site
//   - the release has no Dictify.dmg, or it has a different name
//   - the button downloads an older version than the latest release
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SITE = new URL(process.argv[2] ?? 'http://localhost:4173').href;
const CHROME = process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const BUTTONS = ['Download for macOS', 'Download the DMG'];
const TIMEOUT = 20_000;

// The newest version, read from the page that GitHub itself calls "latest".
const latest = await fetch('https://github.com/aletisunil/Dictify/releases/latest', { redirect: 'manual' });
const tag = latest.headers.get('location')?.split('/tag/')[1];
if (!tag) throw new Error(`Could not read the latest release (HTTP ${latest.status})`);

const profile = await mkdtemp(join(tmpdir(), 'dictify-e2e-'));
const chrome = spawn(CHROME, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`,
  '--no-first-run', '--window-size=1280,900', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });

let failed = 0;
try {
  const endpoint = await new Promise((resolve, reject) => {
    let log = '';
    chrome.once('error', reject);
    chrome.once('exit', code => reject(new Error(`Chrome exited early (${code})\n${log}`)));
    chrome.stderr.on('data', chunk => {
      log += chunk;
      const found = log.match(/DevTools listening on (\S+)/);
      if (found) resolve(found[1]);
    });
  });
  const ws = new WebSocket(endpoint);
  await once(ws, 'open');

  let nextId = 0;
  const pending = new Map(), listeners = new Set();
  ws.onmessage = ({ data }) => {
    const msg = JSON.parse(data);
    if (!msg.id) return listeners.forEach(fn => fn(msg));
    const { resolve, reject } = pending.get(msg.id);
    pending.delete(msg.id);
    msg.error ? reject(new Error(msg.error.message)) : resolve(msg.result);
  };
  const send = (method, params = {}, sessionId) => new Promise((resolve, reject) => {
    pending.set(++nextId, { resolve, reject });
    ws.send(JSON.stringify({ id: nextId, method, params, sessionId }));
  });
  const waitFor = (match, what) => new Promise((resolve, reject) => {
    const done = () => { clearTimeout(timer); listeners.delete(check); };
    const check = msg => { const hit = match(msg); if (hit) { done(); resolve(hit); } };
    const timer = setTimeout(() => { done(); reject(new Error(`Timed out: ${what}`)); }, TIMEOUT);
    listeners.add(check);
  });

  await send('Browser.setDownloadBehavior', { behavior: 'deny', eventsEnabled: true });
  await send('Target.setDiscoverTargets', { discover: true });

  for (const label of BUTTONS) {
    const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    const evaluate = async expression =>
      (await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId)).result.value;
    try {
      await send('Page.enable', {}, sessionId);
      await send('Network.enable', {}, sessionId);
      const loaded = waitFor(m => m.sessionId === sessionId && m.method === 'Page.loadEventFired', 'page load');
      await send('Page.navigate', { url: SITE }, sessionId);
      await loaded;

      const point = await evaluate(`(async () => {
        const a = [...document.querySelectorAll('a')].find(a => a.textContent.trim() === ${JSON.stringify(label)});
        if (!a) return null;
        a.scrollIntoView({ block: 'center', behavior: 'instant' });
        await new Promise(r => setTimeout(r, 1200)); // let the reveal animation finish
        const r = a.getBoundingClientRect(), x = r.x + r.width / 2, y = r.y + r.height / 2;
        return a.contains(document.elementFromPoint(x, y)) ? { x, y } : null;
      })()`);
      if (!point) throw new Error('button is missing or covered');

      const redirects = [];
      const track = m => {
        if (m.sessionId === sessionId && m.params?.redirectResponse) redirects.push(m.params.request.url);
      };
      listeners.add(track);
      const outcome = waitFor(m => {
        if (m.method === 'Browser.downloadWillBegin') return { file: m.params.suggestedFilename, url: m.params.url };
        const t = m.params?.targetInfo;
        if (m.method === 'Target.targetInfoChanged' && t.type === 'page' && t.url.startsWith('https://github.com/'))
          return { page: t.url };
      }, 'no download started');
      for (const type of ['mousePressed', 'mouseReleased'])
        await send('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 }, sessionId);
      const result = await outcome;
      listeners.delete(track);

      if (result.page) throw new Error(`opened a page instead of a download: ${result.page}`);
      if (result.file !== 'Dictify.dmg') throw new Error(`downloaded ${result.file}`);
      if (![result.url, ...redirects].some(u => u.endsWith(`/releases/download/${tag}/Dictify.dmg`)))
        throw new Error(`not the latest release (${tag}): ${[result.url, ...redirects].join(' -> ')}`);
      const { targetInfos } = await send('Target.getTargets');
      const extra = targetInfos.filter(t => t.type === 'page' && t.openerId === targetId);
      if (extra.length) throw new Error('left an extra tab open');
      const here = await evaluate('location.href');
      if (here !== SITE) throw new Error(`left the site: ${here}`);
      console.log(`PASS  ${label}: ${result.file} ${tag}, visitor stays on the site`);
    } catch (error) {
      failed++;
      console.log(`FAIL  ${label}: ${error.message}`);
    }
    await send('Target.closeTarget', { targetId });
  }
  ws.close();
} finally {
  if (chrome.exitCode === null && chrome.pid) {
    chrome.removeAllListeners('exit');
    const gone = once(chrome, 'exit');
    chrome.kill();
    await gone;
  }
  await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
process.exitCode = failed ? 1 : 0;
