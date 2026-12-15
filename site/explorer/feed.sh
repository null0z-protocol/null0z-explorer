#!/bin/sh
# Hands the blocks the reader wrote (crates/explorer) to the explorer, oldest first, and removes each file
# once it is taken. Run beside the reader:
#   feed.sh <directory> <file holding the ingest key> [address]
dir=$1
key=$(cat "$2")
to=${3:-https://explorer.null0z.org/ingest}
while :; do
  files=$(ls "$dir" | grep -E '^[0-9]+\.json$' | sort -n | head -100)
  if [ -z "$files" ]; then
    sleep 5
    continue
  fi
  body=$(for f in $files; do cat "$dir/$f"; done | paste -sd, -)
  code=$(printf '[%s]' "$body" | curl -s -o /dev/null -w '%{http_code}' -X POST -H "authorization: Bearer $key" \
    -H 'content-type: application/json' --data-binary @- "$to")
  if [ "$code" = 200 ]; then
    for f in $files; do rm -f "$dir/$f"; done
  else
    echo "explorer answered $code" >&2
    sleep 30
  fi
done
