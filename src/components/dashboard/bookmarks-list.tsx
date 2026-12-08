'use client';

import { useId, useRef, useState } from 'react';
import {
  Badge,
  EmptyState,
  Field,
  Panel,
  StatusMessage,
  btnGhost,
  btnPrimary,
  inputCls,
} from '@/components/dashboard/ui';
import type { BookmarkItem } from '@/lib/bookmarks';
import { formatDateShort, formatDateTime } from '@/lib/format-date';

const maxImportCharacters = 200_000;
const focusCls = 'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent';

type HhVacancy = {
  id: string;
  title: string;
  company: string;
  salary?: string;
  city?: string;
  description?: string;
  remote?: boolean;
  status?: 'unknown' | 'open' | 'applied' | 'archived';
};

type ImportPayload = { body: string; count: number };

/**
 * Причины пропуска черновика словами человека, а не ключами роута.
 *
 * Список держится здесь, а не приходит с сервера: сервер обязан возвращать
 * стабильные ключи (по ним пишутся тесты), а текст — дело интерфейса.
 */
const DRAFT_SKIP_LABELS: Record<string, string> = {
  'already-sent': 'отмечено отправленным',
  'applied-on-source': 'отклик уже есть в снимке',
  'has-message': 'черновик уже сохранён',
  'not-in-catalog': 'вакансии нет в каталоге',
  'no-vacancy-text': 'в снимке нет текста вакансии',
  'no-resume': 'нет резюме',
  'no-overlap': 'нет совпадений с резюме',
};

function prepareImport(text: string): ImportPayload {
  const splitInstruction = 'Снимок больше 200 000 символов. Разделите его на несколько JSON-файлов и импортируйте каждый отдельно.';
  if (text.length > maxImportCharacters) throw new Error(splitInstruction);

  let parsed: unknown;
  try {
    parsed = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    throw new Error('Не удалось прочитать JSON. Проверьте формат файла и выберите его снова.');
  }
  const rows = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && 'vacancies' in parsed
      ? parsed.vacancies
      : null;
  if (!Array.isArray(rows) || rows.length === 0) {
    throw new Error('Нужен непустой массив вакансий или объект {"vacancies": [...]}.');
  }

  const vacancies: HhVacancy[] = rows.map((row: unknown, index) => {
    if (
      !row || typeof row !== 'object' ||
      !('id' in row) || typeof row.id !== 'string' || !row.id.trim() ||
      !('title' in row) || typeof row.title !== 'string' || !row.title.trim() ||
      !('company' in row) || typeof row.company !== 'string' || !row.company.trim()
    ) {
      throw new Error(`Вакансия ${index + 1}: id, title и company должны быть непустыми строками.`);
    }
    const vacancy: HhVacancy = { id: row.id, title: row.title, company: row.company };
    for (const key of ['salary', 'city', 'description'] as const) {
      if (key in row) {
        const value = (row as Record<string, unknown>)[key];
        if (typeof value !== 'string') {
          throw new Error(`Вакансия ${index + 1}: поле ${key} должно быть строкой или отсутствовать.`);
        }
        vacancy[key] = value;
      }
    }
    if ('remote' in row) {
      if (typeof row.remote !== 'boolean') throw new Error(`Вакансия ${index + 1}: remote должно быть логическим значением.`);
      vacancy.remote = row.remote;
    }
    if ('status' in row) {
      if (typeof row.status !== 'string' || !['unknown', 'open', 'applied', 'archived'].includes(row.status)) {
        throw new Error(`Вакансия ${index + 1}: неизвестный статус.`);
      }
      vacancy.status = row.status as HhVacancy['status'];
    }
    return vacancy;
  });

  const body = JSON.stringify({ vacancies });
  if (body.length > maxImportCharacters) throw new Error(splitInstruction);
  return { body, count: vacancies.length };
}

function HhDraft({
  bookmark,
  busy,
  onSave,
}: {
  bookmark: BookmarkItem;
  busy: boolean;
  onSave: (slug: string, message: string, confirmedSent?: boolean) => Promise<BookmarkItem>;
}) {
  const id = useId();
  const [message, setMessage] = useState(bookmark.message);
  const [verified, setVerified] = useState(false);
  const [saving, setSaving] = useState<'draft' | 'confirmation' | null>(null);
  const [copying, setCopying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const changed = message !== bookmark.message;
  const savedNonempty = !changed && bookmark.message.trim().length > 0;
  const confirmed = bookmark.confirmedSentAt !== null;
  const disabled = busy || saving !== null || copying;

  async function save(confirm: boolean) {
    if (disabled || (confirm && (!savedNonempty || !verified || confirmed))) return;
    setSaving(confirm ? 'confirmation' : 'draft');
    setError(null);
    setNotice(null);
    try {
      const saved = await onSave(bookmark.slug, message, confirm ? true : undefined);
      setMessage(saved.message);
      setVerified(false);
      setNotice(confirm
        ? 'Отправка отмечена вручную. Кабинет не отправляет отклики и не проверяет их статус на hh.'
        : 'Черновик сохранён в кабинете. На hh ничего не отправлено.');
    } catch (err) {
      setError(err instanceof Error && !(err instanceof TypeError)
        ? err.message
        : 'Не удалось подтвердить сохранение. Проверьте соединение и попробуйте снова.');
    } finally {
      setSaving(null);
    }
  }

  async function copy() {
    if (disabled || !message.trim()) return;
    setCopying(true);
    setError(null);
    setNotice(null);
    try {
      await navigator.clipboard.writeText(message);
      setNotice('Текст скопирован. Откройте hh, проверьте текст и отправьте отклик самостоятельно.');
    } catch {
      setError('Не удалось скопировать текст. Выделите его в поле черновика и скопируйте вручную.');
    } finally {
      setCopying(false);
    }
  }

  return (
    <form
      className="space-y-3 border-t border-line pt-3"
      onSubmit={(event) => { event.preventDefault(); void save(false); }}
    >
      <Field label="Черновик отклика">
        <textarea
          aria-label={`Черновик отклика — ${bookmark.title ?? bookmark.slug}`}
          aria-describedby={`${id}-draft-help`}
          className={`${inputCls} min-h-36 w-full resize-y leading-relaxed disabled:opacity-60`}
          rows={6}
          maxLength={10000}
          value={message}
          disabled={disabled}
          onChange={(event) => {
            setMessage(event.target.value);
            setVerified(false);
            setError(null);
            setNotice(null);
          }}
        />
      </Field>
      <p id={`${id}-draft-help`} className="text-xs leading-relaxed text-muted">
        {message.length} / 10 000 символов. {changed
          ? 'Есть несохранённые изменения.'
          : message.trim() ? 'Текст сохранён в кабинете.' : 'Черновик пока пуст.'}
        {' '}Отправка — только вами в обычном браузере на hh.
      </p>
      <div className="flex flex-wrap gap-2">
        <button type="submit" className={`${btnPrimary} ${focusCls}`} disabled={disabled || !changed}>
          {saving === 'draft' ? 'Сохраняем…' : 'Сохранить черновик'}
        </button>
        <button
          type="button"
          className={`${btnGhost} ${focusCls}`}
          disabled={disabled || !message.trim()}
          onClick={() => void copy()}
        >
          {copying ? 'Копируем…' : 'Скопировать текст'}
        </button>
        {bookmark.sourceUrl ? (
          <a
            href={bookmark.sourceUrl}
            target="_blank"
            rel="noopener noreferrer"
            className={`${btnGhost} ${focusCls}`}
          >
            Открыть на hh
            <span className="sr-only"> (в новой вкладке)</span>
          </a>
        ) : (
          <p className="text-sm text-muted">Ссылка на hh недоступна. Найдите вакансию на hh самостоятельно.</p>
        )}
      </div>

      {bookmark.confirmedSentAt !== null ? (
        <p className="text-xs leading-relaxed text-muted">
          Отмечено вручную {formatDateTime(bookmark.confirmedSentAt)}.
          {' '}Это ваша отметка, а не подтверждение от hh.
        </p>
      ) : (
        <div className="space-y-3 border-t border-line pt-3">
          <p id={`${id}-confirmation-help`} className="text-xs leading-relaxed text-muted">
            Сначала сохраните непустой черновик. После отправки проверьте отклик на hh и только затем поставьте отметку здесь.
            Открытие ссылки и копирование текста не считаются отправкой.
          </p>
          <label className="flex items-start gap-2 text-sm leading-relaxed text-ink">
            <input
              type="checkbox"
              className={`mt-1 size-4 shrink-0 accent-accent ${focusCls}`}
              aria-describedby={`${id}-confirmation-help`}
              checked={verified}
              disabled={disabled || !savedNonempty}
              onChange={(event) => setVerified(event.target.checked)}
            />
            <span>Я прочитал(а) текст, отправил(а) этот отклик на hh и проверил(а), что он появился в моих откликах.</span>
          </label>
          <button
            type="button"
            className={`${btnGhost} ${focusCls}`}
            disabled={disabled || !savedNonempty || !verified}
            onClick={() => void save(true)}
          >
            {saving === 'confirmation' ? 'Сохраняем отметку…' : 'Подтвердить отправку на hh'}
          </button>
        </div>
      )}
      <StatusMessage tone="error">{error}</StatusMessage>
      <StatusMessage tone="success">{notice}</StatusMessage>
    </form>
  );
}

export function BookmarksList({ bookmarks }: { bookmarks: BookmarkItem[] }) {
  const id = useId();
  const fileInput = useRef<HTMLInputElement>(null);
  const requestInFlight = useRef(false);
  const [items, setItems] = useState(bookmarks);
  const [payload, setPayload] = useState<ImportPayload | null>(null);
  const [reading, setReading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [importing, setImporting] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const [importNotice, setImportNotice] = useState<string | null>(null);
  const [draftsBusy, setDraftsBusy] = useState(false);
  const [draftsError, setDraftsError] = useState<string | null>(null);
  const [draftsNotice, setDraftsNotice] = useState<string | null>(null);
  const gone = items.filter((bookmark) => !bookmark.available);

  function clearFile() {
    setPayload(null);
    if (fileInput.current) fileInput.current.value = '';
  }

  async function selectFile(file: File | undefined) {
    setPayload(null);
    setImportError(null);
    setImportNotice(null);
    if (!file) return;
    if (file.size > 1024 * 1024) {
      setImportError('Файл больше 1 МБ. Разделите снимок на несколько JSON-файлов размером до 1 МБ и 200 000 символов каждый.');
      return;
    }
    setReading(true);
    try {
      const prepared = prepareImport(await file.text());
      setPayload(prepared);
      setImportNotice(`Файл проверен. Вакансий: ${prepared.count}. Нажмите «Импортировать снимок», чтобы сохранить их в кабинете.`);
    } catch (err) {
      setImportError(err instanceof Error ? err.message : 'Не удалось прочитать файл. Выберите его снова.');
    } finally {
      setReading(false);
    }
  }

  async function importSnapshot() {
    if (!payload || reading || requestInFlight.current) return;
    requestInFlight.current = true;
    setBusy(true);
    setImporting(true);
    setImportError(null);
    setImportNotice(null);
    try {
      const response = await fetch('/api/bookmarks/import-hh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: payload.body,
      });
      const data = await response.json().catch(() => null) as {
        imported?: number;
        bookmarks?: BookmarkItem[];
        error?: string;
      } | null;
      if (!response.ok || !data || !Array.isArray(data.bookmarks) || typeof data.imported !== 'number') {
        throw new Error(data?.error || 'Не удалось импортировать снимок. Попробуйте снова.');
      }
      setItems(data.bookmarks);
      clearFile();
      setImportNotice(`Импортировано вакансий: ${data.imported}. Это сохранённый снимок, а не подключение к аккаунту hh.`);
    } catch (err) {
      setImportError(err instanceof Error && !(err instanceof TypeError)
        ? err.message
        : 'Не удалось подтвердить импорт. Проверьте соединение и попробуйте снова.');
    } finally {
      requestInFlight.current = false;
      setBusy(false);
      setImporting(false);
    }
  }

  async function generateDrafts() {
    if (requestInFlight.current) return;
    requestInFlight.current = true;
    setBusy(true);
    setDraftsBusy(true);
    setDraftsError(null);
    setDraftsNotice(null);
    try {
      const response = await fetch('/api/bookmarks/drafts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ limit: 200 }),
      });
      const data = await response.json().catch(() => null) as {
        generated?: number;
        skipped?: Record<string, number>;
        error?: string;
      } | null;
      if (!response.ok || typeof data?.generated !== 'number') {
        throw new Error(data?.error || 'Не удалось собрать черновики. Попробуйте снова.');
      }
      const refreshed = await fetch('/api/bookmarks', { cache: 'no-store' });
      const list = await refreshed.json().catch(() => null) as { bookmarks?: BookmarkItem[] } | null;
      if (refreshed.ok && Array.isArray(list?.bookmarks)) setItems(list.bookmarks);
      const skipped = Object.entries(data.skipped ?? {})
        .map(([reason, count]) => `${DRAFT_SKIP_LABELS[reason] ?? reason} — ${count}`)
        .join('; ');
      setDraftsNotice(
        data.generated > 0
          ? `Черновиков собрано: ${data.generated}${skipped ? `. Пропущено: ${skipped}` : ''}. На hh не отправлено ничего — тексты лежат в закладках.`
          : `Черновиков не добавлено${skipped ? `. Пропущено: ${skipped}` : ''}.`,
      );
    } catch (err) {
      setDraftsError(err instanceof Error ? err.message : 'Не удалось подтвердить сборку черновиков.');
    } finally {
      requestInFlight.current = false;
      setBusy(false);
      setDraftsBusy(false);
    }
  }

  async function saveBookmark(slug: string, message: string, confirmedSent?: boolean) {
    if (requestInFlight.current) throw new Error('Дождитесь завершения предыдущего сохранения.');
    requestInFlight.current = true;
    setBusy(true);
    try {
      const response = await fetch('/api/bookmarks', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ slug, message, ...(confirmedSent === undefined ? {} : { confirmedSent }) }),
      });
      const data = await response.json().catch(() => null) as { bookmark?: BookmarkItem; error?: string } | null;
      if (!response.ok || !data?.bookmark) {
        throw new Error(data?.error || 'Не удалось сохранить изменения. Попробуйте снова.');
      }
      const saved = data.bookmark;
      setItems((current) => current.map((item) => item.slug === saved.slug ? saved : item));
      return saved;
    } finally {
      requestInFlight.current = false;
      setBusy(false);
    }
  }

  return (
    <div className="space-y-4">
      <Panel className="space-y-4">
        <div>
          <h2 className="font-serif text-lg leading-snug text-ink">Импорт снимка из hh Browser</h2>
          <p className="mt-1 text-sm leading-relaxed text-muted">
            Загрузите JSON с данными вакансий, сохранёнными из hh Browser.
            Это локальный снимок: он не подключает аккаунт hh и не обновляется автоматически.
            Отклики отправляйте самостоятельно на сайте hh.
          </p>
        </div>
        <Field label="JSON-файл с вакансиями">
          <input
            ref={fileInput}
            type="file"
            accept=".json,application/json"
            className={`${inputCls} w-full disabled:opacity-60`}
            aria-describedby={`${id}-import-help`}
            disabled={busy || reading}
            onChange={(event) => void selectFile(event.target.files?.[0])}
          />
        </Field>
        <div id={`${id}-import-help`} className="space-y-1 text-xs leading-relaxed text-muted">
          <p>До 1 МБ и 200 000 символов. Массив вакансий или объект с полем vacancies. Данные отправятся в кабинет только после нажатия кнопки импорта.</p>
          <p>Обязательные строки: id, title, company. Необязательные строки: salary, city, description.</p>
          <p className="break-words font-mono">{'[{"id":"123456","title":"Разработчик","company":"Компания"}]'}</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            className={`${btnPrimary} ${focusCls}`}
            disabled={busy || reading || !payload}
            onClick={() => void importSnapshot()}
          >
            {importing ? 'Импортируем…' : reading ? 'Проверяем файл…' : 'Импортировать снимок'}
          </button>
          <button
            type="button"
            className={`${btnGhost} ${focusCls}`}
            disabled={busy || reading}
            onClick={() => { clearFile(); setImportError(null); setImportNotice(null); }}
          >
            Очистить файл
          </button>
        </div>
        <StatusMessage tone="error">{importError}</StatusMessage>
        <StatusMessage tone="success">{importNotice}</StatusMessage>
      </Panel>

      <Panel className="space-y-4">
        <div>
          <h2 className="font-serif text-lg leading-snug text-ink">Черновики по избранному</h2>
          <p className="mt-1 text-sm leading-relaxed text-muted">
            Письмо собирается под каждую вакансию отдельно: берутся те требования из её текста,
            которые встречаются в вашем резюме, и вслух называется то, чего в нём нет.
            Ничего не уходит на hh — черновик появляется в поле «Черновик отклика» у закладки,
            и отправляете вы сами.
          </p>
        </div>
        <p className="text-xs leading-relaxed text-muted">
          Вакансии без текста в снимке пропускаются: сочинять по одному названию смысла нет.
          Уже сохранённый черновик не перезаписывается.
        </p>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            className={`${btnPrimary} ${focusCls}`}
            disabled={busy || items.length === 0}
            onClick={() => void generateDrafts()}
          >
            {draftsBusy ? 'Собираем…' : 'Собрать черновики'}
          </button>
        </div>
        <StatusMessage tone="error">{draftsError}</StatusMessage>
        <StatusMessage tone="success">{draftsNotice}</StatusMessage>
      </Panel>

      {items.length === 0 ? (
        <Panel>
          <EmptyState
            title="Избранного пока нет"
            text="Импортируйте снимок из hh Browser выше или нажмите «В избранное» у вакансии в подборе. Здесь можно сохранить черновик, а отправить отклик — самостоятельно на hh."
          />
        </Panel>
      ) : (
        <Panel>
          <p className="text-sm text-muted">
            Сохранено вакансий: {items.length}. Данные снимка могут устареть — проверьте актуальность на сайте источника.
            Ручная отметка об отправке не является подтверждением от hh.
          </p>
        </Panel>
      )}

      <StatusMessage tone="notice">
        {gone.length > 0
          ? `Вакансий вне текущего каталога: ${gone.length}. Отсутствие в каталоге не подтверждает закрытие — проверьте страницу источника.`
          : null}
      </StatusMessage>

      <div className="grid gap-3 md:grid-cols-2">
        {items.map((bookmark) => (
          <article
            key={bookmark.slug}
            className="flex min-w-0 flex-col gap-3 rounded-sm border border-line bg-surface-2 p-5"
          >
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="min-w-0">
                <h2 className="break-words font-serif leading-snug text-ink">
                  {bookmark.title ?? 'Вакансия вне каталога'}
                </h2>
                {bookmark.company ? (
                  <p className="mt-0.5 break-words text-sm text-muted">
                    {bookmark.company}
                    {bookmark.city ? ` · ${bookmark.city}` : ''}
                  </p>
                ) : null}
              </div>
              {bookmark.source === 'hh' ? (
                <Badge tone={bookmark.confirmedSentAt !== null ? 'success' : 'neutral'}>
                  {bookmark.confirmedSentAt !== null ? 'Отмечено вручную'
                    : bookmark.sourceStatus === 'archived' ? 'В архиве на hh'
                    : bookmark.sourceStatus === 'applied' ? 'Отклик уже есть на hh' : 'Черновик'}
                </Badge>
              ) : (
                <Badge tone={bookmark.available ? 'success' : 'warn'}>
                  {bookmark.available ? 'В каталоге' : 'Вне каталога'}
                </Badge>
              )}
            </div>

            {bookmark.salary ? <p className="text-lg font-semibold text-accent-2">{bookmark.salary}</p> : null}
            <p className="text-xs text-muted">
              Сохранено {formatDateShort(bookmark.createdAt)}
              {bookmark.publishedAt ? ` · опубликована ${formatDateShort(bookmark.publishedAt)}` : ''}
            </p>
            {bookmark.description ? (
              <details className="text-sm text-muted">
                <summary className={`cursor-pointer ${focusCls}`}>Сохранённое описание</summary>
                <p className="mt-2 whitespace-pre-wrap break-words leading-relaxed">{bookmark.description}</p>
              </details>
            ) : null}

            <div className="mt-auto">
              {bookmark.source === 'hh' && bookmark.sourceStatus !== 'archived' ? (
                <HhDraft bookmark={bookmark} busy={busy} onSave={saveBookmark} />
              ) : (
                <div className="flex flex-wrap gap-2">
                  {bookmark.available && bookmark.source === 'local' ? (
                    <a href={`/jobs/${encodeURIComponent(bookmark.slug)}`} className={`${btnGhost} ${focusCls}`}>
                      Открыть вакансию
                    </a>
                  ) : null}
                  {bookmark.sourceUrl ? (
                    <a
                      href={bookmark.sourceUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className={`${btnGhost} ${focusCls}`}
                    >
                      {bookmark.source === 'local' ? 'На сайте' : 'Открыть на сайте источника'}
                      <span className="sr-only"> (в новой вкладке)</span>
                    </a>
                  ) : !bookmark.available ? (
                    <span className="text-sm text-muted">Вакансия вне каталога, ссылка на источник недоступна.</span>
                  ) : null}
                </div>
              )}
            </div>
          </article>
        ))}
      </div>
    </div>
  );
}
