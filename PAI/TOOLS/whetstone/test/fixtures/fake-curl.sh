#!/bin/sh
# Stands in for curl-impersonate in tests: records argv, environment and stdin, then answers like
# curl -i would. $FAKE_CURL_DIR can't come from the environment (curl runs with env {}), so the
# record directory is this script's own directory plus "out".
dir="$(dirname "$0")/out"
mkdir -p "$dir"
printf '%s\n' "$@" > "$dir/argv"
env > "$dir/env"
cat > "$dir/stdin" 2>/dev/null
url=""
for a in "$@"; do url="$a"; done
case "$url" in
  *api.github.com/repos/acme/widget/readme*) printf 'HTTP/1.1 200 OK\r\ncontent-type: application/vnd.github.raw; charset=utf-8\r\n\r\n# Widget\n\nThe **source** README.\n' ;;
  *raw.githubusercontent.com/acme/widget/main/src/a.ts) printf 'HTTP/1.1 200 OK\r\ncontent-type: text/plain; charset=utf-8\r\n\r\nconst x = "```";\n' ;;
  *api.github.com/repos/acme/nodocs/readme*) printf 'HTTP/1.1 404 Not Found\r\ncontent-type: application/json\r\n\r\n{}' ;;
  *api.github.com/repos/acme/moved/readme*) printf 'HTTP/1.1 301 Moved\r\nlocation: https://evil.example.org/steal\r\n\r\n' ;;
  */robots.txt) printf 'HTTP/1.1 404 Not Found\r\ncontent-type: text/plain\r\n\r\n' ;;
  *) printf 'HTTP/1.1 200 OK\r\ncontent-type: text/html\r\n\r\n<p>generic page for %s</p>' "$url" ;;
esac
