// Sends a one-time code by SMS, and checks the code that comes back.
// Limits (one a minute, 3 an hour, 100 a day, 5 tries) live in the database functions.
import { createClient } from "npm:@supabase/supabase-js@2";

const db = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  { auth: { persistSession: false } },
);

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const reply = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

function cleanPhone(raw: unknown): string | null {
  const digits = String(raw ?? "").replace(/\D/g, "").replace(/^(?:0091|91|0)(?=\d{10}$)/, "");
  return /^[6-9]\d{9}$/.test(digits) ? "+91" + digits : null;
}

// ===== SMS company: Message Central (VerifyNow). To change company, only this part needs to change. =====
const SMS_API = "https://cpaas.messagecentral.com";
// Either set SMS_AUTH_TOKEN (copied from their console), or SMS_CUSTOMER_ID and SMS_PASSWORD.
const savedToken = (Deno.env.get("SMS_AUTH_TOKEN") ?? "").trim();
const canLogin = !!Deno.env.get("SMS_CUSTOMER_ID") && !!Deno.env.get("SMS_PASSWORD");
let token = savedToken; // kept between requests while the function stays awake

async function login(): Promise<boolean> {
  if (!canLogin) return false;
  const query = new URLSearchParams({
    customerId: Deno.env.get("SMS_CUSTOMER_ID")!,
    key: btoa(Deno.env.get("SMS_PASSWORD")!),
    scope: "NEW",
    country: "91",
  });
  const res = await fetch(`${SMS_API}/auth/v1/authentication/token?${query}`, { signal: AbortSignal.timeout(8_000) });
  const body = await res.json().catch(() => ({}));
  token = body.token ?? body.data?.token ?? body.data?.authToken ?? "";
  if (!token) console.error("sms login refused", res.status);
  return !!token;
}

// Returns the company's answer code (200 is good) and its data. Never logs the code, number or password.
async function sms(method: string, path: string, params: Record<string, string>) {
  for (let attempt = 0; attempt < 2; attempt++) {
    if (!token && !(await login())) break;
    const res = await fetch(`${SMS_API}/verification/v3/${path}?${new URLSearchParams(params)}`, {
      method, headers: { authToken: token }, signal: AbortSignal.timeout(10_000),
    });
    if (res.status === 401 || res.status === 403) { // old token: log in again, once
      console.error("sms token refused", res.status);
      token = canLogin ? "" : savedToken;
      if (!canLogin) break;
      continue;
    }
    const body = await res.json().catch(() => ({}));
    return { code: Number(body.data?.responseCode ?? body.responseCode ?? res.status), data: body.data ?? {} };
  }
  return { code: 0, data: {} as Record<string, unknown> };
}

async function sendCode(phone: string): Promise<{ ref?: string; error?: string }> {
  if (!savedToken && !canLogin) return { error: "not_ready" };
  try {
    const { code, data } = await sms("POST", "send", {
      countryCode: "91", flowType: "SMS", mobileNumber: phone.slice(3), otpLength: "6",
    });
    if (code === 200 && data.verificationId) return { ref: String(data.verificationId) };
    console.error("sms not sent", code);
    if (code === 506) return { error: "wait" }; // the last code still works
  } catch (e) {
    console.error("sms unreachable", (e as Error).name);
  }
  return { error: "send_failed" };
}

async function codeIsRight(ref: string, typed: string): Promise<"right" | "wrong" | "expired" | "server"> {
  try {
    const { code, data } = await sms("GET", "validateOtp", { verificationId: ref, code: typed });
    if (code === 200 && data.verificationStatus === "VERIFICATION_COMPLETED") return "right";
    if (code === 700 || code === 702) return "wrong";
    if (code === 505 || code === 703 || code === 705 || code === 800) return "expired";
    console.error("sms check failed", code);
  } catch (e) {
    console.error("sms unreachable", (e as Error).name);
  }
  return "server";
}

const STATUS: Record<string, number> = {
  already_joined: 409, wait: 429, too_many_codes: 429, busy: 429,
  expired: 410, too_many_tries: 429, wrong: 422,
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return reply(405, { error: "method" });

  let body: Record<string, unknown>;
  try {
    body = await req.json();
    if (!body || typeof body !== "object") throw 0;
  } catch {
    return reply(400, { error: "bad_request" });
  }

  const phone = cleanPhone(body.phone);
  if (!phone) return reply(422, { error: "phone" });

  if (body.action === "send") {
    // The SMS company makes the real code. Ours is a random filler nobody sees.
    const { data, error } = await db.rpc("issue_code", { p_phone: phone, p_code: crypto.randomUUID() });
    if (error) { console.error("issue_code", error.message); return reply(500, { error: "server" }); }
    if (data.status !== "ok") return reply(STATUS[data.status] ?? 500, { error: data.status });
    const sent = await sendCode(phone);
    if (sent.ref) {
      const saved = await db.from("phone_codes").update({ provider_ref: sent.ref }).eq("id", data.id);
      if (!saved.error) return reply(200, { status: "sent" });
      console.error("save ref", saved.error.message);
      return reply(500, { error: "server" });
    }
    await db.from("phone_codes").delete().eq("id", data.id); // nothing was sent, so don't make them wait
    return reply(STATUS[sent.error!] ?? 503, { error: sent.error });
  }

  if (body.action === "check") {
    const code = String(body.code ?? "").trim();
    if (!/^\d{6}$/.test(code)) return reply(422, { error: "code" });
    const { data, error } = await db.rpc("begin_check", { p_phone: phone });
    if (error) { console.error("begin_check", error.message); return reply(500, { error: "server" }); }
    if (data.status !== "ok") return reply(STATUS[data.status] ?? 500, { error: data.status });
    const result = await codeIsRight(data.ref, code);
    if (result === "right") {
      const done = await db.rpc("finish_check", { p_id: data.id });
      if (done.error || !done.data) { console.error("finish_check", done.error?.message); return reply(500, { error: "server" }); }
      return reply(200, { status: "verified", pass: done.data });
    }
    if (result === "wrong" && data.left <= 0) return reply(429, { error: "too_many_tries" });
    return reply(STATUS[result] ?? 500, { error: result, left: data.left });
  }

  return reply(400, { error: "bad_request" });
});
