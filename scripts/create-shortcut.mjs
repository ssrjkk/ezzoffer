#!/usr/bin/env node
/**
 * Ярлык на рабочий стол того, кто запустил команду. Путь не зашит.
 *   npm run shortcut
 *
 * Windows зовёт scripts/create-shortcut.ps1. macOS и Linux пишут файл сами.
 */
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

if (process.platform === 'win32') {
  const script = path.join(root, 'scripts', 'create-shortcut.ps1');
  const run = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script],
    { stdio: 'inherit', cwd: root },
  );
  process.exit(run.status ?? 1);
}

function desktopDirs() {
  const home = os.homedir();
  const found = [];
  const add = (dir) => {
    if (!dir || found.includes(dir)) return;
    found.push(dir);
  };
  const xdg = spawnSync('xdg-user-dir', ['DESKTOP'], { encoding: 'utf8' });
  if (xdg.status === 0) add(xdg.stdout.trim());
  add(path.join(home, 'Desktop'));
  add(path.join(home, 'Рабочий стол'));
  return found.filter((dir) => existsSync(dir));
}

const dirs = desktopDirs();
if (dirs.length === 0) {
  const made = path.join(os.homedir(), 'Desktop');
  mkdirSync(made, { recursive: true });
  dirs.push(made);
}

const launch = path.join(root, 'scripts', 'launch.sh');
chmodSync(launch, 0o755);

for (const dir of dirs) {
  if (process.platform === 'darwin') {
    const file = path.join(dir, 'EZOffer.command');
    writeFileSync(file, `#!/bin/sh\nexec /bin/sh ${JSON.stringify(launch)}\n`);
    chmodSync(file, 0o755);
    console.log(`Ярлык лежит здесь: ${file}`);
    continue;
  }
  const file = path.join(dir, 'EZOffer.desktop');
  writeFileSync(
    file,
    [
      '[Desktop Entry]',
      'Type=Application',
      'Name=EZOffer',
      'Comment=Запустить сайт и бота EZOffer',
      `Exec=/bin/sh ${launch}`,
      `Path=${root}`,
      'Terminal=true',
      'Categories=Network;',
      '',
    ].join('\n'),
  );
  chmodSync(file, 0o755);
  spawnSync('gio', ['set', file, 'metadata::trusted', 'true'], { stdio: 'ignore' });
  console.log(`Ярлык лежит здесь: ${file}`);
}

console.log('Без подписки отклики не пойдут. Исключение — оригинал ssrjkk/ezzoffer, не форк.');
