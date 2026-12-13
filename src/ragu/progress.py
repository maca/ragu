"""One line per pass: each lane is paced on its own recent items, so a slow start
or a server hiccup cannot project a week of work."""
import collections
import shutil
import sys
import threading
import time

NAME = 12
SMOOTH = 60  # items the pace is measured over


class Progress:
    WIDTH = 30
    bars = []
    current = None  # the lane being worked on; the others wait their turn
    lock = threading.Lock()
    HEARTBEAT = 20  # seconds between lines when the output is a file or a pipe

    def __init__(self, title, total):
        self.title, self.total = title, total
        self.done, self.started, self.name = 0, time.monotonic(), ""
        self.printed, self.tenth, self.error = 0.0, 0, ""
        self.times = collections.deque(maxlen=SMOOTH)
        Progress.bars.append(self)

    def step(self, name):
        with Progress.lock:
            self.done += 1
            self.name = name[:28]
            self.times.append(time.monotonic())
            Progress.draw()

    MAX_GAP = 120  # a longer interval is the machine sleeping, not the work

    def pace(self):
        """Seconds per item, the median of the recent ones: a laptop that sleeps
        mid-run must not inflate what is left."""
        gaps = [b - a for a, b in zip(self.times, list(self.times)[1:])]
        gaps = [gap for gap in gaps if gap <= self.MAX_GAP]
        if len(gaps) < 5:
            return None
        gaps.sort()
        return gaps[len(gaps) // 2]

    def line(self):
        pace = self.pace()
        filled = self.WIDTH * self.done // max(self.total, 1)
        speed = f"{pace:.1f}s" if pace else "—"
        if self.error:
            left = "failed"
        elif pace:
            left = f"{duration(pace * (self.total - self.done))} left"
        else:
            left = "measuring" if self.title == Progress.current else "queued"
        return (f"{self.title:<{NAME}}│{'█' * filled}{'░' * (self.WIDTH - filled)}│ "
                f"{self.done:>7,}/{self.total:<7,} {speed:>5}/item  {left:<13} "
                f"{self.error or self.name}")

    @classmethod
    def draw(cls):
        if sys.stderr.isatty():
            width = shutil.get_terminal_size().columns - 1
            block = "\n".join(bar.line()[:width] + "\033[K" for bar in cls.bars)
            up = f"\033[{len(cls.bars) - 1}A\r" if len(cls.bars) > 1 else ""
            sys.stderr.write("\r" + block + up)
        else:
            now = time.monotonic()
            for bar in cls.bars:
                tenth = bar.done * 10 // max(bar.total, 1)
                if tenth > bar.tenth or now - bar.printed > cls.HEARTBEAT:
                    bar.tenth, bar.printed = tenth, now
                    print(bar.line(), file=sys.stderr, flush=True)
        sys.stderr.flush()

    @classmethod
    def finish(cls):
        with cls.lock:
            if sys.stderr.isatty() and cls.bars:
                sys.stderr.write("\n" * len(cls.bars))
            sys.stderr.flush()
            cls.bars.clear()
            cls.current = None


def phase(text):
    """A line about what the run is doing, before any bar exists for it."""
    print(text, file=sys.stderr, flush=True)


def duration(seconds):
    minutes = round(seconds) // 60
    return f"{minutes // 60}h{minutes % 60:02d}m" if minutes >= 60 else f"{minutes}m{round(seconds) % 60:02d}s"
