// Opens a page in headless Chromium and lists the elements a test is likely
// to touch, with the attributes that make good locators. The model gets this
// list so it can use real selectors instead of guessing them.

const { chromium } = require('@playwright/test');

const MAX_ELEMENTS = 150;

async function getPageContext(url) {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    return await describePage(page);
  } finally {
    await browser.close();
  }
}

// Also used by heal.js on a page that is already open.
async function describePage(page) {
  const elements = await page.$$eval(
    'input, button, a, select, textarea, [role="button"], [role="link"], [data-test], [data-testid]',
    (nodes, max) => {
      const out = [];
      for (const n of nodes) {
        if (out.length >= max) break;
        if (!n.getClientRects().length) continue; // skip hidden elements
        const attrs = ['id', 'name', 'type', 'data-test', 'data-testid', 'aria-label', 'placeholder', 'role']
          .map((a) => (n.getAttribute(a) ? `${a}="${n.getAttribute(a)}"` : null))
          .filter(Boolean);
        const text = (n.innerText || n.value || '').trim().replace(/\s+/g, ' ').slice(0, 40);
        out.push(`<${n.tagName.toLowerCase()} ${attrs.join(' ')}>${text}`);
      }
      return out;
    },
    MAX_ELEMENTS,
  );
  return { url: page.url(), title: await page.title(), elements };
}

function formatContext(ctx) {
  return [`URL: ${ctx.url}`, `Title: ${ctx.title}`, 'Elements:', ...ctx.elements].join('\n');
}

module.exports = { getPageContext, describePage, formatContext };
