#!/bin/sh
# Двойной щелчок с ярлыка: ярлык на столе, автозапуск при входе, сайт и бот сейчас.
cd "$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)" || exit 1
node scripts/create-shortcut.mjs || true
node scripts/enable-autostart.mjs || true
node scripts/stay.mjs || exit 1
url="https://localhost:9999"
if [ -f data/site.url ]; then
  url=$(cat data/site.url)
fi
if command -v xdg-open >/dev/null 2>&1; then
  xdg-open "$url" >/dev/null 2>&1 || true
elif command -v open >/dev/null 2>&1; then
  open "$url" || true
fi
