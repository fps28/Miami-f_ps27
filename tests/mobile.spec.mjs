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

test('flexible planner adds, reorders and removes rows and publishes their durations', async ({ page }) => {
  const people = [{id:'person',name:'Альфа'}, {id:'beta',name:'Бета'}, {id:'gamma',name:'Гамма'}];
  await page.route('https://fixture.supabase.co/rest/v1/people?*', route => route.fulfill({json:people}));
  await page.route('https://fixture.supabase.co/rest/v1/profiles?*', route =>
    route.fulfill({ json: { id: uid, display_name: 'Проверка', role: 'admin', active: true } }));
  const calls = [];
  await page.route('https://fixture.supabase.co/rest/v1/rpc/plan_flexible', route => {
    const params = route.request().postDataJSON();
    calls.push(params);
    return route.fulfill({ json: {
      cycle_minutes: 135, revision: 9, overlap: 0, cut: false, cut_end: null,
      rows: [{ starts:'2026-11-29T19:00:00Z',ends:'2026-11-29T21:00:00Z',name:'Бета' }],
    } });
  });
  await page.goto('/');
  await page.getByRole('button',{ name:'Наряды', exact:true }).click();
  await page.getByRole('button',{ name:'Новый цикл или продление' }).click();
  const row = index => page.getByRole('group', { name: `Участник ${index}`, exact:true });
  await row(1).getByLabel('Кодовое имя').selectOption('person');
  await row(1).getByLabel('Часы').fill('0');
  await expect(page.getByRole('button',{ name:'Рассчитать' })).toBeDisabled();
  await row(1).getByLabel('Минуты').fill('15');
  await page.getByRole('button',{ name:'Добавить участника' }).click();
  await row(2).getByLabel('Кодовое имя').selectOption('beta');
  await row(2).getByLabel('Часы').fill('2');
  await page.getByRole('button',{ name:'Добавить участника' }).click();
  await row(3).getByLabel('Кодовое имя').selectOption('gamma');
  await page.getByRole('button',{ name:'Удалить участника 3' }).click();
  await page.getByRole('button',{ name:'Поднять участника 2' }).click();
  await expect(page.getByText('Полный цикл · 2 ч 15 мин')).toBeVisible();
  await page.getByLabel('Начало по времени коллектива').fill('2026-11-29T22:00:00');
  await page.getByRole('button',{ name:'Рассчитать' }).click();
  await expect(page.getByText('Предпросмотр · 1 нарядов')).toBeVisible();
  expect(calls[0]).toMatchObject({ p_roster:['beta','person'], p_minutes:[120,15] });
  await page.getByRole('checkbox',{ name:'Подтверждаю публикацию этого графика' }).check();
  await page.getByRole('button',{ name:'Опубликовать' }).click();
  await expect.poll(() => calls.length).toBe(2);
  expect(calls[1]).toMatchObject({ p_roster:['beta','person'], p_minutes:[120,15], p_revision:9, p_request:expect.any(String) });
});

test('admin manually updates only the selected agent and refreshes diagnostics', async ({ page }) => {
  await page.route('https://fixture.supabase.co/rest/v1/profiles?*', route => {
    const profile = { id: uid, display_name: 'Проверка', role: 'admin', active: true };
    return route.fulfill({ json: new URL(route.request().url()).searchParams.has('id') ? profile : [profile] });
  });
  await page.route('https://fixture.supabase.co/rest/v1/agents?*', route =>
    route.fulfill({ json: [{id:'games', name:'Игры'}, {id:'tech', name:'Технологии'}] }));
  let reads = 0;
  let calls = 0;
  await page.route('https://fixture.supabase.co/rest/v1/news_runs?*', route => {
    reads++;
    return route.fulfill({ json: calls ? [{id:1,started:'2026-11-27T12:00:00Z',trigger_kind:'manual',status:'success',detail:'Материалов в категории: 1.',agents:{name:'Игры'}}] : [] });
  });
  let release;
  const held = new Promise(resolve => { release = resolve; });
  await page.route('https://fixture.supabase.co/functions/v1/news/manual', async route => {
    calls++;
    expect(route.request().postDataJSON()).toEqual({agent_id:'games'});
    expect(route.request().headers()['x-svodka-cron']).toBeUndefined();
    if (calls === 1) {
      await held;
      await route.fulfill({json:{status:'success',detail:'Материалов в категории: 1.'}});
    } else {
      await route.fulfill({status:429,json:{error:'Повторите через 40 с.'}});
    }
  });
  await page.goto('/');
  await page.getByRole('button',{name:'Настройки',exact:true}).click();
  const games = page.getByRole('region',{name:'Игры',exact:true});
  await games.getByRole('button',{name:'Обновить сейчас'}).click();
  await expect(games.getByRole('button',{name:'Обновляем…'})).toBeDisabled();
  await expect(page.getByRole('region',{name:'Технологии'}).getByRole('button',{name:'Обновить сейчас'})).toBeEnabled();
  release();
  await expect(games.getByRole('status')).toContainText('Обновлено');
  await expect.poll(() => reads).toBeGreaterThan(1);
  await page.getByText('Диагностика обновлений').click();
  await expect(page.getByText('Успешно · Материалов в категории: 1.')).toBeVisible();
  await games.getByRole('button',{name:'Обновить сейчас'}).click();
  await expect(games.getByRole('status')).toHaveText('Повторите через 40 с.');
});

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
