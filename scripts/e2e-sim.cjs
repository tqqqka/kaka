// Сквозная проверка в режиме симуляции: галерея → съёмка всех точек → сшивание → просмотр.
// Запуск: npm run build && npx vite preview --port 4173 &  node scripts/e2e-sim.cjs [папка-для-скриншотов]
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

const BASE = process.env.BASE_URL || 'http://localhost:4173/';
const out = process.argv[2] || path.join(__dirname, '..', 'test-results');
fs.mkdirSync(out, { recursive: true });

(async () => {
  const browser = await chromium.launch({ args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: Number(process.env.DSF || 1) });
  page.on('console', (m) => m.type() === 'error' && console.log('[console]', m.text()));
  page.on('pageerror', (e) => console.log('[pageerror]', e.message));
  const snap = (name) => page.screenshot({ path: path.join(out, `${name}.png`) });

  await page.goto(BASE + '?sim=1#/');
  await page.waitForSelector('.card:not(.skeleton)', { timeout: 60000 });
  await page.waitForTimeout(300);
  await snap('1-gallery');

  await page.click('.fab');
  await page.waitForSelector('.capture-intro');
  await snap('2-capture-intro');

  await page.click('.capture-intro .btn.primary');
  await page.waitForFunction(() => window.__pano, null, { timeout: 30000 });
  await page.waitForTimeout(500);
  await snap('3-capture-start');

  const targets = await page.evaluate(() => window.__pano.targets());
  console.log('точек в плане:', targets.length);
  const t0 = Date.now();
  for (const t of targets) {
    await page.evaluate(([y, p]) => window.__pano.lookAt(y, p), [t.yaw, t.pitch]);
    await page.waitForFunction((id) => window.__pano?.targets().find((x) => x.id === id)?.done !== false, t.id, {
      timeout: 15000,
    });
    if (t.id === 9) {
      // повернёмся между точками, чтобы увидеть «раскрашенную» сферу и стрелку
      await page.evaluate(([y, p]) => window.__pano.lookAt(y, p), [t.yaw + 20, t.pitch + 10]);
      await page.waitForTimeout(400);
      await snap('4-capture-progress');
    }
    if (t.stage === 1 && targets.filter((x) => x.stage === 1).indexOf(t) === 3) {
      await page.evaluate(([y, p]) => window.__pano.lookAt(y - 15, p - 5), [t.yaw, t.pitch]);
      await page.waitForTimeout(400);
      await snap('5-capture-upper');
    }
  }
  console.log(`съёмка: ${((Date.now() - t0) / 1000).toFixed(1)} с`);

  await page.waitForSelector('.stitching', { timeout: 10000 });
  await page.waitForTimeout(1500);
  await snap('6-stitching');
  const s0 = Date.now();
  await page.waitForFunction(() => location.hash.startsWith('#/view/'), null, { timeout: 180000 });
  console.log(`сшивание: ${((Date.now() - s0) / 1000).toFixed(1)} с`);
  await page.waitForSelector('.viewer-gl', { timeout: 30000 });
  await page.waitForTimeout(1200);
  await snap('7-viewer');

  // достаём готовую панораму из IndexedDB
  const id = await page.evaluate(() => location.hash.split('/').pop());
  const b64 = await page.evaluate(async (id) => {
    const db = await new Promise((r, j) => {
      const q = indexedDB.open('panorama360');
      q.onsuccess = () => r(q.result);
      q.onerror = () => j(q.error);
    });
    const rec = await new Promise((r) => {
      const q = db.transaction('panoramas').objectStore('panoramas').get(id);
      q.onsuccess = () => r(q.result);
    });
    const buf = new Uint8Array(await rec.image.arrayBuffer());
    let s = '';
    for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode(...buf.subarray(i, i + 0x8000));
    return btoa(s);
  }, id);
  const jpg = Buffer.from(b64, 'base64');
  fs.writeFileSync(path.join(out, 'panorama.jpg'), jpg);
  console.log('панорама:', jpg.length, 'байт; XMP GPano:', jpg.includes(Buffer.from('GPano:ProjectionType')));

  await page.click('.viewer-top .icon-btn');
  await page.waitForSelector('.card:not(.skeleton)');
  await page.waitForTimeout(300);
  await snap('8-gallery-after');
  await browser.close();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
