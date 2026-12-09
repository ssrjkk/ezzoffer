#!/usr/bin/env node
/**
 * То, что смотрит ревью до мержа.
 *
 *   npm run review        — типы, линтер, сканеры и тесты
 *   npm run review -- --fast   — без тестов
 *
 * Сканеры: scripts/scan-idor.mjs и scripts/scan-typecast.mjs.
 * Полный прогон на GitHub ещё собирает приложение и поднимает сервер (ci.yml).
 */
import { spawnSync } from 'node:child_process';

const fast = process.argv.includes('--fast');
const steps = [
  ['Типы', 'npx', ['tsc', '--noEmit']],
  ['Линтер', 'npx', ['eslint']],
  ['Чужие записи', 'node', ['scripts/scan-idor.mjs']],
  ['Схема и приведения', 'node', ['--import', 'tsx', 'scripts/scan-typecast.mjs']],
];
if (!fast) steps.push(['Тесты', 'npm', ['test']]);

for (const [title, cmd, args] of steps) {
  console.log(`\n— ${title}`);
  const run = spawnSync(cmd, args, { stdio: 'inherit', shell: process.platform === 'win32' });
  if (run.status !== 0) {
    console.error(`\nРевью остановлено на шаге «${title}».`);
    process.exit(run.status ?? 1);
  }
}
console.log('\nРевью пройдено.');
