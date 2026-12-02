/* A small native launcher; the application runs in its bundled, unmodified Node. */
#include <stdio.h>
#include <stdlib.h>

#ifdef _WIN32
#include <windows.h>
#include <process.h>
#include <wchar.h>
static BOOL WINAPI keep_parent(DWORD event) {
    return event == CTRL_C_EVENT || event == CTRL_BREAK_EVENT;
}
int wmain(int argc, wchar_t **argv) {
    wchar_t root[32768], node[32768], script[32768];
    wchar_t node_arg[32770], script_arg[32770];
    DWORD length = GetModuleFileNameW(NULL, root, 32768);
    if (!length || length >= 32768 || !wcsrchr(root, L'\\')) return 1;
    *wcsrchr(root, L'\\') = L'\0';
    if (swprintf_s(node, 32768, L"%ls\\runtime\\node.exe", root) < 0 ||
        swprintf_s(script, 32768, L"%ls\\resources\\boot.mjs", root) < 0) return 1;
    const wchar_t **args = calloc((size_t)argc + 2, sizeof(*args));
    if (!args) return 1;
    /* The Windows CRT joins spawn arguments without quoting paths with spaces. */
    swprintf_s(node_arg, 32770, L"\"%ls\"", node);
    swprintf_s(script_arg, 32770, L"\"%ls\"", script);
    args[0] = node_arg; args[1] = script_arg;
    for (int i = 1; i < argc; i++) args[i + 1] = argv[i];
    SetConsoleCtrlHandler(keep_parent, TRUE);
    intptr_t result = _wspawnv(_P_WAIT, node, args);
    free(args);
    if (result == -1) { perror("Cannot start bundled Node.js"); return 1; }
    return (int)result;
}
#else
#include <limits.h>
#include <string.h>
#include <unistd.h>
#ifdef __APPLE__
#include <mach-o/dyld.h>
#endif
int main(int argc, char **argv) {
    char executable[PATH_MAX], resolved[PATH_MAX], node[PATH_MAX], script[PATH_MAX];
#ifdef __APPLE__
    uint32_t size = sizeof(executable);
    if (_NSGetExecutablePath(executable, &size) != 0) return 1;
#else
    ssize_t length = readlink("/proc/self/exe", executable, sizeof(executable) - 1);
    if (length < 0 || length >= (ssize_t)sizeof(executable) - 1) return 1;
    executable[length] = '\0';
#endif
    if (!realpath(executable, resolved) || !strrchr(resolved, '/')) return 1;
    *strrchr(resolved, '/') = '\0';
    if (snprintf(node, sizeof(node), "%s/runtime/bin/node", resolved) >= (int)sizeof(node) ||
        snprintf(script, sizeof(script), "%s/resources/boot.mjs", resolved) >= (int)sizeof(script)) return 1;
    char **args = calloc((size_t)argc + 2, sizeof(*args));
    if (!args) return 1;
    args[0] = node; args[1] = script;
    for (int i = 1; i < argc; i++) args[i + 1] = argv[i];
    execv(node, args);
    perror("Cannot start bundled Node.js");
    free(args);
    return 1;
}
#endif
