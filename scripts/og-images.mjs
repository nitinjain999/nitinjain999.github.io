#!/usr/bin/env node
// Makes the 1200x630 link-preview image (Open Graph) for blog posts.
//
//   npm run og                every post with a lead diagram but no preview yet
//   npm run og -- <slug> ...  just these posts, remade even if they exist
//   npm run og -- --all       every post with a lead diagram, remade
//
// Each image is written to public/assets/og/<slug>.png. The post page uses it when
// it exists and falls back to the profile photo when it doesn't (see
// src/pages/blog/[...slug].astro). A post needs `image:` in its frontmatter; drafts
// and posts without one are skipped. Commit the PNGs with the post.
//
// Needs Google Chrome or Chromium. Set CHROME_PATH if it isn't found on its own.

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const blogDir = join(root, 'src/content/blog');
const outDir = join(root, 'public/assets/og');
const fontFile = join(root, 'node_modules/@fontsource-variable/familjen-grotesk/files/familjen-grotesk-latin-wght-normal.woff2');
const W = 1200, H = 630;

// ---- posts -------------------------------------------------------------------

// Reads the few frontmatter keys this script needs. Values are plain, "double" or
// 'single' quoted YAML scalars, which is all the blog uses.
function frontmatter(text) {
  const block = text.match(/^---\r?\n([\s\S]*?)\r?\n---/)?.[1] ?? '';
  const get = (key) => {
    const raw = block.match(new RegExp(`^${key}:[ \\t]*(.*)$`, 'm'))?.[1]?.trim();
    if (!raw) return undefined;
    if (raw.startsWith('"')) return JSON.parse(raw);
    if (raw.startsWith("'")) return raw.slice(1, -1).replace(/''/g, "'");
    return raw;
  };
  return { title: get('title'), image: get('image'), draft: get('draft') === 'true' };
}

function posts() {
  return readdirSync(blogDir, { recursive: true })
    .filter((f) => f.endsWith('.md'))
    .map((f) => {
      const slug = relative(blogDir, join(blogDir, f)).slice(0, -3).split(sep).join('/');
      return { slug, ...frontmatter(readFileSync(join(blogDir, f), 'utf8')) };
    })
    .sort((a, b) => a.slug.localeCompare(b.slug));
}

const escapeHtml = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

// Same layout as the site: name and title on the left, the post's diagram on the right.
function card(post) {
  const font = pathToFileURL(fontFile).href;
  const img = pathToFileURL(join(root, 'public', post.image)).href;
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
@font-face { font-family: FG; src: url("${font}") format("woff2"); font-weight: 400 700; }
html,body { margin:0; width:${W}px; height:${H}px; background:#080810; overflow:hidden; }
.wrap { display:grid; grid-template-columns: 470px 1fr; gap:48px; height:${H}px; box-sizing:border-box; padding:64px; font-family: FG, sans-serif; }
.left { display:flex; flex-direction:column; justify-content:space-between; }
.who { color:#A3ADC2; font-size:26px; font-weight:500; }
h1 { color:#E9EDF5; font-size:58px; line-height:1.08; font-weight:650; letter-spacing:-0.02em; margin:0; }
.site { color:#00B4D8; font-size:24px; font-weight:600; }
.panel { border:1px solid #26304A; border-radius:14px; overflow:hidden; background:#0b0b14; }
.panel img { width:100%; height:100%; object-fit:cover; object-position: left top; display:block; }
</style></head><body><div class="wrap"><div class="left">
<div class="who">Nitin Jain, Principal Platform Engineer</div>
<h1>${escapeHtml(post.title)}</h1>
<div class="site">nitinjain999.github.io</div>
</div><div class="panel"><img src="${img}" alt=""></div></div></body></html>`;
}

// ---- headless Chrome over the DevTools protocol ---------------------------------

function findChrome() {
  const candidates = [process.env.CHROME_PATH, 'google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].filter(Boolean);
  const found = candidates.find((c) => spawnSync(c, ['--version'], { stdio: 'ignore' }).status === 0);
  if (!found) throw new Error('Chrome not found. Install Google Chrome or Chromium, or set CHROME_PATH.');
  return found;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function openBrowser(profile) {
  const chrome = spawn(findChrome(), [
    '--headless=new', '--disable-gpu', '--hide-scrollbars', '--allow-file-access-from-files',
    '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank',
  ], { stdio: 'ignore' });
  const portFile = join(profile, 'DevToolsActivePort');
  for (let i = 0; i < 100 && !existsSync(portFile); i++) await sleep(100);
  if (!existsSync(portFile)) { chrome.kill(); throw new Error('Chrome did not start its DevTools endpoint.'); }
  const [port, path] = readFileSync(portFile, 'utf8').trim().split('\n');

  const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`);
  await new Promise((ok, fail) => { ws.onopen = ok; ws.onerror = () => fail(new Error('DevTools connection failed.')); });
  let id = 0;
  const pending = new Map(), listeners = new Set();
  ws.onmessage = ({ data }) => {
    const msg = JSON.parse(data);
    if (msg.id && pending.has(msg.id)) {
      const { ok, fail } = pending.get(msg.id); pending.delete(msg.id);
      msg.error ? fail(new Error(msg.error.message)) : ok(msg.result);
    } else listeners.forEach((fn) => fn(msg));
  };
  const send = (method, params = {}, sessionId) => new Promise((ok, fail) => {
    pending.set(++id, { ok, fail });
    ws.send(JSON.stringify({ id, method, params, ...(sessionId && { sessionId }) }));
  });
  const once = (method, sessionId) => new Promise((ok) => {
    const fn = (m) => { if (m.method === method && m.sessionId === sessionId) { listeners.delete(fn); ok(m.params); } };
    listeners.add(fn);
  });
  const close = () => { ws.close(); chrome.kill(); };
  return { send, once, close };
}

async function render(browser, htmlFile, pngFile) {
  const { send, once } = browser;
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  try {
    await send('Page.enable', {}, sessionId);
    await send('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: 1, mobile: false }, sessionId);
    const loaded = once('Page.loadEventFired', sessionId);
    await send('Page.navigate', { url: pathToFileURL(htmlFile).href }, sessionId);
    await loaded;
    // Wait for the font and the diagram, and fail rather than ship a fallback font.
    const { result, exceptionDetails } = await send('Runtime.evaluate', {
      expression: `document.fonts.ready
        .then(() => Promise.all([...document.images].map((i) => i.decode())))
        .then(() => document.fonts.check('650 58px FG'))`,
      awaitPromise: true, returnByValue: true,
    }, sessionId);
    if (exceptionDetails) throw new Error('the diagram image did not load');
    if (result.value !== true) throw new Error('the Familjen Grotesk font did not load (run npm ci first)');
    const { data } = await send('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width: W, height: H, scale: 1 } }, sessionId);
    writeFileSync(pngFile, Buffer.from(data, 'base64'));
  } finally {
    await send('Target.closeTarget', { targetId });
  }
}

// ---- main -----------------------------------------------------------------------

const args = process.argv.slice(2);
const all = args.includes('--all');
const slugs = args.filter((a) => !a.startsWith('--'));
const known = posts();

for (const s of slugs) if (!known.some((p) => p.slug === s)) {
  console.error(`No post "${s}" in src/content/blog. Posts: ${known.map((p) => p.slug).join(', ')}`);
  process.exit(1);
}

const todo = known.filter((p) => {
  const wanted = slugs.length ? slugs.includes(p.slug) : true;
  if (!wanted) return false;
  if (p.draft) { console.log(`skip ${p.slug}: draft`); return false; }
  if (!p.image) { console.log(`skip ${p.slug}: no image in frontmatter, so the page shares the profile photo`); return false; }
  if (!p.title) { console.log(`skip ${p.slug}: no title in frontmatter`); return false; }
  if (!existsSync(join(root, 'public', p.image))) throw new Error(`${p.slug}: image ${p.image} is not in public/`);
  return slugs.length || all || !existsSync(join(outDir, `${p.slug}.png`));
});

if (!todo.length) {
  console.log('Every post with a diagram already has a preview. Use --all or name a slug to remake one.');
  process.exit(0);
}
if (!existsSync(fontFile)) throw new Error('Font not found in node_modules. Run npm ci first.');

mkdirSync(outDir, { recursive: true });
const work = mkdtempSync(join(tmpdir(), 'og-images-'));
const browser = await openBrowser(join(work, 'profile'));
try {
  for (const post of todo) {
    const html = join(work, `${post.slug.replaceAll('/', '__')}.html`);
    const png = join(outDir, `${post.slug}.png`);
    mkdirSync(dirname(png), { recursive: true });
    writeFileSync(html, card(post));
    await render(browser, html, png);
    console.log(`wrote ${relative(root, png)}`);
  }
} finally {
  browser.close();
  await sleep(300);
  rmSync(work, { recursive: true, force: true });
}
