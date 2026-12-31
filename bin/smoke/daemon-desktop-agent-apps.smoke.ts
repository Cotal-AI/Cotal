/** The desktop bridge's agent apps through the built CLI: detection, a maker's installer run with no
 *  terminal, the PATH line it leaves to the app, a failed installer, a missing prerequisite, browser
 *  sign-in, the stop when the app goes away, and routing without a service restart.
 *  A recording curl stands in for the network, so no real installer is downloaded and the host's own
 *  PATH and startup files are never read.
 *
 *  Cancelling a service sign-in, `agent-app-sign-in-cancel { appVersion, attempt }` (Linux, through a running service). The
 *  service names each sign-in by a 22-character attempt it sends on that sign-in's first `agent-app-progress` frame, and the
 *  bridge relays it to the app. A stand-in `codex login` records its pid and stays until a release file appears. A login is
 *  "gone" when its recorded pid is no longer a process whose environment names the cell's HOME, read from /proc as Cell 7
 *  reads it, and "alive" when it still is; each cell reads it after the answer it names. A cancel answers `cancelled`,
 *  `completed` or `not-found` with the attempt it names, and a cancelled sign-in refuses USAGE_INVALID with native code
 *  CANCELLED, the pair a cancelled `login` uses. Predictions, as literals:
 *  C1: two sign-ins held open in two HOMEs, A through the service and B a stand-in this cell starts itself. Cancelling A's attempt
 *      answers `cancelled` with that attempt; then A's login is gone, A's sign-in refused USAGE_INVALID (CANCELLED), and the
 *      agent-app admission can be taken. B's login is alive (the control). COUNT `sign_in_cancel_only
 *      reply=cancelled attempt_matches=1 a_left=0 sign_in_reply=USAGE_INVALID:CANCELLED lock_free=1 b_alive=1`;
 *  C2: attempt 1 cancelled, then sign-in 2 for the same app. Attempt 1's release file is written once attempt 2 has started;
 *      one second later `$HOME/.signed-in` is absent and attempt 2's request has not settled. Writing attempt 2's own release
 *      file (the control) settles it. COUNT `sign_in_late_after_cancel retry_settled=0 late_wrote=0 control_retry_settled=1`;
 *  C3: a stand-in service on the routing rig whose sign-in sends one `agent-app-progress` frame with a fixed line and no
 *      attempt before its result, and that answers `agent-app-sign-in-cancel` with UNKNOWN_OP. The bridge relays that line once,
 *      with no `attempt` key, and answers the cancel with UNKNOWN_OP. The controls, in the same cell: the same rig's sign-in sends
 *      the same line with a 22-character attempt, and the bridge relays it with that attempt; the same rig answering
 *      `cancelled` is relayed as `cancelled`. C3 stays one check, so the file's total stays 241. COUNT
 *      `sign_in_cancel_older relayed_line=1 relayed_attempt=0 control_relayed_attempt=1 cancel_code=UNKNOWN_OP control_reply=cancelled`;
 *  C5: attempt 1 cancelled (`cancelled`), then attempt 2 started. A second cancel naming attempt 1, sent while attempt 2 runs,
 *      answers `cancelled` with attempt 1, and attempt 2's login is alive. The control in the same cell, a cancel naming
 *      attempt 2, answers `cancelled` with attempt 2, and its login is gone. COUNT
 *      `sign_in_cancel_names_attempt late_reply=cancelled late_attempt=1 retry_alive=1 control_reply=cancelled control_left=0`;
 *  C6: a sign-in whose own release file is written, so it signs in on its own and its request settles. A cancel naming that
 *      attempt answers `completed` with it, and the row reads signed in. The control in the same cell, on a fresh attempt
 *      still held, answers `cancelled` and its login is gone, as in C1. COUNT `sign_in_cancel_completed
 *      reply=completed attempt_matches=1 row=signed-in control_reply=cancelled control_left=0`;
 *  C7: one sign-in held in the service, and a cancel naming a fixed well-formed 22-character attempt this cell never received.
 *      It answers `not-found` with that attempt, and the held sign-in's login is alive. The control in the same cell, a cancel
 *      naming the held sign-in's own attempt, answers `cancelled` and its login is gone. COUNT
 *      `sign_in_cancel_not_found reply=not-found attempt_matches=1 held_alive=1 control_reply=cancelled control_left=0`.
 *  C8: the shipped run() (desktop-agent-apps.ts) on a stand-in login whose stdout a grandchild in its own session (setsid)
 *      keeps open for about a second from the login's start. With a 200 ms time limit, the limit fires first and kills the
 *      login's group, which does not reach the grandchild. The login's exit is then seen, and the run settles when the
 *      grandchild closes the output, about a second in, or one second after that exit, whichever is first. So the run is
 *      still pending when the signal is aborted at 400 ms; the abort comes after the time limit fixed the stop's cause, so
 *      it changes nothing: the run reports timed out and not cancelled. The control in the same cell, with a 60 s limit,
 *      aborts first: the run reports cancelled and not timed out. One check, so the file's total goes from 241 to 242.
 *      COUNT
 *      `sign_in_cancel_after_timeout timed_out=1 cancelled=0 pending_at_abort=1 control_timed_out=0 control_cancelled=1`.
 *  The first time limit, cancel or lost caller fixes the stop's cause at the moment it comes. If Cotal has not seen the
 *  child's own exit by then, it kills the child's group at once, and the run reports a time limit as timed out and a cancel
 *  as cancelled unless the child exited with code 0; if Cotal has seen the exit, it sends no signal and the run reports the
 *  child's own exit. Once a stop has come and the child has exited, the run settles when its output closes, or
 *  OUTPUT_GRACE_MS (one second) later with what it has read, whichever is first; with no stop, it settles once the child
 *  has exited and closed its output. run() never closes its own ends of the child's output: after the settle they are read
 *  and dropped, and do not keep the process alive. A command whose exit Cotal has not seen yet when its stop comes is still
 *  stopped, even if it had already exited: D1 and D2 show that. D2 reports timed out, and D1, whose login exited 0, reports
 *  not cancelled. C9, C10 and C11 add one check each, N1, N2, N3, D1 and D2 one more each, R1 to R6 one more each, and G1
 *  one more, so the file's total is 257.
 *  C9: the shipped run() on a stand-in login that starts `setsid sh -c 'sleep 1' &`, writes its pid to a marker file just
 *      before it exits, and exits 3, with a 60 s limit. 200 ms after the marker is seen, `process.kill(pid, 0)` throws ESRCH: a
 *      zombie still answers it, so the login has been reaped and its exit emitted. The run is still pending then, since the
 *      setsid holder keeps the output and no stop has come; the signal is then aborted, which signals nothing, and the run
 *      settles when the holder closes the output, about a second in, before the grace that the abort armed has ended. The
 *      run reports code 3, not cancelled and not timed out. The control in the same cell is C8's looping login, aborted:
 *      the run reports cancelled. COUNT
 *      `sign_in_own_exit_before_cancel code=3 cancelled=0 timed_out=0 login_gone_before_abort=1 pending_at_abort=1 control_cancelled=1`;
 *  C10: the shipped run() on the same login exiting 0, with a 200 ms limit, checked 400 ms in. The limit comes after the
 *      login's exit, so it signals nothing, and the run waits for the 1 s holder to close the output, or one second after
 *      the limit, whichever is first: at 400 ms it is still pending. It then reports code 0 and not timed out. The control
 *      in the same cell is C8's looping login with the same limit: the run reports timed out. COUNT
 *      `own_exit_before_time_limit code=0 timed_out=0 pending_at_check=1 control_timed_out=1`;
 *  C11: two reads of a running service's `agent-apps`, through the bridge. Read A has only the stand-in `claude` installed.
 *      Its `--version` starts a grandchild in its own session, with setsid's absolute path, that sleeps 20 s and then
 *      touches `$HOME/.held-done`, prints `9.8.7 (Claude Code)` and exits 0. The grandchild holds the output past the 10 s
 *      limit of the service's version read. The limit comes after the exit and signals nothing, and the read ends one
 *      second later with the version it read. The cell times the request: `settled_at_limit` is 1 only when it took at
 *      least 10 s and less than 20 s and `.held-done` is absent when the reply arrives, so a holder that does not sleep or
 *      does not inherit the output gives a reply under 10 s and 0, and a read that waits for the holder gives 20 s and 0.
 *      The list shows Claude Code at version 9.8.7. Read B, the control, has the `claude` stand-in removed and a stand-in
 *      `codex` whose `--version` prints `codex-cli 0.1.0` and is still running at the limit. A fresh `agent-apps` shows no
 *      version for it. With no setsid at `/usr/bin/setsid` or `/bin/setsid`, the cell prints NOT REACHED with that reason
 *      and the run fails. COUNT
 *      `own_exit_version_held management=service version=9.8.7 settled_at_limit=1 control_version=none`.
 *  N1: the shipped run() on a stand-in login that starts a holder in its own process group, `sh -c 'sleep 2; touch <file>'
 *      &`, which keeps the login's output, and exits 0, with a 300 ms limit. The limit comes after the exit and signals
 *      nothing; the run settles one second after it, before the holder's file exists, with code 0 and not timed out, and
 *      the holder's file then appears. The control in the same cell is a looping login that starts the same holder, with
 *      the same limit: the run reports timed out, and the holder's file never appears in the 3 s that follow. COUNT
 *      `own_exit_limit_spares_group code=0 timed_out=0 settled_before_holder=1 holder_finished=1 control_timed_out=1 control_holder_finished=0`;
 *  N2: the same login and holder, with a 60 s limit. Once `process.kill(pid, 0)` on the login's pid throws ESRCH, so the
 *      login has been reaped, the signal is aborted. The abort signals nothing; the run settles at least 900 ms and less
 *      than 2 s after it, the holder still holding the output, before the holder's file exists, with code 0, not cancelled
 *      and not timed out, and the holder's file then appears. The control in the same cell is the looping login with the
 *      same holder, aborted 100 ms in: the run reports cancelled, and the holder's file never appears in the 3 s that
 *      follow. COUNT
 *      `own_exit_cancel_spares_group code=0 cancelled=0 timed_out=0 login_gone_before_abort=1 settled_one_second_after_abort=1 holder_finished=1 control_cancelled=1 control_holder_finished=0`;
 *  N3: the shipped run() on a stand-in login that starts a holder in its own session, `setsid sh -c 'echo $$ > <file>;
 *      sleep 30' &`, and exits 0, with a 300 ms limit. The holder writes its pid, so the cell sees it started. 150 ms in,
 *      the run is still waiting; the limit comes after the exit and signals nothing, and the run settles one second after
 *      the limit: at least 1.3 s and less than 2.5 s in, not after 30 s, with code 0 and not timed out. The control in the
 *      same cell is a holder in its own session that closes the output after 2 s, with a 5 s limit and no stop: the run
 *      settles when the output closes, at least 1.9 s and less than 4 s in, with code 0 and not timed out. The cell then
 *      stops the 30 s holder by its pid. COUNT
 *      `own_exit_session_holder code=0 timed_out=0 holder_started=1 pending_before_limit=1 settled_one_second_after_limit=1 control_settled_on_close=1 control_timed_out=0`.
 *  D1 and D2 drive a stop that the loop handles before it has read the login's exit and output. Each accepts that the login had
 *  already exited (it is a zombie at the stop), that Cotal had not seen that exit, and that the stop still kills the login's
 *  group. The login writes its pid, waits for a go file, then `cat`s a 4,111-byte file the cell wrote (64 filler lines of 64
 *  bytes, then `codex-cli 9.8.7` with no newline), which `cat` writes in one write, well under the socket's send buffer (64 KiB
 *  as libuv sets it), so it can't block, and exits 0. It also starts a holder in its own process group,
 *  `sh -c 'sleep 2; touch <file>' &`. Once the pid is written, the cell blocks the loop in one setImmediate callback: it writes
 *  the go file, then sleeps in 5 ms Atomics.wait steps until /proc/<pid>/stat shows the login as a zombie, failing with the
 *  state it saw after 5 s. While it is blocked, nothing it reads from the login is delivered, so no line has been emitted.
 *  A control's login has not exited at its stop when its /proc entry exists and its state is not Z; any other state, a sleep,
 *  a run, a fork-time D or a stop, is still a login that runs. The looping control's blocking wait uses that same test.
 *  D1: inside that callback, before the go file, the cell writes one byte to a socket pair whose other end the cell reads,
 *      and after the zombie wait it returns. The read callback for that byte is an I/O callback in the next poll, in the
 *      same batch as the login's exit and output, and it aborts the signal there, which is where a cancel over the
 *      service's socket runs. The abort is never made from the setImmediate callback itself. Inside the byte's read
 *      callback, immediately before the abort, the cell reads the login's state: it is still a zombie, since libuv reaps a
 *      child only in uv__wait_children, from the signal watcher, which runs after every other callback of the batch (libuv
 *      1.52.1 src/unix/linux.c:1538-1547 and :1560-1563, process.c:75-78 and :127-131; the same at 1.48.0,
 *      linux.c:1520-1545). So Cotal has not seen the exit at the cancel: the cancel kills the login's group at once, which
 *      ends the holder; the login's exit is then seen, and with every writer of the output gone the output closes and the
 *      run settles, with the login's own code 0. A cancel whose login ended with code 0 is not reported as cancelled, so
 *      the run reports code 0, not cancelled and not timed out. The run settles on the output's close, after everything the
 *      login wrote has been read, so its last tail line is `codex-cli 9.8.7`. D1 makes no claim about lines read before the
 *      cancel: the kernel returns a batch in the order each descriptor was first linked to its ready list, which the cell
 *      does not control. The limit is 60 s. The control in the same cell is a looping login with the same holder and the
 *      same byte; in that byte's read callback, before the abort, its login has not exited. The run reports cancelled, and
 *      the holder's file never appears in the 3 s that follow. COUNT
 *      `stop_before_exit_seen_cancel code=0 cancelled=0 timed_out=0 zombie_at_stop=1 version_in_tail=1 holder_finished=0 control_alive_at_stop=1 control_cancelled=1 control_holder_finished=0`;
 *  D2: the same login with a 300 ms limit. The callback also waits, the same bounded way, until the limit is overdue, and
 *      returns; the limit's timer runs in the next timers phase, before the poll that reads the exit. Its fields are read at
 *      the end of that callback, after the overdue wait, the last moment before the timer, with no poll between. Cotal has not
 *      seen the exit at the limit, so the limit kills the login's group at once, which ends the holder; the run reports timed
 *      out, with the login's own code 0, and its last tail line is `codex-cli 9.8.7`. The control is the looping login with the
 *      same holder and the same wait, whose login has not exited at that moment: the run reports timed out, and the holder's
 *      file never appears in the 3 s that follow. COUNT
 *      `stop_before_exit_seen_limit code=0 timed_out=1 zombie_at_stop=1 limit_overdue_at_stop=1 lines_before_stop=0 version_in_tail=1 holder_finished=0 control_alive_at_stop=1 control_timed_out=1 control_holder_finished=0`.
 *  R1 to R6 drive the shipped run() on stand-in logins with a holder `sh -c 'sleep 2; touch <done>' &` in the login's group
 *  unless named otherwise. Times are printed as notes and are not predicted.
 *  R1: a stop before the exit is seen. A looping login with a 300 ms limit: the limit kills its group, the run reports timed
 *      out with no exit code, and the holder's file never appears in the 3 s that follow. The control is a login that exits 0
 *      at once, with the same limit: the run reports code 0, not timed out, and the holder's file appears. COUNT
 *      `stop_before_exit_kills timed_out=1 code=null holder_finished=0 control_timed_out=0 control_code=0 control_holder_finished=1`;
 *  R2: the exit seen before the stop. A login that exits 3 at once, with a 60 s limit; once its pid answers ESRCH, the signal
 *      is aborted. The run reports code 3, not cancelled and not timed out, and the holder's file appears. The control is a
 *      looping login aborted 100 ms in: the run reports cancelled, and the holder's file never appears. COUNT
 *      `exit_seen_before_stop code=3 cancelled=0 timed_out=0 holder_finished=1 control_cancelled=1 control_holder_finished=0`;
 *  R3: a signal already aborted when run() starts. The login prints `started` and loops. Nothing is started: the run reports
 *      cancelled with no exit code and no output, and the login wrote no pid. The control is the same login with a signal that
 *      is never aborted and a 300 ms limit: it wrote its pid, and the run reports timed out and not cancelled. COUNT
 *      `already_aborted_cancels cancelled=1 code=null started=0 lines=0 control_cancelled=0 control_timed_out=1 control_started=1`;
 *  R4: after the settle, a line is neither kept nor emitted. A login whose holder waits for a file the cell writes after the
 *      settle, then prints `late line` and touches its file; the login exits 0 at once, with a 300 ms limit. Half a second after
 *      the holder's file appears, the tail the run returned has no `late line`, and no emitted line is `late line`. The
 *      control's holder prints `early line` at once, before the login exits, and the login waits 200 ms before it exits: that
 *      line is in the tail and was emitted. COUNT
 *      `late_line_dropped late_in_tail=0 late_emitted=0 holder_finished=1 control_early_in_tail=1 control_early_emitted=1`;
 *  R5: a holder that writes after the settle keeps running and finishes. Its holder waits for a file the cell writes after the
 *      settle, then writes a line every 100 ms for 2 s, then touches its file; an EXIT trap writes its exit status. The login
 *      exits 0 at once, with a 300 ms limit. The holder's file appears and its status is 0. The control is a looping login with
 *      the same holder: the limit kills the group, so the holder's file never appears and no status is written. COUNT
 *      `writer_survives_settle holder_finished=1 holder_status=0 control_holder_finished=0 control_holder_status=none`;
 *  R6: the kill path settles one second after the login's exit, without waiting for a process in another session that holds
 *      the output. A looping login starts `setsid sh -c 'trap "touch <exited>" EXIT; sleep 5' &`, with a 300 ms limit. The
 *      holder's trap writes its file on EXIT, before its exit closes the output, and the cell reads whether that file
 *      exists in the run's own settle callback, not by polling. At the settle the holder has not exited, and the run
 *      reports timed out with no exit code. The control is a run with no stop: a login that exits 0 at once with the same
 *      holder sleeping 1 s and a 5 s limit; it settles at the close, after the holder's trap has run, with code 0. The
 *      run's own settle time is printed as a note. COUNT
 *      `kill_settles_before_holder holder_exited_at_settle=0 timed_out=1 code=null control_holder_exited_at_settle=1 control_code=0`;
 *  G1: a login with no holder, stopped by its time limit before its exit is seen. It prints `last line`, then sleeps 0.2 s
 *      and exits 0, with a 100 ms limit: the limit kills it while it is alive, after its last line was written. With no
 *      other writer, the output closes at the kill, and the run settles on that close, under one second from the start,
 *      timed out with no exit code, and `last line` is in the tail. The control is the same login with a holder in its own
 *      session, `setsid sh -c 'trap "touch <exited>" EXIT; sleep 5' &`, that keeps the output open. The kill does not reach
 *      the holder; the login's exit is seen, and the run settles one second after it: at least 1,000 ms and less than
 *      2,500 ms after the run starts, since the limit is 100 ms and the second starts only after the kill, timed out, and
 *      the holder's trap file does not yet exist at the settle. The settle times are printed as notes. COUNT
 *      `grace_only_when_held settled_under_grace=1 timed_out=1 code=null last_in_tail=1 control_settled_after_grace=1 control_timed_out=1 control_holder_running_at_settle=1`.
 *  S1: installedVersion reads a stand-in that prints 9.8.7 and exits 0 while a separate session holds the output open.
 *      It returns 9.8.7 about one second after the 15 s limit; the same command without the holder returns 9.8.7 promptly.
 *      COUNT status_version_exit_held version=9.8.7 at_grace=1 control_version=9.8.7 control_prompt=1 holder_left=0
 *  S2: installedVersion reads a stand-in still running at the limit, with a separate session holding the output open.
 *      It returns no version about one second after the limit; the no-holder control returns no version on close before the grace ends.
 *      COUNT status_version_running_held version=none at_grace=1 control_version=none control_at_limit=1 holder_left=0
 *  S3: the running service's Codex row reads signed-in at least 15,000 ms and under 18,000 ms from the status command's start
 *      when its output is held open. Without the holder it reads signed-in in under 3,000 ms from that command's own start,
 *      and a subsequent sign-in change succeeds while the old holder is alive.
 *      COUNT status_service_held management=service state=signed-in at_grace=1 control_state=signed-in control_prompt=1 change_ok=1 holder_left=0
 *  S4: statusReading reads Codex's signed-out text on stderr with empty stdout and exit 1 while a separate session holds the output open.
 *      It returns out about one second after the limit; the same command without the holder returns out promptly.
 *      COUNT status_signed_out_held reading=out at_grace=1 control_reading=out control_prompt=1 holder_left=0
 *  The four Linux cells run concurrently, each kills its 40 s holder by PID and checks cleanup, and each adds one check,
 *  taking the Linux total from 257 to 261.
 *  The Linux installer download cells call agentAppRequest with real curl and a loopback HTTPS server, and shorten only
 *  the installer timer to 750 ms. Each has a complete-download control; curl closes zero and the harness shows 9.8.7.
 *  A complete script installs and curl closes zero on its own, before the time limit. COUNT
 *      installer_download_complete outcome=ok curl_gone=1 on_time=1 control_ok=1
 *  A partial script with an open connection hits the installer limit and the one-second download grace. The request
 *  reports the installer failure and curl is gone when it answers. COUNT
 *      installer_download_stalled outcome=OPERATION_FAILED curl_gone=1 on_time=1 control_ok=1
 *  A slow script larger than the pipe hits the same limit and grace; the control sends the full script at once. COUNT
 *      installer_download_backpressure outcome=OPERATION_FAILED curl_gone=1 on_time=1 control_ok=1
 *  An HTTP 404 lets the shell exit on empty input, but the reply still refuses the failed download. COUNT
 *      installer_download_refused outcome=DEPENDENCY_UNAVAILABLE curl_gone=1 on_time=1 control_ok=1
 *  In the next five cells the installer ends by itself with exit 0. Each has a complete download with the plain curl as its control.
 *  An installer that ends before curl's output does keeps its own result, whatever curl does next: the harness shows 9.8.7, and the
 *  reply comes less than 1,750 ms after the shell's exit. That is the first two cells.
 *  A script installs and exits 0 while the server holds the connection open: curl is stopped 950 to 1,500 ms after the shell's
 *  exit. COUNT
 *      installer_download_ended outcome=ok curl=stopped curl_gone=1 on_time=1 control_ok=1
 *  The same script, but the server drops the connection 300 ms after the shell's exit: curl fails by itself 250 to 950 ms after
 *  that exit, inside the grace. COUNT
 *      installer_download_dropped outcome=ok curl=failed curl_gone=1 on_time=1 control_ok=1
 *  An installer that has read to the end of curl's output counts only if curl exits 0. That is the other three.
 *  A curl whose helper keeps its error output open after curl exits 0: the wait for its close runs out twice, so the reply comes
 *  1,950 to 2,750 ms after the shell's exit, and the helper is still running then. COUNT
 *      installer_download_held outcome=ok curl=complete helper=1 curl_gone=1 on_time=1 control_ok=1
 *  The same curl and helper on an HTTP 404: curl exits 22, and after the same two waits the failed download is refused. COUNT
 *      installer_download_held_refused outcome=DEPENDENCY_UNAVAILABLE curl=failed helper=1 curl_gone=1 on_time=1 control_ok=1
 *  A curl that closes its output after an HTTP 404 and stays running: it is stopped 950 to 1,500 ms after the shell's exit, and the
 *  download is refused although an older copy of the harness is already on PATH. The control installs 9.8.7 over the same copy. COUNT
 *      installer_download_lingering outcome=DEPENDENCY_UNAVAILABLE curl=stopped curl_gone=1 on_time=1 control_ok=1
 *  For the lost-caller cell and its control, the limit is 3,500 ms. A disposable caller exits once curl receives the partial script.
 *  Its install says "the Probe harness installer was stopped before it finished" (stopped=1), with curl gone by the reply and the
 *  next app change admitted; with the caller still present, the same stalled download reports the installer time limit. COUNT
 *      installer_download_lost_caller outcome=OPERATION_FAILED stopped=1 curl_gone=1 on_time=1 next_ok=1 control_ok=1
 *  Each download cell adds one check, bringing the Linux total from 261 to 271.
 *  Four Linux regression cells run the shipped requests in separate processes with a lowered descriptor limit and no fixture
 *  error listener. They exhaust descriptors at the named spawn and release descriptors in the control.
 *  The status reader rejects, and the same status failure in an app listing reads as unknown. If the shell cannot start,
 *  the installer reaps its already-started download and the request reports an operation failure. If curl cannot start,
 *  the request refuses before starting a shell.
 *      COUNT spawn_emfile_sign_in error=EMFILE survived=1 control=signed-in
 *      COUNT spawn_emfile_status error=status-did-not-run reading=auth-unknown survived=1 control=in
 *      COUNT spawn_emfile_shell error=OPERATION_FAILED curl_gone=1 survived=1 control=installed
 *      COUNT spawn_emfile_curl error=DEPENDENCY_UNAVAILABLE shell_started=0 survived=1 control=installed
 *  The fifth cell is a compatibility control: removing curl after PATH lookup already led to a prompt download refusal
 *  at 0abfda39. Its paired trial keeps curl in place and installs normally.
 *      COUNT spawn_enoent_curl error=DEPENDENCY_UNAVAILABLE shell_left=0 survived=1 control=installed
 *  Each spawn cell adds one check, bringing the Linux total from 271 to 276.
 *  Three Linux cells hold Claude Code's sign-in open through the running service, and shorten only its 10-minute limit, to
 *  5 seconds. The stand-in prints the short address Claude Code 2.1.357 prints. In each, the app gets that address.
 *  T1: nobody finishes it. The reply says so, and the login is gone. COUNT
 *      sign_in_unfinished page_offered=1 reply=OPERATION_FAILED:TIMED_OUT says="The sign-in wasn’t finished within 10 minutes, so Cotal stopped it."
 *  T2: the login ends by itself with exit code 3. The reply stays the general one. COUNT
 *      sign_in_failed_itself page_offered=1 reply=OPERATION_FAILED:undefined says="The agent app operation could not finish."
 *  T3: it is finished in time. COUNT sign_in_finished page_offered=1 reply=signed-in says=undefined
 *  They add one check each, and the exact short address and its near misses add 16, bringing the Linux total from 276 to 295.
 *  Cell 6c adds six about a computer that has only the Claude desktop app's own Claude Code: that copy is listed and signed in, not for
 *  another package's connector, its version stays unreported to a space, a folder of the app that can't be read gives its reason, and an
 *  installed Claude Code is used instead.
 *  Cell 6d adds two about one that has only the ChatGPT desktop app's own Codex: the row is about that one, and says what can't be read.
 *  The local path, where the bridge itself runs the sign-in, is not covered here. */
import assert from "node:assert/strict";
import { ChildProcess, execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer as createHttpsServer } from "node:https";
import { createConnection, createServer, type Socket } from "node:net";
import { once } from "node:events";
import { tmpdir, userInfo } from "node:os";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { extensionsManifestPath, isCommandFailure, saveExtensionsManifest } from "@cotal-ai/workspace";
import { skipSuite, smokeTelemetryEnv } from "@cotal-ai/smoke-kit";
import { CLAUDE_PROVIDER_KEYS } from "../../extensions/connector-claude-code/src/provider-keys.js";
import { daemonPaths } from "../daemon/endpoint.js";
import { linuxManagerHost } from "../daemon/manager-host-linux.js";
import { generationOf, holdLifetime } from "../daemon/lifetime.js";
import { appChangeRunning, withAppChange, withAppRequest, withServiceChange } from "../daemon/agent-app-admission.js";
import { keysFrom as keysFromData } from "../daemon/agent-app-provider-keys.js";
import { installedVersion, statusReading } from "../daemon/agent-app-status.js";
import { agentAppRequest, agentApps, agentAppVersions, daemonAppApproval, run as runChild } from "../daemon/desktop-agent-apps.js";
import { codexReplacementConsole, stopCodexConsole } from "../daemon/desktop-codex-replace.js";
import { queryDaemon } from "../daemon/client.js";
import { AGENT_APP_SIGN_IN_TIMEOUT_MS } from "../daemon/worker-protocol.js";
import { userServiceFixture } from "./_user-service-fixture.js";
import { CHATGPT, placed } from "../../packages/workspace/smoke/placed-app.js";

if (process.platform === "win32") skipSuite("daemon-desktop-agent-apps: the recording curl and login-shell PATH are POSIX; Windows runs the real installers in the setup proof");
const shell = basename(userInfo().shell ?? "");
if (!["zsh", "bash"].includes(shell)) skipSuite(`daemon-desktop-agent-apps: the login shell ${shell || "(none)"} is not one whose startup files this smoke writes (zsh or bash)`);
const cli = fileURLToPath(new URL("../dist/cotal.js", import.meta.url));
const root = mkdtempSync(join(realpathSync(tmpdir()), "desktop-agent-apps-"));
// Keep kernel socket paths short even when the runner's fixture root is long or no user session exists.
const runtimes: string[] = [];
let checks = 0;
const check = (ok: unknown, what: string) => { assert.ok(ok, what); checks++; };

// The bridge adds its own Node's folder to PATH, so Node runs from a folder that holds nothing else.
const nodeDir = join(root, "node");
mkdirSync(nodeDir, { mode: 0o700 });
const node = join(nodeDir, "node");
copyFileSync(process.execPath, node); chmodSync(node, 0o700);
// Only the system tools the fixture installers and the login shell need, never the host's PATH.
const sys = join(root, "sys");
mkdirSync(sys, { mode: 0o700 });
for (const tool of ["sh", "bash", "zsh", "mkdir", "cat", "chmod", "touch", "rm", "env", "sleep", "uname", "dirname"]) {
  const found = ["/bin", "/usr/bin"].map(dir => join(dir, tool)).find(existsSync);
  if (found) symlinkSync(found, join(sys, tool));
}

interface Frame { v: number; event: string; ok?: boolean; name?: string; line?: string; result?: Record<string, unknown>; error?: { code: string; message: string; remedy?: string; native?: { code: string; detail?: unknown } } }
interface App { name: string; title: string; maker?: string; state: string; version?: string; missing?: string[]; desktopApp?: string; unread?: string; unmanaged?: string; install?: { source: string; needs?: string[] }; signIn?: true }

function isolated(name: string) {
  const dir = join(root, name);
  for (const leaf of ["home", "cotal", "config", "rt", "native", "cache", "data", "state"]) mkdirSync(join(dir, leaf), { recursive: true, mode: 0o700 });
  const runtime = process.platform === "linux" ? userServiceFixture(join(dir, "native"), join(dir, "config")) : undefined;
  if (runtime) runtimes.push(runtime);
  const env: NodeJS.ProcessEnv = {
    HOME: join(dir, "home"), COTAL_HOME: join(dir, "cotal"), XDG_CONFIG_HOME: join(dir, "config"), XDG_RUNTIME_DIR: runtime ?? join(dir, "rt"),
    XDG_CACHE_HOME: join(dir, "cache"), XDG_DATA_HOME: join(dir, "data"), XDG_STATE_HOME: join(dir, "state"),
    PATH: `${join(dir, "native")}:${sys}`, TMPDIR: tmpdir(), LANG: "C.UTF-8", USER: userInfo().username, LOGNAME: userInfo().username,
    DO_NOT_TRACK: "1", COTAL_ALLOW_CHECKOUT_SEED: "1", FAKE_INSTALLERS: join(dir, "installers"), CURL_CALLS: join(dir, "curl.calls"),
  };
  for (const profile of [".bash_profile", ".bashrc", ".zshrc"]) writeFileSync(join(dir, "home", profile), `export PATH="${env.PATH}"\n`, { mode: 0o600 });
  mkdirSync(env.FAKE_INSTALLERS!, { mode: 0o700 });
  // curl records its arguments and prints the fixture script named after the address's host.
  writeFileSync(join(dir, "native", "curl"), `#!/bin/sh\nprintf '%s\\n' "$*" >> "$CURL_CALLS"\nfor last; do :; done\nhost=\${last#https://}; host=\${host%%/*}\n[ -f "$FAKE_INSTALLERS/$host" ] || { echo "curl: (6) Could not resolve host: $host" >&2; exit 6; }\ncat "$FAKE_INSTALLERS/$host"\n`, { mode: 0o700 });
  // A macOS account already has Library. Keep LaunchAgents absent and probe the real GUI domain.
  if (process.platform === "darwin") mkdirSync(join(dir, "home", "Library"), { mode: 0o700 });
  return { dir, env, home: join(dir, "home") };
}
type Isolated = ReturnType<typeof isolated>;

const downloadLimitMs = 750;
const downloadScript = `mkdir -p "$HOME/.local/bin"
cat > "$HOME/.local/bin/probe-harness" <<'STUB'
#!/bin/sh
echo 9.8.7
STUB
chmod +x "$HOME/.local/bin/probe-harness"
`;
const largeDownloadScript = Buffer.from(("#" + "x".repeat(1022) + "\n").repeat(1024) + downloadScript);
// Curl holds back a few KiB of output, so the script that ends itself is followed by enough comment lines to be passed on.
const endedDownloadScript = Buffer.from(downloadScript + "exit 0\n" + ("#" + "x".repeat(1022) + "\n").repeat(16));

type InstallerDownloadMode = "complete" | "stalled" | "backpressure" | "refused" | "ended" | "dropped";

async function installerDownloadTrial(curlPath: string, key: Buffer, certPath: string, mode: InstallerDownloadMode, large = false,
  options?: { limit: number; ready?: string; paths: ReturnType<typeof daemonPaths> }, olderCopy = false) {
  const home = mkdtempSync(join(root, "installer-download-"));
  const bin = join(home, ".local", "bin");
  const path = `${bin}:${dirname(curlPath)}:/usr/bin:/bin`;
  const environment = { HOME: home, XDG_CONFIG_HOME: join(home, "config"), PATH: path, CURL_CA_BUNDLE: certPath, NO_PROXY: "127.0.0.1" };
  const saved = Object.fromEntries(Object.keys(environment).map(name => [name, process.env[name]]));
  const timers = globalThis.setTimeout;
  let onShellExit: (() => void) | undefined;
  const server = createHttpsServer({ key, cert: readFileSync(certPath) }, (req, res) => {
    if (req.url !== "/install" || mode === "refused") { res.writeHead(404).end(); return; }
    res.writeHead(200);
    if (mode === "stalled") {
      res.write(largeDownloadScript.subarray(0, 8192));
      if (options?.ready) writeFileSync(options.ready, "ready");
    } else if (mode === "backpressure") {
      let offset = 0;
      const send = () => {
        res.write(largeDownloadScript.subarray(offset, offset + 16_384));
        offset += 16_384;
        if (offset >= largeDownloadScript.length) res.end();
      };
      const stream = setInterval(send, 50);
      res.once("close", () => clearInterval(stream));
      send();
    } else if (mode === "ended" || mode === "dropped") {
      if (mode === "dropped") onShellExit = () => { timers(() => req.socket.destroy(), 300); };
      res.write(endedDownloadScript);
    } else res.end(large ? largeDownloadScript : downloadScript);
  });
  const prototype = ChildProcess.prototype as ChildProcess & { spawn(options: { file: string; args: string[] }): number };
  const spawnProcess = prototype.spawn;
  let download: ChildProcess | undefined;
  let downloadClosed = false;
  let curlCode: number | null | undefined;
  let curlSignal: NodeJS.Signals | null = null;
  let curlClosedAt: number | undefined;
  let shellCode: number | null | undefined;
  let shellSignal: NodeJS.Signals | null = null;
  let shellExit: number | undefined;
  let downloadClose: Promise<unknown> | undefined;
  let started: number | undefined;
  let watchdogKilled = false;
  const watchdog = timers(() => { watchdogKilled = download?.kill("SIGKILL") ?? false; }, 10_000);
  try {
    await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
    const address = server.address();
    assert(address && typeof address !== "string");
    Object.assign(process.env, environment);
    writeFileSync(join(home, ".bash_profile"), `export PATH='${path}'\n`);
    if (olderCopy) {
      mkdirSync(bin, { recursive: true });
      writeFileSync(join(bin, "probe-harness"), "#!/bin/sh\necho 1.2.3\n", { mode: 0o700 });
    }
    assert(extensionsManifestPath().startsWith(`${home}/`));
    saveExtensionsManifest({ extensions: [{
      pkg: "probe-harness", version: "1.0.0", commands: [], provides: [{ kind: "connector", name: "probe-harness" }],
      connectors: [{ name: "probe-harness", requires: ["probe-harness"], eventPlane: false, install: {
        title: "Probe harness", maker: "Probe", installers: { linux: {
          script: `https://127.0.0.1:${address.port}/install`, shell: "sh", binDir: "~/.local/bin",
        } },
      } }],
    }] });
    prototype.spawn = function (this: ChildProcess, options) {
      const result = spawnProcess.call(this, options);
      if (options.file === curlPath) {
        download = this;
        downloadClose = new Promise<void>(resolve => this.once("close", (code, signal) => {
          downloadClosed = true; curlCode = code; curlSignal = signal; curlClosedAt = performance.now(); resolve();
        }));
      } else if (basename(options.file) === "sh" && options.args.length === 1) {
        this.once("exit", (code, signal) => { shellCode = code; shellSignal = signal; shellExit = performance.now(); onShellExit?.(); });
      }
      return result;
    };
    // Shorten only the shipped installer's 15-minute timer, without changing its stop or output grace.
    globalThis.setTimeout = Object.assign(function (callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) {
      if (ms === 900_000) { started = performance.now(); ms = options?.limit ?? downloadLimitMs; }
      return timers(callback, ms, ...args);
    }, timers);
    let outcome = "ok", native: string | undefined, version: string | undefined, message = "", downloadRefusal = false;
    try {
      const install = () => agentAppRequest({ op: "agent-app-install", name: "probe-harness" }, "local", () => {});
      const result = await (options ? withAppChange(options.paths, "probe-harness", install) : install());
      version = "app" in result ? result.app.version : undefined;
    } catch (error) {
      const failure = error as NodeJS.ErrnoException & { native?: { code: string } };
      outcome = failure.code ?? "unexpected";
      native = failure.native?.code;
      message = failure.message;
      downloadRefusal = message.startsWith("the installer could not be downloaded from ");
    }
    assert(started !== undefined && download?.pid !== undefined, "installer and real curl were not reached");
    const answered = performance.now();
    const elapsed = answered - started;
    const curlGone = (downloadClosed || download.exitCode !== null) && !existsSync(`/proc/${download.pid}`);
    assert(!watchdogKilled, "the installer request reached the test watchdog");
    return { outcome, native, version, message, downloadRefusal, elapsed, afterShellExit: shellExit === undefined ? undefined : answered - shellExit,
      curlAfterShell: shellExit === undefined || curlClosedAt === undefined ? undefined : curlClosedAt - shellExit,
      curlGone, curlCode, curlExit: download.exitCode, curlSignal, shellCode, shellSignal };
  } finally {
    globalThis.setTimeout = timers;
    prototype.spawn = spawnProcess;
    clearTimeout(watchdog);
    if (download && !downloadClosed) {
      download.kill("SIGKILL");
      await Promise.race([downloadClose, delay(1_000)]);
    }
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

async function installerDownloadCells() {
  const curlPath = ["/usr/bin/curl", "/bin/curl"].find(existsSync);
  const openssl = ["/usr/bin/openssl", "/bin/openssl"].find(existsSync);
  assert(curlPath && openssl, "installer download cells require curl and openssl");
  const keyPath = join(root, "installer-test-key.pem"), certPath = join(root, "installer-test-cert.pem");
  execFileSync(openssl, ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1",
    "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", keyPath, "-out", certPath], { stdio: "ignore" });
  const key = readFileSync(keyPath);
  for (const mode of ["complete", "stalled", "backpressure", "refused"] as const) {
    const control = await installerDownloadTrial(curlPath, key, certPath, "complete", mode !== "stalled");
    const result = await installerDownloadTrial(curlPath, key, certPath, mode, false);
    const complete = mode === "complete";
    const refused = mode === "refused";
    const expected = complete ? "ok" : refused ? "DEPENDENCY_UNAVAILABLE" : "OPERATION_FAILED";
    const onTime = complete || refused ? result.elapsed < downloadLimitMs : result.elapsed >= downloadLimitMs + 950 && result.elapsed < downloadLimitMs + 1_500;
    const controlOk = control.outcome === "ok" && control.version === "9.8.7" && control.curlGone && control.curlCode === 0 && control.elapsed < downloadLimitMs;
    const fields = `installer_download_${mode} outcome=${result.outcome} curl_gone=${Number(result.curlGone)} on_time=${Number(onTime)} control_ok=${Number(controlOk)}`;
    console.log(`  COUNT ${fields}`);
    check(result.outcome === expected && result.curlGone && onTime && controlOk
      && (complete ? result.version === "9.8.7" && result.curlCode === 0
        : refused ? result.downloadRefusal && result.curlCode === 22 && result.shellCode === 0
          : result.native === "INSTALLER_FAILED" && result.curlSignal === "SIGKILL" && result.shellSignal === "SIGKILL"),
    `${fields}; elapsed ${Math.round(result.elapsed)} ms, control ${Math.round(control.elapsed)} ms`);
  }
  await endedInstallerCells(curlPath, key, certPath);
  await lostInstallerCallerCell(curlPath, keyPath, certPath);
}

/** The installer ends by itself. Before the end of curl's output its own result stands; after it, only a curl that exits 0 counts. */
async function endedInstallerCells(curlPath: string, key: Buffer, certPath: string) {
  // This curl leaves a helper holding its error output, so its close does not come when it exits.
  const heldCurl = join(mkdtempSync(join(root, "held-curl-")), "curl");
  const helperFile = join(dirname(heldCurl), "helper.pid");
  writeFileSync(heldCurl, `#!/bin/sh\nsleep 20 > /dev/null &\necho "$!" > '${helperFile}'\nexec '${curlPath}' "$@"\n`, { mode: 0o700 });
  const helperRuns = () => { try { return process.kill(Number(readFileSync(helperFile, "utf8")), 0); } catch { return false; } };
  const stopHelper = () => { if (helperRuns()) process.kill(Number(readFileSync(helperFile, "utf8")), "SIGKILL"); rmSync(helperFile, { force: true }); };
  // This curl closes its output when its download ends, then stays running until it is stopped.
  const lingeringCurl = join(mkdtempSync(join(root, "lingering-curl-")), "curl");
  writeFileSync(lingeringCurl, `#!/bin/sh\n'${curlPath}' "$@"\nexec sleep 20 > /dev/null\n`, { mode: 0o700 });
  const within = (ms: number | undefined, from: number, to: number) => ms !== undefined && ms >= from && ms < to;
  const cells: { cell: string; curlFile: string; mode: InstallerDownloadMode; expected: string; refused?: true; olderCopy?: true }[] = [
    { cell: "ended", curlFile: curlPath, mode: "ended", expected: "stopped" },
    { cell: "dropped", curlFile: curlPath, mode: "dropped", expected: "failed" },
    { cell: "held", curlFile: heldCurl, mode: "complete", expected: "complete" },
    { cell: "held_refused", curlFile: heldCurl, mode: "refused", expected: "failed", refused: true },
    { cell: "lingering", curlFile: lingeringCurl, mode: "refused", expected: "stopped", refused: true, olderCopy: true },
  ];
  try {
    for (const { cell, curlFile, mode, expected, refused, olderCopy } of cells) {
      const held = curlFile === heldCurl;
      const control = await installerDownloadTrial(curlPath, key, certPath, "complete", true, undefined, olderCopy);
      const result = await installerDownloadTrial(curlFile, key, certPath, mode, false, undefined, olderCopy);
      const helper = held && helperRuns();
      stopHelper();
      const curl = result.curlSignal === "SIGKILL" ? "stopped" : result.curlExit === 0 ? "complete" : result.curlExit === null ? "unknown" : "failed";
      // After the waits, an install finishes with the same steps its control completes within the limit.
      const onTime = held ? within(result.afterShellExit, 1_950, 2_000 + downloadLimitMs)
        : within(result.afterShellExit, 0, 1_000 + downloadLimitMs)
          && (cell === "dropped" ? within(result.curlAfterShell, 250, 950) : within(result.curlAfterShell, 950, 1_500));
      const controlOk = control.outcome === "ok" && control.version === "9.8.7" && control.curlGone && control.curlCode === 0 && control.elapsed < downloadLimitMs;
      const fields = `installer_download_${cell} outcome=${result.outcome} curl=${curl}${held ? ` helper=${Number(helper)}` : ""} curl_gone=${Number(result.curlGone)} on_time=${Number(onTime)} control_ok=${Number(controlOk)}`;
      console.log(`  COUNT ${fields}`);
      check((refused ? result.outcome === "DEPENDENCY_UNAVAILABLE" && result.downloadRefusal : result.outcome === "ok" && result.version === "9.8.7")
        && (cell !== "held_refused" || result.curlExit === 22)
        && result.shellCode === 0 && result.curlGone && onTime && controlOk && curl === expected && helper === held,
      `${fields}; curl closed ${Math.round(result.curlAfterShell ?? -1)} ms and the reply came ${Math.round(result.afterShellExit ?? -1)} ms after the shell's exit; ${result.message}`);
    }
  } finally { stopHelper(); }
}

const lostCallerLimitMs = 3_500;

async function installerLostCallerWorker(dir: string, curlPath: string, keyPath: string, certPath: string) {
  const paths = daemonPaths({ COTAL_HOME: join(dir, "state") }, join(dir, "state"));
  const key = readFileSync(keyPath);
  const result = await installerDownloadTrial(curlPath, key, certPath, "stalled", false,
    { limit: lostCallerLimitMs, ready: join(dir, "ready"), paths });
  const next = await installerDownloadTrial(curlPath, key, certPath, "complete", false, { limit: lostCallerLimitMs, paths });
  writeFileSync(join(dir, "result"), JSON.stringify({ result, next }));
}

async function lostInstallerCallerCell(curlPath: string, keyPath: string, certPath: string) {
  const dir = mkdtempSync(join(root, "lost-installer-caller-"));
  const paths = daemonPaths({ COTAL_HOME: join(dir, "control-state") }, join(dir, "control-state"));
  const control = await installerDownloadTrial(curlPath, readFileSync(keyPath), certPath, "stalled", false, { limit: lostCallerLimitMs, paths });
  const caller = spawn(process.execPath, ["-e", `
    const { spawn } = require('node:child_process');
    const { existsSync } = require('node:fs');
    const [ready, ...args] = process.argv.slice(1);
    const worker = spawn(process.execPath, args, { stdio: 'ignore' });
    const watch = setInterval(() => { if (existsSync(ready)) process.exit(0); }, 20);
    worker.once('exit', () => { clearInterval(watch); process.exit(1); });
    setTimeout(() => { worker.kill(); process.exit(1); }, 10000).unref();
  `, join(dir, "ready"), ...process.execArgv, fileURLToPath(import.meta.url), "--installer-lost-caller", dir, curlPath, keyPath, certPath],
  { stdio: "ignore" });
  assert.deepEqual(await once(caller, "exit"), [0, null], "the fixture caller did not exit after the download started");
  const resultPath = join(dir, "result");
  await waitFor(() => existsSync(resultPath), "the orphaned installer request and next change");
  type Trial = Awaited<ReturnType<typeof installerDownloadTrial>>;
  const { result, next } = JSON.parse(readFileSync(resultPath, "utf8")) as { result: Trial; next: Trial };
  const onTime = result.elapsed < lostCallerLimitMs && result.afterShellExit !== undefined
    && result.afterShellExit >= 950 && result.afterShellExit < 1_500;
  const nextOk = next.outcome === "ok" && next.version === "9.8.7" && next.curlGone && next.curlCode === 0;
  const controlOk = control.outcome === "OPERATION_FAILED" && control.native === "INSTALLER_FAILED" && control.curlGone
    && control.message === "the Probe harness installer did not finish within 15 minutes and was stopped"
    && control.elapsed >= lostCallerLimitMs + 950 && control.elapsed < lostCallerLimitMs + 1_500;
  const stopped = result.message === "the Probe harness installer was stopped before it finished";
  const fields = `installer_download_lost_caller outcome=${result.outcome} stopped=${Number(stopped)} curl_gone=${Number(result.curlGone)} on_time=${Number(onTime)} next_ok=${Number(nextOk)} control_ok=${Number(controlOk)}`;
  console.log(`  COUNT ${fields}`);
  check(result.outcome === "OPERATION_FAILED" && result.native === "INSTALLER_FAILED" && stopped && result.shellSignal === "SIGKILL"
    && result.curlSignal === "SIGKILL" && result.curlGone && onTime && nextOk && controlOk,
  `${fields}; elapsed ${Math.round(result.elapsed)} ms, control ${Math.round(control.elapsed)} ms`);
}

/** A fixture installer that puts a stub harness in ~/.local/bin, the way the makers' scripts do. */
function installer(target: Isolated, host: string, binary: string, body: string, exit = 0, before = ""): void {
  writeFileSync(join(target.env.FAKE_INSTALLERS!, host), `set -e\necho "Installing ${binary} for $USER"\nprintf 'progress 50%%\\r'\n${before}\nmkdir -p "$HOME/.local/bin"\ncat > "$HOME/.local/bin/${binary}" <<'STUB'\n#!/bin/sh\n${body}\nSTUB\nchmod +x "$HOME/.local/bin/${binary}"\ncase ":$PATH:" in *":$HOME/.local/bin:"*) echo "PATH already holds ~/.local/bin";; *) echo "PATH lacks ~/.local/bin";; esac\necho "Installed ${binary}"\nexit ${exit}\n`, { mode: 0o600 });
}
const claudeStub = `case "$1 $2" in\n  "--version ") echo "9.8.7 (Claude Code)";;\n  "auth status") if [ -f "$HOME/.signed-in" ]; then echo '{"loggedIn":true,"authMethod":"claude.ai"}'; else echo '{"loggedIn":false,"authMethod":"none"}'; exit 1; fi;;\n  "auth login") echo "Opening browser to sign in…"; echo "If the browser didn't open, visit:"; echo "https://claude.ai/oauth/authorize?x=eyJsecret"; touch "$HOME/.signed-in";;\n  *) exit 2;;\nesac`;

function request(target: Isolated, body: Record<string, unknown>, timeoutMs = 120_000, spawned?: (child: ReturnType<typeof spawn>) => void, leaveOpen = false): Promise<Frame[]> {
  return new Promise((resolve, reject) => {
    const child = spawn(node, [cli, "daemon", "desktop"], { env: smokeTelemetryEnv(target.env), cwd: target.dir, stdio: ["pipe", "pipe", "pipe"] });
    spawned?.(child);
    let out = "", err = "";
    const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error(`timed out: ${JSON.stringify(body)}\n${out}\n${err}`)); }, timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => { out += chunk; });
    child.stderr.on("data", (chunk: Buffer) => { err += chunk; });
    child.once("close", () => { clearTimeout(timer); try { resolve(out.trim().split("\n").filter(Boolean).map(line => JSON.parse(line) as Frame)); } catch (error) { reject(new Error(`${String(error)}\n${out}\n${err}`)); } });
    child.stdin.write(`${JSON.stringify(body)}\n`);
    if (!leaveOpen) child.stdin.end();
  });
}
/** Repair's own step. It alone may restart the service, so that the service's own search path has a new app too. */
async function pickUp(target: Isolated): Promise<Frame[]> {
  const driver = join(target.dir, "pick-up-apps.mjs"), entry = (name: string) => JSON.stringify(new URL(`../dist/${name}.js`, import.meta.url).href);
  const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
  // Cotal is loaded before the driver names it as the program, so that it doesn't take itself for the command that was typed.
  writeFileSync(driver, `await import(${entry("cotal")});
const { pickUpAgentApps } = await import(${entry("daemon/desktop-app-routing")}), { daemonPaths } = await import(${entry("daemon/endpoint")});
process.argv[1] = ${JSON.stringify(cli)};
process.execArgv = [];
const result = await pickUpAgentApps({ paths: daemonPaths(process.env, process.env.COTAL_HOME), version: ${JSON.stringify(version)} }, () => {});
console.log(JSON.stringify({ v: 1, event: "result", ok: true, result }));
`);
  const child = spawn(node, [driver], { env: smokeTelemetryEnv(target.env), cwd: target.dir, stdio: ["ignore", "pipe", "pipe"] });
  let out = "", err = "";
  child.stdout.on("data", (chunk: Buffer) => { out += chunk; });
  child.stderr.on("data", (chunk: Buffer) => { err += chunk; });
  const [code] = await once(child, "close");
  assert.equal(code, 0, `the pickup ended with ${code}\n${out}\n${err}`);
  return out.trim().split("\n").map(line => JSON.parse(line) as Frame);
}
/** A request the cell can stop with the line the app sends. */
function stoppable(target: Isolated, body: Record<string, unknown>) {
  let child!: ReturnType<typeof spawn>;
  const frames = request(target, body, 120_000, spawned => { child = spawned; }, true);
  return { frames, stop: () => { child.stdin!.write('{"cancel":true}\n'); } };
}
const resultOf = (frames: Frame[]) => frames.at(-1)!;
const appsOf = (frames: Frame[]) => (resultOf(frames).result!.apps as App[]);
const progressOf = (frames: Frame[], name: string) => frames.filter(frame => frame.event === "agent-app-progress" && frame.name === name).map(frame => frame.line!);

async function waitFor<T>(read: () => T | Promise<T>, what: string, signal?: AbortSignal): Promise<NonNullable<T>> {
  const deadline = Date.now() + 15_000;
  do {
    const value = await read();
    if (value) return value;
    await delay(100, undefined, { signal });
  } while (Date.now() < deadline);
  throw new Error(`timed out waiting for ${what}`);
}

function launchService(target: Isolated, servicePath = target.env.PATH, extra: NodeJS.ProcessEnv = {}) {
  const child = spawn(node, [cli, "daemon", "serve"], {
    env: smokeTelemetryEnv({ ...target.env, ...extra, PATH: servicePath, COTAL_DAEMON_NATIVE_SERVICE: "1" }),
    cwd: target.dir, stdio: ["ignore", "ignore", "ignore"],
  });
  const exited = once(child, "exit");
  const status = () => queryDaemon({ paths: daemonPaths(target.env, target.env.COTAL_HOME), timeoutMs: 500 });
  return { child, exited, status, stop: async () => { child.kill("SIGTERM"); await exited; } };
}

function fakeSystemd(target: Isolated) {
  const nativeState = join(target.dir, "native-state");
  const calls = join(target.dir, "native-actions");
  writeFileSync(nativeState, "inactive\n");
  writeFileSync(calls, "");
  writeFileSync(join(target.dir, "native", "systemctl"), `#!/bin/sh
case "$*" in
 "--user show-environment") printf 'HOME=%s\\nXDG_CONFIG_HOME=%s\\n' "$HOME" "$XDG_CONFIG_HOME";;
 "--user show --no-pager --property=ActiveState --value cotal-daemon.service") cat "${nativeState}";;
 "--user --no-ask-password --no-pager show cotal-daemon.service --property=UnitFileState --value") printf 'enabled\\n';;
 "--user --no-ask-password --no-pager daemon-reload"|"--user --no-ask-password --no-pager start cotal-daemon.service") printf '%s\\n' "$4" >> "${calls}";;
 "--user --no-ask-password --no-pager stop cotal-daemon.service")
   printf 'stop\\n' >> "${calls}"
   while [ "$(cat "${nativeState}")" != inactive ]; do sleep 0.1; done;;
 *) exit 99;;
esac
`, { mode: 0o700 });
  const state = () => readFileSync(nativeState, "utf8").trim();
  const setState = (value: string) => writeFileSync(nativeState, `${value}\n`);
  const actions = () => readFileSync(calls, "utf8").trim().split("\n").filter(Boolean);
  return { state, setState, actions };
}

function recordService(target: Isolated, entry = cli) {
  const paths = daemonPaths(target.env, target.env.COTAL_HOME);
  const unitPath = join(target.env.XDG_CONFIG_HOME!, "systemd", "user", "cotal-daemon.service");
  const unit = `[Service]\nEnvironment=PATH="${target.env.PATH}"\nEnvironment=COTAL_DAEMON_NATIVE_SERVICE=1\nExecStart="${node}" "${entry}" daemon serve\nRestart=always\n`;
  mkdirSync(paths.state, { recursive: true, mode: 0o700 });
  const receiptFile = join(paths.state, "service-unit.json");
  const receipt = `${JSON.stringify({ v: 1, mechanism: "systemd-user", unit: "cotal-daemon.service", unitPath, unitSha256: createHash("sha256").update(unit).digest("hex"), installedAt: new Date().toISOString() })}\n`;
  writeFileSync(unitPath, unit, { mode: 0o600 });
  writeFileSync(receiptFile, receipt, { mode: 0o600 });
  return { paths, unitPath, unit, receiptFile, receipt };
}

/** A stand-in `codex` for the sign-in cancel cells. Each `login` takes the name in `$HOME/.next-login`, records its pid as
 *  `$HOME/.pid-<name>` and waits for `$HOME/.release-<name>`; once released it marks the account signed in and exits 0. */
const HELD_CODEX = `#!/bin/sh
case "$1 $2" in
  "--version ") echo "codex-cli 0.1.0";;
  "login status") if [ -f "$HOME/.signed-in" ]; then echo "Logged in"; exit 0; fi; printf 'Not logged in\\n' >&2; exit 1;;
  "login ") name=$(cat "$HOME/.next-login"); printf '%s\\n' "$$" > "$HOME/.pid-$name"; echo "Waiting for the browser"
    while [ ! -e "$HOME/.release-$name" ]; do sleep 0.1; done; touch "$HOME/.signed-in"; exit 0;;
esac
`;

/** The address Claude Code 2.1.357 prints, with a made-up value: one value with no name. */
const CLAUDE_SHORT_LINK = `https://claude.ai/oauth/authorize?z-${"aB3_-".repeat(8)}xyz`;

/** The same stand-in as `claude`, which prints that address and, once `$HOME/.fail-<name>` appears, exits 3. */
const HELD_CLAUDE = `#!/bin/sh
case "$1 $2" in
  "--version ") echo "9.8.7 (Claude Code)";;
  "auth status") if [ -f "$HOME/.signed-in" ]; then echo '{"loggedIn":true,"authMethod":"claude.ai"}'; else echo '{"loggedIn":false,"authMethod":"none"}'; exit 1; fi;;
  "auth login") name=$(cat "$HOME/.next-login"); printf '%s\\n' "$$" > "$HOME/.pid-$name"; echo "If the browser didn't open, visit:"; echo "${CLAUDE_SHORT_LINK}"
    while [ ! -e "$HOME/.release-$name" ]; do [ ! -e "$HOME/.fail-$name" ] || exit 3; sleep 0.1; done; touch "$HOME/.signed-in"; exit 0;;
esac
`;

/** Whether a stand-in login's recorded pid is still a process whose environment names this HOME, read from /proc as Cell 7
 *  reads it, so a reused pid passes only if its process also names this HOME. */
function loginAlive(home: string, pid: number): boolean {
  try { return readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").includes(`HOME=${home}`); } catch { return false; }
}

/** One service sign-in through the bridge, held by the stand-in until its release file appears. */
function heldSignIn(target: Isolated, name: string, app = "codex") {
  writeFileSync(join(target.home, ".next-login"), name);
  let attempt: string | undefined;
  let settled = false;
  let stop!: () => void;
  const frames = new Promise<Frame[]>((resolve, reject) => {
    const child = spawn(node, [cli, "daemon", "desktop"], { env: smokeTelemetryEnv(target.env), cwd: target.dir, stdio: ["pipe", "pipe", "ignore"] });
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => {
      out += chunk;
      for (const line of out.split("\n").slice(0, -1)) {
        const frame = JSON.parse(line) as Frame & { attempt?: string };
        if (frame.event === "agent-app-progress" && typeof frame.attempt === "string") attempt ??= frame.attempt;
      }
    });
    child.once("close", () => {
      settled = true;
      try { resolve(out.trim().split("\n").filter(Boolean).map(line => JSON.parse(line) as Frame)); } catch (error) { reject(error); }
    });
    child.stdin.write(`${JSON.stringify({ op: "agent-app-sign-in", name: app })}\n`);
    stop = () => { child.stdin.write('{"cancel":true}\n'); };
  });
  const pidFile = join(target.home, `.pid-${name}`);
  return {
    frames,
    stop: () => stop(),
    settled: () => settled,
    started: async () => {
      const pid = await waitFor(() => existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8")) : undefined, `the ${name} login to start`);
      return { pid, attempt: await waitFor(() => attempt, `the ${name} attempt`) };
    },
    release: () => writeFileSync(join(target.home, `.release-${name}`), ""),
  };
}

const cancelSignIn = async (target: Isolated, attempt: string) => resultOf(await request(target, { op: "agent-app-sign-in-cancel", attempt }));
const nativeCode = (frame: Frame) => (frame.error?.native as { code?: string } | undefined)?.code;

/** C8 in the header: the shipped run() keeps the first thing that stopped its child. The stand-in login starts a grandchild in
 *  its own session that holds the login's stdout for about a second, so the kill of the login's group leaves the close late. */
async function signInCancelAfterTimeLimit() {
  const dir = mkdtempSync(join(root, "c8-"));
  const login = join(dir, "login");
  writeFileSync(login, "#!/bin/sh\nsetsid sh -c 'sleep 1' &\nwhile :; do sleep 0.05; done\n", { mode: 0o700 });
  const env = { PATH: process.env.PATH ?? "/usr/bin:/bin" };
  // The time limit first; the run waits for the grandchild's close or the grace, so it is still pending at the abort at 400 ms.
  const late = new AbortController();
  let closed = false;
  const first = runChild(login, [], { env, timeoutMs: 200, signal: late.signal }).finally(() => { closed = true; });
  await delay(400);
  const pendingAtAbort = !closed;
  late.abort();
  const timed = await first;
  // The control: the abort first, with a time limit far off.
  const early = new AbortController();
  const second = runChild(login, [], { env, timeoutMs: 60_000, signal: early.signal });
  await delay(100);
  early.abort();
  const control = await second;
  rmSync(dir, { recursive: true, force: true });
  console.log(`  COUNT sign_in_cancel_after_timeout timed_out=${timed.timedOut ? 1 : 0} cancelled=${timed.cancelled ? 1 : 0} pending_at_abort=${pendingAtAbort ? 1 : 0} control_timed_out=${control.timedOut ? 1 : 0} control_cancelled=${control.cancelled ? 1 : 0}`);
  check(pendingAtAbort && timed.timedOut && !timed.cancelled && !control.timedOut && control.cancelled === true,
    `C8: ${JSON.stringify({ pendingAtAbort, timed: { timedOut: timed.timedOut, cancelled: timed.cancelled }, control: { timedOut: control.timedOut, cancelled: control.cancelled } })}`);
}

/** C9 and C10 in the header: the shipped run() keeps the login's own exit as the first thing that stopped it. The stand-in
 *  login starts a grandchild in its own session that holds its output for about a second, writes its pid and exits. */
async function ownExitFirst() {
  const dir = mkdtempSync(join(root, "c9-"));
  const login = join(dir, "login"), looping = join(dir, "looping"), marker = join(dir, "marker");
  writeFileSync(login, `#!/bin/sh\nsetsid sh -c 'sleep 1' &\necho $$ > "$MARKER"\nexit "$CODE"\n`, { mode: 0o700 });
  writeFileSync(looping, "#!/bin/sh\nsetsid sh -c 'sleep 1' &\nwhile :; do sleep 0.05; done\n", { mode: 0o700 });
  const env = (code: number) => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", MARKER: marker, CODE: String(code) });
  // C9: the login exits 3 by itself, then the abort, before the close.
  {
    const abort = new AbortController();
    let closed = false;
    const ran = runChild(login, [], { env: env(3), timeoutMs: 60_000, signal: abort.signal }).finally(() => { closed = true; });
    const pid = await waitFor(() => existsSync(marker) ? Number(readFileSync(marker, "utf8")) || undefined : undefined, "the login's pid");
    await delay(200);
    // A zombie still answers signal 0, so ESRCH means Node has reaped the login and emitted its exit.
    let loginGoneBeforeAbort = false;
    try { process.kill(pid, 0); } catch (error) { loginGoneBeforeAbort = (error as NodeJS.ErrnoException).code === "ESRCH"; }
    const pendingAtAbort = !closed;
    abort.abort();
    const own = await ran;
    const early = new AbortController();
    const second = runChild(looping, [], { env: env(0), timeoutMs: 60_000, signal: early.signal });
    await delay(100);
    early.abort();
    const control = await second;
    console.log(`  COUNT sign_in_own_exit_before_cancel code=${own.code} cancelled=${own.cancelled ? 1 : 0} timed_out=${own.timedOut ? 1 : 0} login_gone_before_abort=${loginGoneBeforeAbort ? 1 : 0} pending_at_abort=${pendingAtAbort ? 1 : 0} control_cancelled=${control.cancelled ? 1 : 0}`);
    check(own.code === 3 && !own.cancelled && !own.timedOut && loginGoneBeforeAbort && pendingAtAbort && control.cancelled === true,
      `C9: ${JSON.stringify({ own: { code: own.code, cancelled: own.cancelled, timedOut: own.timedOut }, loginGoneBeforeAbort, pendingAtAbort, control: { cancelled: control.cancelled } })}`);
  }
  rmSync(marker, { force: true });
  // C10: the login exits 0 by itself, then its 200 ms limit, before the close.
  {
    let closed = false;
    const ran = runChild(login, [], { env: env(0), timeoutMs: 200 }).finally(() => { closed = true; });
    await delay(400);
    const pendingAtCheck = !closed;
    const own = await ran;
    const control = await runChild(looping, [], { env: env(0), timeoutMs: 200 });
    console.log(`  COUNT own_exit_before_time_limit code=${own.code} timed_out=${own.timedOut ? 1 : 0} pending_at_check=${pendingAtCheck ? 1 : 0} control_timed_out=${control.timedOut ? 1 : 0}`);
    check(own.code === 0 && !own.timedOut && pendingAtCheck && control.timedOut,
      `C10: ${JSON.stringify({ own: { code: own.code, timedOut: own.timedOut }, pendingAtCheck, control: { timedOut: control.timedOut } })}`);
  }
  rmSync(dir, { recursive: true, force: true });
}

/** N1, N2 and N3 in the header: a stop after the login's own exit sends no signal, and the run settles when the output closes or one second after the stop. */
async function stopAfterOwnExit() {
  const dir = mkdtempSync(join(root, "n1-"));
  const setsid = ["/usr/bin/setsid", "/bin/setsid"].find(existsSync);
  if (!setsid) {
    console.log("  NOT REACHED N3: no setsid at /usr/bin/setsid or /bin/setsid, so no holder could run in its own session");
    throw new Error("N3 not reached: setsid is missing");
  }
  const env = { PATH: process.env.PATH ?? "/usr/bin:/bin" };
  /** A login that starts `holder` in the background and writes its own pid to `<name>.pid`, then exits 0, or keeps running. */
  const login = (name: string, holder: string, loops: boolean) => {
    const file = join(dir, name);
    writeFileSync(file, `#!/bin/sh\n${holder} &\necho $$ > "${join(dir, `${name}.pid`)}"\n${loops ? "while :; do sleep 0.05; done" : "exit 0"}\n`, { mode: 0o700 });
    return file;
  };
  const groupHolder = (done: string) => `sh -c 'sleep 2; touch "${join(dir, done)}"'`;
  const finished = (done: string) => existsSync(join(dir, done));
  const reaped = (name: string) => {
    const pid = Number(readFileSync(join(dir, `${name}.pid`), "utf8"));
    try { process.kill(pid, 0); return false; } catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
  };
  // N1: the 300 ms limit after the login's exit 0 settles the run and leaves the group's holder running.
  {
    const own = await runChild(login("n1", groupHolder("n1.done"), false), [], { env, timeoutMs: 300 });
    const settledBeforeHolder = !finished("n1.done");
    await waitFor(() => finished("n1.done"), "N1's holder");
    const control = await runChild(login("n1c", groupHolder("n1c.done"), true), [], { env, timeoutMs: 300 });
    await delay(3_000);
    console.log(`  COUNT own_exit_limit_spares_group code=${own.code} timed_out=${own.timedOut ? 1 : 0} settled_before_holder=${settledBeforeHolder ? 1 : 0} holder_finished=${finished("n1.done") ? 1 : 0} control_timed_out=${control.timedOut ? 1 : 0} control_holder_finished=${finished("n1c.done") ? 1 : 0}`);
    check(own.code === 0 && !own.timedOut && settledBeforeHolder && finished("n1.done") && control.timedOut && !finished("n1c.done"),
      `N1: ${JSON.stringify({ own: { code: own.code, timedOut: own.timedOut }, settledBeforeHolder, control: { timedOut: control.timedOut } })}`);
  }
  // N2: an abort after the login has been reaped settles the run about one second after the abort and leaves the group's holder running.
  {
    const abort = new AbortController();
    const ran = runChild(login("n2", groupHolder("n2.done"), false), [], { env, timeoutMs: 60_000, signal: abort.signal });
    await waitFor(() => existsSync(join(dir, "n2.pid")) && reaped("n2"), "N2's login to be reaped");
    const loginGoneBeforeAbort = reaped("n2");
    const aborted = Date.now();
    abort.abort();
    const own = await ran;
    const sinceAbort = Date.now() - aborted;
    const settledOneSecondAfterAbort = sinceAbort >= 900 && sinceAbort < 2_000 && !finished("n2.done");
    await waitFor(() => finished("n2.done"), "N2's holder");
    const early = new AbortController();
    const second = runChild(login("n2c", groupHolder("n2c.done"), true), [], { env, timeoutMs: 60_000, signal: early.signal });
    await delay(100);
    early.abort();
    const control = await second;
    await delay(3_000);
    console.log(`  COUNT own_exit_cancel_spares_group code=${own.code} cancelled=${own.cancelled ? 1 : 0} timed_out=${own.timedOut ? 1 : 0} login_gone_before_abort=${loginGoneBeforeAbort ? 1 : 0} settled_one_second_after_abort=${settledOneSecondAfterAbort ? 1 : 0} holder_finished=${finished("n2.done") ? 1 : 0} control_cancelled=${control.cancelled ? 1 : 0} control_holder_finished=${finished("n2c.done") ? 1 : 0}`);
    check(own.code === 0 && !own.cancelled && !own.timedOut && loginGoneBeforeAbort && settledOneSecondAfterAbort && finished("n2.done") && control.cancelled === true && !finished("n2c.done"),
      `N2: ${JSON.stringify({ own: { code: own.code, cancelled: own.cancelled, timedOut: own.timedOut }, loginGoneBeforeAbort, sinceAbort, control: { cancelled: control.cancelled } })}`);
  }
  // N3: a holder in its own session no longer keeps the run waiting past the limit; one that closes first settles on its close.
  {
    const holderPid = join(dir, "n3.holder");
    const started = Date.now();
    let closed = false;
    const ran = runChild(login("n3", `${setsid} sh -c 'echo $$ > "${holderPid}"; sleep 30'`, false), [], { env, timeoutMs: 300 }).finally(() => { closed = true; });
    await delay(150);
    const pendingBeforeLimit = !closed;
    const own = await ran;
    const elapsed = Date.now() - started;
    const settledOneSecondAfterLimit = elapsed >= 1_300 && elapsed < 2_500;
    const holderStarted = existsSync(holderPid);
    const controlStarted = Date.now();
    const control = await runChild(login("n3c", `${setsid} sh -c 'sleep 2'`, false), [], { env, timeoutMs: 5_000 });
    const controlElapsed = Date.now() - controlStarted;
    const controlSettledOnClose = controlElapsed >= 1_900 && controlElapsed < 4_000;
    // The holder leads its own session and group, so its pid names the group, and its sleep goes with it.
    if (holderStarted) { try { process.kill(-Number(readFileSync(holderPid, "utf8")), "SIGKILL"); } catch { /* already ended */ } }
    console.log(`  COUNT own_exit_session_holder code=${own.code} timed_out=${own.timedOut ? 1 : 0} holder_started=${holderStarted ? 1 : 0} pending_before_limit=${pendingBeforeLimit ? 1 : 0} settled_one_second_after_limit=${settledOneSecondAfterLimit ? 1 : 0} control_settled_on_close=${controlSettledOnClose ? 1 : 0} control_timed_out=${control.timedOut ? 1 : 0}`);
    check(own.code === 0 && !own.timedOut && holderStarted && pendingBeforeLimit && settledOneSecondAfterLimit && controlSettledOnClose && control.code === 0 && !control.timedOut,
      `N3: ${JSON.stringify({ own: { code: own.code, timedOut: own.timedOut }, holderStarted, pendingBeforeLimit, elapsed, controlElapsed, control: { code: control.code, timedOut: control.timedOut } })}`);
  }
  rmSync(dir, { recursive: true, force: true });
}

/** D1 and D2 in the header: a stop the loop handles before it has read the login's queued exit and output. */
async function stopBeforeExitSeen() {
  const dir = mkdtempSync(join(root, "d1-"));
  const env = { PATH: process.env.PATH ?? "/usr/bin:/bin" };
  const output = join(dir, "output");
  // 64 lines of 64 bytes, then the version with no newline: 4,111 bytes, which `cat` writes in one write.
  writeFileSync(output, `${`${"x".repeat(63)}\n`.repeat(64)}codex-cli 9.8.7`);
  /** A login that writes its pid, starts a same-group holder, waits for `go`, then prints `output` and exits 0, or keeps running. */
  const login = (name: string, loops: boolean) => {
    const file = join(dir, name);
    const after = loops ? "while :; do sleep 0.05; done" : `cat "${output}"\nexit 0`;
    writeFileSync(file, `#!/bin/sh\nsh -c 'sleep 2; touch "${join(dir, `${name}.done`)}"' &\necho $$ > "${join(dir, `${name}.pid`)}"\nwhile [ ! -e "${join(dir, `${name}.go`)}" ]; do sleep 0.01; done\n${after}\n`, { mode: 0o700 });
    return file;
  };
  const finished = (name: string) => existsSync(join(dir, `${name}.done`));
  const pidOf = (name: string) => Number(readFileSync(join(dir, `${name}.pid`), "utf8"));
  const state = (name: string) => { try { return readFileSync(`/proc/${pidOf(name)}/stat`, "utf8").replace(/^.*\) /s, "").split(" ")[0] ?? "?"; } catch { return "gone"; } };
  /** A login has not exited while its /proc entry exists and its state is not Z; every other state is a live login. */
  const alive = (seen: string) => seen !== "Z" && seen !== "gone" && seen !== "never stopped";
  const sleeper = new Int32Array(new SharedArrayBuffer(4));
  /** Blocks the loop, waking every 5 ms, until `until` holds; after 5 s it throws with what `seen` reads. */
  const blockUntil = (until: () => boolean, seen: () => string, what: string) => {
    const deadline = Date.now() + 5_000;
    while (!until()) {
      if (Date.now() > deadline) throw new Error(`${what} not reached: ${seen()} after 5000 ms`);
      Atomics.wait(sleeper, 0, 0, 5);
    }
  };
  /** A socket pair the cell owns: a byte written to one end reaches the other end's read callback, an I/O callback. */
  const trigger = async (onByte: () => void) => {
    const server = createServer();
    const path = join(dir, `t${Math.random().toString(36).slice(2, 8)}.sock`);
    await new Promise<void>(resolve => server.listen(path, resolve));
    const accepted = once(server, "connection") as Promise<[Socket]>;
    const write = createConnection(path);
    await once(write, "connect");
    const [read] = await accepted;
    read.once("data", onByte);
    return { send: () => write.write("x"), close: () => { write.destroy(); read.destroy(); server.close(); } };
  };
  /** One run, stopped from inside one blocked setImmediate: `stop` is "cancel" (an I/O callback after the block) or "limit". */
  const drive = async (name: string, loops: boolean, stop: "cancel" | "limit") => {
    const abort = new AbortController();
    let lines = 0;
    const limitMs = stop === "limit" ? 300 : 60_000;
    const started = Date.now();
    const ran = runChild(login(name, loops), [], { env, timeoutMs: limitMs, signal: abort.signal, emit: () => { lines++; } });
    await waitFor(() => existsSync(join(dir, `${name}.pid`)), `${name}'s pid`);
    // What each field reads at the stop: D1's in the trigger's read callback just before its abort, D2's at the end of the
    // blocking callback, the last moment before its timer.
    let atStop: { state: string; overdue: boolean; linesBeforeStop: number } | undefined;
    const read = () => ({ state: state(name), overdue: Date.now() >= started + limitMs, linesBeforeStop: lines });
    const gate = stop === "cancel" ? await trigger(() => { atStop = read(); abort.abort(); }) : undefined;
    await new Promise<void>((resolve, reject) => setImmediate(() => {
      try {
        gate?.send();
        if (!loops) writeFileSync(join(dir, `${name}.go`), "");
        if (loops) blockUntil(() => alive(state(name)), () => `state ${state(name)}`, `${name} alive`);
        else blockUntil(() => state(name) === "Z", () => `state ${state(name)}`, `${name} zombie`);
        if (stop === "limit") {
          blockUntil(() => Date.now() >= started + limitMs + 50, () => `${Date.now() - started} ms`, `${name} limit overdue`);
          atStop = read();
        }
        resolve();
      } catch (error) { reject(error); }
    }));
    const result = await ran;
    gate?.close();
    const seen = atStop ?? { state: "never stopped", overdue: false, linesBeforeStop: -1 };
    return { result, seen: { ...seen, zombie: seen.state === "Z", alive: alive(seen.state) }, versionInTail: result.tail.at(-1) === "codex-cli 9.8.7" };
  };
  for (const stop of ["cancel", "limit"] as const) {
    const label = stop === "cancel" ? "D1" : "D2";
    const own = await drive(label, false, stop);
    const control = await drive(`${label}c`, true, stop);
    await delay(3_000);
    const fields = stop === "cancel"
      ? `stop_before_exit_seen_cancel code=${own.result.code} cancelled=${own.result.cancelled ? 1 : 0} timed_out=${own.result.timedOut ? 1 : 0} zombie_at_stop=${own.seen.zombie ? 1 : 0} version_in_tail=${own.versionInTail ? 1 : 0} holder_finished=${finished(label) ? 1 : 0} control_alive_at_stop=${control.seen.alive ? 1 : 0} control_cancelled=${control.result.cancelled ? 1 : 0} control_holder_finished=${finished(`${label}c`) ? 1 : 0}`
      : `stop_before_exit_seen_limit code=${own.result.code} timed_out=${own.result.timedOut ? 1 : 0} zombie_at_stop=${own.seen.zombie ? 1 : 0} limit_overdue_at_stop=${own.seen.overdue ? 1 : 0} lines_before_stop=${own.seen.linesBeforeStop} version_in_tail=${own.versionInTail ? 1 : 0} holder_finished=${finished(label) ? 1 : 0} control_alive_at_stop=${control.seen.alive ? 1 : 0} control_timed_out=${control.result.timedOut ? 1 : 0} control_holder_finished=${finished(`${label}c`) ? 1 : 0}`;
    console.log(`  COUNT ${fields}`);
    // Cotal has not seen the exit at either stop, so each kills the group: the holder never finishes.
    const ownOk = own.result.code === 0 && !own.result.cancelled && own.seen.zombie && own.versionInTail && !finished(label)
      && (stop === "cancel" ? !own.result.timedOut : own.result.timedOut && own.seen.overdue && own.seen.linesBeforeStop === 0);
    const controlOk = control.seen.alive && !finished(`${label}c`) && (stop === "cancel" ? control.result.cancelled === true : control.result.timedOut);
    check(ownOk && controlOk, `${label}: ${fields} (login state at the stop: ${own.seen.state}; control: ${control.seen.state})`);
  }
  rmSync(dir, { recursive: true, force: true });
}

/** R1 to R6 in the header: a stop's cause is fixed when it comes; the run settles when the output closes, or one second after
 *  both the stop and the child's exit, and leaves the output open. */
async function stopDecidedWhenItComes() {
  const dir = mkdtempSync(join(root, "r1-"));
  const setsid = ["/usr/bin/setsid", "/bin/setsid"].find(existsSync);
  if (!setsid) {
    console.log("  NOT REACHED R6: no setsid at /usr/bin/setsid or /bin/setsid, so no holder could run in its own session");
    throw new Error("R6 not reached: setsid is missing");
  }
  const env = { PATH: process.env.PATH ?? "/usr/bin:/bin" };
  const file = (name: string) => join(dir, name);
  const finished = (name: string) => existsSync(file(`${name}.done`));
  /** A login that runs `before`, starts `holder` in the background, writes its pid, then runs `after`. */
  const login = (name: string, holder: string, after: string, before = "") => {
    writeFileSync(file(name), `#!/bin/sh\n${before}${holder} &\necho $$ > "${file(`${name}.pid`)}"\n${after}\n`, { mode: 0o700 });
    return file(name);
  };
  const groupHolder = (name: string) => `sh -c 'sleep 2; touch "${file(`${name}.done`)}"'`;
  const loops = "while :; do sleep 0.05; done";
  const reaped = (name: string) => {
    try { process.kill(Number(readFileSync(file(`${name}.pid`), "utf8")), 0); return false; }
    catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
  };
  // R1: a stop before the exit is seen kills the group and is reported; the control's exit comes first.
  {
    const own = await runChild(login("r1", groupHolder("r1"), loops), [], { env, timeoutMs: 300 });
    const control = await runChild(login("r1c", groupHolder("r1c"), "exit 0"), [], { env, timeoutMs: 300 });
    await delay(3_000);
    const fields = `stop_before_exit_kills timed_out=${own.timedOut ? 1 : 0} code=${own.code} holder_finished=${finished("r1") ? 1 : 0} control_timed_out=${control.timedOut ? 1 : 0} control_code=${control.code} control_holder_finished=${finished("r1c") ? 1 : 0}`;
    console.log(`  COUNT ${fields}`);
    check(own.timedOut && own.code === null && !finished("r1") && !control.timedOut && control.code === 0 && finished("r1c"), `R1: ${fields}`);
  }
  // R2: the exit seen before the stop: no signal, and the child's own code.
  {
    const abort = new AbortController();
    const ran = runChild(login("r2", groupHolder("r2"), "exit 3"), [], { env, timeoutMs: 60_000, signal: abort.signal });
    await waitFor(() => existsSync(file("r2.pid")) && reaped("r2"), "R2's login to be reaped");
    abort.abort();
    const own = await ran;
    const early = new AbortController();
    const second = runChild(login("r2c", groupHolder("r2c"), loops), [], { env, timeoutMs: 60_000, signal: early.signal });
    await delay(100);
    early.abort();
    const control = await second;
    await delay(3_000);
    const fields = `exit_seen_before_stop code=${own.code} cancelled=${own.cancelled ? 1 : 0} timed_out=${own.timedOut ? 1 : 0} holder_finished=${finished("r2") ? 1 : 0} control_cancelled=${control.cancelled ? 1 : 0} control_holder_finished=${finished("r2c") ? 1 : 0}`;
    console.log(`  COUNT ${fields}`);
    check(own.code === 3 && !own.cancelled && !own.timedOut && finished("r2") && control.cancelled === true && !finished("r2c"), `R2: ${fields}`);
  }
  // R3: a signal already aborted when run() starts starts nothing.
  {
    const aborted = new AbortController();
    aborted.abort();
    const own = await runChild(login("r3", groupHolder("r3"), loops, "echo started\n"), [], { env, timeoutMs: 60_000, signal: aborted.signal });
    const control = await runChild(login("r3c", groupHolder("r3c"), loops, "echo started\n"), [], { env, timeoutMs: 300, signal: new AbortController().signal });
    const started = existsSync(file("r3.pid")), controlStarted = existsSync(file("r3c.pid"));
    const fields = `already_aborted_cancels cancelled=${own.cancelled ? 1 : 0} code=${own.code} started=${started ? 1 : 0} lines=${own.tail.length} control_cancelled=${control.cancelled ? 1 : 0} control_timed_out=${control.timedOut ? 1 : 0} control_started=${controlStarted ? 1 : 0}`;
    console.log(`  COUNT ${fields}`);
    check(own.cancelled === true && own.code === null && !started && own.tail.length === 0 && !control.cancelled && control.timedOut && controlStarted, `R3: ${fields}`);
  }
  // R4: a line written after the settle is neither in the tail nor emitted.
  {
    const emitted: string[] = [];
    const go = file("r4.go");
    const holder = `sh -c 'while [ ! -e "${go}" ]; do sleep 0.01; done; echo late line; touch "${file("r4.done")}"'`;
    const own = await runChild(login("r4", holder, "exit 0"), [], { env, timeoutMs: 300, emit: line => { emitted.push(line); } });
    writeFileSync(go, "");
    await waitFor(() => finished("r4"), "R4's holder");
    await delay(500);
    const controlEmitted: string[] = [];
    const control = await runChild(login("r4c", "sh -c 'echo early line'", "sleep 0.2; exit 0"), [], { env, timeoutMs: 5_000, emit: line => { controlEmitted.push(line); } });
    const fields = `late_line_dropped late_in_tail=${own.tail.includes("late line") ? 1 : 0} late_emitted=${emitted.includes("late line") ? 1 : 0} holder_finished=${finished("r4") ? 1 : 0} control_early_in_tail=${control.tail.includes("early line") ? 1 : 0} control_early_emitted=${controlEmitted.includes("early line") ? 1 : 0}`;
    console.log(`  COUNT ${fields}`);
    check(!own.tail.includes("late line") && !emitted.includes("late line") && finished("r4") && control.tail.includes("early line") && controlEmitted.includes("early line"), `R4: ${fields}`);
  }
  // R5: a holder that writes after the settle keeps running and finishes.
  {
    const writer = (name: string) => {
      const go = file(`${name}.go`), status = file(`${name}.status`);
      return { go, status, holder: `sh -c 'trap "echo \\$? > \\"${status}\\"" EXIT; while [ ! -e "${go}" ]; do sleep 0.01; done; i=0; while [ $i -lt 20 ]; do echo line$i; sleep 0.1; i=$((i+1)); done; touch "${file(`${name}.done`)}"'` };
    };
    const w = writer("r5");
    await runChild(login("r5", w.holder, "exit 0"), [], { env, timeoutMs: 300 });
    writeFileSync(w.go, "");
    await delay(3_000);
    const status = existsSync(w.status) ? readFileSync(w.status, "utf8").trim() : "none";
    const c = writer("r5c");
    writeFileSync(c.go, "");
    await runChild(login("r5c", c.holder, loops), [], { env, timeoutMs: 300 });
    await delay(3_000);
    const controlStatus = existsSync(c.status) ? readFileSync(c.status, "utf8").trim() : "none";
    const fields = `writer_survives_settle holder_finished=${finished("r5") ? 1 : 0} holder_status=${status} control_holder_finished=${finished("r5c") ? 1 : 0} control_holder_status=${controlStatus}`;
    console.log(`  COUNT ${fields}`);
    check(finished("r5") && status === "0" && !finished("r5c") && controlStatus === "none", `R5: ${fields}`);
  }
  // R6: the kill path settles before a session holder exits; with no stop, the run settles after it. The holder's state is
  // read in the run's own settle callback, through a file its EXIT trap writes before its exit closes the output.
  {
    const atSettle = async (name: string, holderSleep: number, after: string, timeoutMs: number) => {
      const exited = file(`${name}.exited`);
      const started = Date.now();
      let settledMs = -1;
      let holderExitedAtSettle = false;
      const result = await runChild(login(name, `${setsid} sh -c 'trap "touch \\"${exited}\\"" EXIT; sleep ${holderSleep}'`, after), [], { env, timeoutMs })
        .then(ran => { holderExitedAtSettle = existsSync(exited); settledMs = Date.now() - started; return ran; });
      return { result, holderExitedAtSettle, settledMs };
    };
    const own = await atSettle("r6", 5, loops, 300);
    const control = await atSettle("r6c", 1, "exit 0", 5_000);
    const fields = `kill_settles_before_holder holder_exited_at_settle=${own.holderExitedAtSettle ? 1 : 0} timed_out=${own.result.timedOut ? 1 : 0} code=${own.result.code} control_holder_exited_at_settle=${control.holderExitedAtSettle ? 1 : 0} control_code=${control.result.code}`;
    console.log(`  COUNT ${fields}`);
    console.log(`  note: R6 settle times, not predicted: run with the kill ${own.settledMs} ms, control ${control.settledMs} ms`);
    check(!own.holderExitedAtSettle && own.result.timedOut && own.result.code === null && control.holderExitedAtSettle && control.result.code === 0, `R6: ${fields}`);
  }
  // G1: with no holder, a kill settles on the output's close and keeps the last line; with a session holder, one second after
  // the exit, timed from the run's start, the holder still running.
  {
    const started = Date.now();
    const own = await runChild(login("g1", "true", "echo last line; sleep 0.2; exit 0"), [], { env, timeoutMs: 100 });
    const ownMs = Date.now() - started;
    const exited = file("g1c.exited");
    let settledAt = 0, holderRunningAtSettle = false;
    const controlStarted = Date.now();
    const control = await runChild(login("g1c", `${setsid} sh -c 'trap "touch \\"${exited}\\"" EXIT; sleep 5'`, "echo last line; sleep 0.2; exit 0"), [], { env, timeoutMs: 100 })
      .then(ran => { settledAt = Date.now(); holderRunningAtSettle = !existsSync(exited); return ran; });
    const afterStart = settledAt - controlStarted;
    const fields = `grace_only_when_held settled_under_grace=${ownMs < 1_000 ? 1 : 0} timed_out=${own.timedOut ? 1 : 0} code=${own.code} last_in_tail=${own.tail.includes("last line") ? 1 : 0} control_settled_after_grace=${afterStart >= 1_000 && afterStart < 2_500 ? 1 : 0} control_timed_out=${control.timedOut ? 1 : 0} control_holder_running_at_settle=${holderRunningAtSettle ? 1 : 0}`;
    console.log(`  COUNT ${fields}`);
    console.log(`  note: G1 times, not predicted: run with no holder ${ownMs} ms; control settled ${afterStart} ms after its run started`);
    check(ownMs < 1_000 && own.timedOut && own.code === null && own.tail.includes("last line") && afterStart >= 1_000 && afterStart < 2_500 && control.timedOut && holderRunningAtSettle, `G1: ${fields}`);
  }
  rmSync(dir, { recursive: true, force: true });
}

/** C11 in the header: a running service reads a version whose output is held past the read's limit after an exit 0. Read A
 *  has only the held harness; read B, the control, only the one still running at the limit. */
async function ownExitVersion() {
  const target = isolated("own-exit-version");
  recordService(target);
  const native = fakeSystemd(target);
  const bin = join(target.home, ".local", "bin");
  mkdirSync(bin, { recursive: true, mode: 0o700 });
  const setsid = ["/usr/bin/setsid", "/bin/setsid"].find(existsSync);
  if (!setsid) {
    console.log("  NOT REACHED C11: no setsid at /usr/bin/setsid or /bin/setsid, so no process could hold the version's output");
    throw new Error("C11 not reached: setsid is missing");
  }
  const heldDone = join(target.home, ".held-done");
  writeFileSync(join(bin, "claude"), `#!/bin/sh\ncase "$1" in\n  --version) ${setsid} sh -c 'sleep 20; touch "${heldDone}"' &\n    echo "9.8.7 (Claude Code)"; exit 0;;\n  *) exit 2;;\nesac\n`, { mode: 0o700 });
  const running = launchService(target);
  try {
    native.setState("active");
    await waitFor(() => running.status().catch(() => undefined), "the service endpoint");
    // Read A: the version read ends at its own 10 s limit, while the holder still holds Claude's output until 20 s in.
    const started = Date.now();
    const listed = resultOf(await request(target, { op: "agent-apps" }));
    const elapsed = Date.now() - started;
    const settledAtLimit = elapsed >= 10_000 && elapsed < 20_000 && !existsSync(heldDone);
    const version = ((listed.result?.apps ?? []) as App[]).find(app => app.name === "claude")?.version;
    // Read B: the control, with only a harness still running at the limit.
    rmSync(join(bin, "claude"));
    writeFileSync(join(bin, "codex"), `#!/bin/sh\ncase "$1" in\n  --version) echo "codex-cli 0.1.0"; sleep 30;;\n  *) exit 2;;\nesac\n`, { mode: 0o700 });
    const fresh = resultOf(await request(target, { op: "agent-apps" }));
    const control = ((fresh.result?.apps ?? []) as App[]).find(app => app.name === "codex")?.version;
    console.log(`  COUNT own_exit_version_held management=${listed.result?.management} version=${version ?? "none"} settled_at_limit=${settledAtLimit ? 1 : 0} control_version=${control ?? "none"}`);
    check(listed.ok && listed.result?.management === "service" && version === "9.8.7" && settledAtLimit && fresh.ok && control === undefined,
      `C11: ${JSON.stringify({ listed, elapsed, settledAtLimit, fresh })}`);
  } finally { await running.stop(); }
}

function statusHolder(setsid: string, marker: string): string {
  return `${setsid} sh -c 'printf "%s\\n" "$$" > "$1"; sleep 40' sh ${JSON.stringify(marker)} &`;
}

function liveStatusHolderPids(marker: string): number[] {
  if (!existsSync(marker)) return [];
  const session = Number(readFileSync(marker, "utf8").trim());
  assert(Number.isSafeInteger(session) && session > 1, "invalid status holder PID");
  const result = spawnSync("/usr/bin/ps", ["-s", String(session), "-o", "pid=,stat="], { encoding: "utf8" });
  if (result.status === 1 && !result.stdout.trim() && !result.stderr.trim()) return [];
  assert.equal(result.status, 0, "could not inspect status holder PIDs");
  return result.stdout.trim().split("\n").map(line => line.trim().split(/\s+/))
    .filter(([, state]) => !state!.startsWith("Z")).map(([pid]) => Number(pid));
}

async function stopStatusHolder(marker: string): Promise<number> {
  for (const pid of liveStatusHolderPids(marker)) {
    try { process.kill(pid, "SIGKILL"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
  }
  for (let attempt = 0; attempt < 20 && liveStatusHolderPids(marker).length; attempt++) await delay(50);
  return liveStatusHolderPids(marker).length;
}

async function timedStatusRead<T>(read: () => Promise<T>) {
  const start = performance.now();
  const value = await read();
  return { value, ms: performance.now() - start };
}

const atStatusGrace = (ms: number) => ms >= 15_950 && ms < 18_000;

async function heldInstalledVersion(setsid: string, running: boolean) {
  const dir = mkdtempSync(join(root, "held-installed-version-"));
  const marker = join(dir, "holder.pid");
  const before = running ? "" : "printf '9.8.7\\n'";
  const end = running ? "sleep 30" : "exit 0";
  const read = (name: string, setup: string) => {
    const file = join(dir, name);
    writeFileSync(file, `#!/bin/sh\n[ "$1" = --version ] || exit 2\n${before}\n${setup}\n${end}\n`, { mode: 0o700 });
    return timedStatusRead(() => installedVersion("codex", file, sys));
  };
  let held, control, left;
  try {
    [held, control] = await Promise.all([read("held", statusHolder(setsid, marker)), read("control", "")]);
    assert(liveStatusHolderPids(marker).length, "version holder did not survive until the read returned");
  } finally { left = await stopStatusHolder(marker); }
  const controlOnTime = running ? control.ms >= 14_950 && control.ms < 15_750 : control.ms < 1_000;
  const fields = `status_version_${running ? "running" : "exit"}_held version=${held.value ?? "none"} at_grace=${Number(atStatusGrace(held.ms))} control_version=${control.value ?? "none"} ${running ? "control_at_limit" : "control_prompt"}=${Number(controlOnTime)} holder_left=${left}`;
  console.log(`  COUNT ${fields}`);
  const expected = running ? undefined : "9.8.7";
  check(held.value === expected && atStatusGrace(held.ms) && control.value === expected && controlOnTime && left === 0,
    `${fields}; held ${Math.round(held.ms)} ms, control ${Math.round(control.ms)} ms`);
}

async function heldServiceStatus(setsid: string) {
  const target = isolated("held-service-status");
  recordService(target);
  const native = fakeSystemd(target);
  const marker = join(target.dir, "holder.pid");
  const stamp = join(target.dir, "status-start.ms");
  const bin = join(target.home, ".local", "bin");
  mkdirSync(bin, { recursive: true, mode: 0o700 });
  writeFileSync(join(bin, "codex"), `#!/bin/sh
case "$1 $2" in
  "--version ") echo "codex-cli 9.8.7";;
  "login status") /usr/bin/date +%s%3N > ${JSON.stringify(stamp)}
    if [ ! -f ${JSON.stringify(marker)} ]; then
    ${statusHolder(setsid, marker)}
    fi; exit 0;;
  "login ") exit 0;;
  *) exit 2;;
esac
`, { mode: 0o700 });
  const running = launchService(target);
  const list = async () => {
    rmSync(stamp, { force: true });
    const value = resultOf(await request(target, { op: "agent-apps" }));
    const returnedAt = Date.now();
    return { value, ms: returnedAt - Number(readFileSync(stamp, "utf8").trim()) };
  };
  const row = (frame: Frame) => (frame.result?.apps as App[] | undefined)?.find(app => app.name === "codex")?.state;
  let held, control, change, left;
  try {
    native.setState("active");
    await waitFor(() => running.status().catch(() => undefined), "the service endpoint");
    held = await list();
    assert(liveStatusHolderPids(marker).length, "status holder did not survive until the list returned");
    control = await list();
    change = resultOf(await request(target, { op: "agent-app-sign-in", name: "codex" }));
    assert(liveStatusHolderPids(marker).length, "status holder did not survive until the change returned");
  } finally {
    try { left = await stopStatusHolder(marker); }
    finally { await running.stop(); }
  }
  const heldOnTime = held.ms >= 15_000 && held.ms < 18_000;
  const controlOnTime = control.ms >= 0 && control.ms < 3_000;
  const fields = `status_service_held management=${held.value.result?.management} state=${row(held.value)} at_grace=${Number(heldOnTime)} control_state=${row(control.value)} control_prompt=${Number(controlOnTime)} change_ok=${Number(change.ok === true)} holder_left=${left}`;
  console.log(`  COUNT ${fields}`);
  check(held.value.ok && held.value.result?.management === "service" && row(held.value) === "signed-in" && heldOnTime
    && control.value.ok && control.value.result?.management === "service" && row(control.value) === "signed-in" && controlOnTime
    && change.ok && left === 0, `${fields}; held ${Math.round(held.ms)} ms, control ${Math.round(control.ms)} ms, change ${change.error?.code ?? "ok"}`);
}

async function heldSignedOutStatus(setsid: string) {
  const dir = mkdtempSync(join(root, "held-signed-out-status-"));
  const marker = join(dir, "holder.pid");
  const read = (name: string, setup: string) => {
    const file = join(dir, name);
    writeFileSync(file, `#!/bin/sh\n[ "$1 $2" = 'login status' ] || exit 2\nprintf 'Not logged in\\n' >&2\n${setup}\nexit 1\n`, { mode: 0o700 });
    return timedStatusRead(() => statusReading(["codex", "login", "status"], file, sys));
  };
  let held, control, left;
  try {
    [held, control] = await Promise.all([read("held", statusHolder(setsid, marker)), read("control", "")]);
    assert(liveStatusHolderPids(marker).length, "signed-out status holder did not survive until the read returned");
  } finally { left = await stopStatusHolder(marker); }
  const atGrace = atStatusGrace(held.ms);
  const controlPrompt = control.ms < 1_000;
  const fields = `status_signed_out_held reading=${held.value.reading} at_grace=${Number(atGrace)} control_reading=${control.value.reading} control_prompt=${Number(controlPrompt)} holder_left=${left}`;
  console.log(`  COUNT ${fields}`);
  check(held.value.reading === "out" && atGrace && control.value.reading === "out" && controlPrompt && left === 0,
    `${fields}; held ${Math.round(held.ms)} ms, control ${Math.round(control.ms)} ms`);
}

async function heldStatusCells() {
  const setsid = ["/usr/bin/setsid", "/bin/setsid"].find(existsSync);
  assert(setsid, "S1–S4 require setsid");
  const results = await Promise.allSettled([heldInstalledVersion(setsid, false), heldInstalledVersion(setsid, true), heldServiceStatus(setsid), heldSignedOutStatus(setsid)]);
  for (const result of results) if (result.status === "rejected") throw result.reason;
}

/** Cancelling a waiting sign-in through a running service: C1, C2, C5, C6 and C7 in the header. */
async function signInCancelCells() {
  const target = isolated("sign-in-cancel");
  recordService(target);
  const native = fakeSystemd(target);
  const codex = join(target.home, ".local", "bin", "codex");
  mkdirSync(join(target.home, ".local", "bin"), { recursive: true, mode: 0o700 });
  writeFileSync(codex, HELD_CODEX, { mode: 0o700 });
  const running = launchService(target);
  try {
    native.setState("active");
    await waitFor(() => running.status().catch(() => undefined), "the service endpoint");
    const paths = daemonPaths(target.env, target.env.COTAL_HOME);
    // C1: A through the service, B a held stand-in this cell starts itself in another HOME.
    {
      const other = isolated("sign-in-cancel-b");
      writeFileSync(join(other.home, ".next-login"), "b");
      const b = spawn(codex, ["login"], { env: other.env, stdio: "ignore" });
      const bPid = await waitFor(() => existsSync(join(other.home, ".pid-b")) ? Number(readFileSync(join(other.home, ".pid-b"), "utf8")) : undefined, "B's login");
      const a = heldSignIn(target, "c1");
      const { pid, attempt } = await a.started();
      const reply = await cancelSignIn(target, attempt);
      const end = resultOf(await a.frames);
      const aLeft = loginAlive(target.home, pid) ? 1 : 0;
      const lockFree = await withAppChange(paths, "codex", async () => true).catch(() => false);
      const bAlive = loginAlive(other.home, bPid) ? 1 : 0;
      b.kill("SIGKILL");
      console.log(`  COUNT sign_in_cancel_only reply=${reply.result?.outcome} attempt_matches=${reply.result?.attempt === attempt ? 1 : 0} a_left=${aLeft} sign_in_reply=${end.error?.code}:${nativeCode(end)} lock_free=${lockFree ? 1 : 0} b_alive=${bAlive}`);
      check(reply.ok && reply.result?.outcome === "cancelled" && reply.result.attempt === attempt && aLeft === 0 && end.error?.code === "USAGE_INVALID"
        && nativeCode(end) === "CANCELLED" && lockFree && bAlive === 1, `C1: ${JSON.stringify({ reply, end })}`);
    }
    // C1b: the app's own stop line, which carries no attempt, ends a sign-in the service runs.
    {
      const a = heldSignIn(target, "c1b");
      const { pid } = await a.started();
      a.stop();
      const end = resultOf(await a.frames);
      await waitFor(() => !loginAlive(target.home, pid), "the stopped login to end");
      const lockFree = await withAppChange(paths, "codex", async () => true).catch(() => false);
      console.log(`  COUNT sign_in_stop_line sign_in_reply=${end.error?.code}:${nativeCode(end)} lock_free=${lockFree ? 1 : 0} a_left=0`);
      check(end.error?.code === "USAGE_INVALID" && nativeCode(end) === "CANCELLED" && lockFree, `C1b: ${JSON.stringify(end)}`);
    }
    // C2: attempt 1 cancelled, then attempt 2. One second after attempt 1's release is written, the signed-in mark is absent.
    {
      const first = heldSignIn(target, "c2a");
      const one = await first.started();
      check((await cancelSignIn(target, one.attempt)).result?.outcome === "cancelled", "C2: attempt 1 was cancelled");
      await first.frames;
      const second = heldSignIn(target, "c2b");
      await second.started();
      first.release();
      await delay(1000);
      const lateWrote = existsSync(join(target.home, ".signed-in")) ? 1 : 0;
      const retrySettled = second.settled() ? 1 : 0;
      second.release();
      await second.frames;
      const controlSettled = second.settled() ? 1 : 0;
      console.log(`  COUNT sign_in_late_after_cancel retry_settled=${retrySettled} late_wrote=${lateWrote} control_retry_settled=${controlSettled}`);
      check(retrySettled === 0 && lateWrote === 0 && controlSettled === 1, `C2: ${JSON.stringify({ retrySettled, lateWrote, controlSettled })}`);
      rmSync(join(target.home, ".signed-in"), { force: true });
    }
    // C5: attempt 1 cancelled, attempt 2 running. After a second cancel naming attempt 1, attempt 2's login is alive; after one
    // naming attempt 2, it is gone.
    {
      const first = heldSignIn(target, "c5a");
      const one = await first.started();
      check((await cancelSignIn(target, one.attempt)).result?.outcome === "cancelled", "C5: attempt 1 was cancelled");
      await first.frames;
      const second = heldSignIn(target, "c5b");
      const two = await second.started();
      const late = await cancelSignIn(target, one.attempt);
      const retryAlive = loginAlive(target.home, two.pid) ? 1 : 0;
      const control = await cancelSignIn(target, two.attempt);
      await second.frames;
      const controlLeft = loginAlive(target.home, two.pid) ? 1 : 0;
      console.log(`  COUNT sign_in_cancel_names_attempt late_reply=${late.result?.outcome} late_attempt=${late.result?.attempt === one.attempt ? 1 : 0} retry_alive=${retryAlive} control_reply=${control.result?.outcome} control_left=${controlLeft}`);
      check(late.result?.outcome === "cancelled" && late.result.attempt === one.attempt && retryAlive === 1 && control.result?.outcome === "cancelled"
        && control.result.attempt === two.attempt && controlLeft === 0, `C5: ${JSON.stringify({ late, control })}`);
    }
    // C6: a sign-in that ends on its own answers completed; the control cancels a fresh held attempt.
    {
      const own = heldSignIn(target, "c6a");
      const { attempt } = await own.started();
      own.release();
      const row = (resultOf(await own.frames).result?.app as App | undefined)?.state;
      const reply = await cancelSignIn(target, attempt);
      rmSync(join(target.home, ".signed-in"), { force: true });
      const fresh = heldSignIn(target, "c6b");
      const held = await fresh.started();
      const control = await cancelSignIn(target, held.attempt);
      await fresh.frames;
      const controlLeft = loginAlive(target.home, held.pid) ? 1 : 0;
      console.log(`  COUNT sign_in_cancel_completed reply=${reply.result?.outcome} attempt_matches=${reply.result?.attempt === attempt ? 1 : 0} row=${row} control_reply=${control.result?.outcome} control_left=${controlLeft}`);
      check(reply.result?.outcome === "completed" && reply.result.attempt === attempt && row === "signed-in" && control.result?.outcome === "cancelled" && controlLeft === 0,
        `C6: ${JSON.stringify({ reply, row, control })}`);
    }
    // C7: a cancel naming a fixed well-formed attempt this cell never received.
    {
      const held = heldSignIn(target, "c7");
      const { pid, attempt } = await held.started();
      const never = "AAAAAAAAAAAAAAAAAAAAAA";
      const reply = await cancelSignIn(target, never);
      const heldAlive = loginAlive(target.home, pid) ? 1 : 0;
      const control = await cancelSignIn(target, attempt);
      await held.frames;
      const controlLeft = loginAlive(target.home, pid) ? 1 : 0;
      console.log(`  COUNT sign_in_cancel_not_found reply=${reply.result?.outcome} attempt_matches=${reply.result?.attempt === never ? 1 : 0} held_alive=${heldAlive} control_reply=${control.result?.outcome} control_left=${controlLeft}`);
      check(reply.result?.outcome === "not-found" && reply.result.attempt === never && heldAlive === 1 && control.result?.outcome === "cancelled" && controlLeft === 0,
        `C7: ${JSON.stringify({ reply, control })}`);
    }
  } finally { await running.stop(); }
}

/** T1, T2 and T3 in the header: a sign-in nobody finishes, through the shipped service with only its time limit shortened. */
async function signInTimeLimitCells() {
  const target = isolated("sign-in-limit");
  recordService(target);
  const native = fakeSystemd(target);
  mkdirSync(join(target.home, ".local", "bin"), { recursive: true, mode: 0o700 });
  writeFileSync(join(target.home, ".local", "bin", "claude"), HELD_CLAUDE, { mode: 0o700 });
  const clock = join(target.dir, "short-limit.mjs");
  writeFileSync(clock, `const timers = globalThis.setTimeout;\nglobalThis.setTimeout = Object.assign((run, ms, ...rest) => timers(run, ms === ${AGENT_APP_SIGN_IN_TIMEOUT_MS} ? 5000 : ms, ...rest), timers);\n`, { mode: 0o600 });
  const running = launchService(target, target.env.PATH, { NODE_OPTIONS: `--import=${pathToFileURL(clock).href}` });
  const say = (cell: string, frames: Frame[]) => {
    const end = resultOf(frames);
    const page = progressOf(frames, "claude").includes(CLAUDE_SHORT_LINK) ? 1 : 0;
    const reply = end.ok ? (end.result!.app as App).state : `${end.error?.code}:${nativeCode(end)}`;
    console.log(`  COUNT ${cell} page_offered=${page} reply=${reply} says=${JSON.stringify(end.error?.message)}`);
    return { page, reply, message: end.error?.message };
  };
  try {
    native.setState("active");
    await waitFor(() => running.status().catch(() => undefined), "the service endpoint");
    const left = heldSignIn(target, "t1", "claude");
    const { pid } = await left.started();
    const unfinished = say("sign_in_unfinished", await left.frames);
    check(unfinished.page === 1 && unfinished.reply === "OPERATION_FAILED:TIMED_OUT" && unfinished.message === "The sign-in wasn’t finished within 10 minutes, so Cotal stopped it."
      && !loginAlive(target.home, pid), `T1: ${JSON.stringify(unfinished)}`);
    const failing = heldSignIn(target, "t2", "claude");
    await failing.started();
    writeFileSync(join(target.home, ".fail-t2"), "");
    const failed = say("sign_in_failed_itself", await failing.frames);
    check(failed.reply === "OPERATION_FAILED:undefined" && failed.message === "The agent app operation could not finish.", `T2: ${JSON.stringify(failed)}`);
    const finishing = heldSignIn(target, "t3", "claude");
    await finishing.started();
    finishing.release();
    const finished = say("sign_in_finished", await finishing.frames);
    check(finished.page === 1 && finished.reply === "signed-in", `T3: ${JSON.stringify(finished)}`);
  } finally { await running.stop(); }
}

async function ownedInstall() {
  const target = isolated("owned-install");
  const service = recordService(target);
  installer(target, "claude.ai", "claude", claudeStub);
  const native = fakeSystemd(target);
  let running = launchService(target);
  try {
    native.setState("active");
    const initial = await waitFor(() => running.status().catch(() => undefined), "owned daemon endpoint");
    assert.ok(initial.ok);
    const frames = await request(target, { op: "agent-app-install", name: "claude" });
    check(resultOf(frames).ok, `Claude installed beside the owned daemon: ${JSON.stringify(frames)}`);
    check(progressOf(frames, "claude")[0] === "Downloading the Claude Code installer from claude.ai", `the installer emitted download progress: ${JSON.stringify(frames)}`);
    check(progressOf(frames, "claude").includes("progress 50%"), "the app gets the installer's own progress with a running service too");
    check(readFileSync(target.env.CURL_CALLS!, "utf8").trim().split("\n").length === 1, "one installer download beside the owned daemon");
    check(resultOf(frames).result?.serviceRefresh === undefined, "nothing is said about the service, since nothing has to happen to it");
    const checked = await request(target, { op: "agent-apps" });
    check(appsOf(checked).some(app => app.name === "claude" && app.version === "9.8.7") && resultOf(checked).result?.serviceRefresh === undefined, "Check again sees the installed Claude through the daemon that was running");
    // A window from before an update asks this way until it is opened again, and waits for the word.
    const older = await request(target, { op: "agent-apps", refresh: true });
    check(appsOf(older).some(app => app.name === "claude" && app.version === "9.8.7"), "an older window's Check again sees it as well");
    assert.deepEqual(resultOf(older).result?.serviceRefresh, { state: "refreshed" }, JSON.stringify(older)); checks++;
    const now = await running.status();
    check(native.actions().length === 0 && now.ok && now.result.pid === initial.result.pid && now.result.startedAt === initial.result.startedAt
      && readFileSync(service.unitPath, "utf8") === service.unit && readFileSync(service.receiptFile, "utf8") === service.receipt,
      `none of them changes the service: its process, start time, unit and receipt stay: ${JSON.stringify({ actions: native.actions(), now })}`);
    // Repair may restart it, so that its own search path has the app's folder too.
    const repaired = await replaceForPickup(pickUp(target), target, service, native, () => running.stop(), next => { running = next; });
    assert.deepEqual(resultOf(repaired).result?.serviceRefresh, { state: "refreshed" }, JSON.stringify({ repaired, actions: native.actions() })); checks++;
    assert.deepEqual(native.actions(), ["daemon-reload", "stop", "start"]); checks++;
    const current = await running.status();
    check(current.ok && current.result.pid !== initial.result.pid, "the replacement daemon owns the service endpoint");
    assert.deepEqual(resultOf(await pickUp(target)).result?.serviceRefresh, { state: "refreshed" }); checks++;
    check(native.actions().length === 3 && native.state() === "active", "a second Repair does not restart a service that already picked up Claude");
  } finally { await running.stop(); }
}

async function replaceForPickup(
  pending: Promise<Frame[]>, target: Isolated, service: ReturnType<typeof recordService>, native: ReturnType<typeof fakeSystemd>,
  stop: () => Promise<void>, replace: (next: ReturnType<typeof launchService>) => void,
) {
  const polling = new AbortController();
  const started = await Promise.race([
    pending.then(frames => ({ frames })),
    waitFor(() => native.actions().includes("stop") || undefined, "native pickup stop", polling.signal).then(() => ({})),
  ]).finally(() => polling.abort());
  if ("frames" in started) return started.frames;
  await stop();
  native.setState("inactive");
  await waitFor(() => native.actions().includes("start") || undefined, "native pickup start");
  native.setState("activating");
  const unit = readFileSync(service.unitPath, "utf8");
  const receipt = JSON.parse(readFileSync(service.receiptFile, "utf8"));
  assert.equal(receipt.unitSha256, createHash("sha256").update(unit).digest("hex"));
  const servicePath = /^Environment=PATH="([^"]+)"$/m.exec(unit)?.[1];
  assert.ok(servicePath?.split(":").includes(join(target.home, ".local", "bin")), "the rewritten unit gives the replacement daemon Claude's directory");
  replace(launchService(target, servicePath));
  const frames = await pending;
  native.setState("active");
  return frames;
}

async function checkAgainAfterSeat() {
  const target = isolated("deferred-pickup");
  const service = recordService(target);
  const native = fakeSystemd(target);
  const { paths } = service;
  installer(target, "claude.ai", "claude", claudeStub);
  const bin = join(target.home, ".local", "bin");
  mkdirSync(paths.dir!, { recursive: true, mode: 0o700 });
  const lifetime = holdLifetime(paths.lock);
  const seat = spawn(join(sys, "sleep"), ["60"], { env: target.env, stdio: "ignore" });
  const seatExited = once(seat, "exit");
  let seatRunning = true;
  void seatExited.then(() => { seatRunning = false; });
  const requests: string[] = [];
  const signIns: (() => void)[] = [];
  const own = (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;
  // How the service's agent hosts are: one that runs the seat, from before an update or not.
  let hosts: { space: string; pid?: number; managerVersion?: string }[] | undefined = [{ space: "acme", pid: process.pid }];
  const daemon = createServer(peer => {
    peer.setEncoding("utf8");
    let buffer = "";
    peer.on("data", (chunk: string) => {
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline === -1) return;
      const { id, v, op, refresh } = JSON.parse(buffer.slice(0, newline));
      buffer = buffer.slice(newline + 1);
      requests.push(op);
      if (op === "agent-app-sign-in") {
        signIns.push(() => { peer.write(`${JSON.stringify({ id, v, ok: true, result: { app: { name: "codex", title: "Codex", state: "signed-in" } } })}\n`); });
        return;
      }
      const result = op === "agent-apps" ? { apps: [], management: "service", serviceAppPickup: true,
        ...(refresh && existsSync(join(bin, "claude")) ? { serviceRefreshNeeded: true, serviceAppDirs: [bin] } : {}) }
        : { state: "ready", protocol: 1, version: own, pid: process.pid, startedAt: new Date().toISOString(), uptimeMs: 0, ...(hosts ? { managers: hosts } : {}) };
      const reply = op === "managers-prepare-restart" && seatRunning ? { ok: false, error: { code: "SEATS_ACTIVE", message: "hosted Manager holds 1 active seat" } } : { ok: true, result };
      peer.write(`${JSON.stringify({ id, v, ...reply })}\n`);
    });
  });
  await new Promise<void>(resolve => daemon.listen(paths.socket, resolve));
  chmodSync(paths.socket, 0o600);
  lifetime.publishing(generationOf(paths.socket));
  const stop = async () => { if (daemon.listening) { await new Promise<void>(resolve => daemon.close(() => resolve())); lifetime.release(); } };
  let running: ReturnType<typeof launchService> | undefined;
  try {
    native.setState("active");
    const untouched = () => seatRunning && native.actions().length === 0 && readFileSync(service.unitPath, "utf8") === service.unit && readFileSync(service.receiptFile, "utf8") === service.receipt;
    const installing = resultOf(await request(target, { op: "agent-app-install", name: "claude" }));
    check(installing.ok && installing.result?.serviceRefresh === undefined, `an install beside a running seat has nothing to wait for: ${JSON.stringify(installing)}`);
    check(resultOf(await request(target, { op: "agent-apps" })).result?.serviceRefresh === undefined, "nor has Check again");
    // An older window waits for this word. It is true only where every agent host that runs finds new apps itself.
    for (const [now, word] of [
      [[{ space: "acme", pid: process.pid }], { state: "refreshed" }],
      [[], { state: "refreshed" }],
      [[{ space: "acme", pid: process.pid, managerVersion: "0.207.0" }, { space: "beta", managerVersion: "0.100.0" }], { state: "refreshed" }],
      [[{ space: "acme", pid: process.pid }, { space: "beta", pid: process.pid, managerVersion: "0.206.9" }], { state: "pending", reason: "unconfirmed" }],
      [[{ space: "acme", pid: process.pid, managerVersion: "unknown" }], { state: "pending", reason: "unconfirmed" }],
      [undefined, { state: "pending", reason: "unconfirmed" }],
    ] as const) {
      hosts = now && [...now];
      const older = resultOf(await request(target, { op: "agent-apps", refresh: true }));
      assert.deepEqual(older.result?.serviceRefresh, word, `${JSON.stringify(now)}: ${JSON.stringify(older)}`); checks++;
    }
    check(untouched() && !requests.includes("managers-prepare-restart"), "none of them asks for a restart, and the unit, the receipt and the seat stay");
    // Repair may restart the service, and never under a running agent.
    assert.deepEqual(resultOf(await pickUp(target)).result?.serviceRefresh, { state: "pending", reason: "agents-running" }); checks++;
    check(requests.includes("managers-prepare-restart") && untouched(), "the active seat keeps the unit and service untouched");
    // That restart would end another app change the service runs.
    const asked = requests.length;
    await withAppChange(paths, "codex", async () => {
      assert.deepEqual(resultOf(await pickUp(target)).result?.serviceRefresh, { state: "pending", reason: "apps-changing" }); checks++;
    });
    check(!requests.slice(asked).includes("managers-prepare-restart") && native.actions().length === 0, "a pickup during another app change asks for no restart");
    // The service holds no lock for a sign-in until it has taken the request. A restart at that moment would end it all the same.
    const signIn = request(target, { op: "agent-app-sign-in", name: "codex" });
    await waitFor(() => signIns[0], "the sign-in at the service");
    const beforeLook = requests.length;
    const meanwhile = resultOf(await pickUp(target));
    signIns[0]!();
    const signedIn = resultOf(await signIn);
    check(JSON.stringify(meanwhile.result?.serviceRefresh) === JSON.stringify({ state: "pending", reason: "apps-changing" }) && !requests.slice(beforeLook).includes("managers-prepare-restart"),
      `a pickup during a sign-in that the service has not taken yet asks for no restart: ${JSON.stringify(meanwhile)}`);
    check(signedIn.ok, "that sign-in ends as the service says");
    // An app's name may end like anything that Cotal writes beside a name. Each app still has its own two locks, and a look for changes sees both.
    const during = async () => appChangeRunning(paths), longest = "a".repeat(64);
    const sideBySide = [appChangeRunning(paths), await withAppRequest(paths, "codex", during), await withAppChange(paths, "codex", during),
      await withAppRequest(paths, "codex", () => withAppChange(paths, "codex", during)), await withAppRequest(paths, "codex", () => withAppChange(paths, "codex-asked", during)),
      await withAppRequest(paths, longest, during), await withAppChange(paths, longest, during), appChangeRunning(paths)];
    check(JSON.stringify(sideBySide) === JSON.stringify([false, true, true, true, true, true, true, false]), `a request for one app holds no other app's lock: ${sideBySide.join()}`);
    for (const name of [`${longest}a`, "codex.asked"]) for (const take of [withAppChange, withAppRequest]) await assert.rejects(take(paths, name, during), /invalid agent app name/);
    seat.kill("SIGTERM");
    await seatExited;
    const frames = await replaceForPickup(pickUp(target), target, service, native, stop, next => { running = next; });
    assert.deepEqual(resultOf(frames).result?.serviceRefresh, { state: "refreshed" }, JSON.stringify(frames)); checks++;
    check(requests.filter(op => op === "managers-prepare-restart").length === 2, "both pickup attempts prove seat safety");
    const current = await running?.status();
    check(current?.ok && current.result.pid === running?.child.pid && native.state() === "active", "the fresh daemon, not the fixture, owns the active endpoint");
    check(readFileSync(target.env.CURL_CALLS!, "utf8").trim().split("\n").length === 1, "pickup runs without reinstalling Claude");
  } finally {
    seat.kill("SIGTERM");
    await seatExited;
    await stop();
    await running?.stop();
  }
}

/** Remove and Sign out go to a service that this version can answer for. In every other state they say which, and nothing is sent. */
async function serviceForRemoval() {
  const own = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version as string;
  const row = { name: "claude", title: "Claude Code", state: "signed-in", version: "1.0.0", update: true, remove: true };
  for (const [kind, version] of [["own", own], ["older", "0.240.0"], ["newer", "99.0.0"], ["foreground", own]] as const) {
    const target = isolated(`removal-${kind}`), native = fakeSystemd(target);
    const paths = kind === "foreground" ? daemonPaths(target.env, target.env.COTAL_HOME) : recordService(target).paths;
    for (const dir of [paths.state, paths.dir!]) mkdirSync(dir, { recursive: true, mode: 0o700 });
    const lifetime = holdLifetime(paths.lock), requests: string[] = [];
    const daemon = createServer(peer => {
      let buffer = "";
      peer.setEncoding("utf8").on("data", (chunk: string) => {
        buffer += chunk;
        const newline = buffer.indexOf("\n");
        if (newline === -1) return;
        const { id, v, op } = JSON.parse(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
        requests.push(op);
        const result = op === "agent-apps" ? { apps: [row], management: "service", serviceAppPickup: true }
          : op === "agent-app-update" ? { app: { ...row, version: "2.0.0" } } : op === "agent-app-remove" ? { app: { name: "claude", title: "Claude Code", state: "missing" } }
          : { state: "ready", protocol: 1, version, pid: process.pid, startedAt: new Date().toISOString(), uptimeMs: 0 };
        peer.write(`${JSON.stringify({ id, v, ok: true, result })}\n`);
      });
    });
    await new Promise<void>(resolve => daemon.listen(paths.socket, resolve));
    chmodSync(paths.socket, 0o600);
    lifetime.publishing(generationOf(paths.socket));
    try {
      if (kind !== "foreground") {
        native.setState("active");
        const listed = appsOf(await request(target, { op: "agent-apps" })) as (App & { update?: true; remove?: true })[];
        assert.deepEqual(listed.map(({ name, update, remove }) => [name, update, remove]), [["claude", true, kind === "own" ? true : undefined]], `the list of the ${kind} service`); checks++;
        const updated = resultOf(await request(target, { op: "agent-app-update", name: "claude" })), app = updated.result?.app as (App & { remove?: true }) | undefined;
        assert.deepEqual([app?.version, app?.remove], ["2.0.0", kind === "own" ? true : undefined], `an update through the ${kind} service: ${JSON.stringify(updated)}`); checks++;
      }
      const removed = resultOf(await request(target, { op: "agent-app-remove", name: "claude" }));
      if (kind === "own") check(removed.ok && requests.includes("agent-app-remove"), `the service of this version removes: ${JSON.stringify(removed)}`);
      else assert.deepEqual([removed.error?.code, removed.error?.native?.code, requests.includes("agent-app-remove")],
        ["LIFECYCLE_BLOCKED", { older: "APP_OLDER_SERVICE", newer: "APP_VERSION_CONFLICT", foreground: "APP_FOREGROUND" }[kind], false], `the ${kind} service is named and gets no removal: ${JSON.stringify(removed)}`), checks++;
      if (kind === "foreground") {
        target.env.COTAL_DESKTOP_MAIN_WINDOW = "1";
        const signedOut = resultOf(await request(target, { op: "agent-app-sign-out", name: "claude", stop: [] }));
        assert.deepEqual([signedOut.error?.code, signedOut.error?.native?.code, requests.includes("agent-app-sign-out")], ["LIFECYCLE_BLOCKED", "APP_FOREGROUND", false], JSON.stringify(signedOut)); checks++;
      }
    } finally {
      await new Promise<void>(resolve => { daemon.close(() => resolve()); });
      lifetime.release();
    }
  }
}

async function startupDuringInstall() {
  const target = isolated("startup-during-install");
  target.env.PATH += `:${join(target.home, ".local", "bin")}`;
  const service = recordService(target);
  const native = fakeSystemd(target);
  const release = join(target.home, ".installer-release");
  installer(target, "claude.ai", "claude", claudeStub, 0, `touch "$HOME/.installer-entered"\nwhile [ ! -e "$HOME/.installer-release" ]; do sleep 0.1; done`);
  const installing = request(target, { op: "agent-app-install", name: "claude" });
  let running: ReturnType<typeof launchService> | undefined;
  try {
    await waitFor(() => existsSync(join(target.home, ".installer-entered")), "held local installer");
    const start = spawnSync(node, [cli, "daemon", "start"], { env: smokeTelemetryEnv(target.env), cwd: target.dir, encoding: "utf8", timeout: 10_000 });
    check(start.status === 0 && native.actions().join() === "start", `CLI start submitted through fixture systemd during install: ${start.stderr}`);
    native.setState("activating");
    running = launchService(target);
    const started = await Promise.race([running.exited.then(exit => ({ exit })), waitFor(() => running!.status().catch(() => undefined), "native daemon during held installer")]);
    check(!("exit" in started) && started.ok, `native daemon must reach readiness during held installer: ${JSON.stringify(started)}`);
    native.setState("active");
    check(!existsSync(release) && native.state() === "active", "native activation completed before the installer was released");
    assert.ok(!("exit" in started) && started.ok);
    await running.stop();
    native.setState("activating");
    running = launchService(target);
    const recovered = await waitFor(() => running!.status().catch(() => undefined), "supervisor auto-recovery during held installer");
    native.setState("active");
    check(recovered.ok && recovered.result.pid !== started.result.pid && !existsSync(release), "automatic recovery reaches readiness while the original installer remains held");
    const duplicate = resultOf(await request(target, { op: "agent-app-install", name: "claude" }));
    check(!duplicate.ok && duplicate.error?.code === "LIFECYCLE_BLOCKED", "the recovered daemon does not admit a second installer");
    assert.deepEqual(native.actions(), ["start"], "automatic recovery does not add a CLI start or mutate registration"); checks++;
    check(readFileSync(service.unitPath, "utf8") === service.unit && readFileSync(service.receiptFile, "utf8") === service.receipt, "startup does not rewrite the unit or its receipt");
  } finally {
    writeFileSync(release, "");
    await installing;
    await running?.stop();
  }
  check(resultOf(await installing).ok, "the held installer completed once admitted");
}

function fixtureProcessAlive(pid: number, target: Isolated): boolean {
  try { return readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").includes(`HOME=${target.home}`); }
  catch { return false; }
}

async function bridgeDeathDuringInstall() {
  const target = isolated("bridge-crash");
  const entered = join(target.home, ".installer-pid");
  const release = join(target.home, ".installer-release");
  installer(target, "claude.ai", "claude", claudeStub, 0, `printf '%s\\n' "$$" > "$HOME/.installer-pid"\nwhile [ ! -e "$HOME/.installer-release" ]; do sleep 0.1; done`);
  let bridge: ReturnType<typeof spawn> | undefined;
  let pid: number | undefined;
  const install = request(target, { op: "agent-app-install", name: "claude" }, 120_000, child => { bridge = child; });
  try {
    pid = await waitFor(() => existsSync(entered) ? Number(readFileSync(entered, "utf8")) : undefined, "the installer PID");
    check(fixtureProcessAlive(pid, target), "the held installer is live before the bridge is killed");
    const refused = resultOf(await request(target, { op: "agent-app-install", name: "claude" }));
    check(!refused.ok && refused.error?.code === "LIFECYCLE_BLOCKED", "a second install cannot pass the held bridge gate");
    const exited = once(bridge!, "exit");
    bridge!.kill("SIGKILL");
    assert.deepEqual(await exited, [null, "SIGKILL"]);
    await withAppChange(daemonPaths(target.env, target.env.COTAL_HOME), "claude", async () => {
      check(!fixtureProcessAlive(bridge!.pid!, target), "the next gate holder acquired admission after the original bridge died");
    });
    // The fixture owns this PID. SIGKILL of a bridge cannot itself prove arbitrary makers exited.
    if (fixtureProcessAlive(pid, target)) process.kill(pid, "SIGTERM");
    await waitFor(() => !fixtureProcessAlive(pid!, target) || undefined, "the fixture installer to exit");
    check(!existsSync(join(target.home, ".local", "bin", "claude")), "the interrupted installer did not reach its writes");
    installer(target, "claude.ai", "claude", claudeStub);
    const retry = resultOf(await request(target, { op: "agent-app-install", name: "claude" }));
    check(retry.ok && (retry.result?.app as App).version === "9.8.7", "a new bridge can install after the gate is released");
  } finally {
    writeFileSync(release, "");
    await install;
    if (pid && fixtureProcessAlive(pid, target)) await waitFor(() => !fixtureProcessAlive(pid!, target) || undefined, "fixture installer cleanup");
  }
}

/** An install needs nothing from the background service. Whatever state the service is in, the app is installed. */
async function installsAnyway(target: Isolated, management: string) {
  const listed = resultOf(await request(target, { op: "agent-apps", refresh: true }));
  check(listed.ok && listed.result?.management === management, `${management} discovery: ${JSON.stringify(listed)}`);
  const installed = resultOf(await request(target, { op: "agent-app-install", name: "claude" }));
  check(installed.ok && (installed.result?.app as App | undefined)?.version === "9.8.7", `${management} does not stop an install: ${JSON.stringify(installed)}`);
  check(!listed.result?.serviceRefresh && !installed.result?.serviceRefresh, `nothing is said about a service that this copy doesn't run: ${JSON.stringify({ listed, installed })}`);
  return { listed, installed };
}

/** A computer without Cotal's folder, on which that folder appears while the list asks the system, as it does when somebody starts the
 *  service by hand. The folder alone is what the list goes by: it doesn't look for the service in it. */
async function startedByHand() {
  const target = isolated("by-hand"), paths = daemonPaths(target.env, target.env.COTAL_HOME);
  const slow = join(target.dir, "native-slow"), asked = join(target.dir, "native-asked"), systemctl = join(target.dir, "native", "systemctl");
  renameSync(systemctl, `${systemctl}.real`);
  writeFileSync(systemctl, `#!/bin/sh\ncase "$*" in *LoadState*) : > "${asked}"; while [ -e "${slow}" ]; do sleep 0.05; done ;; esac\nexec "$0.real" "$@"\n`, { mode: 0o700 });
  writeFileSync(slow, "");
  const listing = request(target, { op: "agent-apps" });
  await waitFor(() => existsSync(asked), "the list to ask the system about the service");
  check(!existsSync(paths.state), "the list makes no folder while it asks");
  mkdirSync(paths.state, { recursive: true, mode: 0o700 });
  const starting = holdLifetime(paths.lock);
  rmSync(slow);
  const listed = resultOf(await listing);
  starting.release();
  check(listed.ok && listed.result?.management === "checking", `where the service's folder appears meanwhile, the list doesn't say that there is no service: ${JSON.stringify(listed).slice(0, 300)}`);
  const after = resultOf(await request(target, { op: "agent-apps" }));
  check(after.ok && after.result?.management === "local", `the next look finds the folder without a service in it: ${JSON.stringify(after).slice(0, 300)}`);
}

async function foreignOwnerCells() {
  const target = isolated("other-copy");
  const root = join(target.dir, "other");
  const entry = join(root, "dist", "cotal.js");
  mkdirSync(join(root, "dist"), { recursive: true });
  writeFileSync(entry, "");
  const native = fakeSystemd(target);
  const service = recordService(target, entry);
  installer(target, "claude.ai", "claude", claudeStub);
  for (const kind of ["cli", "app"]) {
    if (kind === "app") writeFileSync(join(root, "desktop-runtime.json"), "{}");
    const listed = resultOf(await request(target, { op: "agent-apps", refresh: true }));
    check(listed.ok && listed.result?.management === "other-copy" && !listed.result.serviceRefresh, `foreign ${kind} inventory remains read-only: ${JSON.stringify(listed)}`);
    assert.deepEqual(listed.result?.serviceOwner, { kind }); checks++;
    const { installed } = await installsAnyway(target, "other-copy");
    assert.deepEqual(installed.result?.serviceOwner, { kind }); checks++;
    check(!JSON.stringify({ listed, installed }).includes(root), "foreign installation path is not public");
  }
  check(native.actions().length === 0, "installing an app never changes a foreign service");
  check(readFileSync(service.unitPath, "utf8") === service.unit && readFileSync(service.receiptFile, "utf8") === service.receipt, "foreign unit and receipt remain unchanged");
}

/** What a stand-in `codex login status` ends with, by the name in `.status-shape` under HOME. Each shape writes fixed synthetic bytes
 *  and ends one way, so a cell names what the reader must make of it. Fixture evidence, never the maker's own output. */
const STATUS_SHAPES: Record<string, string> = {
  bare: "printf 'Not logged in' >&2; exit 1",
  lf: "printf 'Not logged in\\n' >&2; exit 1",
  crlf: "printf 'Not logged in\\r\\n' >&2; exit 1",
  split: "printf 'Not logg' >&2; sleep 0.3; printf 'ed in\\n' >&2; exit 1",
  space: "printf 'Not logged in \\n' >&2; exit 1",
  extra: "printf 'Not logged in!' >&2; exit 1",
  second: "printf 'Not logged in\\nx\\n' >&2; exit 1",
  stdout: "printf 'x'; printf 'Not logged in\\n' >&2; exit 1",
  wrong: "printf 'Not logged in\\n'; exit 1",
  signal: "kill -KILL $$",
  code2: "printf 'Not logged in\\n' >&2; exit 2",
  cap: "printf 'Not logged in!!!' >&2; exit 1",
  over: "printf 'Not logged in!!!!' >&2; exit 1",
  late: "printf 'Not logged in\\r\\n' >&2; sleep 0.3; printf 'zz' >&2; exit 1",
  across: "printf 'Not logged'; printf ' in\\n' >&2; exit 1",
  empty: "exit 1",
  readerr: "printf 'Error checking login status: unreadable\\n' >&2; exit 1",
  flood: "printf 'Not logged in\\n' >&2; i=0; while [ $i -lt 1024 ]; do printf '%064d' 0 >&2; i=$((i+1)); done; exit 1",
};

/** A stand-in `codex` whose status command is one of {@link STATUS_SHAPES}, whose login ends at once, and which knows nothing else. */
const codexStatusScript = `case "$1 $2" in
  "--version ") echo "codex-cli 0.1.0";;
  "login ") echo "Starting local login server"; exit 0;;
  "login status") case "$(cat "$HOME/.status-shape" 2>/dev/null)" in
${Object.entries(STATUS_SHAPES).map(([name, body]) => `    ${name}) ${body};;`).join("\n")}
    *) exit 1;;
  esac;;
  *) exit 2;;
esac`;

/** What the Claude stand-in's `auth status` ends with: the three files under HOME that each cell writes. */
const claudeStatusScript = `case "$1 $2" in
  "--version ") echo "9.8.7 (Claude Code)";;
  "auth status")
    cat "$HOME/.status-out" 2>/dev/null
    cat "$HOME/.status-err" >&2 2>/dev/null
    code=$(cat "$HOME/.status-code" 2>/dev/null || echo 1)
    [ "$code" = signal ] && kill -KILL $$
    exit "$code";;
  *) exit 2;;
esac`;
/** Synthetic personal fields a status object may carry. No cell reads them and none may appear in anything the bridge says. */
const PRIVATE_EMAIL = "synthetic.person@example.invalid";
const PRIVATE_ORG = "Synthetic Organisation Name";

const STATUS_CELLS = 62;

type SpawnCell = "sign-in" | "status" | "shell" | "curl" | "curl-missing";

type NativeSpawnOptions = { file: string; args: string[] };

function spawnWithFullDescriptors(control: boolean, start: () => number): number {
  const descriptors: number[] = [];
  try {
    try {
      while (descriptors.length < 64) descriptors.push(openSync("/dev/null", "r"));
      assert.fail("descriptor limit not reached");
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EMFILE") throw error; }
    if (control) for (const fd of descriptors.splice(-16)) closeSync(fd);
    return start();
  } finally { for (const fd of descriptors) closeSync(fd); }
}

async function spawnFailureWorker(cell: SpawnCell, control: boolean) {
  assert.match(readFileSync("/proc/self/limits", "utf8"), /^Max open files\s+64\s/m);
  const target = isolated(`spawn-${cell}`);
  Object.assign(process.env, target.env);
  const executable = join(target.dir, "native", "probe-harness");
  const curlPath = join(target.dir, "native", "curl");
  const harness = '#!/bin/sh\ncase "$1" in --version) echo 9.8.7;; login|status) exit 0;; *) exit 2;; esac\n';
  if (cell === "sign-in" || cell === "status") writeFileSync(executable, harness, { mode: 0o700 });
  writeFileSync(curlPath, cell === "shell" && !control ? "#!/bin/sh\nexec sleep 40\n"
    : `#!/bin/sh\ncat <<'INSTALL'\ncat > '${executable}' <<'HARNESS'\n${harness}HARNESS\nchmod 700 '${executable}'\nINSTALL\n`, { mode: 0o700 });
  assert(extensionsManifestPath().startsWith(`${target.dir}/`));
  saveExtensionsManifest({ extensions: [{
    pkg: "probe-harness", version: "1.0.0", commands: [], provides: [{ kind: "connector", name: "probe-harness" }],
    connectors: [{ name: "probe-harness", requires: ["probe-harness"], eventPlane: false, install: {
      title: "Probe harness", maker: "Probe", installers: { linux: {
        script: "https://127.0.0.1/install", shell: "sh", binDir: "~/.local/bin",
      } }, ...(cell === "sign-in" || cell === "status" ? { signIn: { login: ["probe-harness", "login", "test"], status: ["probe-harness", "status", "test"] } } : {}),
    } }],
  }] });

  const proto = ChildProcess.prototype as ChildProcess & { spawn(options: NativeSpawnOptions): number };
  const spawnProcess = proto.spawn;
  let download: ChildProcess | undefined, installer: ChildProcess | undefined, attempts = 0, missingCurlPipes = false;
  proto.spawn = function (this: ChildProcess, options) {
    const installerShell = basename(options.file) === "sh" && options.args.length === 1;
    const isCurl = options.file === curlPath;
    if (installerShell) installer = this;
    if (isCurl) download = this;
    const failHere = cell === "shell" ? installerShell : cell === "curl" || cell === "curl-missing" ? isCurl
      : options.file === executable && options.args[1] === (cell === "sign-in" ? "login" : "status");
    if (!failHere) return spawnProcess.call(this, options);
    attempts++;
    const start = () => spawnProcess.call(this, options);
    if (cell !== "curl-missing") return spawnWithFullDescriptors(control, start);
    if (!control) unlinkSync(curlPath);
    const result = start();
    missingCurlPipes = !!this.stdout && !!this.stderr;
    return result;
  };
  let error = "none", reading: string | undefined, state: string | undefined;
  try {
    if (cell === "status") {
      try { state = (await statusReading(["probe-harness", "status", "test"], executable, target.env.PATH!)).reading; }
      catch (failure) { assert.equal((failure as Error).message, "the status command did not run"); error = "status-did-not-run"; }
      const listing = await agentAppRequest({ op: "agent-apps" }, "local", () => {});
      reading = "apps" in listing ? listing.apps.find(app => app.name === "probe-harness")?.state : undefined;
    } else {
      const result = await agentAppRequest({ op: cell === "sign-in" ? "agent-app-sign-in" : "agent-app-install", name: "probe-harness" }, "local", () => {});
      state = "app" in result ? result.app.state : undefined;
    }
  } catch (failure) {
    error = (failure as NodeJS.ErrnoException).code ?? "unexpected";
    if (cell === "curl" || cell === "curl-missing") assert.match((failure as Error).message, /^the installer could not be downloaded/);
  }
  finally { proto.spawn = spawnProcess; }
  assert.equal(attempts, cell === "status" ? 2 : 1);
  if (cell === "curl-missing" && !control) assert(missingCurlPipes, "missing curl spawn must leave pipes for this cell");
  const pid = download?.pid;
  const curlGone = pid !== undefined && !existsSync(`/proc/${pid}`);
  if (cell === "shell" && pid !== undefined && !curlGone) process.kill(pid, "SIGKILL");
  const shellLeft = installer?.pid !== undefined && existsSync(`/proc/${installer.pid}`);
  console.log(JSON.stringify({ error, reading, state, curlGone, shellStarted: installer !== undefined, shellLeft }));
}

function spawnFailureCells() {
  const prlimit = ["/usr/bin/prlimit", "/bin/prlimit"].find(existsSync);
  assert(prlimit, "spawn failure cells require prlimit");
  for (const cell of ["sign-in", "status", "shell", "curl", "curl-missing"] as const) {
    const trial = (control: boolean) => {
      const result = spawnSync(prlimit, ["--nofile=64:64", "--", process.execPath, ...process.execArgv,
        fileURLToPath(import.meta.url), "--spawn-failure", cell, control ? "free" : "full"], { encoding: "utf8", timeout: 8_000 });
      assert.ifError(result.error);
      assert.equal(result.status, 0, `${cell} ${control ? "control" : "failed spawn"} process did not exit normally: ${result.stderr}`);
      return JSON.parse(result.stdout.trim()) as { error: string; reading?: string; state?: string; curlGone: boolean; shellStarted: boolean; shellLeft: boolean };
    };
    const failed = trial(false), control = trial(true);
    const field = cell === "status" ? ` reading=${failed.reading}` : cell === "shell" ? ` curl_gone=${Number(failed.curlGone)}`
      : cell === "curl" ? ` shell_started=${Number(failed.shellStarted)}` : cell === "curl-missing" ? ` shell_left=${Number(failed.shellLeft)}` : "";
    const name = cell === "curl-missing" ? "spawn_enoent_curl" : `spawn_emfile_${cell.replace("-", "_")}`;
    const line = `${name} error=${failed.error}${field} survived=1 control=${control.state}`;
    console.log(`  COUNT ${line}`);
    check(control.error === "none" && (cell === "sign-in" ? failed.error === "EMFILE" && control.state === "signed-in"
      : cell === "status" ? failed.error === "status-did-not-run" && failed.reading === "auth-unknown" && control.state === "in"
      : cell === "shell" ? failed.error === "OPERATION_FAILED" && failed.curlGone && control.state === "installed"
      : failed.error === "DEPENDENCY_UNAVAILABLE" && (cell === "curl-missing" ? !failed.shellLeft : !failed.shellStarted) && control.state === "installed"), line);
  }
}

const focused = new Map([
  ["--owned-install", ownedInstall], ["--deferred-pickup", checkAgainAfterSeat], ["--removal-service", serviceForRemoval],
  ["--startup-during-install", startupDuringInstall], ["--bridge-crash", bridgeDeathDuringInstall],
]).get(process.argv[2] ?? "");

try {
  if (process.argv[2] === "--spawn-failure") {
    await spawnFailureWorker(process.argv[3] as SpawnCell, process.argv[4] === "free");
  } else if (process.argv[2] === "--installer-lost-caller") {
    const [dir, curlPath, keyPath, certPath] = process.argv.slice(3);
    await installerLostCallerWorker(dir!, curlPath!, keyPath!, certPath!);
  } else {
    if (focused) await focused();
    else await standardCells();
    console.log(`daemon-desktop-agent-apps: ${checks} checks passed (${process.platform}, login shell ${shell})`);
  }
} finally {
  rmSync(root, { recursive: true, force: true });
  for (const runtime of runtimes) rmSync(runtime, { recursive: true, force: true });
}

async function codexConsoleCells() {
  const replies: string[] = [], stages: string[] = [];
  const dir = "C:\\Users\\Test User\\AppData\\Local\\Programs\\OpenAI\\Codex\\bin";
  const prompt = "Replace it with the current Codex setup now? [y/N]:";
  const npm = "Uninstall the existing npm-managed Codex now? [y/N]:";
  let replaced = false;
  const consoleFor = () => codexReplacementConsole(dir, value => replies.push(value), value => stages.push(value), () => replaced);
  const folderLine = `==> We found an older Codex install at ${dir}\r\n`;
  const diagnostic = consoleFor().push(`${folderLine}Diagnostic: ${prompt} \r\n`);
  check(diagnostic?.question === `Diagnostic: ${prompt}` && !replies.length, "a diagnostic containing the prompt is refused without replying");
  const replacement = consoleFor();
  replacement.push(folderLine);
  replacement.push("Replace it with the current Codex");
  check(!replacement.confirmed && !replies.length, "replacement waits for the full prompt");
  replacement.push(" setup now? \x1b[0m[y/N]: ");
  check(replacement.push("\x1b[?25h\x1b[0m") === undefined, "a control-only chunk before the echo does not repeat the prompt");
  check(replacement.push(`y\r\n${npm} `)?.question === npm, "uninstall is refused if the replacement has not happened");
  const completed = consoleFor();
  completed.push(`${folderLine}${prompt} `);
  replaced = true;
  check(completed.push(`y\r\n${npm} `) === undefined, "decline npm uninstall after replacing the folder");
  const launch = completed.push("n\r\nCodex CLI 0.174.0 installed successfully.\r\nStart Codex now? [y/N]: ");
  check(launch?.installed, "the completed installer stops at its optional launch offer");
  const repeated = consoleFor();
  repeated.push(`${folderLine}${prompt} `);
  check(repeated.push(`y\r\n${prompt} `)?.installed === false, "a repeated replacement question stops the installer");
  assert.deepEqual(replies, ["y\r", "y\r", "n\r", "y\r"]); checks++;
  const replacing = "Replacing the older Codex installation…";
  assert.deepEqual(stages, [replacing, replacing, "Keeping your npm-managed Codex installation…", replacing]); checks++;
  const bun = consoleFor();
  bun.push(`${folderLine}${prompt} `);
  check(bun.push("y\r\nUninstall the existing bun-managed Codex now? [y/N]: ") === undefined && replies.at(-1) === "n\r"
    && stages.at(-1) === "Keeping your bun-managed Codex installation…", "decline bun removal after replacing the folder");
  const guarded = codexReplacementConsole(dir, () => assert.fail("unexpected confirmation"), () => {}, () => false);
  check(guarded.push("Continue with another installation?")?.question === "Continue with another installation?", "an unexpected question stops without a yes/no hint");
  const otherFolder = codexReplacementConsole(dir, () => assert.fail("approved a different folder"), () => {}, () => false);
  const mismatch = otherFolder.push(`==> We found an older Codex install at C:\\Other\\Codex\\bin\r\n${prompt} `);
  check(mismatch?.question === prompt && "differentFolder" in mismatch && mismatch.differentFolder, "a replacement question for a different directory requests a fresh check");
  const quiet = consoleFor();
  check(quiet.push("Enter your choice") === undefined && quiet.quiet()?.question === "Enter your choice", "an unterminated line left waiting is refused without prompt punctuation");

  const taskkill = "C:\\Windows\\System32\\taskkill.exe";
  const stopped = await stopCodexConsole(taskkill, 123, Promise.resolve(1), () => undefined, () => assert.fail("confirmed stop timed out"), (file, args, options, done) => {
    assert.equal(file, taskkill);
    assert.deepEqual(args, ["/T", "/F", "/PID", "123"]);
    assert.equal(options.timeout, 10_000);
    assert.equal(options.cwd, "C:\\Windows\\System32");
    done(null);
  });
  check(!stopped.stopFailure && stopped.code === 1, "taskkill includes descendants and waits for console exit");
  let recordExit!: (code: number) => void;
  const exitsAfterKill = new Promise<number>(resolve => { recordExit = resolve; });
  const alreadyExited = await stopCodexConsole(taskkill, 123, exitsAfterKill, () => undefined,
    () => assert.fail("an exited console needs no fallback"), (_file, _args, _options, done) => {
      done(new Error("process already exited"));
      queueMicrotask(() => recordExit(1));
    });
  check(!alreadyExited.stopFailure && alreadyExited.code === 1, "a taskkill error does not hide a later console exit event");
  const started = Date.now();
  let closed = false;
  const unconfirmed = await Promise.race([
    stopCodexConsole(taskkill, 123, new Promise(() => {}), () => undefined, () => { closed = true; }, (_file, _args, _options, done) => done(null)),
    delay(12_000, undefined, { ref: false }),
  ]);
  check(unconfirmed?.stopFailure?.includes("couldn’t confirm that OpenAI’s installer stopped") && closed && Date.now() - started >= 9_900, "a missing exit triggers the 10 second deadline and reports an unconfirmed stop");
}

/** The environment a Manager the daemon hosts on Linux is launched with carries none of Claude Code's provider and credential names, so a
 *  seat it starts has none of them either. The list is the connector's own, imported, and a failure says how many names crossed, never which
 *  value. A Manager started in a terminal, a LaunchAgent or a Windows task is not read here. */
async function managerLaunchDropsProviderNames() {
  const target = isolated("seat-env");
  const tools = join(target.dir, "seat-env-tools");
  const where = { unit: "cotal-manager-seatenv-00000000.service", file: join(target.dir, "seat-env-manager", "manager-unit.json"), identity: join(target.dir, "seat-env-manager", "manager.pid"), socket: join(target.dir, "seat-env-manager", "m.sock") };
  mkdirSync(tools, { mode: 0o700 });
  mkdirSync(join(target.dir, "seat-env-manager"), { mode: 0o700 });
  const recorded = join(tools, "systemd-run.argv");
  // Records its arguments once and fails any second call; it never opens the unit's environment folder and never reaches systemd.
  writeFileSync(join(tools, "systemd-run"), `#!${process.execPath}\nconst fs = require("node:fs");\nif (fs.existsSync(${JSON.stringify(recorded)})) process.exit(98);\nfs.writeFileSync(${JSON.stringify(recorded)}, JSON.stringify(process.argv.slice(2)));\n`, { mode: 0o700 });
  const env: NodeJS.ProcessEnv = { HOME: target.home, PATH: tools, XDG_RUNTIME_DIR: target.env.XDG_RUNTIME_DIR };
  for (const name of CLAUDE_PROVIDER_KEYS) env[name] = "synthetic";
  const saved = process.env.XDG_RUNTIME_DIR;
  process.env.XDG_RUNTIME_DIR = target.env.XDG_RUNTIME_DIR;
  try {
    await linuxManagerHost.launch(where, { node: process.execPath, args: [], root: target.dir, env }, { v: 1, nonce: "0".repeat(64), version: "test" });
  } finally { if (saved === undefined) delete process.env.XDG_RUNTIME_DIR; else process.env.XDG_RUNTIME_DIR = saved; }
  const file = join(target.dir, "seat-env-manager", "unit-environment", `${where.unit}.env`);
  const argv: string[] = existsSync(recorded) ? JSON.parse(readFileSync(recorded, "utf8")) : [];
  check(argv.includes(`--unit=${where.unit}`) && argv.includes(`--property=EnvironmentFile=${file}`), "the launch called the stand-in once, for this unit, with the environment file the cell reads");
  check(!argv.some(arg => arg.startsWith("--setenv") || arg.includes("synthetic")), "no environment value or --setenv reached the unit through its arguments");
  const written = readFileSync(file, "utf8");
  const names = new Set(written.split("\n").filter(Boolean).map(line => line.slice(0, line.indexOf("="))));
  const crossed = CLAUDE_PROVIDER_KEYS.filter(name => names.has(name));
  check(names.has("HOME"), "the Manager's launch environment was written and read, and it carries HOME");
  check(crossed.length === 0, `${crossed.length} of ${CLAUDE_PROVIDER_KEYS.length} provider names crossed into a hosted Manager's launch environment`);
}

/** What the reader returns beside its reading for Claude Code: a digest of the account method and the config folder, and only that. Each cell
 *  runs a stand-in status command at an absolute path and calls the reader directly. The expected digest comes from an input text written
 *  here, not from the reader's own call, so the input's shape is pinned on its own. Synthetic values only; a failure names a cell, never a value. */
async function accountDigestCells(cell: (name: string, run: () => Promise<void>) => Promise<void>) {
  const folder = join(root, "digest-stand-ins");
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const command = join(folder, "claude");
  const out = join(folder, "out"), err = join(folder, "err"), code = join(folder, "code");
  writeFileSync(command, `#!/bin/sh\ncat ${JSON.stringify(out)}\ncat ${JSON.stringify(err)} >&2\nexit "$(cat ${JSON.stringify(code)})"\n`, { mode: 0o700 });
  const claude = ["claude", "auth", "status"];
  const read = async (object: unknown, exit = "0", error = "") => {
    writeFileSync(out, typeof object === "string" ? object : JSON.stringify(object)); writeFileSync(err, error); writeFileSync(code, exit);
    return await statusReading(claude, command, sys);
  };
  const digest = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
  const DIR = "/synthetic/config";
  const sameKeys = (value: object, keys: string[]) => JSON.stringify(Object.keys(value).sort()) === JSON.stringify([...keys].sort());
  const expected = digest(`["claude-status/1","claude.ai","${DIR}"]`);

  await cell("digest: a signed-in reading returns the digest of the method and the folder, and no other key", async () => {
    const got = await read({ loggedIn: true, authMethod: "claude.ai", configDirectory: DIR });
    check(got.reading === "in" && sameKeys(got, ["reading", "accountDigest"]) && got.accountDigest === expected, `the return holds ${Object.keys(got).join(",")} and reading ${got.reading}`);
  });
  await cell("digest: it follows the method and the folder, and ignores an email and an organisation", async () => {
    const base = await read({ loggedIn: true, authMethod: "claude.ai", configDirectory: DIR });
    const again = await read({ loggedIn: true, authMethod: "claude.ai", configDirectory: DIR });
    const method = await read({ loggedIn: true, authMethod: "oauth_token", configDirectory: DIR });
    const other = await read({ loggedIn: true, authMethod: "claude.ai", configDirectory: "/synthetic/other" });
    const noisy = await read({ loggedIn: true, authMethod: "claude.ai", configDirectory: DIR, email: PRIVATE_EMAIL, orgName: PRIVATE_ORG });
    check(base.accountDigest !== undefined && again.accountDigest === base.accountDigest && noisy.accountDigest === base.accountDigest, "the same inputs, and personal fields beside them, give one digest");
    check(method.accountDigest === digest(`["claude-status/1","oauth_token","${DIR}"]`) && other.accountDigest === digest(`["claude-status/1","claude.ai","/synthetic/other"]`), "another method or another folder gives its own digest");
  });
  await cell("digest: a signed-out reading carries the reading only", async () => {
    const got = await read({ loggedIn: false, authMethod: "none", configDirectory: DIR }, "1");
    check(got.reading === "out" && sameKeys(got, ["reading"]), `the return holds ${Object.keys(got).join(",")} and reading ${got.reading}`);
  });
  await cell("digest: no folder gives no digest, and neither does a folder that is not a string", async () => {
    for (const configDirectory of [undefined, 7, null, { path: DIR }, ["/synthetic"]]) {
      const got = await read({ loggedIn: true, authMethod: "claude.ai", ...(configDirectory === undefined ? {} : { configDirectory }) });
      check(got.reading === "in" && sameKeys(got, ["reading"]), `a folder of type ${configDirectory === undefined ? "absent" : typeof configDirectory} gave ${Object.keys(got).join(",")}`);
    }
  });
  await cell("digest: only an absolute folder counts", async () => {
    for (const [configDirectory, absolute] of [["synthetic/rel", false], ["./rel", false], ["C:", false], ["rel\\dir", false], ["C:\\synthetic", true], ["C:/synthetic", true], ["\\\\host\\share", true], ["/", true]] as const) {
      const got = await read({ loggedIn: true, authMethod: "claude.ai", configDirectory });
      check(got.reading === "in" && ("accountDigest" in got) === absolute, `a folder written ${absolute ? "absolute" : "relative"} ${absolute ? "gave no digest" : "gave a digest"}`);
    }
  });
  await cell("digest: the folder's length is bounded at 4096", async () => {
    const at = await read({ loggedIn: true, authMethod: "claude.ai", configDirectory: `/${"a".repeat(4095)}` });
    const over = await read({ loggedIn: true, authMethod: "claude.ai", configDirectory: `/${"a".repeat(4096)}` });
    const empty = await read({ loggedIn: true, authMethod: "claude.ai", configDirectory: "" });
    check(at.accountDigest !== undefined && over.accountDigest === undefined && empty.accountDigest === undefined, "4096 characters gives a digest; 4097 and none give none");
  });
  await cell("digest: a method outside the six documented gives no digest", async () => {
    for (const authMethod of ["synthetic-method", "", 7, null]) {
      const got = await read({ loggedIn: true, authMethod, configDirectory: DIR });
      check(got.reading === "in" && sameKeys(got, ["reading"]), `a method of type ${typeof authMethod} gave ${Object.keys(got).join(",")}`);
    }
  });
  await cell("digest: signed in with the method none reads signed in and gives no digest", async () => {
    const got = await read({ loggedIn: true, authMethod: "none", configDirectory: DIR });
    check(got.reading === "in" && sameKeys(got, ["reading"]), `the return holds ${Object.keys(got).join(",")} and reading ${got.reading}`);
  });
  await cell("digest: an unknown reading never carries a digest", async () => {
    const full = { loggedIn: true, authMethod: "claude.ai", configDirectory: DIR };
    const cases: [string, Awaited<ReturnType<typeof read>>][] = [
      ["exit 1 with loggedIn true", await read(full, "1")],
      ["exit 0 with loggedIn false", await read({ ...full, loggedIn: false })],
      ["exit 2", await read(full, "2")],
      ["more than 8192 bytes", await read(`${JSON.stringify({ ...full, note: "x".repeat(8300) })}\n`)],
    ];
    for (const [what, got] of cases) check(got.reading === "unknown" && sameKeys(got, ["reading"]), `${what} gave ${Object.keys(got).join(",")} and reading ${got.reading}`);
  });
  await cell("digest: Codex returns the reading only", async () => {
    const codex = join(folder, "codex");
    writeFileSync(codex, `#!/bin/sh\nprintf 'Not logged in\\n' >&2\nexit 1\n`, { mode: 0o700 });
    const got = await statusReading(["codex", "login", "status"], codex, sys);
    check(got.reading === "out" && sameKeys(got, ["reading"]), `the return holds ${Object.keys(got).join(",")} and reading ${got.reading}`);
  });
  await cell("status: Codex says whether it uses an account or a key, and no part of the key is returned", async () => {
    const codex = join(folder, "codex");
    for (const [line, use] of [["Logged in using ChatGPT", "account"], ["API key configured - sk-made-***12345", "key"], ["Logged in using an API key - sk-made-***12345", "key"], ["Logged in using access token", undefined], ["WARNING: made up", undefined]] as const) {
      writeFileSync(codex, `#!/bin/sh\nprintf '%s\\n' '${line}' >&2\nexit 0\n`, { mode: 0o700 });
      const got = await statusReading(["codex", "login", "status"], codex, sys);
      check(got.reading === "in" && got.use === use && sameKeys(got, use ? ["reading", "use"] : ["reading"]) && !JSON.stringify(got).includes("sk-"), `"${line.slice(0, 18)}" gave ${JSON.stringify(got)}`);
    }
  });
  await cell("digest: neither raw value reaches what the reader writes or returns", async () => {
    const written: string[] = [];
    const write = (chunk: unknown) => { written.push(String(chunk)); return true; };
    const [outWrite, errWrite] = [process.stdout.write, process.stderr.write];
    process.stdout.write = write as typeof process.stdout.write; process.stderr.write = write as typeof process.stderr.write;
    let got;
    try { got = await read({ loggedIn: true, authMethod: "oauth_token", configDirectory: "/synthetic/private-folder" }); }
    finally { process.stdout.write = outWrite; process.stderr.write = errWrite; }
    const seen = `${written.join("")}${JSON.stringify(got)}`;
    check(!seen.includes("/synthetic/private-folder") && !seen.includes("oauth_token"), "the reader's output and return hold neither the folder nor the method");
  });
  await cell("digest: a service environment that sets the config folder gives the digest for the default folder", async () => {
    const home = join(folder, "home");
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const seatDefault = `${home}/.claude`;
    writeFileSync(command, `#!/bin/sh\nprintf '{"loggedIn":true,"authMethod":"claude.ai","configDirectory":"%s"}\\n' "\${CLAUDE_CONFIG_DIR:-${seatDefault}}"\nexit 0\n`, { mode: 0o700 });
    const saved = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = "/synthetic/service-folder";
    let got;
    try { got = await statusReading(claude, command, sys); } finally { if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = saved; }
    check(got.accountDigest === digest(`["claude-status/1","claude.ai","${seatDefault}"]`) && got.accountDigest !== digest(`["claude-status/1","claude.ai","/synthetic/service-folder"]`), "the digest is for the seat's default folder, not the service's");
  });
}

/** Runs the cells that call the reader directly with an empty config home, so a connector installed on this machine is never read. */
async function withConfigHome(run: () => Promise<void>) {
  const saved = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = mkdtempSync(join(root, "config-home-"));
  try { await run(); } finally { if (saved === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = saved; }
}

/** The provider names a Claude Code status read must not inherit come from the built data file, which the build writes from the connector's
 *  own export. The pure reader of that data is the daemon's own.
 *  A refusal must name no key, path or version: a failure here names a case's label and never a message. */
async function providerKeyCells(cell: (name: string, run: () => Promise<void>) => Promise<void>) {
  type KeysFrom = (text: string | undefined, pkg: string, installed: string | undefined) => readonly string[];
  const keysFrom = async (): Promise<KeysFrom> => keysFromData;
  const PKG = "@cotal-ai/connector-claude-code";
  const NAMES = ["SYNTHETIC_KEY_ONE", "SYNTHETIC_KEY_TWO"];
  const VERSION = "1.2.3";
  const data = (entry: unknown) => JSON.stringify({ v: 1, connectors: { [PKG]: entry } });
  const valid = data({ version: VERSION, keys: NAMES });
  const SECRETS = [...NAMES, VERSION, "9.9.9"];
  const refusal = (run: () => unknown): "refused" | "leaked" | "returned" => {
    try { run(); } catch (error) {
      const said = error instanceof Error ? error.message : String(error);
      return SECRETS.some(secret => said.includes(secret)) ? "leaked" : "refused";
    }
    return "returned";
  };
  const same = (got: readonly string[], want: readonly string[]) => got.length === want.length && got.every((name, index) => name === want[index]);

  await cell("provider keys: an installed connector of another version is refused, and the same version or none returns the list", async () => {
    const read = await keysFrom();
    check(refusal(() => read(valid, PKG, "9.9.9")) === "refused", "skew-refused: another installed version was not refused cleanly");
    check(same(read(valid, PKG, VERSION), NAMES) && same(read(valid, PKG, undefined), NAMES), "the list was not returned for the same version and for no installed connector");
  });
  await cell("provider keys: missing data is refused", async () => {
    const read = await keysFrom();
    check(refusal(() => read(undefined, PKG, undefined)) === "refused", "missing-data: the read was not refused cleanly");
  });
  await cell("provider keys: every wrong shape is refused without naming a key, a path or a version", async () => {
    const read = await keysFrom();
    const shapes: [string, string][] = [
      ["not-json", "{ not json"],
      ["wrong-file-version", JSON.stringify({ v: 2, connectors: { [PKG]: { version: VERSION, keys: NAMES } } })],
      ["no-connectors", JSON.stringify({ v: 1 })],
      ["no-entry-for-the-package", JSON.stringify({ v: 1, connectors: {} })],
      ["entry-version-not-a-string", data({ version: 7, keys: NAMES })],
      ["keys-not-an-array", data({ version: VERSION, keys: "SYNTHETIC_KEY_ONE" })],
      ["keys-empty", data({ version: VERSION, keys: [] })],
      ["a-key-is-empty-text", data({ version: VERSION, keys: [NAMES[0], ""] })],
      ["a-key-is-a-number", data({ version: VERSION, keys: [NAMES[0], 7] })],
    ];
    const notRefused = shapes.filter(([, text]) => refusal(() => read(text, PKG, VERSION)) !== "refused").map(([label]) => label);
    check(notRefused.length === 0, `wrong shape: ${notRefused.length} of ${shapes.length} not refused: ${notRefused.join(", ")}`);
  });
  await cell("provider keys: a Codex status read is not filtered by Claude's list", async () => {
    const folder = join(root, "provider-key-stand-ins");
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const seen = join(folder, "seen"), codex = join(folder, "codex");
    writeFileSync(codex, `#!/bin/sh\nprintf '%s' "$CLAUDE_CONFIG_DIR" > ${JSON.stringify(seen)}\nexit 0\n`, { mode: 0o700 });
    const saved = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = "/synthetic/codex-guard";
    try { await statusReading(["codex", "login", "status"], codex, sys); } finally { if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = saved; }
    check(readFileSync(seen, "utf8") === "/synthetic/codex-guard", "the Codex status command did not see the variable the service holds");
  });
  await cell("provider keys: the built data holds the connector's own list, in its order", async () => {
    const file = fileURLToPath(new URL("../dist/daemon/provider-keys.json", import.meta.url));
    check(existsSync(file), "the provider key data is not built");
    const listed: unknown = (JSON.parse(readFileSync(file, "utf8")) as { connectors?: Record<string, { keys?: unknown }> }).connectors?.[PKG]?.keys;
    const keys: readonly unknown[] = Array.isArray(listed) ? listed : [];
    check(keys.length === CLAUDE_PROVIDER_KEYS.length && keys.every((name, index) => name === CLAUDE_PROVIDER_KEYS[index]), "the built list differs from the connector's own export");
  });
}

/** The account status the bridge reads for Codex and for Claude Code: what the maker prints for no login reads signed out, and every near
 *  miss, a failed read, a signal or another exit code reads unable to check, in the list, after an install and after a sign-in. */
async function statusCells() {
  const failed: string[] = [];
  let ran = 0;
  const cell = async (name: string, run: () => Promise<void>) => {
    ran++;
    try { await run(); console.log(`daemon-desktop-agent-apps: ${name} passed`); }
    catch (error) {
      const why = (error instanceof Error ? error.message : String(error)).split("\n")[0];
      failed.push(`${name}: ${why}`);
      console.log(`daemon-desktop-agent-apps: ${name} failed: ${why}`);
    }
  };
  const target = isolated("status");
  writeFileSync(join(target.dir, "native", "codex"), `#!/bin/sh\n${codexStatusScript}\n`, { mode: 0o700 });
  const shape = (where: Isolated, name: string) => writeFileSync(join(where.home, ".status-shape"), `${name}\n`);
  const stateOf = (frames: Frame[], name = "codex") => {
    const result = resultOf(frames);
    return result.ok === true ? ((result.result?.apps as App[] | undefined)?.find(app => app.name === name) ?? (result.result?.app as App | undefined))?.state : `refused:${result.error?.code}`;
  };
  const reads = async (name: string, want: string) => {
    await cell(`status: ${name} reads ${want}`, async () => {
      shape(target, name);
      const state = stateOf(await request(target, { op: "agent-apps" }));
      check(state === want, `${name}: the row reads ${String(state)}, expected ${want}`);
    });
  };
  for (const name of ["bare", "lf", "crlf", "split"]) await reads(name, "signed-out");
  for (const name of ["space", "extra", "second", "stdout", "wrong", "signal", "code2", "cap", "over", "late", "across", "empty", "readerr", "flood"]) await reads(name, "auth-unknown");
  await cell("status: a sign-in's own result reads auth-unknown when the status cannot be read", async () => {
    shape(target, "readerr");
    const state = stateOf(await request(target, { op: "agent-app-sign-in", name: "codex" }));
    check(state === "auth-unknown", `the sign-in's own result reads ${String(state)}, expected auth-unknown`);
  });
  await cell("status: an install's own result reads auth-unknown when the status cannot be read", async () => {
    const fresh = isolated("status-install");
    installer(fresh, "chatgpt.com", "codex", codexStatusScript);
    shape(fresh, "readerr");
    const state = stateOf(await request(fresh, { op: "agent-app-install", name: "codex" }));
    check(state === "auth-unknown", `the install's own result reads ${String(state)}, expected auth-unknown`);
  });

  // Claude Code: the maker's command prints one JSON object on stdout and exits 1 when no one is logged in. Each cell writes the three
  // things the stand-in ends with: its stdout, its stderr and its exit (a number, or `signal`).
  const claudeTarget = isolated("status-claude");
  writeFileSync(join(claudeTarget.dir, "native", "claude"), `#!/bin/sh\n${claudeStatusScript}\n`, { mode: 0o700 });
  const ends = (out: string, err: string, code: string) => {
    for (const [name, value] of [[".status-out", out], [".status-err", err], [".status-code", code]]) writeFileSync(join(claudeTarget.home, name as string), value as string);
  };
  const json = (loggedIn: unknown, authMethod: unknown) => JSON.stringify({ ...(loggedIn === undefined ? {} : { loggedIn }), ...(authMethod === undefined ? {} : { authMethod }) });
  const padded = (bytes: number) => {
    const head = `{"loggedIn":false,"authMethod":"none","note":"`, tail = `"}\n`;
    return head + "x".repeat(bytes - head.length - tail.length) + tail;
  };
  const CLAUDE: readonly { name: string; out: string; err?: string; code: string; want: string }[] = [
    { name: "signed out", out: `${json(false, "none")}\n`, code: "1", want: "signed-out" },
    { name: "signed out, no final newline", out: json(false, "none"), code: "1", want: "signed-out" },
    { name: "signed out, exactly at the bound", out: padded(8192), code: "1", want: "signed-out" },
    { name: "signed out, with fields that are never read", out: `{"loggedIn":false,"authMethod":"none","email":"${PRIVATE_EMAIL}","orgName":"${PRIVATE_ORG}"}\n`, code: "1", want: "signed-out" },
    { name: "signed in", out: `${json(true, "claude.ai")}\n`, code: "0", want: "signed-in" },
    { name: "logged out but a method", out: `${json(false, "claude.ai")}\n`, code: "1", want: "auth-unknown" },
    { name: "logged in but no method", out: `${json(true, "none")}\n`, code: "1", want: "auth-unknown" },
    { name: "logged in and exit 1", out: `${json(true, "claude.ai")}\n`, code: "1", want: "auth-unknown" },
    { name: "logged out and exit 0", out: `${json(false, "none")}\n`, code: "0", want: "auth-unknown" },
    { name: "no loggedIn", out: `${json(undefined, "none")}\n`, code: "1", want: "auth-unknown" },
    { name: "no authMethod", out: `${json(false, undefined)}\n`, code: "1", want: "auth-unknown" },
    { name: "loggedIn as text", out: `${json("false", "none")}\n`, code: "1", want: "auth-unknown" },
    { name: "one byte over the bound", out: padded(8193), code: "1", want: "auth-unknown" },
    { name: "64 KiB on stdout", out: padded(65536), code: "1", want: "auth-unknown" },
    { name: "the right object and 64 KiB on stderr", out: `${json(false, "none")}\n`, err: "x".repeat(65536), code: "1", want: "auth-unknown" },
    { name: "the right object and a line on stderr", out: `${json(false, "none")}\n`, err: "x\n", code: "1", want: "auth-unknown" },
    { name: "an array", out: `[${json(false, "none")}]\n`, code: "1", want: "auth-unknown" },
    { name: "two objects", out: `${json(false, "none")}\n${json(false, "none")}\n`, code: "1", want: "auth-unknown" },
    { name: "text that is not JSON", out: "Not logged in\n", code: "1", want: "auth-unknown" },
    { name: "exit 1 with nothing", out: "", code: "1", want: "auth-unknown" },
    { name: "a signal", out: `${json(false, "none")}\n`, code: "signal", want: "auth-unknown" },
    { name: "exit 2", out: `${json(false, "none")}\n`, code: "2", want: "auth-unknown" },
  ];
  // A connector on the computer in another version than Cotal's. No agent starts with an older copy of the one Cotal ships, so the sign-in can be
  // read all the same. One the person added in a version of their own may take other provider names, so it can't.
  const PKG = "@cotal-ai/connector-claude-code";
  for (const [name, origin, want] of [["an older copy of Cotal's own connector", { source: "seeded" }, "signed-out"], ["a connector the person built", { spec: "file:/work/connector" }, "auth-unknown"]] as const) {
    await cell(`status: Claude Code, beside ${name}, reads ${want}`, async () => {
      const older = isolated(`status-claude-${want}`), folder = join(older.dir, "config", "cotal", "extensions"), installed = join(folder, "node_modules", ...PKG.split("/"));
      writeFileSync(join(older.dir, "native", "claude"), `#!/bin/sh\n${claudeStatusScript}\n`, { mode: 0o700 });
      for (const [file, value] of [[".status-out", `${json(false, "none")}\n`], [".status-err", ""], [".status-code", "1"]] as const) writeFileSync(join(older.home, file), value);
      mkdirSync(installed, { recursive: true, mode: 0o700 });
      writeFileSync(join(installed, "package.json"), JSON.stringify({ name: PKG, version: "0.182.0", main: "index.js" }), { mode: 0o600 });
      writeFileSync(join(folder, "extensions.json"), JSON.stringify({ extensions: [{ pkg: PKG, version: "0.182.0", ...origin, commands: [], provides: [{ kind: "connector", name: "claude" }], connectors: [{ name: "claude", requires: ["claude"], eventPlane: true }] }] }), { mode: 0o600 });
      const state = stateOf(await request(older, { op: "agent-apps" }), "claude");
      check(state === want, `Claude Code, beside ${name}: the row reads ${String(state)}, expected ${want}`);
    });
  }
  for (const shape of CLAUDE) {
    await cell(`status: Claude Code, ${shape.name}, reads ${shape.want}`, async () => {
      ends(shape.out, shape.err ?? "", shape.code);
      const frames = await request(claudeTarget, { op: "agent-apps" });
      const state = stateOf(frames, "claude");
      check(state === shape.want, `Claude Code, ${shape.name}: the row reads ${String(state)}, expected ${shape.want}`);
      const said = JSON.stringify(frames);
      check(!said.includes(PRIVATE_EMAIL) && !said.includes(PRIVATE_ORG), `Claude Code, ${shape.name}: a field that is never read is not in what the bridge says`);
    });
  }
  await withConfigHome(() => accountDigestCells(cell));
  await withConfigHome(() => providerKeyCells(cell));
  console.log(`daemon-desktop-agent-apps: account status cells: ${ran} run, ${ran - failed.length} passed, ${failed.length} failed`);
  if (ran !== STATUS_CELLS) throw new Error(`only ${ran} of ${STATUS_CELLS} account status cells ran; a partial run is not a pass`);
  if (failed.length) throw new Error(`${failed.length} account status cells failed: ${failed.join("; ")}`);
}

async function standardCells() {
  await codexConsoleCells();
  const approval = new URL("https://auth.openai.com/oauth/authorize");
  approval.search = new URLSearchParams({ client_id: "fixture", response_type: "code", redirect_uri: "http://localhost:1455/auth/callback", code_challenge_method: "S256", code_challenge: "a".repeat(43), state: "b".repeat(64) }).toString();
  check(approval.href.length > 200 && daemonAppApproval("codex", `Visit ${approval.href}`) === approval.href, "the full approved URL survives the service hop");
  for (const line of [`${approval.href}&access_token=private`, `${approval.href}&code=pasteback`, `${approval.href}&state=duplicate`, "https://auth.openai.com/auth/callback?code=pasteback", "raw non-JWT secret"]) {
    check(daemonAppApproval("codex", line) === undefined, "credential or callback output never becomes daemon progress");
  }
  const short = CLAUDE_SHORT_LINK;
  check(daemonAppApproval("claude", `  ${short}`) === short, "Claude Code's short sign-in address survives the service hop");
  check(daemonAppApproval("codex", short) === undefined, "Claude Code's short address is no Codex sign-in page");
  for (const line of [short.slice(0, -1), `${short}a`, short.replace("z-", ""), `${short.slice(0, -1)}.`, `${short}=`, `${short}&state=b`, `${short}&code=pasteback`, `${short}#pasteback`,
    short.replace("claude.ai", "claude.com"), short.replace("claude.ai", "claude.ai.example.com"), short.replace("claude.ai", "user@claude.ai"), short.replace("claude.ai", "claude.ai:8443"),
    short.replace("/oauth/authorize", "/oauth/code/callback"), short.replace("https:", "http:")]) {
    check(daemonAppApproval("claude", line) === undefined, `only the exact short address is a sign-in page: ${line}`);
  }
  const target = isolated("main");
  // Cell 1: every seeded connector's application is listed; none is installed on this PATH.
  {
    const frames = await request(target, { op: "agent-apps" });
    const end = resultOf(frames);
    check(end.ok === true, `agent-apps answers: ${JSON.stringify(end)}`);
    check(end.result?.management === "local", `an unseeded profile with no service has local management (management=${String(end.result?.management)}${end.error?.native ? `, native=${end.error.native.code}` : ""})`);
    // The app asks for the list when it opens, so looking must not leave Cotal's folder on a computer it was never set up on.
    if (process.platform !== "win32") check(!existsSync(daemonPaths(target.env, target.env.COTAL_HOME).state), "listing the apps leaves no background service folder behind");
    const apps = appsOf(frames);
    assert.deepEqual(apps.map(app => app.name).sort(), ["claude", "codex", "hermes", "jcode", "opencode", "pi"]); checks++;
    const claude = apps.find(app => app.name === "claude")!;
    assert.deepEqual(claude, { name: "claude", title: "Claude Code", maker: "Anthropic", install: { source: "claude.ai" }, signIn: true, state: "missing", missing: ["claude"] }); checks++;
    assert.deepEqual(apps.find(app => app.name === "hermes")?.missing, ["uv"]); checks++;
    const openCode = apps.find(app => app.name === "opencode")!;
    check(openCode.install?.source === "opencode.ai" && openCode.signIn === undefined, "OpenCode installs from opencode.ai and offers no sign-in");
    assert.deepEqual(apps.find(app => app.name === "pi")?.install, { source: "pi.dev", needs: ["npm"] }, "pi's installer needs node and npm; this PATH's bridge Node folder supplies node only"); checks++;
  }
  // Cell 2: a missing prerequisite refuses before any download.
  {
    const frames = await request(target, { op: "agent-app-install", name: "pi" });
    const end = resultOf(frames);
    check(end.ok === false && end.error?.code === "DEPENDENCY_UNAVAILABLE" && end.error.native?.code === "INSTALLER_NEEDS", `pi refused for its prerequisite: ${JSON.stringify(end)}`);
    check(/needs npm on PATH/.test(end.error!.message), end.error!.message);
    check(!existsSync(target.env.CURL_CALLS!), "nothing was downloaded");
  }
  // Cell 3: Claude Code's installer runs with no terminal, leaves ~/.local/bin off PATH, and the app adds it.
  {
    installer(target, "claude.ai", "claude", claudeStub);
    const frames = await request(target, { op: "agent-app-install", name: "claude" });
    const end = resultOf(frames);
    check(end.ok === true, `claude installs: ${JSON.stringify(end)}`);
    const lines = progressOf(frames, "claude");
    check(lines[0] === "Downloading the Claude Code installer from claude.ai", lines[0]);
    check(lines.includes("Installing claude for " + userInfo().username) && lines.includes("progress 50%") && lines.includes("Installed claude"), `installer output streamed line by line: ${lines.join(" | ")}`);
    // The installer already runs with the PATH the account gets, so it never stops to ask about PATH.
    check(lines.includes("PATH already holds ~/.local/bin") && !lines.includes("PATH lacks ~/.local/bin"), `the installer sees its folder on PATH: ${lines.join(" | ")}`);
    assert.deepEqual(readFileSync(target.env.CURL_CALLS!, "utf8").trim().split("\n"), ["-fsSL --proto =https --tlsv1.2 https://claude.ai/install.sh"], "curl fetched the declared https script only"); checks++;
    const app = end.result!.app as App;
    assert.deepEqual({ state: app.state, version: app.version }, { state: "signed-out", version: "9.8.7" }); checks++;
    check(end.result!.pathAdded === undefined, "the shipped folder is discovered without editing shell startup files");
    check(!existsSync(join(daemonPaths(target.env, target.env.COTAL_HOME).state, "service-unit.json")), "local install did not install the Cotal background service");
    const again = resultOf(await request(target, { op: "agent-app-install", name: "claude" }));
    check(again.ok === true && again.result!.pathAdded === undefined, "a second install finds claude on PATH and adds nothing");
  }
  // Cell 3b: Hermes runs through uv, so its install downloads uv's installer and says so.
  {
    installer(target, "astral.sh", "uv", `echo "uv 0.13.10"`);
    const frames = await request(target, { op: "agent-app-install", name: "hermes" });
    const end = resultOf(frames);
    check(end.ok === true && (end.result!.app as App).state === "installed", `hermes installs uv: ${JSON.stringify(end)}`);
    check(progressOf(frames, "hermes")[0] === "Downloading the uv installer from astral.sh", `the download names uv: ${progressOf(frames, "hermes")[0]}`);
  }
  // Cell 4: browser sign-in through the harness's own command, then its status check.
  {
    const frames = await request(target, { op: "agent-app-sign-in", name: "claude" });
    const end = resultOf(frames);
    check(end.ok === true && (end.result!.app as App).state === "signed-in", `claude signs in: ${JSON.stringify(end)}`);
    const lines = progressOf(frames, "claude");
    check(lines.includes("Opening browser to sign in…"), lines.join(" | "));
    check(!lines.some(line => line.includes("https://") || line.includes("eyJsecret")), `an unverified URL is not sent as sign-in progress: ${lines.join(" | ")}`);
    const listed = appsOf(await request(target, { op: "agent-apps" })).find(app => app.name === "claude")!;
    check(listed.state === "signed-in" && listed.version === "9.8.7", "the list reads the new state");
  }
  // Cell 5: a failing installer is refused with its last lines, and an unreachable one names curl's error.
  {
    installer(target, "jcode.sh", "jcode", "echo 1.0.0", 3);
    const failed = resultOf(await request(target, { op: "agent-app-install", name: "jcode" }));
    check(failed.ok === false && failed.error?.code === "OPERATION_FAILED" && failed.error.native?.code === "INSTALLER_FAILED", JSON.stringify(failed));
    check(failed.error!.message === "the Jcode installer stopped with exit code 3", failed.error!.message);
    check(String(failed.error!.native!.detail).split("\n").includes("Installed jcode"), "the installer's last lines travel as detail");
    const unreachable = resultOf(await request(target, { op: "agent-app-install", name: "opencode" }));
    check(unreachable.ok === false && /could not be downloaded from https:\/\/opencode\.ai\/v2\/install: curl: \(6\) Could not resolve host: opencode\.ai/.test(unreachable.error!.message), JSON.stringify(unreachable));
  }
  // Cell 6: the webview can name an application and nothing else.
  {
    for (const body of [{ op: "agent-app-install", name: "claude", script: "https://example.com/x.sh" }, { op: "agent-app-install", name: "../claude" }, { op: "agent-app-sign-in" }, { op: "agent-apps", refresh: "yes" }, { op: "agent-app-install", name: "claude", replace: true }, { op: "agent-app-install", name: "codex", replace: "yes" }]) {
      const end = resultOf(await request(target, body));
      check(end.ok === false && end.error?.code === "BAD_REQUEST", `refused ${JSON.stringify(body)}`);
    }
    const replace = resultOf(await request(target, { op: "agent-app-install", name: "codex", replace: true }));
    check(replace.ok === false && replace.error?.native?.code === "CODEX_REPLACE_FAILED", `replacement is refused on ${process.platform}: ${JSON.stringify(replace)}`);
    const unknown = resultOf(await request(target, { op: "agent-app-install", name: "nonesuch" }));
    check(unknown.ok === false && unknown.error?.code === "TARGET_NOT_FOUND", JSON.stringify(unknown));
  }
  // Cell 6b: a connector whose agents no Manager can start on this system says so in its row, installed or not, and Cotal doesn't install its app.
  // One that names another system, or a limit Cotal doesn't know, is like any other.
  {
    const limited = isolated("limits"), manifest = join(limited.dir, "config", "cotal", "extensions", "extensions.json");
    const limits = { never: { [process.platform]: "never" }, terminal: { [process.platform]: "terminal" }, elsewhere: { win32: "never" }, odd: { [process.platform]: "false" }, none: undefined };
    const from = { script: "https://limits.invalid/install", shell: "sh", binDir: "~/.local/bin" }, second = join(limited.dir, "second");
    mkdirSync(dirname(manifest), { recursive: true, mode: 0o700 });
    writeFileSync(manifest, JSON.stringify({ extensions: [{ pkg: "@elsewhere/limits", version: "1.0.0", spec: "file:/work/limits", commands: [], provides: Object.keys(limits).map(name => ({ kind: "connector", name })),
      connectors: Object.entries(limits).map(([name, unmanagedOn]) => ({ name, requires: [name], eventPlane: false, install: { title: name, maker: name, installers: { linux: from, darwin: from }, update: { linux: { kind: "installer" }, darwin: { kind: "installer" } } }, ...(unmanagedOn ? { unmanagedOn } : {}) })) }] }), { mode: 0o600 });
    mkdirSync(second, { mode: 0o700 });
    for (const program of [join(limited.dir, "native", "terminal"), join(second, "elsewhere")]) writeFileSync(program, "#!/bin/sh\necho 1.2.3\n", { mode: 0o700 });
    for (const profile of [".bash_profile", ".bashrc", ".zshrc"]) writeFileSync(join(limited.home, profile), `export PATH="${second}:${limited.env.PATH}"\n`, { mode: 0o600 });
    const rows = appsOf(await request(limited, { op: "agent-apps" }));
    assert.deepEqual(rows.map(({ name, state, unmanaged, install }) => [name, state, unmanaged, install?.source]).sort(), [["elsewhere", "installed", undefined, "limits.invalid"], ["never", "missing", "never", undefined],
      ["none", "missing", undefined, "limits.invalid"], ["odd", "missing", undefined, "limits.invalid"], ["terminal", "installed", "terminal", undefined]]); checks++;
    const refused = resultOf(await request(limited, { op: "agent-app-install", name: "never" }));
    check(refused.ok === false && refused.error?.code === "UNSUPPORTED" && !existsSync(limited.env.CURL_CALLS!), `an app whose agents can't start here is not installed: ${JSON.stringify(refused)}`);
    // The service's own PATH has neither program. Only the app whose agents can start here is a reason to start the service again.
    const saved = Object.fromEntries(["HOME", "XDG_CONFIG_HOME", "PATH"].map(name => [name, process.env[name]]));
    Object.assign(process.env, { HOME: limited.home, XDG_CONFIG_HOME: limited.env.XDG_CONFIG_HOME, PATH: sys });
    try {
      const looked = await agentAppRequest({ op: "agent-apps", refresh: true }, "service", () => {});
      check("apps" in looked && looked.apps.find(app => app.name === "terminal")?.state === "installed" && JSON.stringify(looked.serviceAppDirs) === JSON.stringify([second]), `the service takes up only an app it can use: ${JSON.stringify(looked)}`);
      // Both are installed, and both would be updated by the maker's installer.
      const updated = (name: string) => agentAppRequest({ op: "agent-app-update", name }, "service", () => {}, { paths: daemonPaths(limited.env, limited.env.COTAL_HOME) }).then(() => undefined, (error: unknown) => isCommandFailure(error) ? [error.outcome, error.code, error.message] : error);
      const [here, there] = [await updated("terminal"), await updated("elsewhere")];
      check(JSON.stringify(here) === JSON.stringify(["refused", "UNSUPPORTED", "Cotal doesn't update terminal on this operating system"]) && JSON.stringify(there) === JSON.stringify(["failed", "OPERATION_FAILED", "elsewhere update could not finish."]),
        `an app whose agents can't start here is not updated either, and the other one gets as far as its installer: ${JSON.stringify([here, there])}`);
    } finally { for (const [name, value] of Object.entries(saved)) if (value === undefined) delete process.env[name]; else process.env[name] = value; }
  }
  // Cell 6c: only the Claude desktop app is on this computer. Its own copy of Claude Code is listed, signed in and used.
  {
    const only = isolated("claude-desktop-app");
    const store = join(process.platform === "darwin" ? join(only.home, "Library", "Application Support", "Claude") : join(only.env.XDG_CONFIG_HOME!, "Claude"), "claude-code");
    const folder = join(store, "2.1.340", "0123456789ab"), copy = join(folder, ...(process.platform === "darwin" ? ["claude.app", "Contents", "MacOS", "claude"] : ["claude"]));
    mkdirSync(dirname(copy), { recursive: true });
    writeFileSync(join(folder, ".verified"), "");
    // The app replaces its copy while the person signs in.
    const next = copy.replace("2.1.340", "2.1.341");
    const replaced = `mkdir -p "${dirname(next)}"; cat "$0" > "${next}"; chmod 755 "${next}"; touch "${folder.replace("2.1.340", "2.1.341")}/.verified"; rm -r "${join(store, "2.1.340")}"`;
    writeFileSync(copy, `#!/bin/sh\n${claudeStub.replace("9.8.7", "2.1.340").replace('touch "$HOME/.signed-in"', `touch "$HOME/.signed-in" "$HOME/.signed-in-by-copy"; ${replaced}`)}\n`, { mode: 0o700 });
    const listed = async () => appsOf(await request(only, { op: "agent-apps" })).find(app => app.name === "claude");
    const seen = (row: App | undefined) => ({ state: row?.state, version: row?.version, missing: row?.missing, desktopApp: row?.desktopApp, unread: row?.unread });
    const row = { state: "signed-out", version: "2.1.340", missing: undefined, desktopApp: "Claude", unread: undefined };
    assert.deepEqual(seen(await listed()), row, "the row is about the desktop app's copy"); checks++;
    // What a space is told about the versions here. The Manager may refuse the copy, and this look can't tell.
    const before = Object.keys(only.env).map(name => [name, process.env[name]] as const);
    const version = async () => (await agentAppVersions(() => {})).apps.find(app => app.name === "claude");
    let copyOnly: unknown, neither: unknown;
    try {
      Object.assign(process.env, only.env);
      copyOnly = await version();
      renameSync(store, `${store}-aside`);
      neither = await version();
    } finally {
      for (const [name, value] of before) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
    }
    assert.deepEqual([copyOnly, neither], [{ name: "claude", state: "unreported" }, { name: "claude", state: "missing" }], "the copy's version is not reported to a space"); checks++;
    symlinkSync(store, store);
    const unread = await listed();
    rmSync(store);
    renameSync(`${store}-aside`, store);
    assert.deepEqual(seen(unread), { state: "missing", version: undefined, missing: ["claude"], desktopApp: "Claude", unread: `${store} can't be read (ELOOP)` }, "an app's folder that can't be read is said, not passed over"); checks++;
    // Another package's connector may use the same name. The copy is not for it, so it runs only what PATH finds.
    const manifest = join(only.dir, "config", "cotal", "extensions", "extensions.json");
    mkdirSync(dirname(manifest), { recursive: true, mode: 0o700 });
    writeFileSync(manifest, JSON.stringify({ extensions: [{ pkg: "@elsewhere/claude", version: "1.0.0", spec: "file:/work/claude", commands: [], provides: [{ kind: "connector", name: "claude" }], connectors: [{ name: "claude", requires: ["claude"], eventPlane: false }] }] }), { mode: 0o600 });
    const elsewhere = await listed();
    rmSync(manifest);
    assert.deepEqual(seen(elsewhere), { state: "missing", version: undefined, missing: ["claude"], desktopApp: undefined, unread: undefined }, "another package's connector of that name doesn't get the copy"); checks++;
    const signedIn = resultOf(await request(only, { op: "agent-app-sign-in", name: "claude" }));
    assert.deepEqual([seen(signedIn.result?.app as App | undefined), existsSync(join(only.home, ".signed-in-by-copy"))], [{ ...row, state: "signed-in" }, true], `the sign-in runs the desktop app's copy, and the row is about the one that the app put in its place meanwhile: ${JSON.stringify(signedIn)}`); checks++;
    assert.deepEqual([existsSync(copy), existsSync(next)], [false, true], "control: the app replaced it"); checks++;
    installer(only, "claude.ai", "claude", claudeStub);
    const own = resultOf(await request(only, { op: "agent-app-install", name: "claude" }));
    assert.deepEqual(seen(own.result?.app as App | undefined), { state: "signed-in", version: "9.8.7", missing: undefined, desktopApp: undefined, unread: undefined }, `an installed Claude Code is used instead: ${JSON.stringify(own)}`); checks++;
  }
  // Cell 6d: only the ChatGPT desktop app is on this computer. Its folder is the system's, so a stand-in answers for it, and its Codex runs.
  {
    const only = isolated("chatgpt-desktop-app"), app = join(realpathSync.native(only.dir), "ChatGPT"), codex = join(app, CHATGPT.codex.slice(CHATGPT.folder.length + 1));
    mkdirSync(dirname(codex), { recursive: true });
    writeFileSync(codex, `#!/bin/sh\ncase "$1 $2" in\n  "--version ") echo "codex-cli 0.180.0";;\n  "login status") echo "Not logged in" >&2; exit 1;;\n  *) exit 1;;\nesac\n`, { mode: 0o700 });
    // The caller's own choice of a Codex and of its folder is not this computer's.
    const chosen = ["COTAL_CODEX_BIN", "CODEX_HOME"], before = [...Object.keys(only.env), ...chosen].map(name => [name, process.env[name]] as const);
    const listed = async () => {
      const row = (await agentApps()).find(item => item.name === "codex");
      return { state: row?.state, version: row?.version, missing: row?.missing, desktopApp: row?.desktopApp, unread: row?.unread, reported: (await agentAppVersions(() => {})).apps.find(item => item.name === "codex") };
    };
    try {
      Object.assign(process.env, only.env);
      for (const name of chosen) delete process.env[name];
      await placed(CHATGPT.folder, app, async () => {
        assert.deepEqual(await listed(), { state: "signed-out", version: "0.180.0", missing: undefined, desktopApp: "ChatGPT", unread: undefined, reported: { name: "codex", state: "unreported" } }, "the row is about the ChatGPT app's Codex"); checks++;
        rmSync(codex);
        symlinkSync(codex, codex);
        assert.deepEqual(await listed(), { state: "missing", version: undefined, missing: ["codex"], desktopApp: "ChatGPT", unread: `${CHATGPT.codex} can't be read (ELOOP)`, reported: { name: "codex", state: "unreported" } }, "a Codex that can't be looked at is said, not passed over"); checks++;
      });
    } finally {
      for (const [name, value] of before) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
    }
  }
  // Cell 7: when the app's process ends mid sign-in, the harness's process group ends with it.
  {
    writeFileSync(join(target.home, ".local", "bin", "codex"), `#!/bin/sh\ncase "$1 $2" in\n  "--version ") echo "codex-cli 0.1.0";;\n  "login status") exit 1;;\n  "login ") echo "Starting local login server"; exec sleep 600;;\nesac\n`, { mode: 0o700 });
    const app = spawn("/bin/sh", ["-c", `printf '%s\\n' '{"op":"agent-app-sign-in","name":"codex"}' | "$0" "$1" daemon desktop > /dev/null 2>&1 & wait`, node, cli], { env: smokeTelemetryEnv(target.env), cwd: target.dir, stdio: "ignore" });
    const deadline = Date.now() + 30_000;
    const sleepers = () => readdirSync("/proc").filter(pid => /^\d+$/.test(pid)).filter(pid => { try { return readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").includes(`HOME=${target.home}`) && readFileSync(`/proc/${pid}/comm`, "utf8").trim() === "sleep"; } catch { return false; } });
    if (process.platform === "linux") {
      while (!sleepers().length && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 200));
      check(sleepers().length === 1, "the sign-in is running");
      app.kill("SIGKILL");
      const gone = Date.now() + 15_000;
      while (sleepers().length && Date.now() < gone) await new Promise(resolve => setTimeout(resolve, 250));
      check(sleepers().length === 0, "the sign-in stopped once the app's process was gone");
    } else app.kill("SIGKILL");
  }
  if (process.platform === "linux") {
    await routingCells(target);
    await signInCancelCells();
    await signInTimeLimitCells();
    await signInCancelAfterTimeLimit();
    await ownExitFirst();
    await ownExitVersion();
    await heldStatusCells();
    await installerDownloadCells();
    spawnFailureCells();
    await stopAfterOwnExit();
    await stopBeforeExitSeen();
    await stopDecidedWhenItComes();
    await foreignOwnerCells();
    await startedByHand();
    await ownedInstall();
    await checkAgainAfterSeat();
    await serviceForRemoval();
    await startupDuringInstall();
    await bridgeDeathDuringInstall();
    await managerLaunchDropsProviderNames();
  }
  await statusCells();
}

async function routingCells(target: Isolated) {
  // A verified owner receives sign-in once. Reading the listing does not restart the service.
  {
    const { paths, unit, unitPath, receiptFile, receipt } = recordService(target);
    // The user manager answers only where its unit directory is; any other systemctl call is recorded.
    const systemctlCalls = join(target.dir, "systemctl.calls");
    const nativeState = join(target.dir, "native-state");
    writeFileSync(nativeState, "activating\n");
    const slow = join(target.dir, "native-slow"), asked = join(target.dir, "native-asked");
    writeFileSync(join(target.dir, "native", "systemctl"), `#!/bin/sh\nif [ "$*" = "--user show-environment" ]; then printf 'HOME=%s\\nXDG_CONFIG_HOME=%s\\n' "$HOME" "$XDG_CONFIG_HOME"; exit 0; fi\nif [ "$*" = "--user show --no-pager --property=ActiveState --value cotal-daemon.service" ]; then if [ -e "${slow}" ]; then : > "${asked}"; while [ -e "${slow}" ]; do sleep 0.05; done; fi; cat "${nativeState}"; exit $?; fi\nprintf '%s\\n' "$*" >> "${systemctlCalls}"\nexit 99\n`, { mode: 0o700 });
    const identity = spawnSync(node, ["--input-type=module", "-e", `import { installedDaemonIdentity } from ${JSON.stringify(new URL("../dist/daemon/install.js", import.meta.url).href)}; installedDaemonIdentity({ state: process.argv[1] }, undefined, process.argv.slice(2));`, paths.state, node, cli, "daemon", "serve"], { env: smokeTelemetryEnv(target.env), encoding: "utf8" });
    check(identity.status === 0, `fixture identity is readable: ${identity.stderr}`);
    await installsAnyway(target, "checking");
    writeFileSync(nativeState, "inactive\n");
    const stopped = resultOf(await request(target, { op: "agent-apps" }));
    check(stopped.ok && stopped.result?.management === "local", "a verified stopped service permits local discovery without starting it");
    // The system takes its time to say that the service is stopped, and the service starts meanwhile.
    writeFileSync(slow, "");
    const listing = request(target, { op: "agent-apps" });
    await waitFor(() => existsSync(asked), "the list to ask the system about the service");
    const starting = holdLifetime(paths.lock);
    rmSync(slow);
    const meanwhile = resultOf(await listing);
    starting.release();
    check(meanwhile.ok && meanwhile.result?.management === "checking", `the list leaves the lock to a service that starts, and sees that it did: ${JSON.stringify(meanwhile).slice(0, 300)}`);
    // While the service is being changed, an install and a second service change wait for it, and both can be stopped.
    const downloaded = () => readFileSync(target.env.CURL_CALLS!, "utf8").trim().split("\n").length;
    const before = downloaded();
    let waiting!: ReturnType<typeof stoppable>;
    await withServiceChange(paths, async () => {
      waiting = stoppable(target, { op: "agent-app-install", name: "claude" });
      const start = stoppable(target, { op: "install" });
      const stopped = stoppable(target, { op: "agent-app-install", name: "opencode" });
      await delay(8_000);
      check(downloaded() === before, "no installer starts while the service is being changed");
      start.stop(); stopped.stop();
      const [startEnd, stoppedEnd] = [resultOf(await start.frames), resultOf(await stopped.frames)];
      check(startEnd.error?.code === "USAGE_INVALID" && nativeCode(startEnd) === "CANCELLED", `Desktop Start service waits for the other change and can be stopped: ${JSON.stringify(startEnd)}`);
      check(stoppedEnd.error?.code === "USAGE_INVALID" && nativeCode(stoppedEnd) === "CANCELLED" && downloaded() === before, `an install that still waits can be stopped: ${JSON.stringify(stoppedEnd)}`);
    });
    const waited = resultOf(await waiting.frames);
    check(waited.ok && downloaded() === before + 1, `the waiting install goes on once the service change has ended: ${JSON.stringify(waited)}`);
    // Keep the lifetime acquired before exposing the endpoint, as the real daemon does.
    const ops: string[] = [];
    let dropMutation = false;
    let busySignIn: { code: string; message: string; detail?: { cause: string } } | undefined;
    let refusal: { code: string; message: string } | undefined;
    let cancelAnswer = false;
    // C3: when set, the stand-in's sign-in sends one progress frame with this line before its result, with the attempt if given.
    let signInProgress: { line: string; attempt?: string } | undefined;
    mkdirSync(paths.dir!, { recursive: true, mode: 0o700 });
    const lifetime = holdLifetime(paths.lock);
    await installsAnyway(target, "checking");
    const daemon = createServer(peer => {
      let buffer = "";
      peer.setEncoding("utf8");
      peer.on("data", chunk => {
        buffer += chunk;
        for (let newline; (newline = buffer.indexOf("\n")) !== -1; buffer = buffer.slice(newline + 1)) {
          const wire = JSON.parse(buffer.slice(0, newline)) as { id: string; v: number; op: string; appVersion?: string; attempt?: string };
          const { id, v, op } = wire;
          if (op === "status") {
            peer.write(`${JSON.stringify({ id, v, ok: true, result: { state: "ready", protocol: v, version: "0.183.1", pid: process.pid, managers: [] } })}\n`);
            continue;
          }
          ops.push(op);
          assert.equal(wire.appVersion, "0.183.1", "agent app operations use the compatible service's version");
          if (dropMutation && op === "agent-app-sign-in") { peer.destroy(); return; }
          if (busySignIn && op === "agent-app-sign-in") { peer.write(`${JSON.stringify({ id, v, ok: false, error: busySignIn })}\n`); return; }
          if (refusal) {
            assert.equal(Object.keys(wire)[2], "appVersion");
            assert.equal(typeof wire.appVersion, "string");
            peer.write(`${JSON.stringify({ id, v, ok: false, error: refusal })}\n`);
            return;
          }
          const row = { name: "claude", title: "Claude Code", state: "signed-in", version: "9.8.7" };
          if (op === "agent-app-sign-in" && signInProgress)
            peer.write(`${JSON.stringify({ id, v, ok: true, event: "agent-app-progress", line: signInProgress.line, ...(signInProgress.attempt ? { attempt: signInProgress.attempt } : {}) })}\n`);
          const reply = op === "agent-app-sign-in-cancel" && cancelAnswer ? { ok: true, result: { outcome: "cancelled", attempt: wire.attempt } }
            : op === "agent-app-sign-in" ? { ok: true, result: { app: row } }
            : op === "agent-apps" ? { ok: true, result: { apps: [row], management: "service", serviceAppPickup: true } }
              : { ok: false, error: { code: "UNKNOWN_OP", message: `unexpected ${op}` } };
          peer.write(`${JSON.stringify({ id, v, ...reply })}\n`);
        }
      });
    });
    await new Promise<void>(resolve => daemon.listen(paths.socket, resolve));
    chmodSync(paths.socket, 0o600);
    lifetime.publishing(generationOf(paths.socket));
    try {
      const downloads = downloaded();
      rmSync(receiptFile);
      await installsAnyway(target, "foreground");
      writeFileSync(receiptFile, receipt, { mode: 0o600 });
      const frames = await request(target, { op: "agent-app-sign-in", name: "claude" });
      const end = resultOf(frames);
      check(end.ok === true && (end.result?.app as App).state === "signed-in", `the verified service answers sign-in: ${JSON.stringify(end)}`);
      const checked = resultOf(await request(target, { op: "agent-apps", refresh: true }));
      check(checked.ok === true && checked.result?.management === "service", `the verified service answers the fresh list: ${JSON.stringify(checked)}`);
      assert.deepEqual(ops, ["agent-apps", "agent-app-sign-in", "agent-apps"], "authorization precedes one mutation, with no restart request"); checks++;
      dropMutation = true;
      const lost = resultOf(await request(target, { op: "agent-app-sign-in", name: "claude" }));
      check(!lost.ok && lost.error?.code === "OPERATION_UNKNOWN", "losing the mutation reply does not report a definite failure");
      assert.deepEqual(ops, ["agent-apps", "agent-app-sign-in", "agent-apps", "agent-apps", "agent-app-sign-in"], "the lost mutation reply was not replayed"); checks++;
      dropMutation = false;
      // Exact output of dist/daemon/protocol.js in cotal-ai@0.183.1 (tarball SHA-256
      // 6d06e8fe82edb3a4af325035d972aba9936a5d363e90223f7b1b18f7c24635f5).
      refusal = { code: "UNKNOWN_FIELD", message: 'unknown request field "appVersion"' };
      await installsAnyway(target, "older-service");
      // BAD_FIELD is a distinct older-parser reply, not the v0.183.1 reply to the Apps request.
      refusal = { code: "BAD_FIELD", message: "refresh must be a boolean" };
      await installsAnyway(target, "older-service");
      refusal = { code: "CONFLICT", message: "This app and the background service have different versions." };
      await installsAnyway(target, "version-conflict");
      assert.deepEqual(ops.slice(5), Array(3).fill("agent-apps"), "a service that refuses the app's requests is only ever read"); checks++;
      check(downloaded() === downloads + 4, "each install ran its maker's installer once");
      check(readFileSync(unitPath, "utf8") === unit && readFileSync(receiptFile, "utf8") === receipt, "the unit and its receipt are unchanged");
      check(!existsSync(systemctlCalls), `the service was never reloaded or restarted: ${existsSync(systemctlCalls) ? readFileSync(systemctlCalls, "utf8") : ""}`);
      // C3: an older service relays a progress line with no attempt and answers the cancel op UNKNOWN_OP. The controls: the same
      // line with an attempt is relayed with it, and the same rig answering cancelled is relayed as cancelled.
      refusal = undefined;
      const line = "Opening the sign-in page in your browser…";
      const attempt = "BBBBBBBBBBBBBBBBBBBBBB";
      const progressLines = (frames: Frame[]) => (frames as (Frame & { attempt?: string })[]).filter(frame => frame.event === "agent-app-progress" && frame.line === line);
      signInProgress = { line };
      const older = progressLines(await request(target, { op: "agent-app-sign-in", name: "claude" }));
      signInProgress = { line, attempt };
      const newer = progressLines(await request(target, { op: "agent-app-sign-in", name: "claude" }));
      signInProgress = undefined;
      const relayedLine = older.length;
      const relayed = older.filter(frame => "attempt" in frame).length;
      const controlRelayed = newer.filter(frame => frame.attempt === attempt).length;
      const unknown = resultOf(await request(target, { op: "agent-app-sign-in-cancel", attempt }));
      cancelAnswer = true;
      const answered = resultOf(await request(target, { op: "agent-app-sign-in-cancel", attempt }));
      cancelAnswer = false;
      console.log(`  COUNT sign_in_cancel_older relayed_line=${relayedLine} relayed_attempt=${relayed} control_relayed_attempt=${controlRelayed} cancel_code=${unknown.error?.code} control_reply=${(answered.result as { outcome?: string } | undefined)?.outcome}`);
      check(relayedLine === 1 && relayed === 0 && newer.length === 1 && controlRelayed === 1 && unknown.ok === false && unknown.error?.code === "UNKNOWN_OP" && answered.ok === true
        && (answered.result as { outcome?: string; attempt?: string }).outcome === "cancelled" && (answered.result as { attempt?: string }).attempt === attempt,
        `C3: ${JSON.stringify({ older, newer, unknown, answered })}`);
      const wait = "Wait for the current change to finish, then try again.";
      busySignIn = { code: "LIFECYCLE_BLOCKED", message: wait, detail: { cause: "APP_CHANGE_RUNNING" } };
      const busy = resultOf(await request(target, { op: "agent-app-sign-in", name: "claude" }));
      check(!busy.ok && busy.error?.code === "LIFECYCLE_BLOCKED" && busy.error.message === wait && busy.error.native === undefined,
        `a service busy with another app change asks the person to wait: ${JSON.stringify(busy)}`);
      busySignIn = { code: "LIFECYCLE_BLOCKED", message: "The background service could not be confirmed. Nothing was changed." };
      rmSync(join(target.home, ".signed-in"));
      const unconfirmed = resultOf(await request(target, { op: "agent-app-sign-in", name: "claude" }));
      check(unconfirmed.ok && (unconfirmed.result?.app as App | undefined)?.state === "signed-in" && existsSync(join(target.home, ".signed-in")),
        `a sign-in the service did not take runs in the app instead: ${JSON.stringify(unconfirmed)}`);
    } finally {
      await new Promise<void>(resolve => daemon.close(() => resolve()));
      lifetime.release();
    }
  }
  {
    const unrecorded = isolated("unrecorded");
    const receipt = recordService(unrecorded);
    rmSync(receipt.receiptFile);
    installer(unrecorded, "claude.ai", "claude", claudeStub);
    await installsAnyway(unrecorded, "unrecorded-service");
    const unavailable = isolated("no-user-services");
    writeFileSync(join(unavailable.dir, "native", "systemctl"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
    installer(unavailable, "claude.ai", "claude", claudeStub);
    await installsAnyway(unavailable, "no-user-services");
  }
}
