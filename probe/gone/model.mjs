// Trial, not for merge: a stand-in model for Claude Code. It answers each request marker once, with cotal_dm to the requester. A marker of a turn that is to stand gets its answer only when the trial gives it.
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';

const usage = { input_tokens: 5, output_tokens: 5 };
const json = (res, code, body) => res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(body));
function reply(model, step) {
  const content = step.tool ? { type: 'tool_use', id: `toolu_${randomUUID().replaceAll('-', '')}`, name: step.tool, input: step.args } : { type: 'text', text: step.text };
  const answer = { id: `msg_${randomUUID()}`, type: 'message', role: 'assistant', model, content: [content], stop_reason: step.tool ? 'tool_use' : 'end_turn', stop_sequence: null, usage };
  return { answer, events: [
    { type: 'message_start', message: { ...answer, content: [], stop_reason: null } },
    { type: 'content_block_start', index: 0, content_block: step.tool ? { ...content, input: {} } : { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: step.tool ? { type: 'input_json_delta', partial_json: JSON.stringify(step.args) } : { type: 'text_delta', text: step.text } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: answer.stop_reason, stop_sequence: null }, usage },
    { type: 'message_stop' },
  ] };
}
export async function modelServer() {
  const seen = [], answered = new Set(), stands = new Map(), plans = new Map(), owed = new Map(), failing = new Map(); let requester, connect;
  // Claude Code may put system messages behind the person's own. What came since the last answer decides whether a turn begins.
  const fresh = messages => (messages ?? []).slice((messages ?? []).findLastIndex(({ role }) => role === 'assistant') + 1), begins = messages => !fresh(messages).some(({ content }) => Array.isArray(content) && content.some(({ type }) => type === 'tool_result'));
  const server = createServer((req, res) => {
    let raw = ''; req.setEncoding('utf8'); req.on('data', chunk => { raw += chunk; if (raw.length > 8_000_000) req.destroy(); });
    req.on('end', () => {
      const path = req.url?.split('?')[0];
      if (path === '/v1/messages/count_tokens') return json(res, 200, { input_tokens: 5 });
      if (path !== '/v1/messages') return json(res, 404, {});
      let body; try { body = JSON.parse(raw); } catch { return json(res, 400, {}); }
      const names = (body.tools ?? []).map(({ name }) => name), marks = [...new Set(raw.match(/REQUEST-[a-z0-9_]+/g) ?? [])], open = marks.find(mark => !answered.has(mark));
      const dm = names.find(name => /(^|_)cotal_dm$/.test(name)), inbox = names.find(name => /(^|_)cotal_inbox$/.test(name));
      // Only a request with tools is a turn of the agent; the others are Claude Code's own small questions.
      if (names.length) seen.push({ at: Date.now(), marks, copies: (raw.match(/: please answer me\./g) ?? []).length, note: /handed out before[^"\\]{0,60}/.exec(JSON.stringify(fresh(body.messages)))?.[0], begins: begins(body.messages), session: /session_id\W+([0-9a-f-]{36})|session_([0-9a-f-]{36})/.exec(JSON.stringify(body.metadata ?? {}))?.slice(1).find(Boolean), last: JSON.stringify(fresh(body.messages)) });
      let step = { text: 'The local model answered.' };
      // What the trial planned for the turns that begin with this marker, one plan per turn: 'stand', 'fail' or 'ask'.
      let going; const write = event => res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      const mark = names.length ? marks.find(mark => plans.get(mark)?.length) : undefined, sends = (step, status = 200) => {
        if (status !== 200) return json(res, status, { type: 'error', error: { type: 'invalid_request_error', message: 'The stand-in model refuses this turn.' } });
        const { answer, events } = reply(body.model, step); if (!body.stream) return json(res, 200, answer);
        if (res.headersSent) { clearInterval(going); write({ type: 'content_block_stop', index: 0 }); for (const event of events.slice(1)) write('index' in event ? { ...event, index: 1 } : event); return res.end(); }
        res.writeHead(200, { 'content-type': 'text/event-stream' }); for (const event of events) write(event); res.end();
      };
      const whose = /session_id\W+([0-9a-f-]{36})|session_([0-9a-f-]{36})/.exec(JSON.stringify(body.metadata ?? {}))?.slice(1).find(Boolean);
      if (names.length && dm && owed.has(whose)) { const text = owed.get(whose); owed.delete(whose); return sends({ tool: dm, args: { to: requester, text } }); }
      if (names.length && marks.some(mark => failing.get(mark) > Date.now())) return sends(undefined, 400);
      if (mark && begins(body.messages)) {
        const plan = plans.get(mark).shift();
        if (plan === 'fail') { failing.set(mark, Date.now() + 20_000); return sends(undefined, 400); }
        if (plan === 'ask') return sends({ tool: 'Bash', args: { command: `touch made-by-${mark.slice(8)}`, description: 'Make a file' } });
        if (body.stream) {
          res.writeHead(200, { 'content-type': 'text/event-stream' }); for (const event of reply(body.model, { text: '' }).events.slice(0, 2)) write(event);
          going = setInterval(() => write({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'still at it. ' } }), 5_000); res.on('close', () => clearInterval(going));
        }
        stands.set(mark, [...stands.get(mark) ?? [], text => { answered.add(mark); if (dm) return sends({ tool: dm, args: { to: requester, text } }); owed.set(whose, text); sends({ tool: 'ToolSearch', args: { query: '+cotal dm', max_results: 3 } }); }]); return;
      }
      const link = [...raw.matchAll(/connection_id[^0-9a-f]{1,12}([0-9a-f]{8}-[0-9a-f-]{27})/g)].at(-1)?.[1], join = names.find(name => /(^|_)cotal_connect$/.test(name));
      if (names.length && connect && raw.includes('CONNECT-') && !link && connect.tries < 3) {
        if (join) { connect.tries++; step = { tool: join, args: connect.args }; }
        else if (names.includes('ToolSearch')) { connect.tries++; step = { tool: 'ToolSearch', args: { query: '+cotal connect', max_results: 5 } }; }
      }
      else if (names.length && open && requester && dm) { answered.add(open); step = { tool: dm, args: { to: requester, text: `DONE-${open.slice(8)}`, ...(connect && raw.includes('CONNECT-') ? { connection_id: link } : {}) } }; }
      // A connected chat may be told only that mail waits. It reads it once per notice, as the notice asks.
      else if (names.length && connect && link && !open && connect.reads < 8 && /cotal_inbox/.test(JSON.stringify(fresh(body.messages)))) { if (inbox) connect.reads++; step = inbox ? { tool: inbox, args: { connection_id: link } } : { tool: 'ToolSearch', args: { query: '+cotal inbox', max_results: 3 } }; }
      else if (names.length && open && names.includes('ToolSearch')) step = { tool: 'ToolSearch', args: { query: '+cotal dm', max_results: 3 } };
      sends(step);
    });
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  return { address: `http://127.0.0.1:${server.address().port}`, seen, requester: value => { requester = value; }, plan: (mark, ...turns) => { plans.set(mark, turns); }, answer: (mark, turn, text) => { const give = stands.get(mark)?.[turn]; if (!give) throw new Error(`no standing turn ${turn} for ${mark}`); give(text); }, connects: args => { connect = { args, tries: 0, reads: 0 }; }, close: () => { server.close(); server.closeAllConnections(); } };
}
