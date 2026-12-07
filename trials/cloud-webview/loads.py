import json
import socket
import time


def frame(target):
    return f'Object.assign(document.body.appendChild(document.createElement("iframe")), {{src: {json.dumps(target)}}})'


def location(target):
    return 'location.href = ' + json.dumps(target)


def cases(origin, other):
    return {
        'page': location('/landing'), 'frame': frame('/frame'), 'redirect': location('/redirect-a'),
        'frameRedirect': frame('/redirect-a'),
        'aboutBlank': frame('about:blank'),
        'srcdoc': 'Object.assign(document.body.appendChild(document.createElement("iframe")), {srcdoc:"fixture"})',
        'data': frame('data:text/html,fixture'),
        'blob': 'const u = URL.createObjectURL(new Blob(["fixture"], {type:"text/html"})); ' + frame('BLOB').replace('"BLOB"', 'u'),
        'mailto': location('mailto:'), 'custom': location('fixture-test://local/item'),
        'history': 'history.pushState({}, "", "/history"); history.back(); setTimeout(() => history.forward(), 250)',
        'historyDocuments': 'location.href = "/history-document"',
        'reload': 'location.reload()',
        'formPost': 'Object.assign(document.body.appendChild(document.createElement("form")), {method:"post",action:"/form"}).submit()',
        'object': 'Object.assign(document.body.appendChild(document.createElement("object")), {data:"/object",type:"text/html"})',
        'embed': 'Object.assign(document.body.appendChild(document.createElement("embed")), {src:"/embed",type:"text/html"})',
        'sameSiteDownload': f'window.trialLink({json.dumps(origin + "/asset")}, "download")',
        'crossSiteDownload': f'window.trialLink({json.dumps(other.replace("127.0.0.1", "localhost") + "/asset")}, "download")',
    }


def episode(app, requests, reset, script, click_button=None, extra=None, completion=False):
    app.page('site', 'globals', app.cmd('load ' + reset))
    boundary = len(requests)
    mark = app.drain()
    if script is not None:
        app.cmd('eval ' + script)
    if click_button:
        click_button(app)
    if extra:
        extra()
    outcome = {}
    if completion:
        outcome['navigationCompletion'] = wait_completion(app, mark, '/unreachable', 30)
    else:
        time.sleep(0.8)
    app.drain()
    return {'events': app.events[mark:], 'requests': requests[boundary:]} | outcome


def wait_completion(app, mark, path, seconds):
    def starting(data):
        return (data.get('signal') == 'NavigationStarting' and data.get('scope') == 'main'
                and data.get('url', '').endswith(path))

    try:
        start = app.wait('native-load', starting, mark, seconds=2)
    except RuntimeError as error:
        return {'observed': False, 'reason': str(error), 'phase': 'matching NavigationStarting'}
    try:
        completed = app.wait('native-load', lambda data: data.get('signal') == 'NavigationCompleted'
                             and data.get('scope') == 'main' and data.get('id') == start['id'], mark, seconds=seconds)
        return {'observed': True, 'event': completed}
    except RuntimeError as error:
        return {'observed': False, 'reason': str(error), 'navigationId': start['id'], 'waitSeconds': seconds}


def address(app, requests, reset, script, target):
    obs = episode(app, requests, reset, script)
    hook = next((e['data']['signal'] for e in app.events if e['kind'] == 'source-hook'), None)
    obs['nativeSignal'] = hook
    call = next((e['data'] for e in obs['events'] if e['kind'] == 'site'
                 and e['data'].get('event') == 'address-call'), None)
    obs['pageCall'] = call
    matches = [e for e in obs['events'] if e['kind'] == 'source' and e['data'].get('url') == target]
    obs['notifications'] = [{**e['data'], 'epochMs': e['epochMs'],
                            'msFromPageCall': round(e['epochMs'] - call['pageEpochMs'], 3) if call else None}
                           for e in matches]
    if not hook:
        error = next((e['data'] for e in app.events if e['kind'] == 'native-hooks'), None)
        obs['status'] = 'could not be wired'
        obs['reason'] = error or 'native observer did not report registration'
    elif not call or call.get('url') != target:
        obs['status'] = 'not measurable here'
        obs['reason'] = 'page did not report completing the requested address change'
    elif not matches:
        obs['status'] = 'no matching native notification observed'
        obs['observationWindowMs'] = 800
    return obs


def handoff(app, requests, reset, record, steps):
    path = '/api/auth/handoff/ended'
    tests = {'page': location(path + '?next=%2Fwelcome'), 'pageWithoutNext': location(path),
             'frame': frame(path + '?next=%2Fframe'), 'fetch': f'fetch("{path}?next=%2Fbackground")'}
    for label, script in tests.items():
        def observe():
            obs = episode(app, requests, reset, script)
            obs['topLevelMatches'] = [event['data'] for event in obs['events'] if event['kind'] == 'ended-address']
            return obs
        record(steps, label, 'Move or request the fixture address and match the native top-level address', observe, app)


def run(app, origin, other, requests, items, record, click_button, page_reports, os_name):
    reset = origin + '/'
    for item, done in [('5', 'Fixture navigation forms'), ('6', 'Cancel main and cross-origin frame requests'),
                       ('7', 'Observe top-level URL notifications'), ('8', 'Compare unsuccessful loads'),
                       ('9', 'Open and close requests'), ('18', 'Observe ended-address scope')]:
        items[item] = {'done': done, 'observed': {}}
    for label, script in cases(origin, other).items():
        extra = None
        if label == 'historyDocuments':
            def extra():
                time.sleep(0.4)
                app.cmd('eval history.back()')
                time.sleep(0.4)
                app.cmd('eval history.forward()')
        record(items['5']['observed'], label, script,
               lambda: episode(app, requests, reset, script, extra=extra), app)
    for label, script in {'page': location('/cancel-page'), 'frame': frame(other + '/cancel-frame')}.items():
        record(items['6']['observed'], label, script, lambda: episode(app, requests, reset, script), app)
    changes = [('pushState', 'window.trialAddress(() => history.pushState({}, "", "/push-state"))', '/push-state'),
               ('fragment', 'window.trialAddress(() => { location.hash = "changed" })', '/#changed')]
    for label, script, target in changes:
        record(items['7']['observed'], label, script,
               lambda: address(app, requests, reset, script, origin + target), app)
    with socket.socket() as unreachable:
        unreachable.bind(('127.0.0.1', 0))
        port = unreachable.getsockname()[1]
        for label, target in [('unreachable', f'http://127.0.0.1:{port}/unreachable'), ('500', '/status-500'), ('cancel', '/cancel-error')]:
            record(items['8']['observed'], label, f'Navigate to {target}',
                   lambda: episode(app, requests, reset, location(target), completion=os_name == 'windows' and label == 'unreachable'), app)
    for label, script, button in [('scriptOpen', 'window.trialOpen()', None), ('clickedOpen', None, 'open'),
                                  ('blankLink', None, 'blank'), ('close', 'window.trialClose()', None)]:
        click = (lambda a: click_button(a, button)) if button else None
        def popup_episode():
            start = len(page_reports)
            return episode(app, requests, reset, script, click) | {'pageBeacons': page_reports[start:]}
        record(items['9']['observed'], label, 'Trigger ' + label,
               popup_episode, app)
    handoff(app, requests, reset, record, items['18']['observed'])
