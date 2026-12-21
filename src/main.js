import "leaflet/dist/leaflet.css";
import "./style.css";
import L from "leaflet";
import {
  initAuth, signIn, signOut, currentUser,
  loadTrips, saveTrips, uploadFile, downloadBase64, addToCalendar,
} from "./google.js";
import { callAi } from "./ai.js";

const app = document.getElementById("app");
const state = { view: "signin", trips: [], draft: null, tripId: null, chat: [], extracted: {} };
let map = null;
let markers = new Map();

function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

function today() {
  return new Date().toLocaleDateString("en-CA");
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

function currentTrip() {
  return state.trips.find((t) => t.id === state.tripId);
}

function mapsLink(place) {
  return `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(place)}`;
}

function header() {
  const tab = (view, label) => `<button data-action="${view}" class="${state.view === view ? "active" : ""}">${label}</button>`;
  return `<header><b>Travel Directory</b><nav>${tab("home", "Trips")}${tab("chat", "Chat")}<button data-action="signout">Sign out</button></nav></header>`;
}

function daysHtml(days, clickable) {
  return days.map((day, d) => `
    <section class="card">
      <h3>Day ${d + 1} · ${esc(day.date)}</h3>
      <ul class="items">
        ${day.items.map((item, i) => `
          <li ${clickable ? `data-action="focus" data-key="${d}-${i}"` : ""}>
            <span class="time">${esc(item.time) || "—"}</span>
            <div>
              <b>${esc(item.title)}</b>
              ${item.place ? `<div class="muted">${esc(item.place)}</div>` : ""}
              ${item.notes ? `<div class="notes">${esc(item.notes)}</div>` : ""}
              ${clickable && item.place ? `<a href="${mapsLink(item.place)}" target="_blank" rel="noopener">Open in Google Maps</a>` : ""}
            </div>
          </li>`).join("")}
      </ul>
    </section>`).join("");
}

function signinView() {
  return `
    <main class="center">
      <h1>Travel Directory</h1>
      <p>Tell us where you want to go. AI plans the trip, your tickets stay in Google Drive, and the itinerary goes to Google Calendar.</p>
      <button class="primary" data-action="signin">Sign in with Google</button>
    </main>`;
}

function homeView() {
  const trips = state.trips.map((t) => `
    <button class="trip" data-action="open" data-id="${esc(t.id)}">
      <b>${esc(t.title)}</b>
      <small>${esc(t.destination)} · ${esc(t.startDate)} → ${esc(t.endDate)}</small>
    </button>`).join("");
  return `${header()}
    <main>
      <section class="card">
        <h2>Where do you want to go?</h2>
        <textarea id="request" rows="4" placeholder="e.g. 4 days in Cox's Bazar and Saint Martin in January, beaches and seafood, mid budget"></textarea>
        <button class="primary" data-action="plan">Plan with AI</button>
      </section>
      <h2>My trips</h2>
      ${trips || `<p class="muted">No trips yet.</p>`}
    </main>`;
}

function draftView() {
  const plan = state.draft.plan;
  return `${header()}
    <main>
      <section class="card">
        <h2>${esc(plan.title)}</h2>
        <p class="muted">${esc(plan.destination)} · ${esc(plan.startDate)} → ${esc(plan.endDate)}</p>
        <p>${esc(plan.summary)}</p>
      </section>
      ${daysHtml(plan.days, false)}
      <section class="card">
        <textarea id="feedback" rows="3" placeholder="Want changes? e.g. add a day trip, cheaper places to eat"></textarea>
        <div class="row">
          <button data-action="revise">Revise plan</button>
          <button class="primary" data-action="approve">Approve</button>
          <button class="ghost" data-action="discard">Discard</button>
        </div>
      </section>
    </main>`;
}

function bookingHtml(fileId) {
  const b = state.extracted[fileId];
  if (!b) return "";
  return `
    <div class="booking">
      <b>${esc(b.title)}</b> <span class="muted">(${esc(b.kind)})</span>
      <div>${esc(b.date)} ${esc(b.time)} · ${esc(b.place)}</div>
      ${b.confirmation ? `<div>Confirmation: ${esc(b.confirmation)}</div>` : ""}
      ${b.notes ? `<div>${esc(b.notes)}</div>` : ""}
      <button data-action="addbooking" data-id="${esc(fileId)}">Add to itinerary</button>
    </div>`;
}

function tripView() {
  const trip = currentTrip();
  const items = trip.days.flatMap((d) => d.items);
  const allAdded = items.length > 0 && items.every((i) => i.calendarEventId);
  const files = trip.files.map((f) => `
    <li>
      <a href="${esc(f.webViewLink)}" target="_blank" rel="noopener">${esc(f.name)}</a>
      <button data-action="extract" data-id="${esc(f.id)}">Read with AI</button>
      ${bookingHtml(f.id)}
    </li>`).join("");
  return `${header()}
    <main>
      <section class="card">
        <h2>${esc(trip.title)}</h2>
        <p class="muted">${esc(trip.destination)} · ${esc(trip.startDate)} → ${esc(trip.endDate)}</p>
        <p>${esc(trip.summary)}</p>
        <div class="row">
          <button class="primary" data-action="calendar" ${allAdded ? "disabled" : ""}>${allAdded ? "In Google Calendar ✓" : "Add to Google Calendar"}</button>
          <button class="ghost" data-action="delete">Delete trip</button>
        </div>
      </section>
      <div id="map"></div>
      ${daysHtml(trip.days, true)}
      <section class="card">
        <h3>Files</h3>
        <input type="file" id="file" accept="image/*,application/pdf" />
        <button data-action="upload">Upload to Google Drive</button>
        <ul class="files">${files || `<li class="muted">No files yet.</li>`}</ul>
      </section>
    </main>`;
}

function chatView() {
  const messages = state.chat.map((m) => `<div class="msg ${m.role}">${esc(m.content)}</div>`).join("");
  return `${header()}
    <main class="chat">
      <div class="messages">${messages || `<p class="muted">Ask anything about your trips.</p>`}</div>
      <div class="row">
        <input id="ask" placeholder="e.g. When is my ferry to Saint Martin?" />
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
  else map.setView([20, 0], 2);
}

function render() {
  if (map) {
    map.remove();
    map = null;
  }
  if (!currentUser()) state.view = "signin";
  const views = { signin: signinView, home: homeView, draft: draftView, trip: tripView, chat: chatView };
  app.innerHTML = views[state.view]();
  if (state.view === "trip") drawMap(currentTrip());
}

function addBookingToTrip(trip, booking) {
  let day = trip.days.find((d) => d.date === booking.date);
  if (!day) {
    day = { date: booking.date || trip.startDate, items: [] };
    trip.days.push(day);
    trip.days.sort((a, b) => a.date.localeCompare(b.date));
  }
  const notes = [booking.confirmation && `Confirmation: ${booking.confirmation}`, booking.notes].filter(Boolean).join("\n");
  day.items.push({ time: booking.time, title: booking.title, place: booking.place, lat: booking.lat, lng: booking.lng, notes });
  day.items.sort((a, b) => (a.time || "99").localeCompare(b.time || "99"));
}

const actions = {
  signin: () => run("Signing in…", async () => {
    await signIn();
    state.trips = await loadTrips();
    state.view = "home";
  }),
  signout: async () => {
    await signOut();
    Object.assign(state, { view: "signin", trips: [], draft: null, tripId: null, chat: [], extracted: {} });
    render();
  },
  home: () => {
    state.view = state.draft ? "draft" : "home";
    render();
  },
  chat: () => {
    state.view = "chat";
    render();
  },
  plan: () => {
    const request = document.getElementById("request").value.trim();
    if (!request) return toast("Write where you want to go first.");
    run("Planning your trip…", async () => {
      const { plan } = await callAi("plan", { request, today: today() });
      state.draft = { request, plan };
      state.view = "draft";
    });
  },
  revise: () => {
    const feedback = document.getElementById("feedback").value.trim();
    if (!feedback) return toast("Write what you want to change.");
    run("Revising the plan…", async () => {
      const { request, plan: previousPlan } = state.draft;
      const { plan } = await callAi("plan", { request, previousPlan, feedback, today: today() });
      state.draft.plan = plan;
    });
  },
  approve: () => run("Saving to Google Drive…", async () => {
    const trip = { id: crypto.randomUUID(), request: state.draft.request, ...state.draft.plan, files: [], createdAt: new Date().toISOString() };
    await saveTrips([trip, ...state.trips]);
    state.trips.unshift(trip);
    state.draft = null;
    state.tripId = trip.id;
    state.view = "trip";
  }),
  discard: () => {
    state.draft = null;
    state.view = "home";
    render();
  },
  open: (el) => {
    state.tripId = el.dataset.id;
    state.view = "trip";
    render();
  },
  focus: (el) => {
    const marker = markers.get(el.dataset.key);
    if (!marker) return toast("This stop has no map location.");
    map.flyTo(marker.getLatLng(), 15);
    marker.openPopup();
    document.getElementById("map").scrollIntoView({ behavior: "smooth" });
  },
  calendar: () => run("Adding to Google Calendar…", async () => {
    await addToCalendar(currentTrip(), () => saveTrips(state.trips));
    toast("Itinerary added to Google Calendar.");
  }),
  delete: () => {
    if (!confirm("Delete this trip? Its files stay in Google Drive and its events stay in Calendar.")) return;
    run("Deleting…", async () => {
      const trips = state.trips.filter((t) => t.id !== state.tripId);
      await saveTrips(trips);
      state.trips = trips;
      state.view = "home";
    });
  },
  upload: () => {
    const file = document.getElementById("file").files[0];
    if (!file) return toast("Choose a file first.");
    run("Uploading to Google Drive…", async () => {
      const trip = currentTrip();
      trip.files.push(await uploadFile(file));
      await saveTrips(state.trips);
    });
  },
  extract: (el) => run("Reading the file…", async () => {
    const file = currentTrip().files.find((f) => f.id === el.dataset.id);
    const data = await downloadBase64(file.id);
    const { booking } = await callAi("extract", { name: file.name, mimeType: file.mimeType, data });
    state.extracted[file.id] = booking;
  }),
  addbooking: (el) => run("Saving…", async () => {
    addBookingToTrip(currentTrip(), state.extracted[el.dataset.id]);
    await saveTrips(state.trips);
    delete state.extracted[el.dataset.id];
  }),
  send: () => {
    const input = document.getElementById("ask");
    const question = input.value.trim();
    if (!question) return;
    state.chat.push({ role: "user", content: question });
    run("Thinking…", async () => {
      try {
        const { reply } = await callAi("chat", { messages: state.chat, trips: state.trips });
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
  if (event.key === "Enter" && event.target.id === "ask") actions.send();
});

(async () => {
  render();
  try {
    await initAuth();
  } catch (error) {
    toast(`Google sign-in is not set up: ${error.message}`);
  }
  if (currentUser()) {
    run("Loading your trips…", async () => {
      state.trips = await loadTrips();
      state.view = "home";
    });
  }
})();
