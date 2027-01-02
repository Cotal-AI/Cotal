# A person edits, moves or deletes an agent's profile while it runs, then stops it with its conversation kept.
Z=$(cd $(dirname $0) && pwd); V=$1; . $Z/base.sh; get $V; 
MD=$(dirname "$(find $B/npm/lib/node_modules -path '*@cotal-ai/manager/dist/preservation.js' | head -1)"); [ -f "$MD/preservation.js" ] || { echo "no manager files"; endbox; echo STOP-DONE; exit 1; }
for f in preservation preserved-resume retained-source sleep; do [ -f $MD/$f.js ] || echo "missing $f"; cp $Z/$f.js $MD/$f.js; done; node --check $MD/sleep.js && echo "manager files replaced: 4"
N=2 c setup --destination local -H claude --project $B/project -s $S --yes --plain; N=2 c up --space $S
put() { cp $B/first.orig first.md; chmod 600 first.md; }
N=2 c spawn --file $B/project/first.md -d -n first --space $S; idle 1; send first zero "hello"; sleep 10; rows; cp first.md $B/first.orig
echo "######## 1. edited while it runs"; printf 'EDITED_LINE Be brief.\n' >> first.md
echo "-- the question an update asks first"; N=9 c invoke manager sleep --name first --admin --args '{"check":true}' --space $S
echo "-- sleep"; N=9 c sleep first --space $S; rows
echo "-- wake with the edited profile"; N=9 c wake first --space $S; rows
echo "-- wake with the original one"; put; N=6 c wake first --space $S; idle 1; send first one "hello"; sleep 12; rows; talk
echo "######## 2. edited, then sleep --now in a turn"; printf 'EDITED_LINE Be brief.\n' >> first.md; send first long "LONG_60 work"; sleep 8; rows
N=9 c sleep first --now --space $S; rows; put; N=6 c wake first --space $S; idle 1; rows
echo "######## 3. deleted"; rm first.md; N=9 c sleep first --space $S; rows; N=9 c wake first --space $S; put; N=6 c wake first --space $S; idle 1; rows
echo "######## 4. edited, then the program is killed"; printf 'EDITED_LINE Be brief.\n' >> first.md
for p in /proc/[0-9]*; do [ "$(cat $p/comm 2>/dev/null)" = claude ] || continue; tr '\0' '\n' 2>/dev/null < $p/environ | grep -q "^COTAL_NAME=first$" && kill -9 ${p#/proc/}; done; sleep 15; cotal ps --all --space $S --plain 2>/dev/null < /dev/null | cut -c1-240 | head -8
N=6 cotal manager logs --space $S --tail 30 2>/dev/null < /dev/null | grep -a 'first' | tail -6 | cut -c1-300
put; N=6 c wake first --space $S; idle 1; send first two "hello"; sleep 12; talk
endbox; echo "STOP-DONE $V $SRC"
