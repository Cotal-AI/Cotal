import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

/** A minimal WebDriver adapter for the selectors shared with the released Windows trial. */
export async function ubuntuWindow(executable, env) {
  const driver = spawn('tauri-driver', ['--port', '4444'], { env, stdio: 'ignore' });
  driver.on('error', () => {});
  let session;
  const call = async (path, method, body, timeout = 5_000) => {
    const reply = await fetch(`http://127.0.0.1:4444${path}`, {
      method, signal: AbortSignal.timeout(timeout), headers: { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const result = await reply.json();
    if (!reply.ok || result.value?.error) throw new Error('WebDriver command failed');
    return result.value;
  };
  const within = async (read, timeout = 10_000) => {
    const end = Date.now() + timeout;
    do {
      const value = await read().catch(() => undefined);
      if (value) return value;
      await delay(250);
    } while (Date.now() < end);
    throw new Error('WebDriver wait expired');
  };
  try {
    await within(() => call('/status'), 10_000);
    const opened = await call('/session', 'POST', {
      capabilities: { alwaysMatch: { 'tauri:options': { application: executable } } },
    }, 30_000);
    session = opened?.sessionId;
    if (!session) throw new Error('WebDriver did not open a session');
    const prefix = `/session/${session}`;
    const js = (script, args) => call(`${prefix}/execute/sync`, 'POST', { script, args });
    const locator = (css, role, name) => {
      const find = (operation, value) => js(`
        const [css, role, pattern, flags, operation, value] = arguments;
        const roots = [...document.querySelectorAll(css)];
        const found = role ? roots.flatMap(root => [...root.querySelectorAll(role === 'button' ? 'button,[role=button]' : '[role=switch]')])
          .filter(el => new RegExp(pattern, flags).test(el.getAttribute('aria-label') || el.innerText)) : roots;
        const el = found[0];
        if (operation === 'count') return found.length;
        if (!el || !el.getClientRects().length) return null;
        if (operation === 'text') return { text: el.innerText };
        if (operation === 'checked') return { checked: el.getAttribute('aria-checked') === 'true' || el.checked === true };
        if (operation === 'element') {
          if (el.disabled || el.getAttribute('aria-disabled') === 'true') return null;
          return el;
        }
        return true;
      `, [css, role, name?.source, name?.flags, operation, value]);
      const interact = async (operation, timeout, value) => {
        const element = await within(() => find('element'), timeout);
        const id = element['element-6066-11e4-a52e-4f735466cecf'];
        const target = `${prefix}/element/${encodeURIComponent(id)}`;
        if (operation === 'value') await call(`${target}/clear`, 'POST', {});
        return call(`${target}/${operation}`, 'POST', value === undefined ? {} : { text: value });
      };
      return {
        first: () => locator(css, role, name), count: () => find('count'),
        getByRole: (next, options) => locator(css, next, typeof options.name === 'string'
          ? new RegExp(`^${options.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`) : options.name),
        click: options => interact('click', options?.timeout),
        fill: (value, options) => interact('value', options?.timeout, value),
        waitFor: options => within(() => find('present'), options?.timeout),
        innerText: async options => (await within(() => find('text'), options?.timeout)).text,
        isChecked: async options => (await within(() => find('checked'), options?.timeout)).checked,
        isVisible: async () => Boolean(await find('present')),
        getAttribute: attribute => js('return document.querySelector(arguments[0])?.getAttribute(arguments[1]) ?? null;', [css, attribute]),
      };
    };
    const page = {
      locator, getByRole: (role, options) => locator('body').getByRole(role, options),
      getByLabel: () => locator('input[name=host]'),
      async screenshot({ path, timeout }) { writeFileSync(path, Buffer.from(await call(`${prefix}/screenshot`, 'GET', undefined, timeout), 'base64')); },
    };
    await page.locator('main').waitFor({ timeout: 12_000 });
    return { page, close: async () => { await call(prefix, 'DELETE').catch(() => {}); driver.kill(); } };
  } catch (error) {
    if (session) await call(`/session/${session}`, 'DELETE').catch(() => {});
    driver.kill();
    throw error;
  }
}
