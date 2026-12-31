import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Context, Next } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { AppConfig } from './config.js';
import { GatewayError } from './types.js';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

export function isAllowedLoopbackHost(hostHeader: string | undefined): boolean {
  if (!hostHeader) return false;
  const trimmed = hostHeader.trim().toLowerCase();
  if (!trimmed) return false;
  if (trimmed.startsWith('[')) {
    const close = trimmed.indexOf(']');
    if (close === -1) return false;
    return LOOPBACK_HOSTS.has(trimmed.slice(0, close + 1));
  }
  const colon = trimmed.indexOf(':');
  const hostOnly = colon === -1 ? trimmed : trimmed.slice(0, colon);
  return LOOPBACK_HOSTS.has(hostOnly);
}

/**
 * Browser CSRF defense: if an `Origin` header is present, it MUST be a loopback HTTP(S) origin.
 * Rejects `Origin: null` (sandboxed iframes / file://) and all remote web origins.
 */
export function isAllowedLoopbackOrigin(originHeader: string | undefined): boolean {
  if (originHeader === undefined) return true;
  const trimmed = originHeader.trim();
  if (!trimmed || trimmed.toLowerCase() === 'null') return false;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase();
    return LOOPBACK_HOSTS.has(host);
  } catch {
    return false;
  }
}

export function constantTimeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) {
    crypto.timingSafeEqual(ba, ba);
    return false;
  }
  return crypto.timingSafeEqual(ba, bb);
}

function isModeBPath(reqPath: string): boolean {
  return reqPath === '/mcp' || reqPath.startsWith('/mcp/') || reqPath === '/v1/agents' || reqPath.startsWith('/v1/agents/');
}

function hasJsonContentType(contentType: string | undefined): boolean {
  if (!contentType) return false;
  const mime = contentType.split(';')[0]?.trim().toLowerCase();
  return mime === 'application/json';
}

const MAX_JSON_BODY_BYTES = 32 * 1024 * 1024;

const jsonBodyLimit = bodyLimit({
  maxSize: MAX_JSON_BODY_BYTES,
  onError: (c) =>
    c.json(
      {
        error: {
          message: `Request body exceeds maximum allowed size (${MAX_JSON_BODY_BYTES} bytes)`,
          type: 'invalid_request_error',
          code: 'payload_too_large',
        },
      },
      413,
    ),
});

export function securityMiddleware(cfg: AppConfig) {
  return async (c: Context, next: Next) => {
    const host = c.req.header('host');
    if (!isAllowedLoopbackHost(host)) {
      return c.json(
        { error: { message: 'Forbidden Host header (loopback only)', type: 'invalid_request_error', code: 'forbidden_host' } },
        403,
      );
    }

    const origin = c.req.header('origin');
    if (!isAllowedLoopbackOrigin(origin)) {
      return c.json(
        { error: { message: 'Forbidden Origin header (loopback only)', type: 'invalid_request_error', code: 'forbidden_origin' } },
        403,
      );
    }

    const method = c.req.method.toUpperCase();
    const isJsonWrite = (method === 'POST' || method === 'PUT' || method === 'PATCH') && c.req.path !== '/status/refresh';
    if (isJsonWrite) {
      if (!hasJsonContentType(c.req.header('content-type'))) {
        return c.json(
          {
            error: {
              message: 'Content-Type must be application/json',
              type: 'invalid_request_error',
              code: 'unsupported_media_type',
            },
          },
          415,
        );
      }
      const clHeader = c.req.header('content-length');
      if (clHeader) {
        const cl = Number.parseInt(clHeader, 10);
        if (Number.isFinite(cl) && cl > MAX_JSON_BODY_BYTES) {
          return c.json(
            {
              error: {
                message: `Request body exceeds maximum allowed size (${MAX_JSON_BODY_BYTES} bytes)`,
                type: 'invalid_request_error',
                code: 'payload_too_large',
              },
            },
            413,
          );
        }
      }
    }

    if (c.req.path === '/healthz') {
      return next();
    }

    const modeB = isModeBPath(c.req.path);
    const requiredToken = cfg.token ?? (modeB ? cfg.agentToken : null);

    if (requiredToken) {
      const auth = c.req.header('authorization') || '';
      const prefix = 'Bearer ';
      const supplied = auth.startsWith(prefix) ? auth.slice(prefix.length) : '';
      if (!supplied || !constantTimeEqual(supplied, requiredToken)) {
        return c.json(
          { error: { message: 'Invalid or missing Bearer token', type: 'authentication_error', code: 'invalid_api_key' } },
          401,
        );
      }
    }

    if (isJsonWrite) {
      return jsonBodyLimit(c, next);
    }

    return next();
  };
}

function isWithinRoot(realRoot: string, realTarget: string): boolean {
  const rel = path.relative(realRoot, realTarget);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

export function assertWorkspaceAllowed(cwd: string, allowedWorkspaces: string[]): string {
  if (!cwd || !path.isAbsolute(cwd)) {
    throw new GatewayError(400, 'invalid_workspace', 'cwd must be an absolute path');
  }
  if (allowedWorkspaces.length === 0) {
    throw new GatewayError(
      403,
      'workspace_not_allowed',
      'Mode B agent delegation requires allowed workspaces (run `llmpipe init` or set LLMPIPE_ALLOWED_WORKSPACES)',
    );
  }
  const resolvedTarget = path.resolve(cwd);
  let realTarget: string;
  try {
    realTarget = fs.realpathSync(resolvedTarget);
  } catch {
    // Unified error message so disallowed and non-existent paths cannot be distinguished
    throw new GatewayError(403, 'workspace_not_allowed', 'Workspace is not accessible or outside LLMPIPE_ALLOWED_WORKSPACES');
  }

  let allowed = allowedWorkspaces.includes('*');
  if (!allowed) {
    for (const root of allowedWorkspaces) {
      let realRoot: string;
      try {
        realRoot = fs.realpathSync(root);
      } catch {
        continue;
      }
      if (isWithinRoot(realRoot, realTarget)) {
        allowed = true;
        break;
      }
    }
  }
  if (!allowed) {
    throw new GatewayError(403, 'workspace_not_allowed', 'Workspace is not accessible or outside LLMPIPE_ALLOWED_WORKSPACES');
  }
  if (!fs.statSync(realTarget).isDirectory()) {
    throw new GatewayError(400, 'invalid_workspace', 'Workspace path is not a directory');
  }
  return realTarget;
}
