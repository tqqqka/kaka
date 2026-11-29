// Генерирует иконки и заставку Android-приложения из public/icons/icon.svg.
// Запуск: node scripts/make-android-assets.cjs (нужен Playwright с Chromium)
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const res = path.join(root, 'android', 'app', 'src', 'main', 'res');
const svg = fs.readFileSync(path.join(root, 'public', 'icons', 'icon.svg'), 'utf8');
const round = svg.replace('<rect width="512" height="512" rx="112"', '<circle cx="256" cy="256" r="256"').replace(
  'fill="url(#g)"/>',
  'fill="url(#g)"/>',
);
// только глиф, без фона, с запасом под маску адаптивной иконки
const glyph = svg
  .replace(/<rect[^>]*\/>/, '')
  .replace('<g fill', '<g transform="translate(256 256) scale(.8) translate(-256 -256)"><g fill')
  .replace('fill="#fff"/>\n</svg>', 'fill="#fff"/></g>\n</svg>');

const DENS = { mdpi: 1, hdpi: 1.5, xhdpi: 2, xxhdpi: 3, xxxhdpi: 4 };

(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage();
  const render = async (html, w, h, file) => {
    await page.setViewportSize({ width: w, height: h });
    await page.setContent(`<html><body style="margin:0;background:transparent;overflow:hidden">${html}</body></html>`);
    await page.screenshot({ path: file, omitBackground: true });
  };
  const sized = (s, size) => s.replace('<svg ', `<svg width="${size}" height="${size}" `);

  for (const [d, k] of Object.entries(DENS)) {
    const dir = path.join(res, `mipmap-${d}`);
    await render(sized(svg, 48 * k), 48 * k, 48 * k, path.join(dir, 'ic_launcher.png'));
    await render(sized(round, 48 * k), 48 * k, 48 * k, path.join(dir, 'ic_launcher_round.png'));
    await render(sized(glyph, 108 * k), 108 * k, 108 * k, path.join(dir, 'ic_launcher_foreground.png'));
  }

  for (const f of fs.readdirSync(res)) {
    const file = path.join(res, f, 'splash.png');
    if (!fs.existsSync(file)) continue;
    const buf = fs.readFileSync(file);
    const w = buf.readUInt32BE(16), h = buf.readUInt32BE(20);
    const icon = Math.round(Math.min(w, h) * 0.26);
    const font = Math.max(12, Math.round(icon * 0.2));
    await render(
      `<div style="width:${w}px;height:${h}px;background:#0a0c11;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:${Math.round(icon * 0.18)}px;font-family:system-ui,sans-serif">
        ${sized(svg, icon)}
        <div style="color:rgba(255,255,255,.85);font-weight:700;font-size:${font}px;letter-spacing:-.01em">Панорама 360</div>
      </div>`,
      w,
      h,
      file,
    );
  }
  await browser.close();
  console.log('ok');
})();
