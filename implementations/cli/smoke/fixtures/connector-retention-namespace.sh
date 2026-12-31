set -euo pipefail
repo=$1
jail=$2
mount -t tmpfs -o mode=0755 tmpfs "$jail"
for path in /usr /bin /lib /lib64 /etc "$(dirname "$3")" "$repo"; do
  if [ -e "$path" ]; then
    if [ -e "$jail$path" ]; then continue; fi
    mkdir -p "$jail$path"
    mount --bind "$path" "$jail$path"
  fi
done
mkdir "$jail/proc" "$jail/lab" "$jail/dev"
mount -t proc proc "$jail/proc"
touch "$jail/dev/null"
mount --bind /dev/null "$jail/dev/null"
export TMPDIR=/lab
unset TMP TEMP
exec /usr/sbin/chroot "$jail" /usr/bin/setpriv --bounding-set=-sys_ptrace "$3" --import "$repo/node_modules/tsx/dist/loader.mjs" "$4" --isolated-retention
