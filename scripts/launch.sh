#!/bin/sh
# Двойной щелчок с ярлыка: сайт, бот и кабинет. Каталог проекта — на уровень выше scripts/.
cd "$(CDPATH= cd -- "$(dirname "$0")/.." && pwd)" || exit 1
node scripts/stay.mjs || exit 1
if command -v xdg-open >/dev/null 2>&1; then
  xdg-open "https://localhost:9999" >/dev/null 2>&1 || true
elif command -v open >/dev/null 2>&1; then
  open "https://localhost:9999" || true
fi
