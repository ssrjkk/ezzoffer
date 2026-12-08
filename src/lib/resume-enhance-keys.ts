/**
 * Словарь известных навыков: одно место для ATS-скоринга и для требований
 * из вакансии.
 *
 * Раньше список жил внутри resume-enhance и словаря требований не существовало.
 * Дублировать таблицу было бы верхом недосмотра: через месяц один список
 * пополнили, другой забыли, и скоринг начал бы считать разные вещи.
 */

export type Keyword = {
  /** Как навык пишет человек в резюме. */
  label: string;
  /** Что встречается в тексте вакансии: синонимы, сокращения, написания. */
  aliases: string[];
};

export const KEYWORDS: Keyword[] = [
  { label: 'JavaScript', aliases: ['javascript', 'js'] },
  { label: 'TypeScript', aliases: ['typescript', 'ts'] },
  { label: 'React', aliases: ['react'] },
  { label: 'Next.js', aliases: ['next.js', 'nextjs'] },
  { label: 'Node.js', aliases: ['node.js', 'nodejs'] },
  { label: 'Python', aliases: ['python'] },
  { label: 'Django', aliases: ['django'] },
  { label: 'FastAPI', aliases: ['fastapi'] },
  { label: 'SQL', aliases: ['sql', 'postgresql', 'postgres', 'mysql'] },
  { label: 'PostgreSQL', aliases: ['postgresql', 'postgres'] },
  { label: 'Docker', aliases: ['docker'] },
  { label: 'Kubernetes', aliases: ['kubernetes', 'k8s'] },
  { label: 'Terraform', aliases: ['terraform'] },
  { label: 'CI/CD', aliases: ['ci/cd', 'cicd'] },
  { label: 'Linux', aliases: ['linux'] },
  /*
   * «github» не содержит слова «git»: сравнение по границам слова не даёт
   * совпадения, и человек с CI на GitHub Actions получал в письме «Git — такого
   * опыта у меня нет». Хостинги репозиториев — и есть работа с Git.
   */
  { label: 'Git', aliases: ['git', 'github', 'gitlab', 'гитхаб'] },
  { label: 'Figma', aliases: ['figma'] },
  { label: 'Python/Аналитика', aliases: ['pandas', 'numpy'] },
  { label: 'SQL-аналитика', aliases: ['databases', 'базы данных'] },
  { label: 'Продуктовые метрики', aliases: ['метрик', 'metrics', 'metric'] },
  { label: 'Исследования', aliases: ['исследовани', 'research'] },
  { label: 'Исследования пользователей', aliases: ['интервью', 'юзабилити'] },
  { label: 'SAAS', aliases: ['saas', 'b2b'] },
  { label: 'Agile/Scrum', aliases: ['agile', 'scrum', 'kanban'] },
  { label: 'UI-дизайн', aliases: ['ui', 'prototype', 'прототип'] },
  { label: 'Performance-маркетинг', aliases: ['performance', 'таргет', 'контекст'] },
  { label: 'SEO', aliases: ['seo'] },
  { label: 'Команда разработки', aliases: ['команда', 'team lead'] },
  /*
   * Бэкенд и слой вокруг модели.
   *
   * Без этих строк словарь не находил главного требования там, где оно и есть
   * причина отклика: на «Senior Go-разработчик» он отдавал список чужих
   * слов, а на вакансию про LLM/RAG — пусто, и сравнивать резюме было не с чем.
   * Короткие алиасы ('go', 'rag', 'mcp') безопасны: countWord считает вхождения
   * только по границам слова, а тексты вакансий на русском, где эти буквы сами
   * по себе слово не образуют.
   */
  { label: 'Go', aliases: ['go', 'golang'] },
  { label: 'LLM', aliases: ['llm', 'llms', 'языковые модели', 'большая языковая модель'] },
  { label: 'RAG', aliases: ['rag', 'retrieval'] },
  { label: 'MCP', aliases: ['mcp'] },
  { label: 'Kafka', aliases: ['kafka'] },
  { label: 'Redis', aliases: ['redis'] },
  { label: 'ClickHouse', aliases: ['clickhouse', 'click house'] },
  /*
   * Тестирование — вторая половина профиля (SDET), и в избранном есть вакансии
   * автоматизаторов. Без этих строк у такого отклика не находилось ни одного
   * основного требования, и черновик отклонялся как «нет пересечения».
   */
  { label: 'Playwright', aliases: ['playwright'] },
  { label: 'Selenium', aliases: ['selenium'] },
  { label: 'Cypress', aliases: ['cypress'] },
  { label: 'Автотесты', aliases: ['автотест', 'автотесты', 'автоматизация тестирования', 'api-тестов'] },
];
