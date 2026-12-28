import { PassThrough } from 'node:stream';

export interface TuiMouseEvent {
  kind: 'press' | 'release' | 'wheel-up' | 'wheel-down';
  button: number;
  col: number;
  row: number;
}

const SGR_MOUSE_RE = /\x1b\[<(\d+);(\d+);(\d+)([Mm])/g;
const ENABLE_MOUSE_SEQ = '\x1b[?1000h\x1b[?1006h';
const DISABLE_MOUSE_SEQ = '\x1b[?1006l\x1b[?1000l';

/**
 * Splits a raw stdin chunk into SGR mouse events, clean non-mouse text for Ink,
 * and an optional trailing incomplete escape fragment to hold until the next chunk.
 */
export function extractSgrMouseEvents(input: string): {
  events: TuiMouseEvent[];
  passthrough: string;
  remainder: string;
} {
  const events: TuiMouseEvent[] = [];
  let passthrough = '';
  let lastIndex = 0;

  SGR_MOUSE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = SGR_MOUSE_RE.exec(input)) !== null) {
    if (match.index > lastIndex) {
      passthrough += input.slice(lastIndex, match.index);
    }
    const code = Number(match[1]);
    const col = Number(match[2]);
    const row = Number(match[3]);
    const suffix = match[4];

    if ((code & 64) !== 0) {
      events.push({
        kind: (code & 1) === 0 ? 'wheel-up' : 'wheel-down',
        button: code & 3,
        col,
        row,
      });
    } else if ((code & 32) === 0) {
      events.push({
        kind: suffix === 'M' ? 'press' : 'release',
        button: code & 3,
        col,
        row,
      });
    }
    lastIndex = match.index + match[0].length;
  }

  let tail = input.slice(lastIndex);
  let remainder = '';

  // Hold an incomplete SGR mouse prefix (`\x1b`, `\x1b[`, `\x1b[<`, or `\x1b[<digits;...`)
  const escIdx = tail.lastIndexOf('\x1b');
  if (escIdx !== -1) {
    const candidate = tail.slice(escIdx);
    if (
      candidate.length <= 24 &&
      (candidate === '\x1b' ||
        candidate === '\x1b[' ||
        /^\x1b\[<[\d;]*$/.test(candidate))
    ) {
      remainder = candidate;
      tail = tail.slice(0, escIdx);
    }
  }

  passthrough += tail;
  return { events, passthrough, remainder };
}

export interface MouseAwareStdinController {
  stdin: NodeJS.ReadStream;
  enable: () => void;
  disable: () => void;
  dispose: () => void;
}

/**
 * Wraps `process.stdin` in a PassThrough stream that intercepts SGR mouse sequences
 * before Ink's readable loop sees them, while proxying raw-mode / TTY methods to
 * the underlying stream.
 */
export function createMouseAwareStdin(
  source: NodeJS.ReadStream,
  stdout: NodeJS.WriteStream,
  onMouse: (event: TuiMouseEvent) => void,
): MouseAwareStdinController {
  const proxy = new PassThrough();
  let pending = '';
  let flushTimer: ReturnType<typeof setTimeout> | null = null;
  let mouseEnabled = false;
  let disposed = false;

  const clearFlushTimer = () => {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
  };

  const flushPending = () => {
    clearFlushTimer();
    if (!disposed && pending.length > 0) {
      const toWrite = pending;
      pending = '';
      // P2-8: Only forward standalone Esc (\x1b) to Ink; discard expired partial SGR mouse fragments (\x1b[<...)
      if (!toWrite.startsWith('\x1b[<')) {
        proxy.write(toWrite);
      }
    }
  };

  const proxied = proxy as unknown as NodeJS.ReadStream;
  Object.defineProperty(proxied, 'isTTY', {
    get: () => Boolean(source.isTTY),
    configurable: true,
  });
  proxied.setRawMode = ((mode: boolean) => {
    if (typeof source.setRawMode === 'function') {
      source.setRawMode(mode);
    }
    return proxied;
  }) as NodeJS.ReadStream['setRawMode'];
  proxied.ref = () => {
    source.ref?.();
    return proxied;
  };
  proxied.unref = () => {
    source.unref?.();
    return proxied;
  };

  const handleData = (chunk: Buffer | string) => {
    clearFlushTimer();
    const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    const { events, passthrough, remainder } = extractSgrMouseEvents(pending + text);
    pending = remainder;
    for (const ev of events) {
      onMouse(ev);
    }
    if (passthrough.length > 0) {
      proxy.write(passthrough);
    }
    // P1-1 / P2-8: Flush standalone Esc after 30ms; allow 200ms for slow SSH mouse fragments before discarding
    if (pending.length > 0 && !disposed) {
      const delayMs = pending.startsWith('\x1b[<') ? 200 : 30;
      flushTimer = setTimeout(flushPending, delayMs);
    }
  };

  source.on('data', handleData);

  const disable = () => {
    if (!mouseEnabled) return;
    mouseEnabled = false;
    if (stdout.isTTY) {
      try {
        stdout.write(DISABLE_MOUSE_SEQ);
      } catch {
        // ignore broken pipe on exit
      }
    }
  };

  const enable = () => {
    if (mouseEnabled || disposed || !stdout.isTTY || !source.isTTY) return;
    mouseEnabled = true;
    try {
      stdout.write(ENABLE_MOUSE_SEQ);
    } catch {
      mouseEnabled = false;
    }
  };

  const onProcessExit = () => {
    disable();
  };
  process.once('exit', onProcessExit);

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    clearFlushTimer();
    disable();
    process.off('exit', onProcessExit);
    source.off('data', handleData);
    if (pending.length > 0) {
      proxy.write(pending);
      pending = '';
    }
    proxy.end();
  };

  return { stdin: proxied, enable, disable, dispose };
}
