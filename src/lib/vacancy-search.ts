import type { Vacancy } from './vacancies/types';

type SearchableVacancy = Pick<
  Vacancy,
  'title' | 'company' | 'category' | 'about' | 'requirements' | 'responsibilities'
>;

// Общие поля поиска кабинета и API. Модуль не импортирует серверный каталог.
export function vacancySearchText(vacancy: SearchableVacancy): string {
  return [
    vacancy.title,
    vacancy.company,
    vacancy.category,
    vacancy.about,
    vacancy.requirements.join(' '),
    vacancy.responsibilities.join(' '),
  ]
    .join(' ')
    .toLowerCase();
}
