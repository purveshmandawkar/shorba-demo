// Sends a one-time code on WhatsApp, and checks the code that comes back.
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

function sixDigits(): string {
  const n = new Uint32Array(1);
  do crypto.getRandomValues(n); while (n[0] >= 4_294_000_000); // keeps every code equally likely
  return String(n[0] % 1_000_000).padStart(6, "0");
}

// To change to SMS one day, only this function needs to change.
async function sendCode(phone: string, code: string): Promise<"sent" | "not_ready" | "send_failed"> {
  const token = Deno.env.get("WHATSAPP_TOKEN");
  const from = Deno.env.get("WHATSAPP_PHONE_ID");
  const template = Deno.env.get("WHATSAPP_OTP_TEMPLATE");
  if (!token || !from || !template) return "not_ready";
  try {
    const res = await fetch(`https://graph.facebook.com/v25.0/${from}/messages`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      signal: AbortSignal.timeout(10_000),
      body: JSON.stringify({
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to: phone.slice(1),
        type: "template",
        template: {
          name: template,
          language: { code: Deno.env.get("WHATSAPP_OTP_LANGUAGE") ?? "en_US" },
          components: [
            { type: "body", parameters: [{ type: "text", text: code }] },
            { type: "button", sub_type: "url", index: "0", parameters: [{ type: "text", text: code }] },
          ],
        },
      }),
    });
    if (res.ok) return "sent";
    const { error } = await res.json().catch(() => ({ error: null }));
    console.error("whatsapp refused", res.status, error?.code, error?.message); // never logs the code or number
  } catch (e) {
    console.error("whatsapp unreachable", (e as Error).name);
  }
  return "send_failed";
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
    const code = sixDigits();
    const { data, error } = await db.rpc("issue_code", { p_phone: phone, p_code: code });
    if (error) { console.error("issue_code", error.message); return reply(500, { error: "server" }); }
    if (data.status !== "ok") return reply(STATUS[data.status] ?? 500, { error: data.status });
    const result = await sendCode(phone, code);
    if (result === "sent") return reply(200, { status: "sent" });
    await db.from("phone_codes").delete().eq("id", data.id); // nothing was sent, so don't make them wait
    return reply(503, { error: result });
  }

  if (body.action === "check") {
    const code = String(body.code ?? "").trim();
    if (!/^\d{6}$/.test(code)) return reply(422, { error: "code" });
    const { data, error } = await db.rpc("check_code", { p_phone: phone, p_code: code });
    if (error) { console.error("check_code", error.message); return reply(500, { error: "server" }); }
    if (data.status === "ok") return reply(200, { status: "verified", pass: data.pass });
    return reply(STATUS[data.status] ?? 500, { error: data.status, left: data.left });
  }

  return reply(400, { error: "bad_request" });
});
