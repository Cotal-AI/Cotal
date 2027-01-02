# What a managed Claude Code agent still has in its system text after /clear and /compact: persona, role, limit.
Z=$(cd $(dirname $0) && pwd); V=$1; . $Z/base.sh; get $V
N=2 c setup --destination local -H claude --project $B/project -s $S --yes --plain; N=2 c up --space $S
printf -- '---\nname: first\nrole: default\nagent: claude\noperatingModel:\n  use: lead-run-lanes\n  role: reviewer\n  values:\n    resultTo: ROLE_one\n---\nPERSONA_first Answer each message with one word.\n' > first.md; chmod 600 first.md
sys() { node -e 'const r=require("fs").readFileSync(process.argv[1],"utf8").trim().split("\n").map(JSON.parse).slice(-Number(process.argv[2]));for(const x of r)console.log("   request",x.t,"rows",x.rows,"| system text: persona",x.sys,[...new Set(x.role)].join(" "),"| messages: persona",x.inrows,[...new Set(x.roleRows)].join(" "),"| notes",x.fresh.join(" "))' $B/model.jsonl ${1:-2}; }
N=4 c spawn --file $B/project/first.md -d -n first --space $S; idle 1; send first zero "hello"; sleep 12; sys 2
tmux new-session -d -s t -x 180 -y 50 "cotal attach first --space $S"; sleep 8
typed() { tmux send-keys -t t -l "$1"; sleep 2; tmux send-keys -t t Enter; sleep ${2:-10}; }
echo "-- /clear, then a typed prompt"; typed "/clear" 8; typed "typed NOTE_clearone_"; sys 1
echo "-- another role and a limit are saved while it runs"; N=12 c agent selection first --space $S; N=12 c agent selection first --operating-model lead-run-lanes --role reviewer --set resultTo=ROLE_two --limit "LIMIT_two Never delete a file." --space $S
typed "typed NOTE_same_"; sys 1
echo "-- /clear"; typed "/clear" 8; typed "typed NOTE_cleartwo_"; sys 1
echo "-- /compact"; typed "/compact" 14; typed "typed NOTE_compact_"; sys 2
echo "-- a peer after it"; send first peer "hello"; sleep 12; sys 1
echo "-- sleep after /clear"; N=4 c sleep first --space $S; tmux kill-session -t t
endbox; echo "ROLE-DONE $V"
