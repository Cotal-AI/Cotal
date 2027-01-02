// Starts a managed seat's two Cotal processes again after one of them ended: the Cotal server, which
// keeps the agent on the mesh, and the reader, which carries the server's requests to this session.
//
// Claude Code marks a stdio server whose process ended as `failed` and leaves it there until a tool
// of it is called or someone runs `/mcp` at the seat. An idle agent calls none, so it would stay off
// the mesh for as long as its program runs. This asks for the same `/mcp reconnect` a person would.
// The reader is this plugin's own child, started with the session, and nobody else starts it again.
// Without it an idle agent whose Claude Code has its channels off is not woken by a message.
//
// It runs on a timer because `$.command.run` rejects inside a hook the turn or the session's start
// waits on. During a turn, Claude Code keeps the command until the turn ends. The engine serves its
// server list from Claude Code 2.1.333; an earlier one answers no list, and only the reader is kept.

const LOOK_MS = 5_000;
// Looks between a loss, or a try, and the next try: about 10 s, 20 s, 1 min, 5 min, then every 30 min.
// The first one leaves time for a stop, which ends the server before the program.
const WAITS = [1, 3, 12, 60, 360];
// Looks in a row that find a process up before its next loss starts at the first wait again.
const STEADY = 60;

/** When to start one process again. Called at each look with whether it is up, and with `undefined`
 *  for one to leave as it is; true asks for a try now. */
function tries(waits) {
  let steady = 0;
  let count = 0;
  let wait;
  return (up) => {
    steady = up ? steady + 1 : 0;
    if (steady === STEADY) count = 0;
    if (up !== false) {
      wait = undefined;
      return false;
    }
    wait ??= waits[Math.min(count, waits.length - 1)];
    if (wait-- > 0) return false;
    wait = undefined;
    count += 1;
    return true;
  };
}

const serverDue = tries(WAITS);
const readerDue = tries(WAITS);
let watching = false;
let seen = false;
let connected = false;
// While a server that came back has not been told the session: how many main turns had started then,
// and when to try next. The first try comes at once.
let untold;

async function look($, seat) {
  if (readerDue(seat.reader.up())) {
    $.ui.log('Cotal: the process that reads requests for this agent ended, so Cotal starts it again');
    seat.reader.start();
  }
  const rows = (await $.state.get({ plugin: 'engine', key: 'servers' })).value;
  const state = Array.isArray(rows) ? rows.find((row) => row?.name === 'cotal')?.state : undefined;
  // A list that could not be read, or that does not name the server, says nothing about it.
  if (state === undefined) return;
  const was = connected;
  connected = state === 'connected';
  if (!connected) untold = undefined;
  else if (seen && !was) untold = { turns: seat.main().turns, due: tries([0, ...WAITS]) };
  seen ||= connected;
  if (untold !== undefined) await introduce($, seat);
  // Only a server that was connected here and then failed: one that someone turned off at the seat
  // reads `disabled`, and stays off.
  if (!serverDue(connected || (seen && state === 'failed' ? false : undefined))) return;
  $.ui.log('Cotal: the process that keeps this agent on the mesh ended, so Cotal connects it again');
  await $.command.run({ command: 'mcp', args: 'reconnect cotal' });
}

// Claude Code names the session to a server when the session starts, and never to one that comes
// back. Without it the seat cannot sleep and its turns are not published, so the same relay carries
// the same event here. A turn that runs across the return is unknown to the new process, which would
// read the seat as idle, so the event waits for its end. A call of a Cotal tool can bring the server
// back in such a turn.
async function introduce($, seat) {
  const { running, turns } = seat.main();
  if (running && turns === untold.turns) return;
  if (!untold.due(false)) return;
  const node = JSON.parse(await $.fs.read($.plugin.root + '/.mcp.json')).mcpServers.cotal.command;
  const event = {
    hook_event_name: 'SessionStart',
    source: (await $.session.messages()).length > 0 ? 'resume' : 'startup',
    session_id: await $.session.id(),
    transcript_path: (await $.session.info()).transcriptPath,
    cwd: seat.cwd,
    model: await $.session.model(),
    cotal_returned: true,
  };
  const told = await $.process.run([node, $.plugin.root + '/dist/hook.cjs'], { stdin: JSON.stringify(event) });
  // The relay prints the connector's reply, and nothing when none came.
  if (told.stdout.trim() !== '') untold = undefined;
}

function again($, seat) {
  $.clock.after(LOOK_MS, () => { void look($, seat).catch(() => {}).finally(() => again($, seat)); });
}

// The next look is set first, so a start that throws does not end the looking.
function lookAgain($, due, reader, ran) {
  $.clock.after(LOOK_MS, () => {
    const up = reader.up();
    const seenUp = ran || up === true;
    lookAgain($, due, reader, seenUp);
    if (due(seenUp ? up : undefined)) reader.start();
  });
}

/** Start one of this plugin's readers again each time it ended, after the waits above. `reader` says
 *  whether it runs, `undefined` while nobody needs it, and how to start it. One that no look has found
 *  running is left alone: the command reader ends at once on Windows, which has no use for it. */
export function keepReader($, reader) {
  lookAgain($, tries(WAITS), reader, false);
}

/** Watch this session's Cotal server and its reader, in a seat Cotal launched. `seat` gives the folder
 *  the session started in, at each call of `main` whether a main turn runs and how many have started,
 *  and the reader: whether it runs, and how to start it. */
export async function keepServer($, seat) {
  if (!(await $.env.get('COTAL_NAME')) || watching) return;
  watching = true;
  again($, seat);
}
