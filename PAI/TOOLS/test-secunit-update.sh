#!/usr/bin/env bash
# test-secunit-update.sh — upgrades real old installs to a staged release, in Docker.
#
#   bash PAI/TOOLS/test-secunit-update.sh <stage-dir> <secunit-clone-with-tags> [tag ...]
#
# Each tag is installed by its own installer, given user edits, then updated. Three containers at a time.
# <stage-dir> comes from: bun PAI/TOOLS/release.ts --scan-only
set -euo pipefail
STAGE="$(cd "$1" && pwd)"; CLONE="$(cd "$2" && pwd)"; shift 2
TAGS=("$@"); [ "${#TAGS[@]}" -gt 0 ] || while read -r t; do TAGS+=("$t"); done < <(git -C "$CLONE" tag --list 'v*' --sort=version:refname)
WORK="$(mktemp -d "${HOME}/.cache/secunit-update-test.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT

DOCKER_BUILDKIT=0 docker build -q -t secunit-update-test - >/dev/null 2>&1 << 'DOCKER_EOF'
FROM ubuntu:24.04
RUN apt-get update -qq && apt-get install -y -qq curl unzip python3 jq git ca-certificates >/dev/null
RUN curl -fsSL https://bun.sh/install | bash >/dev/null 2>&1
ENV PATH=/root/.bun/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin SECUNIT_SKIP_TOOLS=1 SECUNIT_SKIP_WHETSTONE=1
DOCKER_EOF

cat > "$WORK/run.sh" << 'RUN_EOF'
set -uo pipefail
C=/root/.claude; S=$C/settings.json; FAILED=0
check() { if eval "$2" >/dev/null 2>&1; then echo "  ok    $1"; else echo "  FAIL  $1"; FAILED=1; fi; }
# Left out: dependencies, the clone, the updater's own records, and the log the gate writes when tested.
OUT="-name node_modules -o -path ./secunit -o -path ./.secunit -o -path ./PAI/MEMORY/SECURITY"
snap() { (cd $C && find . \( $OUT \) -prune -o -type f ! -path ./hooks/bun.lock -print0 | sort -z | xargs -0 sha256sum; find . \( $OUT \) -prune -o -type l -printf '%l %p\n' | sort); }
zones() { (cd $C && find PAI/USER PAI/MEMORY CLAUDE.md -path PAI/MEMORY/SECURITY -prune -o -type f -print0 | sort -z | xargs -0 sha256sum); }
# The gate must allow a harmless command and block an API key in a URL.
gate() {
  echo '{"session_id":"t","tool_name":"Bash","tool_input":{"command":"ls"}}' | bun $C/hooks/SecurityPipeline.hook.ts >/dev/null 2>&1 || return 1
  ! echo '{"session_id":"t","tool_name":"Bash","tool_input":{"command":"curl https://api.example.com/v1/me?token=sk-ant-api03-notarealkey0000000000"}}' | bun $C/hooks/SecurityPipeline.hook.ts >/dev/null 2>&1
}
mkdir -p $C; echo '{"theme":"dark"}' > $S
cp -r /old $C/secunit; bash $C/secunit/install.sh > /tmp/old.log 2>&1; check "old installer ran" "[ $? -eq 0 ]"

# What a real user does afterwards
jq '.hooks.Stop += [{"hooks":[{"type":"command","command":"/root/mine.sh"}]}] | .statusLine.command="/root/status.sh" | .env.MY_KEY="k" | .permissions.allow=["Bash(ls)"] | .model="mine" | .autoMode.environment += ["Source control: github.com/me"]' $S > /tmp/s && cp /tmp/s $S
echo "my rule" >> $C/CLAUDE.md; echo mine > $C/hooks/mine.ts; echo me > $C/PAI/USER/About-me.md; mkdir -p $C/PAI/MEMORY/WORK; echo note > $C/PAI/MEMORY/WORK/note.md
echo "// my edit" >> $C/hooks/security/logger.ts; echo "# my job" >> $C/PAI/PULSE/PULSE.toml
snap > /tmp/before; zones > /tmp/zones

rm -rf $C/secunit; cp -r /new $C/secunit; I="bash $C/secunit/install.sh"; M=$C/secunit/secunit-manifest.json
$I --check > /tmp/check.log 2>&1 < /dev/null; check "--check exits 0" "[ $? -eq 0 ]"
snap > /tmp/x; check "--check changes nothing" "cmp /tmp/before /tmp/x && [ ! -e $C/.secunit ]"

# Stop it dead at a few moments, then let it finish.
for t in 0.3 0.6 0.9 1.3; do
  { timeout -s KILL $t bun $C/secunit/PAI/TOOLS/SecunitUpdate.ts --source $C/secunit --root $C < /dev/null; } > /dev/null 2>&1
  # A killed process can take seconds to die while the kernel finishes its disk write; the lock rightly holds until then.
  for _ in $(seq 60); do pgrep -f SecunitUpdate.ts >/dev/null || break; sleep 0.5; done
  check "gate works after a kill at ${t}s" gate
done
$I > /tmp/new.log 2>&1 < /dev/null; check "update exits 0" "[ $? -eq 0 ]"

cat > /tmp/verify.ts << 'TS_EOF'
import { existsSync, lstatSync } from 'fs'
import { hashFile, parseManifest } from '/root/.claude/secunit/PAI/TOOLS/lib/secunit-update/manifest'
const root = '/root/.claude/', edited = new Set(process.argv.slice(2))
const m = parseManifest(await Bun.file(root + 'secunit/secunit-manifest.json').text())
const bad: string[] = []
for (const [p, f] of Object.entries(m.files)) if (f.class !== 'user' && !edited.has(p) && (!existsSync(root + p) || hashFile(root + p) !== f.sha256)) bad.push('differs ' + p)
for (const p of Object.keys(m.history.files)) if (!m.files[p] && !p.startsWith('PAI/USER/') && lstatSync(root + p, { throwIfNoEntry: false })) bad.push('not removed ' + p)
console.log(bad.join('\n')); process.exit(bad.length ? 1 : 0)
TS_EOF
bun /tmp/verify.ts CLAUDE.md hooks/security/logger.ts PAI/PULSE/PULSE.toml > /tmp/verify.log; check "every unedited file matches the release" "[ $? -eq 0 ]"; head -5 /tmp/verify.log | sed '/^$/d; s/^/          /'
zones > /tmp/x; check "USER, MEMORY and CLAUDE.md are untouched" "cmp /tmp/zones /tmp/x"
check "own files and edits stay" "grep -q mine $C/hooks/mine.ts && grep -q 'my edit' $C/hooks/security/logger.ts && grep -q 'my job' $C/PAI/PULSE/PULSE.toml"
check "own settings stay" "jq -e '.statusLine.command==\"/root/status.sh\" and .env.MY_KEY==\"k\" and .permissions.allow==[\"Bash(ls)\"] and .model==\"mine\" and .theme==\"dark\" and ([.hooks.Stop[].hooks[].command]|index(\"/root/mine.sh\")!=null) and .autoMode=={\"allow\":[\"\$defaults\"],\"environment\":[\"\$defaults\",\"Source control: github.com/me\"]}' $S"
check "each secunit hook is registered once" "jq -e --slurpfile t $C/secunit/settings.json 'def f: [.hooks|to_entries[]|.key as \$e|.value[]|.matcher as \$m|.hooks[]|[\$e,\$m,.command,.url]]; (f|map(select(.[2]!=\"/root/mine.sh\"))|sort)==(\$t[0]|f|sort)' $S"
check "every registered hook script exists" "jq -r '.hooks[][].hooks[].command // empty' $S | grep -oE '\.claude/[A-Za-z0-9_./-]+\.(ts|sh)' | sort -u | while read -r f; do [ -x /root/\$f ] || exit 1; done"
check "shows the new version" "[ \"$(jq -r .pai.version $S)\" = \"$(jq -r .version $M)\" ]"
check "the gate works" gate

$I > /tmp/again.log 2>&1 < /dev/null; check "second run has nothing to do" "grep -q 'Already up to date' /tmp/again.log"
$I --rollback > /tmp/undo.log 2>&1 < /dev/null; check "--rollback exits 0" "[ $? -eq 0 ]"
snap > /tmp/x; check "--rollback restores everything" "cmp /tmp/before /tmp/x"; diff /tmp/before /tmp/x | grep '^[<>]' | awk '{print $1,$3}' | sort -u | head -5 | sed 's/^/          /'
check "the old gate works after undo" gate
if [ $FAILED -ne 0 ]; then echo "--- update log"; tail -40 /tmp/new.log; echo "--- undo log"; tail -5 /tmp/undo.log; elif [ -n "${SHOW:-}" ]; then sed -n '/Files and settings/,/To undo/p' /tmp/new.log; fi
exit $FAILED
RUN_EOF

one() {
  mkdir -p "$WORK/$1"; git -C "$CLONE" archive "$1" | tar -x -C "$WORK/$1"
  if docker run --rm -e SHOW="${SHOW:-}" -v "$WORK/$1:/old:ro" -v "$STAGE:/new:ro" -v "$WORK/run.sh:/run.sh:ro" secunit-update-test bash /run.sh > "$WORK/$1.log" 2>&1; then echo "PASS" > "$WORK/$1.result"; else echo "FAIL" > "$WORK/$1.result"; fi
  rm -rf "${WORK:?}/$1"
}
for ((i = 0; i < ${#TAGS[@]}; i += 3)); do
  for t in "${TAGS[@]:i:3}"; do one "$t" & done
  wait
done
BAD=0
for t in "${TAGS[@]}"; do
  R="$(cat "$WORK/$t.result")"; echo "$R $t ($(grep -c '^  ok ' "$WORK/$t.log" || true) checks passed)"
  if [ "$R" = FAIL ] || [ -n "${SHOW:-}" ]; then sed 's/^/    /' "$WORK/$t.log"; fi
  [ "$R" = PASS ] || BAD=1
done
exit $BAD
