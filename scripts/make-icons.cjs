// Генерирует PNG-иконки из public/icons/icon.svg (нужен Playwright с Chromium).
// Запуск: node scripts/make-icons.cjs
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

const dir = path.join(__dirname, '..', 'public', 'icons');
const svg = fs.readFileSync(path.join(dir, 'icon.svg'), 'utf8');
// без скругления — iOS и Android сами накладывают маску
const square = svg.replace(' rx="112"', '');
// maskable: содержимое в безопасной зоне 80%
const maskable = square.replace('<g fill', '<g transform="translate(51 51) scale(.8)"><g fill').replace('</g>\n  <circle', '</g>\n  <circle').replace('fill="#fff"/>\n</svg>', 'fill="#fff"/></g>\n</svg>');

(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage();
  const shot = async (markup, size, file) => {
    await page.setViewportSize({ width: size, height: size });
    await page.setContent(`<html><body style="margin:0;background:transparent">${markup.replace('<svg ', `<svg width="${size}" height="${size}" `)}</body></html>`);
    await page.screenshot({ path: path.join(dir, file), omitBackground: true });
  };
  await shot(svg, 192, 'icon-192.png');
  await shot(svg, 512, 'icon-512.png');
  await shot(maskable, 512, 'icon-maskable-512.png');
  await shot(square, 180, 'apple-touch-icon.png');
  await browser.close();
  console.log('ok');
})();
