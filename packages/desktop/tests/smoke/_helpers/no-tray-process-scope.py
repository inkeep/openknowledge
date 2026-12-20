import ctypes
import os
import signal
import subprocess
import sys


PR_SET_CHILD_SUBREAPER = 36


def main(argv):
    prctl = ctypes.CDLL(None, use_errno=True).prctl
    prctl.argtypes = (ctypes.c_int,)
    zero = ctypes.c_ulong(0)
    if prctl(PR_SET_CHILD_SUBREAPER, ctypes.c_ulong(1), zero, zero, zero) != 0:
        errno = ctypes.get_errno()
        raise OSError(errno, os.strerror(errno))

    tray = subprocess.Popen(
        argv, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL
    )
    signal.signal(signal.SIGTERM, lambda *_: tray.terminate())
    tray_exit = tray.wait()
    while True:
        try:
            os.waitpid(-1, 0)
        except ChildProcessError:
            break
    if tray_exit != 0:
        raise subprocess.CalledProcessError(tray_exit, argv)


if __name__ == "__main__":
    main(sys.argv[1:])
