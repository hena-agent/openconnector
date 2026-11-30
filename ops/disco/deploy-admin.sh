#!/bin/sh
set -eu

root=$(git rev-parse --show-toplevel)
stage=$(mktemp -d "${TMPDIR:-/tmp}/openconnector-admin.XXXXXX")
trap 'rm -rf -- "$stage"' EXIT
cd "$root"
git ls-files -z --cached --others --exclude-standard |
  tar -cf "$stage/context.tar" --null -T -
tar -xf "$stage/context.tar" -C "$stage"
rm "$stage/context.tar"
cp "$root/ops/disco/admin.json" "$stage/disco.json"
disco deploy --project openconnector-admin --dir "$stage" "$@"
