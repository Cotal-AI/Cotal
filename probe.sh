# What prompt.compose shows a hooks module of a managed agent: section ids, the launch text, and when it is asked.
Z=$(cd $(dirname $0) && pwd); V=$1; . $Z/base.sh; get $V
N=2 c setup --destination local -H claude --project $B/project -s $S --yes --plain; N=2 c up --space $S
printf -- '---\nname: first\nrole: default\nagent: claude\noperatingModel:\n  use: lead-run-lanes\n  role: reviewer\n  values:\n    resultTo: ROLE_one\n---\nPERSONA_first Answer each message with one word.\n' > first.md; chmod 600 first.md
N=3 c spawn --file $B/project/third.md -d -n third --space $S; idle 1
for p in /proc/[0-9]*; do [ "$(cat $p/comm 2>/dev/null)" = claude ] || continue; tr '\0' '\n' 2>/dev/null < $p/environ | grep -q "^COTAL_NAME=third$" || continue; PL=$(tr '\0' '\n' < $p/cmdline | grep -A1 -x -- --plugin-dir | grep '^/' | while read d; do [ -f $d/hooks/commands.js ] && echo $d; done | head -1); done
echo "plugin found: ${PL:+yes}"; chmod -R u+w $PL; cp $PL/hooks/commands.js $B/commands.before
node - $PL/hooks/commands.js $B/compose.log <<'N'
const fs=require("fs"),[,,f,log]=process.argv;let s=fs.readFileSync(f,"utf8");
const old="    const composed = await next(e);\n    return { ...composed, sections: [...composed.sections, STEER_SECTION] };";
if(s.split(old).length!==2)throw new Error("anchor");
s=s.replace(old,`    const composed = await next(e);
    const row = { id: await $.session.id().catch(String), traits: e.traits, sections: composed.sections.map((x) => x.id + ':' + x.scope[1] + ':' + x.text.length + (x.text.includes('PERSONA_') ? ' PERSONA' : '') + (x.text.includes('ROLE_') ? ' ROLE' : '')), skills: await $.env.get("COTAL_SKILLS_DIR").catch(String) };
    await $.process.run(['/bin/sh', '-c', 'cat >> ${log}'], { stdin: JSON.stringify(row) + '\\n' }).catch(() => {});
    return { ...composed, sections: [...composed.sections, STEER_SECTION] };`);
fs.writeFileSync(f,s);
N
echo "patched $?"
N=3 c spawn --file $B/project/first.md -d -n first --space $S; idle 2; 
L() { echo "-- $1"; node -e 'const r=require("fs").readFileSync(process.argv[1],"utf8").trim().split("\n").map(JSON.parse);const from=Number(process.argv[2]);for(const x of r.slice(from))console.log("  ",x.id.slice(0,8),x.traits.join(","),x.sections.join(" | "),x.skills?"skills yes":"skills "+x.skills);' $B/compose.log ${AT:-0}; AT=$(wc -l < $B/compose.log); }
AT=0; L start; send first zero hello; sleep 12; L "a message"
tmux new-session -d -s t -x 180 -y 50 "cotal attach first --space $S"; sleep 8
typed() { tmux send-keys -t t -l "$1"; sleep 2; tmux send-keys -t t Enter; sleep ${2:-10}; }
typed "typed NOTE_same_"; L "typed"; typed "/clear" 8; L "/clear"; typed "typed NOTE_clear_"; L "typed after /clear"; typed "/compact" 14; L "/compact"; typed "typed NOTE_compact_"; L "typed after /compact"
tmux kill-session -t t; endbox; echo "PROBE-DONE $V"
