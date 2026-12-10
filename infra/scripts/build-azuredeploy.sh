#!/bin/sh
# Regenerates infra/azuredeploy.json (the "Deploy to Azure" template) from infra/main.bicep.
#   sh infra/scripts/build-azuredeploy.sh          # rebuild in place
#   sh infra/scripts/build-azuredeploy.sh --check  # fail if the committed file is stale (CI)
# The comparison ignores metadata._generator (Bicep version and template hash).
set -eu

root=$(CDPATH='' cd -- "$(dirname -- "$0")/../.." && pwd)
bicep="$root/infra/main.bicep"
target="$root/infra/azuredeploy.json"
form="$root/infra/azuredeploy.portal.json"

if [ "${1:-}" != --check ]; then
  az bicep build --file "$bicep" --outfile "$target"
  echo "Regenerated $target"
  exit 0
fi

command -v jq >/dev/null 2>&1 || { echo 'jq is required for --check.' >&2; exit 1; }
work="$root/infra/.azuredeploy-check"
rm -rf "$work"; mkdir -p "$work"
trap 'rm -rf "$work"' EXIT
az bicep build --file "$bicep" --outfile "$work/fresh.json"
normalize='walk(if type == "object" then del(._generator) else . end)'
jq -S "$normalize" "$work/fresh.json" >"$work/fresh.norm.json"
jq -S "$normalize" "$target" >"$work/committed.norm.json"
if ! diff -u "$work/committed.norm.json" "$work/fresh.norm.json" >"$work/diff.txt"; then
  head -n 200 "$work/diff.txt" >&2
  echo 'infra/azuredeploy.json is out of date. Run infra/scripts/build-azuredeploy.(sh|ps1) and commit the result.' >&2
  exit 1
fi
echo 'azuredeploy.json matches main.bicep.'

# Form view: valid JSON, every output parameter exists in the template, and required parameters are supplied.
jq -e '.view.outputs.kind == "Subscription"' "$form" >/dev/null || { echo 'Form outputs.kind must be Subscription.' >&2; exit 1; }
jq -r '.view.outputs.parameters | keys[]' "$form" | sort >"$work/form.txt"
jq -r '.parameters | keys[]' "$target" | sort >"$work/template.txt"
jq -r '.parameters | to_entries[] | select(.value | has("defaultValue") | not) | .key' "$target" | sort >"$work/required.txt"
unknown=$(comm -23 "$work/form.txt" "$work/template.txt")
missing=$(comm -13 "$work/form.txt" "$work/required.txt")
[ -z "$unknown" ] || { echo "Form outputs parameters not in template: $unknown" >&2; exit 1; }
[ -z "$missing" ] || { echo "Required template parameters missing from form outputs: $missing" >&2; exit 1; }
echo 'azuredeploy.portal.json outputs match the template parameters.'
