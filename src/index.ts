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

function createAuth(env: Env, origin: string) {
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

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const auth = createAuth(env, url.origin);

    // დიაგნოსტიკა (მხოლოდ P0 ტესტისთვის): ვამოწმებთ რა გვაკლია, საიდუმლო მნიშვნელობების გარეშე
    if (url.pathname === "/api/diag") {
      const out: Record<string, unknown> = {
        hasBetterAuthSecret: !!env.BETTER_AUTH_SECRET,
        betterAuthSecretLength: String(env.BETTER_AUTH_SECRET || "").length,
        hasGoogleClientSecret: !!env.GOOGLE_CLIENT_SECRET,
        hasGoogleClientId: !!env.GOOGLE_CLIENT_ID,
        hasDb: !!env.DB,
        origin: url.origin,
      };
      try {
        const r = await env.DB.prepare("select count(*) as n from user").first();
        out.userRows = r && (r as any).n;
      } catch (e) {
        out.dbError = String(e);
      }
      try {
        const r: any = await auth.api.signInSocial({
          body: { provider: "google", callbackURL: "/" },
          headers: request.headers,
        });
        out.signInOk = !!(r && r.url);
      } catch (e: any) {
        out.signInError = String((e && (e.message || e.body?.message)) || e);
        out.signInStatus = e && (e.status || e.statusCode);
      }
      return json(out);
    }

    // Better Auth: /api/auth/* (Google-ით შესვლა, გამოსვლა, სესია)
    if (url.pathname.startsWith("/api/auth/")) {
      return auth.handler(request);
    }

    // ვინ ვარ შესული და ვარ თუ არა ადმინი
    if (url.pathname === "/api/me") {
      const session = await auth.api.getSession({ headers: request.headers });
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
