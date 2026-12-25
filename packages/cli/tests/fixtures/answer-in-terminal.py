import errno
import os
import pty
import sys

question, keys, *command = sys.argv[1:]
child, terminal = pty.fork()
if child == 0:
    os.execv(command[0], command)

transcript = bytearray()
answered = False
while True:
    try:
        block = os.read(terminal, 8192)
    except OSError as error:
        if error.errno != errno.EIO:
            raise
        break
    if not block:
        break
    transcript.extend(block)
    sys.stdout.buffer.write(block)
    sys.stdout.buffer.flush()
    if not answered and question.encode() in transcript:
        os.write(terminal, keys.encode())
        answered = True

sys.exit(os.waitstatus_to_exitcode(os.waitpid(child, 0)[1]))
