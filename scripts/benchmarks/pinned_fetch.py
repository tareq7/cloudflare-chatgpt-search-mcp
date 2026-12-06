"""Download a file pinned by SHA-256 into a cache directory, safely.

Each download goes to its own exclusively created temporary file (mkstemp:
O_CREAT|O_EXCL, never following an existing path), is checked against the
digest, and is then atomically renamed into place. Concurrent runs sharing a
cache therefore never write into each other's file, and a file that fails the
check is never left in the cache.
"""
import hashlib, os, tempfile, urllib.request


def digest(path):
    with open(path, "rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def fetch_pinned(root, name, url, sha256, max_bytes):
    path = os.path.join(root, name)
    if os.path.isfile(path) and not os.path.islink(path) and digest(path) == sha256:
        return path
    fd, temp = tempfile.mkstemp(dir=root, prefix=name + ".", suffix=".part")
    try:
        with os.fdopen(fd, "wb") as out, urllib.request.urlopen(url, timeout=120) as response:
            total = 0
            while chunk := response.read(1024 * 1024):
                total += len(chunk)
                if total > max_bytes:
                    raise ValueError("Dataset file exceeds expected size boundary: " + url)
                out.write(chunk)
        if digest(temp) != sha256:
            raise ValueError("Digest mismatch: " + name)
        os.replace(temp, path)
        temp = None
    finally:
        if temp is not None and os.path.exists(temp):
            os.unlink(temp)
    if digest(path) != sha256:
        raise ValueError("Digest mismatch: " + name)
    return path
