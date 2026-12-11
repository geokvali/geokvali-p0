import { betterAuth } from "better-auth";
import { Kysely } from "kysely";
import { D1Dialect } from "kysely-d1";

interface Env {
  DB: any;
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

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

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
