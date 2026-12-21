import { app } from "@azure/functions";
import { AzureOpenAI, APIError, RateLimitError } from "openai";
import { z } from "zod";
import { zodResponseFormat } from "openai/helpers/zod";

const DEPLOYMENT = "gpt-4.1-mini";
const MAX_BODY_BYTES = 20 * 1024 * 1024;
let client;

function ai() {
  client ??= new AzureOpenAI({ apiVersion: "2025-04-01-preview", deployment: DEPLOYMENT });
  return client;
}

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

const Doc = z.object({
  category: z.enum(["passport", "visa", "nid", "ticket", "hotel", "other"]),
  title: z.string(),
  number: z.string(),
  holder: z.string(),
  expiryDate: z.string(),
  travelDate: z.string(),
  travelTime: z.string(),
  place: z.string(),
  lat: z.number().nullable(),
  lng: z.number().nullable(),
  notes: z.string(),
});

const PLAN_SYSTEM = `You are a travel planner. Build a practical day-by-day itinerary from the traveler's request.
Dates are YYYY-MM-DD. If the traveler gives no dates, start on the day after the date they give as today.
Times are local 24-hour HH:MM, or an empty string for flexible items.
Give each item the real place name with its approximate latitude and longitude, or null for both when it has no fixed place.
timeZone is the IANA time zone of the destination.
Keep the summary to two or three sentences. Write in the language the traveler used.`;

const EXTRACT_SYSTEM = `You read travel documents: passports, visas, national ID cards (NID), tickets, hotel bookings and receipts.
category is the kind of document. title is a short name such as "Passport - Rahim" or "Dhaka to Cox's Bazar flight".
number is the document, ticket or booking number. holder is the person's name on it.
expiryDate is when a passport, visa or ID stops being valid. travelDate and travelTime are for a ticket's departure or a hotel's check-in.
Dates are YYYY-MM-DD and times are 24-hour HH:MM; use an empty string for anything the document does not show.
For tickets and hotels, give the departure place or hotel with its approximate latitude and longitude, or null for both.
Put anything else useful (seat, room, visa type, entries allowed) in notes.`;

const CHAT_SYSTEM = `You help a traveler with questions about their own trips and travel documents. Both are below as JSON.
Answer briefly, in the language they write in. If the answer is not in their data, say so, then give general advice.`;

function json(body, status = 200) {
  return { status, jsonBody: body };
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

function refusalOrParsed(completion) {
  const message = completion.choices[0].message;
  if (message.refusal) throw new HttpError(422, "The AI declined this request.");
  if (!message.parsed) throw new HttpError(502, "The AI reply could not be read. Please try again.");
  return message.parsed;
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
  if (body.startDate) text += `\n\nThe journey starts on ${body.startDate}; day 1 is that date. Keep every place on the date given for it.`;
  if (body.previousPlan && body.feedback) {
    text += `\n\nCurrent plan:\n${JSON.stringify(body.previousPlan)}\n\nChange the plan like this:\n${body.feedback}`;
  }
  const completion = await ai().chat.completions.parse({
    model: DEPLOYMENT,
    response_format: zodResponseFormat(Plan, "plan"),
    messages: [
      { role: "system", content: PLAN_SYSTEM },
      { role: "user", content: text },
    ],
  });
  return { plan: refusalOrParsed(completion) };
}

async function extract(body) {
  const { name, mimeType, data } = body;
  if (typeof data !== "string" || !data) throw new HttpError(400, "data is required");
  let filePart;
  if (mimeType === "application/pdf") {
    filePart = { type: "file", file: { filename: name, file_data: `data:application/pdf;base64,${data}` } };
  } else if (["image/jpeg", "image/png", "image/gif", "image/webp"].includes(mimeType)) {
    filePart = { type: "image_url", image_url: { url: `data:${mimeType};base64,${data}` } };
  } else {
    throw new HttpError(415, "Only PDF, JPEG, PNG, GIF and WebP files can be read.");
  }
  const completion = await ai().chat.completions.parse({
    model: DEPLOYMENT,
    response_format: zodResponseFormat(Doc, "document"),
    messages: [
      { role: "system", content: EXTRACT_SYSTEM },
      { role: "user", content: [filePart, { type: "text", text: `File name: ${name}` }] },
    ],
  });
  return { doc: refusalOrParsed(completion) };
}

async function chat(body) {
  const messages = Array.isArray(body.messages) ? body.messages.slice(-40) : [];
  const valid = messages.length > 0 && messages.every(
    (m) => (m.role === "user" || m.role === "assistant") && typeof m.content === "string" && m.content.length <= 8000,
  );
  if (!valid || messages[0].role !== "user") throw new HttpError(400, "messages must be user/assistant text, starting with user");
  const completion = await ai().chat.completions.create({
    model: DEPLOYMENT,
    messages: [{ role: "system", content: `${CHAT_SYSTEM}\n\n${JSON.stringify({ trips: body.trips ?? [], documents: body.docs ?? [] })}` }, ...messages],
  });
  const message = completion.choices[0].message;
  if (message.refusal) throw new HttpError(422, "The AI declined this request.");
  return { reply: message.content ?? "" };
}

async function handle(request, route) {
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
    if (error instanceof RateLimitError) return json({ error: "The AI is busy. Try again in a minute." }, 429);
    if (error instanceof APIError) return json({ error: `AI error ${error.status}: ${error.message}` }, 502);
    throw error;
  }
}

for (const [name, route] of Object.entries({ plan, extract, chat })) {
  app.http(name, {
    methods: ["POST"],
    authLevel: "anonymous",
    route: name,
    handler: (request) => handle(request, route),
  });
}
