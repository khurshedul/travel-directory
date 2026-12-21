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

const app = document.getElementById("app");
const state = { view: "signin", trips: [], docs: [], category: "all", editing: null, draft: null, tripId: null, chat: [] };
let map = null;
let markers = new Map();

function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

function today() {
  return new Date().toLocaleDateString("en-CA");
}

function value(id) {
  return document.getElementById(id).value.trim();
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

function header() {
  const tab = (view, label) => `<button data-action="${view}" class="${state.view === view ? "active" : ""}">${label}</button>`;
  return `<header><b>Travel Directory</b><nav>${tab("docs", "Docs")}${tab("trips", "Trips")}${tab("chat", "Chat")}<button data-action="signout" aria-label="Sign out">⎋</button></nav></header>`;
}

function signinView() {
  return `
    <main class="center">
      <h1>Travel Directory</h1>
      <p>Keep your passport, visa, NID and tickets in one place, get reminded before they expire, and plan trips with or without AI.</p>
      <button class="primary" data-action="signin">Sign in with Google</button>
    </main>`;
}

function expiryHtml(date) {
  if (!date) return "";
  const days = Math.round((new Date(`${date}T00:00:00`) - new Date(`${today()}T00:00:00`)) / 86400000);
  if (days < 0) return `<span class="expiry bad">Expired on ${esc(date)}</span>`;
  return `<span class="expiry ${days <= 90 ? "warn" : "ok"}">Expires ${esc(date)} · ${days} days left</span>`;
}

function categoryOptions(selected) {
  return Object.entries(CATEGORIES).map(([key, label]) => `<option value="${key}" ${key === selected ? "selected" : ""}>${label}</option>`).join("");
}

function docEditHtml(doc) {
  return `
    <div class="form">
      <label>Title<input id="edit-title" value="${esc(doc.title)}" /></label>
      <label>Category<select id="edit-category">${categoryOptions(doc.category)}</select></label>
      <label>Number<input id="edit-number" value="${esc(doc.number)}" /></label>
      <label>Expiry date<input type="date" id="edit-expiry" value="${esc(doc.expiryDate)}" /></label>
      <div class="row">
        <button class="primary" data-action="savedoc" data-id="${esc(doc.id)}">Save</button>
        <button class="ghost" data-action="canceledit">Cancel</button>
      </div>
    </div>`;
}

function docCardHtml(doc) {
  if (state.editing === doc.id) return `<section class="card">${docEditHtml(doc)}</section>`;
  const search = [doc.title, doc.number, doc.holder, doc.place, doc.name, CATEGORIES[doc.category]].join(" ").toLowerCase();
  const canRemind = doc.expiryDate && !doc.reminderEventId && doc.expiryDate >= today();
  const canAddToTrip = (doc.category === "ticket" || doc.category === "hotel") && doc.travelDate && state.trips.length > 0;
  const trip = state.trips.find((t) => t.id === doc.tripId);
  return `
    <section class="card doc" data-search="${esc(search)}">
      <div class="doc-head">
        <span class="badge">${CATEGORIES[doc.category] || "Other"}</span>
        <b>${esc(doc.title)}</b>
      </div>
      ${doc.number ? `<div class="muted">No. ${esc(doc.number)}</div>` : ""}
      ${doc.travelDate ? `<div>${esc(doc.travelDate)} ${esc(doc.travelTime)} ${doc.place ? `· ${esc(doc.place)}` : ""}</div>` : ""}
      ${expiryHtml(doc.expiryDate)}
      ${doc.reminderEventId ? `<div class="muted">Reminder is in Google Calendar ✓</div>` : ""}
      ${trip ? `<div class="muted">In trip: ${esc(trip.title)}</div>` : ""}
      <div class="row">
        <a class="button" href="${esc(doc.webViewLink)}" target="_blank" rel="noopener">Open</a>
        <button data-action="readdoc" data-id="${esc(doc.id)}">Read with AI</button>
        ${canRemind ? `<button data-action="remind" data-id="${esc(doc.id)}">Remind me</button>` : ""}
        <button class="ghost" data-action="editdoc" data-id="${esc(doc.id)}">Edit</button>
        <button class="ghost" data-action="deletedoc" data-id="${esc(doc.id)}">Delete</button>
      </div>
      ${canAddToTrip && !trip ? `
        <div class="row">
          <select id="trip-for-${esc(doc.id)}">${state.trips.map((t) => `<option value="${esc(t.id)}">${esc(t.title)}</option>`).join("")}</select>
          <button data-action="addtotrip" data-id="${esc(doc.id)}">Add to trip</button>
        </div>` : ""}
    </section>`;
}

function docsView() {
  const chips = [["all", "All"], ...Object.entries(CATEGORIES)].map(([key, label]) =>
    `<button class="chip ${state.category === key ? "active" : ""}" data-action="filter" data-cat="${key}">${label}</button>`).join("");
  const docs = state.docs.filter((d) => state.category === "all" || d.category === state.category);
  return `${header()}
    <main>
      <section class="card">
        <h2>Add a document</h2>
        <input type="file" id="doc-file" accept="image/*,application/pdf" />
        <div class="form">
          <label>Category<select id="doc-category">${categoryOptions("passport")}</select></label>
          <label>Title (optional)<input id="doc-title" placeholder="e.g. My passport" /></label>
          <label>Expiry date (optional)<input type="date" id="doc-expiry" /></label>
        </div>
        <button class="primary" data-action="adddoc">Upload to Google Drive</button>
      </section>
      <input id="doc-search" type="search" placeholder="Search documents" />
      <div class="chips">${chips}</div>
      ${docs.map(docCardHtml).join("") || `<p class="muted">No documents here yet.</p>`}
    </main>`;
}

function tripsView() {
  const trips = state.trips.map((t) => `
    <button class="trip" data-action="open" data-id="${esc(t.id)}">
      <b>${esc(t.title)}</b>
      <small>${esc(t.destination)} · ${esc(t.startDate)} → ${esc(t.endDate)}</small>
    </button>`).join("");
  return `${header()}
    <main>
      <section class="card">
        <h2>New trip</h2>
        <div class="row">
          <button class="primary" data-action="planai">Plan with AI</button>
          <button data-action="manual">Create it myself</button>
        </div>
      </section>
      <h2>My trips</h2>
      ${trips || `<p class="muted">No trips yet.</p>`}
    </main>`;
}

function daysHtml(days, editable) {
  return days.map((day, d) => `
    <section class="card">
      <h3>Day ${d + 1} · ${esc(day.date)}</h3>
      <ul class="items">
        ${day.items.map((item, i) => `
          <li ${editable ? `data-action="focus" data-key="${d}-${i}"` : ""}>
            <span class="time">${esc(item.time) || "—"}</span>
            <div class="grow">
              <b>${esc(item.title)}</b>
              ${item.place ? `<div class="muted">${esc(item.place)}</div>` : ""}
              ${item.notes ? `<div class="notes">${esc(item.notes)}</div>` : ""}
              ${editable && item.place ? `<a href="${mapsLink(item.place)}" target="_blank" rel="noopener">Open in Google Maps</a>` : ""}
            </div>
            ${editable ? `<button class="ghost" data-action="removestop" data-key="${d}-${i}" aria-label="Remove stop">✕</button>` : ""}
          </li>`).join("") || `<li class="muted">Nothing planned.</li>`}
      </ul>
    </section>`).join("");
}

function planView() {
  const { messages, plan } = state.draft;
  const bubbles = messages.map((m) => `<div class="msg ${m.role}">${esc(m.text)}</div>`).join("");
  return `${header()}
    <main class="chat">
      <div class="messages">${bubbles || `<p class="muted">Tell the AI where you want to go, for how many days, and what you like.</p>`}</div>
      ${plan ? daysHtml(plan.days, false) : ""}
      <div class="row">
        <input id="plan-input" placeholder="${plan ? "Ask for changes…" : "e.g. 4 days in Cox's Bazar in January, beaches and seafood"}" />
        <button class="primary" data-action="plansend">Send</button>
      </div>
      <div class="row">
        ${plan ? `<button class="primary" data-action="approve">Approve plan</button>` : ""}
        <button class="ghost" data-action="discard">${plan ? "Discard" : "Cancel"}</button>
      </div>
    </main>`;
}

function manualView() {
  return `${header()}
    <main>
      <section class="card form">
        <h2>Create a trip</h2>
        <label>Title<input id="m-title" placeholder="e.g. Sylhet with family" /></label>
        <label>Destination<input id="m-dest" placeholder="e.g. Sylhet" /></label>
        <label>Start date<input type="date" id="m-start" /></label>
        <label>End date<input type="date" id="m-end" /></label>
        <div class="row">
          <button class="primary" data-action="createtrip">Create trip</button>
          <button class="ghost" data-action="trips">Cancel</button>
        </div>
      </section>
    </main>`;
}

function tripView() {
  const trip = currentTrip();
  const items = trip.days.flatMap((d) => d.items);
  const allAdded = items.length > 0 && items.every((i) => i.calendarEventId);
  const docs = state.docs.filter((d) => d.tripId === trip.id);
  return `${header()}
    <main>
      <section class="card">
        <h2>${esc(trip.title)}</h2>
        <p class="muted">${esc(trip.destination)} · ${esc(trip.startDate)} → ${esc(trip.endDate)}</p>
        ${trip.summary ? `<p>${esc(trip.summary)}</p>` : ""}
        <div class="row">
          <button class="primary" data-action="calendar" ${allAdded || !items.length ? "disabled" : ""}>${allAdded ? "In Google Calendar ✓" : "Add to Google Calendar"}</button>
          <button class="ghost" data-action="deletetrip">Delete trip</button>
        </div>
      </section>
      <div id="map"></div>
      ${daysHtml(trip.days, true)}
      <section class="card form">
        <h3>Add a stop</h3>
        <label>Day<select id="stop-day">${trip.days.map((d, i) => `<option value="${esc(d.date)}">Day ${i + 1} · ${esc(d.date)}</option>`).join("")}</select></label>
        <label>Time (optional)<input type="time" id="stop-time" /></label>
        <label>What<input id="stop-title" placeholder="e.g. Lunch, Ratargul boat ride" /></label>
        <label>Place<input id="stop-place" placeholder="e.g. Ratargul Swamp Forest" /></label>
        <button class="primary" data-action="addstop">Add stop</button>
      </section>
      ${docs.length ? `<section class="card"><h3>Documents</h3><ul class="files">${docs.map((d) => `<li><a href="${esc(d.webViewLink)}" target="_blank" rel="noopener">${esc(d.title)}</a></li>`).join("")}</ul></section>` : ""}
    </main>`;
}

function chatView() {
  const messages = state.chat.map((m) => `<div class="msg ${m.role}">${esc(m.content)}</div>`).join("");
  return `${header()}
    <main class="chat">
      <div class="messages">${messages || `<p class="muted">Ask anything about your trips and documents.</p>`}</div>
      <div class="row">
        <input id="ask" placeholder="e.g. When does my visa expire?" />
        <button class="primary" data-action="send">Send</button>
      </div>
    </main>`;
}

function drawMap(trip) {
  map = L.map("map");
  L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 19,
    attribution: "&copy; OpenStreetMap contributors",
  }).addTo(map);
  markers = new Map();
  trip.days.forEach((day, d) => day.items.forEach((item, i) => {
    if (typeof item.lat !== "number" || typeof item.lng !== "number") return;
    const marker = L.circleMarker([item.lat, item.lng], { radius: 8 })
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
  const views = { signin: signinView, docs: docsView, trips: tripsView, plan: planView, manual: manualView, trip: tripView, chat: chatView };
  app.innerHTML = views[state.view]();
  if (state.view === "trip") drawMap(currentTrip());
}

async function saveDocs() {
  await saveJson(DOCS, state.docs);
}

async function saveTrips() {
  await saveJson(TRIPS, state.trips);
}

const actions = {
  signin: () => run("Signing in…", async () => {
    await signIn();
    state.docs = await loadJson(DOCS);
    state.trips = await loadJson(TRIPS);
    state.view = "docs";
  }),
  signout: async () => {
    await signOut();
    Object.assign(state, { view: "signin", trips: [], docs: [], editing: null, draft: null, tripId: null, chat: [] });
    render();
  },
  docs: () => go("docs"),
  trips: () => go(state.draft ? "plan" : "trips"),
  chat: () => go("chat"),

  filter: (el) => {
    state.category = el.dataset.cat;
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
      const doc = {
        id: f.id, name: f.name, mimeType: f.mimeType, webViewLink: f.webViewLink,
        category, title, number: "", holder: "", expiryDate,
        travelDate: "", travelTime: "", place: "", lat: null, lng: null, notes: "",
        addedAt: new Date().toISOString(),
      };
      state.docs.unshift(doc);
      await saveDocs();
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

  planai: () => {
    state.draft = { messages: [], plan: null };
    go("plan");
  },
  plansend: () => {
    const text = value("plan-input");
    if (!text) return;
    const draft = state.draft;
    draft.messages.push({ role: "user", text });
    run(draft.plan ? "Changing the plan…" : "Planning your trip…", async () => {
      try {
        const body = draft.plan
          ? { request: draft.messages[0].text, previousPlan: draft.plan, feedback: text, today: today() }
          : { request: text, today: today() };
        const { plan } = await callAi("plan", body);
        draft.plan = plan;
        draft.messages.push({ role: "assistant", text: `${plan.title}: ${plan.summary}` });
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
    state.tripId = trip.id;
    state.view = "trip";
  }),
  discard: () => {
    state.draft = null;
    go("trips");
  },
  manual: () => go("manual"),
  createtrip: () => {
    const title = value("m-title");
    const startDate = value("m-start");
    const endDate = value("m-end") || startDate;
    if (!title || !startDate) return toast("Give the trip a title and a start date.");
    if (endDate < startDate) return toast("The end date is before the start date.");
    const days = [];
    for (let date = startDate; date <= endDate && days.length < 60; date = addDays(date, 1)) days.push({ date, items: [] });
    const trip = {
      id: crypto.randomUUID(), title, destination: value("m-dest"), startDate, endDate,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, summary: "", days, createdAt: new Date().toISOString(),
    };
    run("Saving to Google Drive…", async () => {
      state.trips.unshift(trip);
      await saveTrips();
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
    await addToCalendar(currentTrip(), saveTrips);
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
  if (event.key !== "Enter") return;
  if (event.target.id === "ask") actions.send();
  if (event.target.id === "plan-input") actions.plansend();
});

app.addEventListener("input", (event) => {
  if (event.target.id !== "doc-search") return;
  const query = event.target.value.trim().toLowerCase();
  for (const card of app.querySelectorAll(".doc")) card.hidden = !card.dataset.search.includes(query);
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
      state.docs = await loadJson(DOCS);
      state.trips = await loadJson(TRIPS);
      state.view = "docs";
    });
  }
})();
