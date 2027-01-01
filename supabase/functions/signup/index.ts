// Receives the QR form, checks it, and saves one customer.
// The website can only reach the customers table through this function.
import { createClient } from "npm:@supabase/supabase-js@2";

const db = createClient(
  Deno.env.get("SUPABASE_URL")!,
  Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, // stays on the server, never in the website
  { auth: { persistSession: false } },
);

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const reply = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, "Content-Type": "application/json" },
  });

// Stops someone flooding the table with fake numbers. Raise it for a busy night.
const MAX_SIGNUPS_PER_HOUR = 40;

// Numbers must be verified by SMS. Only setting REQUIRE_OTP to "false" in Supabase secrets turns this off.
const REQUIRE_OTP = Deno.env.get("REQUIRE_OTP") !== "false";

const DAYS = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

// "098765 43210", "+91 98765-43210" and "9876543210" all become "+919876543210"
function cleanPhone(raw: unknown): string | null {
  const digits = String(raw ?? "").replace(/\D/g, "").replace(/^(?:0091|91|0)(?=\d{10}$)/, "");
  return /^[6-9]\d{9}$/.test(digits) ? "+91" + digits : null;
}

// No 0/O or 1/I, so staff can read a code aloud without mistakes
function couponCode(): string {
  const letters = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // 32 characters
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  return "SH-" + [...bytes].map((b) => letters[b % 32]).join("");
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return reply(405, { error: "method" });

  let form: Record<string, unknown>;
  try {
    form = await req.json();
    if (!form || typeof form !== "object") throw 0;
  } catch {
    return reply(400, { error: "bad_request" });
  }

  // Hidden field that people never see. Only bots fill it in.
  if (form.website) return reply(400, { error: "bad_request" });

  const name = String(form.name ?? "").replace(/\s+/g, " ").trim();
  const phone = cleanPhone(form.phone);
  const day = Number(form.birth_day);
  const month = Number(form.birth_month);

  if (name.length < 2 || name.length > 60 || !/\p{L}/u.test(name)) return reply(422, { error: "name" });
  if (!phone) return reply(422, { error: "phone" });
  if (!Number.isInteger(day) || !Number.isInteger(month) || month < 1 || month > 12 || day < 1 || day > DAYS[month - 1]) {
    return reply(422, { error: "birthday" });
  }
  if (form.consent !== true) return reply(422, { error: "consent" });

  // A pass is proof from the otp function that this person typed the right code for this number.
  let phone_verified_at: string | null = null;
  const pass = String(form.pass ?? "");
  if (pass) {
    if (!/^[0-9a-f-]{36}$/i.test(pass)) return reply(403, { error: "not_verified" });
    const { data, error } = await db.rpc("check_pass", { p_phone: phone, p_pass: pass });
    if (error) {
      console.error("check_pass", error.message);
      return reply(500, { error: "server" });
    }
    phone_verified_at = data;
  }
  if (!phone_verified_at && (pass || REQUIRE_OTP)) return reply(403, { error: "not_verified" });

  const hourAgo = new Date(Date.now() - 60 * 60 * 1000).toISOString();
  const recent = await db.from("customers").select("id", { count: "exact", head: true }).gte("created_at", hourAgo);
  if (recent.error) {
    console.error("count failed", recent.error.message);
    return reply(500, { error: "server" });
  }
  if ((recent.count ?? 0) >= MAX_SIGNUPS_PER_HOUR) return reply(429, { error: "busy" });

  for (let attempt = 0; attempt < 3; attempt++) {
    const coupon_code = couponCode();
    const { error } = await db.from("customers").insert({
      name,
      phone,
      birth_day: day,
      birth_month: month,
      consent: true,
      consent_at: new Date().toISOString(),
      coupon_code,
      phone_verified_at,
    });
    if (!error) return reply(201, { status: "joined", coupon_code });
    if (error.code !== "23505") {
      console.error("insert failed", error.code, error.message);
      return reply(500, { error: "server" });
    }
    if (error.message.includes("phone")) return reply(409, { error: "already_joined" });
    // otherwise the coupon code was already taken: loop and make another
  }
  return reply(500, { error: "server" });
});
