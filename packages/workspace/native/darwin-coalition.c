#define _DARWIN_C_SOURCE
#define NAPI_VERSION 8
#include <node_api.h>
#include <mach/mach.h>
#include <dlfcn.h>
#include <errno.h>
#include <inttypes.h>
#include <libproc.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <stdbool.h>

/* Private libproc ABIs from XNU's proc_info_private.h. A different reply size is an error. */
enum { UNIQUE_INFO = 17, COALITION_INFO = 20 };
struct unique_info {
  uint8_t uuid[16];
  uint64_t unique, parent_unique;
  uint32_t version, parent_version;
  uint64_t reserved[2];
};
struct coalition_info { uint64_t resource, jetsam, reserved[3]; };
_Static_assert(sizeof(struct unique_info) == 56, "unexpected unique process ABI");
_Static_assert(sizeof(struct coalition_info) == 40, "unexpected coalition ABI");

static napi_value error_at(napi_env env, const char *what, int error) {
  char text[180];
  snprintf(text, sizeof(text), "%s: %s", what, strerror(error));
  napi_throw_error(env, NULL, text);
  return NULL;
}

static napi_value identity_capabilities(napi_env env, napi_callback_info info) {
  (void)info;
  if (!dlsym(RTLD_DEFAULT, "coalition_info_resource_usage") || !dlsym(RTLD_DEFAULT, "proc_signal_with_audittoken"))
    return error_at(env, "macOS does not provide complete coalition and PID-version controls", ENOTSUP);
  napi_value ready;
  return napi_get_boolean(env, true, &ready) == napi_ok ? ready : NULL;
}

static int read_info(pid_t pid, int flavor, void *result, int size) {
  errno = 0;
  int count = proc_pidinfo(pid, flavor, 0, result, size);
  return count == size ? 0 : count > 0 ? EIO : errno ? errno : EIO;
}

static int read_identity(pid_t pid, struct unique_info *pin, struct coalition_info *group) {
  struct unique_info again;
  int error = read_info(pid, UNIQUE_INFO, pin, sizeof(*pin));
  if (!error) error = read_info(pid, COALITION_INFO, group, sizeof(*group));
  if (!error) error = read_info(pid, UNIQUE_INFO, &again, sizeof(again));
  if (!error && (pin->unique != again.unique || pin->version != again.version)) return EAGAIN;
  return error;
}

static napi_value incomplete(napi_env env) {
  napi_value retry;
  return napi_get_undefined(env, &retry) == napi_ok ? retry : NULL;
}

static int set_number(napi_env env, napi_value result, const char *key, uint32_t number) {
  napi_value value;
  return napi_create_uint32(env, number, &value) == napi_ok &&
    napi_set_named_property(env, result, key, value) == napi_ok;
}

static int set_id(napi_env env, napi_value result, const char *key, uint64_t number) {
  char text[24];
  snprintf(text, sizeof(text), "%" PRIu64, number);
  napi_value value;
  return napi_create_string_utf8(env, text, NAPI_AUTO_LENGTH, &value) == napi_ok &&
    napi_set_named_property(env, result, key, value) == napi_ok;
}

static napi_value identity_value(napi_env env, pid_t pid, const struct unique_info *pin, const struct coalition_info *group) {
  napi_value result;
  if (napi_create_object(env, &result) != napi_ok || !set_number(env, result, "pid", pid) ||
      !set_id(env, result, "unique", pin->unique) || !set_number(env, result, "version", pin->version) ||
      !set_id(env, result, "coalition", group->resource)) return NULL;
  return result;
}

static napi_value identity(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value arg, absent;
  double number;
  if (napi_get_cb_info(env, info, &argc, &arg, NULL, NULL) != napi_ok || argc != 1 ||
      napi_get_value_double(env, arg, &number) != napi_ok || !(number >= 1 && number <= INT32_MAX) || number != (int32_t)number)
    return error_at(env, "invalid process ID", EINVAL);
  pid_t pid = (pid_t)number;
  struct unique_info pin;
  struct coalition_info group;
  int error = EAGAIN;
  /* EAGAIN: the process ran another program, or its PID passed to another process, during the read. */
  for (int tries = 0; error == EAGAIN && tries < 5; tries++) error = read_identity(pid, &pin, &group);
  if (!error) return identity_value(env, pid, &pin, &group);
  if (error == ESRCH && napi_get_undefined(env, &absent) == napi_ok) return absent;
  return error_at(env, "could not confirm the macOS process identity", error);
}

typedef int (*usage_reader)(uint64_t, void *, size_t);
typedef int (*audit_signal)(audit_token_t *, int);

static int decimal(napi_env env, napi_value value, uint64_t *result) {
  char text[24];
  size_t length;
  if (napi_get_value_string_utf8(env, value, text, sizeof(text), &length) != napi_ok ||
      length == 0 || length > 20 || strspn(text, "0123456789") != length) return EINVAL;
  errno = 0;
  *result = strtoull(text, NULL, 10);
  return *result == 0 ? EINVAL : errno;
}

/* These are counters from one locked kernel read, including tasks without a readable PID.
 * XNU can reap a coalition only after it has terminated and has no active tasks. */
static int coalition_usage(uint64_t id, uint64_t counters[2]) {
  usage_reader read_usage = (usage_reader)dlsym(RTLD_DEFAULT, "coalition_info_resource_usage");
  if (!read_usage) return ENOTSUP;
  counters[0] = counters[1] = UINT64_MAX;
  errno = 0;
  if (read_usage(id, counters, 2 * sizeof(*counters)) != 0) {
    if (errno != ESRCH) return errno ? errno : EIO;
    counters[0] = counters[1] = 0;
  }
  return counters[0] != UINT64_MAX && counters[1] <= counters[0] ? 0 : EIO;
}

static napi_value members(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value arg, result;
  uint64_t id, before[2], after[2];
  if (napi_get_cb_info(env, info, &argc, &arg, NULL, NULL) != napi_ok || argc != 1 || decimal(env, arg, &id))
    return error_at(env, "invalid macOS coalition ID", EINVAL);
  if (napi_create_array(env, &result) != napi_ok) return NULL;
  int error = coalition_usage(id, before);
  if (error) return error_at(env, "could not read macOS coalition task counts", error);
  if (before[0] == before[1]) return result;
  int capacity = proc_listpids(PROC_ALL_PIDS, 0, NULL, 0);
  if (capacity <= 0 || capacity > INT32_MAX - 4096) return error_at(env, "could not size the macOS process list", EIO);
  capacity += 4096;
  pid_t *pids = malloc(capacity);
  if (!pids) return error_at(env, "could not allocate the macOS process list", ENOMEM);
  int bytes = proc_listpids(PROC_ALL_PIDS, 0, pids, capacity);
  if (bytes <= 0 || bytes >= capacity || bytes % sizeof(*pids)) error = EAGAIN;
  uint32_t count = 0;
  for (int i = 0; !error && i < bytes / (int)sizeof(*pids); i++) {
    if (pids[i] <= 0) continue;
    struct coalition_info group;
    if (read_info(pids[i], COALITION_INFO, &group, sizeof(group)) || group.resource != id) continue;
    struct unique_info pin;
    error = read_identity(pids[i], &pin, &group);
    if (!error && (group.resource != id || !pin.unique || !pin.version)) error = EAGAIN;
    if (error) break;
    napi_value value = identity_value(env, pids[i], &pin, &group);
    if (!value || napi_set_element(env, result, count++, value) != napi_ok) error = EIO;
  }
  free(pids);
  if (!error) error = coalition_usage(id, after);
  // The kernel counts prove an unreadable PID cannot be an unaccounted-for member.
  if (error == ESRCH || (!error && (before[0] != after[0] || before[1] != after[1] || count != before[0] - before[1])))
    error = EAGAIN;
  if (error == EAGAIN) return incomplete(env);
  return error ? error_at(env, "could not verify the macOS coalition members", error) : result;
}

static napi_value signal_identity(napi_env env, napi_callback_info info) {
  size_t argc = 3;
  napi_value args[3], result;
  /* A conversion to an integer type would wrap a wrong number to another process's identity. */
  double pid_number, version_number;
  bool terminate;
  if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok || argc != 3 ||
      napi_get_value_double(env, args[0], &pid_number) != napi_ok || !(pid_number >= 1 && pid_number <= INT32_MAX) ||
      pid_number != (int32_t)pid_number ||
      napi_get_value_double(env, args[1], &version_number) != napi_ok || !(version_number >= 1 && version_number <= UINT32_MAX) ||
      version_number != (uint32_t)version_number ||
      napi_get_value_bool(env, args[2], &terminate) != napi_ok) return error_at(env, "invalid macOS signal identity", EINVAL);
  uint32_t pid = (uint32_t)pid_number, version = (uint32_t)version_number;
  audit_signal send_signal = (audit_signal)dlsym(RTLD_DEFAULT, "proc_signal_with_audittoken");
  if (!send_signal) return error_at(env, "macOS does not provide PID-version-safe signalling", ENOTSUP);
  // XNU resolves the PID and its version together while holding a process reference.
  audit_token_t token = {.val = {0, 0, 0, 0, 0, pid, 0, version}};
  if (!terminate) {
    struct unique_info pin;
    int error = read_info(pid, UNIQUE_INFO, &pin, sizeof(pin));
    if (error == ESRCH || (!error && pin.version != version))
      return napi_get_boolean(env, false, &result) == napi_ok ? result : NULL;
    if (error || kill((pid_t)pid, 0) != 0) {
      if (!error && errno == ESRCH) return napi_get_boolean(env, false, &result) == napi_ok ? result : NULL;
      return error_at(env, "macOS does not permit signalling the verified process", error ? error : errno);
    }
    return napi_get_boolean(env, true, &result) == napi_ok ? result : NULL;
  }
  int error = send_signal(&token, SIGKILL);
  if (error && error != ESRCH) return error_at(env, "macOS could not signal the verified process", error);
  return napi_get_boolean(env, error == 0, &result) == napi_ok ? result : NULL;
}

int darwin_coalition_exports(napi_env env, napi_value exports) {
  napi_property_descriptor entries[] = {
    {"coalitionCapabilities", NULL, identity_capabilities, NULL, NULL, NULL, napi_enumerable, NULL},
    {"coalitionIdentity", NULL, identity, NULL, NULL, NULL, napi_enumerable, NULL},
    {"coalitionMembers", NULL, members, NULL, NULL, NULL, napi_enumerable, NULL},
    {"signalIdentity", NULL, signal_identity, NULL, NULL, NULL, napi_enumerable, NULL},
  };
  return napi_define_properties(env, exports, sizeof(entries) / sizeof(*entries), entries) == napi_ok;
}
