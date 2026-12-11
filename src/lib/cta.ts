// Куда ведут CTA публичной витрины.
//
// Полное приложение (кабинет, регистрация) живёт на сервере и на GitHub Pages
// не работает: /signup и /login там отдают 404 (см. .github/workflows/pages.yml).
// Если сборка витрины знает рабочий контактный канал — ведём все CTA туда.
// В серверной сборке переменная не задана, ссылки остаются внутренними.
export function ctaUrl(path: string): string {
  const external = process.env.NEXT_PUBLIC_ONBOARDING_URL;
  if (external) return external;
  return path;
}

/** Do not present a demo vacancy as an application. Name the actual onboarding destination. */
export function jobCatalogCta(): { href: string; label: string } {
  const href = ctaUrl('/signup');
  if (href === '/signup') return { href, label: 'Перейти к регистрации' };

  let telegram = false;
  try {
    const destination = new URL(href);
    telegram = destination.protocol === 'https:' && destination.hostname === 't.me';
  } catch {
    // A non-Telegram onboarding destination still gets a neutral label.
  }
  return { href, label: telegram ? 'Открыть EZOffer в Telegram' : 'Перейти в EZOffer' };
}
