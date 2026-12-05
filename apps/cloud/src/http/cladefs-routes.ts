import { orgStub, type AppEnv } from "../env.ts";
import {
  CLADEFS_MAX_EXTENT_UPLOAD_BYTES,
  CLADEFS_SYSTEM_MAX_EXTENT_UPLOAD_BYTES,
  cladefsExtentR2Key,
  cladefsSystemCellR2Key,
  cladefsSystemExtentR2Key,
  cladefsSystemSnapshotR2Key,
  isValidCladefsCellId,
  isValidCladefsHash,
  type CladefsSystemCellManifest,
  type CladefsSystemSnapshotManifest,
} from "../lib/cladefs.ts";
import type { CloudSession } from "../lib/session.ts";

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const buf = bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  ) as ArrayBuffer;
  const digest = await crypto.subtle.digest("SHA-256", buf);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

async function gunzipBytes(compressed: Uint8Array): Promise<Uint8Array> {
  const ds = new DecompressionStream("gzip");
  const writer = ds.writable.getWriter();
  const writePromise = writer
    .write(compressed as unknown as BufferSource)
    .then(() => writer.close());
  const outBuf = await new Response(ds.readable).arrayBuffer();
  await writePromise;
  return new Uint8Array(outBuf);
}

async function gzipBytes(raw: Uint8Array): Promise<Uint8Array> {
  const cs = new CompressionStream("gzip");
  const writer = cs.writable.getWriter();
  const writePromise = writer.write(raw as unknown as BufferSource).then(() => writer.close());
  const outBuf = await new Response(cs.readable).arrayBuffer();
  await writePromise;
  return new Uint8Array(outBuf);
}

function constantTimeEqual(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function hasSystemPublishAuth(
  request: Request,
  env: AppEnv,
  session: CloudSession | null,
): boolean {
  if (session?.isAdmin) return true;
  const auth = request.headers.get("Authorization") ?? "";
  if (!auth.startsWith("Bearer ")) return false;
  const provided = auth.slice(7).trim();
  const candidates = [
    env.DOCKYARD_PUBLISH_TOKEN?.trim() ?? "",
    env.HOTBED_TOKEN?.trim() ?? "",
    env.SESSION_SECRET?.trim() ?? "",
  ].filter(Boolean);
  return candidates.some((expected) => constantTimeEqual(provided, expected));
}

/**
 * Org-scoped cladefs extent CAS, lease-fenced cell manifests, and shared read-only system rootfs cells.
 */
export async function handleCladefsRoutes(
  request: Request,
  env: AppEnv,
  session: CloudSession | null,
): Promise<Response | null> {
  const url = new URL(request.url);
  const { pathname } = url;
  if (!pathname.startsWith("/api/dockyard/cladefs/")) return null;
  const method = request.method.toUpperCase();

  // Shared read-only system rootfs extents (`GET/HEAD/PUT /api/dockyard/cladefs/system-extents/:hash`)
  const sysExtentMatch = /^\/api\/dockyard\/cladefs\/system-extents\/([a-f0-9]{64})$/.exec(
    pathname,
  );
  if (sysExtentMatch?.[1]) {
    const hash = sysExtentMatch[1];
    if (!isValidCladefsHash(hash)) {
      return json({ error: "Invalid extent hash" }, 400);
    }
    const r2Key = cladefsSystemExtentR2Key(hash);
    if (method === "HEAD") {
      if (!session && !hasSystemPublishAuth(request, env, session)) {
        return json({ error: "Authentication required" }, 401);
      }
      const head = await env.BACKUPS.head(r2Key);
      if (!head) return new Response(null, { status: 404 });
      return new Response(null, {
        status: 200,
        headers: {
          "Content-Length": String(head.size),
          "Cache-Control": "public, max-age=31536000, immutable",
          "Cross-Origin-Resource-Policy": "same-origin",
        },
      });
    }
    if (method === "GET") {
      if (!session && !hasSystemPublishAuth(request, env, session)) {
        return json({ error: "Authentication required" }, 401);
      }
      const obj = await env.BACKUPS.get(r2Key);
      if (!obj) return json({ error: "System extent not found" }, 404);
      return new Response(obj.body, {
        status: 200,
        headers: {
          "Content-Type": "application/octet-stream",
          "X-Cladefs-Encoding": "gzip",
          "Cache-Control": "public, max-age=31536000, immutable",
          "Cross-Origin-Resource-Policy": "same-origin",
        },
      });
    }
    if (method === "PUT") {
      if (!hasSystemPublishAuth(request, env, session)) {
        return json({ error: "Admin or publish token required" }, 403);
      }
      const existing = await env.BACKUPS.head(r2Key);
      if (existing) {
        return json({ hash, deduplicated: true, size: existing.size }, 200);
      }
      const buf = new Uint8Array(await request.arrayBuffer());
      if (buf.byteLength === 0 || buf.byteLength > CLADEFS_SYSTEM_MAX_EXTENT_UPLOAD_BYTES) {
        return json(
          {
            error: `System extent payload must be between 1 and ${CLADEFS_SYSTEM_MAX_EXTENT_UPLOAD_BYTES} bytes`,
          },
          400,
        );
      }
      let rawBytes: Uint8Array;
      try {
        rawBytes = await gunzipBytes(buf);
      } catch {
        return json({ error: "Malformed gzip extent payload" }, 400);
      }
      const actualHash = await sha256Hex(rawBytes);
      if (actualHash !== hash) {
        return json(
          { error: `Extent SHA-256 mismatch (expected ${hash}, got ${actualHash})` },
          400,
        );
      }
      await env.BACKUPS.put(r2Key, buf, {
        httpMetadata: { contentType: "application/octet-stream" },
        customMetadata: {
          scope: "system",
          rawBytes: String(rawBytes.byteLength),
          encoding: "gzip",
        },
      });
      return json({ hash, deduplicated: false, size: buf.byteLength }, 201);
    }
    return json({ error: "Method Not Allowed" }, 405);
  }

  // Shared read-only system rootfs manifests (`GET/PUT /api/dockyard/cladefs/system/:cellId`)
  const sysCellMatch = /^\/api\/dockyard\/cladefs\/system\/([^/]+)$/.exec(pathname);
  if (sysCellMatch?.[1]) {
    const cellId = decodeURIComponent(sysCellMatch[1]);
    if (!isValidCladefsCellId(cellId)) {
      return json({ error: "Invalid cellId" }, 400);
    }
    const r2Key = cladefsSystemCellR2Key(cellId);
    if (method === "GET") {
      if (!session && !hasSystemPublishAuth(request, env, session)) {
        return json({ error: "Authentication required" }, 401);
      }
      const obj = await env.BACKUPS.get(r2Key);
      if (!obj) return json({ error: "System rootfs cell not found" }, 404);
      return new Response(obj.body, {
        status: 200,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "private, max-age=300",
          "Cross-Origin-Resource-Policy": "same-origin",
        },
      });
    }
    if (method === "PUT") {
      if (!hasSystemPublishAuth(request, env, session)) {
        return json({ error: "Admin or publish token required" }, 403);
      }
      const manifest = (await request.json().catch(() => null)) as CladefsSystemCellManifest | null;
      if (
        !manifest ||
        manifest.cellId !== cellId ||
        !Number.isInteger(manifest.diskSize) ||
        !Number.isInteger(manifest.blockSize) ||
        !Number.isInteger(manifest.extentSize) ||
        !manifest.extents ||
        typeof manifest.extents !== "object"
      ) {
        return json({ error: "Invalid system rootfs manifest" }, 400);
      }
      await env.BACKUPS.put(r2Key, JSON.stringify(manifest), {
        httpMetadata: { contentType: "application/json; charset=utf-8" },
      });
      return json(
        {
          ok: true,
          cellId,
          extentCount: Object.keys(manifest.extents).length,
          diskSize: manifest.diskSize,
          extentSize: manifest.extentSize,
        },
        200,
      );
    }
    return json({ error: "Method Not Allowed" }, 405);
  }

  // Shared warm VM snapshot manifests (`GET/PUT /api/dockyard/cladefs/system-snapshots/:snapshotId`)
  const sysSnapshotMatch = /^\/api\/dockyard\/cladefs\/system-snapshots\/([^/]+)$/.exec(pathname);
  if (sysSnapshotMatch?.[1]) {
    const snapshotId = decodeURIComponent(sysSnapshotMatch[1]);
    if (!isValidCladefsCellId(snapshotId)) {
      return json({ error: "Invalid snapshotId" }, 400);
    }
    const r2Key = cladefsSystemSnapshotR2Key(snapshotId);
    if (method === "GET") {
      if (!session && !hasSystemPublishAuth(request, env, session)) {
        return json({ error: "Authentication required" }, 401);
      }
      const obj = await env.BACKUPS.get(r2Key);
      if (!obj) return json({ error: "System VM snapshot not found" }, 404);
      return new Response(obj.body, {
        status: 200,
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "private, max-age=300",
          "Cross-Origin-Resource-Policy": "same-origin",
        },
      });
    }
    if (method === "PUT") {
      if (!hasSystemPublishAuth(request, env, session)) {
        return json({ error: "Admin or publish token required" }, 403);
      }
      const manifest = (await request
        .json()
        .catch(() => null)) as CladefsSystemSnapshotManifest | null;
      if (
        !manifest ||
        manifest.snapshotId !== snapshotId ||
        !isValidCladefsCellId(manifest.rootfsCellId) ||
        !isValidCladefsCellId(manifest.dataCellId) ||
        typeof manifest.dataDiskIdentity !== "string" ||
        !manifest.dataDiskIdentity ||
        !Number.isInteger(manifest.dataDiskGen) ||
        manifest.dataDiskGen < 0 ||
        !Number.isInteger(manifest.memoryMiB) ||
        manifest.memoryMiB < 128 ||
        !Number.isInteger(manifest.cpus) ||
        manifest.cpus < 1 ||
        typeof manifest.daemonToken !== "string" ||
        manifest.daemonToken.length < 32 ||
        !Number.isInteger(manifest.rawBytes) ||
        manifest.rawBytes <= 0 ||
        !Number.isInteger(manifest.chunkSize) ||
        manifest.chunkSize <= 0 ||
        !Array.isArray(manifest.chunks) ||
        manifest.chunks.length === 0 ||
        manifest.chunks.some((h) => typeof h !== "string" || !isValidCladefsHash(h))
      ) {
        return json({ error: "Invalid system VM snapshot manifest" }, 400);
      }
      await env.BACKUPS.put(r2Key, JSON.stringify(manifest), {
        httpMetadata: { contentType: "application/json; charset=utf-8" },
      });
      return json(
        {
          ok: true,
          snapshotId,
          chunkCount: manifest.chunks.length,
          rawBytes: manifest.rawBytes,
          memoryMiB: manifest.memoryMiB,
          cpus: manifest.cpus,
        },
        200,
      );
    }
    return json({ error: "Method Not Allowed" }, 405);
  }

  if (!session) {
    return json({ error: "Authentication required" }, 401);
  }

  // Extent CAS: HEAD / GET / PUT /api/dockyard/cladefs/extents/:hash
  const extentMatch = /^\/api\/dockyard\/cladefs\/extents\/([a-f0-9]{64})$/.exec(pathname);
  if (extentMatch?.[1]) {
    const hash = extentMatch[1];
    if (!isValidCladefsHash(hash)) {
      return json({ error: "Invalid extent hash" }, 400);
    }
    const r2Key = cladefsExtentR2Key(session.orgId, hash);

    if (method === "HEAD") {
      const head = await env.BACKUPS.head(r2Key);
      if (!head) {
        return new Response(null, { status: 404 });
      }
      return new Response(null, {
        status: 200,
        headers: {
          "Content-Length": String(head.size),
          "Cache-Control": "private, max-age=31536000, immutable",
          "Cross-Origin-Resource-Policy": "same-origin",
        },
      });
    }

    if (method === "GET") {
      const obj = await env.BACKUPS.get(r2Key);
      if (!obj) {
        return json({ error: "Extent not found" }, 404);
      }
      return new Response(obj.body, {
        status: 200,
        headers: {
          "Content-Type": "application/octet-stream",
          "X-Cladefs-Encoding": "gzip",
          "Cache-Control": "private, max-age=31536000, immutable",
          "Cross-Origin-Resource-Policy": "same-origin",
        },
      });
    }

    if (method === "PUT") {
      const existing = await env.BACKUPS.head(r2Key);
      if (existing) {
        return json({ hash, deduplicated: true, size: existing.size }, 200);
      }
      const buf = new Uint8Array(await request.arrayBuffer());
      if (buf.byteLength === 0 || buf.byteLength > CLADEFS_MAX_EXTENT_UPLOAD_BYTES) {
        return json(
          {
            error: `Extent payload must be between 1 and ${CLADEFS_MAX_EXTENT_UPLOAD_BYTES} bytes`,
          },
          400,
        );
      }
      const encodingHeader = (request.headers.get("X-Cladefs-Encoding") ?? "gzip").toLowerCase();
      let rawBytes: Uint8Array;
      let storedGzip: Uint8Array;
      try {
        if (encodingHeader === "identity" || encodingHeader === "raw") {
          rawBytes = buf;
          storedGzip = await gzipBytes(rawBytes);
        } else {
          rawBytes = await gunzipBytes(buf);
          storedGzip = buf;
        }
      } catch {
        return json({ error: "Malformed gzip extent payload" }, 400);
      }
      const actualHash = await sha256Hex(rawBytes);
      if (actualHash !== hash) {
        return json(
          { error: `Extent SHA-256 mismatch (expected ${hash}, got ${actualHash})` },
          400,
        );
      }
      await env.BACKUPS.put(r2Key, storedGzip, {
        httpMetadata: { contentType: "application/octet-stream" },
        customMetadata: {
          orgId: session.orgId,
          rawBytes: String(rawBytes.byteLength),
          encoding: "gzip",
        },
      });
      return json({ hash, deduplicated: false, size: storedGzip.byteLength }, 201);
    }

    return json({ error: "Method Not Allowed" }, 405);
  }

  // POST /api/dockyard/cladefs/cells/open — create, open, or O(1)-fork a cell and acquire a fenced lease
  if (pathname === "/api/dockyard/cladefs/cells/open" && method === "POST") {
    const body = (await request.json().catch(() => ({}))) as {
      cellId?: string;
      parentCellId?: string | null;
      diskSize?: number;
      blockSize?: number;
      extentSize?: number;
      leaseTtlMs?: number;
    };
    const cellId = body.cellId?.trim() ?? "";
    if (!isValidCladefsCellId(cellId)) {
      return json({ error: "Invalid cellId" }, 400);
    }
    const parentCellId = body.parentCellId?.trim() || null;
    if (parentCellId && !isValidCladefsCellId(parentCellId)) {
      return json({ error: "Invalid parentCellId" }, 400);
    }
    const opened = await orgStub(env, session.orgId).openOrForkCladefsCell({
      cellId,
      parentCellId,
      ...(typeof body.diskSize === "number" ? { diskSize: body.diskSize } : {}),
      ...(typeof body.blockSize === "number" ? { blockSize: body.blockSize } : {}),
      ...(typeof body.extentSize === "number" ? { extentSize: body.extentSize } : {}),
      userId: session.userId,
      ...(typeof body.leaseTtlMs === "number" ? { leaseTtlMs: body.leaseTtlMs } : {}),
    });
    return json(opened, 200);
  }

  // GET /api/dockyard/cladefs/cells/:cellId
  const cellMatch = /^\/api\/dockyard\/cladefs\/cells\/([^/]+)$/.exec(pathname);
  if (cellMatch?.[1] && method === "GET") {
    const cellId = decodeURIComponent(cellMatch[1]);
    if (!isValidCladefsCellId(cellId)) {
      return json({ error: "Invalid cellId" }, 400);
    }
    const cell = await orgStub(env, session.orgId).getCladefsCell(cellId);
    if (!cell) {
      return json({ error: "Cell not found" }, 404);
    }
    return json({ cell }, 200);
  }

  // POST /api/dockyard/cladefs/cells/:cellId/lease — renew lease
  const leaseMatch = /^\/api\/dockyard\/cladefs\/cells\/([^/]+)\/lease$/.exec(pathname);
  if (leaseMatch?.[1] && method === "POST") {
    const cellId = decodeURIComponent(leaseMatch[1]);
    if (!isValidCladefsCellId(cellId)) {
      return json({ error: "Invalid cellId" }, 400);
    }
    const body = (await request.json().catch(() => ({}))) as {
      leaseId?: string;
      leaseTtlMs?: number;
    };
    if (!body.leaseId?.trim()) {
      return json({ error: "leaseId is required" }, 400);
    }
    const renewed = await orgStub(env, session.orgId).renewCladefsLease({
      cellId,
      leaseId: body.leaseId.trim(),
      userId: session.userId,
      ...(typeof body.leaseTtlMs === "number" ? { leaseTtlMs: body.leaseTtlMs } : {}),
    });
    if (!renewed.ok) {
      return json({ error: renewed.error, code: renewed.code }, 409);
    }
    return json(renewed, 200);
  }

  // POST /api/dockyard/cladefs/cells/:cellId/commit — lease-fenced CAS manifest commit
  const commitMatch = /^\/api\/dockyard\/cladefs\/cells\/([^/]+)\/commit$/.exec(pathname);
  if (commitMatch?.[1] && method === "POST") {
    const cellId = decodeURIComponent(commitMatch[1]);
    if (!isValidCladefsCellId(cellId)) {
      return json({ error: "Invalid cellId" }, 400);
    }
    const body = (await request.json().catch(() => ({}))) as {
      leaseId?: string;
      expectedEpoch?: number;
      expectedVersion?: number;
      puts?: Record<string, string>;
      deletes?: ReadonlyArray<string | number>;
    };
    if (!body.leaseId?.trim()) {
      return json({ error: "leaseId is required" }, 400);
    }
    if (typeof body.expectedEpoch !== "number" || typeof body.expectedVersion !== "number") {
      return json({ error: "expectedEpoch and expectedVersion are required" }, 400);
    }
    const result = await orgStub(env, session.orgId).commitCladefsCell({
      cellId,
      leaseId: body.leaseId.trim(),
      expectedEpoch: body.expectedEpoch,
      expectedVersion: body.expectedVersion,
      ...(body.puts ? { puts: body.puts } : {}),
      ...(body.deletes ? { deletes: body.deletes } : {}),
    });
    if (!result.ok) {
      const status =
        result.code === "not_found" ? 404 : result.code === "invalid_delta" ? 400 : 409;
      return json(result, status);
    }
    return json(result, 200);
  }

  return json({ error: "Not Found" }, 404);
}
