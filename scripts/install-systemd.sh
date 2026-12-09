#!/bin/sh
# Пользовательский systemd-сервис. Один раз из папки проекта:
#   sh scripts/install-systemd.sh
# Сайт и бот поднимаются при входе и после перезагрузки, если включён linger.
set -eu
root=$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)
node=$(command -v node) || {
  echo 'Node.js не найден в PATH.' >&2
  exit 1
}
command -v systemctl >/dev/null 2>&1 || {
  echo 'systemd не найден. Этот скрипт только для Linux с systemd.' >&2
  exit 1
}
unit_dir=${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user
mkdir -p "$unit_dir"
cat > "$unit_dir/ezoffer.service" <<EOF
[Unit]
Description=EZOffer
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=$root
ExecStart=$node scripts/serve.mjs
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
EOF
systemctl --user daemon-reload
systemctl --user enable --now ezoffer.service
if command -v loginctl >/dev/null 2>&1; then
  loginctl enable-linger "$USER" || echo 'linger не включился: без него сервис остановится при выходе из системы.'
fi
echo "Сервис ezoffer запущен. Журнал: journalctl --user -u ezoffer -f"
echo "Остановить: systemctl --user stop ezoffer"
