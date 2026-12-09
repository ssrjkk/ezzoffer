/**
 * Отклик через обычный браузер с сохранённой сессией hh.ru.
 *
 * Официальный соискательский API закрыт, поэтому отправка — это переход
 * по кнопке «Откликнуться» в том же Chrome-профиле, куда человек вошёл сам
 * (`npm run hh:login`). Профиль один на процесс и принадлежит одному
 * аккаунту: по умолчанию это владелец сервиса, чужие пользователи через
 * него не откликаются.
 *
 * Капчу и «вы не робот» код не решает. Увидел проверку — остановился.
 */

import path from 'node:path';

export type BrowserFlowResult =
  | { status: 'sent' }
  | { status: 'already' }
  | { status: 'closed' }
  | { status: 'login' }
  | { status: 'captcha' }
  | { status: 'questions' }
  | { status: 'unconfirmed'; detail: string };

export interface HhBrowserPage {
  open(url: string): Promise<void>;
  location(): string;
  text(): Promise<string>;
  /** Открыть форму отклика с карточки вакансии. false — кнопки нет. */
  openResponse(): Promise<boolean>;
  fillLetter(message: string): Promise<boolean>;
  hasBlockingQuestions(): Promise<boolean>;
  submit(): Promise<boolean>;
}

type BrowserUser = { id: number; role: string };

export function browserApplyEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return env.HH_APPLY_TRANSPORT === 'browser';
}

/** Чья сессия лежит в профиле. Чужой пользователь сюда не попадает. */
export function browserAppliesFor(
  user: BrowserUser,
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (!browserApplyEnabled(env)) return false;
  const only = env.HH_BROWSER_USER_ID?.trim();
  if (only) return String(user.id) === only;
  return user.role === 'owner';
}

export function browserResumeId(
  env: Record<string, string | undefined> = process.env,
): string | null {
  const id = env.HH_BROWSER_RESUME_ID?.trim() ?? '';
  return id || null;
}

export function browserProfileDir(
  env: Record<string, string | undefined> = process.env,
): string {
  const raw = env.HH_BROWSER_PROFILE?.trim();
  if (raw) return path.resolve(raw);
  return path.join(process.cwd(), 'data', 'hh-profile');
}

export function hhVacancyPageUrl(vacancy: {
  source_url: string | null;
  slug: string;
  source_id: string;
}): string | null {
  const fromSource = vacancy.source_url?.split('?')[0] ?? '';
  if (/^https:\/\/([a-z0-9-]+\.)?hh\.ru\/vacancy\/\d+$/.test(fromSource)) return fromSource;
  const id = vacancy.slug.startsWith('hh-') ? vacancy.slug.slice(3) : vacancy.source_id;
  if (!/^\d+$/.test(id)) return null;
  return `https://hh.ru/vacancy/${id}`;
}

function hhHost(url: string): boolean {
  try {
    const host = new URL(url).hostname;
    return host === 'hh.ru' || host.endsWith('.hh.ru');
  } catch {
    return false;
  }
}

/**
 * Что видно на экране.
 *
 * «Вы откликнулись» до клика — это старый отклик. Та же фраза после
 * отправки — подтверждение, без него отклик в историю не пишется.
 */
export function classifyHhScreen(
  text: string,
  url: string,
  phase: 'before' | 'after',
): BrowserFlowResult | null {
  const href = url.toLowerCase();
  if (
    href.includes('/account/login') ||
    href.includes('/oauth/authorize') ||
    href.includes('/account/signup')
  ) {
    return { status: 'login' };
  }
  const t = text.toLowerCase();
  if (
    t.includes('подтвердите, что вы не робот') ||
    t.includes('я не робот') ||
    t.includes('smartcaptcha')
  ) {
    return { status: 'captcha' };
  }
  if (t.includes('вакансия в архиве') || t.includes('вакансия закрыта')) {
    return { status: 'closed' };
  }
  if (t.includes('вы уже откликались')) return { status: 'already' };
  if (phase === 'before' && t.includes('вы откликнулись')) return { status: 'already' };
  if (
    phase === 'after' &&
    (t.includes('отклик отправлен') ||
      t.includes('резюме доставлено') ||
      t.includes('вы откликнулись'))
  ) {
    return { status: 'sent' };
  }
  return null;
}

async function readScreen(
  page: HhBrowserPage,
  phase: 'before' | 'after',
): Promise<BrowserFlowResult | null> {
  return classifyHhScreen(await page.text(), page.location(), phase);
}

/** Клик по карточке и подтверждение. Успех — только если страница его показала. */
export async function runApplyFlow(
  page: HhBrowserPage,
  vacancyUrl: string,
  message?: string,
): Promise<BrowserFlowResult> {
  if (!hhHost(vacancyUrl) || !/\/vacancy\/\d+/.test(vacancyUrl)) {
    return { status: 'unconfirmed', detail: 'некорректный адрес вакансии hh.ru' };
  }
  await page.open(vacancyUrl);
  const before = await readScreen(page, 'before');
  if (before) return before;

  const opened = await page.openResponse();
  if (!opened) {
    return { status: 'unconfirmed', detail: 'кнопка «Откликнуться» не найдена' };
  }
  const openedScreen = await readScreen(page, 'after');
  if (openedScreen) return openedScreen;
  if (await page.hasBlockingQuestions()) return { status: 'questions' };

  const letter = message?.trim();
  if (letter) await page.fillLetter(letter.slice(0, 5000));
  if (await page.hasBlockingQuestions()) return { status: 'questions' };

  const submitted = await page.submit();
  if (!submitted) {
    return { status: 'unconfirmed', detail: 'кнопка отправки не найдена' };
  }
  const after = await readScreen(page, 'after');
  if (after) return after;
  return {
    status: 'unconfirmed',
    detail: 'страница не подтвердила отклик — в историю он не записан',
  };
}

let tail: Promise<void> = Promise.resolve();

function exclusive<T>(fn: () => Promise<T>): Promise<T> {
  const prev = tail;
  let release: () => void = () => {};
  tail = new Promise((resolve) => {
    release = resolve;
  });
  return prev.then(fn, fn).finally(release);
}

type PwLocator = {
  count(): Promise<number>;
  first(): {
    getAttribute(name: string): Promise<string | null>;
    fill(text: string): Promise<void>;
    click(opts?: { timeout?: number }): Promise<void>;
  };
};

type PwPage = {
  goto(url: string, opts?: { waitUntil?: 'domcontentloaded'; timeout?: number }): Promise<unknown>;
  url(): string;
  locator(selector: string): PwLocator & {
    innerText(opts?: { timeout?: number }): Promise<string>;
  };
  getByRole(
    role: 'button' | 'link',
    opts: { name: RegExp },
  ): { count(): Promise<number>; first(): { click(opts?: { timeout?: number }): Promise<void> } };
  waitForTimeout(ms: number): Promise<void>;
  waitForSelector(selector: string, opts?: { timeout?: number }): Promise<unknown>;
};

const APPLY_LINK = '[data-qa="vacancy-response-link-top"], [data-qa="vacancy-response-link-bottom"]';
const LETTER_INPUT =
  '[data-qa="vacancy-response-popup-form-letter-input"], [data-qa="vacancy-response-form-letter-input"], textarea';
const LETTER_TOGGLE = '[data-qa="vacancy-response-letter-toggle"], [data-qa="add-cover-letter"]';
const SUBMIT_BUTTON = '[data-qa="vacancy-response-submit-popup"]';
const TEST_BLOCK = '[data-qa="task-body"], [data-qa="vacancy-response-test-name"]';

async function openHhLink(page: PwPage, locator: PwLocator): Promise<boolean> {
  if ((await locator.count()) === 0) return false;
  const href = await locator.first().getAttribute('href');
  if (href && !href.startsWith('#')) {
    const abs = new URL(href, 'https://hh.ru');
    if (!hhHost(abs.toString())) return false;
    await page.goto(abs.toString(), { waitUntil: 'domcontentloaded', timeout: 30_000 });
  } else {
    await locator.first().click({ timeout: 10_000 });
  }
  await page.waitForTimeout(700);
  return true;
}

function adapt(page: PwPage): HhBrowserPage {
  return {
    async open(url: string) {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
      // Карточка — SPA: ссылка «Откликнуться» появляется после гидрации.
      await page
        .waitForSelector(`${APPLY_LINK}, [data-qa="account-login-form"]`, { timeout: 15_000 })
        .catch(() => undefined);
    },
    location: () => page.url(),
    text: () => page.locator('body').innerText({ timeout: 15_000 }),
    async openResponse() {
      const known = page.locator(APPLY_LINK);
      if (await openHhLink(page, known)) return true;
      const href = page.locator('a[href*="/applicant/vacancy_response"]');
      if (await openHhLink(page, href)) return true;
      const button = page.getByRole('link', { name: /откликнуться/i });
      if ((await button.count()) === 0) return false;
      await button.first().click({ timeout: 10_000 });
      await page.waitForTimeout(700);
      return true;
    },
    async fillLetter(text: string) {
      const toggle = page.locator(LETTER_TOGGLE);
      const existing = page.locator(LETTER_INPUT);
      if ((await existing.count()) === 0 && (await toggle.count()) > 0) {
        await toggle.first().click({ timeout: 5_000 });
        await page.waitForTimeout(400);
      }
      const area = page.locator(LETTER_INPUT);
      if ((await area.count()) === 0) return false;
      await area.first().fill(text);
      return true;
    },
    async hasBlockingQuestions() {
      if ((await page.locator(TEST_BLOCK).count()) > 0) return true;
      const text = (await page.locator('body').innerText({ timeout: 15_000 })).toLowerCase();
      return text.includes('пройдите тест') || text.includes('обязательный вопрос');
    },
    async submit() {
      const known = page.locator(SUBMIT_BUTTON);
      if ((await known.count()) > 0) {
        await known.first().click({ timeout: 10_000 });
        await page.waitForTimeout(800);
        return true;
      }
      const button = page.getByRole('button', { name: /откликнуться|отправить/i });
      if ((await button.count()) === 0) return false;
      await button.first().click({ timeout: 10_000 });
      await page.waitForTimeout(800);
      return true;
    },
  };
}

/** Один отклик в сохранённом профиле. Браузер закрывается после попытки. */
export function applyWithBrowser(vacancyUrl: string, message?: string): Promise<BrowserFlowResult> {
  return exclusive(async () => {
    let chromium: { launchPersistentContext(dir: string, opts: object): Promise<{ pages(): PwPage[]; newPage(): Promise<PwPage>; close(): Promise<void> }> };
    try {
      chromium = (await import('playwright')).chromium;
    } catch {
      return { status: 'unconfirmed', detail: 'playwright не установлен (npm ci && npx playwright install chromium)' };
    }
    let context: { pages(): PwPage[]; newPage(): Promise<PwPage>; close(): Promise<void> };
    try {
      context = await chromium.launchPersistentContext(browserProfileDir(), {
        headless: process.env.HH_BROWSER_HEADLESS !== '0',
        locale: 'ru-RU',
        timezoneId: 'Europe/Moscow',
        viewport: { width: 1280, height: 900 },
      });
    } catch (err) {
      const detail = err instanceof Error ? err.message : 'браузер не запустился';
      return { status: 'unconfirmed', detail: `браузер hh не запустился: ${detail}` };
    }
    try {
      const page = context.pages()[0] ?? (await context.newPage());
      return await runApplyFlow(adapt(page), vacancyUrl, message);
    } catch (err) {
      const detail = err instanceof Error ? err.message : 'сбой браузера';
      return { status: 'unconfirmed', detail };
    } finally {
      await context.close();
    }
  });
}
