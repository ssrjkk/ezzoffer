import test from 'node:test';
import assert from 'node:assert/strict';
import { dom } from './helpers/dom-setup';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { JobExplorer } from '../src/components/dashboard/jobs-explorer';

test('поиск кабинета находит навыки из требований и обязанностей', async () => {
  const root = createRoot(dom.container);
  const fetchOriginal = globalThis.fetch;
  const requests: string[] = [];
  const vacancy = {
    slug: 'frontend-fixture',
    title: 'Frontend-инженер',
    company: 'Пример',
    category: 'Разработка',
    city: 'Москва',
    salary: 'от 150 000 ₽',
    salary_min: 150_000,
    source: 'local',
    level: 'Middle',
    format: 'Удалённо',
    about: 'Работа над веб-продуктом',
    requirements: ['React'],
    responsibilities: ['Поддерживать интерфейс'],
  };
  const responses: Record<string, unknown> = {
    '/api/jobs': {
      vacancies: [
        vacancy,
        {
          ...vacancy,
          slug: 'analyst-fixture',
          title: 'Аналитик',
          requirements: ['SQL'],
          responsibilities: ['Настраивать отчёты'],
        },
      ],
    },
    '/api/applications': { applications: [] },
  };
  globalThis.fetch = async (input) => {
    const url = String(input);
    requests.push(url);
    return Response.json(responses[url] ?? {});
  };

  try {
    await act(async () => root.render(<JobExplorer />));
    const search = dom.container.querySelector<HTMLInputElement>('input[placeholder="Поиск…"]');
    assert.ok(search);
    const setValue = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')?.set;
    assert.ok(setValue);

    const titles = () => Array.from(dom.container.querySelectorAll('h3'), (h) => h.textContent);
    assert.deepEqual(titles(), ['Frontend-инженер', 'Аналитик']);

    for (const query of ['  REACT  ', 'поддерживать интерфейс']) {
      await act(async () => {
        setValue.call(search, query);
        search.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
      });
      assert.deepEqual(titles(), ['Frontend-инженер']);
    }

    await act(async () => {
      setValue.call(search, 'несуществующая технология');
      search.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    });
    assert.deepEqual(titles(), []);
    assert.match(dom.container.textContent ?? '', /Ничего не найдено/);
    assert.equal(requests.filter((url) => url.startsWith('/api/jobs')).length, 1);
  } finally {
    await act(async () => root.unmount());
    globalThis.fetch = fetchOriginal;
    dom.cleanup();
  }
});
