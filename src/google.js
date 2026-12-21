import { SocialLogin } from "@capgo/capacitor-social-login";

const WEB_CLIENT_ID = import.meta.env.VITE_GOOGLE_WEB_CLIENT_ID;
const SCOPES = [
  "https://www.googleapis.com/auth/drive.file",
  "https://www.googleapis.com/auth/calendar.events",
];
const FOLDER_NAME = "Travel Directory";
const TRIPS_FILE = "trips.json";
const SESSION_KEY = "td-session";
const DRIVE = "https://www.googleapis.com/drive/v3/files";
const UPLOAD = "https://www.googleapis.com/upload/drive/v3/files";

let session = JSON.parse(localStorage.getItem(SESSION_KEY) || "null");
let folderId = null;
let tripsFileId = null;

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
  return session && session.expiresAt > Date.now() ? session.profile : null;
}

export function accessToken() {
  if (!currentUser()) throw new AuthError();
  return session.token;
}

export async function signIn() {
  const { result } = await SocialLogin.login({ provider: "google", options: { scopes: SCOPES } });
  if (!result.accessToken?.token) throw new Error("Google did not give access to Drive and Calendar.");
  session = {
    token: result.accessToken.token,
    expiresAt: Date.now() + 55 * 60 * 1000,
    profile: { name: result.profile.name, email: result.profile.email },
  };
  localStorage.setItem(SESSION_KEY, JSON.stringify(session));
}

export async function signOut() {
  forgetSession();
  await SocialLogin.logout({ provider: "google" }).catch(() => {});
}

function forgetSession() {
  session = null;
  folderId = null;
  tripsFileId = null;
  localStorage.removeItem(SESSION_KEY);
}

async function gfetch(url, options = {}) {
  const res = await fetch(url, {
    ...options,
    headers: { Authorization: `Bearer ${accessToken()}`, ...options.headers },
  });
  if (res.status === 401) {
    forgetSession();
    throw new AuthError();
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

async function ensureFolder() {
  if (folderId) return folderId;
  folderId = await findFile(`name='${FOLDER_NAME}' and mimeType='application/vnd.google-apps.folder'`);
  if (!folderId) {
    const res = await gfetch(DRIVE, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: FOLDER_NAME, mimeType: "application/vnd.google-apps.folder" }),
    });
    folderId = (await res.json()).id;
  }
  return folderId;
}

export async function loadTrips() {
  const folder = await ensureFolder();
  tripsFileId = await findFile(`name='${TRIPS_FILE}' and '${folder}' in parents`);
  if (!tripsFileId) return [];
  return (await gfetch(`${DRIVE}/${tripsFileId}?alt=media`)).json();
}

export async function saveTrips(trips) {
  const data = JSON.stringify(trips);
  if (tripsFileId) {
    await gfetch(`${UPLOAD}/${tripsFileId}?uploadType=media`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: data,
    });
    return;
  }
  const folder = await ensureFolder();
  const { body, headers } = multipart({ name: TRIPS_FILE, parents: [folder] }, data, "application/json");
  const res = await gfetch(`${UPLOAD}?uploadType=multipart&fields=id`, { method: "POST", headers, body });
  tripsFileId = (await res.json()).id;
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

function shiftIso(iso, ms, length) {
  return new Date(new Date(`${iso}Z`).getTime() + ms).toISOString().slice(0, length);
}

export async function addToCalendar(trip, onAdded) {
  const timeZone = trip.timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone;
  for (const day of trip.days) {
    for (const item of day.items) {
      if (item.calendarEventId) continue;
      const event = { summary: item.title, location: item.place, description: item.notes };
      if (/^\d{2}:\d{2}$/.test(item.time)) {
        const start = `${day.date}T${item.time}:00`;
        event.start = { dateTime: start, timeZone };
        event.end = { dateTime: shiftIso(start, 60 * 60 * 1000, 19), timeZone };
      } else {
        event.start = { date: day.date };
        event.end = { date: shiftIso(`${day.date}T00:00:00`, 24 * 60 * 60 * 1000, 10) };
      }
      const res = await gfetch("https://www.googleapis.com/calendar/v3/calendars/primary/events", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(event),
      });
      item.calendarEventId = (await res.json()).id;
      await onAdded();
    }
  }
}
