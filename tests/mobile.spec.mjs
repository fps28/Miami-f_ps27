import { test, expect } from '@playwright/test';

const uid = '00000000-0000-4000-a000-000000000001';
const account = { id: uid, email: 'test@example.com', aud: 'authenticated' };
test.beforeEach(async ({ page }) => {
  await page.addInitScript(account => {
    localStorage.setItem('sb-fixture-auth-token', JSON.stringify({
      access_token: 'test', refresh_token: 'test', expires_at: Math.floor(Date.now()/1000) + 3600, user: account,
    }));
  }, account);
  await page.route('https://fixture.supabase.co/**', async route => {
    const name = new URL(route.request().url()).pathname.split('/').at(-1);
    const time = Date.now();
    const rows = {
      profiles: { id: uid, display_name: 'Проверка', role: 'member', active: true },
      settings: { zone: 'Europe/Moscow' },
      people: [{ id: 'person', name: 'Длинное-Кодовое-Имя-'.repeat(7) }],
      shifts: [{ id: 'shift', person_id: 'person', starts: new Date(time - 3600000).toISOString(), ends: new Date(time + 10800000).toISOString(), replacements: [] }],
      agents: [], news: [],
    };
    await route.fulfill({ json: rows[name] ?? [] });
  });
});

test('Android viewport, navigation, participant controls, and offline shell', async ({ page, context }) => {
  await page.goto('/');
  await expect(page.getByRole('heading',{name:'Наряды на сегодня'})).toBeVisible();
  await expect(page.getByText('Сейчас',{exact:true})).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize().width);
  await page.getByRole('button',{name:'Наряды',exact:true}).click();
  await expect(page.getByText('Новый цикл или продление')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Изменить наряд' })).toHaveCount(0);
  await page.getByRole('button',{name:'Новости',exact:true}).click();
  await expect(page.getByText('Свежих материалов пока нет.')).toBeVisible();
  await page.getByRole('button',{name:'Настройки',exact:true}).click();
  await expect(page.getByText('Участник',{exact:true})).toBeVisible();
  await page.getByLabel('Тема').selectOption('dark');
  await expect(page.locator('html')).toHaveAttribute('data-theme','dark');
  await page.evaluate(() => navigator.serviceWorker.ready.then(() => true));
  await page.reload();
  await expect(page.getByRole('heading',{name:'Наряды на сегодня'})).toBeVisible();
  await expect.poll(() => page.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true);
  await context.setOffline(true);
  await page.reload();
  await expect(page.getByRole('status')).toContainText('Нет соединения');
  await expect(page.getByText(/Длинное-Кодовое-Имя/)).toHaveCount(0);
});

for (const role of ['admin', 'editor']) {
  test(`${role} can open schedule controls with role-specific settings`, async ({ page }) => {
    await page.route('https://fixture.supabase.co/rest/v1/profiles?*', route => {
      const profile = { id: uid, display_name: 'Проверка', role, active: true };
      return route.fulfill({ json: new URL(route.request().url()).searchParams.has('id') ? profile : [profile] });
    });
    await page.goto('/');
    await page.getByRole('button', { name: 'Наряды', exact: true }).click();
    await expect(page.getByRole('button', { name: 'Изменить наряд' })).toBeVisible();
    await page.getByRole('button', { name: 'Новый цикл или продление' }).click();
    await expect(page.getByRole('button', { name: 'Рассчитать' })).toBeVisible();
    await page.getByRole('button', { name: 'Настройки', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Управление', exact: true })).toHaveCount(role === 'admin' ? 1 : 0);
  });
}

test('database failure has a working retry button', async ({ page }) => {
  const shifts = 'https://fixture.supabase.co/rest/v1/shifts?*';
  await page.route(shifts, route =>
    route.fulfill({ status: 503, json: { message: 'База временно недоступна' } }));
  await page.goto('/');
  await expect(page.getByRole('alert')).toHaveText('База временно недоступна', { timeout: 15000 });
  await page.unroute(shifts);
  await page.getByRole('button',{name:'Повторить'}).click();
  await expect(page.getByText('Сейчас',{exact:true})).toBeVisible();
});

test('manifest is installable and a new worker activates after closing the old app', async ({ page, context }) => {
  const { readFile, writeFile } = await import('node:fs/promises');
  const path = 'dist/sw.js';
  const oldWorker = await readFile(path, 'utf8');
  const current = /const cacheName = "(svodka-[a-f0-9]+)";/.exec(oldWorker)?.[1];
  expect(current).toBeTruthy();
  const updated = current + '-test-update';

  await page.goto('/');
  await page.evaluate(() => navigator.serviceWorker.ready.then(() => true));
  await page.reload();
  await expect.poll(() => page.evaluate(() => Boolean(navigator.serviceWorker.controller))).toBe(true);
  const cdp = await context.newCDPSession(page);
  const { installabilityErrors } = await cdp.send('Page.getInstallabilityErrors');
  expect(installabilityErrors).toEqual([]);

  try {
    await writeFile(path, oldWorker.replace(current, updated));
    await page.evaluate(async () => {
      const registration = await navigator.serviceWorker.ready;
      await registration.update();
    });
    await expect.poll(() => page.evaluate(async () => {
      const registration = await navigator.serviceWorker.ready;
      return registration.waiting?.state;
    })).toBe('installed');
    await page.close();
    const reopened = await context.newPage();
    await reopened.goto('/');
    await reopened.evaluate(() => navigator.serviceWorker.ready.then(() => true));
    await expect.poll(() => reopened.evaluate(() => caches.keys())).toEqual([updated]);
  } finally {
    await writeFile(path, oldWorker);
  }
});
