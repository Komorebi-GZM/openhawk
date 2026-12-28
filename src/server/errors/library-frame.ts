const PYTHON_PACKAGES = /[/\\](?:dist|site)-packages[/\\]/u;
const PYTHON_LIBRARY = /[/\\][Ll]ib[/\\]python\d+(?:\.\d+)?[/\\]/u;

const PYTHON_MODULES: ReadonlySet<string> = new Set(
  `
    abc aifc argparse array ast asyncio atexit audioop base64 bdb binascii
    bisect builtins bz2 cProfile calendar cgi cgitb chunk cmath cmd code
    codecs codeop collections colorsys compileall concurrent configparser
    contextlib contextvars copy copyreg crypt csv ctypes curses dataclasses
    datetime dbm decimal difflib dis doctest email encodings ensurepip enum
    errno faulthandler fcntl filecmp fileinput fnmatch fractions ftplib
    functools gc getopt getpass gettext glob graphlib grp gzip hashlib heapq
    hmac html http imaplib imghdr importlib inspect io ipaddress itertools
    json keyword linecache locale logging lzma mailbox mailcap marshal math
    mimetypes mmap modulefinder msvcrt multiprocessing netrc nntplib ntpath
    numbers opcode operator optparse os pathlib pdb pickle pickletools pipes
    pkgutil platform plistlib poplib posix posixpath pprint profile pstats pty
    pwd py_compile pyclbr pydoc queue quopri random re readline reprlib
    resource rlcompleter runpy sched secrets select selectors shelve shlex
    shutil signal site smtplib sndhdr socket socketserver sqlite3 ssl stat
    statistics string stringprep struct subprocess sunau symtable sys
    sysconfig syslog tabnanny tarfile telnetlib tempfile termios textwrap
    threading time timeit tkinter token tokenize tomllib trace traceback
    tracemalloc tty turtle types typing unicodedata unittest urllib uu uuid
    venv warnings wave weakref webbrowser winreg winsound wsgiref xdrlib xml
    xmlrpc zipapp zipfile zipimport zlib zoneinfo
  `
    .trim()
    .split(/\s+/u),
);

interface SentFrame {
  readonly platform?: unknown;
  readonly filename?: unknown;
  readonly abs_path?: unknown;
  readonly module?: unknown;
}

const isPseudoFile = (path: unknown): boolean =>
  typeof path === "string" && /(?:^|[/\\])<[^/\\]*>$/u.test(path);

const isPythonLibrary = ({
  filename,
  abs_path: path,
  module,
}: SentFrame): boolean => {
  const isStandard =
    typeof module === "string" &&
    PYTHON_MODULES.has(module.split(".")[0] ?? "");
  if (isStandard && (isPseudoFile(filename) || isPseudoFile(path))) {
    return true;
  }
  if (typeof path === "string") {
    return PYTHON_PACKAGES.test(path) || PYTHON_LIBRARY.test(path);
  }
  return (
    isStandard ||
    (typeof filename === "string" && PYTHON_PACKAGES.test(filename))
  );
};

const isNodeLibrary = (source: string): boolean =>
  source.includes("node_modules") || source.startsWith("node:");

const COMPOSE =
  /[/\\]kotlin[/\\](?:androidx|org[/\\]jetbrains)[/\\]compose[/\\]/u;

export const isLibrarySource = (
  { platform }: SentFrame,
  source: string,
): boolean =>
  platform === "node:javascript"
    ? isNodeLibrary(source)
    : source.includes("node_modules") || COMPOSE.test(source);

export const isLibraryFrame = (frame: SentFrame): boolean => {
  if (frame.platform === "python") {
    return isPythonLibrary(frame);
  }
  return (
    frame.platform === "node:javascript" &&
    typeof frame.filename === "string" &&
    isNodeLibrary(frame.filename)
  );
};
