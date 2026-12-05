#!/bin/bash
# Wiring test for deploy.sh with fake ssh/date (never touches the server): step order, exit codes, rollback text.
set -uo pipefail
HERE=$(cd "$(dirname "$0")" && pwd); T=$(mktemp -d); trap 'rm -rf "$T"' EXIT; mkdir "$T/bin"
cat > "$T/bin/ssh" <<'STUB'
#!/bin/bash
in=$(cat); args="$*"
case "$in$args" in
  *"docker tag repopeek-mcp:latest"*) echo tag >> $LOG; [ "${FIRST:-0}" = 1 ] && echo "first deploy: no image to tag" || echo "rollback=repopeek-mcp:x" ;;
  *"tar xf -"*) echo ship >> $LOG ;;
  *"build --pull"*) echo build >> $LOG; exit ${BUILD_RC:-0} ;;
  *"Health.Status"*) echo accept >> $LOG; exit ${ACCEPT_RC:-0} ;;
  *"docker rmi"*) echo prune >> $LOG; exit ${PRUNE_RC:-0} ;;
  *) echo "unexpected: $args" >> $LOG; exit 9 ;;
esac
STUB
chmod +x "$T/bin/ssh"
export DEPLOY_HOST=test-host DEPLOY_PUBLIC_URL=https://repopeek.example.com
fail=0
t() { # name want_rc want_log want_stderr_substring env... -- args...
  local name=$1 rc_w=$2 log_w=$3 err_w=$4; shift 4; local envs=(); while [ "$1" != -- ]; do envs+=("$1"); shift; done; shift
  export LOG=$T/log; : > $LOG
  env "${envs[@]}" PATH="$T/bin:$PATH" "$HERE/deploy.sh" "$@" </dev/null >"$T/out" 2>&1; local rc=$?
  local got; got=$(tr '\n' ' ' < $LOG | sed 's/ $//')
  if [ $rc = "$rc_w" ] && [ "$got" = "$log_w" ] && grep -qF -- "$err_w" "$T/out"; then echo "ok   $name"
  else echo "FAIL $name rc=$rc(want $rc_w) log='$got'(want '$log_w') want-out='$err_w'"; sed 's/^/     /' "$T/out"; fail=1; fi
}
t "accept ok -> prune"               0 "tag ship build accept prune" "DEPLOY-OK"          -- media K-1
t "accept fail -> no prune, tag back" 1 "tag ship build accept"      "docker tag repopeek-mcp:pre-media-" ACCEPT_RC=1 -- media K-1
t "first deploy fail -> compose down" 1 "tag ship build accept"      "compose.sh down"    FIRST=1 ACCEPT_RC=1 -- first K-1
t "build fail -> no accept"          1 "tag ship build"              ""                   BUILD_RC=1 -- media K-1
t "prune fail -> exit 3"             3 "tag ship build accept prune" "PRUNE-FAILED"       PRUNE_RC=1 -- media K-1
t "no change id -> nothing"          1 ""                            "change id"          -- media
t "no DEPLOY_HOST -> nothing"        1 ""                            "DEPLOY_HOST"        DEPLOY_HOST= -- media K-1
t "bad public URL -> nothing"        2 ""                            "DEPLOY_PUBLIC_URL"  "DEPLOY_PUBLIC_URL=https://x/;rm" -- media K-1
t "bad name -> nothing"              2 ""                            "lowercase"          -- Bad_Name K-1
exit $fail
