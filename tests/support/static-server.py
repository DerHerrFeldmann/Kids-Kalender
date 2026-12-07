"""Static file server for the e2e suite.

`python3 -m http.server` listens with a backlog of 5, so the parallel
Playwright workers get ERR_CONNECTION_RESET on app.js/sync.js and a random
test fails each run. A deeper backlog avoids that.
"""
import sys
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer


class Server(ThreadingHTTPServer):
    request_queue_size = 128


class QuietHandler(SimpleHTTPRequestHandler):
    # One log line per request drowns the test output (and CI logs).
    def log_message(self, format, *args):
        pass


if __name__ == "__main__":
    port, directory = int(sys.argv[1]), sys.argv[2]
    Server(("", port), partial(QuietHandler, directory=directory)).serve_forever()
