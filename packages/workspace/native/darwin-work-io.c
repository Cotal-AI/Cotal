#define _DARWIN_C_SOURCE
#define NAPI_VERSION 8
#include <node_api.h>
#include <mach/mach.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <termios.h>
#include <time.h>
#include <sys/ioctl.h>
#include <sys/file.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <unistd.h>

// Some SDKs only expose this kernel socket option from their private headers.
#ifndef LOCAL_PEERTOKEN
#define LOCAL_PEERTOKEN 0x006
#endif

static napi_value failure(napi_env env, const char *what) {
  char text[200];
  snprintf(text, sizeof(text), "%s: %s", what, strerror(errno));
  napi_throw_error(env, NULL, text);
  return NULL;
}

static napi_value integer(napi_env env, int value) {
  napi_value result;
  return napi_create_int32(env, value, &result) == napi_ok ? result : NULL;
}

static napi_value flush_record(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value arg;
  int32_t fd;
  if (napi_get_cb_info(env, info, &argc, &arg, NULL, NULL) != napi_ok || argc != 1 ||
      napi_get_value_int32(env, arg, &fd) != napi_ok) return NULL;
  if (fcntl(fd, F_FULLFSYNC) != 0) return failure(env, "could not flush the macOS work record to storage");
  return integer(env, 0);
}

static napi_value lock_record(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value arg;
  int32_t fd;
  if (napi_get_cb_info(env, info, &argc, &arg, NULL, NULL) != napi_ok || argc != 1 ||
      napi_get_value_int32(env, arg, &fd) != napi_ok) return NULL;
  if (flock(fd, LOCK_EX | LOCK_NB) == 0) return integer(env, 1);
  if (errno == EWOULDBLOCK) return integer(env, 0);
  return failure(env, "could not lock the work record");
}

static napi_value mirror_exit(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value arg;
  int32_t status;
  if (napi_get_cb_info(env, info, &argc, &arg, NULL, NULL) != napi_ok || argc != 1 ||
      napi_get_value_int32(env, arg, &status) != napi_ok) return NULL;
  if (WIFEXITED(status)) _exit(WEXITSTATUS(status));
  if (WIFSIGNALED(status)) {
    int sig = WTERMSIG(status);
    signal(sig, SIG_DFL);
    sigset_t unblocked;
    sigemptyset(&unblocked);
    sigaddset(&unblocked, sig);
    sigprocmask(SIG_UNBLOCK, &unblocked, NULL);
    raise(sig);
  }
  _exit(125);
}

static int socket_address(napi_env env, napi_value value, struct sockaddr_un *address) {
  size_t size;
  memset(address, 0, sizeof(*address));
  address->sun_family = AF_UNIX;
  if (napi_get_value_string_utf8(env, value, NULL, 0, &size) != napi_ok ||
      size == 0 || size >= sizeof(address->sun_path) ||
      napi_get_value_string_utf8(env, value, address->sun_path, sizeof(address->sun_path), &size) != napi_ok) {
    errno = EINVAL;
    return -1;
  }
  address->sun_len = SUN_LEN(address);
  return 0;
}

static int work_socket(void) {
  int fd = socket(AF_UNIX, SOCK_STREAM, 0);
  if (fd < 0) return -1;
  int yes = 1;
  if (fcntl(fd, F_SETFD, FD_CLOEXEC) != -1 && setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &yes, sizeof(yes)) == 0) return fd;
  int error = errno;
  close(fd);
  errno = error;
  return -1;
}

static napi_value listen_socket(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value arg;
  struct sockaddr_un addr;
  if (napi_get_cb_info(env, info, &argc, &arg, NULL, NULL) != napi_ok || argc != 1) return NULL;
  if (socket_address(env, arg, &addr)) return failure(env, "invalid work socket path");
  int fd = work_socket();
  if (fd < 0) return failure(env, "could not open the work socket");
  if (bind(fd, (struct sockaddr *)&addr, addr.sun_len) == 0 && listen(fd, 1) == 0) return integer(env, fd);
  int error = errno;
  close(fd);
  errno = error;
  return failure(env, "could not listen on the work socket");
}

static struct msghdr dispatch_message(struct iovec *byte, void *control, size_t length) {
  return (struct msghdr){.msg_iov = byte, .msg_iovlen = 1, .msg_control = control, .msg_controllen = length};
}

static int send_stdio(int peer, int terminal) {
  char value = 'D';
  struct iovec byte = {.iov_base = &value, .iov_len = sizeof(value)};
  union { struct cmsghdr header; char bytes[CMSG_SPACE(3 * sizeof(int))]; } control = {0};
  struct msghdr message = dispatch_message(&byte, control.bytes, sizeof(control.bytes));
  struct cmsghdr *header = CMSG_FIRSTHDR(&message);
  header->cmsg_len = CMSG_LEN(3 * sizeof(int));
  header->cmsg_level = SOL_SOCKET;
  header->cmsg_type = SCM_RIGHTS;
  const int descriptors[] = {terminal >= 0 ? terminal : STDIN_FILENO,
    terminal >= 0 ? terminal : STDOUT_FILENO, terminal >= 0 ? terminal : STDERR_FILENO};
  memcpy(CMSG_DATA(header), descriptors, sizeof(descriptors));
  return sendmsg(peer, &message, 0) == 1 ? 0 : -1;
}

static int read_stdio(int peer, int descriptors[3]) {
  char value;
  struct iovec byte = {.iov_base = &value, .iov_len = sizeof(value)};
  union { struct cmsghdr header; char bytes[CMSG_SPACE(3 * sizeof(int))]; } control = {0};
  struct msghdr message = dispatch_message(&byte, control.bytes, sizeof(control.bytes));
  if (recvmsg(peer, &message, 0) != 1) return -1;
  struct cmsghdr *header = CMSG_FIRSTHDR(&message);
  if (!header || header->cmsg_len != CMSG_LEN(3 * sizeof(int)) ||
      header->cmsg_level != SOL_SOCKET || header->cmsg_type != SCM_RIGHTS) { errno = EIO; return -1; }
  memcpy(descriptors, CMSG_DATA(header), 3 * sizeof(int));
  if (value != 'D' || (message.msg_flags & MSG_CTRUNC)) {
    for (int i = 0; i < 3; i++) close(descriptors[i]);
    errno = EIO;
    return -1;
  }
  return 0;
}

static bool matching_peer(int fd, uint32_t pid, uint32_t version) {
  audit_token_t token;
  socklen_t size = sizeof(token);
  return getsockopt(fd, SOL_LOCAL, LOCAL_PEERTOKEN, &token, &size) == 0 && size == sizeof(token) &&
    token.val[5] == pid && token.val[7] == version;
}

static ssize_t transfer(int fd, void *buffer, size_t size, bool writing) {
  size_t completed = 0;
  while (completed < size) {
    char *start = (char *)buffer + completed;
    ssize_t got = writing ? write(fd, start, size - completed) : read(fd, start, size - completed);
    if (got < 0 && errno == EINTR) continue;
    if (got <= 0) return got;
    completed += (size_t)got;
  }
  return (ssize_t)completed;
}

/* 1: a connection waits. 0: none came in time. -1: errno tells why. A signal does not end the wait. */
static int wait_for_connection(int listener, int timeout_ms) {
  uint64_t end = clock_gettime_nsec_np(CLOCK_MONOTONIC_RAW) + (uint64_t)timeout_ms * 1000000;
  struct pollfd ready = {.fd = listener, .events = POLLIN};
  for (;;) {
    uint64_t now = clock_gettime_nsec_np(CLOCK_MONOTONIC_RAW);
    int got = poll(&ready, 1, now < end ? (int)((end - now + 999999) / 1000000) : 0);
    if (got >= 0 || errno != EINTR) return got;
  }
}

static napi_value relay(napi_env env, napi_callback_info info) {
  size_t argc = 4;
  napi_value args[4];
  int32_t listener, pid, terminal;
  uint32_t version;
  if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok || argc != 4 ||
      napi_get_value_int32(env, args[0], &listener) != napi_ok || napi_get_value_int32(env, args[1], &pid) != napi_ok ||
      napi_get_value_uint32(env, args[2], &version) != napi_ok || napi_get_value_int32(env, args[3], &terminal) != napi_ok) return NULL;
  int connected = wait_for_connection(listener, 15000);
  if (connected == 0) errno = ETIMEDOUT;
  if (connected <= 0) return failure(env, "the work launcher did not connect");
  int peer = accept(listener, NULL, NULL);
  if (peer < 0) return failure(env, "could not accept the work launcher");
  if (!matching_peer(peer, (uint32_t)pid, version)) {
    close(peer);
    errno = EPERM;
    return failure(env, "the work socket peer is not the recorded launcher");
  }
  int yes = 1;
  int status;
  bool ok = setsockopt(peer, SOL_SOCKET, SO_NOSIGPIPE, &yes, sizeof(yes)) == 0 &&
    send_stdio(peer, terminal) == 0 && transfer(peer, &status, sizeof(status), false) == (ssize_t)sizeof(status);
  close(peer);
  if (!ok) { errno = EIO; return failure(env, "the work launcher did not report an exit status"); }
  return integer(env, status);
}

static char *text_arg(napi_env env, napi_value value) {
  size_t size;
  if (napi_get_value_string_utf8(env, value, NULL, 0, &size) != napi_ok) return NULL;
  char *text = malloc(size + 1);
  if (!text) return NULL;
  if (napi_get_value_string_utf8(env, value, text, size + 1, &size) == napi_ok && strlen(text) == size) return text;
  free(text);
  return NULL;
}

static void free_strings(char **strings) {
  if (!strings) return;
  for (size_t i = 0; strings[i]; i++) free(strings[i]);
  free(strings);
}

static char **string_args(napi_env env, napi_value value) {
  uint32_t length;
  if (napi_get_array_length(env, value, &length) != napi_ok) return NULL;
  char **strings = calloc((size_t)length + 1, sizeof(*strings));
  if (!strings) return NULL;
  for (uint32_t i = 0; i < length; i++) {
    napi_value entry;
    if (napi_get_element(env, value, i, &entry) == napi_ok) strings[i] = text_arg(env, entry);
    if (!strings[i]) { free_strings(strings); return NULL; }
  }
  return strings;
}

// After fork only async-signal-safe operations may precede exec in the child of Node.
static void run_child(int descriptors[3], const char *cwd, char **args, char **environment, char **paths, bool terminal) {
  if ((terminal && (setsid() < 0 || ioctl(descriptors[0], TIOCSCTTY, 0) == -1)) || chdir(cwd) == -1) _exit(125);
  for (int i = 0; i < 3; i++) if (dup2(descriptors[i], i) == -1) _exit(125);
  for (int i = 0; i < 3; i++) if (descriptors[i] > 2) close(descriptors[i]);
  sigset_t empty;
  sigemptyset(&empty);
  sigprocmask(SIG_SETMASK, &empty, NULL);
  for (int sig = 1; sig < NSIG; sig++) if (sig != SIGKILL && sig != SIGSTOP) signal(sig, SIG_DFL);
  bool denied = false;
  for (int i = 0; paths[i]; i++) {
    execve(paths[i], args, environment);
    if (errno == EACCES) denied = true;
    else if (errno != ENOENT && errno != ENOTDIR) _exit(126);
  }
  _exit(denied ? 126 : 127);
}

static int run_work(const struct sockaddr_un *addr, const char *cwd, char **args, char **environment, char **paths,
    int32_t relay_pid, uint32_t relay_version) {
  int fd = work_socket();
  if (fd < 0) return -1;
  int descriptors[3];
  // XNU assigns the listening side's peer identity in accept(). The descriptor frame
  // confirms accept() has happened before this side checks that identity.
  struct timeval timeout = {.tv_sec = 10};
  if (setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, sizeof(timeout)) ||
      connect(fd, (const struct sockaddr *)addr, addr->sun_len) || read_stdio(fd, descriptors)) {
    int error = errno;
    close(fd);
    errno = error ? error : EIO;
    return -1;
  }
  if (!matching_peer(fd, (uint32_t)relay_pid, relay_version)) {
    for (int i = 0; i < 3; i++) close(descriptors[i]);
    close(fd);
    errno = EPERM;
    return -1;
  }
  bool terminal = isatty(descriptors[0]);
  pid_t child = fork();
  if (child == 0) run_child(descriptors, cwd, args, environment, paths, terminal);
  for (int i = 0; i < 3; i++) close(descriptors[i]);
  int status = 125 << 8;
  if (child > 0) {
    pid_t waited;
    do { waited = waitpid(child, &status, 0); } while (waited == -1 && errno == EINTR);
    if (waited != child) status = 125 << 8;
  }
  (void)transfer(fd, &status, sizeof(status), true);
  close(fd);
  return 0;
}

static napi_value launch(napi_env env, napi_callback_info info) {
  size_t argc = 7;
  napi_value args[7];
  int32_t relay_pid;
  uint32_t relay_version;
  struct sockaddr_un addr;
  if (napi_get_cb_info(env, info, &argc, args, NULL, NULL) != napi_ok || argc != 7 ||
      napi_get_value_int32(env, args[5], &relay_pid) != napi_ok ||
      napi_get_value_uint32(env, args[6], &relay_version) != napi_ok) return NULL;
  if (socket_address(env, args[0], &addr)) return failure(env, "invalid work socket path");
  char *cwd = text_arg(env, args[1]);
  char **argv = string_args(env, args[2]);
  char **environment = string_args(env, args[3]);
  char **paths = string_args(env, args[4]);
  errno = EINVAL;
  int status = cwd && argv && argv[0] && environment && paths && paths[0]
    ? run_work(&addr, cwd, argv, environment, paths, relay_pid, relay_version) : -1;
  int error = errno;
  free(cwd);
  free_strings(argv);
  free_strings(environment);
  free_strings(paths);
  errno = error;
  return status == 0 ? integer(env, 0) : failure(env, "could not start macOS agent work");
}

int darwin_work_io_exports(napi_env env, napi_value exports) {
  napi_property_descriptor entries[] = {
    {"workListen", NULL, listen_socket, NULL, NULL, NULL, napi_enumerable, NULL},
    {"workRelay", NULL, relay, NULL, NULL, NULL, napi_enumerable, NULL},
    {"workLaunch", NULL, launch, NULL, NULL, NULL, napi_enumerable, NULL},
    {"workLock", NULL, lock_record, NULL, NULL, NULL, napi_enumerable, NULL},
    {"workExit", NULL, mirror_exit, NULL, NULL, NULL, napi_enumerable, NULL},
    {"workFlush", NULL, flush_record, NULL, NULL, NULL, napi_enumerable, NULL},
  };
  return napi_define_properties(env, exports, sizeof(entries) / sizeof(*entries), entries) == napi_ok;
}
