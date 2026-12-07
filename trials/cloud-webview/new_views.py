import time

from server import serving


def memory(pid):
    import psutil

    process = psutil.Process(pid)
    measurements = []
    for member in [process, *process.children(recursive=True)]:
        try:
            measurements.append({'name': member.name(), 'id': member.pid, 'rssBytes': member.memory_info().rss})
        except psutil.NoSuchProcess:
            measurements.append({'id': member.pid, 'status': 'exited before memory sample'})
    return {'processTree': measurements, 'rssBytesSum': sum(row.get('rssBytes', 0) for row in measurements),
            'scope': 'app and visible descendants; engine processes outside its tree are not included'}


def run(root, mode, items, App, record):
    item = items['21'] = {'done': 'Make, load and drop ten fresh private views', 'observed': {}}
    steps = item['observed']
    with serving() as (origin, _), App(root, root / ('per-load-' + mode), TRIAL_PRIVATE='1') as app:
        app.wait('setup', seconds=20)
        record(steps, 'memoryBefore', 'Sample RSS before the first child', lambda: memory(app.child.pid))
        for index in range(1, 11):
            target = f'{origin}/landing?load={index}'
            def cycle():
                mark = app.drain()
                try:
                    app.cmd('make ' + mode)
                    loaded = app.cmd('load ' + target)
                    app.wait('native-commit', lambda d: d.get('url', target) == target, loaded, seconds=15)
                    make = next(e for e in app.events[mark:] if e['kind'] == 'command-start' and e['data']['name'] == 'make')
                    commit = next(e for e in app.events[loaded:] if e['kind'] == 'native-commit' and e['data'].get('url', target) == target)
                    return {'makeToCommitMs': commit['nativeMs'] - make['nativeMs'], 'commit': commit['data']}
                finally:
                    if app.child.poll() is None:
                        app.cmd('drop')
            record(steps, str(index), 'Make, load until first native commit signal, then drop', cycle, app)
        record(steps, 'memoryAfterTenth', 'Sample RSS after the tenth drop', lambda: memory(app.child.pid))
        time.sleep(2)
        record(steps, 'memoryAfterIdle', 'Sample RSS again after two seconds idle', lambda: memory(app.child.pid))
