import { DurableObject } from "cloudflare:workers";
import { baseLoss, haversineKm, yearMax, YEAR_MIN, TEST_ROUND } from "./game";

// GEOKVALI P0-T4: დუელის ოთახი (ორი მოთამაშე, სერვერული ტაიმერები)
// CR-023: პირველი «დაფიქსირების» შემდეგ მეორეს 20 წმ ეძლევა
// CR-024: რაუნდის აბსოლუტური ზღვარი 180 წმ
// OB-014: heartbeat და ონლაინ სტატუსი არ არსებობს; გათიშვა = პასუხის გარეშე

type Role = "A" | "B";
interface Guess { lat: number; lng: number; year: number; at: number }
interface State {
  roundNo: number;
  phase: "waiting" | "playing" | "done";
  fast: boolean;
  answerMs: number;
  hardMs: number;
  startedAt: number | null;
  hardDeadline: number | null;
  fixDeadline: number | null;
  firstFixedBy: Role | null;
  alarmKind: "hard" | "fix" | null;
  alarmScheduledAt: number | null;
  guesses: { A: Guess | null; B: Guess | null };
  result: any | null;
}

function newState(fast: boolean): State {
  return {
    roundNo: 1,
    phase: "waiting",
    fast,
    answerMs: fast ? 5000 : 20000,
    hardMs: fast ? 15000 : 180000,
    startedAt: null,
    hardDeadline: null,
    fixDeadline: null,
    firstFixedBy: null,
    alarmKind: null,
    alarmScheduledAt: null,
    guesses: { A: null, B: null },
    result: null,
  };
}

export class DuelRoom extends DurableObject {
  s: State = newState(false);

  constructor(ctx: any, env: any) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      const saved = await ctx.storage.get("s");
      if (saved) this.s = saved as State;
    });
  }

  async save() {
    await this.ctx.storage.put("s", this.s);
  }

  snapshot(role: Role) {
    const s = this.s;
    const other: Role = role === "A" ? "B" : "A";
    return {
      t: "hello",
      role,
      roundNo: s.roundNo ?? 1,
      serverNow: Date.now(),
      phase: s.phase,
      fast: s.fast,
      answerMs: s.answerMs,
      hardMs: s.hardMs,
      startedAt: s.startedAt,
      hardDeadline: s.hardDeadline,
      fixDeadline: s.fixDeadline,
      youFixed: !!s.guesses[role],
      opponentFixed: !!s.guesses[other],
      result: s.phase === "done" ? s.result : null,
    };
  }

  broadcast(obj: unknown) {
    const text = JSON.stringify(obj);
    for (const ws of this.ctx.getWebSockets()) {
      try { ws.send(text); } catch { /* გათიშულია */ }
    }
  }

  async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("Expected WebSocket", { status: 426 });
    }
    const url = new URL(request.url);
    const role = url.searchParams.get("role");
    if (role !== "A" && role !== "B") return new Response("INVALID_ROLE", { status: 400 });

    // ახალი კავშირი ანაცვლებს ძველს იმავე როლზე (გვერდის განახლება)
    for (const old of this.ctx.getWebSockets(role)) {
      try { old.close(4000, "replaced"); } catch { /* ignore */ }
    }

    // სწრაფი რეჟიმი (5/15 წმ) მხოლოდ რაუნდის დაწყებამდე
    if (this.s.phase === "waiting") {
      const fast = url.searchParams.get("fast") === "1";
      if (fast !== this.s.fast) {
        this.s = newState(fast);
        await this.save();
      }
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    this.ctx.acceptWebSocket(server, [role]);
    server.send(JSON.stringify(this.snapshot(role)));

    if (
      this.s.phase === "waiting" &&
      this.ctx.getWebSockets("A").length > 0 &&
      this.ctx.getWebSockets("B").length > 0
    ) {
      await this.startRound();
    }

    return new Response(null, { status: 101, webSocket: client });
  }

  async startRound() {
    const now = Date.now();
    const s = this.s;
    s.phase = "playing";
    s.startedAt = now;
    s.hardDeadline = now + s.hardMs;
    s.alarmKind = "hard";
    s.alarmScheduledAt = s.hardDeadline;
    await this.ctx.storage.setAlarm(s.hardDeadline);
    await this.save();
    this.broadcast({
      t: "round_start",
      roundNo: s.roundNo ?? 1,
      serverNow: now,
      startedAt: s.startedAt,
      hardDeadline: s.hardDeadline,
      answerMs: s.answerMs,
      hardMs: s.hardMs,
    });
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    if (typeof message !== "string") return;
    let m: any;
    try { m = JSON.parse(message); } catch { return; }
    const role = this.ctx.getTags(ws)[0] as Role;
    if (role !== "A" && role !== "B") return;

    if (m.t === "ping") {
      ws.send(JSON.stringify({ t: "pong", c: m.c, s: Date.now() }));
      return;
    }
    if (m.t === "guess") {
      await this.handleGuess(ws, role, m);
      return;
    }
    if (m.t === "next") {
      await this.handleNext(m);
    }
  }

  // P0-T8b: იმავე ოთახში შემდეგი რაუნდი. ორივე მოთამაშე შეიძლება გაგზავნოს «next»:
  // პირველი გადატვირთავს, მეორე (იგივე რაუნდის ნომრით) უკვე იგნორირებულია.
  async handleNext(m: any) {
    const s = this.s;
    const cur = s.roundNo ?? 1;
    if (s.phase !== "done" || m.round !== cur) return;
    this.s = newState(s.fast);
    this.s.roundNo = cur + 1;
    await this.save();
    if (this.ctx.getWebSockets("A").length > 0 && this.ctx.getWebSockets("B").length > 0) {
      await this.startRound();
    }
  }

  async handleGuess(ws: WebSocket, role: Role, m: any) {
    const s = this.s;
    const err = (code: string) => ws.send(JSON.stringify({ t: "error", code, serverNow: Date.now() }));
    if (s.phase !== "playing") return err("NOT_PLAYING");
    if (s.guesses[role]) return err("ALREADY_FIXED");
    const okNum = (v: unknown) => typeof v === "number" && Number.isFinite(v);
    if (!okNum(m.lat) || m.lat < -90 || m.lat > 90) return err("INVALID_LAT");
    if (!okNum(m.lng) || m.lng < -180 || m.lng > 180) return err("INVALID_LNG");
    if (!Number.isInteger(m.year) || m.year === 0 || m.year < YEAR_MIN || m.year > yearMax()) return err("INVALID_YEAR");

    const now = Date.now();
    // ვადა უკვე გავიდა, მაგრამ სიგნალი ჯერ არ ამოქმედებულა: გვიანი პასუხი არ მიიღება
    if ((s.fixDeadline !== null && now > s.fixDeadline) || (s.hardDeadline !== null && now > s.hardDeadline)) {
      return err("TOO_LATE");
    }

    s.guesses[role] = { lat: m.lat, lng: m.lng, year: m.year, at: now };
    const other: Role = role === "A" ? "B" : "A";

    if (s.guesses[other]) {
      await this.endRound("both", now, null);
      return;
    }

    s.firstFixedBy = role;
    const hard = s.hardDeadline as number;
    const fix = Math.min(now + s.answerMs, hard);
    s.fixDeadline = fix;
    if (fix < hard) {
      s.alarmKind = "fix";
      s.alarmScheduledAt = fix;
      await this.ctx.storage.setAlarm(fix);
    }
    await this.save();
    ws.send(JSON.stringify({ t: "ack", serverNow: now, fixDeadline: fix }));
    for (const o of this.ctx.getWebSockets(other)) {
      try { o.send(JSON.stringify({ t: "opponent_fixed", by: role, serverNow: now, fixDeadline: fix })); } catch { /* ignore */ }
    }
  }

  async alarm() {
    const s = this.s;
    if (s.phase !== "playing") return; // alarm() შეიძლება განმეორდეს — უვნებელია
    const firedAt = Date.now();
    const kind = s.alarmKind;
    const scheduledAt = s.alarmScheduledAt as number;
    await this.endRound(kind === "fix" ? "answer_window" : "hard_cap", firedAt, {
      kind,
      scheduledAt,
      firedAt,
      lateMs: firedAt - scheduledAt,
    });
  }

  async endRound(reason: string, now: number, timing: unknown) {
    const s = this.s;
    const players: Record<string, unknown> = {};
    for (const r of ["A", "B"] as Role[]) {
      const g = s.guesses[r];
      if (!g) {
        players[r] = { answered: false };
      } else {
        const d = haversineKm(g.lat, g.lng, TEST_ROUND.lat, TEST_ROUND.lng);
        players[r] = { answered: true, distanceKm: d, ...baseLoss(d, g.year, TEST_ROUND.year), at: g.at };
      }
    }
    s.phase = "done";
    s.result = {
      roundNo: s.roundNo ?? 1,
      reason,
      endedAt: now,
      startedAt: s.startedAt,
      durationMs: now - (s.startedAt as number),
      firstFixedBy: s.firstFixedBy,
      answer: TEST_ROUND,
      players,
      timing,
    };
    await this.ctx.storage.deleteAlarm();
    await this.save();
    this.broadcast({ t: "result", serverNow: now, ...s.result });
  }

  async webSocketClose(ws: WebSocket, code: number, _reason: string, _wasClean: boolean) {
    // გათიშვა = პასუხის გარეშე: მდგომარეობას არ ვცვლით, მოქმედებს ჩვეულებრივი ტაიმერები (OB-014)
    try { ws.close(1000, "closed"); } catch { /* ignore */ }
  }

  async webSocketError(_ws: WebSocket, _error: unknown) {
    // არაფერი: იგივე წესი, რაც გათიშვისას
  }
}
