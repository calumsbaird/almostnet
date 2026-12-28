# Runs inside the container: a real bash on a pty, served over a WebSocket on :8080. Standard library only.
import base64, fcntl, hashlib, http.server, os, pty, shutil, signal, socketserver, struct, subprocess, termios, threading, time
CA = "/etc/cloudflare/certs/cloudflare-containers-ca.crt"
for _ in range(50):
    if os.path.exists(CA): break
    time.sleep(0.1)
if os.path.exists(CA):
    shutil.copy(CA, "/usr/local/share/ca-certificates/almostnet.crt")
    subprocess.run(["update-ca-certificates"], capture_output=True)
BUNDLE = "/etc/ssl/certs/ca-certificates.crt"
ENV = {"PATH": os.environ["PATH"], "HOME": "/root", "TERM": "xterm-256color", "LANG": "C.UTF-8", "PS1": "$ ",
       "REQUESTS_CA_BUNDLE": BUNDLE, "SSL_CERT_FILE": BUNDLE, "NODE_EXTRA_CA_CERTS": BUNDLE, "GIT_TERMINAL_PROMPT": "0"}

class H(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    def log_message(self, *a): pass
    def do_GET(self):
        key = self.headers.get("Sec-WebSocket-Key")
        if not key:
            self.send_response(200); self.send_header("Content-Length", "2"); self.end_headers(); self.wfile.write(b"ok"); return
        accept = base64.b64encode(hashlib.sha1((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode()).digest()).decode()
        self.send_response(101)
        for k, v in (("Upgrade", "websocket"), ("Connection", "Upgrade"), ("Sec-WebSocket-Accept", accept)): self.send_header(k, v)
        self.end_headers(); self.wfile.flush(); self.close_connection = True
        pid, fd = pty.fork()
        if pid == 0:
            os.chdir("/root"); os.execvpe("bash", ["bash", "--norc", "--noprofile"], ENV)
        lock = threading.Lock()
        def send(op, data):
            n = len(data)
            head = bytes([0x80 | op]) + (bytes([n]) if n < 126 else b"\x7e" + struct.pack(">H", n))
            with lock: self.connection.sendall(head + data)
        def pump():
            try:
                while True:
                    d = os.read(fd, 16384)
                    if not d: break
                    send(2, d)
            except OSError: pass
            try: send(8, b"")
            except OSError: pass
        threading.Thread(target=pump, daemon=True).start()
        try:
            while True:
                a, b = self.exact(2); n = b & 127
                if n == 126: n = struct.unpack(">H", self.exact(2))[0]
                elif n == 127: n = struct.unpack(">Q", self.exact(8))[0]
                mask = self.exact(4) if b & 128 else b"\0\0\0\0"
                d = bytes(c ^ mask[i % 4] for i, c in enumerate(self.exact(n))); op = a & 15
                if op == 8: break
                if op == 9: send(10, d)
                elif op in (0, 1, 2) and d[:1] == b"0": os.write(fd, d[1:])
                elif op in (0, 1, 2) and d[:1] == b"1":
                    c, r = map(int, d[1:].split(b",")); fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", r, c, 0, 0))
        except (OSError, EOFError, ValueError): pass
        try: os.killpg(pid, signal.SIGHUP)
        except OSError: pass
        os.close(fd); os.waitpid(pid, 0)
    def exact(self, n):
        d = self.rfile.read(n)
        if len(d) < n: raise EOFError
        return d

class S(socketserver.ThreadingMixIn, http.server.HTTPServer): daemon_threads = True
S(("0.0.0.0", 8080), H).serve_forever()
