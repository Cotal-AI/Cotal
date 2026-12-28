#define WIN32_LEAN_AND_MEAN
#define _WIN32_WINNT 0x0A00
#define NAPI_VERSION 8
#include <windows.h>
#include <tlhelp32.h>
#include <sddl.h>
#include <aclapi.h>
#include <node_api.h>
#include <math.h>
#include <stdint.h>
#include <stddef.h>
#include <stdio.h>
#include <string.h>
#include <wchar.h>

static napi_value unreadable(napi_env env) {
  napi_value value;
  if (napi_get_undefined(env, &value) != napi_ok) return NULL;
  return value;
}

static napi_value fail(napi_env env, const char *what) {
  char message[200];
  DWORD code = GetLastError();
  snprintf(message, sizeof(message), "%s failed (Windows error %lu)", what, (unsigned long)code);
  napi_throw_error(env, NULL, message);
  return NULL;
}

static napi_value refuse(napi_env env, const char *message) {
  napi_throw_error(env, NULL, message);
  return NULL;
}

// FILETIME exceeds Number's exact integer range. Keep every bit through the JS boundary.
static napi_value filetime_token(napi_env env, FILETIME time) {
  uint64_t ticks = ((uint64_t)time.dwHighDateTime << 32) | time.dwLowDateTime;
  char token[21];
  int length = snprintf(token, sizeof(token), "%llu", (unsigned long long)ticks);
  if (length < 1 || length >= (int)sizeof(token)) return unreadable(env);
  napi_value value;
  if (napi_create_string_utf8(env, token, (size_t)length, &value) != napi_ok) return NULL;
  return value;
}

static int pid_arg(napi_env env, napi_callback_info info, DWORD *pid) {
  size_t argc = 1;
  napi_value arg;
  double value;
  if (napi_get_cb_info(env, info, &argc, &arg, NULL, NULL) != napi_ok || argc != 1 ||
      napi_get_value_double(env, arg, &value) != napi_ok || !isfinite(value) ||
      value < 1 || value > INT32_MAX || value != (double)(uint32_t)value) return 0;
  *pid = (DWORD)value;
  return 1;
}

static napi_value creation_token(napi_env env, napi_callback_info info) {
  DWORD pid;
  if (!pid_arg(env, info, &pid)) return unreadable(env);
  HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
  if (process == NULL) return unreadable(env);
  FILETIME creation, exit_time, kernel_time, user_time;
  BOOL ok = GetProcessTimes(process, &creation, &exit_time, &kernel_time, &user_time);
  CloseHandle(process);
  if (!ok) return unreadable(env);
  return filetime_token(env, creation);
}

typedef struct { HANDLE handle; } process_pin;

static void finalize_pin(napi_env env, void *data, void *hint) {
  (void)env; (void)hint;
  process_pin *pin = data;
  if (pin->handle != NULL) CloseHandle(pin->handle);
  HeapFree(GetProcessHeap(), 0, pin);
}

static process_pin *pin_receiver(napi_env env, napi_callback_info info) {
  napi_value self;
  process_pin *pin = NULL;
  if (napi_get_cb_info(env, info, NULL, NULL, &self, NULL) != napi_ok ||
      napi_unwrap(env, self, (void **)&pin) != napi_ok || pin == NULL) {
    napi_throw_error(env, NULL, "invalid retained process pin");
    return NULL;
  }
  return pin;
}

static napi_value pin_exited(napi_env env, napi_callback_info info) {
  process_pin *pin = pin_receiver(env, info);
  if (pin == NULL) return NULL;
  if (pin->handle == NULL) return refuse(env, "the retained process pin is closed");
  DWORD result = WaitForSingleObject(pin->handle, 0);
  if (result != WAIT_OBJECT_0 && result != WAIT_TIMEOUT) return fail(env, "WaitForSingleObject retained process");
  napi_value value;
  if (napi_get_boolean(env, result == WAIT_OBJECT_0, &value) != napi_ok) return NULL;
  return value;
}

static napi_value pin_close(napi_env env, napi_callback_info info) {
  process_pin *pin = pin_receiver(env, info);
  if (pin == NULL) return NULL;
  if (pin->handle != NULL) {
    if (!CloseHandle(pin->handle)) return fail(env, "CloseHandle retained process");
    pin->handle = NULL;
  }
  return unreadable(env);
}

static napi_value pin_terminate(napi_env env, napi_callback_info info) {
  process_pin *pin = pin_receiver(env, info);
  if (pin == NULL) return NULL;
  if (pin->handle == NULL) return refuse(env, "the retained process pin is closed");
  DWORD wait = WaitForSingleObject(pin->handle, 0);
  if (wait == WAIT_OBJECT_0) return unreadable(env);
  if (wait != WAIT_TIMEOUT) return fail(env, "WaitForSingleObject before termination");
  if (!TerminateProcess(pin->handle, 1)) return fail(env, "TerminateProcess retained tree member");
  return unreadable(env);
}

// A read-only handle pins one kernel process object even after PID reuse. It is never inherited.
static napi_value pin_process(napi_env env, napi_callback_info info) {
  DWORD pid;
  if (!pid_arg(env, info, &pid)) return refuse(env, "pinProcess takes one positive PID");
  HANDLE handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, FALSE, pid);
  if (handle == NULL) return fail(env, "OpenProcess retained process");
  FILETIME creation, exit_time, kernel_time, user_time;
  if (!GetProcessTimes(handle, &creation, &exit_time, &kernel_time, &user_time)) {
    DWORD error = GetLastError(); CloseHandle(handle); SetLastError(error);
    return fail(env, "GetProcessTimes retained process");
  }
  process_pin *pin = HeapAlloc(GetProcessHeap(), HEAP_ZERO_MEMORY, sizeof(process_pin));
  if (pin == NULL) { CloseHandle(handle); return refuse(env, "retained process allocation failed"); }
  pin->handle = handle;
  napi_value result, token;
  if (napi_create_object(env, &result) != napi_ok || (token = filetime_token(env, creation)) == NULL ||
      napi_set_named_property(env, result, "token", token) != napi_ok ||
      napi_wrap(env, result, pin, finalize_pin, NULL, NULL) != napi_ok) {
    finalize_pin(env, pin, NULL); return NULL;
  }
  napi_property_descriptor properties[] = {
    { "exited", NULL, pin_exited, NULL, NULL, NULL, napi_default, NULL },
    { "close", NULL, pin_close, NULL, NULL, NULL, napi_default, NULL },
  };
  if (napi_define_properties(env, result, 2, properties) != napi_ok) {
    CloseHandle(pin->handle); pin->handle = NULL;
    return NULL;
  }
  return result;
}

// Every running process: its number, the number of the process that started it and its file name. No process is opened.
static napi_value process_rows(napi_env env, napi_callback_info info) {
  (void)info;
  HANDLE snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
  if (snapshot == INVALID_HANDLE_VALUE) return fail(env, "CreateToolhelp32Snapshot");
  napi_value result = NULL;
  uint32_t count = 0;
  const char *error = NULL;
  PROCESSENTRY32W entry = {0};
  entry.dwSize = sizeof(entry);
  if (napi_create_array(env, &result) != napi_ok) error = "process list";
  else if (!Process32FirstW(snapshot, &entry)) error = "Process32FirstW";
  if (error == NULL) {
    do {
      // One without a thread has ended. Somebody only holds a handle to it.
      if (entry.cntThreads == 0) continue;
      napi_value row, pid, parent, name;
      if (napi_create_object(env, &row) != napi_ok || napi_create_uint32(env, entry.th32ProcessID, &pid) != napi_ok ||
          napi_create_uint32(env, entry.th32ParentProcessID, &parent) != napi_ok ||
          napi_create_string_utf16(env, (const char16_t *)entry.szExeFile, NAPI_AUTO_LENGTH, &name) != napi_ok ||
          napi_set_named_property(env, row, "pid", pid) != napi_ok || napi_set_named_property(env, row, "parent", parent) != napi_ok ||
          napi_set_named_property(env, row, "name", name) != napi_ok || napi_set_element(env, result, count++, row) != napi_ok) { error = "process row"; break; }
    } while (Process32NextW(snapshot, &entry));
    if (error == NULL && GetLastError() != ERROR_NO_MORE_FILES) error = "Process32NextW";
  }
  DWORD code = GetLastError();
  CloseHandle(snapshot);
  if (error != NULL) { SetLastError(code); return fail(env, error); }
  return result;
}

// When a process was born, from the list that Windows shows to every account. It opens no process. FALSE when the list
// can't be read or has no process with this number and this parent.
static BOOL listed_birth(DWORD pid, DWORD parent, FILETIME *birth) {
  typedef LONG (NTAPI *query_system_fn)(ULONG, PVOID, ULONG, PULONG);
  // SYSTEM_PROCESS_INFORMATION up to the parent's number. winternl.h shows the times as reserved bytes only.
  typedef struct {
    ULONG next, threads;
    ULONGLONG private_set;
    ULONG hard_faults, most_threads;
    ULONGLONG cycles;
    LARGE_INTEGER born, user, kernel;
    USHORT name_length, name_capacity;
    PWSTR name;
    LONG priority;
    HANDLE pid, parent;
  } listed_process;
  HMODULE library = GetModuleHandleW(L"ntdll.dll");
  query_system_fn query = NULL;
  FARPROC address = library == NULL ? NULL : GetProcAddress(library, "NtQuerySystemInformation");
  if (address != NULL && sizeof(query) == sizeof(address)) memcpy(&query, &address, sizeof(query));
  if (query == NULL) return FALSE;
  ULONG capacity = 1u << 20, returned = 0;
  for (int attempt = 0; attempt < 4; attempt++) {
    BYTE *list = HeapAlloc(GetProcessHeap(), 0, capacity);
    if (list == NULL) return FALSE;
    LONG status = query(5, list, capacity, &returned);
    if (status >= 0) {
      BOOL found = FALSE;
      for (ULONG at = 0; !found && returned >= sizeof(listed_process) && at <= returned - sizeof(listed_process);) {
        listed_process row;
        memcpy(&row, list + at, sizeof(row));
        if ((DWORD)(ULONG_PTR)row.pid == pid && (DWORD)(ULONG_PTR)row.parent == parent) {
          birth->dwLowDateTime = row.born.LowPart; birth->dwHighDateTime = (DWORD)row.born.HighPart;
          found = TRUE;
        }
        if (row.next == 0 || row.next > returned - at) break;
        at += row.next;
      }
      HeapFree(GetProcessHeap(), 0, list);
      return found;
    }
    HeapFree(GetProcessHeap(), 0, list);
    // STATUS_INFO_LENGTH_MISMATCH: it names the size it needs now, and more programs can start before the next try.
    if (status != (LONG)0xC0000004 || returned > (64u << 20)) return FALSE;
    capacity = returned + (256u << 10);
  }
  return FALSE;
}

// Snapshot only the subtree that exists now. Retained handles keep these kernel
// objects alive across PID reuse. Parent creation order rejects stale ancestry.
static napi_value process_tree(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value args[2], result = NULL;
  uint32_t root_pid = 0;
  char expected[21] = {0}; size_t length = 0;
  if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok || argc != 2 ||
      napi_get_value_uint32(env, args[0], &root_pid) != napi_ok || root_pid == 0 ||
      napi_get_value_string_utf8(env, args[1], expected, sizeof(expected), &length) != napi_ok || length == 0 || length >= sizeof(expected))
    return refuse(env, "processTree requires a PID and creation token");
  FILETIME cutoff;
  GetSystemTimePreciseAsFileTime(&cutoff);
  HANDLE snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
  if (snapshot == INVALID_HANDLE_VALUE) return fail(env, "CreateToolhelp32Snapshot");
  typedef struct { DWORD pid, parent; HANDLE handle; FILETIME birth; process_pin *pin; } tree_member;
  DWORD capacity = 64, count = 0;
  tree_member *members = HeapAlloc(GetProcessHeap(), HEAP_ZERO_MEMORY, capacity * sizeof(tree_member));
  if (members == NULL) { CloseHandle(snapshot); return refuse(env, "process tree allocation failed"); }
  HANDLE root_handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE | PROCESS_TERMINATE, FALSE, root_pid);
  const char *error = NULL; DWORD code = 0;
  FILETIME birth, exited, kernel, user;
  if (root_handle == NULL || !GetProcessTimes(root_handle, &birth, &exited, &kernel, &user)) { error = "OpenProcess tree root"; goto done; }
  char actual[21];
  snprintf(actual, sizeof(actual), "%llu", (unsigned long long)(((uint64_t)birth.dwHighDateTime << 32) | birth.dwLowDateTime));
  if (strcmp(actual, expected) != 0) { SetLastError(ERROR_INVALID_DATA); error = "process tree root identity"; goto done; }
  members[count++] = (tree_member){ root_pid, 0, root_handle, birth, NULL }; root_handle = NULL;
  // Each pass adds children of pinned members from this one snapshot. A member
  // disappearing before pinning or born after the cut is unknown, never proved gone.
  for (BOOL changed = TRUE; changed;) {
    changed = FALSE;
    PROCESSENTRY32W entry = {0}; entry.dwSize = sizeof(entry);
    if (!Process32FirstW(snapshot, &entry)) { error = "Process32FirstW"; goto done; }
    do {
      DWORD parent = count; BOOL known = FALSE;
      for (DWORD i = 0; i < count; i++) {
        if (members[i].pid == entry.th32ProcessID) known = TRUE;
        if (members[i].pid == entry.th32ParentProcessID) parent = i;
      }
      if (known || parent == count) continue;
      FILETIME child_birth;
      HANDLE query = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, entry.th32ProcessID);
      if (query == NULL) {
        code = GetLastError();
        // A process of the system keeps naming the one that started it, also after that number went to a member of this tree.
        // Being older than that member, it doesn't belong to the tree. Any other one that can't be opened may.
        if (code == ERROR_ACCESS_DENIED && listed_birth(entry.th32ProcessID, entry.th32ParentProcessID, &child_birth) &&
            CompareFileTime(&child_birth, &members[parent].birth) < 0) continue;
        SetLastError(code); error = "OpenProcess tree descendant"; goto done;
      }
      if (!GetProcessTimes(query, &child_birth, &exited, &kernel, &user)) { code = GetLastError(); CloseHandle(query); SetLastError(code); error = "GetProcessTimes tree descendant"; goto done; }
      if (CompareFileTime(&child_birth, &members[parent].birth) < 0) { CloseHandle(query); continue; }
      DWORD parent_wait = WaitForSingleObject(members[parent].handle, 0);
      if (parent_wait != WAIT_OBJECT_0 && parent_wait != WAIT_TIMEOUT) { code = GetLastError(); CloseHandle(query); SetLastError(code); error = "WaitForSingleObject tree parent"; goto done; }
      if (parent_wait == WAIT_OBJECT_0) {
        FILETIME parent_birth, parent_exit;
        if (!GetProcessTimes(members[parent].handle, &parent_birth, &parent_exit, &kernel, &user)) { code = GetLastError(); CloseHandle(query); SetLastError(code); error = "GetProcessTimes tree parent"; goto done; }
        if (CompareFileTime(&child_birth, &parent_exit) > 0) { CloseHandle(query); SetLastError(ERROR_INVALID_DATA); error = "process tree parent identity"; goto done; }
      }
      if (CompareFileTime(&child_birth, &cutoff) > 0) { CloseHandle(query); SetLastError(ERROR_INVALID_DATA); error = "process tree changed during capture"; goto done; }
      HANDLE child = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE | PROCESS_TERMINATE, FALSE, entry.th32ProcessID);
      code = GetLastError();
      CloseHandle(query);
      if (child == NULL) { SetLastError(code); error = "OpenProcess tree descendant"; goto done; }
      if (count == capacity) {
        if (capacity >= 65536) { CloseHandle(child); SetLastError(ERROR_NOT_ENOUGH_MEMORY); error = "process tree limit"; goto done; }
        tree_member *grown = HeapReAlloc(GetProcessHeap(), HEAP_ZERO_MEMORY, members, capacity * 2 * sizeof(tree_member));
        if (grown == NULL) { CloseHandle(child); SetLastError(ERROR_NOT_ENOUGH_MEMORY); error = "process tree allocation"; goto done; }
        members = grown; capacity *= 2;
      }
      members[count++] = (tree_member){ entry.th32ProcessID, entry.th32ParentProcessID, child, child_birth, NULL };
      changed = TRUE;
    } while (Process32NextW(snapshot, &entry));
    if (GetLastError() != ERROR_NO_MORE_FILES) { error = "Process32NextW"; goto done; }
  }
  if (napi_create_array_with_length(env, count, &result) != napi_ok) { error = "process tree result"; goto done; }
  for (DWORD i = 0; i < count; i++) {
    process_pin *pin = HeapAlloc(GetProcessHeap(), HEAP_ZERO_MEMORY, sizeof(process_pin));
    if (pin == NULL) { SetLastError(ERROR_NOT_ENOUGH_MEMORY); error = "process tree pin allocation"; goto done; }
    pin->handle = members[i].handle; members[i].handle = NULL;
    napi_value value, pid, token;
    if (napi_create_object(env, &value) != napi_ok || napi_create_uint32(env, members[i].pid, &pid) != napi_ok ||
        (token = filetime_token(env, members[i].birth)) == NULL ||
        napi_set_named_property(env, value, "pid", pid) != napi_ok || napi_set_named_property(env, value, "token", token) != napi_ok ||
        napi_wrap(env, value, pin, finalize_pin, NULL, NULL) != napi_ok) { finalize_pin(env, pin, NULL); error = "process tree pin result"; goto done; }
    members[i].pin = pin;
    napi_property_descriptor props[] = {
      { "exited", NULL, pin_exited, NULL, NULL, NULL, napi_default, NULL },
      { "close", NULL, pin_close, NULL, NULL, NULL, napi_default, NULL },
      { "terminate", NULL, pin_terminate, NULL, NULL, NULL, napi_default, NULL },
    };
    if (napi_define_properties(env, value, 3, props) != napi_ok || napi_set_element(env, result, i, value) != napi_ok) { error = "process tree pin methods"; goto done; }
  }
done:
  code = GetLastError();
  if (root_handle != NULL) CloseHandle(root_handle);
  for (DWORD i = 0; i < count; i++) {
    if (members[i].handle != NULL) CloseHandle(members[i].handle);
    if (error != NULL && members[i].pin != NULL && members[i].pin->handle != NULL) {
      CloseHandle(members[i].pin->handle);
      members[i].pin->handle = NULL;
    }
  }
  HeapFree(GetProcessHeap(), 0, members); CloseHandle(snapshot);
  if (error != NULL) { SetLastError(code); return fail(env, error); }
  return result;
}

// The account this process runs as, as its string SID.
static napi_value user_sid(napi_env env, napi_callback_info info) {
  (void)info;
  HANDLE token;
  if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) return fail(env, "OpenProcessToken");
  DWORD size = 0;
  GetTokenInformation(token, TokenUser, NULL, 0, &size);
  TOKEN_USER *user = size == 0 ? NULL : HeapAlloc(GetProcessHeap(), 0, size);
  if (user == NULL || !GetTokenInformation(token, TokenUser, user, size, &size)) {
    DWORD code = GetLastError();
    if (user != NULL) HeapFree(GetProcessHeap(), 0, user);
    CloseHandle(token);
    SetLastError(code);
    return fail(env, "GetTokenInformation");
  }
  CloseHandle(token);
  wchar_t *text = NULL;
  BOOL converted = ConvertSidToStringSidW(user->User.Sid, &text);
  DWORD code = GetLastError();
  HeapFree(GetProcessHeap(), 0, user);
  if (!converted) { SetLastError(code); return fail(env, "ConvertSidToStringSidW"); }
  napi_value value;
  napi_status status = napi_create_string_utf16(env, (const char16_t *)text, NAPI_AUTO_LENGTH, &value);
  LocalFree(text);
  return status == napi_ok ? value : NULL;
}

// Defined in win32-system-id.cpp: Windows' documented system ID for this app's publisher, through
// SystemIdentification.GetSystemIdForPublisher. Returns 0 or the failing HRESULT.
int32_t cotal_system_id(uint8_t *id, uint32_t capacity, uint32_t *length, int32_t *source);

// This device's system ID for an unpackaged app, as lowercase hex, and the module that produced it
// (SystemIdentificationSource: 0 none, 1 TPM, 2 UEFI, 3 registry). The caller judges the source.
static napi_value system_id(napi_env env, napi_callback_info info) {
  (void)info;
  uint8_t id[256];
  uint32_t length = 0;
  int32_t source = -1;
  int32_t result = cotal_system_id(id, (uint32_t)sizeof(id), &length, &source);
  if (result != 0) {
    char message[96];
    snprintf(message, sizeof(message), "GetSystemIdForPublisher failed (HRESULT 0x%08lX)", (unsigned long)(uint32_t)result);
    return refuse(env, message);
  }
  if (length == 0 || length > sizeof(id)) return refuse(env, "the system ID is empty or longer than 256 bytes");
  static const char digits[] = "0123456789abcdef";
  char text[2 * sizeof(id)];
  for (uint32_t i = 0; i < length; i++) {
    text[2 * i] = digits[id[i] >> 4];
    text[2 * i + 1] = digits[id[i] & 0x0F];
  }
  napi_value value, hex, kind;
  if (napi_create_object(env, &value) != napi_ok ||
      napi_create_string_utf8(env, text, 2 * (size_t)length, &hex) != napi_ok ||
      napi_create_int32(env, source, &kind) != napi_ok ||
      napi_set_named_property(env, value, "id", hex) != napi_ok ||
      napi_set_named_property(env, value, "source", kind) != napi_ok) return NULL;
  return value;
}

// ProcessTelemetryIdInformation (64), documented by Microsoft. Dynamically resolved as required
// by NtQueryInformationProcess. BootId is an OS-loader sequence, never a wall-clock estimate.
static napi_value boot_id(napi_env env, napi_callback_info info) {
  (void)info;
  typedef LONG (NTAPI *query_process_fn)(HANDLE, ULONG, PVOID, ULONG, PULONG);
  typedef struct {
    ULONG header_size, process_id;
    ULONGLONG process_start_key, create_time, interrupt_time, unbiased_time, sequence, session_create_time;
    ULONG session_id, boot_id, image_checksum, image_timestamp, sid_offset, image_offset, package_offset, relative_offset, command_offset;
  } telemetry;
  HMODULE library = GetModuleHandleW(L"ntdll.dll");
  query_process_fn query = NULL;
  FARPROC address = library == NULL ? NULL : GetProcAddress(library, "NtQueryInformationProcess");
  if (address != NULL && sizeof(query) == sizeof(address)) memcpy(&query, &address, sizeof(query));
  if (query == NULL) return refuse(env, "Windows boot identity reader is unavailable");
  ULONG capacity = 4096, returned = 0;
  for (int attempt = 0; attempt < 3; attempt++) {
    telemetry *value = HeapAlloc(GetProcessHeap(), HEAP_ZERO_MEMORY, capacity);
    if (value == NULL) return refuse(env, "Windows boot identity allocation failed");
    LONG status = query(GetCurrentProcess(), 64, value, capacity, &returned);
    if (status >= 0) {
      if (returned < offsetof(telemetry, boot_id) + sizeof(ULONG) || value->header_size < offsetof(telemetry, boot_id) + sizeof(ULONG) || value->header_size > returned || value->process_id != GetCurrentProcessId()) {
        HeapFree(GetProcessHeap(), 0, value); return refuse(env, "Windows boot identity layout is unsupported");
      }
      ULONG boot = value->boot_id;
      HeapFree(GetProcessHeap(), 0, value);
      napi_value result;
      return napi_create_uint32(env, boot, &result) == napi_ok ? result : NULL;
    }
    HeapFree(GetProcessHeap(), 0, value);
    if (returned <= capacity || returned > 1048576) return refuse(env, "Windows boot identity query failed");
    capacity = returned;
  }
  return refuse(env, "Windows boot identity query exceeded its bound");
}

// One launched job per process. Its handle is never finalized from JS: closing the last handle
// terminates every member, so it lives until this process exits.
static HANDLE job = NULL;
static HANDLE root = NULL;
static int draining = 0;

// Copy one Win32 string or environment block, with no truncation at embedded NULs.
wchar_t *cotal_win32_string(napi_env env, napi_value value, int block) {
  napi_valuetype type;
  size_t length, copied;
  if (napi_typeof(env, value, &type) != napi_ok ||
      type != napi_string || napi_get_value_string_utf16(env, value, NULL, 0, &length) != napi_ok || length == 0 || length > (block ? 1048576u : 32767u)) return NULL;
  wchar_t *buffer = HeapAlloc(GetProcessHeap(), HEAP_ZERO_MEMORY, (length + 1) * sizeof(wchar_t));
  if (buffer == NULL) return NULL;
  if (napi_get_value_string_utf16(env, value, (char16_t *)buffer, length + 1, &copied) != napi_ok || copied != length) {
    HeapFree(GetProcessHeap(), 0, buffer);
    return NULL;
  }
  // A path or command line holds no NUL. An environment block is NUL-separated entries, each
  // ending in NUL, and the terminator here makes its closing empty entry.
  size_t first = wcslen(buffer);
  int valid = block ? buffer[length - 1] == L'\0' && buffer[0] != L'\0' : first == length;
  for (size_t i = 1; block && valid && i < length; i++) if (buffer[i] == L'\0' && buffer[i - 1] == L'\0') valid = 0;
  if (!valid) {
    HeapFree(GetProcessHeap(), 0, buffer);
    return NULL;
  }
  return buffer;
}

static wchar_t *string_property(napi_env env, napi_value object, const char *name, int block) {
  napi_value value;
  return napi_get_named_property(env, object, name, &value) == napi_ok ? cotal_win32_string(env, value, block) : NULL;
}

static void free_strings(wchar_t **strings, int count) {
  for (int i = 0; i < count; i++) if (strings[i] != NULL) HeapFree(GetProcessHeap(), 0, strings[i]);
}

static napi_value launch_result(napi_env env, DWORD pid, FILETIME creation) {
  napi_value result, pid_value, token;
  if (napi_create_object(env, &result) != napi_ok || napi_create_uint32(env, pid, &pid_value) != napi_ok ||
      (token = filetime_token(env, creation)) == NULL ||
      napi_set_named_property(env, result, "pid", pid_value) != napi_ok ||
      napi_set_named_property(env, result, "token", token) != napi_ok) return NULL;
  return result;
}

// Start `application` inside a new job before it runs. The job kills every member when its last
// handle closes and allows no breakaway. The child inherits only its input and the log; the job
// handle stays private to this process.
static napi_value launch(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value options;
  napi_valuetype type;
  if (napi_get_cb_info(env, info, &argc, &options, NULL, NULL) != napi_ok || argc != 1 ||
      napi_typeof(env, options, &type) != napi_ok || type != napi_object) return refuse(env, "launch takes one options object");
  if (job != NULL) return refuse(env, "this process already holds a launched job");
  const char *names[5] = { "application", "commandLine", "cwd", "environment", "log" };
  wchar_t *strings[5];
  for (int i = 0; i < 5; i++) strings[i] = string_property(env, options, names[i], i == 3);
  for (int i = 0; i < 5; i++) if (strings[i] == NULL) { free_strings(strings, 5); return refuse(env, "launch needs an application, command line, directory, environment block and log path"); }

  const char *step = NULL;
  DWORD code = ERROR_SUCCESS;
  HANDLE created = NULL, input = INVALID_HANDLE_VALUE, output = INVALID_HANDLE_VALUE;
  LPPROC_THREAD_ATTRIBUTE_LIST attributes = NULL;
  PROCESS_INFORMATION child;
  ZeroMemory(&child, sizeof(child));
  FILETIME creation, exit_time, kernel_time, user_time;
  JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits, applied;
  ZeroMemory(&limits, sizeof(limits));
  ZeroMemory(&applied, sizeof(applied));
  limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
  SECURITY_ATTRIBUTES inheritable = { sizeof(SECURITY_ATTRIBUTES), NULL, TRUE };
  HANDLE inherited[2];
  SIZE_T size = 0;
  STARTUPINFOEXW startup;
  ZeroMemory(&startup, sizeof(startup));
  BOOL member = FALSE;

  if ((created = CreateJobObjectW(NULL, NULL)) == NULL) { step = "CreateJobObjectW"; goto failed; }
  if (!SetInformationJobObject(created, JobObjectExtendedLimitInformation, &limits, sizeof(limits))) { step = "SetInformationJobObject"; goto failed; }
  if (!QueryInformationJobObject(created, JobObjectExtendedLimitInformation, &applied, sizeof(applied), NULL)) { step = "QueryInformationJobObject"; goto failed; }
  if ((applied.BasicLimitInformation.LimitFlags & (JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_BREAKAWAY_OK | JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK)) != JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE) {
    SetLastError(ERROR_INVALID_DATA); step = "job limit verification"; goto failed;
  }
  input = CreateFileW(L"NUL", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE, &inheritable, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
  if (input == INVALID_HANDLE_VALUE) { step = "CreateFileW(NUL)"; goto failed; }
  output = CreateFileW(strings[4], FILE_APPEND_DATA, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, &inheritable, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
  if (output == INVALID_HANDLE_VALUE) { step = "CreateFileW(log)"; goto failed; }
  inherited[0] = input;
  inherited[1] = output;
  InitializeProcThreadAttributeList(NULL, 2, 0, &size);
  if (size == 0 || (attributes = HeapAlloc(GetProcessHeap(), 0, size)) == NULL) { step = "attribute list allocation"; goto failed; }
  if (!InitializeProcThreadAttributeList(attributes, 2, 0, &size)) { HeapFree(GetProcessHeap(), 0, attributes); attributes = NULL; step = "InitializeProcThreadAttributeList"; goto failed; }
  if (!UpdateProcThreadAttribute(attributes, 0, PROC_THREAD_ATTRIBUTE_JOB_LIST, &created, sizeof(HANDLE), NULL, NULL)) { step = "UpdateProcThreadAttribute(job)"; goto failed; }
  if (!UpdateProcThreadAttribute(attributes, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST, inherited, sizeof(inherited), NULL, NULL)) { step = "UpdateProcThreadAttribute(handles)"; goto failed; }
  startup.StartupInfo.cb = sizeof(startup);
  // Detached and hidden, as a Node spawn with `detached` and `windowsHide` starts a program.
  startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES | STARTF_USESHOWWINDOW;
  startup.StartupInfo.wShowWindow = SW_HIDE;
  startup.StartupInfo.hStdInput = input;
  startup.StartupInfo.hStdOutput = output;
  startup.StartupInfo.hStdError = output;
  startup.lpAttributeList = attributes;
  // Suspended, so membership and the creation pin are read before the child runs any code.
  if (!CreateProcessW(strings[0], strings[1], NULL, NULL, TRUE,
      EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT | DETACHED_PROCESS | CREATE_SUSPENDED,
      strings[3], strings[2], &startup.StartupInfo, &child)) { step = "CreateProcessW"; goto failed; }
  if (!IsProcessInJob(child.hProcess, created, &member)) { step = "IsProcessInJob"; goto failed; }
  if (!member) { SetLastError(ERROR_INVALID_DATA); step = "job membership verification"; goto failed; }
  if (!GetProcessTimes(child.hProcess, &creation, &exit_time, &kernel_time, &user_time)) { step = "GetProcessTimes"; goto failed; }
  if (ResumeThread(child.hThread) == (DWORD)-1) { step = "ResumeThread"; goto failed; }
  CloseHandle(child.hThread);
  CloseHandle(input);
  CloseHandle(output);
  DeleteProcThreadAttributeList(attributes);
  HeapFree(GetProcessHeap(), 0, attributes);
  free_strings(strings, 5);
  job = created;
  root = child.hProcess;
  return launch_result(env, child.dwProcessId, creation);

failed:
  code = GetLastError();
  if (child.hProcess != NULL) { TerminateProcess(child.hProcess, 1); CloseHandle(child.hProcess); }
  if (child.hThread != NULL) CloseHandle(child.hThread);
  if (input != INVALID_HANDLE_VALUE) CloseHandle(input);
  if (output != INVALID_HANDLE_VALUE) CloseHandle(output);
  if (attributes != NULL) { DeleteProcThreadAttributeList(attributes); HeapFree(GetProcessHeap(), 0, attributes); }
  if (created != NULL) CloseHandle(created);
  free_strings(strings, 5);
  SetLastError(code);
  return fail(env, step);
}

static int launched(napi_env env) {
  if (job != NULL) return 1;
  napi_throw_error(env, NULL, "this process holds no launched job");
  return 0;
}

// The launched process's exit code once it has exited, otherwise undefined.
static napi_value root_exit(napi_env env, napi_callback_info info) {
  (void)info;
  if (!launched(env)) return NULL;
  if (root == NULL) return refuse(env, "the job's root handle was released for drain");
  DWORD wait = WaitForSingleObject(root, 0), code;
  if (wait == WAIT_TIMEOUT) return unreadable(env);
  if (wait != WAIT_OBJECT_0) return fail(env, "WaitForSingleObject");
  if (!GetExitCodeProcess(root, &code)) return fail(env, "GetExitCodeProcess");
  napi_value value;
  if (napi_create_uint32(env, code, &value) != napi_ok) return NULL;
  return value;
}

// The process IDs the job holds now.
static napi_value job_processes(napi_env env, napi_callback_info info) {
  (void)info;
  if (!launched(env)) return NULL;
  DWORD capacity = 64;
  for (int attempt = 0; attempt < 8; attempt++) {
    DWORD bytes = (DWORD)(sizeof(JOBOBJECT_BASIC_PROCESS_ID_LIST) + (capacity - 1) * sizeof(ULONG_PTR));
    JOBOBJECT_BASIC_PROCESS_ID_LIST *list = HeapAlloc(GetProcessHeap(), HEAP_ZERO_MEMORY, bytes);
    if (list == NULL) return refuse(env, "job process list allocation failed");
    BOOL ok = QueryInformationJobObject(job, JobObjectBasicProcessIdList, list, bytes, NULL);
    DWORD code = GetLastError();
    if ((ok || code == ERROR_MORE_DATA) && list->NumberOfProcessIdsInList < list->NumberOfAssignedProcesses) {
      capacity = list->NumberOfAssignedProcesses + 16;
      HeapFree(GetProcessHeap(), 0, list);
      continue;
    }
    if (!ok) { HeapFree(GetProcessHeap(), 0, list); SetLastError(code); return fail(env, "QueryInformationJobObject"); }
    napi_value result, pid;
    if (napi_create_array_with_length(env, list->NumberOfProcessIdsInList, &result) != napi_ok) { HeapFree(GetProcessHeap(), 0, list); return NULL; }
    for (DWORD i = 0; i < list->NumberOfProcessIdsInList; i++) {
      if (napi_create_uint32(env, (uint32_t)list->ProcessIdList[i], &pid) != napi_ok || napi_set_element(env, result, i, pid) != napi_ok) {
        HeapFree(GetProcessHeap(), 0, list);
        return NULL;
      }
    }
    HeapFree(GetProcessHeap(), 0, list);
    return result;
  }
  return refuse(env, "the job's process list kept growing");
}

// Whether a process is a member of the launched job; undefined when it cannot be opened.
static napi_value in_job(napi_env env, napi_callback_info info) {
  DWORD pid;
  if (!pid_arg(env, info, &pid)) return unreadable(env);
  if (!launched(env)) return NULL;
  HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
  if (process == NULL) return unreadable(env);
  BOOL member = FALSE;
  BOOL ok = IsProcessInJob(process, job, &member);
  CloseHandle(process);
  if (!ok) return fail(env, "IsProcessInJob");
  napi_value value;
  if (napi_get_boolean(env, member != FALSE, &value) != napi_ok) return NULL;
  return value;
}

// Terminate every process in the launched job with `code`.
static napi_value terminate(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value arg;
  uint32_t code;
  if (napi_get_cb_info(env, info, &argc, &arg, NULL, NULL) != napi_ok || argc != 1 ||
      napi_get_value_uint32(env, arg, &code) != napi_ok) return refuse(env, "terminate takes one exit code");
  if (!launched(env)) return NULL;
  if (!TerminateJobObject(job, code)) return fail(env, "TerminateJobObject");
  return unreadable(env);
}

// Query the same retained job, including nested members. No PID snapshot supplies authority.
int cotal_job_counts(HANDLE job_handle, DWORD *active, DWORD *assigned, DWORD *count) {
  JOBOBJECT_BASIC_ACCOUNTING_INFORMATION accounting;
  if (!QueryInformationJobObject(job_handle, JobObjectBasicAccountingInformation, &accounting, sizeof(accounting), NULL)) return 0;
  *active = accounting.ActiveProcesses;
  DWORD capacity = 64;
  for (int attempt = 0; attempt < 8; attempt++) {
    DWORD bytes = (DWORD)(sizeof(JOBOBJECT_BASIC_PROCESS_ID_LIST) + (capacity - 1) * sizeof(ULONG_PTR));
    JOBOBJECT_BASIC_PROCESS_ID_LIST *list = HeapAlloc(GetProcessHeap(), HEAP_ZERO_MEMORY, bytes);
    if (list == NULL) { SetLastError(ERROR_NOT_ENOUGH_MEMORY); return 0; }
    BOOL ok = QueryInformationJobObject(job_handle, JobObjectBasicProcessIdList, list, bytes, NULL);
    DWORD error = GetLastError();
    if ((ok || error == ERROR_MORE_DATA) && list->NumberOfProcessIdsInList < list->NumberOfAssignedProcesses) {
      capacity = list->NumberOfAssignedProcesses + 16;
      HeapFree(GetProcessHeap(), 0, list);
      if (capacity > 65536) { SetLastError(ERROR_MORE_DATA); return 0; }
      continue;
    }
    if (!ok) { HeapFree(GetProcessHeap(), 0, list); SetLastError(error); return 0; }
    *assigned = list->NumberOfAssignedProcesses;
    *count = list->NumberOfProcessIdsInList;
    HeapFree(GetProcessHeap(), 0, list);
    return 1;
  }
  SetLastError(ERROR_MORE_DATA); return 0;
}

static napi_value accounting(napi_env env, napi_callback_info info) {
  (void)info;
  if (!launched(env)) return NULL;
  DWORD active, assigned, count;
  if (!cotal_job_counts(job, &active, &assigned, &count)) return fail(env, "job accounting");
  napi_value result, a, b, c;
  if (napi_create_object(env, &result) != napi_ok || napi_create_uint32(env, active, &a) != napi_ok ||
      napi_create_uint32(env, assigned, &b) != napi_ok || napi_create_uint32(env, count, &c) != napi_ok ||
      napi_set_named_property(env, result, "active", a) != napi_ok || napi_set_named_property(env, result, "assigned", b) != napi_ok ||
      napi_set_named_property(env, result, "count", c) != napi_ok) return NULL;
  return result;
}

// One owner only. Revocation is irreversible: launch already permits only one job, and drain
// never drops its job handle. Release member references before demanding accounting zero.
static napi_value drain(napi_env env, napi_callback_info info) {
  size_t argc = 1; napi_value arg; double milliseconds;
  if (napi_get_cb_info(env, info, &argc, &arg, NULL, NULL) != napi_ok || argc != 1 ||
      napi_get_value_double(env, arg, &milliseconds) != napi_ok || !isfinite(milliseconds) || milliseconds < 0 || milliseconds > 30000)
    return refuse(env, "job drain needs a deadline of at most 30000 milliseconds");
  if (!launched(env)) return NULL;
  if (!draining) {
    if (!TerminateJobObject(job, 197)) return fail(env, "TerminateJobObject drain");
    draining = 1;
  }
  if (root != NULL) { CloseHandle(root); root = NULL; }
  ULONGLONG deadline = GetTickCount64() + (ULONGLONG)milliseconds;
  DWORD active = 0, assigned = 0, count = 0;
  const char *state;
  for (;;) {
    if (!cotal_job_counts(job, &active, &assigned, &count)) return fail(env, "job drain accounting");
    if (active == 0 && assigned == 0 && count == 0) { state = "drained"; break; }
    if (GetTickCount64() >= deadline) { state = "timeout"; break; }
    SwitchToThread();
  }
  napi_value result;
  return napi_create_string_utf8(env, state, NAPI_AUTO_LENGTH, &result) == napi_ok ? result : NULL;
}

static napi_value sid_string(napi_env env, PSID sid) {
  wchar_t *text = NULL;
  if (!ConvertSidToStringSidW(sid, &text)) return fail(env, "ConvertSidToStringSidW");
  napi_value value;
  napi_status status = napi_create_string_utf16(env, (const char16_t *)text, NAPI_AUTO_LENGTH, &value);
  LocalFree(text);
  return status == napi_ok ? value : NULL;
}

static int set_number(napi_env env, napi_value object, const char *name, double number) {
  napi_value value;
  return napi_create_double(env, number, &value) == napi_ok && napi_set_named_property(env, object, name, value) == napi_ok;
}

static int set_bool(napi_env env, napi_value object, const char *name, int flag) {
  napi_value value;
  return napi_get_boolean(env, flag != 0, &value) == napi_ok && napi_set_named_property(env, object, name, value) == napi_ok;
}

// Pin a real directory against rename, removal and opening for reparse-point changes.
static napi_value pin_directory(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value arg, holder;
  if (napi_get_cb_info(env, info, &argc, &arg, NULL, NULL) != napi_ok || argc != 1) return refuse(env, "pinDirectory needs a path");
  if (napi_create_object(env, &holder) != napi_ok || napi_set_named_property(env, holder, "path", arg) != napi_ok) return NULL;
  wchar_t *path = string_property(env, holder, "path", 0);
  if (path == NULL) return refuse(env, "pinDirectory needs a path");
  // Attribute-only opens do not enforce sharing. Request directory read access so the pin blocks deletion.
  HANDLE handle = CreateFileW(path, FILE_READ_ATTRIBUTES | FILE_LIST_DIRECTORY, FILE_SHARE_READ, NULL, OPEN_EXISTING,
    FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS, NULL);
  DWORD error = GetLastError();
  HeapFree(GetProcessHeap(), 0, path);
  if (handle == INVALID_HANDLE_VALUE) { SetLastError(error); return fail(env, "open directory pin"); }
  FILE_BASIC_INFO basic;
  FILE_ID_INFO id;
  if (!GetFileInformationByHandleEx(handle, FileBasicInfo, &basic, sizeof(basic)) ||
      !GetFileInformationByHandleEx(handle, FileIdInfo, &id, sizeof(id)) ||
      !(basic.FileAttributes & FILE_ATTRIBUTE_DIRECTORY) || (basic.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT)) {
    CloseHandle(handle);
    return refuse(env, "could not pin a physical directory");
  }
  char identity[64];
  int length = snprintf(identity, sizeof(identity), "%016llx:", (unsigned long long)id.VolumeSerialNumber);
  for (size_t i = 0; i < sizeof(id.FileId.Identifier); i++)
    length += snprintf(identity + length, sizeof(identity) - (size_t)length, "%02x", (unsigned int)id.FileId.Identifier[i]);
  process_pin *pin = HeapAlloc(GetProcessHeap(), HEAP_ZERO_MEMORY, sizeof(process_pin));
  if (pin == NULL) { CloseHandle(handle); return refuse(env, "directory pin allocation failed"); }
  pin->handle = handle;
  napi_value result, token;
  napi_property_descriptor close = { "close", NULL, pin_close, NULL, NULL, NULL, napi_default, NULL };
  if (napi_create_object(env, &result) != napi_ok || napi_create_string_utf8(env, identity, (size_t)length, &token) != napi_ok ||
      napi_set_named_property(env, result, "identity", token) != napi_ok || napi_define_properties(env, result, 1, &close) != napi_ok ||
      napi_wrap(env, result, pin, finalize_pin, NULL, NULL) != napi_ok) {
    finalize_pin(env, pin, NULL); return NULL;
  }
  return result;
}

static napi_value system_directory(napi_env env, napi_callback_info info) {
  (void)info;
  wchar_t directory[MAX_PATH];
  UINT length = GetSystemDirectoryW(directory, MAX_PATH);
  if (length == 0) return fail(env, "GetSystemDirectoryW");
  if (length >= MAX_PATH) return refuse(env, "Windows system directory is too long");
  napi_value result;
  if (napi_create_string_utf16(env, (const char16_t *)directory, length, &result) != napi_ok) return NULL;
  return result;
}

// Replace a path's DACL in one call, protected from the folder above. Owner and group stay as they are.
static napi_value replace_access_list(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value argv[2], holder;
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc != 2) return refuse(env, "replaceAccessList needs a path and a list");
  if (napi_create_object(env, &holder) != napi_ok || napi_set_named_property(env, holder, "path", argv[0]) != napi_ok ||
      napi_set_named_property(env, holder, "list", argv[1]) != napi_ok) return NULL;
  wchar_t *strings[2] = { string_property(env, holder, "path", 0), string_property(env, holder, "list", 0) };
  if (strings[0] == NULL || strings[1] == NULL) { free_strings(strings, 2); return refuse(env, "replaceAccessList needs a path and a list"); }
  PSECURITY_DESCRIPTOR descriptor = NULL;
  PACL dacl = NULL;
  BOOL present = FALSE, defaulted = FALSE;
  const char *what = "reading the new access list";
  DWORD error = ERROR_SUCCESS;
  if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(strings[1], SDDL_REVISION_1, &descriptor, NULL) ||
      !GetSecurityDescriptorDacl(descriptor, &present, &dacl, &defaulted)) error = GetLastError();
  // Writing no list would open the path to everyone.
  else if (!present || dacl == NULL) error = ERROR_INVALID_ACL;
  else {
    what = "SetNamedSecurityInfoW";
    error = SetNamedSecurityInfoW(strings[0], SE_FILE_OBJECT, DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION, NULL, NULL, dacl, NULL);
  }
  if (descriptor != NULL) LocalFree(descriptor);
  free_strings(strings, 2);
  if (error != ERROR_SUCCESS) { SetLastError(error); return fail(env, what); }
  return unreadable(env);
}

// An optional switch of a call: absent and undefined are both off.
static bool optional_switch(napi_env env, const napi_value *argv, size_t argc, size_t index, bool *on) {
  napi_valuetype type;
  if (index >= argc) return true;
  if (napi_typeof(env, argv[index], &type) != napi_ok) return false;
  return type == napi_undefined || napi_get_value_bool(env, argv[index], on) == napi_ok;
}

// Read the ACL on the entry itself, without traversing a reparse point. When asked, also probe
// WRITE_DAC and resolve account names for the person reviewing a repair.
static napi_value security_info(napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value argv[3], holder;
  bool check_write_dac = false, lookup_names = false;
  if (napi_get_cb_info(env, info, &argc, argv, NULL, NULL) != napi_ok || argc < 1 || argc > 3) return refuse(env, "securityInfo needs a path and at most two switches");
  if (!optional_switch(env, argv, argc, 1, &check_write_dac)) return refuse(env, "securityInfo needs a boolean permissions check");
  if (!optional_switch(env, argv, argc, 2, &lookup_names)) return refuse(env, "securityInfo needs a boolean name lookup");
  if (napi_create_object(env, &holder) != napi_ok || napi_set_named_property(env, holder, "path", argv[0]) != napi_ok) return NULL;
  wchar_t *path = string_property(env, holder, "path", 0);
  if (path == NULL) return refuse(env, "securityInfo needs a path");
  HANDLE handle = CreateFileW(path, READ_CONTROL | FILE_READ_ATTRIBUTES, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, NULL,
    OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS, NULL);
  DWORD open_error = handle == INVALID_HANDLE_VALUE ? GetLastError() : ERROR_SUCCESS;
  DWORD write_dac_error = ERROR_SUCCESS;
  if (handle != INVALID_HANDLE_VALUE && check_write_dac) {
    // This probe only chooses the remedy wording. The descriptor still comes from the first handle.
    HANDLE acl = CreateFileW(path, WRITE_DAC, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE, NULL,
      OPEN_EXISTING, FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS, NULL);
    if (acl == INVALID_HANDLE_VALUE) write_dac_error = GetLastError();
    else CloseHandle(acl);
  }
  HeapFree(GetProcessHeap(), 0, path);
  if (handle == INVALID_HANDLE_VALUE) { SetLastError(open_error); return fail(env, "CreateFileW"); }
  FILE_BASIC_INFO basic;
  if (!GetFileInformationByHandleEx(handle, FileBasicInfo, &basic, sizeof(basic))) { DWORD code = GetLastError(); CloseHandle(handle); SetLastError(code); return fail(env, "GetFileInformationByHandleEx"); }
  PSID owner = NULL;
  PACL dacl = NULL;
  PSECURITY_DESCRIPTOR descriptor = NULL;
  DWORD status = GetSecurityInfo(handle, SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION, &owner, NULL, &dacl, NULL, &descriptor);
  CloseHandle(handle);
  if (status != ERROR_SUCCESS) { SetLastError(status); return fail(env, "GetSecurityInfo"); }
  SECURITY_DESCRIPTOR_CONTROL control = 0;
  DWORD revision = 0;
  if (!GetSecurityDescriptorControl(descriptor, &control, &revision)) { DWORD code = GetLastError(); LocalFree(descriptor); SetLastError(code); return fail(env, "GetSecurityDescriptorControl"); }
  napi_value result = NULL, list = NULL, value = NULL;
  // Every failure below throws: either a Windows error, or a Node-API error if one is pending, never
  // a silent undefined that a caller could mistake for an answer.
  const char *failed = NULL;
  int ok = napi_create_object(env, &result) == napi_ok;
  napi_value owner_text = ok ? sid_string(env, owner) : NULL;
  ok = ok && owner_text != NULL && napi_set_named_property(env, result, "owner", owner_text) == napi_ok;
  ok = ok && set_bool(env, result, "directory", basic.FileAttributes & FILE_ATTRIBUTE_DIRECTORY);
  ok = ok && set_bool(env, result, "reparse", basic.FileAttributes & FILE_ATTRIBUTE_REPARSE_POINT);
  ok = ok && set_bool(env, result, "inherits", !(control & SE_DACL_PROTECTED));
  if (ok && check_write_dac) {
    ok = set_number(env, result, "daclControl", control & (SE_DACL_PRESENT | SE_DACL_DEFAULTED | SE_DACL_AUTO_INHERIT_REQ | SE_DACL_AUTO_INHERITED | SE_DACL_PROTECTED));
    if (write_dac_error == ERROR_SUCCESS || write_dac_error == ERROR_ACCESS_DENIED)
      ok = ok && set_bool(env, result, "canChangePermissions", write_dac_error == ERROR_SUCCESS);
    if (ok && write_dac_error != ERROR_SUCCESS) ok = set_number(env, result, "changePermissionsError", write_dac_error);
  }
  if (ok && dacl == NULL) ok = napi_get_null(env, &value) == napi_ok && napi_set_named_property(env, result, "dacl", value) == napi_ok;
  else if (ok) {
    ok = napi_create_array_with_length(env, dacl->AceCount, &list) == napi_ok;
    for (DWORD i = 0; ok && i < dacl->AceCount; i++) {
      ACE_HEADER *header = NULL;
      if (!GetAce(dacl, i, (LPVOID *)&header)) { ok = 0; failed = "GetAce"; break; }
      napi_value ace = NULL;
      ok = napi_create_object(env, &ace) == napi_ok && set_number(env, ace, "type", header->AceType) && set_number(env, ace, "flags", header->AceFlags);
      // Allowed and denied ACEs share one layout; any other type reports no SID and the rule refuses it.
      if (ok && (header->AceType == ACCESS_ALLOWED_ACE_TYPE || header->AceType == ACCESS_DENIED_ACE_TYPE)) {
        ACCESS_ALLOWED_ACE *simple = (ACCESS_ALLOWED_ACE *)header;
        PSID ace_sid = (PSID)&simple->SidStart;
        // The SID must fit inside the ACE it claims to be part of.
        DWORD fixed = (DWORD)(sizeof(ACCESS_ALLOWED_ACE) - sizeof(DWORD));
        if (header->AceSize < fixed + 8 || !IsValidSid(ace_sid) || fixed + GetLengthSid(ace_sid) > header->AceSize) { ok = 0; failed = "a malformed access entry"; SetLastError(ERROR_INVALID_ACL); break; }
        napi_value sid = sid_string(env, ace_sid);
        ok = sid != NULL && napi_set_named_property(env, ace, "sid", sid) == napi_ok && set_number(env, ace, "mask", (double)simple->Mask);
        if (ok && lookup_names && header->AceType == ACCESS_ALLOWED_ACE_TYPE) {
          wchar_t name[256], domain[256];
          DWORD name_size = 256, domain_size = 256;
          SID_NAME_USE use;
          if (LookupAccountSidW(NULL, ace_sid, name, &name_size, domain, &domain_size, &use)) {
            napi_value label;
            ok = napi_create_string_utf16(env, (const char16_t *)name, name_size, &label) == napi_ok &&
              napi_set_named_property(env, ace, "accountName", label) == napi_ok;
          }
        }
      } else if (ok) {
        napi_value empty = NULL;
        ok = napi_create_string_utf8(env, "", 0, &empty) == napi_ok && napi_set_named_property(env, ace, "sid", empty) == napi_ok && set_number(env, ace, "mask", 0);
      }
      ok = ok && napi_set_element(env, list, i, ace) == napi_ok;
    }
    ok = ok && napi_set_named_property(env, result, "dacl", list) == napi_ok;
  }
  DWORD code = GetLastError();
  LocalFree(descriptor);
  if (ok) return result;
  SetLastError(code);
  if (failed != NULL) return fail(env, failed);
  bool pending = false;
  if (napi_is_exception_pending(env, &pending) == napi_ok && pending) return NULL;
  return refuse(env, "securityInfo could not build its answer");
}

// One stored PATH, with the variable names in it filled in from this process's environment, as Windows does for a new process.
// False with a pending exception; a value that is not there leaves *result NULL.
static bool stored_path(napi_env env, HKEY hive, const wchar_t *key, napi_value *result) {
  *result = NULL;
  for (DWORD capacity = 8192; capacity <= 1u << 20; capacity *= 2) {
    wchar_t *text = HeapAlloc(GetProcessHeap(), 0, capacity);
    if (text == NULL) { refuse(env, "account PATH allocation failed"); return false; }
    DWORD size = capacity;
    // RRF_RT_REG_SZ also takes a value that names other variables and expands it. The text it returns is always ended.
    LSTATUS status = RegGetValueW(hive, key, L"Path", RRF_RT_REG_SZ, NULL, text, &size);
    bool made = status != ERROR_SUCCESS || napi_create_string_utf16(env, (const char16_t *)text, NAPI_AUTO_LENGTH, result) == napi_ok;
    HeapFree(GetProcessHeap(), 0, text);
    if (!made) return false;
    if (status == ERROR_SUCCESS || status == ERROR_FILE_NOT_FOUND) return true;
    if (status != ERROR_MORE_DATA) { SetLastError((DWORD)status); fail(env, "RegGetValueW(Path)"); return false; }
  }
  refuse(env, "the stored PATH is longer than Windows allows");
  return false;
}

// The PATH Windows keeps for the computer and for this account. A new process gets both, the computer's first.
static napi_value account_path(napi_env env, napi_callback_info info) {
  (void)info;
  napi_value result, machine, user;
  if (!stored_path(env, HKEY_LOCAL_MACHINE, L"SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment", &machine) ||
      !stored_path(env, HKEY_CURRENT_USER, L"Environment", &user) ||
      napi_create_object(env, &result) != napi_ok ||
      (machine != NULL && napi_set_named_property(env, result, "machine", machine) != napi_ok) ||
      (user != NULL && napi_set_named_property(env, result, "user", user) != napi_ok)) return NULL;
  return result;
}

napi_value cotal_work_job_init(napi_env env, napi_value exports);
// Defined in win32-scheduled-task.cpp.
napi_value cotal_scheduled_task(napi_env env, napi_callback_info info);

NAPI_MODULE_INIT() {
  napi_property_descriptor properties[] = {
    { "creationToken", NULL, creation_token, NULL, NULL, NULL, napi_enumerable, NULL },
    { "pinProcess", NULL, pin_process, NULL, NULL, NULL, napi_enumerable, NULL },
    { "processes", NULL, process_rows, NULL, NULL, NULL, napi_enumerable, NULL },
    { "processTree", NULL, process_tree, NULL, NULL, NULL, napi_enumerable, NULL },
    { "userSid", NULL, user_sid, NULL, NULL, NULL, napi_enumerable, NULL },
    { "securityInfo", NULL, security_info, NULL, NULL, NULL, napi_enumerable, NULL },
    { "pinDirectory", NULL, pin_directory, NULL, NULL, NULL, napi_enumerable, NULL },
    { "systemDirectory", NULL, system_directory, NULL, NULL, NULL, napi_enumerable, NULL },
    { "replaceAccessList", NULL, replace_access_list, NULL, NULL, NULL, napi_enumerable, NULL },
    { "accountPath", NULL, account_path, NULL, NULL, NULL, napi_enumerable, NULL },
    { "systemId", NULL, system_id, NULL, NULL, NULL, napi_enumerable, NULL },
    { "scheduledTask", NULL, cotal_scheduled_task, NULL, NULL, NULL, napi_enumerable, NULL },
    { "bootId", NULL, boot_id, NULL, NULL, NULL, napi_enumerable, NULL },
    { "accounting", NULL, accounting, NULL, NULL, NULL, napi_enumerable, NULL },
    { "drain", NULL, drain, NULL, NULL, NULL, napi_enumerable, NULL },
    { "launch", NULL, launch, NULL, NULL, NULL, napi_enumerable, NULL },
    { "rootExit", NULL, root_exit, NULL, NULL, NULL, napi_enumerable, NULL },
    { "jobProcesses", NULL, job_processes, NULL, NULL, NULL, napi_enumerable, NULL },
    { "inJob", NULL, in_job, NULL, NULL, NULL, napi_enumerable, NULL },
    { "terminate", NULL, terminate, NULL, NULL, NULL, napi_enumerable, NULL },
  };
  if (napi_define_properties(env, exports, sizeof(properties) / sizeof(properties[0]), properties) != napi_ok) return NULL;
  return cotal_work_job_init(env, exports);
}
