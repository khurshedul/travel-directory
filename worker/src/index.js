const TEXT_MODEL = "@cf/openai/gpt-oss-120b";
const VISION_MODEL = "@cf/meta/llama-4-scout-17b-16e-instruct";
const ORIGINS = ["https://localhost", "http://localhost:5173"];
const BANGLA = /[\u0980-\u09FF]/;
const IMAGE_TYPES = ["image/jpeg", "image/png", "image/gif", "image/webp"];

const str = { type: "string" };
const num = { type: ["number", "null"] };

const DOC_SCHEMA = {
  type: "object",
  properties: {
    category: { type: "string", enum: ["passport", "visa", "nid", "ticket", "hotel", "other"] },
    title: str,
    number: str,
    holder: str,
    expiryDate: str,
    travelDate: str,
    travelTime: str,
    place: str,
    lat: num,
    lng: num,
    notes: str,
  },
  required: ["category", "title", "number", "holder", "expiryDate", "travelDate", "travelTime", "place", "lat", "lng", "notes"],
};

const PLAN_SYSTEM = `You are a travel planner. Build a practical day-by-day itinerary from the traveler's request.
Dates are YYYY-MM-DD. If the traveler gives no dates, start on the day after the date they give as today.
Times are local 24-hour HH:MM, or an empty string for flexible items.
Give each item the real place name with its approximate latitude and longitude, or null for both when it has no fixed place.
timeZone is the IANA time zone of the destination.
Plan 3 to 6 items for each day, with real places. Cover the destination's must-see and most popular places, the ones travelers post and share online most, including famous nearby islands and day trips, as far as the days allow. Keep every place on the date the traveler gives for it.
Keep the summary to two or three sentences. Write in the language the traveler used.
Reply with only JSON in this shape, and no other text:
${JSON.stringify({
  title: "Sylhet tea gardens and hills",
  destination: "Sylhet, Bangladesh",
  startDate: "2027-01-10",
  endDate: "2027-01-11",
  timeZone: "Asia/Dhaka",
  summary: "Two or three sentences.",
  days: [{ date: "2027-01-10", items: [{ time: "09:00", title: "Boat ride", place: "Ratargul Swamp Forest", lat: 25.0, lng: 91.96, notes: "" }] }],
})}`;

const EXTRACT_SYSTEM = `You read travel documents: passports, visas, national ID cards (NID), tickets, hotel bookings and receipts.
category is one of: passport, visa, nid, ticket, hotel, other. title is a short name such as "Passport - Rahim" or "Dhaka to Cox's Bazar flight".
number is the document, ticket or booking number. holder is the person's name on it.
expiryDate is when a passport, visa or ID stops being valid. travelDate and travelTime are for a ticket's departure or a hotel's check-in.
Dates are YYYY-MM-DD and times are 24-hour HH:MM; use an empty string for anything the document does not show.
For tickets and hotels, give the departure place or hotel with its approximate latitude and longitude, or null for both.
Put anything else useful (seat, room, visa type, entries allowed) in notes.
Reply with only one JSON object with exactly these keys, and no other text: category, title, number, holder, expiryDate, travelDate, travelTime, place, lat, lng, notes.`;

const CHAT_SYSTEM = `You help a traveler with questions about their own trips and travel documents. Both are below as JSON.
Answer briefly, in plain text without Markdown, in the language they write in. If the answer is not in their data, say so, then give general advice.`;

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function replyText(result) {
  return result.response ?? result.choices?.[0]?.message?.content ?? "";
}

function readJson(response) {
  if (typeof response === "object" && response) return response;
  const text = String(response ?? "");
  try {
    return JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
  } catch {
    throw new HttpError(502, "The AI reply could not be read. Please try again.");
  }
}

async function plan(body, env) {
  if (typeof body.request !== "string" || !body.request.trim()) throw new HttpError(400, "request is required");
  let text = `Today is ${body.today}.\n\nTraveler's request:\n${body.request}`;
  if (body.startDate) text += `\n\nThe journey starts on ${body.startDate}; day 1 is that date. Keep every place on the date given for it.`;
  if (BANGLA.test(`${body.request} ${body.feedback ?? ""}`)) {
    text += "\n\nThe traveler writes in Bangla: write the title, summary, item titles and notes in Bangla.";
  }
  if (body.previousPlan && body.feedback) {
    text += `\n\nCurrent plan:\n${JSON.stringify(body.previousPlan)}\n\nChange the plan like this:\n${body.feedback}`;
  }
  const messages = [
    { role: "system", content: PLAN_SYSTEM },
    { role: "user", content: text },
  ];
  const result = await env.AI.run(TEXT_MODEL, { messages, max_tokens: 8000, reasoning_effort: "low" });
  return { plan: readJson(replyText(result)) };
}

async function extract(body, env) {
  const { name, mimeType, data } = body;
  if (typeof data !== "string" || !data) throw new HttpError(400, "data is required");
  let content;
  let model = TEXT_MODEL;
  if (mimeType === "application/pdf") {
    const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
    const [converted] = await env.AI.toMarkdown([{ name, blob: new Blob([bytes], { type: mimeType }) }]);
    if (converted.format === "error" || !converted.data?.trim()) throw new HttpError(422, "No text could be read from this PDF.");
    content = `File name: ${name}\n\n${converted.data.slice(0, 30000)}`;
  } else if (IMAGE_TYPES.includes(mimeType)) {
    model = VISION_MODEL;
    content = [
      { type: "image_url", image_url: { url: `data:${mimeType};base64,${data}` } },
      { type: "text", text: `File name: ${name}` },
    ];
  } else {
    throw new HttpError(415, "Only PDF, JPEG, PNG, GIF and WebP files can be read.");
  }
  const messages = [
    { role: "system", content: EXTRACT_SYSTEM },
    { role: "user", content },
  ];
  const options = { messages, max_tokens: 3000 };
  if (model === VISION_MODEL) options.response_format = { type: "json_schema", json_schema: DOC_SCHEMA };
  else options.reasoning_effort = "low";
  const doc = readJson(replyText(await env.AI.run(model, options)));
  for (const key of ["title", "number", "holder", "expiryDate", "travelDate", "travelTime", "place", "notes"]) doc[key] = String(doc[key] ?? "");
  doc.category = String(doc.category).toLowerCase();
  if (!DOC_SCHEMA.properties.category.enum.includes(doc.category)) doc.category = "other";
  return { doc };
}

async function chat(body, env) {
  const messages = Array.isArray(body.messages) ? body.messages.slice(-40) : [];
  const valid = messages.length > 0 && messages.every(
    (m) => (m.role === "user" || m.role === "assistant") && typeof m.content === "string" && m.content.length <= 8000,
  );
  if (!valid || messages[0].role !== "user") throw new HttpError(400, "messages must be user/assistant text, starting with user");
  const system = `${CHAT_SYSTEM}\n\n${JSON.stringify({ trips: body.trips ?? [], documents: body.docs ?? [] })}`;
  const result = await env.AI.run(TEXT_MODEL, { messages: [{ role: "system", content: system }, ...messages], max_tokens: 3000, reasoning_effort: "low" });
  return { reply: replyText(result) };
}

async function googleUser(request, env) {
  const token = (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  if (!token) return null;
  const res = await fetch(`https://oauth2.googleapis.com/tokeninfo?access_token=${encodeURIComponent(token)}`);
  if (!res.ok) return null;
  const info = await res.json();
  const allowed = (env.GOOGLE_CLIENT_IDS || "").split(",").map((s) => s.trim()).filter(Boolean);
  return allowed.includes(info.azp) || allowed.includes(info.aud) ? info : null;
}

function cors(request) {
  const origin = request.headers.get("Origin");
  if (!ORIGINS.includes(origin)) return {};
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

const ROUTES = { "/api/plan": plan, "/api/extract": extract, "/api/chat": chat };

export default {
  async fetch(request, env) {
    const headers = cors(request);
    const reply = (body, status = 200) => Response.json(body, { status, headers });
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers });

    const route = ROUTES[new URL(request.url).pathname];
    if (!route) return reply({ error: "Not found" }, 404);
    if (request.method !== "POST") return reply({ error: "Use POST" }, 405);
    if (!(await googleUser(request, env))) return reply({ error: "Please sign in again." }, 401);

    let body;
    try {
      body = await request.json();
    } catch {
      return reply({ error: "Body must be JSON" }, 400);
    }

    try {
      return reply(await route(body, env));
    } catch (error) {
      if (error instanceof HttpError) return reply({ error: error.message }, error.status);
      const message = String(error?.message || error);
      if (/neuron|daily|limit|429/i.test(message)) return reply({ error: "Today's free AI limit is used up. Try again tomorrow." }, 429);
      return reply({ error: `AI error: ${message}` }, 502);
    }
  },
};
