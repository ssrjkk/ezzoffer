import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

/** Оригинальный репозиторий. Форк — другой origin, и льгота создателя там не действует. */
const PUBLISHER_REPO = 'ssrjkk/ezzoffer';

export function originUrlIsPublisher(url: string): boolean {
  return new RegExp(`github\\.com[:/]${PUBLISHER_REPO}(?:\\.git)?/?$`, 'i').test(url.trim());
}

function gitConfigPath(root: string): string | null {
  const git = path.join(root, '.git');
  if (!existsSync(git)) return null;
  let text = '';
  try {
    text = readFileSync(git, 'utf8');
  } catch {
    return path.join(git, 'config');
  }
  const pointed = text.match(/^gitdir:\s*(.+)$/m);
  if (!pointed) return path.join(git, 'config');
  return path.join(path.resolve(root, pointed[1]!.trim()), 'config');
}

function gitOriginIsPublisher(root: string): boolean {
  const file = gitConfigPath(root);
  if (!file || !existsSync(file)) return false;
  let text = '';
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return false;
  }
  const blocks = text.split(/\n(?=\[)/);
  for (const block of blocks) {
    if (!/^\[remote "origin"\]/.test(block)) continue;
    const url = block.match(/^\s*url\s*=\s*(.+)$/m)?.[1]?.trim();
    if (url && originUrlIsPublisher(url)) return true;
  }
  return false;
}

/** Этот каталог — оригинал, а не форк. EZOFFER_PUBLISHER=0 выключает льготу явно. */
export function isPublisherCheckout(
  env: Record<string, string | undefined> = process.env,
  root = process.cwd(),
): boolean {
  if (env.EZOFFER_PUBLISHER === '0') return false;
  if (env.EZOFFER_PUBLISHER === '1') return true;
  return gitOriginIsPublisher(root);
}
