import { jobCatalogCta } from '@/lib/cta';

import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import Link from 'next/link';
import { jobs } from '@/lib/data';
import { LevelPill } from '@/components/home/jobs-preview';
import { pageMeta } from '@/lib/seo';

/**
 * Список требований.
 *
 * Было: круглый маркер-точка наравне с текстом, из-за чего блок читался
 * как декоративное облако буллитов. Стало: разделение по волосяной
 * линейке — как список условий в вакансии, где важно видеть каждый
 * пункт целиком, а не то, что он «начат».
 */
function List({ items }: { items: string[] }) {
  return (
    <ul className="mt-4">
      {items.map((item) => (
        <li
          key={item}
          className="border-t border-line py-3 text-sm leading-relaxed text-ink md:text-base"
        >
          {item}
        </li>
      ))}
    </ul>
  );
}

function Block({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="border-t-2 border-ink pt-5">
      <h2 className="font-serif text-xl leading-snug text-ink md:text-2xl">{title}</h2>
      {children}
    </section>
  );
}

export function generateStaticParams() {
  return jobs.map((job) => ({ slug: job.slug }));
}

export async function generateMetadata({
  params,
}: {
  params: Promise<{ slug: string }>;
}): Promise<Metadata> {
  const { slug } = await params;
  const job = jobs.find((j) => j.slug === slug);
  if (!job) return { title: 'Вакансия не найдена' };
  return pageMeta(`/jobs/${slug}`, {
    title: job.title,
    description: `Демо-вакансия: ${job.title}, ${job.salary}, ${job.format}. Пример карточки EZOffer, отклик недоступен.`,
  });
}

export default async function JobPage({ params }: { params: Promise<{ slug: string }> }) {
  const { slug } = await params;
  const job = jobs.find((j) => j.slug === slug);
  if (!job) notFound();

  const cta = jobCatalogCta();
  const related = jobs
    .filter((j) => j.category === job.category && j.slug !== job.slug)
    .slice(0, 3);

  return (
    <div className="container-x py-12 md:py-16">
      {/*
        Без JobPosting-разметки намеренно: вакансии здесь демонстрационные
        (выдуманные компании для показа), а JobPosting говорит поисковику
        «это настоящая вакансия». Честная пометка — бейджем ниже, видимым
        человеку, а не только роботу.
      */}

      <Link
        href="/jobs"
        className="inline-flex items-center gap-2 font-mono text-[11px] uppercase tracking-[0.14em] text-muted transition-colors hover:text-accent"
      >
        <span aria-hidden>←</span> Все вакансии
      </Link>

      {/*
        Шапка вакансии.

        Квадрат с градиентом и первыми двумя буквами компании был
        «логотипом-заглушкой» — он не обозначал компанию, а только
        занимал место. Данные о компании и так есть строкой ниже, поэтому
        лишний знак убран: заголовок начинается сразу с названия позиции.
      */}
      <header className="mt-8 border-t-2 border-ink pt-6">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <LevelPill level={job.level} />
          <span className="rounded-sm border border-line-strong px-2 py-0.5 font-mono text-[11px] uppercase tracking-[0.14em] text-muted">
            Демо-вакансия
          </span>
          <span className="font-mono text-[11px] uppercase tracking-[0.14em] text-muted">
            {job.category}
          </span>
          <span className="font-mono text-[11px] uppercase tracking-[0.14em] text-muted">
            {job.posted}
          </span>
        </div>

        <h1 className="display mt-4 max-w-4xl text-balance text-3xl md:text-5xl">{job.title}</h1>

        <div className="mt-6 flex flex-wrap items-baseline gap-x-8 gap-y-3">
          <p className="font-mono text-xl tabular-nums text-ink md:text-2xl">{job.salary}</p>
          <p className="text-sm text-muted md:text-base">
            {job.company} · {job.city} · {job.format}
          </p>
        </div>

        <div className="mt-8 flex flex-col gap-4 sm:flex-row sm:items-center">
          <Link
            href={cta.href}
            className="inline-flex items-center justify-center gap-2 rounded-sm bg-accent px-7 py-3.5 text-sm font-semibold text-white transition-colors hover:bg-accent-hover"
          >
            {cta.label}
            <span aria-hidden>→</span>
          </Link>
          <p className="text-sm leading-relaxed text-muted">
            Компания и цифры выдуманы. На этот пример нельзя откликнуться.
          </p>
        </div>
      </header>

      <div className="mt-12 grid gap-x-12 gap-y-12 lg:grid-cols-[1.7fr_1fr]">
        <div className="space-y-12">
          <Block title="О компании и позиции">
            <p className="measure mt-4 text-sm leading-relaxed text-muted md:text-base">
              {job.about}
            </p>
          </Block>

          <Block title="Чем предстоит заниматься">
            <List items={job.responsibilities} />
          </Block>

          <Block title="Что мы ждём">
            <List items={job.requirements} />
          </Block>

          <Block title="Будет плюсом">
            <List items={job.bonus} />
          </Block>
        </div>

        {related.length > 0 ? (
          <aside className="space-y-8">
            <div className="border-t-2 border-ink pt-5">
              <h2 className="font-serif text-lg leading-snug text-ink">Похожие вакансии</h2>
              <div className="mt-3">
                {related.map((r) => (
                  <Link
                    key={r.slug}
                    href={`/jobs/${r.slug}`}
                    className="group block border-b border-line py-3 transition-colors"
                  >
                    <p className="text-sm font-medium text-ink transition-colors group-hover:text-accent">
                      {r.title}
                    </p>
                    <p className="mt-1 font-mono text-xs text-muted">
                      {r.salary} · {r.format}
                    </p>
                  </Link>
                ))}
              </div>
            </div>
          </aside>
        ) : null}
      </div>
    </div>
  );
}
