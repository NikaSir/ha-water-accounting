import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { join } from "node:path";

const root = new URL("../", import.meta.url);
const bundlePath = "custom_components/water_accounting/frontend/water-accounting-panel.js";
const preview = await readFile(new URL("preview/index.html", root), "utf8");
const bundle = await readFile(new URL(bundlePath, root), "utf8");

function recorderFixture(message) {
  const hour = 3_600_000;
  const start = Date.parse(message.start_time);
  const hours = (Date.parse(message.end_time) - start) / hour;
  return Object.fromEntries(message.statistic_ids.map((entity, index) => {
    let sum = 100;
    const rows = [];
    for (let offset = 0; offset < hours; offset += 1) {
      // Offset zero is the baseline. Each missing hour also invalidates its successor.
      if (hours === 25 && (offset === 7 || (index === 1 && offset === 3))) continue;
      const change = hours === 25 && index === 0 && offset === 3 ? 0 : (index + 1) / 100;
      sum += change;
      rows.push({ start: start + offset * hour, change, sum });
    }
    return [entity, rows];
  }));
}

const previewCall = "return mockStatistics(message);";
assert.ok(preview.includes(previewCall), "The preview must expose the Recorder fixture call");
const fixturePage = preview
  .replace('<div id="root"></div>', '<aside id="ha-sidebar" hidden></aside><ha-panel id="root" style="display:block"></ha-panel>')
  .replace(previewCall, `return (${recorderFixture.toString()})(message);`);

let playwright;
try {
  playwright = await import("playwright");
} catch (error) {
  const nodeModules = process.env.CODEX_PRIMARY_RUNTIME_NODE_MODULES;
  if (!nodeModules) throw error;
  playwright = createRequire(join(nodeModules, "package.json"))("playwright-core");
}

const server = createServer((request, response) => {
  const path = new URL(request.url, "http://127.0.0.1").pathname;
  if (path === "/preview/index.html") {
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(fixturePage);
  } else if (path === "/" + bundlePath) {
    response.writeHead(200, { "Content-Type": "text/javascript; charset=utf-8" }).end(bundle);
  } else {
    response.writeHead(404).end();
  }
});

function inPanel(page, selector) {
  return page.locator("nikas-water-accounting-panel").locator(selector);
}

async function assertAxis(page, width) {
  const axis = inPanel(page, ".chart-axis");
  await axis.waitFor({ state: "visible" });
  const result = await axis.evaluate(element => {
    const axisRect = element.getBoundingClientRect();
    const labels = Array.from(element.querySelectorAll(".chart-axis-label"))
      .filter(label => label.getClientRects().length > 0)
      .map(label => {
        const range = document.createRange();
        range.selectNodeContents(label);
        const text = range.getBoundingClientRect();
        return { label: label.textContent.trim(), left: text.left, right: text.right, fits: label.scrollWidth <= label.clientWidth + 1 };
      }).sort((a, b) => a.left - b.left);
    return { left: axisRect.left, right: axisRect.right, labels };
  });
  assert.ok(result.labels.length >= 3, `${width}px requires multiple visible date labels`);
  for (const [index, label] of result.labels.entries()) {
    assert.match(label.label, /\d{2}\.\d{2}/);
    assert.ok(label.fits, `${width}px clips ${label.label}`);
    assert.ok(label.left >= result.left - 1 && label.right <= result.right + 1,
      `${width}px places ${label.label} outside the axis`);
    assert.ok(index === 0 || result.labels[index - 1].right <= label.left + 1,
      `${width}px overlaps date labels ${result.labels[index - 1]?.label} and ${label.label}`);
  }
}

async function measureGrids(page, sidebarWidth) {
  const hostWidth = await page.evaluate(sidebar => {
    const host = document.querySelector("ha-panel");
    const menu = document.getElementById("ha-sidebar");
    Object.assign(menu.style, { position: "absolute", inset: "0 auto 0 0", width: `${sidebar}px` });
    menu.hidden = sidebar === 0;
    host.style.width = `calc(100% - ${sidebar}px)`;
    host.style.marginLeft = `${sidebar}px`;
    return host.clientWidth;
  }, sidebarWidth);
  const grids = {};
  for (const [view, selector] of Object.entries({
    overview: ".page-overview", meters: ".meters-list", consumption: ".stats-summary-grid",
  })) {
    await inPanel(page, `.tabbar [data-view="${view}"]`).click();
    const grid = inPanel(page, selector);
    grids[view] = await grid.evaluate(node => getComputedStyle(node).gridTemplateColumns.split(/\s+/).length);
    const overflow = await inPanel(page, ".canvas-viewport").evaluate(node => node.scrollWidth - node.clientWidth);
    assert.ok(overflow <= 1, `${view} scrolls horizontally in a ${hostWidth}px panel`);
  }
  return { hostWidth, ...grids };
}

await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
let browser;
try {
  browser = await playwright.chromium.launch({
    headless: true,
    executablePath: process.env.WATER_BROWSER_EXECUTABLE || undefined,
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
  });
  const origin = `http://127.0.0.1:${server.address().port}/preview/index.html`;
  const options = { locale: "ru-RU", timezoneId: "Europe/Moscow" };
  const phone = await browser.newPage({ ...options, viewport: { width: 430, height: 932 }, isMobile: true, hasTouch: true });
  const desktop = await browser.newPage({ ...options, viewport: { width: 1440, height: 900 } });
  const errors = [];
  for (const page of [phone, desktop]) {
    page.setDefaultTimeout(5000);
    page.on("pageerror", error => errors.push(error.message));
    await page.goto(`${origin}?view=consumption&period=24h`);
    await inPanel(page, "[data-chart-bucket]").first().waitFor({ state: "visible" });
  }

  const mixed = page => inPanel(page, '[data-chart-bucket][data-index="2"]');
  const bothMissing = page => inPanel(page, '[data-chart-bucket][data-index="6"]');
  const details = (page, meter) => inPanel(page, `[data-chart-detail] [data-detail-value="${meter}"]`);
  const missingText = /нет (?:полных )?данных|неполные данные/i;
  assert.match(await inPanel(phone, ".chart-legend > .gap").innerText(), /данных|пропуск/i);
  assert.equal(await mixed(phone).locator("i.drinking.zero").count(), 1);
  assert.equal(await mixed(phone).locator("i.irrigation.missing").count(), 1);
  const zeroMark = await mixed(phone).locator("i.drinking.zero").boundingBox();
  const gapMark = await mixed(phone).locator("i.irrigation.missing").boundingBox();
  assert.ok(zeroMark?.height > 0 && gapMark?.height > zeroMark.height, "A gap is visually distinct from a confirmed zero");
  assert.equal(await bothMissing(phone).locator("i.missing").count(), 2);
  await mixed(phone).tap();
  assert.equal(await mixed(phone).getAttribute("aria-pressed"), "true");
  assert.match(await details(phone, "drinking").innerText(), /0[,.]0\s*л/);
  assert.match(await details(phone, "irrigation").innerText(), missingText);
  assert.match(await inPanel(phone, ".chart-detail-interval").innerText(), /\d{2}:\d{2}/);
  const detailInViewport = await inPanel(phone, "[data-chart-detail]").evaluate(detail => {
    const viewport = detail.getRootNode().querySelector(".canvas-viewport").getBoundingClientRect();
    const card = detail.getBoundingClientRect();
    return card.top >= viewport.top && card.bottom <= viewport.bottom + 1;
  });
  assert.equal(detailInViewport, true, "Tapping reveals details above the mobile tab bar");
  await inPanel(phone, '[data-chart-step="1"]').tap();
  assert.equal(await inPanel(phone, '[data-chart-bucket][data-index="3"]').getAttribute("aria-pressed"), "true");
  assert.match(await details(phone, "drinking").innerText(), /10\s*л/);
  assert.match(await details(phone, "irrigation").innerText(), missingText);
  await bothMissing(phone).tap();
  for (const meter of ["drinking", "irrigation"]) {
    assert.match(await details(phone, meter).innerText(), missingText);
  }

  await inPanel(desktop, '[data-period="12m"]').focus();
  await desktop.keyboard.press("Tab");
  const focusInChart = () => inPanel(desktop, "[data-chart-bucket]:focus").count();
  assert.equal(await focusInChart(), 1, "Tab enters the chart in one stop");
  await desktop.keyboard.press("Home");
  await desktop.keyboard.press("ArrowRight");
  await desktop.keyboard.press("ArrowRight");
  assert.equal(await mixed(desktop).evaluate(button => button.matches(":focus")), true);
  assert.equal(await mixed(desktop).getAttribute("aria-pressed"), "true");
  assert.match(await details(desktop, "drinking").innerText(), /0[,.]0\s*л/);
  assert.match(await details(desktop, "irrigation").innerText(), missingText);
  assert.equal(await inPanel(desktop, '[data-chart-bucket][tabindex="0"]').count(), 1);
  const preservedFocus = await mixed(desktop).evaluate(button => {
    const root = button.getRootNode();
    const panel = root.host;
    panel.hass = { ...panel.hass, states: { ...panel.hass.states } };
    return new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => {
      resolve(root.activeElement === button && button.getAttribute("aria-pressed") === "true");
    })));
  });
  assert.equal(preservedFocus, true, "Telemetry updates preserve the focused interval");
  await desktop.keyboard.press("End");
  assert.equal(await inPanel(desktop, "[data-chart-bucket]").last().evaluate(button => button.matches(":focus")), true);

  for (const [page, widths] of [[phone, [430, 320]], [desktop, [1440]]]) {
    await inPanel(page, '[data-period="30d"]').click();
    for (const width of widths) {
      await page.setViewportSize({ width, height: width > 430 ? 900 : 932 });
      await assertAxis(page, width);
    }
  }
  const tabLabels = await inPanel(phone, ".tabbar button small").evaluateAll(labels =>
    labels.filter(label => label.scrollWidth > label.clientWidth + 1).map(label => label.textContent));
  assert.deepEqual(tabLabels, [], "The tab titles fit a 320px panel");

  await desktop.setViewportSize({ width: 512, height: 900 });
  assert.deepEqual(await measureGrids(desktop, 0), { hostWidth: 512, overview: 1, meters: 1, consumption: 2 });
  await desktop.setViewportSize({ width: 768, height: 900 });
  assert.deepEqual(await measureGrids(desktop, 256), { hostWidth: 512, overview: 1, meters: 1, consumption: 2 });
  await desktop.setViewportSize({ width: 1440, height: 900 });
  assert.deepEqual(await measureGrids(desktop, 256), { hostWidth: 1184, overview: 2, meters: 2, consumption: 3 });
  assert.deepEqual(errors, []);
  console.log("Consumption browser checks passed: Recorder gaps, touch, keyboard, date labels, and panel-width reflow.");
} finally {
  if (browser) await browser.close();
  await new Promise(resolve => server.close(resolve));
}
