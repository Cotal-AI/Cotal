#define WIN32_LEAN_AND_MEAN
#define _WIN32_WINNT 0x0A00
#define NAPI_VERSION 8
#include <windows.h>
#include <sddl.h>
#include <node_api.h>
#include <limits.h>
#include <stdint.h>
#include <stdio.h>
#include <tlhelp32.h>
#include <wchar.h>

int cotal_job_counts(HANDLE job, DWORD *active, DWORD *assigned, DWORD *count);
wchar_t *cotal_win32_string(napi_env env, napi_value value, int block);

// The keeper and the console launcher each retain one handle until process exit. Their handle
// numbers cannot be recycled in those processes, and neither handle is inheritable.
static HANDLE owned_job;

static napi_value error(napi_env env, const char *reason) {
  napi_throw_error(env, NULL, reason);
  return NULL;
}

static napi_value windows_error(napi_env env, const char *reason) {
  char text[180];
  snprintf(text, sizeof(text), "%s (Windows error %lu)", reason, (unsigned long)GetLastError());
  return error(env, text);
}

/* The name is global so that a Manager in another session of this user finds the job. Any user may create a
 * job there: Windows asks for SeCreateGlobalPrivilege only for file mappings and symbolic links. */
static int job_name(napi_env env, napi_value value, wchar_t name[64]) {
  static const wchar_t prefix[] = L"Global\\CotalWork-";
  size_t length, first = (sizeof(prefix) / sizeof(*prefix)) - 1;
  return napi_get_value_string_utf16(env, value, (char16_t *)name, 64, &length) == napi_ok &&
    length == first + 32 && wcsncmp(name, prefix, first) == 0 && wcsspn(name + first, L"0123456789abcdef") == 32;
}

static int valid_limits(HANDLE job) {
  JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits;
  if (!QueryInformationJobObject(job, JobObjectExtendedLimitInformation, &limits, sizeof(limits), NULL)) return 0;
  if (limits.BasicLimitInformation.LimitFlags == JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE) return 1;
  SetLastError(ERROR_INVALID_DATA);
  return 0;
}

static napi_value handle_number(napi_env env, HANDLE handle) {
  napi_value value;
  return napi_create_bigint_uint64(env, (uint64_t)(uintptr_t)handle, &value) == napi_ok ? value : NULL;
}

static napi_value create_work_job(napi_env env, napi_callback_info info) {
  size_t argc = 2, length;
  napi_value args[2];
  wchar_t name[64], sid[192], dacl[240];
  if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok || argc != 2 || !job_name(env, args[0], name) || owned_job ||
      napi_get_value_string_utf16(env, args[1], (char16_t *)sid, 192, &length) != napi_ok ||
      length < 5 || length >= 191 || wcsncmp(sid, L"S-1-", 4) != 0 || wcsspn(sid + 4, L"0123456789-") != length - 4)
    return error(env, "cannot create this Windows work job");
  if (swprintf(dacl, sizeof(dacl) / sizeof(*dacl), L"D:P(A;;GA;;;SY)(A;;GA;;;%ls)", sid) < 0)
    return error(env, "the Windows work job's access rules are too long");
  PSECURITY_DESCRIPTOR descriptor;
  if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(dacl, SDDL_REVISION_1, &descriptor, NULL))
    return windows_error(env, "cannot set the Windows work job's access rules");
  SECURITY_ATTRIBUTES sec = { sizeof(sec), descriptor, FALSE };
  SetLastError(ERROR_SUCCESS);
  HANDLE job = CreateJobObjectW(&sec, name);
  DWORD created = GetLastError();
  LocalFree(descriptor);
  if (!job) { SetLastError(created); return windows_error(env, "cannot create the Windows work job"); }
  if (created == ERROR_ALREADY_EXISTS) {
    CloseHandle(job);
    return error(env, "the Windows work job name is already in use");
  }
  JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits = {0};
  limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
  if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, &limits, sizeof(limits)) || !valid_limits(job)) {
    DWORD code = GetLastError();
    CloseHandle(job);
    SetLastError(code);
    return windows_error(env, "cannot set the Windows work job's limits");
  }
  owned_job = job;
  return handle_number(env, job);
}

static int number_property(napi_env env, napi_value holder, const char *name, uint64_t *number) {
  napi_value value;
  bool exact;
  return napi_get_named_property(env, holder, name, &value) == napi_ok &&
    napi_get_value_bigint_uint64(env, value, number, &exact) == napi_ok && exact && *number != 0;
}

// A holder that ended, or whose PID another process has by now, leaves the proof to the other holder.
static const char *duplicate_holder(napi_env env, napi_value holder, HANDLE *job) {
  uint64_t pid, token, remote;
  *job = NULL;
  if (!number_property(env, holder, "pid", &pid) || pid > INT32_MAX ||
      !number_property(env, holder, "token", &token) ||
      !number_property(env, holder, "handle", &remote) || remote >= UINTPTR_MAX)
    return "the Windows work holder record is malformed";
  HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_DUP_HANDLE | SYNCHRONIZE, FALSE, (DWORD)pid);
  if (!process) return GetLastError() == ERROR_INVALID_PARAMETER ? NULL : "a Windows work holder cannot be read";
  FILETIME start, exit_time, kernel, user;
  const char *reason = NULL;
  if (!GetProcessTimes(process, &start, &exit_time, &kernel, &user)) reason = "a Windows work holder's identity cannot be read";
  else if ((((uint64_t)start.dwHighDateTime << 32) | start.dwLowDateTime) != token) reason = "a Windows work holder PID was reused";
  else {
    DWORD state = WaitForSingleObject(process, 0);
    if (state == WAIT_TIMEOUT && !DuplicateHandle(process, (HANDLE)(uintptr_t)remote, GetCurrentProcess(), job, 0, FALSE, DUPLICATE_SAME_ACCESS))
      state = WaitForSingleObject(process, 0);
    if (!*job && state != WAIT_OBJECT_0) reason = "a Windows work holder's job handle cannot be read";
  }
  CloseHandle(process);
  return reason;
}

static const char *read_job(napi_env env, napi_callback_info info, HANDLE *job, int joining) {
  size_t argc = 3;
  napi_value args[3];
  wchar_t name[64];
  HANDLE keeper = NULL, launcher = NULL, named = NULL;
  *job = NULL;
  if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok || argc != (joining ? 2u : 3u) || !job_name(env, args[0], name))
    return "the Windows work job identity is malformed";
  const char *keeper_reason = duplicate_holder(env, args[1], &keeper);
  const char *launcher_reason = joining ? NULL : duplicate_holder(env, args[2], &launcher);
  HANDLE retained = keeper ? keeper : launcher;
  const char *reason = NULL;
  if (!retained) reason = keeper_reason ? keeper_reason : launcher_reason ? launcher_reason : "neither Windows work holder can prove the job's identity";
  else {
    named = OpenJobObjectW(JOB_OBJECT_QUERY, FALSE, name);
    if (!named || !CompareObjectHandles(named, retained) || (keeper && launcher && !CompareObjectHandles(keeper, launcher)))
      reason = "Windows work job handles do not match the recorded job";
    else if (!valid_limits(retained)) reason = "the Windows work job's limits cannot be confirmed";
  }
  if (!reason) *job = retained;
  if (keeper && keeper != *job) CloseHandle(keeper);
  if (launcher && launcher != *job) CloseHandle(launcher);
  if (named) CloseHandle(named);
  return reason;
}

static napi_value join_work_job(napi_env env, napi_callback_info info) {
  HANDLE job;
  if (owned_job) return error(env, "this process already holds a Windows work job");
  const char *reason = read_job(env, info, &job, 1);
  if (reason) return error(env, reason);
  if (!AssignProcessToJobObject(job, GetCurrentProcess())) {
    DWORD code = GetLastError();
    CloseHandle(job);
    SetLastError(code);
    return windows_error(env, "cannot join the Windows work job");
  }
  owned_job = job;
  return handle_number(env, job);
}

static napi_value count_job(napi_env env, HANDLE job) {
  DWORD active, assigned, listed;
  if (!job) return error(env, "the retained Windows work job is closed");
  if (!cotal_job_counts(job, &active, &assigned, &listed)) return windows_error(env, "cannot read the Windows work job's membership");
  napi_value result, value;
  if (napi_create_object(env, &result) != napi_ok) return NULL;
  const char *names[] = { "active", "assigned", "listed" };
  DWORD counts[] = { active, assigned, listed };
  for (int i = 0; i < 3; i++) {
    if (napi_create_uint32(env, counts[i], &value) != napi_ok || napi_set_named_property(env, result, names[i], value) != napi_ok) return NULL;
  }
  return result;
}

static napi_value count_owned_job(napi_env env, napi_callback_info info) {
  (void)info;
  return count_job(env, owned_job);
}

static HANDLE *borrowed_job(napi_env env, napi_callback_info info) {
  napi_value self;
  HANDLE *job = NULL;
  if (napi_get_cb_info(env, info, NULL, NULL, &self, NULL) != napi_ok || napi_unwrap(env, self, (void **)&job) != napi_ok)
    error(env, "invalid retained Windows work job");
  return job;
}

static napi_value count_borrowed(napi_env env, napi_callback_info info) {
  HANDLE *job = borrowed_job(env, info);
  return job ? count_job(env, *job) : NULL;
}

static napi_value terminate_borrowed(napi_env env, napi_callback_info info) {
  HANDLE *job = borrowed_job(env, info);
  if (!job) return NULL;
  if (!*job) return error(env, "the retained Windows work job is closed");
  if (!TerminateJobObject(*job, 197)) return windows_error(env, "cannot stop the Windows work job");
  napi_value result;
  return napi_get_undefined(env, &result) == napi_ok ? result : NULL;
}

static napi_value close_borrowed(napi_env env, napi_callback_info info) {
  HANDLE *job = borrowed_job(env, info);
  if (!job) return NULL;
  if (*job) { CloseHandle(*job); *job = NULL; }
  napi_value result;
  return napi_get_undefined(env, &result) == napi_ok ? result : NULL;
}

static void finalize_borrowed(napi_env env, void *data, void *hint) {
  (void)env;
  (void)hint;
  HANDLE *job = data;
  if (*job) CloseHandle(*job);
  HeapFree(GetProcessHeap(), 0, job);
}

static napi_value open_work_job(napi_env env, napi_callback_info info) {
  HANDLE handle;
  const char *reason = read_job(env, info, &handle, 0);
  if (reason) return error(env, reason);
  HANDLE *job = HeapAlloc(GetProcessHeap(), 0, sizeof(*job));
  if (!job) { CloseHandle(handle); return error(env, "cannot retain the Windows work job"); }
  *job = handle;
  napi_value result;
  if (napi_create_object(env, &result) != napi_ok || napi_wrap(env, result, job, finalize_borrowed, NULL, NULL) != napi_ok) {
    finalize_borrowed(env, job, NULL);
    return NULL;
  }
  napi_property_descriptor methods[] = {
    { "counts", NULL, count_borrowed, NULL, NULL, NULL, napi_default, NULL },
    { "terminate", NULL, terminate_borrowed, NULL, NULL, NULL, napi_default, NULL },
    { "close", NULL, close_borrowed, NULL, NULL, NULL, napi_default, NULL },
  };
  return napi_define_properties(env, result, 3, methods) == napi_ok ? result : NULL;
}

static DWORD create_work_child(wchar_t *const args[4], PROCESS_INFORMATION *child) {
  STARTUPINFOW startup = {0};
  startup.cb = sizeof(startup);
  // ConPTY attaches the launcher to its console but does not make the launcher's standard handles
  // inheritable. Supply explicit inheritable copies for console and redirected launches alike.
  DWORD ids[3] = { STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, STD_ERROR_HANDLE };
  HANDLE streams[3] = {NULL, NULL, NULL};
  DWORD status = ERROR_SUCCESS;
  for (size_t i = 0; i < 3; i++) {
    HANDLE std = GetStdHandle(ids[i]);
    if (std && std != INVALID_HANDLE_VALUE && !DuplicateHandle(GetCurrentProcess(), std, GetCurrentProcess(), &streams[i], 0, TRUE, DUPLICATE_SAME_ACCESS)) {
      status = GetLastError(); break;
    }
  }
  startup.dwFlags = STARTF_USESTDHANDLES;
  startup.hStdInput = streams[0];
  startup.hStdOutput = streams[1];
  startup.hStdError = streams[2];
  if (status == ERROR_SUCCESS && !CreateProcessW(args[0], args[1], NULL, NULL, TRUE, CREATE_UNICODE_ENVIRONMENT | CREATE_SUSPENDED,
                                                  args[3], args[2], &startup, child)) status = GetLastError();
  for (size_t i = 0; i < 3; i++) if (streams[i]) CloseHandle(streams[i]);
  if (status != ERROR_SUCCESS) return status;
  BOOL member = FALSE;
  if (!IsProcessInJob(child->hProcess, owned_job, &member)) status = GetLastError();
  else if (!member) status = ERROR_INVALID_DATA;
  else if (ResumeThread(child->hThread) == (DWORD)-1) status = GetLastError();
  CloseHandle(child->hThread);
  if (status != ERROR_SUCCESS) { TerminateProcess(child->hProcess, 197); CloseHandle(child->hProcess); }
  return status;
}

// Invoke from the console launcher only. Let the command own input and ignore console control in
// this process with a handler, rather than inheriting the ignore-Ctrl-C flag into the command.
static BOOL WINAPI launcher_control(DWORD control) {
  return control == CTRL_C_EVENT || control == CTRL_BREAK_EVENT;
}

static napi_value run_work_command(napi_env env, napi_callback_info info) {
  size_t argc = 4;
  napi_value args[4], result;
  wchar_t *strings[4];
  if (!owned_job || napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok || argc != 4)
    return error(env, "the Windows work command needs a job, executable, arguments, directory and environment");
  int complete = 1;
  for (size_t i = 0; i < 4; i++) {
    strings[i] = cotal_win32_string(env, args[i], i == 3);
    if (!strings[i]) complete = 0;
  }
  PROCESS_INFORMATION child = {0};
  DWORD status = ERROR_INVALID_PARAMETER;
  if (complete) {
    DWORD console_mode;
    BOOL has_console = GetConsoleMode(GetStdHandle(STD_INPUT_HANDLE), &console_mode) || GetConsoleMode(GetStdHandle(STD_OUTPUT_HANDLE), &console_mode);
    if (!has_console || (SetConsoleCtrlHandler(NULL, FALSE) && SetConsoleCtrlHandler(launcher_control, TRUE)))
      status = create_work_child(strings, &child);
    else status = GetLastError();
  }
  for (size_t i = 0; i < 4; i++) if (strings[i]) HeapFree(GetProcessHeap(), 0, strings[i]);
  if (status != ERROR_SUCCESS) { SetLastError(status); return windows_error(env, "cannot start the Windows work command in its console and job"); }
  DWORD exit_code = 0;
  BOOL done = WaitForSingleObject(child.hProcess, INFINITE) == WAIT_OBJECT_0 && GetExitCodeProcess(child.hProcess, &exit_code);
  status = GetLastError();
  CloseHandle(child.hProcess);
  if (!done) { SetLastError(status); return windows_error(env, "cannot read the Windows work command's exit code"); }
  return napi_create_uint32(env, exit_code, &result) == napi_ok ? result : NULL;
}

static napi_value exit_work_launcher(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value arg;
  uint32_t code;
  if (napi_get_cb_info(env, info, &argc, &arg, NULL, NULL) != napi_ok || argc != 1 || napi_get_value_uint32(env, arg, &code) != napi_ok)
    return error(env, "the Windows work launcher exit code is invalid");
  ExitProcess(code);
}

static napi_value work_parent_pid(napi_env env, napi_callback_info info) {
  (void)info;
  HANDLE snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
  if (snapshot == INVALID_HANDLE_VALUE) return windows_error(env, "cannot read the Windows launch parent");
  PROCESSENTRY32W entry = {0};
  entry.dwSize = sizeof(entry);
  DWORD pid = GetCurrentProcessId(), parent = 0;
  for (BOOL item = Process32FirstW(snapshot, &entry); item; item = Process32NextW(snapshot, &entry)) {
    if (entry.th32ProcessID == pid) { parent = entry.th32ParentProcessID; break; }
  }
  CloseHandle(snapshot);
  if (!parent) return error(env, "the Windows launch parent is unavailable");
  napi_value result;
  return napi_create_uint32(env, parent, &result) == napi_ok ? result : NULL;
}

static napi_value publish_work_record(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value args[2], result;
  if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok || argc != 2)
    return error(env, "the Windows work record needs a source and destination");
  wchar_t *source = cotal_win32_string(env, args[0], 0), *dest = cotal_win32_string(env, args[1], 0);
  BOOL moved = source && dest && MoveFileExW(source, dest, MOVEFILE_WRITE_THROUGH);
  DWORD status = source && dest ? GetLastError() : ERROR_INVALID_PARAMETER;
  if (source) HeapFree(GetProcessHeap(), 0, source);
  if (dest) HeapFree(GetProcessHeap(), 0, dest);
  if (!moved && status != ERROR_ALREADY_EXISTS && status != ERROR_FILE_EXISTS) {
    SetLastError(status);
    return windows_error(env, "cannot publish the flushed Windows work record");
  }
  return napi_get_boolean(env, moved != FALSE, &result) == napi_ok ? result : NULL;
}

napi_value cotal_work_job_init(napi_env env, napi_value exports) {
  napi_property_descriptor methods[] = {
    { "createWorkJob", NULL, create_work_job, NULL, NULL, NULL, napi_enumerable, NULL },
    { "joinWorkJob", NULL, join_work_job, NULL, NULL, NULL, napi_enumerable, NULL },
    { "openWorkJob", NULL, open_work_job, NULL, NULL, NULL, napi_enumerable, NULL },
    { "ownedWorkJobCounts", NULL, count_owned_job, NULL, NULL, NULL, napi_enumerable, NULL },
    { "runWorkCommand", NULL, run_work_command, NULL, NULL, NULL, napi_enumerable, NULL },
    { "exitWorkLauncher", NULL, exit_work_launcher, NULL, NULL, NULL, napi_enumerable, NULL },
    { "workParentPid", NULL, work_parent_pid, NULL, NULL, NULL, napi_enumerable, NULL },
    { "publishWorkRecord", NULL, publish_work_record, NULL, NULL, NULL, napi_enumerable, NULL },
  };
  return napi_define_properties(env, exports, sizeof(methods) / sizeof(*methods), methods) == napi_ok ? exports : NULL;
}
