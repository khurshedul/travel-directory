import "@fontsource-variable/bricolage-grotesque";
import "leaflet/dist/leaflet.css";
import "./style.css";
import L from "leaflet";
import {
  initAuth, signIn, signOut, currentUser,
  loadJson, saveJson, uploadFile, trashFile, downloadBase64,
  addToCalendar, addExpiryReminder, addDays,
} from "./google.js";
import { callAi } from "./ai.js";

const TRIPS = "trips.json";
const DOCS = "docs.json";
const CATEGORIES = { passport: "Passport", visa: "Visa", nid: "NID", ticket: "Ticket", hotel: "Hotel", other: "Other" };
const TITLES = { docs: "Documents", trips: "Trips", newtrip: "New trip", plan: "Plan with AI", trip: "Trip", chat: "Ask AI" };
const NAV = [["docs", "Documents", "doc"], ["trips", "Trips", "route"], ["chat", "Ask AI", "chat"]];

const ICON = {
  menu: '<path d="M4 7h16M4 12h16M4 17h16"/>',
  doc: '<rect x="5" y="3" width="14" height="18" rx="2"/><circle cx="12" cy="10" r="3"/><path d="M9 17h6"/>',
  route: '<circle cx="6" cy="18" r="2"/><circle cx="18" cy="6" r="2"/><path d="M8 18h7a3 3 0 0 0 0-6H9a3 3 0 0 1 0-6h7"/>',
  chat: '<path d="M5 5h14v10H9l-4 4z"/>',
  out: '<path d="M14 4h5v16h-5M10 8l-4 4 4 4M6 12h10"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  close: '<path d="M6 6l12 12M18 6L6 18"/>',
};

const app = document.getElementById("app");
const state = {
  view: "signin", trips: [], docs: [], category: "all", editing: null, adding: false,
  form: null, draft: null, tripId: null, chat: [],
};
let map = null;
let markers = new Map();

function icon(name) {
  return `<svg class="icon" viewBox="0 0 24 24" aria-hidden="true">${ICON[name]}</svg>`;
}

function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

function today() {
  return new Date().toLocaleDateString("en-CA");
}

function fmtDate(date, withYear = true) {
  if (!date) return "";
  return new Date(`${date}T00:00:00`).toLocaleDateString("en-GB", { day: "numeric", month: "short", ...(withYear && { year: "numeric" }) });
}

function daysUntil(date) {
  return Math.round((new Date(`${date}T00:00:00`) - new Date(`${today()}T00:00:00`)) / 86400000);
}

function value(id) {
  return document.getElementById(id)?.value.trim() ?? "";
}

function toast(message) {
  const el = document.getElementById("toast");
  el.textContent = message;
  el.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (el.hidden = true), 5000);
}

async function run(label, work) {
  const busy = document.getElementById("busy");
  busy.querySelector("p").textContent = label;
  busy.hidden = false;
  try {
    await work();
  } catch (error) {
    if (error.name === "AuthError") state.view = "signin";
    toast(error.message);
  } finally {
    busy.hidden = true;
    render();
  }
}

function go(view) {
  state.view = view;
  render();
  window.scrollTo(0, 0);
}

function currentTrip() {
  return state.trips.find((t) => t.id === state.tripId);
}

function findDoc(id) {
  return state.docs.find((d) => d.id === id);
}

function mapsLink(place) {
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(place)}`;
}

async function geocode(place) {
  try {
    const res = await fetch(`https://nominatim.openstreetmap.org/search?format=json&limit=1&q=${encodeURIComponent(place)}`);
    const [hit] = await res.json();
    return hit ? { lat: Number(hit.lat), lng: Number(hit.lon) } : { lat: null, lng: null };
  } catch {
    return { lat: null, lng: null };
  }
}

function addItemToTrip(trip, date, item) {
  let day = trip.days.find((d) => d.date === date);
  if (!day) {
    day = { date: date || trip.startDate, items: [] };
    trip.days.push(day);
    trip.days.sort((a, b) => a.date.localeCompare(b.date));
  }
  day.items.push(item);
  day.items.sort((a, b) => (a.time || "99").localeCompare(b.time || "99"));
}

function shell(content, fab = "") {
  const user = currentUser();
  const nav = NAV.map(([view, label, ic]) =>
    `<button class="nav-item ${state.view === view ? "active" : ""}" data-action="${view}">${icon(ic)}${label}</button>`).join("");
  return `
    <header class="appbar">
      <button class="icon-btn" data-action="menu" aria-label="Open menu">${icon("menu")}</button>
      <h1>${TITLES[state.view]}</h1>
    </header>
    <div class="scrim" data-action="closemenu" hidden></div>
    <nav class="drawer" aria-label="Main menu" inert>
      <div class="drawer-head">
        <div class="crest">TD</div>
        <b>Travel Directory</b>
        <span>${esc(user.name)}</span>
        <small>${esc(user.email)}</small>
      </div>
      ${nav}
      <hr />
      <button class="nav-item" data-action="signout">${icon("out")}Sign out</button>
    </nav>
    <main>${content}</main>
    <footer class="credit">Developed by Khurshedul Barid</footer>
    ${fab}`;
}

function signinView() {
  return `
    <main class="welcome">
      <div class="crest big">TD</div>
      <h1>Travel Directory</h1>
      <p>Your passport, visa, NID and tickets in one place. Get reminded before they expire, and plan trips with or without AI.</p>
      <button class="primary wide" data-action="signin">Sign in with Google</button>
      <p class="credit">Developed by Khurshedul Barid</p>
    </main>`;
}

function stubSide(doc) {
  if (doc.expiryDate) {
    const days = daysUntil(doc.expiryDate);
    const tone = days < 0 ? "bad" : days <= 90 ? "warn" : "ok";
    if (days < 0) return `<div class="stub-side ${tone}"><strong>Expired</strong><span>${fmtDate(doc.expiryDate)}</span></div>`;
    return `<div class="stub-side ${tone}"><strong>${days}</strong><span>days left</span></div>`;
  }
  if (doc.travelDate) return `<div class="stub-side"><strong>${fmtDate(doc.travelDate, false)}</strong><span>${esc(doc.travelTime) || "travel"}</span></div>`;
  return `<div class="stub-side muted-side"><span>No date</span></div>`;
}

function categoryOptions(selected) {
  return Object.entries(CATEGORIES).map(([key, label]) => `<option value="${key}" ${key === selected ? "selected" : ""}>${label}</option>`).join("");
}

function docEditHtml(doc) {
  return `
    <section class="sheet">
      <h2>Edit document</h2>
      <label>Title<input id="edit-title" value="${esc(doc.title)}" /></label>
      <label>Category<select id="edit-category">${categoryOptions(doc.category)}</select></label>
      <label>Number<input id="edit-number" value="${esc(doc.number)}" /></label>
      <label>Expiry date<input type="date" id="edit-expiry" value="${esc(doc.expiryDate)}" /></label>
      <div class="row">
        <button class="primary" data-action="savedoc" data-id="${esc(doc.id)}">Save</button>
        <button class="text" data-action="canceledit">Cancel</button>
      </div>
    </section>`;
}

function docCardHtml(doc) {
  if (state.editing === doc.id) return docEditHtml(doc);
  const search = [doc.title, doc.number, doc.holder, doc.place, doc.name, CATEGORIES[doc.category]].join(" ").toLowerCase();
  const canRemind = doc.expiryDate && !doc.reminderEventId && doc.expiryDate >= today();
  const canAddToTrip = (doc.category === "ticket" || doc.category === "hotel") && doc.travelDate && state.trips.length > 0;
  const trip = state.trips.find((t) => t.id === doc.tripId);
  return `
    <article class="stub" data-search="${esc(search)}">
      <div class="stub-body">
        <div class="stub-main">
          <span class="stub-cat">${CATEGORIES[doc.category] || "Other"}</span>
          <h3>${esc(doc.title)}</h3>
          ${doc.number ? `<p class="code">${esc(doc.number)}</p>` : ""}
          ${doc.holder ? `<p>${esc(doc.holder)}</p>` : ""}
          ${doc.place ? `<p class="muted">${esc(doc.place)}</p>` : ""}
          ${doc.expiryDate ? `<p class="muted">Valid until ${fmtDate(doc.expiryDate)}</p>` : ""}
          ${doc.reminderEventId ? `<p class="note">Reminder set in Google Calendar</p>` : ""}
          ${trip ? `<p class="note">Added to ${esc(trip.title)}</p>` : ""}
        </div>
        ${stubSide(doc)}
      </div>
      <div class="stub-actions">
        <a class="text" href="${esc(doc.webViewLink)}" target="_blank" rel="noopener">Open</a>
        <button class="text" data-action="readdoc" data-id="${esc(doc.id)}">Read with AI</button>
        ${canRemind ? `<button class="text" data-action="remind" data-id="${esc(doc.id)}">Remind me</button>` : ""}
        <button class="text" data-action="editdoc" data-id="${esc(doc.id)}">Edit</button>
        <button class="text danger" data-action="deletedoc" data-id="${esc(doc.id)}">Delete</button>
      </div>
      ${canAddToTrip && !trip ? `
        <div class="row stub-trip">
          <select id="trip-for-${esc(doc.id)}" aria-label="Trip">${state.trips.map((t) => `<option value="${esc(t.id)}">${esc(t.title)}</option>`).join("")}</select>
          <button data-action="addtotrip" data-id="${esc(doc.id)}">Add to trip</button>
        </div>` : ""}
    </article>`;
}

function addDocHtml() {
  return `
    <section class="sheet">
      <h2>Add a document</h2>
      <label>Photo or PDF<input type="file" id="doc-file" accept="image/*,application/pdf" /></label>
      <label>Category<select id="doc-category">${categoryOptions("passport")}</select></label>
      <label>Title<input id="doc-title" placeholder="My passport" /></label>
      <label>Expiry date<input type="date" id="doc-expiry" /></label>
      <p class="muted">Leave title and expiry empty if you like. Read with AI can fill them in later.</p>
      <div class="row">
        <button class="primary" data-action="adddoc">Upload to Google Drive</button>
        <button class="text" data-action="closeadd">Cancel</button>
      </div>
    </section>`;
}

function docsView() {
  const chips = [["all", "All"], ...Object.entries(CATEGORIES)].map(([key, label]) =>
    `<button class="chip ${state.category === key ? "active" : ""}" data-action="filter" data-cat="${key}">${label}</button>`).join("");
  const docs = state.docs.filter((d) => state.category === "all" || d.category === state.category);
  const empty = state.docs.length
    ? `<p class="empty">Nothing in this category.</p>`
    : `<div class="empty"><p>Add your passport, visa, NID or a ticket to keep it here.</p><button class="primary" data-action="openadd">Add a document</button></div>`;
  return shell(`
    ${state.adding ? addDocHtml() : ""}
    <input id="doc-search" type="search" placeholder="Search by name, number or place" aria-label="Search documents" />
    <div class="chips">${chips}</div>
    ${docs.map(docCardHtml).join("") || empty}`,
    state.adding ? "" : `<button class="fab" data-action="openadd" aria-label="Add a document">${icon("plus")}</button>`);
}

function tripsView() {
  const trips = state.trips.map((t) => {
    const days = t.days.length;
    return `
      <button class="stub trip" data-action="open" data-id="${esc(t.id)}">
        <div class="stub-body">
          <div class="stub-main">
            <span class="stub-cat">${esc(t.destination) || "Trip"}</span>
            <h3>${esc(t.title)}</h3>
            <p class="muted">${fmtDate(t.startDate)} to ${fmtDate(t.endDate)}</p>
          </div>
          <div class="stub-side"><strong>${days}</strong><span>${days === 1 ? "day" : "days"}</span></div>
        </div>
      </button>`;
  }).join("");
  return shell(`
    ${trips || `<div class="empty"><p>No trips yet. Add the places and dates, then let AI plan it or make it yourself.</p></div>`}`,
    `<button class="fab" data-action="newtrip" aria-label="New trip">${icon("plus")}</button>`);
}

function readForm() {
  const form = state.form;
  if (!form || !document.getElementById("form-end")) return;
  form.legs.forEach((leg, i) => {
    leg.place = value(`leg-place-${i}`);
    leg.date = value(`leg-date-${i}`);
  });
  form.end = value("form-end");
  form.prefs = value("form-prefs");
}

function newTripView() {
  const { legs, end, prefs } = state.form;
  const rows = legs.map((leg, i) => `
    <section class="leg">
      <div class="leg-head">
        <span class="leg-dot" aria-hidden="true"></span>
        <b>${i === 0 ? "First stop" : `Stop ${i + 1}`}</b>
        ${legs.length > 1 ? `<button class="icon-btn small" data-action="removeleg" data-leg="${i}" aria-label="Remove this stop">${icon("close")}</button>` : ""}
      </div>
      <label>Location<input id="leg-place-${i}" value="${esc(leg.place)}" placeholder="${i === 0 ? "Sylhet" : "Cox's Bazar"}" /></label>
      <label>${i === 0 ? "Journey starts" : "Arrive on"}<input type="date" id="leg-date-${i}" value="${esc(leg.date)}" /></label>
      <div class="places">
        <span class="label">Places to visit</span>
        ${leg.stops.map((s, j) => `<span class="place-chip">${esc(s)}<button data-action="removeplace" data-leg="${i}" data-stop="${j}" aria-label="Remove ${esc(s)}">${icon("close")}</button></span>`).join("")}
        <div class="row">
          <input id="leg-stop-${i}" placeholder="${i === 0 ? "Ratargul" : "Inani Beach"}" aria-label="Place to visit" />
          <button data-action="addplace" data-leg="${i}">Add</button>
        </div>
      </div>
    </section>`).join("");
  return shell(`
    <div class="legs">${rows}</div>
    <button class="add-more" data-action="addleg">${icon("plus")}Add more</button>
    <section class="sheet">
      <label>Back home on<input type="date" id="form-end" value="${esc(end)}" /></label>
      <label>What do you like? (for AI)<textarea id="form-prefs" rows="2" placeholder="Tea gardens, local food, not too much walking">${esc(prefs)}</textarea></label>
      <div class="row">
        <button class="primary" data-action="planai">Plan with AI</button>
        <button data-action="createtrip">Create without AI</button>
      </div>
    </section>`);
}

function daysHtml(days, editable) {
  return days.map((day, d) => `
    <section class="day">
      <h3><span>Day ${d + 1}</span> ${fmtDate(day.date)}</h3>
      <ol class="timeline">
        ${day.items.map((item, i) => `
          <li ${editable ? `data-action="focus" data-key="${d}-${i}"` : ""}>
            ${item.time ? `<span class="time">${esc(item.time)}</span>` : ""}
            <div class="grow">
              <b>${esc(item.title)}</b>
              ${item.place && item.place !== item.title ? `<div class="muted">${esc(item.place)}</div>` : ""}
              ${item.notes ? `<div class="notes">${esc(item.notes)}</div>` : ""}
              ${editable && item.place ? `<a href="${mapsLink(item.place)}" target="_blank" rel="noopener">Open in Google Maps</a>` : ""}
            </div>
            ${editable ? `<button class="icon-btn small" data-action="removestop" data-key="${d}-${i}" aria-label="Remove ${esc(item.title)}">${icon("close")}</button>` : ""}
          </li>`).join("") || `<li class="muted free">Free day</li>`}
      </ol>
    </section>`).join("");
}

function planView() {
  const { messages, plan } = state.draft;
  const bubbles = messages.map((m) => `<div class="msg ${m.role}">${esc(m.text)}</div>`).join("");
  return shell(`
    <div class="messages">${bubbles}</div>
    ${plan ? `<section class="hero"><h2>${esc(plan.title)}</h2><p>${fmtDate(plan.startDate)} to ${fmtDate(plan.endDate)}</p></section>${daysHtml(plan.days, false)}` : ""}
    <div class="composer">
      <input id="plan-input" placeholder="Ask for changes, e.g. one more day in Sylhet" aria-label="Ask for changes" />
      <button class="primary" data-action="plansend">Send</button>
    </div>
    <div class="row">
      ${plan ? `<button class="primary" data-action="approve">Save this trip</button>` : ""}
      <button class="text" data-action="discard">Discard</button>
    </div>`);
}

function tripView() {
  const trip = currentTrip();
  const items = trip.days.flatMap((d) => d.items);
  const allAdded = items.length > 0 && items.every((i) => i.calendarEventId);
  const docs = state.docs.filter((d) => d.tripId === trip.id);
  return shell(`
    <section class="hero">
      <span class="stub-cat">${esc(trip.destination)}</span>
      <h2>${esc(trip.title)}</h2>
      <p>${fmtDate(trip.startDate)} to ${fmtDate(trip.endDate)}</p>
      ${trip.summary ? `<p class="muted">${esc(trip.summary)}</p>` : ""}
      <div class="row">
        <button class="primary" data-action="calendar" ${allAdded || !items.length ? "disabled" : ""}>${allAdded ? "In Google Calendar" : "Add to Google Calendar"}</button>
        <button class="text danger" data-action="deletetrip">Delete trip</button>
      </div>
    </section>
    <div id="map"></div>
    ${daysHtml(trip.days, true)}
    <section class="sheet">
      <h2>Add a stop</h2>
      <label>Day<select id="stop-day">${trip.days.map((d, i) => `<option value="${esc(d.date)}">Day ${i + 1}, ${fmtDate(d.date)}</option>`).join("")}</select></label>
      <label>Time<input type="time" id="stop-time" /></label>
      <label>What<input id="stop-title" placeholder="Boat ride" /></label>
      <label>Place<input id="stop-place" placeholder="Ratargul Swamp Forest" /></label>
      <button class="primary" data-action="addstop">Add stop</button>
    </section>
    ${docs.length ? `<section class="sheet"><h2>Documents</h2>${docs.map((d) => `<a class="doc-link" href="${esc(d.webViewLink)}" target="_blank" rel="noopener">${esc(d.title)}</a>`).join("")}</section>` : ""}`);
}

function chatView() {
  const messages = state.chat.map((m) => `<div class="msg ${m.role}">${esc(m.content)}</div>`).join("");
  return shell(`
    <div class="messages">${messages || `<p class="empty">Ask about your trips and documents, like when your visa expires or what is planned for day 2.</p>`}</div>
    <div class="composer">
      <input id="ask" placeholder="When does my visa expire?" aria-label="Your question" />
      <button class="primary" data-action="send">Send</button>
    </div>`);
}

function drawMap(trip) {
  map = L.map("map", { zoomControl: false });
  L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 19,
    attribution: "&copy; OpenStreetMap contributors",
  }).addTo(map);
  markers = new Map();
  trip.days.forEach((day, d) => day.items.forEach((item, i) => {
    if (typeof item.lat !== "number" || typeof item.lng !== "number") return;
    const marker = L.circleMarker([item.lat, item.lng], { radius: 8, color: "#0d3b30", weight: 3, fillColor: "#c9a227", fillOpacity: 1 })
      .bindPopup(`<b>${esc(item.title)}</b><br>${esc(item.place)}`)
      .addTo(map);
    markers.set(`${d}-${i}`, marker);
  }));
  const points = [...markers.values()].map((m) => m.getLatLng());
  if (points.length) map.fitBounds(points, { padding: [30, 30], maxZoom: 13 });
  else map.setView([23.7, 90.4], 6);
}

function render() {
  if (map) {
    map.remove();
    map = null;
  }
  if (!currentUser()) state.view = "signin";
  const views = { signin: signinView, docs: docsView, trips: tripsView, newtrip: newTripView, plan: planView, trip: tripView, chat: chatView };
  app.innerHTML = views[state.view]();
  if (state.view === "trip") drawMap(currentTrip());
}

function setMenu(open) {
  document.querySelector(".drawer").classList.toggle("open", open);
  document.querySelector(".drawer").inert = !open;
  document.querySelector(".scrim").hidden = !open;
  if (open) document.querySelector(".drawer .nav-item").focus();
}

async function saveDocs() {
  await saveJson(DOCS, state.docs);
}

async function saveTrips() {
  await saveJson(TRIPS, state.trips);
}

function formRequest(form) {
  const lines = form.legs.map((leg, i) => {
    const places = leg.stops.length ? `; must visit: ${leg.stops.join(", ")}` : "";
    return `- ${leg.place}, ${i === 0 ? "starting" : "arriving"} ${leg.date}${places}`;
  });
  return [
    `Places and dates:\n${lines.join("\n")}`,
    form.end ? `Back home on ${form.end}.` : "",
    form.prefs ? `What I like: ${form.prefs}` : "",
  ].filter(Boolean).join("\n");
}

function checkForm() {
  readForm();
  const form = state.form;
  if (form.legs.some((leg) => !leg.place)) return "Write a location for every stop.";
  if (!form.legs[0].date) return "Choose when the journey starts.";
  form.legs.forEach((leg, i) => { if (!leg.date) leg.date = form.legs[i - 1].date; });
  if (form.legs.some((leg, i) => i > 0 && leg.date < form.legs[i - 1].date)) return "Stops must be in date order.";
  if (form.end && form.end < form.legs.at(-1).date) return "The return date is before the last stop.";
  return null;
}

const actions = {
  signin: () => run("Signing in…", async () => {
    await signIn();
    [state.docs, state.trips] = await Promise.all([loadJson(DOCS), loadJson(TRIPS)]);
    state.view = "docs";
  }),
  signout: async () => {
    await signOut();
    Object.assign(state, { view: "signin", trips: [], docs: [], editing: null, adding: false, form: null, draft: null, tripId: null, chat: [] });
    render();
  },
  menu: () => setMenu(true),
  closemenu: () => setMenu(false),
  docs: () => go("docs"),
  trips: () => go(state.draft ? "plan" : "trips"),
  chat: () => go("chat"),

  filter: (el) => {
    state.category = el.dataset.cat;
    render();
  },
  openadd: () => {
    state.adding = true;
    go("docs");
  },
  closeadd: () => {
    state.adding = false;
    render();
  },
  adddoc: () => {
    const file = document.getElementById("doc-file").files[0];
    if (!file) return toast("Choose a photo or PDF first.");
    const category = value("doc-category");
    const title = value("doc-title") || CATEGORIES[category];
    const expiryDate = value("doc-expiry");
    run("Uploading to Google Drive…", async () => {
      const f = await uploadFile(file);
      state.docs.unshift({
        id: f.id, name: f.name, mimeType: f.mimeType, webViewLink: f.webViewLink,
        category, title, number: "", holder: "", expiryDate,
        travelDate: "", travelTime: "", place: "", lat: null, lng: null, notes: "",
        addedAt: new Date().toISOString(),
      });
      await saveDocs();
      state.adding = false;
      toast("Uploaded to Google Drive.");
    });
  },
  readdoc: (el) => run("Reading the document…", async () => {
    const doc = findDoc(el.dataset.id);
    const data = await downloadBase64(doc.id);
    const { doc: found } = await callAi("extract", { name: doc.name, mimeType: doc.mimeType, data });
    for (const [key, val] of Object.entries(found)) {
      if (val !== "" && val !== null) doc[key] = val;
    }
    await saveDocs();
    toast("Details filled in from the document.");
  }),
  remind: (el) => run("Adding reminder to Google Calendar…", async () => {
    const doc = findDoc(el.dataset.id);
    doc.reminderEventId = await addExpiryReminder(doc, today());
    await saveDocs();
    toast("You'll be reminded 30 days before it expires.");
  }),
  editdoc: (el) => {
    state.editing = el.dataset.id;
    render();
  },
  canceledit: () => {
    state.editing = null;
    render();
  },
  savedoc: (el) => {
    const doc = findDoc(el.dataset.id);
    const expiryDate = value("edit-expiry");
    if (expiryDate !== doc.expiryDate) doc.reminderEventId = null;
    Object.assign(doc, { title: value("edit-title") || doc.title, category: value("edit-category"), number: value("edit-number"), expiryDate });
    state.editing = null;
    run("Saving…", saveDocs);
  },
  deletedoc: (el) => {
    if (!confirm("Delete this document? The file goes to your Google Drive trash.")) return;
    run("Deleting…", async () => {
      await trashFile(el.dataset.id);
      state.docs = state.docs.filter((d) => d.id !== el.dataset.id);
      await saveDocs();
    });
  },
  addtotrip: (el) => run("Adding to trip…", async () => {
    const doc = findDoc(el.dataset.id);
    const trip = state.trips.find((t) => t.id === value(`trip-for-${doc.id}`));
    const notes = [doc.number && `No. ${doc.number}`, doc.notes].filter(Boolean).join("\n");
    addItemToTrip(trip, doc.travelDate, { time: doc.travelTime, title: doc.title, place: doc.place, lat: doc.lat, lng: doc.lng, notes });
    doc.tripId = trip.id;
    await saveTrips();
    await saveDocs();
  }),

  newtrip: () => {
    state.form = { legs: [{ place: "", date: "", stops: [] }], end: "", prefs: "" };
    go("newtrip");
  },
  addleg: () => {
    readForm();
    state.form.legs.push({ place: "", date: "", stops: [] });
    render();
    document.getElementById(`leg-place-${state.form.legs.length - 1}`).focus();
  },
  removeleg: (el) => {
    readForm();
    state.form.legs.splice(Number(el.dataset.leg), 1);
    render();
  },
  addplace: (el) => {
    const i = Number(el.dataset.leg);
    const stop = value(`leg-stop-${i}`);
    if (!stop) return;
    readForm();
    state.form.legs[i].stops.push(stop);
    render();
    document.getElementById(`leg-stop-${i}`).focus();
  },
  removeplace: (el) => {
    readForm();
    state.form.legs[Number(el.dataset.leg)].stops.splice(Number(el.dataset.stop), 1);
    render();
  },
  planai: () => {
    const problem = checkForm();
    if (problem) return toast(problem);
    const request = formRequest(state.form);
    const startDate = state.form.legs[0].date;
    state.draft = { request, startDate, messages: [], plan: null };
    state.view = "plan";
    run("Planning your trip…", async () => {
      const { plan } = await callAi("plan", { request, startDate, today: today() });
      state.draft.plan = plan;
      state.draft.messages.push({ role: "assistant", text: plan.summary });
    });
  },
  plansend: () => {
    const text = value("plan-input");
    if (!text) return;
    const draft = state.draft;
    draft.messages.push({ role: "user", text });
    run("Changing the plan…", async () => {
      try {
        const body = { request: draft.request, startDate: draft.startDate, previousPlan: draft.plan, feedback: text, today: today() };
        const { plan } = await callAi("plan", body);
        draft.plan = plan;
        draft.messages.push({ role: "assistant", text: plan.summary });
      } catch (error) {
        draft.messages.pop();
        throw error;
      }
    });
  },
  approve: () => run("Saving to Google Drive…", async () => {
    const trip = { id: crypto.randomUUID(), ...state.draft.plan, createdAt: new Date().toISOString() };
    state.trips.unshift(trip);
    await saveTrips();
    state.draft = null;
    state.form = null;
    state.tripId = trip.id;
    state.view = "trip";
  }),
  discard: () => {
    state.draft = null;
    go(state.form ? "newtrip" : "trips");
  },
  createtrip: () => {
    const problem = checkForm();
    if (problem) return toast(problem);
    const { legs, end } = state.form;
    const startDate = legs[0].date;
    const endDate = end || legs.at(-1).date;
    const days = [];
    for (let date = startDate; date <= endDate && days.length < 60; date = addDays(date, 1)) days.push({ date, items: [] });
    const trip = {
      id: crypto.randomUUID(),
      title: legs.map((l) => l.place).join(" and "),
      destination: legs.map((l) => l.place).join(", "),
      startDate, endDate,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      summary: "", days, createdAt: new Date().toISOString(),
    };
    run("Finding places on the map…", async () => {
      for (const leg of legs) {
        const arrive = await geocode(leg.place);
        addItemToTrip(trip, leg.date, { time: "", title: `Arrive in ${leg.place}`, place: leg.place, ...arrive, notes: "" });
        for (const stop of leg.stops) {
          await new Promise((r) => setTimeout(r, 1000));
          const at = await geocode(`${stop}, ${leg.place}`);
          addItemToTrip(trip, leg.date, { time: "", title: stop, place: `${stop}, ${leg.place}`, ...at, notes: "" });
        }
      }
      state.trips.unshift(trip);
      await saveTrips();
      state.form = null;
      state.tripId = trip.id;
      state.view = "trip";
    });
  },
  open: (el) => {
    state.tripId = el.dataset.id;
    go("trip");
  },
  focus: (el) => {
    const marker = markers.get(el.dataset.key);
    if (!marker) return toast("This stop has no map location.");
    map.flyTo(marker.getLatLng(), 15);
    marker.openPopup();
    document.getElementById("map").scrollIntoView({ behavior: "smooth" });
  },
  addstop: () => {
    const title = value("stop-title");
    if (!title) return toast("Write what the stop is.");
    const date = value("stop-day");
    const time = value("stop-time");
    const place = value("stop-place");
    run("Adding stop…", async () => {
      const { lat, lng } = place ? await geocode(place) : { lat: null, lng: null };
      addItemToTrip(currentTrip(), date, { time, title, place, lat, lng, notes: "" });
      await saveTrips();
    });
  },
  removestop: (el) => {
    const [d, i] = el.dataset.key.split("-").map(Number);
    currentTrip().days[d].items.splice(i, 1);
    run("Saving…", saveTrips);
  },
  calendar: () => run("Adding to Google Calendar…", async () => {
    try {
      await addToCalendar(currentTrip());
    } finally {
      await saveTrips();
    }
    toast("Itinerary added to Google Calendar.");
  }),
  deletetrip: () => {
    if (!confirm("Delete this trip? Its documents and calendar events stay.")) return;
    run("Deleting…", async () => {
      state.trips = state.trips.filter((t) => t.id !== state.tripId);
      for (const doc of state.docs) if (doc.tripId === state.tripId) doc.tripId = null;
      await saveTrips();
      await saveDocs();
      state.view = "trips";
    });
  },

  send: () => {
    const question = value("ask");
    if (!question) return;
    state.chat.push({ role: "user", content: question });
    run("Thinking…", async () => {
      try {
        const docs = state.docs.map(({ title, category, number, holder, expiryDate, travelDate, travelTime, place, notes }) =>
          ({ title, category, number, holder, expiryDate, travelDate, travelTime, place, notes }));
        const { reply } = await callAi("chat", { messages: state.chat, trips: state.trips, docs });
        state.chat.push({ role: "assistant", content: reply });
      } catch (error) {
        state.chat.pop();
        throw error;
      }
    });
  },
};

app.addEventListener("click", (event) => {
  if (event.target.closest("a")) return;
  const el = event.target.closest("[data-action]");
  if (el && !el.disabled) actions[el.dataset.action]?.(el);
});

app.addEventListener("keydown", (event) => {
  if (event.key === "Escape") return document.querySelector(".drawer.open") && setMenu(false);
  if (event.key !== "Enter") return;
  if (event.target.id === "ask") actions.send();
  if (event.target.id === "plan-input") actions.plansend();
  const leg = event.target.id.match(/^leg-stop-(\d+)$/);
  if (leg) actions.addplace({ dataset: { leg: leg[1] } });
});

app.addEventListener("input", (event) => {
  if (event.target.id !== "doc-search") return;
  const query = event.target.value.trim().toLowerCase();
  for (const card of app.querySelectorAll(".stub[data-search]")) card.hidden = !card.dataset.search.includes(query);
});

(async () => {
  render();
  try {
    await initAuth();
  } catch (error) {
    toast(`Google sign-in is not set up: ${error.message}`);
  }
  if (currentUser()) {
    run("Loading…", async () => {
      [state.docs, state.trips] = await Promise.all([loadJson(DOCS), loadJson(TRIPS)]);
      state.view = "docs";
    });
  }
})();
