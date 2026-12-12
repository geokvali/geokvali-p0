// GEOKVALI P0-T6: სურათები D1 ბაზიდან (მხოლოდ ტესტისთვის)
// ერთ სტრიქონში ვინახავთ ორივე სახეობას: BLOB და base64 ტექსტი — რომ წაკითხვის სამი გზა შევადაროთ.

const MAX_BYTES = 600 * 1024;

interface ImgEnv {
  IMG_DB: any;
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

function detectMime(b: Uint8Array): string | null {
  if (b.length > 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 &&
      b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return "image/webp";
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "image/png";
  return null;
}

function bytesToB64(bytes: Uint8Array): string {
  let s = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    s += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(s);
}

function b64ToBytes(b64: string): { bytes: Uint8Array; how: string } {
  const native = (Uint8Array as any).fromBase64;
  if (typeof native === "function") return { bytes: native.call(Uint8Array, b64), how: "native" };
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return { bytes: out, how: "loop" };
}

export async function handleImages(
  request: Request,
  url: URL,
  env: ImgEnv,
  isAdmin: () => Promise<boolean>
): Promise<Response> {
  const path = url.pathname;

  // ატვირთვა: მხოლოდ ადმინი
  if (path === "/api/p0/img/upload" && request.method === "POST") {
    if (!(await isAdmin())) return json({ error: "FORBIDDEN" }, 403);
    const buf = await request.arrayBuffer();
    if (buf.byteLength === 0 || buf.byteLength > MAX_BYTES) return json({ error: "BAD_SIZE", max: MAX_BYTES }, 400);
    const bytes = new Uint8Array(buf);
    const mime = detectMime(bytes);
    if (!mime) return json({ error: "BAD_FORMAT" }, 400);
    await env.IMG_DB.prepare(
      "create table if not exists images (id integer primary key autoincrement, mime text not null, size integer not null, data blob not null, b64 text not null, created_at text not null)"
    ).run();
    const res = await env.IMG_DB.prepare(
      "insert into images (mime, size, data, b64, created_at) values (?, ?, ?, ?, ?)"
    ).bind(mime, bytes.length, bytes, bytesToB64(bytes), new Date().toISOString()).run();
    const id = res.meta.last_row_id;
    return json({ ok: true, id, mime, size: bytes.length });
  }

  // სურათების სია (მონაცემის გარეშე)
  if (path === "/api/p0/imglist" && request.method === "GET") {
    try {
      const r = await env.IMG_DB.prepare("select id, mime, size, created_at from images order by id desc limit 20").all();
      return json({ images: r.results });
    } catch {
      return json({ images: [] });
    }
  }

  // ქეშის API-ს შემოწმება (მუშაობს თუ არა ამ მისამართზე)
  if (path === "/api/p0/cachetest" && request.method === "GET") {
    try {
      const cache = (caches as any).default;
      const key = new Request(url.origin + "/__cachetest__");
      await cache.put(key, new Response("x", { headers: { "cache-control": "public, max-age=60" } }));
      const hit = await cache.match(key);
      return json({ cacheApiWorks: !!hit, host: url.host });
    } catch (e) {
      return json({ cacheApiWorks: false, error: String(e), host: url.host });
    }
  }

  // სურათის გაცემა: /api/p0/img/<id>?m=blob|b64bin|b64text&c=1
  const m = path.match(/^\/api\/p0\/img\/(\d+)$/);
  if (m && request.method === "GET") {
    const id = Number(m[1]);
    const mode = url.searchParams.get("m") || "blob";
    const browserCache = url.searchParams.get("c") === "1";
    const cacheHeader = browserCache ? "public, max-age=31536000, immutable" : "no-store";
    const t0 = Date.now();
    let row: any;
    try {
      const col = mode === "blob" ? "data" : "b64";
      row = await env.IMG_DB.prepare(`select mime, ${col} as payload from images where id = ?`).bind(id).first();
    } catch {
      return json({ error: "NOT_FOUND" }, 404);
    }
    const d1Ms = Date.now() - t0;
    if (!row) return json({ error: "NOT_FOUND" }, 404);

    const common: Record<string, string> = {
      "cache-control": cacheHeader,
      "x-d1-ms": String(d1Ms),
      "x-mode": mode,
    };

    if (mode === "blob") {
      const p = row.payload;
      const kind = Array.isArray(p) ? "array" : "buffer";
      const bytes = Array.isArray(p) ? Uint8Array.from(p) : new Uint8Array(p);
      return new Response(bytes, { headers: { ...common, "content-type": row.mime, "x-blob-kind": kind } });
    }
    if (mode === "b64bin") {
      const { bytes, how } = b64ToBytes(row.payload as string);
      return new Response(bytes, { headers: { ...common, "content-type": row.mime, "x-decode": how } });
    }
    if (mode === "b64text") {
      return new Response(row.payload as string, {
        headers: { ...common, "content-type": "text/plain; charset=utf-8", "x-mime": row.mime },
      });
    }
    return json({ error: "BAD_MODE" }, 400);
  }

  return json({ error: "NOT_FOUND" }, 404);
}
