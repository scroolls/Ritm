const assert = require('node:assert/strict');
const {test} = require('node:test');
const {chromium} = require('playwright');
const {startRitm} = require('./server.cjs');

test('a late ChatGPT catalog response leaves the newly opened provider form intact', async t => {
  const server = await startRitm('demo');
  t.after(() => server.close());
  const browser = await chromium.launch({headless: true, channel: process.env.BROWSER_CHANNEL});
  t.after(() => browser.close());
  const page = await browser.newPage({viewport: {width: 390, height: 844}});
  const statusPath = '**/api/chatgpt/status';
  const catalogPath = '**/api/chatgpt/models';
  const initialStatus = page.waitForResponse(statusPath);
  await page.goto(server.base + '/#assistant');
  await initialStatus;

  // Capture the browser promise so the assertions run after the dialog processes the response.
  await page.evaluate(() => {
    const loadModels = chatGPTModels;
    chatGPTModels = () => {
      window.catalogFinished = loadModels();
      return window.catalogFinished;
    };
  });

  let connected = true;
  await page.route(statusPath, route => route.fulfill({json: {sharing: connected, connected}}));
  let acceptRequest;
  await page.route(catalogPath, route => {
    acceptRequest(route);
  });
  const settings = page.locator('[data-action="ai-settings"]');
  const modelButton = page.locator('[data-connection="chatgpt-model"]');
  const ollamaForm = page.locator('#ollama-form');
  const models = [{slug: 'example-model', display_name: 'Example model'}];

  for (const response of [
    {json: {models}},
    {status: 503, json: {error: 'Каталог временно недоступен'}},
  ]) {
    connected = true;
    await settings.click();
    const requested = new Promise(resolve => { acceptRequest = resolve; });
    await modelButton.click();
    const pending = await requested;
    await page.keyboard.press('Escape');

    connected = false;
    await settings.click();
    await page.locator('[data-connection="ollama"]').click();
    await ollamaForm.waitFor();
    await pending.fulfill(response);
    await page.evaluate(() => window.catalogFinished);
    assert.equal(await ollamaForm.isVisible(), true);
    assert.equal(await page.locator('#chatgpt-model-form').count(), 0);
    await page.keyboard.press('Escape');
  }

  connected = true;
  await settings.click();
  const requested = new Promise(resolve => { acceptRequest = resolve; });
  await modelButton.click();
  const pending = await requested;
  await pending.fulfill({json: {models}});
  await page.evaluate(() => window.catalogFinished);
  assert.equal(await page.locator('#chatgpt-model').inputValue(), 'example-model');
  assert.equal(await page.locator('#chatgpt-model').evaluate(el => el === document.activeElement), true);
});
