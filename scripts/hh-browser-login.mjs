/**
 * Один раз войти в hh.ru в окне браузера.
 *
 * Сессия остаётся в data/hh-profile (или в HH_BROWSER_PROFILE).
 * Дальше автоотклик ходит в этот же профиль без пароля в коде.
 *
 *   npm run hh:login
 */
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';

const profile = process.env.HH_BROWSER_PROFILE
  ? path.resolve(process.env.HH_BROWSER_PROFILE)
  : path.resolve('data/hh-profile');

const context = await chromium.launchPersistentContext(profile, {
  headless: false,
  locale: 'ru-RU',
  timezoneId: 'Europe/Moscow',
  viewport: { width: 1280, height: 900 },
});

const page = context.pages()[0] ?? (await context.newPage());
await page.goto('https://hh.ru/account/login', { waitUntil: 'domcontentloaded', timeout: 30_000 });
console.log('Войдите в свой аккаунт hh.ru в открывшемся окне. Жду до 5 минут.');

const deadline = Date.now() + 5 * 60 * 1000;
let logged = false;
while (Date.now() < deadline) {
  const url = page.url();
  const text = await page.locator('body').innerText().catch(() => '');
  const onLogin = /\/account\/login|\/oauth\/authorize/.test(url);
  if (!onLogin && /резюме|отклик/i.test(text)) {
    logged = true;
    break;
  }
  await delay(2000);
}

if (!logged) {
  console.error('Вход не завершён. Запустите команду ещё раз и войдите в окне.');
  await context.close();
  process.exit(1);
}

await page.goto('https://hh.ru/applicant/resumes', {
  waitUntil: 'domcontentloaded',
  timeout: 30_000,
});
const hrefs = await page.locator('a[href*="/resume/"]').evaluateAll((nodes) => {
  const out = new Set();
  for (const node of nodes) {
    const href = node.getAttribute('href');
    if (href) out.add(href.split('?')[0]);
  }
  return [...out];
});

console.log(`Сессия сохранена: ${profile}`);
if (hrefs.length === 0) {
  console.log('Ссылок на резюме не видно. Откройте резюме на hh и скопируйте id из адреса /resume/<id>.');
} else {
  console.log('Резюме:');
  for (const href of hrefs) console.log(`  ${href}`);
  console.log('Id после /resume/ положите в HH_BROWSER_RESUME_ID.');
}
console.log('В .env: HH_APPLY_TRANSPORT=browser. Владелец включает живой режим в настройках.');
await context.close();
