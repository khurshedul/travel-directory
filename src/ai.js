import { accessToken } from "./google.js";

const AI_URL = import.meta.env.VITE_AI_URL;

export async function callAi(path, body) {
  if (!AI_URL) throw new Error("AI is not set up yet.");
  const res = await fetch(`${AI_URL}/${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${await accessToken()}` },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `AI request failed (${res.status})`);
  return data;
}
