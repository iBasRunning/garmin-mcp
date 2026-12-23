// LINE Messaging API: lets the coach post summaries into the LINE group the bot was invited to.
// Secrets: LINE_CHANNEL_SECRET (verifies webhook signatures) and LINE_CHANNEL_TOKEN (sends messages).
// The webhook only records which group(s) invited the bot; it never replies, so it costs no quota.
import type { Env } from "./env";

const KEY = "line:groups";
const API = "https://api.line.me/v2/bot";

export class LineError extends Error {}

async function validSignature(secret: string, body: string, signature: string | null): Promise<boolean> {
  if (!signature) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)));
  const expected = btoa(String.fromCharCode(...mac));
  if (expected.length !== signature.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ signature.charCodeAt(i);
  return diff === 0;
}

export async function lineGroups(env: Env): Promise<{ id: string; since: string }[]> {
  return ((await env.OAUTH_KV.get(KEY, "json")) as { id: string; since: string }[] | null) ?? [];
}

/** POST /line/webhook — LINE calls this; also answers the console's "Verify" button. */
export async function handleLineWebhook(request: Request, env: Env): Promise<Response> {
  if (request.method !== "POST") return new Response("LINE webhook", { status: 200 });
  if (!env.LINE_CHANNEL_SECRET) return new Response("LINE_CHANNEL_SECRET not set", { status: 500 });
  const body = await request.text();
  if (!(await validSignature(env.LINE_CHANNEL_SECRET, body, request.headers.get("x-line-signature")))) {
    return new Response("bad signature", { status: 401 });
  }
  let events: { type?: string; source?: { type?: string; groupId?: string; roomId?: string } }[] = [];
  try { events = (JSON.parse(body).events ?? []) as typeof events; } catch { /* empty verify body */ }
  let groups = await lineGroups(env);
  let changed = false;
  for (const e of events) {
    const id = e.source?.groupId ?? e.source?.roomId;
    if (!id) continue;
    if (e.type === "leave") { groups = groups.filter((g) => g.id !== id); changed = true; continue; }
    if (!groups.some((g) => g.id === id)) { groups.push({ id, since: new Date().toISOString() }); changed = true; }
  }
  if (changed) await env.OAUTH_KV.put(KEY, JSON.stringify(groups));
  return new Response("OK", { status: 200 });
}

async function call(env: Env, path: string, init?: RequestInit): Promise<unknown> {
  if (!env.LINE_CHANNEL_TOKEN) throw new LineError("LINE_CHANNEL_TOKEN is not set in the Worker's secrets.");
  const res = await fetch(`${API}${path}`, { ...init, headers: { Authorization: `Bearer ${env.LINE_CHANNEL_TOKEN}`, "Content-Type": "application/json", ...(init?.headers ?? {}) } });
  const text = await res.text();
  if (!res.ok) throw new LineError(`LINE API ${res.status}: ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : {};
}

/** Sends plain text to the group the bot joined (the only allowed destinations). */
export async function sendLine(env: Env, text: string, groupId?: string) {
  const groups = await lineGroups(env);
  if (!groups.length) throw new LineError("The bot has not joined any group yet. Invite it to the LINE group first.");
  const to = groupId ?? groups[groups.length - 1].id;
  if (!groups.some((g) => g.id === to)) throw new LineError("That group is not one the bot has joined.");
  const chunks: string[] = [];
  for (let i = 0; i < text.length && chunks.length < 5; i += 4900) chunks.push(text.slice(i, i + 4900));
  await call(env, "/message/push", { method: "POST", body: JSON.stringify({ to, messages: chunks.map((t) => ({ type: "text", text: t })) }) });
  return { sent: true, to: `${to.slice(0, 5)}…`, parts: chunks.length };
}

export async function lineStatus(env: Env) {
  const groups = await lineGroups(env);
  const [quota, used] = await Promise.all([call(env, "/message/quota"), call(env, "/message/quota/consumption")]);
  let members: number | null = null;
  if (groups.length) {
    try { members = ((await call(env, `/group/${groups[groups.length - 1].id}/members/count`)) as { count?: number }).count ?? null; } catch { members = null; }
  }
  return { groups: groups.map((g) => ({ id: `${g.id.slice(0, 5)}…`, since: g.since })), members, quota, used };
}
