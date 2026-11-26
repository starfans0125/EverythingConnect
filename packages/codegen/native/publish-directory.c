/* Move one directory on the same volume, with an exclusive destination. */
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
#include <sys/stdio.h>
#elif defined(__linux__)
#include <fcntl.h>
#include <sys/syscall.h>
#include <unistd.h>
#endif

int main(int argc, char **argv) {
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
