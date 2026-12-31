#!/usr/bin/env bash
# Run only in a clean, disposable systemd container. Builds tiny Cotal fixtures, not the desktop app.
set -euo pipefail
export DO_NOT_TRACK=1 LC_ALL=C DEBIAN_FRONTEND=noninteractive
[[ $EUID == 0 && $(systemd-detect-virt --container) == lxc && $# -ge 2 && $# -le 3 && -d /run/systemd/system ]] || exit 2
kind=$1
source_tree=$(realpath "$2")
mode=${3:-fixed}
[[ $kind == deb || $kind == rpm ]]
[[ $mode == fixed || $mode == baseline ]]
command_dir=$source_tree/src-tauri/installers/command-line
unit_dir=$source_tree/src-tauri/installers/linux-update
work=$(mktemp -d)
control=/run/cotal-package-lifecycle-proof
state=/var/lib/cotal-package-update
timer=cotal-package-update.timer
worker=cotal-package-update@install.service
proxy=/etc/apt/apt.conf.d/99-cotal-lifecycle-proof
[[ ! -e $state && ! -e /usr/lib/Cotal && ! -e $proxy && ! -L $proxy ]]
mkdir "$control"
trap 'rm -f -- "$proxy"; touch "$control/release"; if [[ -n ${server:-} ]]; then kill "$server" 2>/dev/null || :; fi; rm -rf -- "$control" "$work"' EXIT
export GNUPGHOME=$work/gnupg COTAL_LINUX_REPO_SIGNING_FINGERPRINT
mkdir -m 700 "$GNUPGHOME"
gpg --batch --passphrase '' --quick-generate-key 'Cotal lifecycle fixture <fixture@example.invalid>' rsa2048 sign 1d
COTAL_LINUX_REPO_SIGNING_FINGERPRINT=$(gpg --batch --with-colons --list-secret-keys | awk -F: '$1=="fpr" && !seen++ {print $10}')
gpg --armor --export "$COTAL_LINUX_REPO_SIGNING_FINGERPRINT" > "$work/key.asc"

fixture() {
  local version=$1 layout=${2:-overlay} root=$work/root-$1
  install -d "$root/usr/lib/Cotal" "$root/usr/lib/Cotal/bin"
  printf '#!/bin/sh\nexit 0\n' > "$root/usr/lib/Cotal/bin/cotal"
  chmod 755 "$root/usr/lib/Cotal/bin/cotal"
  printf '%s\n' "$kind" > "$root/usr/lib/Cotal/package-format"
  if [[ $layout == overlay ]]; then
    install -d "$root/usr/lib/systemd/system" "$root/usr/share/keyrings"
    install -m 644 "$unit_dir"/package-update "$root/usr/lib/Cotal/"
    if [[ $mode == fixed ]]; then install -m 644 "$unit_dir"/package-update-pre-invoke "$root/usr/lib/Cotal/"; fi
    install -m 644 "$unit_dir"/cotal-package-update* "$root/usr/lib/systemd/system/"
    install -m 644 "$work/key.asc" "$root/usr/share/keyrings/cotal-archive.asc"
    if [[ $kind == deb ]]; then
      printf 'Types: deb\nURIs: http://127.0.0.1:18395/apt\nSuites: stable\nComponents: main\nSigned-By: /usr/share/keyrings/cotal-archive.asc\n' > "$root/usr/lib/Cotal/cotal.sources"
      { cat "$root/usr/lib/Cotal/cotal.sources"; echo 'Enabled: no'; } > "$root/usr/lib/Cotal/cotal-system.sources"
    else
      printf '[cotal-desktop]\nname=Cotal Desktop\nbaseurl=http://127.0.0.1:18395/rpm/$basearch\nenabled=0\ngpgcheck=1\nrepo_gpgcheck=1\ngpgkey=file:///usr/share/keyrings/cotal-archive.asc\nincludepkgs=cotal\nskip_if_unavailable=0\n' > "$root/usr/lib/Cotal/cotal.repo"
    fi
  fi
  if [[ $kind == deb ]]; then
    mkdir "$root/DEBIAN"
    printf 'Package: cotal\nVersion: %s\nArchitecture: %s\nMaintainer: Cotal Proof <proof@example.invalid>\nDescription: Disposable lifecycle fixture\n' "$version" "$(dpkg --print-architecture)" > "$root/DEBIAN/control"
    for hook in postinst prerm postrm; do
      if [[ -f $command_dir/linux-$hook ]]; then install -m 755 "$command_dir/linux-$hook" "$root/DEBIAN/$hook"; fi
    done
    if [[ $version == 1.0.2 ]]; then
      { printf '#!/bin/sh\n'; install_barrier; } > "$root/DEBIAN/preinst"
      chmod 755 "$root/DEBIAN/preinst"
    fi
    dpkg-deb --build --root-owner-group "$root" "$work/cotal-$version.deb"
  else
    {
      printf 'Name: cotal\nVersion: %s\nRelease: 1\nLicense: MIT\nSummary: Disposable lifecycle fixture\n%%description\nDisposable fixture.\n' "$version"
      printf '%%install\nmkdir -p %%{buildroot}\ncp -a %s/. %%{buildroot}/\n' "$root"
      if [[ $version == 1.0.2 ]]; then printf '%%pre\n'; install_barrier; fi
      printf '%%post\n'; cat "$command_dir/linux-postinst"
      if [[ -f $command_dir/linux-prerm ]]; then printf '%%preun\n'; cat "$command_dir/linux-prerm"; fi
      printf '%%postun\n'; cat "$command_dir/linux-postrm"
      printf '%%files\n/usr/lib/Cotal\n'
      if [[ $layout == overlay ]]; then printf '/usr/lib/systemd/system/cotal-package-update*\n/usr/share/keyrings/cotal-archive.asc\n'; fi
    } > "$work/cotal.spec"
    rpmbuild --define "_topdir $work/rpmbuild" -bb "$work/cotal.spec"
    cp "$work/rpmbuild/RPMS/$(rpm -E '%{_arch}')/cotal-$version-1.$(rpm -E '%{_arch}').rpm" "$work/cotal-$version.rpm"
  fi
}

install_barrier() {
  cat <<'SH'
if [ -e /run/cotal-package-lifecycle-proof/pause-install ]; then
  touch /run/cotal-package-lifecycle-proof/install-started
  for _ in $(seq 1 200); do
    [ ! -e /run/cotal-package-lifecycle-proof/release ] || break
    sleep .05
  done
fi
SH
}

installed() {
  if [[ $kind == deb ]]; then dpkg-query -W -f='${db:Status-Status} ${Version}' cotal 2>/dev/null | awk '$1=="installed" {print $2}'; else rpm -q --queryformat '%{VERSION}' cotal 2>/dev/null; fi
}
install_version() {
  if [[ $kind == deb ]]; then dpkg -i "$work/cotal-$1.deb"; else rpm -U "$work/cotal-$1.rpm"; fi
}
fresh_install() {
  if [[ $kind == deb ]]; then dpkg --purge cotal; fi
  install_version "$1"
}
remove_package() {
  if [[ $kind == deb ]]; then dpkg --remove cotal; else rpm -e cotal; fi
}
assert_removed() {
  local source=/etc/yum.repos.d/cotal-desktop.repo
  [[ $kind != deb ]] || source=/etc/apt/sources.list.d/cotal-desktop.sources
  [[ -z $(installed | grep -E '^[0-9]+\.' || :) && ! -e $source && ! -L $source && ! -e /usr/share/keyrings/cotal-archive.asc && ! -e $state ]] || return 1
  for unit in "$timer" "$worker" cotal-package-update@scheduled.service cotal-package-update@check.service; do
    case "$(systemctl show -p ActiveState --value "$unit")" in inactive | failed) ;; *) return 1 ;; esac
  done
}
wait_file() {
  for _ in $(seq 1 240); do [[ ! -e $1 ]] || return 0; sleep .1; done
  journalctl -u "$worker" -n 25 --no-pager
  return 1
}

fixture 1.0.0
fixture 1.0.1
fixture 1.0.2
fixture 1.0.3 plain
bash "$source_tree/scripts/build-linux-repository.sh" "$work/repo" "$work/cotal-1.0.2.$kind"
cat > "$work/server.py" <<'PY'
import http.server, pathlib, sys, time, urllib.parse
root, control = sys.argv[1:]
control = pathlib.Path(control)
class Handler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=root, **kwargs)
    def do_GET(self):
        url = urllib.parse.urlsplit(self.path)
        if url.netloc:
            (control / 'proxy-seen').touch()
        self.path = url.path
        if self.path.endswith(('.deb', '.rpm')) and (control / 'pause-download').exists():
            (control / 'download-started').touch()
            for _ in range(600):
                if (control / 'release').exists():
                    break
                time.sleep(.05)
        super().do_GET()
http.server.ThreadingHTTPServer(('127.0.0.1', 18395), Handler).serve_forever()
PY
python3 "$work/server.py" "$work/repo" "$control" > "$work/http.log" 2>&1 &
server=$!
for _ in $(seq 1 30); do
  if (exec 8<>/dev/tcp/127.0.0.1/18395) 2>/dev/null; then break; fi
  sleep .1
done

fresh_install 1.0.0
if [[ $mode == fixed ]]; then
  [[ $(stat -c '%U:%G %a' /usr/lib/Cotal/package-update /usr/lib/Cotal/package-update-pre-invoke) == $'root:root 644\nroot:root 644' ]]
  echo "PASS $kind: the worker and its install hook are root:root 644"
fi
systemctl is-enabled --quiet "$timer"
systemctl start cotal-package-update@disable.service
systemctl disable --now "$timer"
install_version 1.0.1
if [[ $mode == baseline ]]; then
  systemctl is-enabled --quiet "$timer"
  echo "REPRO $kind: upgrade re-enabled administrator-disabled timer"
else
  [[ $(systemctl is-enabled "$timer" || :) == disabled && -e $state/automatic-off ]]
  echo "PASS $kind: upgrade preserved disabled timer and Off"
fi
systemctl disable --now "$timer"
systemctl mask "$timer"
if [[ $mode == baseline ]]; then
  if install_version 1.0.2; then
    [[ -L /etc/systemd/system/timers.target.wants/$timer ]]
  else
    if [[ $kind == deb ]]; then
      [[ $(dpkg-query -W -f='${db:Status-Status}' cotal) == half-configured ]]
    else
      [[ -L /etc/systemd/system/timers.target.wants/$timer ]]
    fi
  fi
  echo "REPRO $kind: masked timer was re-enabled underneath the mask or failed configuration"
else
  install_version 1.0.2
  [[ $(installed) == 1.0.2 && $(systemctl is-enabled "$timer" || :) == masked && -e $state/automatic-off ]]
  [[ ! -L /etc/systemd/system/timers.target.wants/$timer ]]
  echo "PASS $kind: upgrade preserved mask and Off without failing configuration"
fi
systemctl unmask "$timer"
remove_package
assert_removed
fresh_install 1.0.0
systemctl disable --now "$timer"

if [[ $kind == deb ]]; then
  printf 'Acquire::http::Proxy::cotal-proof.invalid "http://127.0.0.1:18395";\n' > "$proxy"
  printf 'Types: deb\nURIs: http://cotal-proof.invalid/apt\nSuites: stable\nComponents: main\nSigned-By: /usr/share/keyrings/cotal-archive.asc\n' > /usr/lib/Cotal/cotal.sources
  if [[ $mode == baseline ]]; then
    ! systemctl start cotal-package-update@check.service
    grep -Fq '"reason":"network"' "$state/receipt.json"
    [[ ! -e $control/proxy-seen ]]
    echo 'REPRO deb: apt.conf.d proxy ignored'
  else
    systemctl start cotal-package-update@check.service
    grep -Fq '"reason":"available"' "$state/receipt.json"
    [[ -e $control/proxy-seen ]]
    echo 'PASS deb: apt.conf.d proxy reached the signed repository'
  fi
  rm -f -- "$proxy"
  fresh_install 1.0.1
fi

touch "$control/pause-download"
systemctl start --no-block "$worker"
wait_file "$control/download-started"
remove_package
if [[ $mode == baseline ]]; then
  systemctl is-active --quiet "$worker" || [[ $(systemctl show -p ActiveState --value "$worker") == activating ]]
  [[ ! -d $state ]]
  echo "REPRO $kind: removal deleted state while the download worker was running"
  systemctl stop "$worker"
else
  assert_removed
fi
touch "$control/release"
if [[ $mode == fixed ]]; then
  sleep .3
  assert_removed
  echo "PASS $kind: removal during download stopped the worker and stayed removed"
fi
rm -f "$control/pause-download" "$control/release"

if [[ $mode == fixed ]]; then
  install_version 1.0.1
  systemctl disable --now "$timer"
  touch "$control/pause-install"
  systemctl start --no-block "$worker"
  wait_file "$control/install-started"
  remove_package > "$work/removal.log" 2>&1 &
  remover=$!
  sleep .3
  touch "$control/release"
  if ! wait "$remover"; then
    cat "$work/removal.log"
    grep -Eiq 'lock|another process' "$work/removal.log"
    for _ in $(seq 1 120); do [[ $(systemctl show -p ActiveState --value "$worker") != activating ]] && break; sleep .1; done
    [[ $(installed) == 1.0.2 ]]
    remove_package
  fi
  assert_removed
  echo "PASS $kind: removal requested during install stayed removed (retry if package manager locked)"
  if [[ $kind == deb ]]; then
    dpkg --purge cotal
    assert_removed
    echo 'PASS deb: purge left no updater files'
  fi
  fresh_install 1.0.0
  install_version 1.0.3
  [[ $(installed) == 1.0.3 && ! -L /etc/apt/sources.list.d/cotal-desktop.sources && ! -L /etc/yum.repos.d/cotal-desktop.repo && ! -L /etc/systemd/system/timers.target.wants/$timer && ! -e $state && ! -e /usr/share/keyrings/cotal-archive.asc ]]
  [[ $(systemctl show -p ActiveState --value "$timer") == inactive ]]
  echo "PASS $kind: installer-only crossgrade cleaned updater links"
  fixture 1.0.4
  install_version 1.0.4
  [[ $(installed) == 1.0.4 && -d $state && ! -e $state/automatic-off ]]
  if ! systemctl is-enabled "$timer"; then
    echo "FAIL $kind: installer-only upgrade did not enable the timer although the switch is On" >&2
    exit 1
  fi
  for _ in {1..50}; do systemctl is-active --quiet "$timer" && break; sleep .1; done
  systemctl is-active --quiet "$timer"
  systemctl show -p SubState -p Triggers "$timer" > "$work/timer-properties"
  grep -Eq '^SubState=(waiting|running)$' "$work/timer-properties"
  grep -Fxq 'Triggers=cotal-package-update@scheduled.service' "$work/timer-properties"
  echo "PASS $kind: installer-only upgrade enabled and started the timer"
  remove_package
  assert_removed
  if [[ $kind == deb ]]; then
    [[ $(dpkg-query -W -f='${db:Status-Status}' cotal) == config-files ]]
    install_version 1.0.4
    systemctl is-enabled --quiet "$timer"
    remove_package
    dpkg --purge cotal
    assert_removed
    echo 'PASS deb: reinstall without purge enabled the timer and final purge left no updater files'
  fi
  fresh_install 1.0.3
  systemctl mask "$timer"
  install_version 1.0.4
  [[ $(installed) == 1.0.4 && $(systemctl is-enabled "$timer" || :) == masked ]]
  [[ ! -L /etc/systemd/system/timers.target.wants/$timer ]]
  remove_package
  [[ $(systemctl is-enabled "$timer" || :) == masked ]]
  systemctl unmask "$timer"
  assert_removed
  if [[ $kind == deb ]]; then dpkg --purge cotal; fi
  echo "PASS $kind: first updater setup respected the existing administrator mask"

  touch "$state"
  install_version 1.0.4
  [[ $(installed) == 1.0.4 && -f $state ]]
  [[ ! -L /etc/systemd/system/timers.target.wants/$timer ]]
  rm -- "$state"
  remove_package
  if [[ $kind == deb ]]; then dpkg --purge cotal; fi
  assert_removed
  echo "PASS $kind: unavailable updater state did not fail the package transaction"

  fresh_install 1.0.4
  systemctl start cotal-package-update@disable.service
  systemctl disable --now "$timer"
  if [[ $kind == rpm ]]; then rpm -U --replacepkgs "$work/cotal-1.0.4.rpm"; else install_version 1.0.4; fi
  [[ $(systemctl is-enabled "$timer" || :) == disabled && -e $state/automatic-off ]]
  remove_package
  assert_removed
  if [[ $kind == deb ]]; then dpkg --purge cotal; fi
  echo "PASS $kind: same-version reinstall preserved the disabled timer and Off"

  # A non-directory in place of the wants directory makes mkdir fail even as root.
  wants_dir=/etc/systemd/system/timers.target.wants
  mv "$wants_dir" "$work/timers.target.wants"
  touch "$wants_dir"
  install_version 1.0.4
  [[ $(installed) == 1.0.4 && ! -L $wants_dir/$timer ]]
  ! systemctl is-active --quiet "$timer"
  if [[ -e $state ]]; then
    echo "FAIL $kind: timer setup failure left updater state that prevents retry" >&2
    exit 1
  fi
  rm -- "$wants_dir"
  mv "$work/timers.target.wants" "$wants_dir"
  if [[ $kind == rpm ]]; then rpm -U --replacepkgs "$work/cotal-1.0.4.rpm"; else install_version 1.0.4; fi
  [[ -d $state ]]
  systemctl is-enabled --quiet "$timer"
  remove_package
  assert_removed
  if [[ $kind == deb ]]; then dpkg --purge cotal; fi
  echo "PASS $kind: timer setup failure was nonfatal and reinstall enabled the timer"
fi
