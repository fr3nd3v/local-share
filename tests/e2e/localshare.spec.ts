import { test, expect, type Page, type BrowserContext } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { networkInterfaces, tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { createServer } from 'node:net';

const pin = '847264';
const item = (page: Page, text: string) =>
  page.getByTestId('feed-item').filter({ hasText: text }).first();
const settings = (page: Page) =>
  page.locator('.sidebar').getByRole('link', { name: /Настройки|Settings/ });
const menu = (page: Page, text: string) =>
  item(page, text).getByRole('button', { name: /^Ещё$|^More$/ });
const deviceNav = (page: Page) =>
  page.locator('.sidebar').getByRole('link', { name: 'Устройства', exact: true });
async function enter(page: Page, origin: string, name: string, newPin = pin, setup = false) {
  expect((await page.goto(origin))?.status()).toBe(200);
  await page.getByLabel('Имя устройства').fill(name);
  await page.getByLabel('PIN-код').fill(newPin);
  await page.getByRole('button', { name: setup ? 'Настроить' : 'Войти', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Лента', exact: true })).toBeVisible();
}
async function send(page: Page, content: string) {
  const box = page.getByRole('form', { name: 'Новая запись' });
  await box.getByLabel('Содержимое').fill(content);
  await box.getByRole('button', { name: 'Отправить' }).click();
  await expect(box.getByLabel('Содержимое')).toHaveValue('');
}
function digest(content: Buffer) {
  return createHash('sha256').update(content).digest('hex');
}
async function localContext(context: BrowserContext, origin: string) {
  await context.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.origin === origin || url.protocol === 'data:' || url.protocol === 'blob:')
      await route.continue();
    else await route.abort();
  });
}

let child: ChildProcess | undefined, root: string, origin: string, port: number;
let advertisedUrls: string[];
async function stop() {
  if (!child || child.exitCode !== null) return;
  const exit = once(child, 'exit');
  child.kill();
  await exit;
}
async function start(lanStartup = false) {
  let errors = '';
  let output = '';
  advertisedUrls = [];
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PORT: String(port),
    HOST: '127.0.0.1',
    DATA_DIR: root,
    LOG_LEVEL: 'silent',
    TLS_ENABLED: 'false',
    PUBLIC_URL: '',
    MIN_FREE_SPACE_MB: '0',
  };
  if (lanStartup) {
    delete env.HOST;
    delete env.ALLOW_INSECURE_LAN;
  }
  const args = ['dist/apps/server/src/index.js', ...(lanStartup ? ['--lan'] : [])];
  child = spawn(process.execPath, args, {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stderr?.on('data', (data) => {
    errors += data;
  });
  child.stdout?.on('data', (data) => {
    output += data;
    const addresses = output.match(/Other devices on your network\r?\n((?: {2}http[^\n]+\n)+)/)?.[1];
    if (addresses) advertisedUrls = addresses.trim().split(/\s+/);
  });
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) break;
    try {
      if ((await fetch(origin + '/api/v1/health')).ok) return;
    } catch {
      /* startup has not bound the socket yet */
    }
    await new Promise((resolve) => setTimeout(resolve, 85));
  }
  throw new Error('Production server failed to start: ' + errors);
}
test.beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'ls-e2e-'));
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Unexpected test server address');
  port = address.port;
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  origin = 'http://127.0.0.1:' + port;
  await start();
});
test.afterEach(async () => {
  await stop();
  await rm(root, { recursive: true, force: true });
});

test('Windows launcher advertises reachable addresses for a phone and another computer', async ({
  browser,
}) => {
  const interfaces = Object.values(networkInterfaces()).flatMap((addresses) => addresses ?? []);
  test.skip(
    !interfaces.some(
      (entry) => !entry.internal && entry.family === 'IPv4' && !entry.address.startsWith('169.254.'),
    ),
    'Needs a LAN IPv4 interface',
  );
  await stop();
  await start(true);
  await expect.poll(() => advertisedUrls.length).toBeGreaterThan(0);
  const remote = advertisedUrls[0];
  expect(new URL(remote).port).toBe(String(port));
  expect(remote).not.toContain('127.0.0.1');
  for (const address of advertisedUrls) {
    expect(await (await fetch(address + '/api/v1/health')).json()).toEqual({ status: 'ok' });
  }

  const server = await browser.newContext();
  const phone = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  });
  const laptop = await browser.newContext();
  await localContext(server, origin);
  await localContext(phone, remote);
  await localContext(laptop, remote);
  const ownerPage = await server.newPage();
  const phonePage = await phone.newPage();
  const laptopPage = await laptop.newPage();
  await enter(ownerPage, origin, 'Server', pin, true);
  await ownerPage.getByRole('button', { name: 'Подключить устройство', exact: true }).click();
  await expect(ownerPage.getByRole('dialog').getByRole('combobox')).toHaveValue(remote);
  await ownerPage.keyboard.press('Escape');
  await enter(phonePage, remote, 'Phone');
  await enter(laptopPage, remote, 'Laptop');
  await send(laptopPage, 'Сообщение из локальной сети');
  await expect(item(phonePage, 'Сообщение из локальной сети')).toBeVisible();
  await Promise.all([server.close(), phone.close(), laptop.close()]);
});

test('two devices sync text, updates, pin, favorites, tags, search, conflicts, reconnect and revocation', async ({
  browser,
}) => {
  const first = await browser.newContext(),
    second = await browser.newContext();
  await localContext(first, origin);
  await localContext(second, origin);
  const a = await first.newPage(),
    b = await second.newPage();
  await enter(a, origin, 'Desktop', pin, true);
  await enter(b, origin, 'Phone');
  await send(a, 'Привет из LocalShare');
  await expect(item(b, 'Привет из LocalShare')).toBeVisible();
  await send(a, 'https://react.dev/learn');
  await expect(b.getByRole('link', { name: /react.dev.*react.dev\/learn/ })).toHaveAttribute(
    'href',
    'https://react.dev/learn',
  );

  await item(a, 'Привет из LocalShare').getByRole('button', { name: 'Закрепить', exact: true }).click();
  await expect(item(b, 'Привет из LocalShare').getByRole('button', { name: 'Открепить' })).toBeVisible();
  await item(a, 'Привет из LocalShare').getByRole('button', { name: 'В избранное' }).click();
  await expect(
    item(b, 'Привет из LocalShare').getByRole('button', { name: 'Убрать из избранного' }),
  ).toBeVisible();

  await a.locator('.sidebar').getByRole('link', { name: 'Теги', exact: true }).click();
  await a.getByRole('button', { name: 'Создать тег' }).click();
  await a.getByLabel('Название тега').fill('Рабочее');
  await a.getByRole('button', { name: 'Сохранить', exact: true }).click();
  await a
    .locator('.sidebar')
    .getByRole('link', { name: /^Лента/ })
    .click();
  await menu(a, 'Привет из LocalShare').click();
  await a.getByRole('menuitem', { name: 'Теги' }).click();
  await a.getByLabel('Рабочее', { exact: true }).check();
  await a.getByRole('button', { name: 'Сохранить', exact: true }).click();
  await expect(item(b, 'Привет из LocalShare').getByRole('button', { name: 'Рабочее' })).toBeVisible();
  await b.getByRole('searchbox').fill('ПРИВЕТ');
  await expect(item(b, 'Привет из LocalShare').locator('mark')).toHaveText('Привет');
  await b.getByRole('searchbox').fill('');

  for (const page of [a, b]) {
    await menu(page, 'Привет из LocalShare').click();
    await page.getByRole('menuitem', { name: 'Редактировать' }).click();
  }
  await a.getByRole('dialog').getByLabel('Содержимое').fill('Новая версия');
  await a.getByRole('dialog').getByRole('button', { name: 'Сохранить', exact: true }).click();
  await expect(item(a, 'Новая версия')).toBeVisible();
  await b.getByRole('dialog').getByLabel('Содержимое').fill('Мой вариант');
  await b.getByRole('dialog').getByRole('button', { name: 'Сохранить', exact: true }).click();
  await expect(b.getByRole('button', { name: 'Открыть актуальную' })).toBeVisible();
  await b.getByRole('button', { name: 'Открыть актуальную' }).click();
  await expect(b.getByRole('dialog').getByLabel('Содержимое')).toHaveValue('Новая версия');
  await b.getByRole('dialog').getByRole('button', { name: 'Закрыть' }).click();

  await second.setOffline(true);
  await expect(b.locator('.offline-banner')).toBeVisible();
  await send(a, 'Запись во время разрыва');
  await second.setOffline(false);
  await expect(item(b, 'Запись во время разрыва')).toBeVisible();
  await menu(a, 'Новая версия').click();
  await a.getByRole('menuitem', { name: 'Удалить' }).click();
  await a.getByRole('dialog').getByRole('button', { name: 'Удалить', exact: true }).click();
  await expect(item(b, 'Новая версия')).toHaveCount(0);
  await deviceNav(a).click();
  await a
    .locator('.setting-row')
    .filter({ hasText: 'Phone' })
    .first()
    .getByRole('button', { name: 'Отозвать' })
    .click();
  await a.getByRole('button', { name: 'Подтвердить' }).click();
  await expect(b.getByRole('heading', { name: 'Вход', exact: true })).toBeVisible();
  await first.close();
  await second.close();
});

test('uploads and downloads original bytes, deduplicates, edits notes safely, persists after restart and restores', async ({
  browser,
}) => {
  const context = await browser.newContext({ acceptDownloads: true });
  await localContext(context, origin);
  const page = await context.newPage();
  await enter(page, origin, 'Desktop', pin, true);
  const content = Buffer.from('LocalShare documentation\nДанные');
  for (const name of ['report.txt', 'copy.txt']) {
    await page
      .locator('.composer input[type=file]')
      .setInputFiles({ name, mimeType: 'text/plain', buffer: content });
    await page
      .getByRole('form', { name: 'Новая запись' })
      .getByRole('button', { name: 'Отправить' })
      .click();
    await expect(item(page, name)).toBeVisible();
  }
  const download = page.waitForEvent('download');
  await item(page, 'report.txt').getByRole('link', { name: 'Скачать report.txt' }).click();
  expect(digest(await readFile((await (await download).path())!))).toBe(digest(content));
  await settings(page).click();
  await expect(page.getByText('Уникальные файлы', { exact: true }).locator('..')).toHaveText(
    /Уникальные файлы1/,
  );
  const notes = () => page.locator('.sidebar').getByRole('link', { name: 'Заметки', exact: true });
  await notes().click();
  await page.getByRole('button', { name: 'Новая заметка' }).click();
  await page.getByRole('textbox', { name: 'Заголовок', exact: true }).fill('План');
  await page
    .getByRole('textbox', { name: 'Содержимое', exact: true })
    .fill(
      '# Безопасный Markdown\n\n**готово**\n\n![remote](https://example.test/a.png)\n\n<b>HTML</b>\n\n[bad](javascript:)',
    );
  await expect(page.locator('.note-status')).toHaveText('Сохранено');
  await expect(
    page.locator('.note-preview').getByRole('heading', { name: 'Безопасный Markdown' }),
  ).toBeVisible();
  await expect(page.locator('.note-preview img,.note-preview b,.note-preview a')).toHaveCount(0);
  await stop();
  await start();
  await page.reload();
  await expect(page.locator('.note-open', { hasText: 'План' })).toBeVisible();
  await page.locator('.note-open', { hasText: 'План' }).click();
  await expect(
    page.locator('.note-editor').getByRole('textbox', { name: 'Содержимое', exact: true }),
  ).toHaveValue(/Безопасный Markdown/);
  await settings(page).click();
  const promise = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Скачать резервную копию' }).click();
  const archive = (await (await promise).path())!;
  await page
    .locator('.sidebar')
    .getByRole('link', { name: /^Лента/ })
    .click();
  await send(page, 'После резервной копии');
  await settings(page).click();
  await page.getByLabel('Выбрать ZIP', { exact: true }).setInputFiles(archive);
  await page.getByRole('button', { name: 'Проверить архив' }).click();
  await expect(page.getByRole('button', { name: 'Восстановить', exact: true })).toBeEnabled();
  await page.getByRole('button', { name: 'Восстановить', exact: true }).click();
  await page.getByRole('dialog').getByLabel('Новый PIN').fill('956731');
  await page.getByRole('dialog').getByRole('button', { name: 'Подтвердить' }).click();
  await expect(page.getByRole('heading', { name: 'Вход', exact: true })).toBeVisible();
  await enter(page, origin, 'Restored', '956731');
  await expect(item(page, 'report.txt')).toBeVisible();
  await expect(item(page, 'После резервной копии')).toHaveCount(0);
  await context.close();
});

test('mobile layout, manual paste, themes, languages and service worker privacy', async ({
  browser,
}) => {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    deviceScaleFactor: 2,
    permissions: ['clipboard-read', 'clipboard-write'],
  });
  await localContext(context, origin);
  const page = await context.newPage();
  await enter(page, origin, 'Mobile', pin, true);
  await expect(page.locator('.bottom-nav')).toBeVisible();
  await page.locator('.bottom-nav').getByRole('button', { name: 'Добавить' }).click();
  await expect(page.getByRole('form', { name: 'Новая запись' })).toBeVisible();
  await page.evaluate(() => navigator.clipboard.writeText('mobile clipboard'));
  await page.getByRole('button', { name: 'Вставить', exact: true }).click();
  await expect(page.getByLabel('Содержимое', { exact: true })).toHaveValue('mobile clipboard');
  await page.getByRole('button', { name: 'Отправить', exact: true }).click();
  await expect(item(page, 'mobile clipboard')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await page.locator('.bottom-nav').getByRole('link', { name: 'Ещё' }).click();
  await page.locator('.more-list').getByRole('link', { name: 'Настройки' }).click();
  await page.getByRole('combobox', { name: 'Тема', exact: true }).selectOption('dark');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await page.getByRole('combobox', { name: 'Язык', exact: true }).selectOption('en');
  await expect(page.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible();
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Settings', exact: true })).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await page.evaluate(() => navigator.serviceWorker.ready);
  expect(
    await page.evaluate(async () => {
      const keys = await caches.keys();
      const urls = await Promise.all(
        keys.map(async (key) => (await (await caches.open(key)).keys()).map((request) => request.url)),
      );
      return urls.flat().some((url) => url.includes('/api/') || url.includes('/socket.io/'));
    }),
  ).toBe(false);
  await context.close();
});

test('keyboard composer, paste and drag files, gallery and bulk ZIP', async ({ browser }) => {
  const context = await browser.newContext({ acceptDownloads: true });
  await localContext(context, origin);
  const page = await context.newPage();
  await enter(page, origin, 'Desktop', pin, true);
  await page.keyboard.press('Alt+n');
  const composer = page.getByRole('form', { name: 'Новая запись' });
  const field = composer.getByRole('textbox', { name: 'Содержимое' });
  await expect(field).toBeFocused();
  await composer.getByRole('combobox', { name: 'Формат' }).selectOption('code');
  await composer.getByRole('combobox', { name: 'Язык' }).selectOption('javascript');
  await field.fill('const amount = 5;');
  await field.press('Enter');
  await expect(field).toHaveValue('const amount = 5;\n');
  await field.press('Control+Enter');
  await expect(item(page, 'const amount = 5;').locator('.hljs-keyword')).toHaveText('const');
  await page.keyboard.press('Control+k');
  await expect(page.getByRole('searchbox')).toBeFocused();
  await page.getByRole('searchbox').press('Escape');
  await field.evaluate((element) => {
    const canvas = document.createElement('canvas');
    canvas.width = 4;
    canvas.height = 4;
    const context = canvas.getContext('2d')!;
    context.fillStyle = '#5849dd';
    context.fillRect(0, 0, 4, 4);
    return new Promise<void>((resolve) =>
      canvas.toBlob((blob) => {
        const transfer = new DataTransfer();
        transfer.items.add(new File([blob!], 'paste.png', { type: 'image/png' }));
        element.dispatchEvent(
          new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }),
        );
        resolve();
      }),
    );
  });
  await expect(composer.getByText('paste.png')).toBeVisible();
  await composer.getByRole('button', { name: 'Отправить' }).click();
  await expect(item(page, 'paste.png')).toBeVisible();
  await item(page, 'paste.png').getByRole('button', { name: 'Предпросмотр paste.png' }).click();
  await expect(page.getByRole('dialog').getByRole('img', { name: 'paste.png' })).toBeVisible();
  await page.getByRole('dialog').getByRole('button', { name: 'Масштаб' }).click();
  await expect(page.locator('.lightbox')).toHaveClass(/zoom/);
  await page.keyboard.press('Escape');
  await composer.evaluate((element) => {
    const transfer = new DataTransfer();
    transfer.items.add(new File(['dragged'], 'dropped.txt', { type: 'text/plain' }));
    element.dispatchEvent(
      new DragEvent('drop', { dataTransfer: transfer, bubbles: true, cancelable: true }),
    );
  });
  await expect(composer.getByText('dropped.txt')).toBeVisible();
  await composer.getByRole('button', { name: 'Отправить' }).click();
  await expect(item(page, 'dropped.txt')).toBeVisible();
  await page.getByRole('button', { name: 'Галерея' }).click();
  await expect(item(page, 'paste.png')).toBeVisible();
  await expect(item(page, 'dropped.txt')).toHaveCount(0);
  await page.getByRole('button', { name: 'Список', exact: true }).click();
  await page.getByRole('button', { name: 'Выбрать', exact: true }).click();
  await page.getByRole('button', { name: 'Выбрать загруженные' }).click();
  const promise = page.waitForEvent('download');
  await page.getByRole('button', { name: 'Скачать ZIP' }).click();
  const file = await promise;
  expect((await readFile((await file.path())!)).subarray(0, 2).toString()).toBe('PK');
  await context.close();
});
