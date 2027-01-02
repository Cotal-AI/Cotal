# Shared: a sandbox with the published package, a stand-in model and helpers. $Z is this folder.
umask 022; O=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin; H=/home/tester
for v in $(env | grep -oE '^(COTAL_|CLAUDE|ANTHROPIC_)[A-Z_]*'); do unset $v; done; unset TMPDIR NODE_OPTIONS
flt() { grep -v 'wrote @cotal\|wrote ext\|integration\|Refresh\|added @\|seed store\|^$' | cut -c1-420; }
c() { echo "\$ cotal $*"; timeout ${LIM:-200} cotal "$@" > $B/o 2>&1 < /dev/null; r=$?; flt < $B/o | tail -${N:-14}; echo "[exit $r] $(date -u +%T)"; }
B=$(mktemp -d /tmp/zzw-XXXXXX); chmod 700 $B; mkdir -m 700 $B/home $B/home/.claude $B/xdg $B/rt $B/project $B/bin; cd $B/project; S=look$$; MP=$((30000 + RANDOM % 9000))
export HOME=$B/home COTAL_HOME=$B/home XDG_CONFIG_HOME=$B/xdg XDG_RUNTIME_DIR=/run/user/$(id -u) TMUX_TMPDIR=$B/rt COTAL_NO_PROMPT=1 COTAL_TELEMETRY=off DO_NOT_TRACK=1 PATH=$B/npm/bin:$B/bin:$H/t/bin:$O npm_config_prefix=$B/npm
printf '#!/bin/sh\nexport ANTHROPIC_BASE_URL=http://127.0.0.1:%s ANTHROPIC_AUTH_TOKEN=stand-in-no-key CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1\nexec /usr/local/bin/claude "$@"\n' $MP > $B/bin/claude; chmod 755 $B/bin/*
printf '{"hasCompletedOnboarding":true,"claudeInChromeDefaultEnabled":true,"theme":"dark","projects":{"%s":{"hasTrustDialogAccepted":true}}}' $B/project > $B/home/.claude.json
printf '{"permissions":{"allow":["Bash","ToolSearch","mcp__cotal__*"]}}' > $B/home/.claude/settings.json
S_NAME=$S node $Z/model.mjs $MP $B/model.jsonl > $B/model.out 2>&1 &
for a in first second third; do printf -- '---\nname: %s\nrole: default\nagent: claude\n---\nPERSONA_%s Answer each message with one word.\n' $a $a > $a.md; chmod 600 $a.md; done
send() { cotal send -t $1 "$3 NOTE_$2_" --space $S > $B/so 2>&1 < /dev/null || { echo "send $2 failed"; head -c 400 $B/so; }; }
rows() { cotal ps --space $S --plain 2>/dev/null < /dev/null | grep -E '^  (first|second|third)' | cut -c1-220; }
idle() { for i in $(seq 1 60); do sleep 2; [ "$(rows | grep -c idle)" -ge $1 ] && break; done; rows; }
talk() { node -e 'const r=require("fs").readFileSync(process.argv[1],"utf8").trim().split("\n").map(JSON.parse);const by={};for(const x of r)by[x.agent]=x;for(const [a,x] of Object.entries(by))console.log("   talk",a,"rows",x.rows,"notes",x.all.join(" "))' $B/model.jsonl; }
answers() { node -e 'const r=require("fs").readFileSync(process.argv[1],"utf8").trim().split("\n").map(JSON.parse).filter(x=>x.agent===process.argv[2]&&x.answer).slice(-2);for(const x of r)console.log("   answer",x.agent,x.t,x.call??"",x.answer.replace(/\\\\n/g," / ").slice(0,1500))' $B/model.jsonl $1; }
tty_update() { timeout 600 script -qefc "env -u COTAL_NO_PROMPT cotal update --space $S; echo exit \$?" $B/tty.log > /dev/null 2>&1 < /dev/null; tr -d '\r' < $B/tty.log | flt | tail -${N:-40}; date -u +%T; }
args() { for p in /proc/[0-9]*; do [ "$(cat $p/comm 2>/dev/null)" = claude ] || continue; tr '\0' '\n' 2>/dev/null < $p/environ | grep -q "^COTAL_NAME=$1$" || continue; echo "   $1: --no-chrome $(tr '\0' '\n' 2>/dev/null < $p/cmdline | grep -cx -- --no-chrome)"; done 2>/dev/null; }
endbox() { for p in /proc/[0-9]*; do if tr '\0' '\n' < $p/environ 2>/dev/null | grep -q "^HOME=$B"; then kill -9 ${p#/proc/} 2>/dev/null; fi; done 2>/dev/null; cd /; rm -rf $B; echo ended; }
get() { npm install -g --no-fund --no-audit cotal-ai@$1 > $B/npm.log 2>&1; echo "== npm $? installed $(cotal --version 2>/dev/null | head -1) $(date -u +%T)"; }
size() { echo "   size of $1: $(du -sm $1 2>/dev/null | cut -f1) MB, files with one name only $(find $1 -type f -links 1 2>/dev/null | wc -l) of $(find $1 -type f 2>/dev/null | wc -l)"; }
