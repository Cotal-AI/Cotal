# A managed Claude Code agent: (A) its profile is edited while it runs, then it is put to sleep; (B) a person types /clear at its terminal.
Z=$(cd $(dirname $0) && pwd); V=$1; . $Z/base.sh; get $V
N=3 c setup --destination local -H claude --project $B/project -s $S --yes --plain; N=3 c up --space $S
sys() { node -e 'const r=require("fs").readFileSync(process.argv[1],"utf8").trim().split("\n").map(JSON.parse).slice(-Number(process.argv[2]));for(const x of r)console.log("   request",x.t,"rows",x.rows,"persona in the system text",x.sys,"in the messages",x.inrows,"edited line",x.extra,"notes",x.fresh.join(" "))' $B/model.jsonl ${1:-3}; }
N=2 c spawn --file $B/project/first.md -d -n first --space $S; idle 1; send first zero "hello"; sleep 12; rows; sys 2
echo "######## B. /clear at the terminal"
tmux new-session -d -s t -x 180 -y 50 "cotal attach first --space $S"; sleep 8; shot() { tmux capture-pane -p -t t | grep -v '^ *$' | tail -${1:-14} | cut -c1-170 | sed 's/^/  | /'; }
shot 8; tmux send-keys -t t -l "/clear"; sleep 2; tmux send-keys -t t Enter; sleep 8; shot 8
tmux send-keys -t t -l "typed NOTE_afterclear_"; sleep 1; tmux send-keys -t t Enter; sleep 10; shot 10; sys 2
echo "-- a peer's message after /clear"; send first peer "hello"; sleep 12; sys 2
echo "-- /compact"; tmux send-keys -t t -l "/compact"; sleep 2; tmux send-keys -t t Enter; sleep 12; tmux send-keys -t t -l "typed NOTE_aftercompact_"; sleep 1; tmux send-keys -t t Enter; sleep 10; sys 2; tmux kill-session -t t
echo "######## A. the profile is edited while the agent runs"
cp first.md $B/first.orig; printf 'EDITED_LINE Be brief.\n' >> first.md; idle 1
N=8 c sleep first --space $S; rows
echo "-- original back"; cp $B/first.orig first.md; chmod 600 first.md; N=6 c sleep first --space $S; rows
echo "-- asleep, now edited, then wake"; printf 'EDITED_LINE Be brief.\n' >> first.md; N=8 c wake first --space $S; rows
echo "-- original back, wake"; cp $B/first.orig first.md; chmod 600 first.md; N=6 c wake first --space $S; idle 1; send first back "hello"; sleep 12; sys 2; talk
echo "-- edited again, then the whole stop"; printf 'EDITED_LINE Be brief.\n' >> first.md; N=10 c stop first --space $S; rows
endbox; echo "PROF-DONE $V"
