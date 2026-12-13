import { betterAuth } from "better-auth";
import { Kysely } from "kysely";
import { D1Dialect } from "kysely-d1";
import { handleImages } from "./images";
import { haversineKm, baseLoss, yearMax, YEAR_MIN, TEST_ROUND } from "./game";

export { DuelRoom } from "./duel";

interface Env {
  DB: any;
  IMG_DB: any;
  DUEL: any;
  ASSETS: { fetch: (request: Request) => Promise<Response> };
  GOOGLE_CLIENT_ID: string;
  GOOGLE_CLIENT_SECRET: string;
  BETTER_AUTH_SECRET: string;
  ADMIN_EMAILS: string;
}

// Better Auth-ს ვაგებთ ერთხელ და ვიყენებთ ყველა მომდევნო მოთხოვნაზე
// (ყოველ მოთხოვნაზე თავიდან აგება CPU-ს ართმევდა).
const authCache = new Map<string, ReturnType<typeof buildAuth>>();

function buildAuth(env: Env, origin: string) {
  return betterAuth({
    baseURL: origin,
    secret: env.BETTER_AUTH_SECRET,
    database: {
      db: new Kysely<any>({ dialect: new D1Dialect({ database: env.DB }) }),
      type: "sqlite",
    },
    socialProviders: {
      google: {
        clientId: env.GOOGLE_CLIENT_ID,
        clientSecret: env.GOOGLE_CLIENT_SECRET,
      },
    },
  });
}

function getAuth(env: Env, origin: string) {
  let auth = authCache.get(origin);
  if (!auth) {
    auth = buildAuth(env, origin);
    authCache.set(origin, auth);
  }
  return auth;
}


async function isAdminRequest(request: Request, env: Env, origin: string): Promise<boolean> {
  const cookie = request.headers.get("cookie") || "";
  if (!cookie.includes("session_token")) return false;
  const session = await getAuth(env, origin).api.getSession({ headers: request.headers });
  if (!session) return false;
  const email = String(session.user.email || "").toLowerCase();
  const admins = String(env.ADMIN_EMAILS || "").split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);
  return !!session.user.emailVerified && admins.includes(email);
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}


// სატესტო რაუნდი: სწორი პასუხი მხოლოდ სერვერზეა და გამოიგზავნება მხოლოდ პასუხის მიღების შემდეგ

function badRequest(code: string): Response {
  return json({ error: code }, 400);
}

function isNum(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

async function readJson(request: Request): Promise<any | null> {
  try {
    return await request.json();
  } catch {
    return null;
  }
}

async function handleP0(request: Request, url: URL, env: Env): Promise<Response> {
  const path = url.pathname;

  // P0-T5: დაგეგმილი დავალების ჟურნალი
  if (path === "/api/p0/cron-log" && request.method === "GET") {
    try {
      const r = await env.DB.prepare(
        "select id, cron, scheduled_at, fired_at, late_ms, users from cron_log order by id desc limit 40"
      ).all();
      return json({ now: new Date().toISOString(), rows: r.results });
    } catch {
      return json({ now: new Date().toISOString(), rows: [] });
    }
  }

  // P0-T6: სურათები D1-დან
  if (path.startsWith("/api/p0/img") || path === "/api/p0/cachetest") {
    return handleImages(request, url, env, () => isAdminRequest(request, env, url.origin));
  }

  // P0-T4: დუელის ოთახი (WebSocket) — ოთახის კოდი = Durable Object-ის სახელი
  const duel = path.match(/^\/api\/p0\/duel\/([A-Za-z0-9-]{3,32})$/);
  if (duel) {
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("Expected WebSocket", { status: 426 });
    }
    const id = env.DUEL.idFromName(duel[1]);
    const stub = env.DUEL.get(id, { locationHint: "eeur" });
    return stub.fetch(request);
  }

  // რაუნდის დაწყება: სწორ კოორდინატს, წელს ან სხვა ნიშანს არ შეიცავს
  if (path === "/api/p0/round" && request.method === "GET") {
    return json({ roundId: "test-1", slider: true, yearMin: YEAR_MIN, yearMax: yearMax() });
  }

  // პასუხის გაგზავნა: ახლა ვაბრუნებთ შედეგს და სწორ პასუხს
  if (path === "/api/p0/guess" && request.method === "POST") {
    const b = await readJson(request);
    if (!b || b.roundId !== "test-1") return badRequest("INVALID_ROUND");
    if (!isNum(b.lat) || b.lat < -90 || b.lat > 90) return badRequest("INVALID_LAT");
    if (!isNum(b.lng) || b.lng < -180 || b.lng > 180) return badRequest("INVALID_LNG");
    if (!Number.isInteger(b.year) || b.year === 0 || b.year < YEAR_MIN || b.year > yearMax()) {
      return badRequest("INVALID_YEAR");
    }
    const distanceKm = haversineKm(b.lat, b.lng, TEST_ROUND.lat, TEST_ROUND.lng);
    const loss = baseLoss(distanceKm, b.year, TEST_ROUND.year);
    return json({ distanceKm, ...loss, answer: TEST_ROUND });
  }

  // ფორმულების პირდაპირი შემოწმება (მისაღები ტესტები T-01…T-03)
  if (path === "/api/p0/calc" && request.method === "POST") {
    const b = await readJson(request);
    if (!b) return badRequest("INVALID_BODY");
    let distanceKm: number;
    if (isNum(b.distanceKm) && b.distanceKm >= 0) {
      distanceKm = b.distanceKm;
    } else if (isNum(b.lat1) && isNum(b.lng1) && isNum(b.lat2) && isNum(b.lng2)) {
      distanceKm = haversineKm(b.lat1, b.lng1, b.lat2, b.lng2);
    } else {
      return badRequest("INVALID_DISTANCE");
    }
    const yearA = b.yearA === undefined || b.yearA === null ? null : b.yearA;
    const yearB = b.yearB === undefined || b.yearB === null ? null : b.yearB;
    try {
      return json({ distanceKm, ...baseLoss(distanceKm, yearA, yearB) });
    } catch {
      return badRequest("INVALID_YEAR");
    }
  }

  return json({ error: "NOT_FOUND" }, 404);
}


// P0-T5: ყოველდღიური დავალების ტესტი. ყოველ გაშვებაზე ჟურნალში ვწერთ დაგეგმილ და რეალურ დროს.
async function runCron(env: Env, cron: string, scheduledAt: number, firedAt: number): Promise<void> {
  await env.DB.prepare(
    "create table if not exists cron_log (id integer primary key autoincrement, cron text not null, scheduled_at text not null, fired_at text not null, late_ms integer not null, users integer)"
  ).run();
  // პატარა «რეალური» სამუშაო: ვითვლით მომხმარებლებს (მაგალითად ლიდერბორდის გადათვლის ნაცვლად)
  let users: number | null = null;
  try {
    const u: any = await env.DB.prepare("select count(*) as n from user").first();
    users = u ? Number(u.n) : null;
  } catch {
    users = null;
  }
  await env.DB.prepare(
    "insert into cron_log (cron, scheduled_at, fired_at, late_ms, users) values (?, ?, ?, ?, ?)"
  ).bind(cron, new Date(scheduledAt).toISOString(), new Date(firedAt).toISOString(), firedAt - scheduledAt, users).run();
  // ცხრილი არ გაიზარდოს: ბოლო ~500 ჩანაწერი საკმარისია
  await env.DB.prepare("delete from cron_log where id <= (select max(id) from cron_log) - 500").run();
}

export default {
  async scheduled(controller: any, env: Env): Promise<void> {
    await runCron(env, controller.cron, controller.scheduledTime, Date.now());
  },

  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    // ---- P0-T3: სერვერული გამოთვლა (მხოლოდ ტესტისთვის) ----
    if (url.pathname.startsWith("/api/p0/")) {
      return handleP0(request, url, env);
    }

    // Better Auth: /api/auth/* (Google-ით შესვლა, გამოსვლა, სესია)
    if (url.pathname.startsWith("/api/auth/")) {
      return getAuth(env, url.origin).handler(request);
    }

    // ვინ ვარ შესული და ვარ თუ არა ადმინი
    if (url.pathname === "/api/me") {
      // თუ სესიის ქუქი საერთოდ არ არის, ბაზასა და Better Auth-ს არც ვეხებით
      const cookie = request.headers.get("cookie") || "";
      if (!cookie.includes("session_token")) return json({ signedIn: false });

      const session = await getAuth(env, url.origin).api.getSession({ headers: request.headers });
      if (!session) return json({ signedIn: false });
      const email = String(session.user.email || "").toLowerCase();
      const admins = String(env.ADMIN_EMAILS || "")
        .split(",")
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
      return json({
        signedIn: true,
        name: session.user.name,
        email: session.user.email,
        isAdmin: !!session.user.emailVerified && admins.includes(email),
      });
    }

    // დანარჩენი — სტატიკური გვერდი
    return env.ASSETS.fetch(request);
  },
};
