# Stand-in for native/coreaudio-tap in the live measurement: paced by the wall
# clock, blocking writes, a 5 s ring that drops the oldest, silence when empty.
# Its sound is a clock: a 50 ms beep at every second k since it started, at
# 500 + 50 * (k mod 32) Hz, so a beep found in a recording says when it was made.
import array, math, os, sys, threading, time

R = 16000
BEEP = R // 20
beeps = [array.array('f', (0.5 * math.sin(2 * math.pi * (500 + 50 * f) * i / R) for i in range(BEEP))) for f in range(32)]
rest = array.array('f', bytes(4 * (R - BEEP)))
ring, lock, t0 = array.array('f'), threading.Lock(), time.time()
made = dropped = written = 0
part = array.array('f')
second = 0
print('stand-in tap: starting', file=sys.stderr, flush=True)   # as coreaudio-tap does when its clock starts


def capture():
    global made, dropped, part, second
    while True:
        time.sleep(0.02)
        need = int((time.time() - t0) * R) - made
        while len(part) < need:
            part = part + beeps[second % 32] + rest
            second += 1
        with lock:
            ring.extend(part[:need])
            over = len(ring) - 5 * R
            if over > 0:
                del ring[:over]
                dropped += over
        del part[:need]
        made += need


threading.Thread(target=capture, daemon=True).start()
try:
    while True:
        time.sleep(0.05)
        need = min(int((time.time() - t0) * R) - written, R)
        if need <= 0:
            continue
        with lock:
            chunk = ring[:need]
            del ring[:need]
        chunk.extend([0.0] * (need - len(chunk)))
        sys.stdout.buffer.write(chunk.tobytes())
        sys.stdout.buffer.flush()
        written += need
        with open(os.environ['YCAL_FAKE_TAP_STATS'], 'w') as f:
            f.write(f'{made / R:.2f} {written / R:.2f} {dropped / R:.2f}\n')
except BrokenPipeError:
    os._exit(0)
