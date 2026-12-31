#!/bin/bash
# Runs inside a disposable ubuntu:24.04 container: builds a minimal deb with the app's real postinst and postrm,
# wraps apt-get so the package install numbered FAIL_AT fails the way a held dpkg lock does, and runs
# scripts/check-command-line-linux.sh on it. FAIL_AT=none fails nothing. Ends with the check's exit status.
set -euo pipefail
umask 022
p=/tmp/pkg
mkdir -p $p/DEBIAN $p/usr/lib/Cotal/bin
printf 'Package: cotal\nVersion: 9.9.9\nArchitecture: all\nMaintainer: Cotal <check@example.invalid>\nDescription: check\n' > $p/DEBIAN/control
install -m 755 /installers/linux-postinst $p/DEBIAN/postinst
install -m 755 /installers/linux-postrm $p/DEBIAN/postrm
printf '#!/bin/sh\necho "cotal-ai 9.9.9"\n' > $p/usr/lib/Cotal/bin/cotal && chmod 755 $p/usr/lib/Cotal/bin/cotal
dpkg-deb --root-owner-group --build $p /tmp/cotal_9.9.9_all.deb >/dev/null
cat > /usr/local/sbin/apt-get <<EOF
#!/bin/bash
# No network: the image's package lists stay, and passwd and util-linux are already installed.
case "\$1" in update) exit 0 ;; esac
case " \$* " in *" passwd util-linux "*) exit 0 ;; esac
if [ "\$1" = install ] && [[ " \$* " == *.deb\ * ]]; then
  n=\$(( \$(cat /tmp/deb-installs 2>/dev/null || echo 0) + 1 )); echo "\$n" > /tmp/deb-installs
  if [ "\$n" = "${FAIL_AT:?}" ]; then echo "E: Could not get lock /var/lib/dpkg/lock-frontend. It is held by process 4242 (apt-get)" >&2; exit 100; fi
fi
exec /usr/bin/apt-get "\$@"
EOF
chmod 755 /usr/local/sbin/apt-get
set +e
bash /scripts/check-command-line-linux.sh /tmp/cotal_9.9.9_all.deb
status=$?
echo "check exit $status"
exit $status
