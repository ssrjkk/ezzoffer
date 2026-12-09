#!/usr/bin/env node
/**
 * Включает автозапуск при входе в систему и не стартует второй процесс.
 * Ярлык зовёт это перед stay: сейчас поднимается stay, после перезагрузки — сам.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const node = process.execPath;

if (process.platform === 'win32') {
  const run = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(root, 'scripts', 'install-autostart.ps1')],
    { stdio: 'inherit', cwd: root },
  );
  process.exit(run.status ?? 1);
}

if (process.platform === 'linux') {
  const systemctl = spawnSync('systemctl', ['--user', '--version'], { stdio: 'ignore' });
  if (systemctl.status !== 0) {
    console.log('systemd нет — автозапуск при входе не записан. Ярлык всё равно запускает сервис.');
    process.exit(0);
  }
  const unitDir = path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'systemd', 'user');
  mkdirSync(unitDir, { recursive: true });
  writeFileSync(
    path.join(unitDir, 'ezoffer.service'),
    [
      '[Unit]',
      'Description=EZOffer',
      'After=network-online.target',
      'Wants=network-online.target',
      '',
      '[Service]',
      'Type=simple',
      `WorkingDirectory=${root}`,
      `ExecStart=${node} ${path.join(root, 'scripts', 'serve.mjs')}`,
      'Restart=on-failure',
      'RestartSec=5',
      '',
      '[Install]',
      'WantedBy=default.target',
      '',
    ].join('\n'),
  );
  spawnSync('systemctl', ['--user', 'daemon-reload'], { stdio: 'inherit' });
  const enabled = spawnSync('systemctl', ['--user', 'enable', 'ezoffer.service'], { stdio: 'inherit' });
  spawnSync('loginctl', ['enable-linger', os.userInfo().username], { stdio: 'inherit' });
  process.exit(enabled.status ?? 0);
}

if (process.platform === 'darwin') {
  const dir = path.join(os.homedir(), 'Library', 'LaunchAgents');
  mkdirSync(dir, { recursive: true });
  const plist = path.join(dir, 'ru.ezoffer.agent.plist');
  writeFileSync(
    plist,
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>ru.ezoffer.agent</string>
  <key>WorkingDirectory</key><string>${root}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${node}</string>
    <string>${path.join(root, 'scripts', 'serve.mjs')}</string>
  </array>
  <key>RunAtLoad</key><true/>
</dict></plist>
`,
  );
  console.log(`Автозапуск macOS записан: ${plist}. Сработает при следующем входе.`);
  process.exit(0);
}

console.log(`Автозапуск для ${process.platform} не настроен.`);
process.exit(0);
