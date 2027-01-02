# The steps of role.sh with the repaired plugin and launcher put over the published ones. $1 = version
Z=$(cd $(dirname $0) && pwd); V=$1; . $Z/base.sh; get $V
N=2 c setup --destination local -H claude --project $B/project -s $S --yes --plain
for x in $(grep -rls --include=index.js 'cotal-claude-persona-' $B/npm/lib $B/home $B/xdg 2>/dev/null); do chmod u+w $x; node - $x <<'N'
const fs=require("fs"),f=process.argv[2];let s=fs.readFileSync(f,"utf8");const m=[...s.matchAll(/args\.push\("--append-system-prompt-file",(writeLaunchArtifact\d*)\(artifacts,"cotal-claude-persona-"/g)];
if(m.length!==1)throw new Error("anchor "+m.length);
s=s.slice(0,m[0].index)+`if(opts.skills?.dir!==void 0)env.COTAL_STANDING_AT_START=${m[0][1]}(artifacts,"cotal-claude-standing-","standing.md",seatGuidance(env)??"");`+s.slice(m[0].index);fs.writeFileSync(f,s);console.log("launcher patched",f.split("/").slice(3).join("/"));
N
done
N=2 c up --space $S
printf -- '---\nname: first\nrole: default\nagent: claude\noperatingModel:\n  use: lead-run-lanes\n  role: reviewer\n  values:\n    resultTo: ROLE_one\n---\nPERSONA_first Answer each message with one word.\n' > first.md; chmod 600 first.md
N=3 c spawn --file $B/project/third.md -d -n third --space $S; idle 1
for p in /proc/[0-9]*; do [ "$(cat $p/comm 2>/dev/null)" = claude ] || continue; tr '\0' '\n' 2>/dev/null < $p/environ | grep -q "^COTAL_NAME=third$" || continue; PL=$(tr '\0' '\n' < $p/cmdline | grep -A1 -x -- --plugin-dir | grep '^/' | while read d; do [ -f $d/hooks/commands.js ] && echo $d; done | head -1); done
[ -n "$PL" ] || { echo "no plugin folder"; endbox; echo "ROLE2-DONE"; exit 1; }; chmod -R u+w $PL; cp $Z/commands.js $PL/hooks/commands.js; cp $Z/index.d.ts $PL/types/index.d.ts; echo "plugin replaced"
N=2 c stop third --space $S
sys() { node -e 'const r=require("fs").readFileSync(process.argv[1],"utf8").trim().split("\n").map(JSON.parse).filter(x=>x.agent==="first").slice(-Number(process.argv[2]));for(const x of r)console.log("   request",x.t,"rows",x.rows,"| system text:",x.order,"| notes",x.fresh.join(" "))' $B/model.jsonl ${1:-1}; }
N=3 c spawn --file $B/project/first.md -d -n first --space $S; idle 1; send first zero "hello"; sleep 12; sys 1
p1=$(for p in /proc/[0-9]*; do [ "$(cat $p/comm 2>/dev/null)" = claude ] && tr '\0' '\n' 2>/dev/null < $p/environ | grep -q "^COTAL_NAME=first$" && echo $p; done | head -1); f=$(tr '\0' '\n' < $p1/environ | sed -n 's/^COTAL_STANDING_AT_START=//p'); echo "start copy: $(stat -c '%a' $f) in $(stat -c '%a' $(dirname $f)), $(wc -c < $f) bytes"
tmux new-session -d -s t -x 180 -y 50 "cotal attach first --space $S"; sleep 8
typed() { tmux send-keys -t t -l "$1"; sleep 2; tmux send-keys -t t Enter; sleep ${2:-10}; }
pick() { N=2 c agent selection first "$@" --space $S; }
echo "-- a limit and another role are saved while it runs"; pick --operating-model lead-run-lanes --role reviewer --set resultTo=ROLE_two --limit "LIMIT_two Never delete a file."
typed "typed NOTE_same_"; sys; echo "-- /clear"; typed "/clear" 8; typed "typed NOTE_clear_"; sys; echo "-- a peer"; send first peer "hello"; sleep 12; sys
echo "-- another one, then /compact"; pick --operating-model lead-run-lanes --role reviewer --set resultTo=ROLE_three; typed "typed NOTE_before_"; sys; typed "/compact" 14; typed "typed NOTE_compact_"; sys
echo "-- the Operating Model is taken away, the limit stays"; pick --no-operating-model; typed "/clear" 8; typed "typed NOTE_none_"; sys
tmux kill-session -t t; N=3 c stop first --space $S; echo "start copy after stop: $([ -e $f ] && echo there || echo gone)"; endbox; echo "ROLE2-DONE $V"
