import { SocialLogin } from "@capgo/capacitor-social-login";

const WEB_CLIENT_ID = import.meta.env.VITE_GOOGLE_WEB_CLIENT_ID;
const SCOPES = [
  "https://www.googleapis.com/auth/drive.file",
  "https://www.googleapis.com/auth/calendar.events",
];
const FOLDER_NAME = "Travel Directory";
const SESSION_KEY = "td-session";
const DRIVE = "https://www.googleapis.com/drive/v3/files";
const UPLOAD = "https://www.googleapis.com/upload/drive/v3/files";
const EVENTS = "https://www.googleapis.com/calendar/v3/calendars/primary/events";
const DAY = 24 * 60 * 60 * 1000;

let session = JSON.parse(localStorage.getItem(SESSION_KEY) || "null");
let folderPromise = null;
let refreshPromise = null;
let jsonFileIds = {};

export class AuthError extends Error {
  constructor() {
    super("Please sign in again.");
    this.name = "AuthError";
  }
}

export async function initAuth() {
  await SocialLogin.initialize({ google: { webClientId: WEB_CLIENT_ID } });
}

export function currentUser() {
  return session?.profile ?? null;
}

export async function accessToken() {
  if (!session) throw new AuthError();
  if (session.expiresAt > Date.now()) return session.token;
  refreshPromise ??= refreshToken().finally(() => {
    refreshPromise = null;
  });
  return refreshPromise;
}

async function refreshToken() {
  try {
    await SocialLogin.refresh({ provider: "google", options: { scopes: SCOPES } });
    const { accessToken: token } = await SocialLogin.getAuthorizationCode({ provider: "google" });
    if (!token) throw new Error("No access token");
    saveSession(token, session.profile);
    return token;
  } catch {
    forgetSession();
    throw new AuthError();
  }
}

function saveSession(token, profile) {
  session = { token, expiresAt: Date.now() + 55 * 60 * 1000, profile };
  localStorage.setItem(SESSION_KEY, JSON.stringify(session));
}

export async function signIn() {
  const { result } = await SocialLogin.login({ provider: "google", options: { scopes: SCOPES } });
  if (!result.accessToken?.token) throw new Error("Google did not give access to Drive and Calendar.");
  saveSession(result.accessToken.token, { name: result.profile.name, email: result.profile.email });
}

export async function signOut() {
  forgetSession();
  await SocialLogin.logout({ provider: "google" }).catch(() => {});
}

function forgetSession() {
  session = null;
  folderPromise = null;
  jsonFileIds = {};
  localStorage.removeItem(SESSION_KEY);
}

async function gfetch(url, options = {}, retried = false) {
  const res = await fetch(url, {
    ...options,
    headers: { Authorization: `Bearer ${await accessToken()}`, ...options.headers },
  });
  if (res.status === 401) {
    if (retried || !session) {
      forgetSession();
      throw new AuthError();
    }
    session.expiresAt = 0;
    return gfetch(url, options, true);
  }
  if (!res.ok) throw new Error(`Google error ${res.status}: ${await res.text()}`);
  return res;
}

async function findFile(query) {
  const params = new URLSearchParams({ q: `${query} and trashed=false`, fields: "files(id)", spaces: "drive" });
  const { files } = await (await gfetch(`${DRIVE}?${params}`)).json();
  return files[0]?.id ?? null;
}

function multipart(metadata, data, mimeType) {
  const boundary = `td${Date.now()}`;
  const body = new Blob([
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n`,
    `--${boundary}\r\nContent-Type: ${mimeType}\r\n\r\n`,
    data,
    `\r\n--${boundary}--`,
  ]);
  return { body, headers: { "Content-Type": `multipart/related; boundary=${boundary}` } };
}

async function findOrCreateFolder() {
  const found = await findFile(`name='${FOLDER_NAME}' and mimeType='application/vnd.google-apps.folder'`);
  if (found) return found;
  const res = await gfetch(DRIVE, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: FOLDER_NAME, mimeType: "application/vnd.google-apps.folder" }),
  });
  return (await res.json()).id;
}

function ensureFolder() {
  folderPromise ??= findOrCreateFolder().catch((error) => {
    folderPromise = null;
    throw error;
  });
  return folderPromise;
}

export async function loadJson(name) {
  const folder = await ensureFolder();
  jsonFileIds[name] = await findFile(`name='${name}' and '${folder}' in parents`);
  if (!jsonFileIds[name]) return [];
  return (await gfetch(`${DRIVE}/${jsonFileIds[name]}?alt=media`)).json();
}

export async function saveJson(name, value) {
  const data = JSON.stringify(value);
  if (jsonFileIds[name]) {
    await gfetch(`${UPLOAD}/${jsonFileIds[name]}?uploadType=media`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: data,
    });
    return;
  }
  const folder = await ensureFolder();
  const { body, headers } = multipart({ name, parents: [folder] }, data, "application/json");
  const res = await gfetch(`${UPLOAD}?uploadType=multipart&fields=id`, { method: "POST", headers, body });
  jsonFileIds[name] = (await res.json()).id;
}

export async function uploadFile(file) {
  const folder = await ensureFolder();
  const mimeType = file.type || "application/octet-stream";
  const { body, headers } = multipart({ name: file.name, parents: [folder] }, file, mimeType);
  const res = await gfetch(`${UPLOAD}?uploadType=multipart&fields=id,name,mimeType,webViewLink`, {
    method: "POST",
    headers,
    body,
  });
  return res.json();
}

export async function trashFile(fileId) {
  await gfetch(`${DRIVE}/${fileId}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ trashed: true }),
  });
}

export async function downloadBase64(fileId) {
  const blob = await (await gfetch(`${DRIVE}/${fileId}?alt=media`)).blob();
  const dataUrl = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
  return dataUrl.slice(dataUrl.indexOf(",") + 1);
}

export function addDays(date, days) {
  return new Date(new Date(`${date}T00:00:00Z`).getTime() + days * DAY).toISOString().slice(0, 10);
}

async function createEvent(event) {
  const res = await gfetch(EVENTS, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(event),
  });
  return (await res.json()).id;
}

function tripEvent(day, item, timeZone) {
  const event = { summary: item.title, location: item.place, description: item.notes };
  if (/^\d{2}:\d{2}$/.test(item.time)) {
    const start = `${day.date}T${item.time}:00`;
    const end = new Date(new Date(`${start}Z`).getTime() + 60 * 60 * 1000).toISOString().slice(0, 19);
    event.start = { dateTime: start, timeZone };
    event.end = { dateTime: end, timeZone };
  } else {
    event.start = { date: day.date };
    event.end = { date: addDays(day.date, 1) };
  }
  return event;
}

export async function addToCalendar(trip) {
  const timeZone = trip.timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone;
  const pending = trip.days.flatMap((day) => day.items.filter((item) => !item.calendarEventId).map((item) => ({ day, item })));
  const failures = [];
  for (let i = 0; i < pending.length; i += 5) {
    const batch = pending.slice(i, i + 5).map(async ({ day, item }) => {
      item.calendarEventId = await createEvent(tripEvent(day, item, timeZone));
    });
    for (const result of await Promise.allSettled(batch)) {
      if (result.status === "rejected") failures.push(result.reason);
    }
  }
  if (failures.length) throw failures[0];
}

export async function addExpiryReminder(doc, today) {
  const remindOn = [addDays(doc.expiryDate, -30), today].sort().pop();
  return createEvent({
    summary: `${doc.title} expires on ${doc.expiryDate}`,
    description: "Reminder from Travel Directory.",
    start: { date: remindOn },
    end: { date: addDays(remindOn, 1) },
  });
}
