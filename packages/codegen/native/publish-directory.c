/* Publish a directory on the same volume. */
#ifdef _WIN32
#include <windows.h>
#include <stdio.h>

int wmain(int argc, wchar_t **argv) {
    if (argc != 3) return 64;
    if (MoveFileExW(argv[1], argv[2], 0)) return 0;
    DWORD error = GetLastError();
    if (error == ERROR_ALREADY_EXISTS || error == ERROR_FILE_EXISTS) return 2;
    if (error == ERROR_NOT_SUPPORTED || error == ERROR_CALL_NOT_IMPLEMENTED) return 3;
    fprintf(stderr, "MoveFileExW failed (%lu)\n", (unsigned long)error);
    return 1;
}
#else
#define _GNU_SOURCE
#include <errno.h>
#include <stdio.h>
#include <string.h>
#if defined(__APPLE__)
#include <fcntl.h>
#include <inttypes.h>
#include <sys/file.h>
#include <sys/stat.h>
#include <sys/stdio.h>
#include <unistd.h>
#elif defined(__linux__)
#include <fcntl.h>
#include <sys/syscall.h>
#include <unistd.h>
#endif

#if defined(__APPLE__)
static int component(const char *name) {
    return name[0] && !strchr(name, '/') && strcmp(name, ".") && strcmp(name, "..");
}

static int matches_directory(int fd, const char *name, const char *expected) {
    struct stat info;
    char identity[64];
    if (fstatat(fd, name, &info, AT_SYMLINK_NOFOLLOW) != 0 || !S_ISDIR(info.st_mode)) return 0;
    snprintf(identity, sizeof(identity), "%ju:%ju", (uintmax_t)info.st_dev, (uintmax_t)info.st_ino);
    return strcmp(identity, expected) == 0;
}

/* Both names are relative to held directory descriptors. Serialize cooperating publishers
 * only while comparing the inspected inodes and committing their final names. */
static int publish_app(const char *parent, const char *stage, const char *name,
                       const char *candidate, const char *previous) {
    if (!component(stage) || !component(name)) return 64;
    const int flags = O_RDONLY | O_DIRECTORY | O_NOFOLLOW;
    int target = open(parent, flags);
    if (target < 0) { perror("Open bundle parent"); return 1; }
    if (flock(target, LOCK_EX | LOCK_NB) < 0) {
        if (errno == EWOULDBLOCK) return 4;
        perror("Lock bundle parent"); return 1;
    }
    int source = openat(target, stage, flags);
    if (source < 0) { perror("Open bundle stage"); return 1; }
    int replace = strcmp(previous, "-") != 0;
    if (!matches_directory(source, name, candidate) || (replace && !matches_directory(target, name, previous))) return 2;
    if (renameatx_np(source, name, target, name, replace ? RENAME_SWAP : RENAME_EXCL) == 0) {
        if (!replace || matches_directory(source, name, previous)) return 0;
        if (matches_directory(target, name, candidate) && renameatx_np(source, name, target, name, RENAME_SWAP) == 0) return 2;
        fprintf(stderr, "Unexpected displaced entry; preserve the publication stage\n");
        return 1;
    }
    if (errno == EEXIST || errno == ENOTEMPTY || errno == ENOENT) return 2;
    if (errno == ENOTSUP || errno == EINVAL) return 3;
    perror("Publish app bundle"); return 1;
}
#endif

int main(int argc, char **argv) {
#if defined(__APPLE__)
    if (argc == 7 && strcmp(argv[1], "--publish-app") == 0) {
        return publish_app(argv[2], argv[3], argv[4], argv[5], argv[6]);
    }
#endif
    if (argc != 3) return 64;
#if defined(__APPLE__)
    if (renamex_np(argv[1], argv[2], RENAME_EXCL) == 0) return 0;
#elif defined(__linux__) && defined(SYS_renameat2)
    /* RENAME_NOREPLACE is 1 in the Linux UAPI. */
    if (syscall(SYS_renameat2, AT_FDCWD, argv[1], AT_FDCWD, argv[2], 1U) == 0) return 0;
#else
    (void)argv;
    return 3;
#endif
    const int error = errno;
    if (error == EEXIST || error == ENOTEMPTY) return 2;
    if (error == ENOSYS || error == ENOTSUP || error == EOPNOTSUPP || error == EINVAL) return 3;
    fprintf(stderr, "Exclusive directory rename failed: %s\n", strerror(error));
    return 1;
}
#endif
