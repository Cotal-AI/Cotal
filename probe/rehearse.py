"""Rehearse the key command in a terminal of an installed Ubuntu 26.04, with a throwaway key. Prints one line per check."""
import base64, hashlib, io, json, mmap, pathlib, re, subprocess, sys, tarfile, time
import pexpect
from nacl.public import PrivateKey, SealedBox

work, script, scripts = (pathlib.Path(word) for word in sys.argv[1:4])
phrase, password = "rehearsal only no real key 27", "rehearsal"
passed = 0


def ok(name, good, seen=""):
    global passed
    print(("PASS " if good else "FAIL ") + name + (f": {seen}" if seen else ""), flush=True)
    if not good:
        raise SystemExit(1)
    passed += 1


def plain(text):
    text = re.sub(r"\x1b\[(\d+)C", lambda move: " " * int(move[1]), text)
    return re.sub(r"\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[\[(][0-9;?!]*[A-Za-z0-9]|[\r\x0e\x0f]", "", text)


# The only change to the script: a throwaway key pair in the place of GitHub's.
github = PrivateKey.generate()
real = script.read_text()
line = re.search(r"^github_key=\S+$", real, re.M)[0]
key = real.replace(line, "github_key=" + base64.b64encode(bytes(github.public_key)).decode())
changed = [a for a, b in zip(real.splitlines(), key.splitlines()) if a != b]
ok("one line of the script differs from the real one", changed == [line] and len(real.splitlines()) == len(key.splitlines()))
number = hashlib.sha256(key.encode()).hexdigest()
command = f"/usr/bin/sudo sh -c 'install -m 700 /home/owner/cotal-linux-key/key /root/key && echo \"{number}  /root/key\" | sha256sum -c && bash /root/key'; /usr/bin/sudo -k"

setup = r"""#!/bin/bash
set -ex
printf 'label: gpt\nsize=1G, type=swap\ntype=linux\n' | sfdisk /dev/vdb
udevadm settle
mkswap /dev/vdb1; mkfs.ext4 -q /dev/vdb2
mount /dev/vdb2 /mnt; cp -a /home/. /mnt/; umount /mnt
printf '/dev/vdb1 none swap sw 0 0\n/dev/vdb2 /home ext4 defaults 0 1\n' >> /etc/fstab
systemctl daemon-reload; mount /home; swapon -a
cat > /etc/default/grub.d/99-rehearsal.cfg <<'GRUB'
GRUB_DISABLE_RECOVERY=false
GRUB_TIMEOUT_STYLE=hidden
GRUB_TIMEOUT=0
GRUB_CMDLINE_LINUX_DEFAULT="quiet"
GRUB_FORCE_PARTUUID=
GRUB_CMDLINE_LINUX="console=tty0 console=ttyS0,115200"
GRUB
update-grub
install -d -o owner -g owner -m 700 /home/owner/cotal-linux-key
install -o owner -g owner -m 600 /run/key /home/owner/cotal-linux-key/key
# An agent as on the real computer: the owner's own login, without anyone logged in, able to use Docker.
sudo -u owner mkdir -p /home/owner/.config/systemd/user/default.target.wants
cat > /home/owner/.config/systemd/user/agent.service <<'UNIT'
[Service]
ExecStart=/bin/bash -c 'while sleep 1; do date +%%s >> /home/owner/agent.log; done'
UNIT
ln -s ../agent.service /home/owner/.config/systemd/user/default.target.wants/agent.service
chown -R owner:owner /home/owner/.config
usermod -aG docker owner
loginctl enable-linger owner
systemctl restart user@1000.service
install -m 755 /run/gh /usr/bin/gh
touch /var/lib/rehearsal-ready
"""
# A stand-in for GitHub: it answers as the owner only, and keeps what it is given.
github_stand_in = f"""#!/bin/bash
[[ $(id -un) == owner && $HOME == /home/owner ]] || exit 9
secrets=repos/Cotal-AI/Cotal/environments/linux-repository/secrets
case "$*" in
  "api $secrets/public-key --jq"*) [[ ! -e ~/offline ]] || exit 1; cat ~/key-of-github ;;
  "api $secrets --jq"*) [[ "$*" != *names:* ]] || echo names:; [[ ! -e ~/stored ]] || echo COTAL_LINUX_REPOSITORY_SIGNING_SUBKEY ;;
  "api -X PUT $secrets/COTAL_LINUX_REPOSITORY_SIGNING_SUBKEY --input -") cat > ~/stored ;;
  *) exit 8 ;;
esac
"""
github_public = base64.b64encode(bytes(github.public_key)).decode() + " " + re.search(r"^github_key_id=(\d+)$", real, re.M)[1]
encode = lambda text: base64.b64encode(text.encode()).decode()
(work / "user-data").write_text(f"""#cloud-config
users:
  - name: owner
    uid: 1000
    groups: sudo
    shell: /bin/bash
    lock_passwd: false
    plain_text_passwd: {password}
package_update: true
packages: [friendly-recovery, gnupg, python3-nacl, docker.io, whiptail]
write_files:
  - {{path: /run/key, encoding: b64, content: {encode(key)}}}
  - {{path: /run/gh, encoding: b64, content: {encode(github_stand_in)}}}
  - {{path: /run/setup, encoding: b64, content: {encode(setup)}}}
runcmd:
  - bash /run/setup
""")
(work / "meta-data").write_text("instance-id: rehearsal\nlocal-hostname: rehearsal\n")
subprocess.run(["cloud-localds", work / "seed.img", work / "user-data", work / "meta-data"], check=True)

tty = pexpect.spawn("qemu-system-x86_64", [
    "-machine", "q35", "-enable-kvm", "-cpu", "host", "-smp", "4", "-m", "6144", "-display", "none", "-vga", "std",
    "-chardev", "stdio,id=console,signal=off", "-serial", "chardev:console", "-monitor", "none",
    "-drive", f"if=virtio,format=raw,file={work}/system.img", "-drive", f"if=virtio,format=raw,file={work}/second.img",
    "-drive", f"if=virtio,format=raw,file={work}/seed.img", "-netdev", "user,id=net", "-device", "virtio-net-pci,netdev=net",
], encoding="utf-8", codec_errors="replace", timeout=120, dimensions=(40, 200))
tty.logfile_read = open(work / "console.log", "a")


def quiet_shell():
    tty.sendline("bind 'set enable-bracketed-paste off'; unset PS0 PROMPT_COMMAND; stty cols 1000 -echo; PS1='READY''> '")
    tty.expect("READY> ")


def login():
    tty.expect("login: ", timeout=900)
    for _ in range(40):  # Cloud-init sets the password a little after the first prompt.
        tty.sendline("owner")
        tty.expect("Password: ", timeout=60)
        tty.sendline(password)
        if tty.expect([r"\$ ", "Login incorrect"], timeout=60) == 0:
            return quiet_shell()
        time.sleep(5)
        tty.expect("login: ", timeout=60)
    ok("login", False)


def run(words, timeout=60):
    tty.sendline(words + "; echo STATUS=$?")
    tty.expect(r"STATUS=(\d+)\r*\n", timeout=timeout)
    status, text = int(tty.match[1]), plain(tty.before).strip()
    tty.expect("READY> ")
    return status, text


def until(name, words, seconds):
    end = time.time() + seconds
    while time.time() < end:
        if run(words)[0] == 0:
            return ok(name, True)
        time.sleep(3)
    ok(name, False, run("cloud-init status --long; tail -n 20 /var/log/cloud-init-output.log")[1])


def as_root(words, timeout=60):
    tty.sendline(words + "; echo STATUS=$?")
    tty.expect("(?i)password[^\n]*: ", timeout=60)
    tty.sendline(password)
    tty.expect(r"STATUS=(\d+)\r*\n", timeout=timeout)
    status, text = int(tty.match[1]), plain(tty.before).strip()
    tty.expect("READY> ")
    return status, text


login()
until("the computer is set up", "test -e /var/lib/rehearsal-ready", 900)
ok("control: swap, a network, Docker and an agent are on", run("[[ $(wc -l < /proc/swaps) -gt 1 ]] && ip -o address show scope global | grep -q . && pgrep -x dockerd && sleep 3 && test -s ~/agent.log && systemctl --user is-active agent")[0] == 0)

# The one command of the normal session.
run("cp ~/cotal-linux-key/key ~/good; echo '# changed' >> ~/cotal-linux-key/key")
status, text = as_root(command)
ok("a changed file is refused and nothing is started", "FAILED" in text and "passphrase" not in text, text[-200:])
run("mv ~/good ~/cotal-linux-key/key")

def begin():
    tty.sendline(command + "; echo STATUS=$?")
    tty.expect("(?i)password[^\n]*: ", timeout=60); tty.sendline(password)
def ends():
    tty.expect(r"STATUS=(\d+)\r*\n", timeout=180)
    text = plain(tty.before); tty.expect("READY> ")
    return text
def twice(first, second):
    tty.expect("offline backup: "); time.sleep(0.5); tty.sendline(first); tty.expect("again: "); time.sleep(0.5); tty.sendline(second)

run("echo 'another key 1' > ~/key-of-github")
begin(); text = ends()
ok("another key at GitHub stops it before the passphrase", "STOP. GitHub uses another key now. Nothing was made." in text and "Passphrase" not in text, text[-200:])
run(f"echo '{github_public}' > ~/key-of-github; touch ~/offline")
begin(); text = ends()
ok("no answer from GitHub stops it before the passphrase", "STOP. GitHub did not answer. Nothing was made." in text and "Passphrase" not in text, text[-200:])
run("rm ~/offline")
for first, second, words in ((phrase, "rehearsal only no real kez 27", "The two passphrases differ."), ("too short", "too short", "needs at least 16 characters")):
    begin(); twice(first, second); text = ends()
    ok("it stops: " + words, words in text and "Nothing was made." in text and first not in text, text[-250:])
    ok("nothing is left", run("[[ ! -e ~/cotal-linux-key/result && ! -e ~/stored ]]")[0] == 0)

# Another program of the same login looks for the key the whole time.
seeker = r"""
while sleep 0.05; do
  for process in $(ls -d /proc/[0-9]* | sort -t/ -k3 -n | tail -n 60); do
    ls "$process/root/dev/shm/key" "$process/root/dev/shm/out" > /dev/null 2>&1 && echo "folder $process" >> ~/found
    grep -aq 'PGP PRIVATE KEY BLOCK' "$process/environ" "$process/cmdline" 2> /dev/null && echo "words $process" >> ~/found
  done
  ls "/proc/$$/root/etc/hostname" > /dev/null 2>&1 && echo look >> ~/looks
done
"""
run(f"echo {encode(seeker)} | base64 -d > ~/seeker; (bash ~/seeker > /dev/null 2>&1 & echo $! > ~/seeker.pid)")
begin(); twice(phrase, phrase); text = ends()
run("kill $(cat ~/seeker.pid)")
fingerprint = re.search(r"Signing fingerprint: ([0-9A-F]{40})", text)[1]
ok("it ends well and shows a fingerprint", "Done. The key is made and GitHub has its part." in text and phrase not in text)
print("NOTE the last screen:\n" + text[text.index("Done."):], flush=True)
looks = int(run("wc -l < ~/looks")[1])
ok("another program of the same login found nothing", run("test ! -e ~/found")[0] == 0, run("cat ~/found")[1][:300])
ok("control: it looked while the script ran", looks >= 5, f"{looks} looks")
ok("no folder or program of the script is left", run("! pgrep -x gpg-agent && [[ -z $(ls -A /dev/shm) ]] && ! systemctl list-units --type=scope --plain --no-legend | grep -q 'run-.*scope.*bash'")[0] == 0)
begin(); text = ends()
ok("a second run changes nothing", "STOP. There is already a folder" in text, text[-200:])
ok("the agent ran the whole time", run("sleep 2; [[ $(( $(date +%s) - $(tail -n 1 ~/agent.log) )) -le 3 ]]")[0] == 0)
stored = json.loads(run("cat ~/stored")[1])
status, text = run("cd ~/cotal-linux-key/result && stat -c '%n %U %a' *")
print("NOTE " + text.replace("\n", ", "), flush=True)
ok("three files belong to the owner alone", text.split() == ["primary-backup.asc", "owner", "600", "public-key.asc", "owner", "600", "signing-subkey.sealed", "owner", "600"])
status, text = run("tar -cz * | base64 -w 76")
files = tarfile.open(fileobj=io.BytesIO(base64.b64decode("".join(text.split()))))
backup, public, sealed = (files.extractfile(name).read() for name in ("primary-backup.asc", "public-key.asc", "signing-subkey.sealed"))
tty.sendline("/usr/bin/sudo poweroff"); tty.expect("(?i)password[^\n]*: "); tty.sendline(password)
tty.expect(pexpect.EOF, timeout=180)

ok("GitHub got the same encrypted signing key, with the right key number", stored == {"encrypted_value": sealed.decode().strip(), "key_id": github_public.split()[1]})

# What GitHub and the release do with the files.
subkey = SealedBox(github).decrypt(base64.b64decode(sealed))
ok("only GitHub's key opens the signing key", subkey.startswith(b"-----BEGIN PGP PRIVATE KEY BLOCK-----"))
(work / "public.asc").write_bytes(public)
for name in ("release", "restore"):
    (work / name).mkdir(mode=0o700)
subprocess.run(["bash", scripts / "check-linux-package-key.sh", work / "public.asc", fingerprint], check=True)
# gh and GitHub hand the secret on without its last line break.
subprocess.run(["bash", scripts / "check-linux-signing-subkey.sh", work / "public.asc", fingerprint], input=subkey.rstrip(b"\n"), check=True, env={"PATH": "/usr/bin:/bin", "GNUPGHOME": str(work / "release")})
gpg = lambda home, *words, **more: subprocess.run(["gpg", "--homedir", str(work / home), "--batch", "--quiet", "--pinentry-mode", "loopback", *words], check=True, capture_output=True, **more).stdout
signature = gpg("release", "--local-user", fingerprint + "!", "--detach-sign", input=b"Cotal\n")
ok("the release's own checks accept both files, and the subkey signs", len(signature) > 50)
opened = gpg("restore", "--passphrase", phrase, "--decrypt", input=backup)
gpg("restore", "--import", input=opened)
listing = gpg("restore", "--with-colons", "--list-secret-keys").decode()
ok("the backup opens with the passphrase and holds the whole key", fingerprint in listing and listing.count("sec:") == 1 and listing.count("ssb:") == 1 and ":#:" not in listing)

# Neither disk ever held anything readable.
def on_disks(words):
    found = []
    for name in ("system.img", "second.img"):
        with (work / name).open("rb") as disk, mmap.mmap(disk.fileno(), 0, access=mmap.ACCESS_READ) as data:
            if data.find(words) >= 0:
                found.append(name)
    return found
body = lambda text: [line for line in text.splitlines() if len(line) == 64]
ok("control: the public key is found on the disk", on_disks(body(public)[0]) == ["second.img"])
secret_lines = body(subkey)[1:] + body(opened)[1:]
public_lines = set(body(public))
ok("no line of the secret keys is on either disk", all(not on_disks(line) for line in secret_lines if line not in public_lines), f"{len(secret_lines)} lines")
ok("the passphrase is on neither disk", on_disks(phrase.encode()) == [])
print(f"done: {passed} checks passed")
