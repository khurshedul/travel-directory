import { app } from "@azure/functions";
import Anthropic from "@anthropic-ai/sdk";
import { z } from "zod";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";

const MODEL = "claude-opus-5-5";
const MAX_BODY_BYTES = 20 * 1024 * 1024;
const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

const Item = z.object({
  time: z.string(),
  title: z.string(),
  place: z.string(),
  lat: z.number().nullable(),
  lng: z.number().nullable(),
  notes: z.string(),
});

const Plan = z.object({
  title: z.string(),
  destination: z.string(),
  startDate: z.string(),
  endDate: z.string(),
  timeZone: z.string(),
  summary: z.string(),
  days: z.array(z.object({ date: z.string(), items: z.array(Item) })),
});

const Booking = z.object({
  kind: z.enum(["flight", "train", "bus", "ferry", "hotel", "activity", "other"]),
  title: z.string(),
  date: z.string(),
  time: z.string(),
  place: z.string(),
  lat: z.number().nullable(),
  lng: z.number().nullable(),
  confirmation: z.string(),
  notes: z.string(),
});

const PLAN_SYSTEM = `You are a travel planner. Build a practical day-by-day itinerary from the traveler's request.
Dates are YYYY-MM-DD. If the traveler gives no dates, start on the day after the date they give as today.
Times are local 24-hour HH:MM, or an empty string for flexible items.
Give each item the real place name with its approximate latitude and longitude, or null for both when it has no fixed place.
timeZone is the IANA time zone of the destination.
Keep the summary to two or three sentences. Write in the language the traveler used.`;

const EXTRACT_SYSTEM = `You read travel documents such as tickets, bookings, reservations and receipts, and pull out the booking details.
Dates are YYYY-MM-DD and times are 24-hour HH:MM; use an empty string when the document does not say.
Give the approximate latitude and longitude of the place, or null for both when you cannot tell.
Put anything else useful (seat, room, check-in time, address) in notes.`;

const CHAT_SYSTEM = `You help a traveler with questions about their own trips. Their saved trips are below as JSON.
Answer briefly, in the language they write in. If the answer is not in their trips, say so, then give general advice.`;

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
};

function json(body, status = 200) {
  return { status, jsonBody: body, headers: CORS };
}

async function googleUser(request) {
  const token = (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  if (!token) return null;
  const res = await fetch(`https://oauth2.googleapis.com/tokeninfo?access_token=${encodeURIComponent(token)}`);
  if (!res.ok) return null;
  const info = await res.json();
  const allowed = (process.env.GOOGLE_CLIENT_IDS || "").split(",").map((s) => s.trim()).filter(Boolean);
  return allowed.includes(info.azp) || allowed.includes(info.aud) ? info : null;
}

function refusalOrParsed(response) {
  if (response.stop_reason === "refusal") throw new HttpError(422, "The AI declined this request.");
  if (!response.parsed_output) throw new HttpError(502, "The AI reply could not be read. Please try again.");
  return response.parsed_output;
}

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function plan(body) {
  if (typeof body.request !== "string" || !body.request.trim()) throw new HttpError(400, "request is required");
  let text = `Today is ${body.today}.\n\nTraveler's request:\n${body.request}`;
  if (body.previousPlan && body.feedback) {
    text += `\n\nCurrent plan:\n${JSON.stringify(body.previousPlan)}\n\nChange the plan like this:\n${body.feedback}`;
  }
  const response = await client.messages.parse({
    model: MODEL,
    max_tokens: 16000,
    system: PLAN_SYSTEM,
    output_config: { effort: "medium", format: zodOutputFormat(Plan) },
    messages: [{ role: "user", content: text }],
  });
  return { plan: refusalOrParsed(response) };
}

async function extract(body) {
  const { name, mimeType, data } = body;
  if (typeof data !== "string" || !data) throw new HttpError(400, "data is required");
  let fileBlock;
  if (mimeType === "application/pdf") {
    fileBlock = { type: "document", source: { type: "base64", media_type: "application/pdf", data } };
  } else if (["image/jpeg", "image/png", "image/gif", "image/webp"].includes(mimeType)) {
    fileBlock = { type: "image", source: { type: "base64", media_type: mimeType, data } };
  } else {
    throw new HttpError(415, "Only PDF, JPEG, PNG, GIF and WebP files can be read.");
  }
  const response = await client.messages.parse({
    model: MODEL,
    max_tokens: 16000,
    system: EXTRACT_SYSTEM,
    output_config: { effort: "low", format: zodOutputFormat(Booking) },
    messages: [{ role: "user", content: [fileBlock, { type: "text", text: `File name: ${name}` }] }],
  });
  return { booking: refusalOrParsed(response) };
}

async function chat(body) {
  const messages = Array.isArray(body.messages) ? body.messages.slice(-40) : [];
  const valid = messages.length > 0 && messages.every(
    (m) => (m.role === "user" || m.role === "assistant") && typeof m.content === "string" && m.content.length <= 8000,
  );
  if (!valid || messages[0].role !== "user") throw new HttpError(400, "messages must be user/assistant text, starting with user");
  const response = await client.beta.messages.create({
    model: MODEL,
    max_tokens: 16000,
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    system: `${CHAT_SYSTEM}\n\n${JSON.stringify(body.trips ?? [])}`,
    output_config: { effort: "low" },
    messages,
  });
  if (response.stop_reason === "refusal") throw new HttpError(422, "The AI declined this request.");
  const reply = response.content.filter((b) => b.type === "text").map((b) => b.text).join("\n");
  return { reply };
}

async function handle(request, route) {
  if (request.method === "OPTIONS") return { status: 204, headers: CORS };
  if (Number(request.headers.get("Content-Length") || 0) > MAX_BODY_BYTES) return json({ error: "File is too large" }, 413);
  if (!(await googleUser(request))) return json({ error: "Please sign in again." }, 401);

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "Body must be JSON" }, 400);
  }

  try {
    return json(await route(body));
  } catch (error) {
    if (error instanceof HttpError) return json({ error: error.message }, error.status);
    if (error instanceof Anthropic.RateLimitError) return json({ error: "The AI is busy. Try again in a minute." }, 429);
    if (error instanceof Anthropic.APIError) return json({ error: `AI error ${error.status}: ${error.message}` }, 502);
    throw error;
  }
}

for (const [name, route] of Object.entries({ plan, extract, chat })) {
  app.http(name, {
    methods: ["POST", "OPTIONS"],
    authLevel: "anonymous",
    route: name,
    handler: (request) => handle(request, route),
  });
}
