"""Run a test child with its own Windows console, never signal the CI console.

Parent requests one Ctrl+C with an ETX on this helper's stdin. In pipe mode
the real Windows CTRL_C_EVENT preserves separate stdout/stderr. In terminal
mode ConPTY receives a real terminal input byte. No production test hooks.
"""
import ctypes as c
from ctypes import wintypes as w
import os
import subprocess
import sys
import threading
import time

K = c.WinDLL("kernel32", use_last_error=True)


def api(name, result, *args):
    fn = getattr(K, name)
    fn.restype, fn.argtypes = result, args
    return fn


def check(ok):
    if not ok:
        raise c.WinError(c.get_last_error())


close = api("CloseHandle", w.BOOL, w.HANDLE)
free_console = api("FreeConsole", w.BOOL)
attach_console = api("AttachConsole", w.BOOL, w.DWORD)
console_processes = api("GetConsoleProcessList", w.DWORD, c.POINTER(w.DWORD), w.DWORD)
ignore_ctrl = api("SetConsoleCtrlHandler", w.BOOL, c.c_void_p, w.BOOL)
send_ctrl = api("GenerateConsoleCtrlEvent", w.BOOL, w.DWORD, w.DWORD)


def request(action, terminate_child):
    if os.read(sys.stdin.fileno(), 1) == b"\x03":
        try:
            action()
        except Exception as error:
            print(f"Windows console interrupt failed: {error}", file=sys.stderr, flush=True)
            # Fail visibly instead of silently treating termination as cancellation.
            terminate_child()


def pipe_child(args):
    # No CREATE_NEW_PROCESS_GROUP: that flag disables CTRL+C handling.
    with subprocess.Popen(args, stdin=subprocess.DEVNULL,
                          creationflags=subprocess.CREATE_NEW_CONSOLE) as child:
        def interrupt():
            check(free_console())
            check(attach_console(child.pid))
            try:
                ids = (w.DWORD * 8)()
                n = console_processes(ids, len(ids))
                # Refuse any console that isn't owned by this test and its child.
                if n != 2 or set(ids[:n]) != {os.getpid(), child.pid}:
                    raise RuntimeError(f"unexpected console membership: helper={os.getpid()} child={child.pid} count={n} ids={list(ids[:min(n, len(ids))])} error={c.get_last_error()}")
                check(ignore_ctrl(None, True))
                check(send_ctrl(0, 0))
                time.sleep(0.1)
            finally:
                check(free_console())

        threading.Thread(target=request, args=(interrupt, child.kill), daemon=True).start()
        try:
            return child.wait(timeout=55)
        except subprocess.TimeoutExpired:
            child.kill()
            child.wait()
            raise


class COORD(c.Structure):
    _fields_ = [("X", w.SHORT), ("Y", w.SHORT)]


class STARTUPINFO(c.Structure):
    _fields_ = [("cb", w.DWORD), ("reserved", w.LPWSTR), ("desktop", w.LPWSTR),
                ("title", w.LPWSTR), ("x", w.DWORD), ("y", w.DWORD),
                ("xsize", w.DWORD), ("ysize", w.DWORD), ("xchars", w.DWORD),
                ("ychars", w.DWORD), ("fill", w.DWORD), ("flags", w.DWORD),
                ("show", w.WORD), ("reserved2", w.WORD), ("reservedBytes", c.c_void_p),
                ("stdin", w.HANDLE), ("stdout", w.HANDLE), ("stderr", w.HANDLE)]


class STARTUPINFOEX(c.Structure):
    _fields_ = [("startup", STARTUPINFO), ("attributes", c.c_void_p)]


class PROCESS_INFORMATION(c.Structure):
    _fields_ = [("process", w.HANDLE), ("thread", w.HANDLE),
                ("pid", w.DWORD), ("tid", w.DWORD)]


def terminal_child(args):
    # Microsoft ConPTY contract: separate synchronous input/output pipes,
    # EXTENDED_STARTUPINFO_PRESENT, and continuous output draining.
    import msvcrt
    variant = os.environ.get("ATLAS_PROBE_VARIANT", "baseline")
    if variant == "detached":
        check(free_console())
    pipe = api("CreatePipe", w.BOOL, c.POINTER(w.HANDLE), c.POINTER(w.HANDLE), c.c_void_p, w.DWORD)
    create_pty = api("CreatePseudoConsole", c.c_long, COORD, w.HANDLE, w.HANDLE,
                     w.DWORD, c.POINTER(w.HANDLE))
    close_pty = api("ClosePseudoConsole", None, w.HANDLE)
    init_attr = api("InitializeProcThreadAttributeList", w.BOOL, c.c_void_p,
                    w.DWORD, w.DWORD, c.POINTER(c.c_size_t))
    update_attr = api("UpdateProcThreadAttribute", w.BOOL, c.c_void_p, w.DWORD,
                      c.c_size_t, c.c_void_p, c.c_size_t, c.c_void_p, c.c_void_p)
    delete_attr = api("DeleteProcThreadAttributeList", None, c.c_void_p)
    create = api("CreateProcessW", w.BOOL, w.LPCWSTR, w.LPWSTR, c.c_void_p,
                 c.c_void_p, w.BOOL, w.DWORD, c.c_void_p, w.LPCWSTR,
                 c.POINTER(STARTUPINFOEX), c.POINTER(PROCESS_INFORMATION))
    wait = api("WaitForSingleObject", w.DWORD, w.HANDLE, w.DWORD)
    get_exit = api("GetExitCodeProcess", w.BOOL, w.HANDLE, c.POINTER(w.DWORD))
    terminate = api("TerminateProcess", w.BOOL, w.HANDLE, w.UINT)
    in_read, in_write, out_read, out_write, pty = (w.HANDLE() for _ in range(5))
    check(pipe(c.byref(in_read), c.byref(in_write), None, 0))
    check(pipe(c.byref(out_read), c.byref(out_write), None, 0))
    if create_pty(COORD(100, 24), in_read, out_write, 0, c.byref(pty)) != 0:
        raise RuntimeError("CreatePseudoConsole failed")
    if variant != "close-after":
        check(close(in_read))
        check(close(out_write))
    size = c.c_size_t()
    init_attr(None, 1, 0, c.byref(size))
    attributes = c.create_string_buffer(size.value)
    check(init_attr(attributes, 1, 0, c.byref(size)))
    check(update_attr(attributes, 0, 0x00020016, pty, c.sizeof(pty), None, None))
    startup = STARTUPINFOEX()
    startup.startup.cb = c.sizeof(startup)
    if variant == "stdhandles":
        # Explicit null std handles prevent inheritance from the redirected
        # helper. Microsoft Terminal issue #11276; node-pty uses this too.
        startup.startup.flags = 0x00000100  # STARTF_USESTDHANDLES
    startup.attributes = c.cast(attributes, c.c_void_p)
    info = PROCESS_INFORMATION()
    cmd = c.create_unicode_buffer(subprocess.list2cmdline(args))
    try:
        check(create(None, cmd, None, None, False, 0x00080000,
                     None, None, c.byref(startup), c.byref(info)))
    finally:
        delete_attr(attributes)
        if variant == "close-after":
            check(close(in_read))
            check(close(out_write))
    check(close(info.thread))
    with os.fdopen(msvcrt.open_osfhandle(out_read.value, os.O_RDONLY | os.O_BINARY), "rb", buffering=0) as output:
        with os.fdopen(msvcrt.open_osfhandle(in_write.value, os.O_WRONLY | os.O_BINARY), "wb", buffering=0) as input_stream:
            def drain():
                while chunk := output.read(65536):
                    sys.stdout.buffer.write(chunk)
                    sys.stdout.buffer.flush()
            reader = threading.Thread(target=drain, daemon=True)
            reader.start()
            threading.Thread(target=request, args=(lambda: input_stream.write(b"\x03"), lambda: terminate(info.process, 2)), daemon=True).start()
            try:
                if (wait_result := wait(info.process, int(os.environ.get("ATLAS_PROBE_TIMEOUT_MS", "55000")))) != 0:
                    check(terminate(info.process, 2))
                    wait(info.process, 5000)
                    raise TimeoutError(f"ConPTY child timed out: pid={info.pid} wait={wait_result} error={c.get_last_error()}")
                code = w.DWORD()
                check(get_exit(info.process, c.byref(code)))
                return code.value
            finally:
                close_pty(pty)
                reader.join(timeout=5)
                check(close(info.process))


if __name__ == "__main__":
    mode, *args = sys.argv[1:]
    if mode not in {"pipe", "terminal"} or not args:
        raise ValueError("expected pipe|terminal followed by child argv")
    # Git/CI launchers can inherit a Ctrl+C-ignore flag; children must not.
    check(ignore_ctrl(None, False))
    sys.exit((pipe_child if mode == "pipe" else terminal_child)(args))
