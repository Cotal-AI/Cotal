import datetime
import ipaddress
import json
import shutil
import ssl
import stat
import subprocess
import time
from pathlib import Path
from uuid import UUID, uuid4

from server import serving


def missing(reason):
    return {'status': 'not measurable here', 'reason': reason}


def open_fixture(app, mode, url, ua=False):
    app.wait('setup', seconds=20)
    begin = app.cmd('make ' + mode)
    if ua:
        app.wait('ua-ready', lambda data: data['ok'], begin)
    return app.page('site', 'store-ready', app.cmd('load ' + url))


def permissions(path):
    return oct(stat.S_IMODE(path.stat().st_mode)) if path.exists() else None


def store_access(profile, identifier, os_name):
    if os_name == 'macos':
        root = Path.home() / 'Library/WebKit/invalid.trial.cloud-webview/WebsiteDataStore'
        store = next((p for p in root.glob('*') if p.name.lower() == str(UUID(bytes=identifier.encode()))), None)
        if store is None:
            return missing('named store folder not found in the app WebKit store root')
        return {'folder': posix_access(store), 'cookies': posix_access(store / 'Cookies/Cookies.binarycookies')}
    profiles = list(profile.glob('**/Network/Cookies'))
    if not profiles:
        profiles = list(profile.glob('**/Default/Cookies'))
    if len(profiles) != 1:
        return {'folder': windows_access(profile), 'cookies': missing(f'expected one engine cookie file, found {len(profiles)}')}
    return {'folder': windows_access(profile), 'cookies': windows_access(profiles[0])}


def posix_access(path):
    if not path.exists():
        return missing('expected store entry was not present when sampled')
    mode = stat.S_IMODE(path.stat().st_mode)
    acl = subprocess.run(['/bin/ls', '-lde', str(path)], capture_output=True, text=True, timeout=5)
    count = sum(line.lstrip()[:1].isdigit() for line in acl.stdout.splitlines()[1:])
    return {'mode': oct(mode), 'aclEntries': count if acl.returncode == 0 else None,
            'ownerOnly': not (mode & 0o077) if acl.returncode == 0 and not count else None}


def windows_access(path):
    if not path.exists():
        return missing('expected store entry was not present when sampled')
    script = r'''$ErrorActionPreference = 'Stop'
    $acl = Get-Acl -LiteralPath $env:TRIAL_ACL_PATH
    $type = [System.Security.Principal.SecurityIdentifier]
    $owner = $acl.GetOwner($type).Value
    $entries = @($acl.GetAccessRules($true, $true, $type) | ForEach-Object {
        $sid = $_.IdentityReference.Value
        $principal = switch ($sid) { $owner {'owner'; break} 'S-1-5-18' {'SYSTEM'; break} 'S-1-5-32-544' {'Administrators'; break} default {'other'} }
        @{principal=$principal; rights=$_.FileSystemRights.ToString(); type=$_.AccessControlType.ToString(); inherited=$_.IsInherited}
    })
    @{entries=$entries; ownerOnly=(@($entries | Where-Object {$_.principal -ne 'owner' -and $_.type -eq 'Allow'}).Count -eq 0)} | ConvertTo-Json -Compress -Depth 4'''
    import os
    completed = subprocess.run(['powershell.exe', '-NoProfile', '-NonInteractive', '-Command', script],
                               env=dict(os.environ, TRIAL_ACL_PATH=str(path)), capture_output=True, text=True, timeout=8)
    if completed.returncode:
        return missing(f'Get-Acl exited with code {completed.returncode}')
    return json.loads(completed.stdout)


def delete_profile(profile):
    if not profile.exists():
        return {'observedFolder': False}
    start = time.monotonic()
    attempts = []
    while time.monotonic() - start < 8:
        try:
            shutil.rmtree(profile)
            return {'observedFolder': True, 'removed': True, 'elapsedMs': (time.monotonic() - start) * 1000,
                    'blockedAttempts': attempts}
        except OSError as error:
            attempts.append({'ms': (time.monotonic() - start) * 1000, 'errno': error.errno,
                             'winerror': getattr(error, 'winerror', None)})
            time.sleep(0.1)
    return {'observedFolder': True, 'removed': False, 'blockedAttempts': attempts}


def persistent(root, mode, origin, item, os_name, App, record, custom=False):
    label = ('config' if custom else 'persistent') + '-' + uuid4().hex[:16]
    profile, environment = root / label, {'TRIAL_STORE': label[-16:]}
    if custom:
        environment['TRIAL_CUSTOM_CONFIGURATION'] = '1'
    steps = item['observed']
    with App(root, profile, **environment) as app:
        record(steps, 'write', 'Set and read a persistent fixture cookie',
               lambda: open_fixture(app, mode, origin + '/store-set'), app)
        steps['write']['process'] = {'name': App.process_name, 'id': app.child.pid}
    with App(root, profile, **environment) as app:
        record(steps, 'relaunch', 'Read cookie without a Set-Cookie response after process relaunch',
               lambda: open_fixture(app, mode, origin + '/store-read'), app)
        steps['relaunch']['process'] = {'name': App.process_name, 'id': app.child.pid}
        if os_name == 'linux':
            record(steps, 'modes', 'Read permission bits before deletion',
                   lambda: {'folder': permissions(profile), 'cookies': permissions(profile / 'cookies')})
        else:
            record(steps, 'access', 'Read folder and cookie-file access before deletion',
                   lambda: store_access(profile, environment['TRIAL_STORE'], os_name))
        record(steps, 'drop', 'Drop the child while keeping the main process alive',
               lambda: {'discardEvent': app.wait('discarded', after=app.cmd('drop'))}, app)
        if os_name == 'macos':
            def enumerate_stores():
                identifiers = app.wait('store-identifiers', after=app.cmd('stores'))
                return {'identifiers': identifiers, 'chosen': list(environment['TRIAL_STORE'].encode())}
            record(steps, 'identifiersBefore', 'Fetch WKWebsiteDataStore identifiers after child drop', enumerate_stores, app)
            record(steps, 'remove', 'Remove only the chosen WKWebsiteDataStore',
                   lambda: app.wait('store-removed', after=app.cmd('remove-store')), app)
            record(steps, 'identifiersAfter', 'Fetch identifiers again', enumerate_stores, app)
        else:
            record(steps, 'remove', 'Attempt profile directory removal after view drop', lambda: delete_profile(profile))
    if os_name != 'macos' and profile.exists():
        record(steps, 'removeAfterExit', 'Retry profile directory removal after process exit', lambda: delete_profile(profile))


def certificate(root):
    from cryptography import x509
    from cryptography.hazmat.primitives import hashes, serialization
    from cryptography.hazmat.primitives.asymmetric import rsa
    from cryptography.x509.oid import NameOID

    private = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, 'Loopback fixture')])
    today = datetime.datetime.now(datetime.timezone.utc)
    cert = (x509.CertificateBuilder().subject_name(name).issuer_name(name).public_key(private.public_key())
            .serial_number(x509.random_serial_number()).not_valid_before(today - datetime.timedelta(minutes=5))
            .not_valid_after(today + datetime.timedelta(hours=2))
            .add_extension(x509.SubjectAlternativeName([x509.IPAddress(ipaddress.ip_address('127.0.0.1')),
                                                       x509.DNSName('localhost')]), False)
            .sign(private, hashes.SHA256()))
    pem, der, key = (root / name for name in ('fixture.pem', 'fixture.der', 'fixture.key'))
    pem.write_bytes(cert.public_bytes(serialization.Encoding.PEM))
    der.write_bytes(cert.public_bytes(serialization.Encoding.DER))
    key.write_bytes(private.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()))
    tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    try:
        tls.load_cert_chain(pem, key)
    finally:
        key.unlink()
    return tls, {'TRIAL_TLS_PEM': str(pem), 'TRIAL_TLS_DER': str(der)}


def secure(root, mode, item, App, record):
    steps = item['observed']
    tls, environment = certificate(root)
    requests = item['requests'] = []
    with serving(requests, tls) as (origin, _), App(root, root / f'secure-{mode}', TRIAL_TLS_ORIGIN=origin, **environment) as app:
        loaded = record(steps, 'read', 'Load the HTTPS response that sets the __Host- cookie',
                        lambda: open_fixture(app, mode, origin + '/secure-set'), app)
        if 'failure' in loaded:
            loaded.update(missing('no page report from HTTPS; see TLS hook, navigation events and server request log'))
            steps['clear'] = missing('the HTTPS page did not report readiness')
            return
        record(steps, 'clear', 'Create and remove four storage types, then read the cookie again',
               lambda: app.wait('site', lambda data: data['event'] == 'storage-cleared',
                                app.cmd('eval window.trialStorage()'), seconds=12), app)


def user_agent(root, mode, origin, requests, item, App, record):
    steps = item['observed']
    for label, environment in [('default', {}), ('appended', {'TRIAL_USER_AGENT': '1'})]:
        start = len(requests)
        with App(root, root / f'ua-{mode}-{label}', **environment) as app:
            def observe():
                first = open_fixture(app, mode, origin + '/user-agent', ua=bool(environment))
                mark = app.cmd('eval window.trialUserAgent()')
                return {'document': first,
                        'report': app.wait('site', lambda data: data['event'] == 'ua-result', mark, seconds=12)}
            entry = record(steps, label, 'Load a document, image, fetch and service-worker fetch', observe, app)
            entry['requests'] = requests[start:]


def run(root, mode, items, App, record, os_name):
    for item, done in [('14', 'Test named persistent store'), ('15', 'Test a supplied configuration with a named WKWebsiteDataStore'),
                       ('16', 'Read an HTTPS __Host- cookie before and after storage removal'), ('17', 'Append a neutral user-agent suffix')]:
        items[item] = {'done': done, 'observed': {}}
    requests = []
    with serving(requests) as (origin, _):
        record(items['14'], 'run', 'Reuse an identifier across two processes',
               lambda: persistent(root, mode, origin, items['14'], os_name, App, record))
        if os_name == 'macos':
            record(items['15'], 'run', 'Supply WKWebViewConfiguration in both processes',
                   lambda: persistent(root, mode, origin, items['15'], os_name, App, record, custom=True))
        else:
            items['15']['observed'] = missing('macOS-only WKWebViewConfiguration probe')
        record(items['16'], 'run', 'Generate a certificate and trust it only inside the fixture engine',
               lambda: secure(root, mode, items['16'], App, record))
        record(items['17'], 'run', 'Compare default and appended user agent',
               lambda: user_agent(root, mode, origin, requests, items['17'], App, record))
