#define _GNU_SOURCE
#define _DARWIN_C_SOURCE

#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/types.h>
#include <sys/un.h>
#include <unistd.h>

#ifdef __APPLE__
#include <libproc.h>
#include <sys/sysctl.h>

/* Obtain this selector from the public XNU sysctl ABI on SDKs which omit it. */
#ifndef KERN_PROCARGS2
#define KERN_PROCARGS2 49
#endif

#define MAX_PROCESS_ARGUMENT_BYTES (256 * 1024)
#endif

/* Node inherits the server end of the accepted socket as descriptor 3. */
static int socket_peer(void) {
    const int socket_fd = 3;
    pid_t pid;
    uid_t uid;
#ifdef __linux__
    struct ucred credentials;
    socklen_t size = sizeof(credentials);
    if (getsockopt(socket_fd, SOL_SOCKET, SO_PEERCRED, &credentials, &size) != 0 ||
        size != sizeof(credentials)) return EXIT_FAILURE;
    pid = credentials.pid;
    uid = credentials.uid;
#elif defined(__APPLE__)
    gid_t gid;
    socklen_t size = sizeof(pid);
    if (getsockopt(socket_fd, SOL_LOCAL, LOCAL_PEERPID, &pid, &size) != 0 ||
        size != sizeof(pid) || getpeereid(socket_fd, &uid, &gid) != 0) return EXIT_FAILURE;
#else
    return EXIT_FAILURE;
#endif
    if (pid <= 1) return EXIT_FAILURE;
    return printf("%ld %lu\n", (long)pid, (unsigned long)uid) > 0 ? EXIT_SUCCESS : EXIT_FAILURE;
}

#ifdef __APPLE__
/* Return the NUL-delimited argv only. The kernel buffer can also contain env. */
static int process_arguments(pid_t pid) {
    int query[] = {CTL_KERN, KERN_PROCARGS2, pid};
    size_t size = 0;
    if (sysctl(query, 3, NULL, &size, NULL, 0) != 0 ||
        size <= sizeof(int) || size > MAX_PROCESS_ARGUMENT_BYTES) return EXIT_FAILURE;
    char *data = malloc(size);
    if (data == NULL) return EXIT_FAILURE;
    int status = EXIT_FAILURE;
    if (sysctl(query, 3, data, &size, NULL, 0) != 0 || size <= sizeof(int)) goto finish;
    int argc;
    memcpy(&argc, data, sizeof(argc));
    if (argc <= 0 || argc > 4096) goto finish;
    const char *limit = data + size;
    const char *cursor = data + sizeof(argc);
    const char *executable_end = memchr(cursor, '\0', (size_t)(limit - cursor));
    if (executable_end == NULL || executable_end == cursor) goto finish;
    cursor = executable_end + 1;
    /* Padding follows the saved executable path. Empty args after argv[0] are real. */
    while (cursor < limit && *cursor == '\0') cursor++;
    const char *first = cursor;
    for (int i = 0; i < argc; i++) {
        const char *end = memchr(cursor, '\0', (size_t)(limit - cursor));
        if (end == NULL) goto finish;
        cursor = end + 1;
    }
    const size_t length = (size_t)(cursor - first);
    if (fwrite(first, 1, length, stdout) == length && fflush(stdout) == 0) status = EXIT_SUCCESS;
finish:
    free(data);
    return status;
}

static int process_executable(pid_t pid) {
    char path[PROC_PIDPATHINFO_MAXSIZE];
    if (proc_pidpath(pid, path, sizeof(path)) <= 0 || path[0] != '/') return EXIT_FAILURE;
    const size_t length = strnlen(path, sizeof(path));
    if (length == sizeof(path)) return EXIT_FAILURE;
    return fwrite(path, 1, length, stdout) == length && fflush(stdout) == 0 ? EXIT_SUCCESS : EXIT_FAILURE;
}
#endif

int main(int argc, char **argv) {
    if (argc == 2 && strcmp(argv[1], "peer") == 0) return socket_peer();
#ifdef __APPLE__
    if (argc == 3) {
        char *end;
        const long pid = strtol(argv[2], &end, 10);
        if (end == argv[2] || *end != '\0' || pid <= 1 || pid > INT_MAX) return EXIT_FAILURE;
        if (strcmp(argv[1], "argv") == 0) return process_arguments((pid_t)pid);
        if (strcmp(argv[1], "executable") == 0) return process_executable((pid_t)pid);
    }
#endif
    return EXIT_FAILURE;
}
