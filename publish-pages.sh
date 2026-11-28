#!/usr/bin/env bash
# ينشر ملفات البرنامج على رابط GitHub Pages: https://adomja1212.github.io/nezam-almohaseb/
set -euo pipefail
cd "$(dirname "$0")"
DEST="${1:-../nezam-almohaseb}"
[ -d "$DEST/.git" ] || git clone https://github.com/adomja1212/nezam-almohaseb "$DEST"
cp index.html styles.css app.js i18n.js login-hero.jpg app-icon.png "$DEST/"
# كسر الكاش: كل نشر يحمّل الملفات الجديدة فوراً في المتصفح والتطبيق (بدل نسخة قديمة محفوظة)
V="$(git rev-parse --short HEAD)"; STAMP="$(TZ=Africa/Cairo date '+%d/%m/%Y %H:%M') · $V"
sed -i "s#href=\"styles.css\"#href=\"styles.css?v=$V\"#; s#src=\"i18n.js\"#src=\"i18n.js?v=$V\"#; s#src=\"app.js\"#src=\"app.js?v=$V\"#" "$DEST/index.html"
sed -i "s#const APP_VERSION = '[^']*';#const APP_VERSION = '$STAMP';#" "$DEST/app.js"
# قناة تحديث تطبيق أندرويد: التطبيق يقرأ version.json وينزّل sawah-erp.apk
cp download/version.json "$DEST/version.json"; cp download/nezam-almohaseb.apk "$DEST/sawah-erp.apk"
cd "$DEST"
git add -A
git diff --cached --quiet && { echo "لا تغييرات"; exit 0; }
git commit -m "تحديث البرنامج"
git push origin main
