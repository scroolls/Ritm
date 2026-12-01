const assert = require('node:assert/strict');
const {test} = require('node:test');
const {chromium} = require('playwright');
const {startRitm} = require('./server.cjs');

test('live accounting loads, handles server failure, and survives a process restart', async t => {
  const server = await startRitm('live');
  t.after(() => server.close());
  const browser = await chromium.launch({headless: true, channel: process.env.BROWSER_CHANNEL});
  t.after(() => browser.close());
  const page = await browser.newPage({viewport: {width: 390, height: 844}});
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));

  const stateRoute = '**/api/state';
  await page.route(stateRoute, route => route.fulfill({status: 503, json: {error: 'Сервер временно недоступен'}}));
  await page.goto(server.base);
  await page.getByRole('heading', {name: 'Не удалось загрузить данные'}).waitFor();
  assert.equal(await page.locator('.score').count(), 0);
  await page.unroute(stateRoute);
  await page.getByRole('button', {name: 'Повторить'}).click();
  await page.getByText('Рабочий учёт').waitFor();
  assert.match(await page.locator('.big-money').innerText(), /^0\s₽$/u);

  await page.getByRole('button', {name: 'Внести выручку'}).click();
  await page.getByLabel('Выручка после возвратов, ₽').fill('12345');
  await page.getByLabel('Количество покупок').fill('1');
  await page.getByRole('button', {name: 'Сохранить выручку'}).click();
  await page.getByRole('dialog').waitFor({state: 'hidden'});
  await page.getByRole('link', {name: 'Аналитика'}).click();
  await page.locator('#average-chart svg').waitFor();
  assert.match(await page.locator('#average-chart title').textContent(), /12\s345/);
  const plotBounds = await page.locator('#average-chart svg').evaluate(svg => {
    const point = svg.querySelector('circle');
    return [Number(point.getAttribute('cy')), svg.viewBox.baseVal.height];
  });
  assert.ok(plotBounds[0] > 0 && plotBounds[0] < plotBounds[1]);

  await page.getByRole('link', {name: 'Расходы и платежи'}).click();
  await page.getByRole('button', {name: 'Добавить платёж'}).click();
  await page.getByLabel('На что запланирован платёж').fill('Поставка');
  await page.getByLabel('Сумма, ₽').fill('2500');
  await page.getByRole('button', {name: 'Сохранить платёж'}).click();
  await page.getByRole('dialog').waitFor({state: 'hidden'});
  assert.equal(await page.locator('.tax-panel').count(), 0);
  const before = await (await fetch(server.base + '/api/dashboard')).json();
  assert.equal(before.forecast[0].outflow, 2500);
  await page.getByRole('button', {name: 'Учесть оплату'}).click();
  await page.getByRole('button', {name: 'Учесть в учёте'}).click();
  await page.getByRole('dialog').waitFor({state: 'hidden'});

  const restarted = await server.restart();
  await page.goto(restarted);
  await page.locator('.score').waitFor();
  assert.match(await page.locator('.big-money').innerText(), /9\s845/);
  const response = await fetch(restarted + '/api/dashboard');
  const dashboard = await response.json();
  const state = await (await fetch(restarted + '/api/state')).json();
  const local = await page.evaluate(s => RitmModel.dashboard(s, 30, 0), state);
  assert.equal(dashboard.forecast[0].outflow, 0);
  assert.equal(dashboard.expenses, 2500);
  assert.equal(dashboard.expenses, local.expenses);
  assert.deepEqual(dashboard.forecast, local.forecast);
  assert.equal(dashboard.forecast[13].balance, before.forecast[13].balance);
  assert.equal(state.payments[0].paid, true);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
  assert.deepEqual(errors, []);
});
