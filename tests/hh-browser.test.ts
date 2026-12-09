import test from 'node:test';
import assert from 'node:assert/strict';
import {
  browserAppliesFor,
  classifyHhScreen,
  hhSearchUrl,
  hhVacancyPageUrl,
  parseRubRange,
  runApplyFlow,
  vacancyIdFromHref,
  type HhBrowserPage,
} from '../src/lib/hh-browser';

function page(script: {
  screens: { url: string; text: string }[];
  response?: boolean;
  questions?: boolean;
  submit?: boolean;
}): HhBrowserPage & { submitsCount: number } {
  let step = 0;
  let submits = 0;
  const current = () => {
    const screen = script.screens[Math.min(step, script.screens.length - 1)];
    if (!screen) throw new Error('пустой сценарий');
    return screen;
  };
  return {
    get submitsCount() {
      return submits;
    },
    async open() {
      step = 0;
    },
    location: () => current().url,
    async text() {
      return current().text;
    },
    async openResponse() {
      if (!script.response) return false;
      step = Math.min(step + 1, script.screens.length - 1);
      return true;
    },
    async chooseResume() {
      return false;
    },
    async fillLetter() {
      return true;
    },
    async hasBlockingQuestions() {
      return script.questions === true;
    },
    async submit() {
      if (script.submit === false) return false;
      submits += 1;
      step = Math.min(step + 1, script.screens.length - 1);
      return true;
    },
  };
}

test('чужой пользователь не получает браузерную сессию владельца', () => {
  const env = { HH_APPLY_TRANSPORT: 'browser' };
  assert.equal(browserAppliesFor({ id: 1, role: 'owner' }, env), true);
  assert.equal(browserAppliesFor({ id: 2, role: 'user' }, env), false);
  assert.equal(browserAppliesFor({ id: 1, role: 'owner' }, {}), false);
  assert.equal(browserAppliesFor({ id: 7, role: 'user' }, { ...env, HH_BROWSER_USER_ID: '7' }), true);
});

test('адрес вакансии берётся только с hh.ru', () => {
  assert.equal(
    hhVacancyPageUrl({
      source_url: 'https://hh.ru/vacancy/15?query=js',
      slug: 'hh-15',
      source_id: '15',
    }),
    'https://hh.ru/vacancy/15',
  );
  assert.equal(
    hhVacancyPageUrl({ source_url: 'https://example.com/vacancy/15', slug: 'hh-15', source_id: '15' }),
    'https://hh.ru/vacancy/15',
  );
  assert.equal(
    hhVacancyPageUrl({ source_url: null, slug: 'local-1', source_id: 'abc' }),
    null,
  );
});

test('капча до клика останавливает отклик и кнопку не нажимает', async () => {
  assert.equal(
    classifyHhScreen('Подтвердите, что вы не робот', 'https://hh.ru/vacancy/1', 'before')?.status,
    'captcha',
  );
  const fake = page({
    screens: [{ url: 'https://hh.ru/vacancy/1', text: 'Подтвердите, что вы не робот' }],
    response: true,
  });
  const result = await runApplyFlow(fake, 'https://hh.ru/vacancy/1', 'письмо');
  assert.equal(result.status, 'captcha');
  assert.equal(fake.submitsCount, 0);
});

test('успех только после подтверждения на странице', async () => {
  const fake = page({
    screens: [
      { url: 'https://hh.ru/vacancy/9', text: 'Откликнуться' },
      { url: 'https://hh.ru/applicant/vacancy_response?vacancyId=9', text: 'Сопроводительное письмо' },
      { url: 'https://hh.ru/vacancy/9', text: 'Отклик отправлен' },
    ],
    response: true,
  });
  const result = await runApplyFlow(fake, 'https://hh.ru/vacancy/9', 'Здравствуйте');
  assert.deepEqual(result, { status: 'sent' });
  assert.equal(fake.submitsCount, 1);
});

test('без подтверждения отклик не считается отправленным', async () => {
  const fake = page({
    screens: [
      { url: 'https://hh.ru/vacancy/9', text: 'Откликнуться' },
      { url: 'https://hh.ru/applicant/vacancy_response?vacancyId=9', text: 'Форма' },
      { url: 'https://hh.ru/applicant/vacancy_response?vacancyId=9', text: 'Форма' },
    ],
    response: true,
  });
  const result = await runApplyFlow(fake, 'https://hh.ru/vacancy/9');
  assert.equal(result.status, 'unconfirmed');
});

test('зарплата из карточки', () => {
  assert.deepEqual(parseRubRange('от 270 000 ₽ за месяц, на руки'), { min: 270000, max: null });
  assert.deepEqual(parseRubRange('100 000 – 200 000 ₽'), { min: 100000, max: 200000 });
  assert.deepEqual(parseRubRange('до 180 000 ₽'), { min: null, max: 180000 });
});

test('поиск собирает адрес выдачи и id вакансии', () => {
  assert.equal(
    hhSearchUrl({ text: 'react', areaId: 1, limit: 20 }),
    'https://hh.ru/search/vacancy?text=react&area=1&order_by=publication_time&items_on_page=20',
  );
  assert.equal(vacancyIdFromHref('https://hh.ru/vacancy/139442840?query=js'), '139442840');
  assert.equal(vacancyIdFromHref('/employer/1'), null);
});

test('вход и уже отправленный отклик', () => {
  assert.equal(
    classifyHhScreen('Войдите', 'https://hh.ru/account/login', 'before')?.status,
    'login',
  );
  assert.equal(
    classifyHhScreen('Вы уже откликались', 'https://hh.ru/vacancy/3', 'before')?.status,
    'already',
  );
  assert.equal(
    classifyHhScreen('Вакансия в архиве', 'https://hh.ru/vacancy/3', 'before')?.status,
    'closed',
  );
});
