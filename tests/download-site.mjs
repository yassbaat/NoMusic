// Smoke-test both languages under a project subpath, locally or on GitHub Pages.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer-core';
import { chromePath } from '../tools/chrome.mjs';

const site = fileURLToPath(new URL('../docs/site/', import.meta.url));
const manifest = JSON.parse(await readFile(new URL('../extension/manifest.json', import.meta.url)));
const release = `https://github.com/yassbaat/NoMusic/releases/download/v${manifest.version}/`;
let base = process.argv[2];
let server;
if (!base) {
  server = createServer(async (req, res) => {
    const path = new URL(req.url, 'http://localhost').pathname;
    const file = resolve(site, '.' + path.slice('/NoMusic'.length) + (path.endsWith('/') ? 'index.html' : ''));
    if (!path.startsWith('/NoMusic/') || !file.startsWith(resolve(site) + sep)) return res.writeHead(404).end();
    try {
      const bytes = await readFile(file);
      const type = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png' }[extname(file)];
      res.writeHead(200, { 'Content-Type': type || 'application/octet-stream' }).end(bytes);
    } catch { res.writeHead(404).end(); }
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = `http://127.0.0.1:${server.address().port}/NoMusic/`;
}
let browser;
try {
  browser = await puppeteer.launch({ executablePath: chromePath(), headless: true, args: ['--no-first-run'] });
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('response', res => { if (res.status() >= 400) errors.push(`${res.status()} ${res.url()}`); });
  for (const [lang, path, other] of [['en', '', 'ar/'], ['ar', 'ar/', '']]) {
    for (const width of [320, 768, 1366]) {
      await page.setViewport({ width, height: 900 });
      const response = await page.goto(new URL(path, base).href, { waitUntil: 'networkidle0' });
      assert.equal(response.status(), 200);
      const state = await page.evaluate(() => ({ lang: document.documentElement.lang, rtl: getComputedStyle(document.body).direction === 'rtl',
        overflow: document.documentElement.scrollWidth > innerWidth, links: Array.from(document.links, a => a.href),
        missingTargets: Array.from(document.querySelectorAll('a[href^="#"]'), a => a.hash.slice(1)).filter(id => !document.getElementById(id)),
        text: document.body.innerText }));
      assert.equal(state.lang, lang);
      assert.equal(state.rtl, lang === 'ar');
      assert.equal(state.overflow, false, `${lang}: overflow at ${width}px`);
      assert.deepEqual(state.missingTargets, []);
      assert.ok(state.links.includes(new URL(other, base).href), `${lang}: language switch`);
      assert.ok(state.links.includes(`${release}musicless-${manifest.version}.zip`), `${lang}: versioned download`);
      assert.ok(state.links.includes(`${release}SHA256SUMS`), `${lang}: release checksum`);
      assert.match(state.text, /chrome:\/\/extensions/);
      console.log(`OK: ${lang} at ${width}px`);
    }
  }
  assert.deepEqual(errors, []);
} finally {
  await browser?.close();
  server?.close();
}
