from uuid import uuid4

from surfaces import missing, trigger


def run(root, mode, origin, item, App, record, capture, click, input_at, os_name, reports):
    steps = item['observed']
    if os_name == 'macos':
        steps['nativeRefusals'] = missing('requested WebView2 settings and WebKitGTK refusal signals are Windows/Linux APIs')
        return
    cases = [('basic-auth', '/challenge'), ('menu', None)]
    cases.append(('dragRegion' if os_name == 'windows' else 'fullscreen', None))
    for action, path in cases:
        def case():
            with App(root, root / ('refusal-' + uuid4().hex), TRIAL_REFUSALS='1') as app:
                start = len(reports)
                try:
                    result = trigger(app, origin, mode, 'refusal-' + action, action, 'page', None, path,
                                     capture, click, input_at, os_name)
                    return result | {'pageBeacons': reports[start:]}
                finally:
                    steps[action]['events'] = app.events
        record(steps, action, f'Trigger {action} with native refusals installed', case)
