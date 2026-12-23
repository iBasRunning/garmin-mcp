// LINE Messaging API: lets the coach post summaries into the LINE group(s) the bot was invited to.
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

const shortId = (id: string) => `${id.slice(0, 5)}…`;

/** Group name for display; null if LINE won't say (multi-person rooms have no name). */
async function groupName(env: Env, id: string): Promise<string | null> {
  if (!id.startsWith("C")) return null;
  try { return ((await call(env, `/group/${id}/summary`)) as { groupName?: string }).groupName ?? null; } catch { return null; }
}

async function memberCount(env: Env, id: string): Promise<number | null> {
  try { return ((await call(env, `/${id.startsWith("C") ? "group" : "room"}/${id}/members/count`)) as { count?: number }).count ?? null; } catch { return null; }
}

/**
 * Sends plain text to groups the bot joined (the only allowed destinations).
 * `only` picks groups by their number in line_status (1 = joined first); omitted = every group.
 * One group failing doesn't stop the others: each group's outcome is reported separately.
 */
export async function sendLine(env: Env, text: string, only?: number[]) {
  const groups = await lineGroups(env);
  if (!groups.length) throw new LineError("The bot has not joined any group yet. Invite it to the LINE group first.");
  const numbers = only ? [...new Set(only)] : groups.map((_, i) => i + 1);
  const bad = numbers.filter((n) => !groups[n - 1]);
  if (!numbers.length || bad.length) throw new LineError(`No such group: ${bad.join(", ") || "(none given)"}. The bot is in ${groups.length} group(s); see line_status. Nothing was sent.`);
  const chunks: string[] = [];
  for (let i = 0; i < text.length && chunks.length < 5; i += 4900) chunks.push(text.slice(i, i + 4900));
  const messages = chunks.map((t) => ({ type: "text", text: t }));
  const results = await Promise.all(numbers.map(async (n) => {
    const { id } = groups[n - 1];
    try {
      await call(env, "/message/push", { method: "POST", body: JSON.stringify({ to: id, messages }) });
      return { group: n, id: shortId(id), sent: true };
    } catch (err) {
      return { group: n, id: shortId(id), sent: false, error: err instanceof Error ? err.message : String(err) };
    }
  }));
  return { sent: results.every((r) => r.sent), parts: chunks.length, results };
}

export async function lineStatus(env: Env) {
  const groups = await lineGroups(env);
  const [quota, used, list] = await Promise.all([
    call(env, "/message/quota"),
    call(env, "/message/quota/consumption"),
    Promise.all(groups.map(async (g, i) => {
      const [name, members] = await Promise.all([groupName(env, g.id), memberCount(env, g.id)]);
      return { group: i + 1, name, members, id: shortId(g.id), since: g.since };
    })),
  ]);
  return { groups: list, quota, used };
}
