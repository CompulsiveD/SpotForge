#!/bin/sh
set -eu
url=${SPOTFORGE_WEB_URL:-}
if [ -z "$url" ]; then
  url=$(azd env get-value SPOTFORGE_WEB_URL)
fi
pin=$(azd env get-value LAB_PIN)
printf '\n================ SpotForge is ready ================\n'
printf 'Web: %s\nPIN: %s\n' "$url" "$pin"
echo 'Keep this PIN private. EasyAuth environments use Entra sign-in instead.'
echo 'Next step: Open activity-2/README.md'
echo '===================================================='
