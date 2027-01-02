#include <dlfcn.h>
#include <errno.h>
#include <inttypes.h>
#include <libproc.h>
#include <mach/mach.h>
#include <fcntl.h>
#include <spawn.h>
#include <poll.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <unistd.h>

extern char **environ;

static int keychain_status(void) {
    posix_spawn_file_actions_t actions;
    if (posix_spawn_file_actions_init(&actions)) return -1;
    int error = posix_spawn_file_actions_addopen(&actions, STDOUT_FILENO, "/dev/null", O_WRONLY, 0);
    if (!error) error = posix_spawn_file_actions_addopen(&actions, STDERR_FILENO, "/dev/null", O_WRONLY, 0);
    pid_t pid;
    char *args[] = {"security", "show-keychain-info", NULL};
    if (!error) error = posix_spawn(&pid, "/usr/bin/security", &actions, NULL, args, environ);
    posix_spawn_file_actions_destroy(&actions);
    if (error) return -1;
    for (int attempt = 0; attempt < 30; attempt++) {
        int status;
        pid_t ended = waitpid(pid, &status, WNOHANG);
        if (ended == pid) return WIFEXITED(status) ? WEXITSTATUS(status) : -1;
        if (ended < 0) return -1;
        poll(NULL, 0, 100);
    }
    kill(pid, SIGKILL);
    waitpid(pid, NULL, 0);
    return -1;
}

static void identity(pid_t pid) {
    uint64_t unique[32] = {0}, coalition[32] = {0};
    int u = proc_pidinfo(pid, 17, 0, unique, sizeof(unique));
    int ue = u <= 0 ? errno : 0;
    int c = proc_pidinfo(pid, 20, 0, coalition, sizeof(coalition));
    int ce = c <= 0 ? errno : 0;
    pid_t (*responsible)(pid_t) = dlsym(RTLD_DEFAULT, "responsibility_get_pid_responsible_for_pid");
    printf("%d %d %d %d %d %" PRIu64 " %" PRIu64 " %" PRIu64 " %" PRIu64 " %d\n",
        pid, u, ue, c, ce, unique[2], unique[3], coalition[0], coalition[1],
        responsible ? responsible(pid) : -1);
}

static int report_pids(const char *path, pid_t child, int keychain, pid_t spawned) {
    FILE *file = fopen(path, "wx");
    if (!file) return 1;
    fprintf(file, "%d %d %d %d\n", getpid(), child, keychain, spawned);
    return fclose(file) != 0;
}

static int report(const char *path) {
    int ready[2];
    if (pipe(ready) == -1) return 1;
    pid_t child = fork();
    if (child == -1) return 1;
    if (child == 0) {
        close(ready[0]);
        if (setsid() == -1 || write(ready[1], "1", 1) != 1) _exit(1);
        close(ready[1]);
        execl("/bin/sleep", "sleep", "25", NULL);
        _exit(1);
    }
    close(ready[1]);
    char byte;
    if (read(ready[0], &byte, 1) != 1) return 1;
    close(ready[0]);
    int keychain = keychain_status();
    pid_t spawned;
    char *args[] = {"sleep", "25", NULL};
    if (posix_spawn(&spawned, "/bin/sleep", NULL, NULL, args, environ)) return 1;
    if (report_pids(path, child, keychain, spawned)) return 1;
    sleep(25);
    return 0;
}

static int durability(const char *path) {
    int dir = open(path, O_RDONLY | O_DIRECTORY);
    if (dir < 0) return 1;
    int synced = fsync(dir);
    int sync_error = synced ? errno : 0;
    int file = openat(dir, "lock", O_CREAT | O_WRONLY | O_EXCL, 0600);
    if (file < 0) return 1;
    int flushed = fcntl(file, F_FULLFSYNC);
    int flush_error = flushed ? errno : 0;
    if (close(file) != 0) return 1;
    file = openat(dir, "lock", O_RDONLY);
    if (file < 0) return 1;
    int locked = flock(file, LOCK_EX | LOCK_NB);
    printf("directory fsync=%d errno=%d; full file sync=%d errno=%d; exclusive read-only flock=%d errno=%d\n",
        synced, sync_error, flushed, flush_error, locked, locked ? errno : 0);
    close(file);
    close(dir);
    return 0;
}

static void census(void) {
    pid_t pids[16384];
    int size = proc_listallpids(pids, sizeof(pids));
    int total = 0, denied = 0, vanished = 0, own = 0;
    for (int i = 0; i < size; i++) {
        if (pids[i] == 0) continue;
        uint64_t coalition[32];
        int c = proc_pidinfo(pids[i], 20, 0, coalition, sizeof(coalition));
        if (c <= 0 && errno == ESRCH) vanished++;
        else if (c <= 0) {
            denied++;
            struct proc_bsdinfo info;
            int b = proc_pidinfo(pids[i], PROC_PIDTBSDINFO, 0, &info, sizeof(info));
            if (b == sizeof(info) && (info.pbi_uid == getuid() || info.pbi_ruid == getuid())) own++;
        }
        total++;
    }
    printf("listed=%d denied=%d vanished=%d denied-with-same-uid=%d\n", total, denied, vanished, own);
}

static void usage(uint64_t id) {
    uint64_t counts[128] = {0};
    int (*usage_of)(uint64_t, void *, size_t) = dlsym(RTLD_DEFAULT, "coalition_info_resource_usage");
    if (!usage_of) { puts("coalition usage is unavailable"); return; }
    errno = 0;
    int rc = usage_of(id, counts, sizeof(counts));
    printf("coalition usage: rc=%d errno=%d started=%" PRIu64 " exited=%" PRIu64 "\n", rc, errno, counts[0], counts[1]);
}

static void controls(pid_t pid, const char *kill_version) {
    uint64_t unique[32] = {0}, coalition[32] = {0};
    if (proc_pidinfo(pid, 17, 0, unique, sizeof(unique)) != 56 ||
        proc_pidinfo(pid, 20, 0, coalition, sizeof(coalition)) != 40) return;
    int (*signal_to)(audit_token_t *, int) = dlsym(RTLD_DEFAULT, "proc_signal_with_audittoken");
    int (*list)(int, int, void *, int) = dlsym(RTLD_DEFAULT, "proc_listcoalitions");
    fprintf(stdout, "pid=%d pidversion=%u resource=%" PRIu64 "\n", pid, (uint32_t)unique[4], coalition[0]);
    usage(coalition[0]);
    audit_token_t token = {.val = {0, 0, 0, 0, 0, (uint32_t)pid, 0, (uint32_t)unique[4]}};
    if (signal_to) {
        token.val[7] ^= 0x80000000;
        printf("wrong-version audit-token SIGCONT: %d\n", signal_to(&token, SIGCONT));
        token.val[7] ^= 0x80000000;
        printf("audit-token SIGCONT: %d\n", signal_to(&token, SIGCONT));
        if (kill_version && (uint32_t)strtoul(kill_version, NULL, 10) == token.val[7]) printf("audit-token SIGKILL: %d\n", signal_to(&token, SIGKILL));
    } else puts("audit-token signalling is unavailable");
    if (list) {
        struct { uint64_t id; uint32_t type, tasks; } entries[16384];
        errno = 0;
        int count = list(2, 0, entries, sizeof(entries));
        int found = 0, tasks = -1;
        for (int i = 0; i < count / (int)sizeof(entries[0]); i++) {
            if (entries[i].id == coalition[0]) { found++; tasks = (int)entries[i].tasks; }
        }
        printf("coalition table: bytes=%d errno=%d found=%d tasks=%d\n", count, errno, found, tasks);
    } else puts("coalition table is unavailable");
}

int main(int argc, char **argv) {
    if (argc == 3 && strcmp(argv[1], "durability") == 0) return durability(argv[2]);
    if (argc == 3 && strcmp(argv[1], "usage") == 0) {
        usage(strtoull(argv[2], NULL, 10));
        return 0;
    }
    if (argc == 3 && strcmp(argv[1], "report") == 0) return report(argv[2]);
    if (argc >= 3 && strcmp(argv[1], "controls") == 0) {
        controls(atoi(argv[2]), argc == 4 ? argv[3] : NULL);
        return 0;
    }
    if (argc == 2 && strcmp(argv[1], "keychain") == 0) {
        printf("%d\n", keychain_status());
        return 0;
    }
    if (argc == 2 && strcmp(argv[1], "census") == 0) {
        census();
        return 0;
    }
    if (argc == 1) identity(getpid());
    for (int i = 1; i < argc; i++) identity(atoi(argv[i]));
    return 0;
}
