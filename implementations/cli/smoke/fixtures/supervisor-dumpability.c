#define _GNU_SOURCE
#include <sys/prctl.h>
#include <sys/mman.h>
#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <time.h>
#include <signal.h>
#include <unistd.h>
static volatile sig_atomic_t running = 1;
static void stop(int signal) { (void)signal; running = 0; }
int main(int argc, char **argv) {
  signal(SIGTERM, stop);
  if (argc > 1 && strcmp(argv[1], "map") == 0) {
    char path[4096];
    if (!fgets(path, sizeof(path), stdin)) return 1;
    path[strcspn(path, "\n")] = 0;
    int fd = open(path, O_RDONLY);
    if (fd < 0 || mmap(NULL, 1, PROT_READ, MAP_PRIVATE, fd, 0) == MAP_FAILED) return 1;
    close(fd);
    puts("ready");
    fflush(stdout);
    while (running) pause();
    return 0;
  }
  if (argc > 1 && strcmp(argv[1], "unreadable") == 0) {
    if (prctl(PR_SET_DUMPABLE, 0) != 0) return 1;
    while (running) pause();
    return 0;
  }
  struct timespec delay = {0, 100000};
  while (running) {
    prctl(PR_SET_DUMPABLE, 1);
    nanosleep(&delay, 0);
    prctl(PR_SET_DUMPABLE, 0);
    nanosleep(&delay, 0);
  }
  return 0;
}
