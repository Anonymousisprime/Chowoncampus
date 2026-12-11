
const $ = selector => document.querySelector(selector);

function studentOrderIsVisible(order) {
  const activeStatuses = ["Awaiting payment", "Awaiting admin approval", "Confirmed", "Preparing", "Ready for pickup", "Out for delivery"];
  if (activeStatuses.includes(order?.status)) return true;
  if (order?.status !== "Completed") return false;
  const history = Array.isArray(order.statusHistory) ? order.statusHistory : [];
  const completedEvent = [...history].reverse().find(event => event.status === "Completed");
  const completedAt = order.deliveredAt || order.completedAt || completedEvent?.at;
  const completedTime = completedAt ? new Date(completedAt).getTime() : NaN;
  return Number.isFinite(completedTime) && Date.now() - completedTime < 30 * 1000;
}


const studentTrackingMaps = new Map();
let studentTrackingTimer = null;
function trackingDistanceMeters(a, b) {
  const rad = value => value * Math.PI / 180;
  const dLat = rad(b[0] - a[0]), dLon = rad(b[1] - a[1]);
  const h = Math.sin(dLat/2)**2 + Math.cos(rad(a[0]))*Math.cos(rad(b[0]))*Math.sin(dLon/2)**2;
  return 6371000 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1-h));
}
async function drawTrackingRoadRoute(map, start, end, previous) {
  if (!window.L || !map || !start || !end) return previous;
  try {
    const url = "https://router.project-osrm.org/route/v1/driving/" + start[1] + "," + start[0] + ";" + end[1] + "," + end[0] + "?overview=full&geometries=geojson";
    const response = await fetch(url);
    if (!response.ok) throw new Error("Route service unavailable");
    const data = await response.json();
    const coordinates = data.routes?.[0]?.geometry?.coordinates;
    if (!coordinates?.length) throw new Error("No mapped road route found");
    if (previous?.layer) map.removeLayer(previous.layer);
    return { layer: window.L.polyline(coordinates.map(point => [point[1], point[0]]), { color: "#16834f", weight: 5, opacity: .85 }).addTo(map), distance: Number(data.routes[0].distance), duration: Number(data.routes[0].duration) };
  } catch (error) {
    if (!previous) return { layer: window.L.polyline([start, end], { color: "#16834f", weight: 4, dashArray: "8 8", opacity: .8 }).addTo(map), distance: null, duration: null };
    return previous;
  }
}
function createTrackingMap(element, start, end, labels) {
  if (!window.L || !element || !start || !end) return null;
  const map = window.L.map(element, { scrollWheelZoom: false }).setView(start, 16);
  window.L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 19, attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>' }).addTo(map);
  const agentMarker = window.L.marker(start).addTo(map).bindPopup(labels.agent || "Delivery agent");
  const destinationMarker = window.L.marker(end).addTo(map).bindPopup(labels.destination || "Your delivery location");
  map.fitBounds(window.L.latLngBounds([start, end]).pad(.22));
  return { map, agentMarker, destinationMarker, route: null, lastRouteStart: null };
}
async function updateStudentTrackingMap(orderId) {
  const view = studentTrackingMaps.get(orderId);
  if (!view) return;
  const status = document.getElementById("student-tracking-status-" + orderId);
  try {
    await loadLeaflet();
    const data = await api("/api/orders/" + encodeURIComponent(orderId) + "/tracking", { cache: "no-store" });
    if (!data.trackingAvailable || !data.agentLocation) { if (status) status.textContent = data.message || "Waiting for the agent&#39;s GPS location…"; return; }
    const start = [Number(data.agentLocation.latitude), Number(data.agentLocation.longitude)];
    const end = data.destination ? [Number(data.destination.latitude), Number(data.destination.longitude)] : null;
    if (!view.current) {
      if (!end) { if (status) status.textContent = "Your delivery pin is not available."; return; }
      view.current = createTrackingMap(view.element, start, end, { agent: data.agentName, destination: "Your delivery pin" });
      if (!view.current) return;
    } else {
      view.current.agentMarker.setLatLng(start);
      if (end) view.current.destinationMarker.setLatLng(end);
    }
    if (end && (!view.current.lastRouteStart || trackingDistanceMeters(view.current.lastRouteStart, start) > 60)) {
      view.current.route = await drawTrackingRoadRoute(view.current.map, start, end, view.current.route);
      view.current.lastRouteStart = start;
    }
    if (status) { const info = view.current.route?.distance != null ? " · " + (view.current.route.distance >= 1000 ? (view.current.route.distance/1000).toFixed(1) + " km" : Math.round(view.current.route.distance) + " m") + " · about " + Math.max(1, Math.round(view.current.route.duration/60)) + " min" : ""; status.textContent = "LIVE · " + data.agentName + info + " · updated " + new Date(data.agentLocation.updatedAt).toLocaleTimeString(); }
  } catch (error) { if (status) status.textContent = "Tracking temporarily unavailable. " + error.message; }
}
function initializeStudentTrackingMaps(orders) {
  if (studentTrackingTimer) clearInterval(studentTrackingTimer);
  studentTrackingMaps.clear();
  for (const order of (orders || []).filter(item => item.status === "Out for delivery")) {
    const element = document.getElementById("student-live-map-" + order.id);
    if (element) studentTrackingMaps.set(order.id, { element, current: null });
  }
  const refresh = () => studentTrackingMaps.forEach((_, id) => updateStudentTrackingMap(id));
  refresh();
  if (studentTrackingMaps.size) studentTrackingTimer = setInterval(refresh, 5000);
}

const state = {
  restaurants: [],
  selectedRestaurantId: null,
  cart: [],
  account: null,
  lastOrderId: null,
  pendingOrderRequestId: null,
  agents: [],
  availableAgents: [],
  agentOnline: false,
  agentProfile: null,
  catalogSearchQuery: "",
  deliveryQuote: null,
  restaurantOperations: null
};

const money = amount => new Intl.NumberFormat("en-NG", {
  style: "currency",
  currency: "NGN",
  maximumFractionDigits: 0
}).format(amount);

const isLocalDemo = ["localhost", "127.0.0.1"].includes(location.hostname);
let agentGpsWatchId = null;
let agentGpsLastSent = 0;
let agentGpsTimer = null;

function stopAgentGps() {
  if (agentGpsWatchId !== null && navigator.geolocation) navigator.geolocation.clearWatch(agentGpsWatchId);
  agentGpsWatchId = null;
  clearInterval(agentGpsTimer);
  agentGpsTimer = null;
  agentGpsLastSent = 0;
}

async function publishAgentGps(position) {
  if (state.account?.role !== "agent" || !state.agentProfile?.online) return;
  if (Date.now() - agentGpsLastSent < 12000) return;
  try {
    await api("/api/agent/location", {
      method: "PATCH",
      body: JSON.stringify({ latitude: position.coords.latitude, longitude: position.coords.longitude })
    });
    agentGpsLastSent = Date.now();
    const status = $("#agentGpsStatus");
    if (status) status.textContent = "GPS active · updated " + new Date().toLocaleTimeString();
  } catch (error) {
    const status = $("#agentGpsStatus");
    if (status) status.textContent = "GPS update failed: " + error.message;
  }
}

function startAgentGps() {
  if (state.account?.role !== "agent" || !state.agentProfile?.online) return stopAgentGps();
  if (!navigator.geolocation) {
    const status = $("#agentGpsStatus");
    if (status) status.textContent = "GPS is not supported by this browser.";
    return;
  }
  if (agentGpsWatchId !== null) return;
  const status = $("#agentGpsStatus");
  if (status) status.textContent = "Requesting GPS permission. Keep this page open while online.";
  agentGpsWatchId = navigator.geolocation.watchPosition(publishAgentGps, error => {
    const target = $("#agentGpsStatus");
    if (target) target.textContent = error.code === 1
      ? "Location permission denied. Allow location access in browser settings."
      : "GPS unavailable. Check device location services.";
  }, { enableHighAccuracy: true, maximumAge: 10000, timeout: 15000 });
  agentGpsTimer = setInterval(() => {
    if (state.account?.role !== "agent" || !state.agentProfile?.online) return stopAgentGps();
    navigator.geolocation.getCurrentPosition(publishAgentGps, () => {}, {
      enableHighAccuracy: true, maximumAge: 10000, timeout: 15000
    });
  }, 20000);
}


async function api(url, options = {}) {
  const response = await fetch(url, {
    credentials: "same-origin",
    ...options,
    headers: {
      ...(options.body ? { "Content-Type": "application/json" } : {}),
      ...(options.headers || {})
    }
  });

  const data = await response.json().catch(() => ({}));

  if (!response.ok) {
    throw new Error(data.error || `Request failed (${response.status}).`);
  }
  return data;
}

function showToast(message) {
  const toast = $("#toast");
  toast.textContent = message;
  toast.classList.add("show");
  clearTimeout(showToast.timer);
  showToast.timer = setTimeout(() => toast.classList.remove("show"), 2800);
}

function showMessage(selector, message, success = false) {
  const element = $(selector);
  element.textContent = message;
  element.classList.toggle("success", success);
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, char => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  })[char]);
}

function setView(name) {
  document.querySelectorAll(".view").forEach(view => view.classList.add("hidden"));
  $(`#${name}View`).classList.remove("hidden");

  document.querySelectorAll("[data-view]").forEach(button => {
    button.classList.toggle("active", button.dataset.view === name);
  });

  if (name === "dashboard" && state.account) loadDashboard();
  window.scrollTo({ top: 0, behavior: "smooth" });
}

function updateNavigation() {
  $("#dashboardNav").classList.toggle("hidden", !state.account);
}

const TAKEAWAY_FEE = 200;

function cartItemsSubtotal() {
  return state.cart.reduce((sum, item) => sum + item.price * item.qty, 0);
}
function cartSubtotal() {
  return cartItemsSubtotal() + (state.cart.length ? TAKEAWAY_FEE : 0);
}

function renderRestaurants() {
  if (!$("#restaurantList")) return;
  const query = state.catalogSearchQuery.trim().toLocaleLowerCase();
  const matches = state.restaurants.map(restaurant => {
    const matchingItems = (restaurant.items || []).filter(item =>
      [item.name, item.category, item.description].some(value => String(value || "").toLocaleLowerCase().includes(query))
    );
    const restaurantMatches = !query || [restaurant.name, restaurant.description, restaurant.location]
      .some(value => String(value || "").toLocaleLowerCase().includes(query));
    return { restaurant, matchingItems, matches: restaurantMatches || matchingItems.length > 0 };
  }).filter(entry => entry.matches);

  const summary = $("#catalogSearchSummary");
  if (summary) {
    summary.textContent = query
      ? `${matches.length} restaurant${matches.length === 1 ? "" : "s"} found for “${state.catalogSearchQuery.trim()}”. Food matches are shown on each card.`
      : `Browse ${state.restaurants.length} restaurant${state.restaurants.length === 1 ? "" : "s"}, or search by restaurant name, meal, or category.`;
  }

  $("#restaurantList").innerHTML = matches.length ? matches.map(({ restaurant, matchingItems }, index) => `
    <article class="restaurant-card">
      <div class="restaurant-banner restaurant-photo"><img src="${[
        "https://images.unsplash.com/photo-1546069901-ba9599a7e63c?auto=format&fit=crop&w=900&q=80",
        "https://images.unsplash.com/photo-1565299624946-b28f40a0ae38?auto=format&fit=crop&w=900&q=80",
        "https://images.unsplash.com/photo-1568901346375-23c9450c58cd?auto=format&fit=crop&w=900&q=80",
        "https://images.unsplash.com/photo-1604908176997-125f25cc6f3d?auto=format&fit=crop&w=900&q=80",
        "https://images.unsplash.com/photo-1512621776951-a57141f2eefd?auto=format&fit=crop&w=900&q=80",
        "https://images.unsplash.com/photo-1547592180-85f173990554?auto=format&fit=crop&w=900&q=80"
      ][index % 6]}" alt="Food from ${escapeHtml(restaurant.name)}" loading="lazy"></div>
      <div class="restaurant-info">
        <h3>${escapeHtml(restaurant.name)}</h3>
        <p>${escapeHtml(restaurant.description)}</p>
        <p class="public-rating">${restaurant.ratingAverage == null ? "☆ Not rated yet" : "★ " + restaurant.ratingAverage + "/5"} <span class="muted">(${restaurant.ratingCount || 0} rating(s))</span></p>
        <p class="restaurant-order-availability ${restaurant.online && !restaurant.ordersPaused ? "is-open" : "is-closed"}">${restaurant.online && !restaurant.ordersPaused ? "● Accepting orders" : restaurant.ordersPaused ? "● Temporarily paused" : "● Currently offline"}</p>
        ${restaurant.location ? `<p class="restaurant-location">📍 ${escapeHtml(restaurant.location)}</p>` : `<p class="restaurant-location muted">📍 Campus location not added yet</p>`}
        ${query && matchingItems.length ? `<p class="search-food-matches"><strong>Matching food:</strong> ${matchingItems.slice(0, 5).map(item => escapeHtml(item.name)).join(", ")}${matchingItems.length > 5 ? ` and ${matchingItems.length - 5} more` : ""}</p>` : ""}
        <button class="secondary-button" data-open-menu="${escapeHtml(restaurant.id)}">Explore menu →</button>
      </div>
    </article>
  `).join("") : `<div class="empty-state catalog-empty"><strong>No matches found.</strong><p>Try another food name, restaurant name, or category.</p></div>`;
}

async function refreshPublicMenu() {
  try {
    const result = await api("/api/menu");
    state.restaurants = result.restaurants;
    // Keep an existing bag in sync with current item prices and availability.
    state.cart = state.cart.map(cartItem => {
      const restaurant = state.restaurants.find(r => r.id === cartItem.restaurantId);
      const current = restaurant?.items.find(item => item.id === cartItem.id);
      return current ? { ...cartItem, name: current.name, price: current.price, emoji: current.emoji } : cartItem;
    }).filter(cartItem => {
      const restaurant = state.restaurants.find(r => r.id === cartItem.restaurantId);
      const current = restaurant?.items.find(item => item.id === cartItem.id);
      return current && current.available !== false;
    });
    renderRestaurants();
    renderCart();
    if (state.selectedRestaurantId) renderMenu();
  } catch (error) {
    console.warn("Could not refresh menu:", error.message);
  }
}

function renderMenu() {
  if (!$("#menuArea")) return;
  const restaurant = state.restaurants.find(r => r.id === state.selectedRestaurantId);
  if (!restaurant) {
    $("#menuArea").innerHTML = "";
    return;
  }

  $("#menuArea").innerHTML = `
    <div class="section-heading">
      <div><span class="eyebrow">NOW SERVING</span><h2>${escapeHtml(restaurant.name)}</h2></div>
      <button class="text-button" id="closeMenu">← All restaurants</button>
    </div>
    ${restaurant.online && !restaurant.ordersPaused ? "" : `<p class="restaurant-order-availability is-closed" role="status">${restaurant.ordersPaused ? "This restaurant has temporarily paused incoming orders." : "This restaurant is currently offline and cannot accept new orders."}</p>`}
    <div class="food-grid">
      ${restaurant.items.map(item => `
        <article class="food-card ${item.available === false ? "food-sold-out" : ""}">
          <div class="food-emoji">${escapeHtml(item.emoji)}</div>
          <div class="food-info">
            <h3>${escapeHtml(item.name)}</h3>
            <span class="muted">${escapeHtml(item.category)}</span>
            <p class="public-rating food-public-rating">${item.ratingAverage == null ? "☆ Not rated yet" : "★ " + item.ratingAverage + "/5"} <span class="muted">(${item.ratingCount || 0})</span></p>
            <div class="food-bottom">
              <span class="price">${money(item.price)}</span>
              ${item.available === false
                ? '<span class="sold-out-label">Sold out</span>'
                : `<button class="add-button" aria-label="Add ${escapeHtml(item.name)}" data-add="${escapeHtml(item.id)}" ${restaurant.online && !restaurant.ordersPaused ? "" : "disabled"}>+</button>`}
            </div>
          </div>
        </article>
      `).join("")}
    </div>
  `;
}

function addToCart(itemId) {
  const restaurant = state.restaurants.find(r => r.id === state.selectedRestaurantId);
  const item = restaurant?.items.find(i => i.id === itemId);
  if (!item) return;
  if (!restaurant.online || restaurant.ordersPaused) return showToast("This restaurant is not accepting orders right now.");
  if (item.available === false) return showToast("This item is currently sold out.");
  state.pendingOrderRequestId = null;

  if (state.cart.length && state.cart[0].restaurantId !== restaurant.id) {
    if (!confirm("Your bag contains food from another restaurant. Clear it and start a new order?")) {
      return;
    }
    state.cart = [];
  }

  const existing = state.cart.find(i => i.id === item.id);
  if (existing) {
    if (existing.qty >= 20) return showToast("Maximum quantity is 20.");
    existing.qty += 1;
  } else {
    state.cart.push({
      id: item.id,
      name: item.name,
      price: item.price,
      emoji: item.emoji,
      qty: 1,
      restaurantId: restaurant.id,
      restaurantName: restaurant.name
    });
  }

  renderCart();
  showToast(`${item.name} added to your bag!`);
}

function changeQuantity(itemId, amount) {
  const item = state.cart.find(i => i.id === itemId);
  if (!item) return;
  state.pendingOrderRequestId = null;

  item.qty += amount;
  if (item.qty <= 0) {
    state.cart = state.cart.filter(i => i.id !== itemId);
  }
  renderCart();
}

function renderCart() {
  try { localStorage.setItem("coc_cart", JSON.stringify(state.cart)); } catch {}
  const count = state.cart.reduce((sum, item) => sum + item.qty, 0);
  const subtotal = cartSubtotal();
  const quoteMatchesCart = state.deliveryQuote &&
    state.cart.length && state.deliveryQuote.restaurantId === state.cart[0].restaurantId;
  const delivery = state.cart.length ? 300 : 0;
  const paymentFee = state.cart.length ? Math.round(cartItemsSubtotal() * 0.01) : 0;

  const cartCountElement = $("#cartCount");
  if (cartCountElement) cartCountElement.textContent = count;
  if (!$("#cartItems")) return;
  $("#cartHeadingCount").textContent = `(${count})`;
  $("#subtotal").textContent = money(subtotal);
  $("#deliveryFee").textContent = money(delivery);
  $("#paymentFee").textContent = money(paymentFee);
  $("#grandTotal").textContent = money(subtotal + delivery + paymentFee);

  if (!state.cart.length) {
    $("#cartItems").innerHTML = `<p class="muted">Your bag is empty. Add something delicious!</p>`;
  } else {
    $("#cartItems").innerHTML = `
      <p class="tiny muted">From ${escapeHtml(state.cart[0].restaurantName)}</p>
      ${state.cart.map(item => `
        <div class="cart-row">
          <div>
            <h4>${escapeHtml(item.emoji)} ${escapeHtml(item.name)}</h4>
            <p>${money(item.price)} each</p>
            <strong>${money(item.price * item.qty)}</strong>
          </div>
          <div class="quantity">
            <button data-qty="${escapeHtml(item.id)}" data-delta="-1" aria-label="Decrease quantity">−</button>
            <strong>${item.qty}</strong>
            <button data-qty="${escapeHtml(item.id)}" data-delta="1" aria-label="Increase quantity">+</button>
          </div>
        </div>
      `).join("")}
      <div class="cart-row mandatory-cart-item">
        <div>
          <h4>🛍️ Takeaway packaging <span class="muted">(required)</span></h4>
          <p>One-time packaging fee</p>
          <strong>${money(TAKEAWAY_FEE)}</strong>
        </div>
        <span class="tiny muted">Required</span>
      </div>
    `;
  }
  refreshDeliveryQuote();
}

let deliveryMap = null;
let deliveryMarker = null;
let deliveryMapReady = false;
let deliveryQuoteRequestId = 0;
let deliveryAreaConfig = null;
let deliveryAreaCircle = null;

function updateDeliveryModeFields() {
  const deliveryType = $("#deliveryType")?.value || "gate";
  const roomInput = $("#deliveryRoom");
  const studentGender = $("#studentGender");
  const genderGroup = $("#roomStudentGender");
  if (genderGroup) genderGroup.hidden = deliveryType !== "room";
  if (roomInput) {
    roomInput.required = deliveryType === "room";
    roomInput.disabled = deliveryType !== "room";
    if (deliveryType !== "room") roomInput.value = "";
  }
  if (studentGender) {
    studentGender.required = deliveryType === "room";
    studentGender.disabled = deliveryType !== "room";
    if (deliveryType !== "room") studentGender.value = "";
  }
}

function updateDeliveryQuoteDisplay(quote) {
  const feeElement = $("#deliveryFee");
  const totalElement = $("#grandTotal");
  const estimateElement = $("#deliveryEstimate");
  if (!state.cart.length) {
    if (feeElement) feeElement.textContent = money(0);
    if ($("#paymentFee")) $("#paymentFee").textContent = money(0);
    if ($("#roomDeliveryFee")) $("#roomDeliveryFee").textContent = money(0);
    if (totalElement) totalElement.textContent = money(0);
    if (estimateElement) estimateElement.textContent = "Add food and set a delivery pin to estimate your delivery fee.";
    return;
  }
  const fee = 300;
  const roomSurcharge = $("#deliveryType")?.value === "room" ? 100 : 0;
  const subtotal = cartSubtotal();
  const paymentFee = Math.round(cartItemsSubtotal() * 0.01);
  if (feeElement) feeElement.textContent = money(fee);
  if ($("#roomDeliveryFee")) $("#roomDeliveryFee").textContent = money(roomSurcharge);
  if ($("#paymentFee")) $("#paymentFee").textContent = money(paymentFee);
  if (totalElement) totalElement.textContent = money(subtotal + fee + roomSurcharge + paymentFee);
  if (estimateElement) {
    estimateElement.textContent = roomSurcharge
      ? "Fixed delivery fee: ₦300 + ₦100 room delivery surcharge."
      : "Fixed delivery fee: ₦300 for every order.";
  }
}

async function refreshDeliveryQuote() {
  const requestId = ++deliveryQuoteRequestId;
  if (!state.cart.length) {
    state.deliveryQuote = null;
    updateDeliveryQuoteDisplay(null);
    return;
  }
  const restaurantId = state.cart[0].restaurantId;
  const latValue = $("#deliveryLatitude")?.value ?? "";
  const lonValue = $("#deliveryLongitude")?.value ?? "";
  updateDeliveryQuoteDisplay(null);
  try {
    const quote = await api("/api/delivery/quote", {
      method: "POST",
      body: JSON.stringify({
        restaurantId,
        latitude: latValue === "" ? undefined : Number(latValue),
        longitude: lonValue === "" ? undefined : Number(lonValue)
      })
    });
    if (requestId !== deliveryQuoteRequestId || !state.cart.length || state.cart[0].restaurantId !== restaurantId) return;
    state.deliveryQuote = { ...quote, restaurantId };
    updateDeliveryQuoteDisplay(state.deliveryQuote);
  } catch (error) {
    if (requestId !== deliveryQuoteRequestId) return;
    state.deliveryQuote = { deliveryFee: 300, restaurantId, distanceBased: false, message: "Fixed delivery fee: ₦300 for every order." };
    updateDeliveryQuoteDisplay(state.deliveryQuote);
  }
}

function isWithinNigeria(latitude, longitude) {
  const lat = Number(latitude), lon = Number(longitude);
  // ChowOnCampus is a Nigeria campus-delivery service; reject stale or mislocated pins such as Portugal.
  return Number.isFinite(lat) && Number.isFinite(lon) && lat >= 4 && lat <= 14 && lon >= 2 && lon <= 15;
}

async function loadDeliveryAreaConfig(force = false) {
  if (deliveryAreaConfig && !force) return deliveryAreaConfig;
  try { deliveryAreaConfig = await api("/api/delivery-area"); return deliveryAreaConfig; }
  catch { deliveryAreaConfig = { available: false, configured: false }; return deliveryAreaConfig; }
}
function distanceBetweenMeters(lat1, lon1, lat2, lon2) {
  const radians = value => value * Math.PI / 180;
  const dLat = radians(lat2 - lat1), dLon = radians(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(radians(lat1)) * Math.cos(radians(lat2)) * Math.sin(dLon / 2) ** 2;
  return 6371000 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
}
function deliveryPinAllowed(latitude, longitude) {
  const config = deliveryAreaConfig;
  if (!config?.available) return { ok: false, message: "ChowOnCampus delivery is currently limited to Redeemer’s University campus." };
  const distance = distanceBetweenMeters(Number(latitude), Number(longitude), Number(config.centerLatitude), Number(config.centerLongitude));
  if (distance > Number(config.radiusMeters)) return { ok: false, message: "Sorry! ChowOnCampus currently delivers only within the Redeemer’s University campus zone. Your selected location is outside the campus delivery area." };
  return { ok: true, distanceMeters: Math.round(distance) };
}
function setDeliveryPin(latitude, longitude, zoom = 17, message = "Delivery pin selected.") {
  const lat = Number(latitude), lon = Number(longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return;
  if (!isWithinNigeria(lat, lon)) {
    const status = $("#locationMessage");
    if (status) status.textContent = "That pin is outside Nigeria. Please use GPS again or choose your delivery point on the Nigeria map.";
    return;
  }
  const areaCheck = deliveryPinAllowed(lat, lon);
  if (!areaCheck.ok) {
    $("#deliveryLatitude").value = "";
    $("#deliveryLongitude").value = "";
    if (deliveryMarker && deliveryMap) { deliveryMap.removeLayer(deliveryMarker); deliveryMarker = null; }
    refreshDeliveryQuote();
    const status = $("#locationMessage");
    if (status) status.textContent = areaCheck.message;
    if ($("#checkoutMessage")) showMessage("#checkoutMessage", areaCheck.message);
    return;
  }
  $("#deliveryLatitude").value = lat.toFixed(6);
  $("#deliveryLongitude").value = lon.toFixed(6);
  const status = $("#locationMessage");
  if (status) status.textContent = message + " (" + lat.toFixed(5) + ", " + lon.toFixed(5) + ")";
  if (deliveryMapReady && deliveryMap) {
    const point = [lat, lon];
    if (!deliveryMarker) deliveryMarker = window.L.marker(point).addTo(deliveryMap);
    else deliveryMarker.setLatLng(point);
    deliveryMap.setView(point, zoom);
  }
  refreshDeliveryQuote();
}

async function initDeliveryMap() {
  const mapElement = $("#deliveryLocationMap");
  if (!mapElement || deliveryMapReady) return;
  const savedLat = $("#deliveryLatitude").value;
  const savedLon = $("#deliveryLongitude").value;
  const savedPinIsValid = savedLat !== "" && savedLon !== "" && isWithinNigeria(savedLat, savedLon);
  // Never use restaurant pickup coordinates as the student&#39;s delivery location.
  // Start over Nigeria-wide unless the student has chosen a valid Nigerian delivery pin.
  if (savedLat !== "" && savedLon !== "" && !savedPinIsValid) {
    $("#deliveryLatitude").value = "";
    $("#deliveryLongitude").value = "";
  }
  const areaConfig = await loadDeliveryAreaConfig();
  const hasAreaCenter = areaConfig?.configured && areaConfig.centerLatitude !== null && areaConfig.centerLongitude !== null;
  if (!areaConfig?.available) {
    const status = $("#locationMessage");
    if (status) status.textContent = "ChowOnCampus is currently delivering only within the Redeemer’s University campus zone.";
  }
  const start = savedPinIsValid ? [Number(savedLat), Number(savedLon)] : hasAreaCenter ? [Number(areaConfig.centerLatitude), Number(areaConfig.centerLongitude)] : [9.0820, 8.6753];
  const zoom = savedPinIsValid ? 16 : hasAreaCenter ? 14 : 6;
  try {
    await loadLeaflet();
    if (!$("#deliveryLocationMap")) return;
    deliveryMap = window.L.map("deliveryLocationMap").setView(start, zoom);
    window.L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
      maxZoom: 19,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a>'
    }).addTo(deliveryMap);
    if (hasAreaCenter && Number(areaConfig.radiusMeters) > 0) {
      deliveryAreaCircle = window.L.circle([Number(areaConfig.centerLatitude), Number(areaConfig.centerLongitude)], { radius: Number(areaConfig.radiusMeters), color: "#176b45", fillColor: "#2e9d63", fillOpacity: 0.08, weight: 2 }).addTo(deliveryMap);
    }
    deliveryMap.on("click", event => setDeliveryPin(event.latlng.lat, event.latlng.lng, 17, "Map pin selected."));
    deliveryMapReady = true;
    if (hasSavedPin) deliveryMarker = window.L.marker(start).addTo(deliveryMap);
    setTimeout(() => deliveryMap?.invalidateSize(), 150);
  } catch (error) {
    const status = $("#locationMessage");
    if (status) status.textContent = "Map could not load. You can still use GPS or enter the address manually.";
  }
}

async function placeOrder(event) {
  event.preventDefault();
  if (!state.account || state.account.role !== "student") {
    showMessage("#checkoutMessage", "Please sign up or log in with a student account before ordering.");
    location.href = "/student-login.html?next=order";
    return;
  }
  if (!state.cart.length) return showMessage("#checkoutMessage", "Add food to your bag first.");
  const areaConfig = await loadDeliveryAreaConfig(true);
  if (!areaConfig?.available) return showMessage("#checkoutMessage", "ChowOnCampus delivery is currently limited to Redeemer’s University campus.");
  const pinLat = $("#deliveryLatitude")?.value ?? "";
  const pinLon = $("#deliveryLongitude")?.value ?? "";
  if (pinLat === "" || pinLon === "") return showMessage("#checkoutMessage", "Before payment, choose your exact delivery point using GPS or the map. We deliver only inside the approved campus delivery area.");
  const pinCheck = deliveryPinAllowed(Number(pinLat), Number(pinLon));
  if (!pinCheck.ok) return showMessage("#checkoutMessage", pinCheck.message);
  const deliveryType = $("#deliveryType")?.value === "room" ? "room" : "gate";
  if (deliveryType === "room" && !$("#deliveryRoom")?.value.trim()) {
    return showMessage("#checkoutMessage", "Enter your room number for direct room delivery.");
  }
  const studentGender = deliveryType === "room"
    ? ($("#studentGender")?.value || "")
    : ""; 
  if (deliveryType === "room" && !["male", "female"].includes(studentGender)) {
    return showMessage("#checkoutMessage", "Select your gender to arrange a same-gender Leg Agent for room delivery.");
  }
  const paymentMethod = $("#paymentMethod")?.value || "bank_transfer";
  if (!state.pendingOrderRequestId) {
    state.pendingOrderRequestId = window.crypto?.randomUUID
      ? window.crypto.randomUUID()
      : "coc-" + Date.now() + "-" + Math.random().toString(36).slice(2);
  }
  const button = $("#placeOrderButton");
  button.disabled = true;
  button.textContent = "Creating order…";
  try {
    const result = await api("/api/orders", {
      method: "POST",
      body: JSON.stringify({
        hostel: $("#hostel").value,
        block: $("#deliveryBlock").value,
        room: $("#deliveryRoom").value,
        landmark: $("#deliveryLandmark").value,
        deliveryType,
        studentGender,
        latitude: $("#deliveryLatitude").value === "" ? undefined : Number($("#deliveryLatitude").value),
        longitude: $("#deliveryLongitude").value === "" ? undefined : Number($("#deliveryLongitude").value),
        restaurantId: state.cart[0].restaurantId,
        items: state.cart.map(item => ({ id: item.id, qty: item.qty })),
        requestId: state.pendingOrderRequestId,
        paymentMethod
      })
    });
    const order = result.order;
    if (order.paymentMethod === "foodback") {
      state.pendingOrderRequestId = null;
      state.lastOrderId = order.id;
      try { localStorage.setItem("coc_last_order_id", order.id); } catch {}
      state.cart = [];
      renderCart();
      const checkoutForm = $("#checkoutForm");
      if (checkoutForm) checkoutForm.reset();
      showMessage("#checkoutMessage", "Order " + order.id + " was sent to the ultimate admin for FoodBack approval. Your credits are reserved while it is reviewed.", true);
      showToast("FoodBack order submitted for admin approval.");
      await trackOrder(order.id);
      $("#trackingSection")?.scrollIntoView({ behavior: "smooth", block: "start" });
      return;
    }
    if (paymentMethod === "bank_transfer") {
      state.pendingOrderRequestId = null;
      state.lastOrderId = order.id;
      try { localStorage.setItem("coc_last_order_id", order.id); } catch {}
      state.cart = [];
      renderCart();
      const checkoutForm = $("#checkoutForm");
      if (checkoutForm) checkoutForm.reset();
      if ($("#trackId")) $("#trackId").value = order.id;
      showMessage("#checkoutMessage", "Your order has been created. Transfer the exact amount to the merchant's approved bank account and submit your receipt. The restaurant will release your order reference and 4-character delivery code only after it confirms that the money has arrived.", true);
      showToast("Order created. Awaiting your bank transfer receipt.");
      await trackOrder(order.id);
      $("#trackingSection")?.scrollIntoView({ behavior: "smooth", block: "start" });
      return;
    }
    state.pendingOrderRequestId = null;
    state.lastOrderId = order.id;
    try { localStorage.setItem("coc_last_order_id", order.id); } catch {}
    state.cart = [];
    renderCart();
    const checkoutForm = $("#checkoutForm");
    if (checkoutForm) checkoutForm.reset();
    if (deliveryMarker && deliveryMap) { deliveryMap.removeLayer(deliveryMarker); deliveryMarker = null; }
    deliveryQuoteRequestId++;
    state.deliveryQuote = null;
    if ($("#locationMessage")) $("#locationMessage").textContent = "Enter your location manually, use GPS, or click the map to choose a delivery pin.";
    if ($("#deliveryLatitude")) $("#deliveryLatitude").value = "";
    if ($("#deliveryLongitude")) $("#deliveryLongitude").value = "";
    if ($("#trackId")) $("#trackId").value = order.id;
    showMessage("#checkoutMessage", "Demo order " + order.id + " created. No payment has been made.", true);
    showToast("Demo order created!");
    await trackOrder(order.id);
    $("#trackingSection")?.scrollIntoView({ behavior: "smooth", block: "start" });
  } catch (error) {
    showMessage("#checkoutMessage", error.message);
  } finally {
    button.disabled = false;
    button.textContent = isLocalDemo ? "Place demo order →" : "Continue to secure payment →";
  }
}

function renderTrackedOrder(order, resultSelector = "#trackResult") {
  const studentMerchantAccount = state.account?.role === "student" ? studentBankAccountForOrder(order) : order.paymentBankAccount;
  const items = order.items.map(item => `${item.qty} × ${escapeHtml(item.name)}`).join(", ");
  const steps = ["Awaiting payment", "Confirmed", "Preparing", "Ready for pickup", "Out for delivery", "Completed"];
  const cancelled = order.status === "Cancelled";
  const currentIndex = steps.indexOf(order.status);
  const history = Array.isArray(order.statusHistory) && order.statusHistory.length
    ? order.statusHistory
    : [{ status: order.status, at: order.updatedAt || order.createdAt, by: "system" }];
  const timeline = history.map(event => `
    <li class="tracking-event"><span class="tracking-dot"></span><div><strong>${escapeHtml(event.status)}</strong><small>${escapeHtml(new Date(event.at).toLocaleString())}</small></div></li>
  `).join("");
  const resultTarget = $(resultSelector);
  if (!resultTarget) return;
  resultTarget.innerHTML = `
    <article class="order-card tracking-card">
      <div class="order-top"><div>${state.account?.role === "student" && isBankTransferOrder(order) && !String(order.paymentStatus || "").startsWith("Paid —") ? '<span class="eyebrow">PAYMENT PENDING</span><h3>Order reference pending</h3>' : '<span class="eyebrow">ORDER REFERENCE</span><h3>' + escapeHtml(order.orderNumber || order.id) + '</h3>'}</div><span class="status">${escapeHtml(order.status)}</span></div>
      <p>${escapeHtml(order.restaurantName || "Your restaurant")}</p><p class="order-items">${items}</p>
      <div class="tracking-progress" aria-label="Order progress">
        ${steps.map((step,index)=>`<div class="tracking-step ${!cancelled && currentIndex>=index ? "done" : ""} ${order.status===step ? "current" : ""}"><span>${!cancelled && currentIndex>index ? "✓" : index+1}</span><small>${escapeHtml(step)}</small></div>`).join("")}
      </div>
      ${cancelled ? '<p class="tracking-alert">This order has been cancelled. Contact the restaurant if you need help.</p>' : ""}
      <h4>Order updates</h4><ol class="tracking-timeline">${timeline}</ol>
      ${state.account?.role === "student" && order.deliveryCode && (order.paymentMethod !== "bank_transfer" || String(order.paymentStatus || "").startsWith("Paid —")) && !["Completed", "Cancelled"].includes(order.status) ? `<section class="tracking-alert" style="background:#eaf5ee;border:1px solid #b9dec5;border-radius:12px;padding:14px;margin:14px 0"><strong>🔐 Your delivery handover code</strong><div style="font-size:28px;font-weight:900;letter-spacing:7px;margin:8px 0;color:#176b45">${escapeHtml(order.deliveryCode)}</div><p class="tiny muted">Keep this code private. Share it only when the agent has your food. The agent needs it to confirm delivery.</p></section>` : ""}
      <p>Food and packaging: <strong>${money(order.subtotal)}</strong></p><p>Delivery fee: <strong>${money(order.deliveryFee)}</strong></p>${Number(order.roomDeliveryFee) > 0 ? `<p>Room delivery surcharge: <strong>${money(order.roomDeliveryFee)}</strong></p>` : ""}<p>Payment fee (1%): <strong>${money(order.paymentFee || 0)}</strong></p><p>Total paid/payable: <strong>${money(order.total)}</strong></p>
      <p>Payment: <strong>${escapeHtml(order.paymentStatus || "Check with the restaurant")}</strong></p>
      ${state.account?.role === "student" && isBankTransferOrder(order) ? `
        ${studentMerchantAccount ? `<section class="tracking-alert" style="margin:14px 0;padding:14px;border:1px solid #b9dec5;border-radius:12px;background:#f2faf4"><h4>Transfer to this approved merchant account</h4><p>Bank: <strong>${escapeHtml(studentMerchantAccount.bankName || "")}</strong></p><p>Account name: <strong>${escapeHtml(studentMerchantAccount.accountName || "")}</strong></p><p style="font-size:1.2rem">Account number: <strong>${escapeHtml(studentMerchantAccount.accountNumber || "")}</strong></p><button type="button" class="secondary-button" data-copy-account="${escapeHtml(studentMerchantAccount.accountNumber || "")}" onclick="navigator.clipboard.writeText(this.dataset.copyAccount).then(()=>showToast(this.dataset.copyMessage))" data-copy-message="Account number copied">Copy account number</button><p class="tiny muted">Transfer exactly ${money(order.total)}. The merchant must confirm the bank credit before preparing your order.</p></section>` : `<section class="tracking-alert" style="margin:14px 0;padding:14px"><strong>Campus Bites bank details are not being returned to this screen.</strong><p class="tiny muted">Do not transfer until the account number is displayed. The receipt form is available below, but only submit it after a transfer to the verified merchant account.</p></section>`}
        ${order.paymentReceiptSubmitted ? `<section class="tracking-alert"><strong>Transfer receipt submitted ✓</strong><p>Waiting for the restaurant to confirm the actual bank credit. Your order ID and delivery code remain locked until confirmation.</p></section>` : `<section class="tracking-alert" style="margin:14px 0;padding:14px"><p><strong>⏳ Payment ID expires at ${order.paymentExpiresAt ? escapeHtml(new Date(order.paymentExpiresAt).toLocaleTimeString([], {hour: "2-digit", minute: "2-digit"})) : "the five-minute deadline"}.</strong> Complete the transfer and upload your receipt before expiry. Otherwise this request is cancelled and you must place a new order to receive a new payment ID.</p><h4>Submit bank transfer receipt</h4><label>Bank transaction reference<input type="text" maxlength="120" data-bank-reference="${escapeHtml(order.id)}" placeholder="Enter transaction reference"></label><label class="primary-button" style="display:inline-flex;align-items:center;gap:8px;position:relative;overflow:hidden;cursor:pointer">📎 Choose receipt file<input type="file" accept="image/jpeg,image/png,image/webp,application/pdf,.pdf" data-bank-receipt="${escapeHtml(order.id)}" aria-label="Choose bank transfer receipt" style="position:absolute;inset:0;width:100%;height:100%;opacity:0;cursor:pointer"></label><button type="button" class="primary-button" data-bank-verify="${escapeHtml(order.id)}">Upload receipt</button><p class="tiny muted">Submitting a receipt does not mark the order as paid. Ultimate Admin must verify the payment into the assigned agent&#39;s account.</p></section>`}
      ` : ""}
      <p class="tiny muted">Last updated: ${escapeHtml(new Date(order.updatedAt || order.createdAt).toLocaleString())}</p>
      
      <p class="tiny muted">Tracking refreshes automatically every 15 seconds while this page is open.</p>
      ${state.account?.role === "student" && (["Ready for pickup", "Out for delivery"].includes(order.status) || (order.status === "Completed" && Date.now() - new Date(order.deliveredAt || order.completedAt || 0).getTime() < 30000)) ? '<section class="temporary-chat-preview"><div><h4>Temporary delivery chat</h4><p class="tiny muted">Chat with your assigned delivery agent. The chat closes 30 seconds after delivery.</p></div><button type="button" class="primary-button" data-open-temp-chat="${escapeHtml(order.id)}" data-chat-title="Delivery agent">Open full-page chat ↗</button></section>' : ""}
    </article>`;
  if (state.account?.role === "student" && (["Ready for pickup", "Out for delivery"].includes(order.status) || (order.status === "Completed" && Date.now() - new Date(order.deliveredAt || order.completedAt || 0).getTime() < 30000))) loadCustomerChat(order.id);
}

let activeFullPageChatOrderId = null;
let fullPageChatPollTimer = null;
function closeFullPageChat() {
  const page = $("#temporaryChatPage");
  if (page) page.classList.add("hidden");
  document.body.classList.remove("chat-page-open");
  activeFullPageChatOrderId = null;
  if (fullPageChatPollTimer) clearInterval(fullPageChatPollTimer);
  fullPageChatPollTimer = null;
}
async function refreshFullPageChat(orderId = activeFullPageChatOrderId) {
  if (!orderId || orderId !== activeFullPageChatOrderId) return;
  const messagesBox = $("#fullPageChatMessages");
  if (!messagesBox) return;
  try {
    const result = await api("/api/orders/" + encodeURIComponent(orderId) + "/chat");
    if (orderId !== activeFullPageChatOrderId) return;
    messagesBox.innerHTML = result.messages.length ? result.messages.map(m =>
      '<article class="full-chat-message ' + (m.senderRole === state.account?.role ? "mine" : "theirs") + '"><div class="full-chat-message-meta"><strong>' + escapeHtml(m.senderName) + '</strong><time>' + escapeHtml(new Date(m.sentAt).toLocaleTimeString([], {hour:"2-digit",minute:"2-digit"})) + '</time></div><p>' + escapeHtml(m.message) + '</p></article>'
    ).join("") : '<div class="full-chat-empty"><span>👋</span><strong>Start the conversation</strong><p>Send a message to coordinate this delivery.</p></div>';
    messagesBox.scrollTop = messagesBox.scrollHeight;
    const note = $("#fullPageChatNotice");
    if (note) note.textContent = result.expiresAt ? "Chat closes at " + new Date(result.expiresAt).toLocaleTimeString([], {hour:"2-digit",minute:"2-digit"}) + "." : "Messages are available during delivery and for 30 seconds after completion.";
  } catch (error) {
    const isOrderMissing = /could not be found by the chat service|order not found/i.test(error.message);
    messagesBox.innerHTML = '<div class="full-chat-error"><p>' + escapeHtml(error.message) + '</p>' +
      (isOrderMissing ? '<button type="button" class="secondary-button" id="retryFullPageChat">↻ Retry chat</button>' : '') +
      '</div>';
    const input = $("#fullPageChatForm")?.elements.message;
    if (input) input.disabled = isOrderMissing;
    const send = $("#fullPageChatForm")?.querySelector('button[type="submit"]');
    if (send) send.disabled = isOrderMissing;
  }
}
function openFullPageChat(orderId, title = "Delivery chat") {
  const page = $("#temporaryChatPage");
  if (!page) return showToast("Chat screen is unavailable. Refresh the page and try again.");
  activeFullPageChatOrderId = orderId;
  $("#fullPageChatTitle").textContent = title;
  $("#fullPageChatOrderRef").textContent = "Order " + orderId;
  $("#fullPageChatMessages").innerHTML = '<p class="muted">Loading messages…</p>';
  $("#fullPageChatNotice").textContent = "Connecting to your delivery chat…";
  $("#fullPageChatForm").elements.message.disabled = false;
  $("#fullPageChatForm").querySelector('button[type="submit"]').disabled = false;
  page.classList.remove("hidden");
  document.body.classList.add("chat-page-open");
  refreshFullPageChat(orderId);
  if (fullPageChatPollTimer) clearInterval(fullPageChatPollTimer);
  fullPageChatPollTimer = setInterval(() => refreshFullPageChat(orderId), 4000);
  $("#fullPageChatInput").focus({preventScroll:true});
}

async function loadCustomerChat(orderId) {
  const box = $("#customerChatMessages");
  if (!box) return;
  try {
    const result = await api("/api/orders/" + encodeURIComponent(orderId) + "/chat");
    const current = $("#customerChatMessages");
    if (!current) return;
    current.innerHTML = result.messages.length ? result.messages.map(m =>
      '<div style="padding:9px 11px;border-radius:10px;background:' + (m.senderRole === "student" ? "#e5f3e9" : "#fff") + ';border:1px solid #e1eae3"><strong>' + escapeHtml(m.senderName) + '</strong><p style="margin:5px 0;white-space:pre-wrap;overflow-wrap:anywhere">' + escapeHtml(m.message) + '</p><small class="muted">' + escapeHtml(new Date(m.sentAt).toLocaleTimeString()) + '</small></div>').join("") : '<p class="tiny muted">No messages yet. Say hello to your delivery agent.</p>';
    current.scrollTop = current.scrollHeight;
  } catch (error) {
    if ($("#customerChatMessages")) $("#customerChatMessages").textContent = error.message;
  }
}

let activeTrackedOrderId = null;
let trackingRefreshTimer = null;
let activeTrackingResultSelector = "#trackResult";
let activeTrackingInputSelector = "#trackId";
async function trackOrder(orderId, quiet = false, resultSelector = "#trackResult", inputSelector = "#trackId") {
  const id = String(orderId || "").trim();
  activeTrackingResultSelector = resultSelector;
  activeTrackingInputSelector = inputSelector;
  if (!id) return showMessage(resultSelector, "Enter your order ID.");
  activeTrackedOrderId = id;
  if (!quiet && $(resultSelector)) $(resultSelector).innerHTML = `<p class="loading">Looking up your order…</p>`;
  try {
    const result = await api(`/api/orders/${encodeURIComponent(id)}`);
    // Bank-transfer checkout must not depend on the dashboard having already loaded
    // the merchant account list. Fetch approved accounts on the order-tracking path too.
    if (state.account?.role === "student" && isBankTransferOrder(result.order)) {
      try {
        // Always refresh approved merchant accounts: older order snapshots may lack
        // the account object even though the merchant's current account is approved.
        const bankResult = await api("/api/student/restaurant-bank-accounts", { cache: "no-store" });
        const accounts = Array.isArray(bankResult.accounts) ? bankResult.accounts : [];
        window.cocStudentBankAccounts = accounts;
        window.cocStudentBankAccountIssues = Array.isArray(bankResult.accountIssues) ? bankResult.accountIssues : [];
        const matchedAccount = studentBankAccountForOrder(result.order);
        if (matchedAccount) result.order.paymentBankAccount = matchedAccount;
      } catch (bankError) {
        console.warn("Could not load approved merchant bank details for order tracking:", bankError.message);
      }
    }
    if (state.account?.role === "student" && !studentOrderIsVisible(result.order)) {
      try {
        if (localStorage.getItem("coc_last_order_id") === id) localStorage.removeItem("coc_last_order_id");
      } catch {}
      if ($(inputSelector)) $(inputSelector).value = "";
      if ($(resultSelector)) $(resultSelector).innerHTML = '<div class="empty-state">This order is no longer active. Past orders are available to admins only.</div>';
      if (activeTrackedOrderId === id) activeTrackedOrderId = null;
      return;
    }
    renderTrackedOrder(result.order, resultSelector);
  } catch (error) {
    if (!quiet && $(resultSelector)) $(resultSelector).innerHTML = `<div class="empty-state">${escapeHtml(error.message)}</div>`;
  }
}
function startTrackingRefresh() {
  if (trackingRefreshTimer) clearInterval(trackingRefreshTimer);
  trackingRefreshTimer = setInterval(() => {
    if (activeTrackedOrderId && document.visibilityState === "visible") trackOrder(activeTrackedOrderId, true, activeTrackingResultSelector, activeTrackingInputSelector);
  }, 15000);
}

async function logout() {
  try {
    await api("/api/logout", { method: "POST", body: JSON.stringify({}) });
  } catch (error) {
    console.error(error);
  }
  try {
    const key = "coc_student_popup_ad_seen:" + String(state.account?.username || state.account?.id || "student");
    sessionStorage.removeItem(key);
  } catch {}
  state.account = null;
  updateNavigation();
  setView("home");
  showToast("You have signed out.");
}

function availableStatuses(order) {
  if (state.account.role === "admin") {
    return ["Awaiting payment", "Confirmed", "Preparing", "Ready for pickup", "Out for delivery", "Completed", "Cancelled"];
  }
  if (state.account.role === "restaurant") {
    return ["Confirmed", "Preparing", "Ready for pickup", "Cancelled"];
  }
  if (state.account.role === "agent") {
    return ["Out for delivery", "Completed"];
  }
  return [];
}


function renderStudentRating(order) {
  if (!state.account || state.account.role !== "student" || order.status !== "Completed") return "";
  if (order.rating) return '<section class="rating-panel"><strong>✓ You rated this order</strong><p class="muted">Thanks for sharing your feedback.</p></section>';
  const options = '<option value="">Choose stars</option><option value="5">★★★★★ — Excellent</option><option value="4">★★★★ — Good</option><option value="3">★★★ — Okay</option><option value="2">★★ — Poor</option><option value="1">★ — Very poor</option>';
  const food = order.items.map(item => '<label>' + escapeHtml(item.name) + ' rating<select name="food-' + escapeHtml(item.id) + '" required>' + options + '</select></label>').join("");
  return '<section class="rating-panel"><div class="dashboard-section-heading"><div><span class="eyebrow">YOUR FEEDBACK</span><h3>Rate this order</h3><p>Choose 1–5 stars for the food and service.</p></div></div>' +
    '<form data-order-rating="' + escapeHtml(order.id) + '">' +
    '<label>Restaurant rating<select name="restaurantRating" required>' + options + '</select></label>' +
    (order.assignedAgentId ? '<label>Delivery agent rating<select name="agentRating" required>' + options + '</select></label>' : '') +
    '<div class="rating-food-list">' + food + '</div>' +
    '<label>Restaurant / food comment (optional)<textarea name="restaurantComment" maxlength="500" rows="2" placeholder="Share feedback about the restaurant or food"></textarea></label>' +
    (order.assignedAgentId ? '<label>Delivery-agent comment (optional)<textarea name="agentComment" maxlength="500" rows="2" placeholder="Share feedback about the delivery"></textarea></label>' : '') +
    '<button type="submit" class="primary-button">Submit rating</button><p class="muted" role="status" data-rating-message></p></form></section>';
}

function isBankTransferOrder(order) {
  return String(order?.paymentMethod || "").trim().toLowerCase().replace(/[\s-]+/g, "_") === "bank_transfer";
}

function studentBankAccountForOrder(order) {
  const accounts = Array.isArray(window.cocStudentBankAccounts) ? window.cocStudentBankAccounts : [];
  const isCompleteAccount = item => Boolean(
    item && String(item.bankName || "").trim() &&
    String(item.accountName || "").trim() &&
    /^\d{10}$/.test(String(item.accountNumber || "").replace(/\s/g, ""))
  );
  // Do not let an old/partial order snapshot hide a complete, currently approved account.
  if (isCompleteAccount(order?.paymentBankAccount)) return order.paymentBankAccount;
  const merchantId = String(order?.businessId || order?.restaurantId || "");
  const sameType = item => !order?.merchantType || !item.merchantType || item.merchantType === order.merchantType;
  if (merchantId) {
    const byId = accounts.find(item =>
      isCompleteAccount(item) &&
      String(item.merchantId || item.restaurantId || "") === merchantId
    );
    if (byId) return byId;
  }
  // Legacy orders may have a missing or old merchant ID. Prefer a type-matched
  // exact name, then accept a unique exact name across types; never guess.
  const normalize = value => String(value || "").trim().toLowerCase().replace(/\s+/g, " ");
  const name = normalize(order?.restaurantName || order?.businessName);
  if (!name) return null;
  const named = accounts.filter(item => isCompleteAccount(item) &&
    normalize(item.merchantName || item.restaurantName || item.businessName) === name);
  const typed = named.filter(sameType);
  if (typed.length === 1) return typed[0];
  return named.length === 1 ? named[0] : null;
}

function renderPaymentReceiptPreview(order, maxHeight = 420) {
  if (!order?.paymentReceiptDataUrl) return "";
  const dataUrl = escapeHtml(order.paymentReceiptDataUrl);
  const filename = escapeHtml(order.paymentReceiptFileName || "transfer-receipt");
  const isPdf = String(order.paymentReceiptMimeType || "").toLowerCase() === "application/pdf";
  const preview = isPdf
    ? '<iframe title="Bank transfer PDF receipt" src="' + dataUrl + '" style="display:block;width:100%;height:' + Math.max(240, maxHeight) + 'px;border:1px solid #d5ddd7;border-radius:8px;margin:10px 0"></iframe>'
    : '<img src="' + dataUrl + '" alt="Bank transfer receipt" style="display:block;max-width:100%;max-height:' + maxHeight + 'px;object-fit:contain;border-radius:8px;margin:10px 0">';
  return preview + '<a class="secondary-button" href="' + dataUrl + '" download="' + filename + '">Download receipt</a>';
}

function renderOrderCard(order) {
  const statuses = availableStatuses(order);
  const canAssign = state.account.role === "admin" && order.status !== "Completed" && !(order.paymentMethod === "foodback" && order.status === "Awaiting admin approval");
  const canAcceptCollection = state.account.role === "agent" && order.status === "Awaiting payment" && order.assignedAgentId === state.account.agentId && !order.assignmentAcceptedAt;
  const canSubmitMerchantSettlement = state.account.role === "agent" && order.status === "Awaiting merchant settlement" && order.assignedAgentId === state.account.agentId && order.merchantSettlement?.status === "awaiting_agent_payment";
  const canConfirmMerchantSettlement = ["restaurant","business"].includes(state.account.role) && order.merchantSettlement?.status === "evidence_submitted";
  const canReviewFoodBack = state.account.role === "admin" && state.account.isSuperAdmin && order.paymentMethod === "foodback" && order.status === "Awaiting admin approval";
  const canShowAvailableAgents = state.account.role === "restaurant" && order.status === "Ready for pickup" && !order.assignedAgentId;
  const paymentIsVerified = String(order.paymentStatus || "").startsWith("Paid —") || order.paymentStatus === "Paid — demo verified";
  const studentMerchantAccount = state.account.role === "student" ? studentBankAccountForOrder(order) : null;
  const displayOrderId = order.orderNumber || (order.paymentMethod === "bank_transfer" && !paymentIsVerified ? "" : order.id);
  const canChangeStatus = statuses.length > 0 && order.status !== "Awaiting merchant settlement" && paymentIsVerified && !(order.status === "Completed") && !(order.paymentMethod === "foodback" && order.status === "Awaiting admin approval") && !(state.account.role === "agent" && order.status === "Out for delivery");
  const canDeliveryChat = ["Ready for pickup", "Out for delivery"].includes(order.status) && state.account.role === "agent" && state.account.agentId === order.assignedAgentId;

  return `
    <article class="order-card">
      <div class="order-top">
        <div><span class="eyebrow">${escapeHtml(order.restaurantName)}</span>${order.paymentMethod === "bank_transfer" && !paymentIsVerified ? '<h3>Order ID pending payment</h3>' : '<h3>' + escapeHtml(displayOrderId) + '</h3>'}</div>
        <span class="status">${escapeHtml(order.status)}</span>
      </div>
      <p><strong>${escapeHtml(order.customerName)}</strong> · ${escapeHtml(order.customerPhone)}</p>
      <p>Delivery location: ${escapeHtml(order.hostel)}</p>
      ${order.deliveryLocation?.latitude != null && order.deliveryLocation?.longitude != null ? `<p><a class="secondary-button map-link" target="_blank" rel="noopener" href="https://www.google.com/maps?q=${encodeURIComponent(`${order.deliveryLocation.latitude},${order.deliveryLocation.longitude}`)}">📍 Open student pin in Maps</a></p>` : `<p><a class="secondary-button map-link" target="_blank" rel="noopener" href="https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(order.hostel)}">📍 Search delivery location in Maps</a></p>`}
      ${order.restaurantLocation ? `<p>Restaurant pickup: ${escapeHtml(order.restaurantLocation)} <a target="_blank" rel="noopener" href="https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(order.restaurantLocation)}">Open map</a></p>` : ""}
      <p class="order-items">${order.items.map(item => `${item.qty} × ${escapeHtml(item.name)}`).join(", ")}</p>
      ${state.account.role === "student" && ["Ready for pickup", "Out for delivery"].includes(order.status) ? '<section class="tracking-alert" style="margin:14px 0"><strong>🛵 Live delivery tracking</strong><p id="student-tracking-status-' + escapeHtml(order.id) + '" class="tiny muted">' + (order.status === "Out for delivery" ? "Connecting to your delivery agent…" : "Your order is ready. Live agent tracking will appear when delivery starts.") + '</p><div id="student-live-map-' + escapeHtml(order.id) + '" style="height:300px;width:100%;border-radius:14px;overflow:hidden;background:#edf3ef"></div><p class="tiny muted">Agent position refreshes every few seconds once delivery starts. The route follows mapped roads where available.</p></section>' : ""}
      ${state.account.role === "student" && order.deliveryCode && (order.paymentMethod !== "bank_transfer" || paymentIsVerified) && !["Completed", "Cancelled"].includes(order.status) ? `<section class="tracking-alert" style="background:#eaf5ee;border:1px solid #b9dec5;border-radius:12px;padding:14px;margin:14px 0"><strong>🔐 Your delivery handover code</strong><div style="font-size:28px;font-weight:900;letter-spacing:7px;margin:8px 0;color:#176b45">${escapeHtml(order.deliveryCode)}</div><p class="tiny muted">Keep this code private. Share it only when the agent has your food. The agent needs it to confirm delivery.</p></section>` : ""}
      <p>Total: <strong>${money(order.total)}</strong> · Payment: ${escapeHtml(order.paymentStatus)}</p>
      
      ${state.account.role === "student" && order.paymentMethod === "bank_transfer" && studentMerchantAccount && !order.paymentReceiptSubmitted && !String(order.paymentStatus || "").startsWith("Paid — bank transfer") ? '<details class="payment-details"><summary>Bank transfer instructions · ' + money(order.total) + '</summary><section class="tracking-alert" style="background:#f3f8f4;border:1px solid #c9dfd0;border-radius:12px;padding:14px;margin:10px 0"><strong>Transfer to ' + escapeHtml(studentMerchantAccount.merchantName || order.restaurantName) + '</strong><p>Bank: <strong>' + escapeHtml(studentMerchantAccount.bankName) + '</strong></p><p>Account name: <strong>' + escapeHtml(studentMerchantAccount.accountName) + '</strong></p><p>Account number: <strong>' + escapeHtml(studentMerchantAccount.accountNumber) + '</strong></p><p>Transfer exactly: <strong>' + money(order.total) + '</strong></p><label>Bank transaction reference<input type="text" maxlength="120" data-bank-reference="' + escapeHtml(order.id) + '" placeholder="Enter transaction reference"></label><label>Upload transfer receipt<input type="file" accept="image/jpeg,image/png,image/webp,application/pdf,.pdf" data-bank-receipt="' + escapeHtml(order.id) + '"></label><button type="button" class="primary-button" data-bank-verify="' + escapeHtml(order.id) + '">I Have Transferred the Money</button>' + '<p class="tiny muted">Your receipt is submitted securely inside ChowOnCampus and is available to the restaurant and Ultimate Admin. A receipt alone does not confirm bank credit.</p></section></details>' : (state.account.role === "student" && order.paymentMethod === "bank_transfer" && !order.paymentReceiptSubmitted && !paymentIsVerified ? '<section class="tracking-alert"><strong>Approved bank account details are unavailable.</strong><p>Do not transfer. Refresh the Restaurant Bank Accounts section or contact ChowOnCampus support on 09169398221.</p></section>' : "")}
      ${state.account.role === "student" && order.paymentMethod === "bank_transfer" && order.paymentReceiptSubmitted && !paymentIsVerified ? '<section class="tracking-alert" style="background:#f2faf4;border:1px solid #b9dfc8;border-radius:12px;padding:14px;margin:14px 0"><strong>Transfer confirmation submitted ✓</strong><p>Your receipt is waiting for Ultimate Admin to verify the payment into your assigned agent&#39;s account. Merchant settlement follows verification.</p></section>' : ""}
      ${["restaurant", "business"].includes(state.account.role) && order.paymentMethod === "bank_transfer" && order.paymentReceiptUnavailable ? '<section class="tracking-alert" style="background:#fff7ed;border:1px solid #fed7aa;border-radius:12px;padding:14px;margin:14px 0"><strong>Bank transfer receipt needs attention</strong><p>The student submitted a transfer receipt, but it could not be opened. Do not confirm payment or assume the money arrived. Contact the Ultimate Admin to restore receipt access and check the transaction.</p></section>' : ""}
      ${["restaurant", "business"].includes(state.account.role) && order.paymentMethod === "bank_transfer" && order.paymentStatus !== "Paid — bank transfer verified" && order.paymentReceiptDataUrl ? '<section class="tracking-alert" style="background:#f8faf8;border:1px solid #c9dfd0;border-radius:12px;padding:14px;margin:14px 0"><span class="eyebrow">RECEIPT UPLOADED</span><strong>Student transfer receipt — awaiting your confirmation</strong><p>Transaction reference: <strong>' + escapeHtml(order.transactionReference || "Not supplied") + '</strong></p><p>Uploaded: ' + escapeHtml(order.paymentReceiptUploadedAt ? new Date(order.paymentReceiptUploadedAt).toLocaleString() : "—") + '</p>' + renderPaymentReceiptPreview(order, 420) + '<p class="tiny muted">Check your bank account directly. Only confirm after the actual transfer has arrived; a receipt screenshot alone is not proof of credit.</p><div class="order-actions"><button type="button" class="primary-button" data-bank-decision="received" data-bank-order="' + escapeHtml(order.id) + '">I Have Seen the Money</button><button type="button" class="danger-button" data-bank-decision="not_received" data-bank-order="' + escapeHtml(order.id) + '">Reject — not received</button><button type="button" class="secondary-button" data-bank-decision="investigate" data-bank-order="' + escapeHtml(order.id) + '">Flag for investigation</button></div></section>' : ""}
      ${state.account.role === "admin" && state.account.isSuperAdmin && order.paymentMethod === "bank_transfer" && order.paymentReceiptDataUrl ? '<section class="tracking-alert" style="background:#f8faf8;border:1px solid #c9dfd0;border-radius:12px;padding:14px;margin:14px 0"><strong>Bank transfer receipt · Ultimate Admin review</strong><p>Reference: ' + escapeHtml(order.transactionReference || "—") + '</p>' + renderPaymentReceiptPreview(order, 360) + '<div class="order-actions"><button type="button" class="primary-button" data-bank-override="received" data-bank-order="' + escapeHtml(order.id) + '">Admin confirm payment</button><button type="button" class="danger-button" data-bank-override="not_received" data-bank-order="' + escapeHtml(order.id) + '">Admin reject payment</button></div></section>' : ""}
      ${order.paymentMethod === "foodback" ? `<p><strong>FoodBack redemption</strong> · ${canReviewFoodBack ? "Needs ultimate admin review" : escapeHtml(order.approvedAt ? "Approved by ultimate admin" : order.refundedAt ? "Credits refunded" : "Under review")}</p>` : "" }
      ${canReviewFoodBack ? `<div class="order-actions"><button type="button" class="primary-button" data-foodback-review="approve" data-foodback-order="${escapeHtml(order.id)}">Approve FoodBack order</button><button type="button" class="danger-button" data-foodback-review="reject" data-foodback-order="${escapeHtml(order.id)}">Reject &amp; refund credits</button></div>` : ""}
      ${order.status === "Completed" ? `<p class="muted">Delivered: ${escapeHtml(order.deliveredAt || order.completedAt ? new Date(order.deliveredAt || order.completedAt).toLocaleString() : "Time not recorded")}</p>` : ""}
      ${canAcceptCollection ? '<section class="agent-contact"><strong>Payment collection assignment</strong><p class="tiny muted">Accept this order to activate your verified bank account for the student\'s payment.</p><button type="button" class="primary-button" data-accept-collection="' + escapeHtml(order.id) + '">Accept collection assignment</button></section>' : ""}
      ${canSubmitMerchantSettlement ? '<section class="tracking-alert"><strong>Settle the merchant</strong><p>Transfer ' + money(order.merchantSettlement.amount) + ' to ' + escapeHtml(order.merchantSettlement.merchantName) + ' then submit proof.</p><form data-agent-merchant-settlement="' + escapeHtml(order.id) + '"><label>Transfer reference<input name="transferReference" minlength="4" maxlength="120" required></label><label>Transfer receipt<input name="receipt" type="file" accept="image/jpeg,image/png,image/webp,application/pdf" required></label><button class="primary-button" type="submit">Submit settlement proof</button><p class="tiny muted" data-settlement-status></p></form></section>' : ""}
      ${canConfirmMerchantSettlement ? '<section class="tracking-alert"><strong>Agent settlement proof submitted</strong><p>Transfer reference: ' + escapeHtml(order.merchantSettlement.transferReference || "—") + '</p><p>Check your bank account directly before confirming receipt.</p><a target="_blank" rel="noopener" href="/api/orders/' + encodeURIComponent(order.id) + '/merchant-settlement/evidence">View transfer receipt</a><div class="order-actions"><button type="button" class="primary-button" data-confirm-merchant-settlement="' + escapeHtml(order.id) + '">Confirm money received</button><button type="button" class="danger-button" data-dispute-merchant-settlement="' + escapeHtml(order.id) + '">Dispute settlement</button></div></section>' : ""}
      ${order.assignedAgentId ? '<section class="agent-contact"><div><span class="eyebrow">ASSIGNED DELIVERY AGENT</span><strong>' + escapeHtml(order.assignedAgentName || state.agents.find(agent => agent.id === order.assignedAgentId)?.name || "Delivery agent") + '</strong><p class="tiny muted">' + (order.status === "Completed" ? "Delivery completed" : order.status === "Out for delivery" ? "Out for delivery · awaiting student handover confirmation" : order.assignmentAcceptedAt ? "Accepted · heading to collect" : "Waiting for agent acceptance") + '</p>' + (order.pickupCodeVerifiedAt ? '<p class="tiny"><strong>✓ Pickup verified</strong> · ' + escapeHtml(new Date(order.pickupCodeVerifiedAt).toLocaleTimeString()) + '</p>' : order.pickupVerificationCode ? '<div class="pickup-verification-code"><span class="tiny muted">Give this one-time code to the assigned agent when they arrive</span><strong style="display:block;font-size:24px;letter-spacing:5px;margin:7px 0">' + escapeHtml(order.pickupVerificationCode) + '</strong><span class="tiny muted">Do not share it with anyone else.</span></div>' : '') + '</div>' + ((["Ready for pickup", "Out for delivery"].includes(order.status) || (order.status === "Completed" && Date.now() - new Date(order.deliveredAt || order.completedAt || 0).getTime() < 30000)) ? '<button type="button" class="primary-button" data-open-temp-chat="' + escapeHtml(order.id) + '" data-chat-title="Delivery agent">Open delivery chat</button>' : "") + '</section>' : ""}
      ${canShowAvailableAgents ? `
        <section class="agent-contact" aria-live="polite">
          <strong>Available delivery agents</strong>
          ${state.availableAgents.length ? `<ul>${state.availableAgents.map(agent => `<li>${escapeHtml(agent.name)} — online and available</li>`).join("")}</ul><p class="tiny muted">The system assigns an available agent automatically. Refresh orders after an agent comes online.</p>` : '<p class="tiny muted">No agents are online and available right now. This order will wait until an agent comes online.</p>'}
        </section>
      ` : ""}
      ${canAssign ? `
        <div class="order-actions">
          <label>Assign agent
            <select data-agent-order="${escapeHtml(order.id)}">
              <option value="">Choose agent</option>
              ${state.agents.map(agent => `
                <option value="${escapeHtml(agent.id)}" ${order.assignedAgentId === agent.id ? "selected" : ""}>
                  ${escapeHtml(agent.name)}
                </option>
              `).join("")}
            </select>
          </label>
        </div>
      ` : ""}
      ${canDeliveryChat && state.account.role === "agent" ? `
        <section class="agent-contact">
          <div><span class="eyebrow">TEMPORARY DELIVERY CHAT</span><strong>Student order conversation</strong><p class="tiny muted">Coordinate pickup and delivery with the student in a dedicated full-page chat.</p></div>
          <button type="button" class="primary-button" data-open-temp-chat="${escapeHtml(order.id)}" data-chat-title="Student">Open full-page chat ↗</button>
        </section>
      ` : ""}
      ${canChangeStatus ? `
        <div class="order-actions">
          <label>Update status
            <select data-status-order="${escapeHtml(order.id)}">
              ${statuses.map(status => `
                <option value="${escapeHtml(status)}" ${order.status === status ? "selected" : ""}>
                  ${escapeHtml(status)}
                </option>
              `).join("")}
            </select>
          </label>
          <button class="secondary-button" data-save-status="${escapeHtml(order.id)}">Save status</button>
        </div>
      ` : ""}
      ${state.account.role === "agent" && order.status === "Out for delivery" ? `<section class="agent-contact"><strong>Student handover code required</strong><p class="tiny muted">Ask the student to show the four-character code on their order dashboard. Enter it only after handing over the food.</p><form data-delivery-code-order="${escapeHtml(order.id)}" class="order-actions"><label>Four-digit code<input name="deliveryCode" type="text" minlength="4" maxlength="4" pattern="[A-Za-z0-9]{4}" autocomplete="off" autocapitalize="characters" required placeholder="e.g. A7K2"></label><button class="primary-button" type="submit">Verify code &amp; complete delivery</button><p class="muted" data-delivery-code-message role="status"></p></form></section>` : ""}
      ${state.account.role === "admin" && state.account.isSuperAdmin && order.pickupCodeLocked ? '<section class="tracking-alert"><strong>Pickup verification locked</strong><p>Five incorrect pickup codes were entered. Review the order with the restaurant before resetting.</p><button type="button" class="secondary-button" data-reset-pickup-code="' + escapeHtml(order.id) + '">Reset pickup verification</button></section>' : ""}
      ${renderStudentRating(order)}
    </article>
  `;
}

let restaurantOrderRefreshInProgress = false;
let lastRestaurantOrdersSnapshot = "";
let lastRestaurantOperationsSnapshot = "";
function syncRestaurantAvailabilityPanel(operations) {
  if (!operations || state.account?.role !== "restaurant") return;
  state.restaurantOperations = operations;
  const accepting = operations.online === true && operations.ordersPaused !== true;
  const heading = document.querySelector(".restaurant-operations-heading");
  if (heading) {
    const title = heading.querySelector("h2");
    const description = heading.querySelector("p");
    const pill = heading.querySelector(".restaurant-availability-pill");
    if (title) title.textContent = accepting ? "You are accepting orders" : operations.ordersPaused ? "Incoming orders are paused" : "Your restaurant is offline";
    if (description) description.textContent = accepting ? "Students can currently place orders from your restaurant." : operations.ordersPaused ? "Students cannot place new orders until you resume." : "Your restaurant is not accepting new orders until you go online.";
    if (pill) {
      pill.textContent = accepting ? "ONLINE" : operations.ordersPaused ? "PAUSED" : "OFFLINE";
      pill.classList.toggle("is-open", accepting);
      pill.classList.toggle("is-closed", !accepting);
    }
  }
  const actions = document.querySelector(".restaurant-operations-actions");
  if (actions) {
    const reasons = [["high-demand","High order volume"],["temporary-closure","Temporary closure"],["stock-check","Checking food stock"],["staff-shortage","Staff shortage"],["other","Other reason"]];
    const pauseReason = reasons.find(([value]) => value === operations.pauseReason)?.[1] || "Other reason";
    actions.innerHTML = '<button type="button" id="toggleRestaurantOnline" class="' + (operations.online ? "danger-button" : "primary-button") + '">' + (operations.online ? "Go offline" : "Go online") + '</button>' +
      (operations.online && !operations.ordersPaused
        ? '<label class="restaurant-pause-reason">Pause reason<select id="restaurantPauseReason">' + reasons.map(([value,label]) => '<option value="' + value + '">' + label + '</option>').join("") + '</select></label><button type="button" class="secondary-button" id="toggleRestaurantPause">⏸ Pause incoming orders</button>'
        : operations.online && operations.ordersPaused
          ? '<p class="muted">Pause reason: ' + escapeHtml(pauseReason) + '</p><button type="button" class="primary-button" id="toggleRestaurantPause">▶ Resume incoming orders</button>'
          : '<button type="button" class="secondary-button" disabled title="Go online before pausing orders">⏸ Pause incoming orders</button>');
  }
}
async function refreshRestaurantOrdersInBackground(force = false) {
  if (state.account?.role !== "restaurant" || restaurantOrderRefreshInProgress) return;
  if (!force && (document.visibilityState !== "visible" || Date.now() < dashboardInteractionUntil || ["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement?.tagName))) return;
  if (!document.getElementById("restaurant-section-incoming")) return;
  restaurantOrderRefreshInProgress = true;
  try {
    const [orderData, agentData, operationsData] = await Promise.all([
      api("/api/orders", { cache: "no-store" }),
      api("/api/agents/available", { cache: "no-store" }).catch(() => ({ agents: state.availableAgents || [] })),
      api("/api/restaurant/operations", { cache: "no-store" }).catch(() => null)
    ]);
    if (state.account?.role !== "restaurant") return;
    if (!force && (Date.now() < dashboardInteractionUntil || ["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement?.tagName))) return;
    if (operationsData?.operations) {
      const operationsSnapshot = JSON.stringify(operationsData.operations);
      if (operationsSnapshot !== lastRestaurantOperationsSnapshot) {
        lastRestaurantOperationsSnapshot = operationsSnapshot;
        syncRestaurantAvailabilityPanel(operationsData.operations);
      }
    }
    const orders = Array.isArray(orderData.orders) ? orderData.orders : []; state.availableAgents = Array.isArray(agentData.agents) ? agentData.agents : [];
    const snapshot = JSON.stringify(orders.map(order => [order.id, order.status, order.assignedAgentId, order.updatedAt, order.paymentStatus, order.deliveredAt, order.completedAt, order.total]));
    if (!force && snapshot === lastRestaurantOrdersSnapshot) return; lastRestaurantOrdersSnapshot = snapshot;
    const awaitingPayments = orders.filter(order => order.paymentMethod === "bank_transfer" && order.paymentStatus !== "Paid — bank transfer verified" && (Boolean(order.paymentReceiptDataUrl) || Boolean(order.paymentReceiptUnavailable)));
    const receiptArchive = orders.filter(order => order.paymentMethod === "bank_transfer" && order.paymentStatus === "Paid — bank transfer verified" && (Boolean(order.paymentReceiptDataUrl) || Boolean(order.paymentReceiptUnavailable)));
    const groups = {
      "awaiting-payments": awaitingPayments,
      "payment-receipts": receiptArchive,
      incoming: orders.filter(order => order.status === "Confirmed" || (order.status === "Awaiting payment" && !awaitingPayments.some(item => item.id === order.id))),
      preparing: orders.filter(order => order.status === "Preparing"),
      pickup: orders.filter(order => ["Ready for pickup", "Out for delivery"].includes(order.status)),
      completed: orders.filter(order => ["Completed", "Cancelled"].includes(order.status))
    };
    for (const [key, list] of Object.entries(groups)) {
      const section = document.getElementById("restaurant-section-" + key); if (!section) continue;
      const count = section.querySelector(".count-pill"); if (count) count.textContent = String(list.length);
      const oldContent = section.querySelector(".order-list, .empty-state"); if (!oldContent) continue;
      const replacement = document.createElement("div"); replacement.className = list.length ? "order-list" : "empty-state compact-empty";
      replacement.innerHTML = list.length ? (key === "payment-receipts" ? list.map(order => '<article class="order-card"><div class="dashboard-section-heading"><div><span class="eyebrow">PAYMENT RECEIPT ARCHIVE</span><h3>' + escapeHtml(order.orderNumber || order.id) + '</h3><p>' + escapeHtml(order.customerName || "Student") + ' · ' + money(order.total) + '</p></div><span class="status-pill">Payment verified</span></div><p>Transaction reference: <strong>' + escapeHtml(order.transactionReference || "—") + '</strong></p><p>Confirmed: ' + escapeHtml(order.paymentVerification?.verifiedAt ? new Date(order.paymentVerification.verifiedAt).toLocaleString() : order.paidAt ? new Date(order.paidAt).toLocaleString() : "—") + '</p>' + (order.paymentReceiptDataUrl ? renderPaymentReceiptPreview(order, 420) : '<p class="muted">Receipt file is unavailable. Contact Ultimate Admin if it needs to be restored.</p>') + '</article>').join("") : list.map(renderOrderCard).join("")) : "No " + key + " records right now.";
      oldContent.replaceWith(replacement);
    }
    const metrics = document.querySelector("#dashboardContent .restaurant-metrics"); if (metrics) { const completed = orders.filter(order => order.status === "Completed"); const sales = completed.reduce((sum, order) => sum + Number(order.total || 0), 0); const values = [[groups.incoming.length, "Awaiting action"], [groups.preparing.length, "In the kitchen"], [groups.pickup.length, "Agent coordination"], [money(sales), completed.length + " completed orders"]]; metrics.querySelectorAll("article").forEach((article, index) => { if (!values[index]) return; const strong = article.querySelector("strong"), small = article.querySelector("small"); if (strong) strong.textContent = String(values[index][0]); if (small) small.textContent = values[index][1]; }); }
  } catch (error) { console.warn("Background restaurant order refresh failed:", error); } finally { restaurantOrderRefreshInProgress = false; }
}
document.addEventListener("submit", async event => {
  const form = event.target.closest("form[data-delivery-code-order]");
  if (!form) return;
  event.preventDefault();
  const input = form.elements.deliveryCode;
  const button = form.querySelector('button[type="submit"]');
  const message = form.querySelector("[data-delivery-code-message]");
  button.disabled = true;
  if (message) message.textContent = "Verifying handover code…";
  try {
    const orderId = form.dataset.deliveryCodeOrder;
    await api(`/api/orders/${encodeURIComponent(orderId)}/status`, { method: "PATCH", body: JSON.stringify({ status: "Completed", deliveryCode: input.value }) });
    if (message) message.textContent = "Code verified. Delivery completed.";
    showToast("Handover code verified. Delivery completed.");
    await loadDashboard();
  } catch (error) {
    if (message) message.textContent = error.message || "Could not verify the code.";
  } finally { button.disabled = false; }
});

async function loadRestaurantRatings() {
  const summary = $("#restaurantRatingsSummary"), reviews = $("#restaurantRecentReviews");
  if (!summary || !reviews) return;
  try {
    const data = await api("/api/ratings/summary");
    const restaurant = (data.restaurants || [])[0];
    summary.innerHTML = '<article><span>Restaurant rating</span><strong>' + (restaurant && restaurant.average != null ? '★ ' + Number(restaurant.average).toFixed(1) + '/5' : 'Not rated yet') + '</strong><small>' + Number(restaurant?.count || 0) + ' student review(s)</small></article><article><span>Rated orders</span><strong>' + Number(data.totalReviews || 0) + '</strong><small>Completed orders reviewed</small></article>';
    const recent = (data.reviews || []).slice(0, 10);
    reviews.innerHTML = recent.length ? recent.map(review => '<article class="order-card"><strong>' + escapeHtml(review.restaurantName || 'Restaurant') + ' · ' + (review.restaurantRating ? '★ ' + review.restaurantRating + '/5' : 'No restaurant score') + '</strong><p class="muted">Student: ' + escapeHtml(review.studentName || 'Student') + ' · Order ' + escapeHtml(review.orderId || '—') + '</p>' + (review.agentRating ? '<p>Delivery agent rating: ★ ' + escapeHtml(review.agentRating) + '/5</p>' : '') + ((review.foodRatings || []).length ? '<p>Food: ' + review.foodRatings.map(food => escapeHtml(food.itemName) + ' ★ ' + escapeHtml(food.rating) + '/5').join(' · ') + '</p>' : '') + (review.restaurantComment ? '<p><strong>Restaurant/food feedback:</strong> ' + escapeHtml(review.restaurantComment) + '</p>' : '') + '<small class="muted">Delivered: ' + escapeHtml(review.deliveredAt ? new Date(review.deliveredAt).toLocaleString() : 'Time not recorded') + ' · Rated: ' + escapeHtml(review.ratedAt ? new Date(review.ratedAt).toLocaleString() : '—') + '</small></article>').join('') : '<div class="empty-state compact-empty">No student ratings yet. Ratings appear here after students review completed orders.</div>';
  } catch (error) { summary.innerHTML = '<p class="muted">' + escapeHtml(error.message || 'Could not load ratings.') + '</p>'; }
}
document.addEventListener("click",async event=>{
 const accept=event.target instanceof Element?event.target.closest("[data-accept-collection]"):null;
 if(accept){accept.disabled=true;try{const r=await fetch("/api/agent/assignments/"+encodeURIComponent(accept.dataset.acceptCollection)+"/accept",{method:"POST",credentials:"same-origin",headers:{"Content-Type":"application/json"},body:"{}"});const d=await r.json().catch(()=>({}));if(!r.ok)throw Error(d.error||"Could not accept collection assignment.");showToast("Accepted. Your verified account is now available to the student.");await loadDashboard();}catch(e){showToast(e.message);}finally{accept.disabled=false;}return;}
 const confirm=event.target instanceof Element?event.target.closest("[data-confirm-merchant-settlement]"):null;
 const dispute=event.target instanceof Element?event.target.closest("[data-dispute-merchant-settlement]"):null;
 if(confirm||dispute){const button=confirm||dispute,id=button.dataset.confirmMerchantSettlement||button.dataset.disputeMerchantSettlement,decision=confirm?"confirmed":"disputed",reason=decision==="disputed"?(prompt("Explain why the settlement is disputed:")||""):"";if(decision==="disputed"&&reason.trim().length<5)return showToast("Enter a reason of at least 5 characters.");button.disabled=true;try{const r=await fetch("/api/orders/"+encodeURIComponent(id)+"/merchant-settlement/confirm",{method:"POST",credentials:"same-origin",headers:{"Content-Type":"application/json"},body:JSON.stringify({decision,reason})});const d=await r.json().catch(()=>({}));if(!r.ok)throw Error(d.error||"Could not update settlement.");showToast(d.message||"Settlement updated.");await loadDashboard();}catch(e){showToast(e.message);}finally{button.disabled=false;}return;}
});
document.addEventListener("submit",async event=>{
 const form=event.target instanceof Element?event.target.closest("form[data-agent-merchant-settlement]"):null;if(!form)return;
 event.preventDefault();const button=form.querySelector("button[type=submit]"),status=form.querySelector("[data-settlement-status]");button.disabled=true;
 try{const file=form.elements.receipt.files[0];if(!file)throw Error("Choose the transfer receipt.");const base64=await new Promise((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(String(reader.result).split(",")[1]||"");reader.onerror=reject;reader.readAsDataURL(file);});
 const r=await fetch("/api/agent/orders/"+encodeURIComponent(form.dataset.agentMerchantSettlement)+"/merchant-settlement",{method:"POST",credentials:"same-origin",headers:{"Content-Type":"application/json"},body:JSON.stringify({transferReference:form.elements.transferReference.value,mimeType:file.type,receiptDataBase64:base64})});const d=await r.json().catch(()=>({}));if(!r.ok)throw Error(d.error||"Could not submit settlement.");status.textContent=d.message||"Submitted.";await loadDashboard();
 }catch(e){status.textContent=e.message;}finally{button.disabled=false;}
});
document.addEventListener("click", async event => {
  const verifyButton = event.target instanceof Element ? event.target.closest("[data-bank-verify]") : null;
  if (verifyButton) {
    const orderId = verifyButton.dataset.bankVerify;
    const card = verifyButton.closest(".order-card");
    const reference = card?.querySelector("[data-bank-reference]")?.value?.trim() || "";
    const file = card?.querySelector("[data-bank-receipt]")?.files?.[0];
    if (!reference || !file) { showToast("Enter the transaction reference and choose a receipt image or PDF first."); return; }
    if (!confirm("Have you transferred the exact amount to the approved merchant account? This submits your receipt for the restaurant to check; it does not mark the order as paid.")) return;
    if (!["image/jpeg", "image/png", "image/webp", "application/pdf"].includes(file.type) || file.size > 5 * 1024 * 1024) { showToast("Use a JPG, PNG, WEBP or PDF receipt up to 5 MB."); return; }
    verifyButton.disabled = true; verifyButton.textContent = "Uploading receipt…";
    try {
      const dataUrl = await new Promise((resolve, reject) => { const reader = new FileReader(); reader.onload = () => resolve(String(reader.result)); reader.onerror = () => reject(new Error("Could not read the receipt file.")); reader.readAsDataURL(file); });
      const result = await api("/api/orders/" + encodeURIComponent(orderId) + "/bank-transfer/submit", { method: "POST", body: JSON.stringify({ transactionReference: reference, mimeType: file.type, fileName: file.name, receiptDataBase64: dataUrl.split(",")[1] || "" }) });
      showToast(result.message || "Receipt submitted for verification."); await trackOrder(orderId);
    } catch (error) { showToast(error.message || "Could not submit the receipt."); verifyButton.disabled = false; verifyButton.textContent = "I Have Transferred the Money"; }
    return;
  }
  const merchantDecision = event.target instanceof Element ? event.target.closest("[data-bank-decision]") : null;
  if (merchantDecision) {
    const decision = merchantDecision.dataset.bankDecision;
    const orderId = merchantDecision.dataset.bankOrder;
    const reason = decision === "not_received" ? (prompt("Why was this transfer not received?") || "") : "";
    if (decision === "not_received" && reason.trim().length < 5) return showToast("Enter a reason of at least 5 characters.");
    if (!confirm(decision === "received" ? "Have you checked your bank account and confirmed the actual credit?" : decision === "not_received" ? "Reject this transfer because no credit arrived?" : "Flag this transfer for Ultimate Admin investigation?")) return;
    merchantDecision.disabled = true;
    try { const result = await api("/api/orders/" + encodeURIComponent(orderId) + "/bank-transfer/verify", { method: "POST", body: JSON.stringify({ decision, reason }) }); showToast(result.message); await loadDashboard(); }
    catch (error) { showToast(error.message); merchantDecision.disabled = false; }
    return;
  }
  const adminOverride = event.target instanceof Element ? event.target.closest("[data-bank-override]") : null;
  if (adminOverride) {
    const decision = adminOverride.dataset.bankOverride;
    const orderId = adminOverride.dataset.bankOrder;
    const reason = prompt("Enter the reason for this Ultimate Admin override (at least 10 characters):") || "";
    if (reason.trim().length < 10) return showToast("A reason of at least 10 characters is required.");
    if (!confirm("Record this admin payment override?")) return;
    adminOverride.disabled = true;
    try { const result = await api("/api/superadmin/orders/" + encodeURIComponent(orderId) + "/bank-transfer/override", { method: "POST", body: JSON.stringify({ decision, reason }) }); showToast(result.message); await loadDashboard(); }
    catch (error) { showToast(error.message); adminOverride.disabled = false; }
    return;
  }
});
document.addEventListener("click", event => {
  const menuToggle = event.target.closest("#mobileMenuToggle");
  if (menuToggle) {
    const nav = document.getElementById("mainNavActions");
    const isOpen = menuToggle.getAttribute("aria-expanded") === "true";
    menuToggle.setAttribute("aria-expanded", String(!isOpen));
    menuToggle.setAttribute("aria-label", isOpen ? "Open navigation menu" : "Close navigation menu");
    nav?.classList.toggle("mobile-menu-open", !isOpen);
    return;
  }
  const navLink = event.target.closest("#mainNavActions a, #mainNavActions button");
  if (navLink && !navLink.matches("#notificationToggle")) {
    const toggle = document.getElementById("mobileMenuToggle");
    if (toggle && window.matchMedia("(max-width: 760px)").matches) {
      toggle.setAttribute("aria-expanded", "false");
      toggle.setAttribute("aria-label", "Open navigation menu");
      document.getElementById("mainNavActions")?.classList.remove("mobile-menu-open");
    }
  }
});
document.addEventListener("click", async event => {
  const button = event.target instanceof Element ? event.target.closest("#toggleRestaurantPause") : null;
  if (!button) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  if (button.disabled) return;

  const ordersPaused = !Boolean(state.restaurantOperations?.ordersPaused);
  const reason = document.getElementById("restaurantPauseReason")?.value || "other";
  const payload = ordersPaused ? { ordersPaused: true, pauseReason: reason } : { ordersPaused: false };
  const message = document.getElementById("restaurantAvailabilityMessage");
  button.disabled = true;
  button.textContent = ordersPaused ? "Pausing orders…" : "Resuming orders…";
  if (message) {
    message.className = "restaurant-operations-note";
    message.textContent = ordersPaused ? "Saving pause status…" : "Saving resume status…";
  }
  try {
    const result = await api("/api/restaurant/operations", {
      method: "PATCH",
      body: JSON.stringify(payload),
      cache: "no-store"
    });
    if (!result.operations || result.operations.ordersPaused !== ordersPaused) {
      throw new Error("The server did not confirm the incoming-order status change.");
    }
    lastRestaurantOperationsSnapshot = JSON.stringify(result.operations);
    syncRestaurantAvailabilityPanel(result.operations);
    await refreshPublicMenu();
    await loadDashboard();
    const status = document.getElementById("restaurantAvailabilityMessage");
    if (status) {
      status.className = "restaurant-operations-note success";
      status.textContent = result.message || (ordersPaused ? "Incoming orders are paused." : "Incoming orders have resumed.");
    }
    showToast(result.message || (ordersPaused ? "Incoming orders paused." : "Incoming orders resumed."));
  } catch (error) {
    const status = document.getElementById("restaurantAvailabilityMessage");
    if (status) {
      status.className = "restaurant-operations-note error";
      status.textContent = error.message || "Could not change incoming-order status.";
    }
    showToast(error.message || "Could not change incoming-order status.");
    button.disabled = false;
    button.textContent = ordersPaused ? "⏸ Pause incoming orders" : "▶ Resume incoming orders";
  }
}, true);

/* Keep restaurant availability clicks independent of dashboard rendering. */
document.addEventListener("click", async event => {
  const target = event.target;
  const button = target instanceof Element ? target.closest("#toggleRestaurantOnline") : null;
  if (!button) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  if (button.disabled) return;

  const online = !Boolean(state.restaurantOperations?.online);
  const message = $("#restaurantAvailabilityMessage");
  button.disabled = true;
  button.textContent = online ? "Going online…" : "Going offline…";
  if (message) { message.className = "restaurant-operations-note"; message.textContent = online ? "Connecting and saving your online status…" : "Connecting and saving your offline status…"; }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 20000);
  try {
    const result = await api("/api/restaurant/operations", {
      method: "PATCH",
      body: JSON.stringify({ online }),
      signal: controller.signal,
      cache: "no-store"
    });
    if (!result.operations || result.operations.online !== online) {
      throw new Error("The server did not confirm the restaurant's online status change.");
    }
    lastRestaurantOperationsSnapshot = JSON.stringify(result.operations);
    syncRestaurantAvailabilityPanel(result.operations);
    showToast(result.message || (online ? "Your restaurant is now online." : "Your restaurant is now offline."));
    await refreshPublicMenu();
    await loadDashboard();
  } catch (error) {
    const messageText = error.name === "AbortError"
      ? "The server did not confirm the change within 20 seconds. Refresh your dashboard before trying again."
      : (error.message || "Could not update restaurant availability.");
    showToast(messageText);
    const status = $("#restaurantAvailabilityMessage");
    if (status) { status.className = "restaurant-operations-note error"; status.textContent = messageText; }
    button.disabled = false;
    button.textContent = state.restaurantOperations?.online ? "Go offline" : "Go online";
  } finally {
    clearTimeout(timeout);
  }
}, true);

function renderMenuRow(item = {}) {
  const image = typeof item.image === "string" && item.image.startsWith("data:image/") ? item.image : "";
  return `<div class="menu-editor-row" data-menu-row>
    <input type="hidden" name="id" value="${escapeHtml(item.id || "")}">
    <label>Item name<input name="name" required minlength="2" maxlength="80" value="${escapeHtml(item.name || "")}" placeholder="e.g. Jollof rice"></label>
    <label>Price (₦)<input name="price" required type="number" min="1" max="1000000" step="1" value="${Number(item.price) || ""}" placeholder="2500"></label>
    <label>Category<input name="category" maxlength="40" value="${escapeHtml(item.category || "Meals")}" placeholder="Meals, Drinks…"></label>
    <div class="menu-item-photo-field"><label>Food picture <span class="muted">(optional)</span><input name="imageFile" type="file" accept="image/jpeg,image/png,image/webp,image/gif" data-menu-image-file aria-label="Upload a picture for ${escapeHtml(item.name || "this food item")}"></label><input type="hidden" name="image" value="${escapeHtml(image)}"><div class="menu-item-image-preview ${image ? "has-image" : ""}" data-menu-image-preview>${image ? `<img src="${escapeHtml(image)}" alt="Food item preview">` : '<span>📷 No picture yet</span>'}</div><button type="button" class="menu-remove-photo" data-remove-menu-image ${image ? "" : "hidden"}>Remove picture</button></div>
    <label class="menu-available"><input name="available" type="checkbox" ${item.available === false ? "" : "checked"}> Available for orders</label>
    <button class="menu-remove" type="button" data-remove-menu-item aria-label="Remove item">Remove item</button>
  </div>`;
}
async function compressMenuImage(file) {
  if (!file || !["image/jpeg","image/png","image/webp","image/gif"].includes(file.type)) throw new Error("Choose a JPG, PNG, WEBP, or GIF image.");
  if (file.size > 12*1024*1024) throw new Error("Choose an image smaller than 12 MB.");
  const source = await new Promise((resolve,reject)=>{const r=new FileReader();r.onload=()=>resolve(r.result);r.onerror=()=>reject(new Error("Could not read this picture."));r.readAsDataURL(file);});
  const pic = await new Promise((resolve,reject)=>{const im=new Image();im.onload=()=>resolve(im);im.onerror=()=>reject(new Error("This picture could not be opened. Try a JPG or PNG."));im.src=source;});
  const scale=Math.min(1,900/Math.max(pic.naturalWidth,pic.naturalHeight)), canvas=document.createElement("canvas");
  canvas.width=Math.max(1,Math.round(pic.naturalWidth*scale));canvas.height=Math.max(1,Math.round(pic.naturalHeight*scale));
  const ctx=canvas.getContext("2d");if(!ctx)throw new Error("Image editing is not supported in this browser.");
  ctx.fillStyle="#fff";ctx.fillRect(0,0,canvas.width,canvas.height);ctx.drawImage(pic,0,0,canvas.width,canvas.height);
  let quality=.78,data=canvas.toDataURL("image/jpeg",quality);
  while(data.length>420000&&quality>.42){quality-=.08;data=canvas.toDataURL("image/jpeg",quality);}
  if(data.length>420000)throw new Error("Please choose a smaller image.");return data;
}
document.addEventListener("change",async event=>{
  const picker=event.target.closest("[data-menu-image-file]");if(!picker)return;
  const row=picker.closest("[data-menu-row]"),preview=row?.querySelector("[data-menu-image-preview]"),hidden=row?.querySelector('[name="image"]'),remove=row?.querySelector("[data-remove-menu-image]"),file=picker.files?.[0];
  if(!file||!row||!preview||!hidden)return;
  preview.innerHTML="<span>Preparing picture…</span>";preview.classList.remove("has-image");picker.disabled=true;
  try{const data=await compressMenuImage(file);hidden.value=data;preview.innerHTML='<img alt="Food item preview">';preview.querySelector("img").src=data;preview.classList.add("has-image");if(remove)remove.hidden=false;}
  catch(error){picker.value="";preview.innerHTML="<span>📷 No picture yet</span>";hidden.value="";if(remove)remove.hidden=true;showToast(error.message||"Could not add this picture.");}
  finally{picker.disabled=false;}
});

function renderMenuManagerAfterSave() {
  const old = document.querySelector(".restaurant-menu-manager");
  if (old) old.remove();
  renderRestaurantMenuManager();
}

let restaurantPickupMap = null;
let restaurantPickupMarker = null;
let restaurantPickupMapReady = false;

function loadLeaflet() {
  if (window.L) return Promise.resolve();
  if (window.__cocLeafletPromise) return window.__cocLeafletPromise;
  window.__cocLeafletPromise = new Promise((resolve, reject) => {
    if (!document.querySelector('link[data-coc-leaflet]')) {
      const css = document.createElement("link");
      css.rel = "stylesheet";
      css.href = "https://unpkg.com/leaflet@1.9.4/dist/leaflet.css";
      css.dataset.cocLeaflet = "1";
      document.head.appendChild(css);
    }
    const script = document.createElement("script");
    script.src = "https://unpkg.com/leaflet@1.9.4/dist/leaflet.js";
    script.onload = resolve;
    script.onerror = () => reject(new Error("Map could not load. Check your internet connection and try again."));
    document.head.appendChild(script);
  });
  return window.__cocLeafletPromise;
}

function setRestaurantPickupPin(latitude, longitude, zoom = 17) {
  const lat = Number(latitude), lon = Number(longitude);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;
  $("#restaurantPickupLatitude").value = lat.toFixed(6);
  $("#restaurantPickupLongitude").value = lon.toFixed(6);
  $("#restaurantPickupCoordinates").textContent = lat.toFixed(6) + ", " + lon.toFixed(6);
  if (restaurantPickupMapReady && restaurantPickupMap) {
    const point = [lat, lon];
    if (!restaurantPickupMarker) restaurantPickupMarker = window.L.marker(point).addTo(restaurantPickupMap);
    else restaurantPickupMarker.setLatLng(point);
    restaurantPickupMap.setView(point, zoom);
  }
}

async function initRestaurantPickupMap(restaurant) {
  const mapElement = $("#restaurantPickupMap");
  if (!mapElement) return;
  const initialLat = Number(restaurant.latitude);
  const initialLon = Number(restaurant.longitude);
  const hasPin = restaurant.latitude !== null && restaurant.latitude !== undefined &&
    restaurant.longitude !== null && restaurant.longitude !== undefined &&
    Number.isFinite(initialLat) && Number.isFinite(initialLon);
  try {
    await loadLeaflet();
    if (!$("#restaurantPickupMap")) return;
    restaurantPickupMap = window.L.map("restaurantPickupMap").setView(
      hasPin ? [initialLat, initialLon] : [9.0820, 8.6753], hasPin ? 16 : 6
    );
    window.L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
      maxZoom: 19,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a>'
    }).addTo(restaurantPickupMap);
    restaurantPickupMap.on("click", event => setRestaurantPickupPin(event.latlng.lat, event.latlng.lng, 17));
    restaurantPickupMapReady = true;
    if (hasPin) setRestaurantPickupPin(initialLat, initialLon, 16);
    setTimeout(() => restaurantPickupMap && restaurantPickupMap.invalidateSize(), 100);
  } catch (error) {
    const status = $("#restaurantPickupMapMessage");
    if (status) status.textContent = error.message;
  }
}

function showRestaurantDashboardPanel(targetId) {
  const dashboard = document.getElementById("dashboardContent");
  if (!dashboard || state.account?.role !== "restaurant") return;
  dashboard.querySelectorAll(".restaurant-view-panel").forEach(panel => {
    panel.hidden = panel.id !== targetId;
  });
  const target = document.getElementById(targetId);
  if (target) target.scrollIntoView({ behavior: "smooth", block: "start" });
}

function renderRestaurantMenuManager() {
  if (!state.account || state.account.role !== "restaurant") return;
  const restaurant = state.restaurants.find(item => item.id === state.account.restaurantId);
  if (!restaurant) return;
  const container = document.createElement("section");
  container.className = "restaurant-menu-manager restaurant-view-panel";
  container.hidden = true;
  container.id = "restaurantMenuManager";
  container.innerHTML = `
    <section class="restaurant-location-manager">
      <div class="dashboard-section-heading"><div><span class="eyebrow">PICKUP POINT</span><h2>Restaurant location</h2><p>Save written pickup instructions and set the exact GPS pin so the nearest available agent can find your restaurant.</p></div></div>
      <form id="restaurantLocationForm">
        <label for="restaurantLocationInput">Restaurant location / pickup instructions</label>
        <input id="restaurantLocationInput" name="location" maxlength="180" value="${escapeHtml(restaurant.location || "")}" placeholder="e.g. Student Centre, Block B, beside the library">
        <div class="menu-editor-actions"><button type="submit" class="primary-button" id="saveRestaurantLocation">Save address</button><span id="restaurantLocationMessage" class="muted" role="status"></span></div>
      </form>
      <div class="pickup-gps-tools">
        <h3>Exact pickup GPS</h3>
        <p class="muted">Tap Use my GPS while standing at the restaurant, or click anywhere on the map to place or adjust the pickup pin.</p>
        <div id="restaurantPickupMap" class="restaurant-pickup-map" role="application" aria-label="Click the map to choose the restaurant pickup point"></div>
        <input type="hidden" id="restaurantPickupLatitude" value="${restaurant.latitude ?? ""}">
        <input type="hidden" id="restaurantPickupLongitude" value="${restaurant.longitude ?? ""}">
        <p class="muted">Selected coordinates: <strong id="restaurantPickupCoordinates">${restaurant.latitude != null && restaurant.longitude != null ? escapeHtml(Number(restaurant.latitude).toFixed(6)+", "+Number(restaurant.longitude).toFixed(6)) : "No pickup pin saved yet"}</strong></p>
        <div class="menu-editor-actions"><button type="button" class="secondary-button" id="restaurantUseGps">Use my GPS</button><button type="button" class="primary-button" id="saveRestaurantPickupPin">Save pickup pin</button><span id="restaurantPickupMapMessage" class="muted" role="status"></span></div>
      </div>
    </section>
    <div id="restaurantMenuEditor" hidden>
      <div class="dashboard-section-heading"><div><span class="eyebrow">YOUR MENU</span><h2>Manage food and prices</h2><p>Add up to 70 items and mark anything unavailable as sold out.</p></div><span class="count-pill" id="menuItemCount">${restaurant.items.length}/70 items</span></div>
      <form id="restaurantMenuForm" tabindex="-1" aria-label="Add and edit food items">
        <div id="restaurantMenuRows">${restaurant.items.map(item => renderMenuRow(item)).join("")}</div>
        <div class="menu-editor-actions"><button type="button" class="secondary-button" id="addMenuItem" ${restaurant.items.length >= 70 ? "disabled" : ""}>＋ Add item</button><button type="submit" class="primary-button" id="saveRestaurantMenu">Save menu</button></div>
        <p id="restaurantMenuMessage" class="muted" role="status"></p>
      </form>
    </div>`;
  $("#dashboardContent").prepend(container);
}

function renderRestaurantPaymentSettingsPanel() {
  if (!state.account || !["restaurant", "business"].includes(state.account.role) || document.getElementById("restaurantPaymentSettingsPanel")) return;
  const panel = document.createElement("section");
  panel.className = "order-card";
  panel.id = "restaurantPaymentSettingsPanel";
  panel.style.marginBottom = "18px";
  panel.innerHTML = '<div class="dashboard-section-heading"><div><span class="eyebrow">DIRECT BANK TRANSFER · PAYMENT SETTINGS</span><h2>Add / Update Bank Account</h2><p>Enter your bank name, account name and 10-digit account number. Ultimate Admin must approve the details before students can transfer.</p></div></div><form id="restaurantPaymentSettingsForm"><label>Bank name<input name="bankName" maxlength="100" required></label><label>Account name<input name="accountName" maxlength="120" required></label><label>10-digit account number<input name="accountNumber" inputmode="numeric" pattern="[0-9]{10}" maxlength="10" required></label><div class="menu-editor-actions"><button type="submit" class="primary-button">Save bank details</button><span id="restaurantPaymentSettingsMessage" class="muted" role="status"></span></div></form>';
  $("#dashboardContent").prepend(panel);
  const form = panel.querySelector("#restaurantPaymentSettingsForm");
  const message = panel.querySelector("#restaurantPaymentSettingsMessage");
  api("/api/merchant/payment-settings").then(settings => {
    form.elements.bankName.value = settings.bankName || "";
    form.elements.accountName.value = settings.accountName || "";
    form.elements.accountNumber.value = settings.accountNumber || "";
    message.textContent = "Bank account status: " + settings.bankAccountStatus + (settings.rejectionReason ? " · " + settings.rejectionReason : "");
  }).catch(error => { message.textContent = error.message; });
  form.addEventListener("submit", async event => {
    event.preventDefault();
    const button = form.querySelector('button[type="submit"]');
    button.disabled = true;
    try {
      const result = await api("/api/merchant/payment-settings", { method: "PUT", body: JSON.stringify(Object.fromEntries(new FormData(form))) });
      message.textContent = result.message + " Status: " + result.settings.bankAccountStatus;
      showToast(result.message);
    } catch (error) { message.textContent = error.message; }
    finally { button.disabled = false; }
  });
}

let agentLocationWatchId = null;
let agentLocationHeartbeat = null;
let lastAgentLocationSentAt = 0;
let agentLocationSendPromise = Promise.resolve();

async function sendAgentLocation(latitude, longitude, force = false) {
  const now = Date.now();
  if (!force && now - lastAgentLocationSentAt < 8000) return;
  lastAgentLocationSentAt = now;
  agentLocationSendPromise = agentLocationSendPromise.catch(() => {}).then(() =>
    api("/api/agent/location", { method: "PATCH", body: JSON.stringify({ latitude, longitude }) })
  );
  return agentLocationSendPromise;
}
function stopAgentLocationTracking() {
  if (agentLocationWatchId !== null && navigator.geolocation) navigator.geolocation.clearWatch(agentLocationWatchId);
  agentLocationWatchId = null;
  if (agentLocationHeartbeat) clearInterval(agentLocationHeartbeat);
  agentLocationHeartbeat = null;
  lastAgentLocationSentAt = 0;
}
function startAgentLocationTracking() {
  if (!navigator.geolocation) return false;
  if (agentLocationWatchId !== null) return true;
  agentLocationWatchId = navigator.geolocation.watchPosition(position => {
    sendAgentLocation(position.coords.latitude, position.coords.longitude).catch(error => {
      console.warn("Agent GPS update failed:", error.message);
      const status = $("#agentLocationStatus");
      if (status) status.textContent = "GPS update failed. Check your connection and location permission.";
    });
  }, error => {
    const status = $("#agentLocationStatus");
    if (status) status.textContent = error.code === 1
      ? "Location permission was denied. Allow location access to receive nearby pickup offers."
      : "GPS is temporarily unavailable. Check device location settings.";
  }, { enableHighAccuracy: true, maximumAge: 5000, timeout: 15000 });
  agentLocationHeartbeat = setInterval(() => {
    if (document.visibilityState !== "visible") return;
    navigator.geolocation.getCurrentPosition(position => {
      sendAgentLocation(position.coords.latitude, position.coords.longitude, true).catch(error => {
        console.warn("Agent GPS heartbeat failed:", error.message);
      });
    }, () => {}, { enableHighAccuracy: true, maximumAge: 5000, timeout: 12000 });
  }, 25000);
  return true;
}
async function setAgentAvailability(online) {
  const status = $("#agentLocationStatus");
  const button = $("#toggleAgentAvailability");
  if (button) { button.disabled = true; button.textContent = online ? "Getting GPS…" : "Going offline…"; }
  try {
    if (online) {
      if (!navigator.geolocation) throw new Error("This browser does not support GPS location.");
      const position = await new Promise((resolve, reject) => navigator.geolocation.getCurrentPosition(resolve, error => {
        reject(new Error(error.code === 1
          ? "Allow location access in your browser settings before going online."
          : "Could not get your GPS location. Check device location settings and try again."));
      }, { enableHighAccuracy: true, maximumAge: 5000, timeout: 15000 }));
      await sendAgentLocation(position.coords.latitude, position.coords.longitude, true);
      await api("/api/agent/availability", { method: "PATCH", body: JSON.stringify({ online: true }) });
      state.agentOnline = true;
      startAgentLocationTracking();
      if (status) status.textContent = "Online · GPS updates are active while this dashboard is open.";
      showToast("You're online and can receive nearby pickup offers.");
    } else {
      await api("/api/agent/availability", { method: "PATCH", body: JSON.stringify({ online: false }) });
      state.agentOnline = false;
      stopAgentLocationTracking();
      if (status) status.textContent = "Offline · your location is no longer shared.";
      showToast("You're now offline.");
    }
    await loadDashboard();
  } catch (error) {
    if (status) status.textContent = error.message;
    showToast(error.message);
  } finally {
    const currentButton = $("#toggleAgentAvailability");
    if (currentButton) {
      currentButton.disabled = false;
      currentButton.textContent = state.agentOnline ? "Go offline" : "Go online";
    }
  }
}

let dashboardLoadInProgress = false;
let dashboardReloadRequested = false;
let dashboardInteractionUntil = 0;

// Pause background dashboard rebuilds briefly after a staff member interacts with an order.
// This prevents a timer/focus refresh from replacing the order card they are handling.
function noteDashboardInteraction(event) {
  if (!event.target.closest?.("#dashboardContent")) return;
  dashboardInteractionUntil = Date.now() + 30000;
}
document.addEventListener("pointerdown", noteDashboardInteraction, true);
document.addEventListener("keydown", noteDashboardInteraction, true);
document.addEventListener("input", noteDashboardInteraction, true);


async function loadRestaurantAdApplications() {
 const form=document.getElementById("restaurantAdApplicationForm"),list=document.getElementById("restaurantAdApplicationsList"),status=document.getElementById("restaurantAdApplicationStatus");if(!form||!list)return;
 const destinationType=form.elements.destinationType,targetInput=form.elements.targetUrl,priceRule=document.getElementById("restaurantAdPriceRule");
 const updateHelp=()=>{const external=destinationType.value==="external";targetInput.type=external?"url":"text";targetInput.placeholder=external?"https://your-website.example":"/restaurants.html";if(priceRule)priceRule.textContent=external?"External website: double the normal package price.":"ChowOnCampus page: normal package price.";};
 destinationType.addEventListener("change",updateHelp);updateHelp();
 const render=ads=>{list.innerHTML=ads.length?ads.map(ad=>{const label=ad.status==="approved"?(ad.paymentReceived?"Approved · payment received":"Approved · awaiting payment"):ad.status==="active"?"Active":ad.status==="paused"?"Paused":ad.status==="rejected"?"Rejected":"Pending review";return '<article class="order-card" style="margin:10px 0"><div class="order-top"><div><strong>'+escapeHtml(ad.title)+'</strong><p class="muted">'+escapeHtml(ad.days)+' days · '+money(ad.price)+' · '+(ad.destinationType==="external"?"External website":"ChowOnCampus page")+'</p></div><span class="status">'+escapeHtml(label)+'</span></div><p class="muted">Submitted '+escapeHtml(ad.createdAt?new Date(ad.createdAt).toLocaleString():"recently")+'</p></article>';}).join(""):'<div class="empty-state compact-empty">You have not submitted an advertisement application yet.</div>';};
 try{const data=await api("/api/restaurant/ads",{cache:"no-store"});render(data.ads||[]);}catch(error){list.innerHTML='<p class="error">'+escapeHtml(error.message)+'</p>';}
 const readAdImage=file=>new Promise((resolve,reject)=>{if(!file)return resolve("");if(!["image/jpeg","image/png","image/webp"].includes(file.type))return reject(new Error("Choose a JPG, PNG or WEBP image."));if(file.size>1024*1024)return reject(new Error("Ad images must be 1 MB or smaller."));const reader=new FileReader();reader.onload=()=>resolve(String(reader.result||""));reader.onerror=()=>reject(new Error("Could not read the selected image. Please try again."));reader.readAsDataURL(file);});
 form.addEventListener("submit",async event=>{event.preventDefault();const button=form.querySelector('button[type="submit"]');button.disabled=true;if(status)status.textContent="Submitting your application…";try{const formData=new FormData(form);const payload=Object.fromEntries(formData.entries());payload.imageUrl=await readAdImage(formData.get("imageFile"))||String(payload.imageUrl||"").trim();delete payload.imageFile;if(!payload.imageUrl)throw new Error("Paste an HTTPS image URL or upload a picture from your device.");if(payload.startsAt)payload.startsAt=new Date(payload.startsAt).toISOString();else delete payload.startsAt;const result=await api("/api/restaurant/ads",{method:"POST",body:JSON.stringify(payload)});form.reset();updateHelp();if(status)status.textContent=result.message;const data=await api("/api/restaurant/ads",{cache:"no-store"});render(data.ads||[]);}catch(error){if(status)status.textContent=error.message;}finally{button.disabled=false;}});
}


let lastAgentDashboardSnapshot = "";
let agentBackgroundRefreshInProgress = false;

// Refresh only the agent&#39;s delivery panels. The surrounding dashboard is left
// untouched so scroll position, focus, open controls and in-progress interactions survive.
async function refreshAgentDashboardInBackground(force = false) {
  if (state.account?.role !== "agent" || document.visibilityState !== "visible") return;
  if (!force && (Date.now() < dashboardInteractionUntil || ["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement?.tagName))) return;
  if (agentBackgroundRefreshInProgress) return;
  agentBackgroundRefreshInProgress = true;
  try {
    const [ordersResult, profile] = await Promise.all([
      api("/api/orders", { cache: "no-store" }),
      api("/api/agents/me", { cache: "no-store" })
    ]);
    if (document.visibilityState !== "visible") return;
    if (!force && Date.now() < dashboardInteractionUntil) return;
    const orders = Array.isArray(ordersResult.orders) ? ordersResult.orders : [];
    const account = state.account;
    const active = orders.filter(order => order.assignedAgentId === account.agentId && ["Ready for pickup", "Out for delivery"].includes(order.status));
    const completed = orders.filter(order => order.assignedAgentId === account.agentId && order.status === "Completed");
    const snapshot = JSON.stringify({
      online: Boolean(profile.online),
      active: active.map(order => [order.id, order.status, order.assignedAgentId, order.updatedAt, order.deliveredAt, order.completedAt]),
      completed: completed.slice(0, 10).map(order => [order.id, order.status, order.updatedAt, order.deliveredAt, order.completedAt])
    });
    state.agentProfile = profile;
    state.agentOnline = Boolean(profile.online);
    if (state.agentOnline) startAgentLocationTracking();
    else stopAgentLocationTracking();
    if (snapshot === lastAgentDashboardSnapshot) return;
    lastAgentDashboardSnapshot = snapshot;

    const activePanel = $("#agentActiveDeliveries");
    const historyPanel = $("#agentCompletedDeliveries");
    if (activePanel) {
      const count = activePanel.querySelector(".count-pill");
      if (count) count.textContent = String(active.length);
      const list = activePanel.querySelector(".order-list");
      const empty = activePanel.querySelector(".empty-state");
      if (active.length) {
        const html = '<div class="order-list">' + active.map(renderOrderCard).join("") + '</div>';
        if (list) list.outerHTML = html;
        else if (empty) empty.outerHTML = html;
      } else if (list) {
        list.outerHTML = '<div class="empty-state">You have no active deliveries right now. New assignments will appear here.</div>';
      }
    }
    if (historyPanel) {
      const count = historyPanel.querySelector(".count-pill");
      if (count) count.textContent = String(completed.length);
      const list = historyPanel.querySelector(".order-list");
      const empty = historyPanel.querySelector(".empty-state");
      if (completed.length) {
        const html = '<div class="order-list">' + completed.slice(0, 10).map(renderOrderCard).join("") + '</div>';
        if (list) list.outerHTML = html;
        else if (empty) empty.outerHTML = html;
      } else if (list) {
        list.outerHTML = '<div class="empty-state">No completed deliveries yet.</div>';
      }
    }
    const availability = $("#toggleAgentAvailability");
    if (availability) {
      availability.textContent = state.agentOnline ? "Go offline" : "Go online";
      availability.className = state.agentOnline ? "danger-button" : "primary-button";
    }
    const statusBadge = document.querySelector(".agent-status-panel .status");
    if (statusBadge) statusBadge.textContent = state.agentOnline ? "ONLINE" : "OFFLINE";
    const locationStatus = $("#agentLocationStatus");
    if (locationStatus) locationStatus.textContent = state.agentOnline
      ? "Online · GPS updates are active while this dashboard is open."
      : "Offline · go online when you are ready to receive delivery offers.";
  } catch (error) {
    console.warn("Agent background refresh failed; keeping the current dashboard visible:", error.message);
  } finally {
    agentBackgroundRefreshInProgress = false;
  }
}

let studentOrderRefreshInProgress = false;
let lastStudentOrdersSnapshot = "";

// Students get quiet order-status updates without a page reload. Only the
// Current orders panel is replaced, so the cart, open panels and scroll position
// remain untouched.
async function refreshStudentOrdersInBackground() {
  if (state.account?.role !== "student" || document.visibilityState !== "visible" || studentOrderRefreshInProgress) return;
  const section = document.getElementById("student-current-orders");
  if (!section) return;
  if (Date.now() < dashboardInteractionUntil || section.contains(document.activeElement)) return;
  studentOrderRefreshInProgress = true;
  const sync = document.getElementById("studentOrdersSyncStatus");
  try {
    const result = await api("/api/orders", { cache: "no-store" });
    if (state.account?.role !== "student" || document.visibilityState !== "visible") return;
    const orders = (Array.isArray(result.orders) ? result.orders : []).filter(studentOrderIsVisible);
    const snapshot = JSON.stringify(orders.map(order => [
      order.id, order.status, order.updatedAt, order.paymentStatus,
      order.assignedAgentId, order.deliveredAt, order.completedAt, order.total
    ]));
    if (snapshot !== lastStudentOrdersSnapshot) {
      // If the student started interacting while the request was in flight,
      // leave the current card mounted and apply the update on the next poll.
      if (section.contains(document.activeElement) || Date.now() < dashboardInteractionUntil) return;
      const count = section.querySelector(".count-pill");
      if (count) count.textContent = String(orders.length);
      const oldContent = section.querySelector(".order-list, .empty-state");
      if (oldContent) {
        const replacement = document.createElement("div");
        replacement.className = orders.length ? "order-list" : "empty-state";
        replacement.innerHTML = orders.length
          ? orders.map(renderOrderCard).join("")
          : "You have no active orders. Browse the menu and place your next order!";
        oldContent.replaceWith(replacement);
      }
      lastStudentOrdersSnapshot = snapshot;
      initializeStudentTrackingMaps(orders);
    }
    if (sync) sync.textContent = "Order updates are on · checked just now";
  } catch (error) {
    if (sync) sync.textContent = "Having trouble refreshing · showing your last update";
    console.warn("Student order refresh failed; keeping the current orders visible:", error.message);
  } finally {
    studentOrderRefreshInProgress = false;
  }
}

async function loadDashboard(automatic = false) {
  if (!state.account) { location.href = "/student-login.html"; return; }
  if (automatic && Date.now() < dashboardInteractionUntil) return;
  if (dashboardLoadInProgress) {
    // Never drop an explicit refresh/action-triggered reload. Queue it after the
    // in-flight load finishes so controls cannot remain stale or disabled.
    if (!automatic) dashboardReloadRequested = true;
    return;
  }
  dashboardLoadInProgress = true;

  const account = state.account;
  $("#dashboardTitle").textContent = ({
    admin: "Admin dashboard",
    restaurant: "Restaurant orders",
    business: "Business orders",
    agent: "Delivery dashboard",
    student: "Student account"
  })[account.role] || "Dashboard";
  $("#accountLabel").textContent = `Signed in as ${account.name} · ${account.role}`;

  $("#earningsPanel").innerHTML = "";
  $("#dashboardContent").innerHTML = `<p class="loading">Loading your workspace…</p>`;

  try {
    if (account.role === "admin") {
      const result = await api("/api/agents");
      state.agents = result.agents;
      state.availableAgents = result.agents.filter(agent => agent.online && !agent.activeOrderId);
    } else if (account.role === "restaurant") {
      const result = await api("/api/agents/available");
      state.availableAgents = result.agents;
      state.agents = [];
          } else if (account.role === "agent") {
      state.agents = [];
      state.availableAgents = [];
      state.agentProfile = await api("/api/agents/me");
      state.agentOnline = Boolean(state.agentProfile.online);
      if (state.agentOnline) startAgentLocationTracking();
      else stopAgentLocationTracking();
    } else {
      state.agents = [];
      state.availableAgents = [];
      state.agentProfile = null;
    }


    if (account.role === "restaurant") {
      const verification = await api("/api/restaurant/vendor-verification");
      const vendorChecksComplete = verification.vendor.identityStatus === "verified" &&
        verification.vendor.businessStatus === "verified" &&
        verification.vendor.settlementStatus === "verified";
      const vendorCanReceiveOrders = verification.vendor.status === "approved" && vendorChecksComplete;
      if (!vendorCanReceiveOrders) {
        const vendor = verification.vendor;
        const statusLabel = vendor.status === "rejected"
          ? "Application rejected — action required"
          : vendor.status === "approved"
            ? "Approval checks incomplete — action required"
            : "Pending verification";
        const statusColor = vendor.status === "rejected" ? "#b42318" : "#9a6700";
        const uploaded = new Set((vendor.documents || []).filter(doc => !doc.supersededAt).map(doc => doc.type));
        const documentLabels = { identity: "Owner identity document", "business-proof": "Business / restaurant ownership proof", cac: "CAC certificate", "settlement-proof": "Settlement bank account proof", other: "Additional supporting document" };
        const documentRows = (vendor.documents || []).map(doc => {
          const reviewStatus = doc.supersededAt ? "Replaced" : (doc.reviewStatus || "pending");
          const reviewLabel = reviewStatus === "verified" ? "Verified" : reviewStatus === "rejected" ? "Rejected" : reviewStatus === "replaced" ? "Replaced by a newer upload" : "Awaiting review";
          const reason = reviewStatus === "rejected" && doc.rejectionReason ? `<p class="error" style="margin:6px 0 0"><strong>Why it was rejected:</strong> ${escapeHtml(doc.rejectionReason)}</p>` : "";
          return `<li style="margin:10px 0"><strong>${escapeHtml(documentLabels[doc.type] || doc.type)}</strong> — ${escapeHtml(doc.filename)} <span class="muted">· ${escapeHtml(new Date(doc.uploadedAt).toLocaleDateString())}</span><br><strong>Document status: ${escapeHtml(reviewLabel)}</strong>${reason}</li>`;
        }).join("");
        const missingLabels = verification.requiredDocuments.filter(item => verification.missingDocuments.includes(item.type)).map(item => item.label);
        const rejectedCurrentDocuments = (vendor.documents || []).filter(doc => !doc.supersededAt && doc.reviewStatus === "rejected");
        const rejectedMessage = vendor.status === "rejected" ? `<div class="empty-state" style="border-left:4px solid #b42318"><strong>Reason / reviewer feedback</strong><p>${escapeHtml(vendor.notes || "Please contact ChowOnCampus support for clarification.")}</p><p>Correct the issues, upload the updated documents, then select “Resubmit for review”.</p></div>` : "";
        $("#dashboardContent").innerHTML = `
          <section class="order-card" style="max-width:760px;margin:0 auto;padding:24px">
            <div style="display:flex;align-items:center;gap:12px;flex-wrap:wrap"><span aria-hidden="true" style="font-size:28px">🛡️</span><div><span class="eyebrow">CHOWONCAMPUS PARTNER ONBOARDING</span><h2 style="margin:4px 0">Restaurant verification</h2></div></div>
            <p><span class="status" style="color:${statusColor};font-weight:800">${escapeHtml(statusLabel)}</span></p>
            <h3>Welcome to ChowOnCampus, ${escapeHtml(account.name)}!</h3>
            <p>Your restaurant account has been successfully created. ${vendor.status === "approved" ? "The application decision is approved, but one or more required verification checks are not marked verified. Ordering remains disabled until all three checks are complete." : "Your restaurant is not yet approved to receive orders."}</p>
            <p>${vendor.status === "approved" ? "Please contact ChowOnCampus support so the Ultimate Admin can reconcile the verification records." : "To activate your restaurant, please complete verification by submitting the required documents. Our Ultimate Admin will review your information and update your application status."}</p>
            <div class="restaurant-metrics" style="margin:18px 0"><article><span>Owner identity</span><strong>${escapeHtml(vendor.identityStatus || "pending")}</strong></article><article><span>Business proof</span><strong>${escapeHtml(vendor.businessStatus || "pending")}</strong></article><article><span>Settlement proof</span><strong>${escapeHtml(vendor.settlementStatus || "pending")}</strong></article></div>
            <div class="restaurant-metrics" style="margin:18px 0"><article><span>Account</span><strong>Created</strong><small>Your login is active</small></article><article><span>Order access</span><strong>Disabled</strong><small>Until approval</small></article></div>
            ${rejectedMessage}
            <h3>Verification checklist</h3>
            <ul>${verification.requiredDocuments.map(item => { const complete = uploaded.has(item.type) || (item.type === "business-proof" && uploaded.has("cac")); return `<li>${complete ? "✓" : "○"} ${escapeHtml(item.label)} — <strong>${complete ? "Uploaded" : "Required"}</strong></li>`; }).join("")}</ul>
            ${missingLabels.length ? `<p><strong>Still required:</strong> ${missingLabels.map(escapeHtml).join(", ")}</p>` : '<p class="success"><strong>All required document categories have been uploaded.</strong></p>'}
            <form id="vendorDocumentUploadForm" class="order-card" style="padding:16px;margin:18px 0">
              <h3>Upload / replace a document</h3>
              <label for="vendorDocumentType">Document type</label>
              <select id="vendorDocumentType" name="type" required><option value="identity">Owner identity document</option><option value="business-proof">Business / restaurant ownership proof</option><option value="cac">CAC certificate</option><option value="settlement-proof">Settlement bank account proof</option><option value="other">Other supporting document</option></select>
              <label for="vendorDocumentFile">Choose document (PDF, JPG or PNG; max 4 MB)</label>
              <input id="vendorDocumentFile" name="document" type="file" accept=".pdf,.jpg,.jpeg,.png,application/pdf,image/jpeg,image/png" required>
              <button type="submit" class="primary-button">Securely upload document</button><p id="vendorDocumentUploadMessage" class="muted" role="status"></p>
            </form>
            <h3>Document-by-document review</h3><p class="muted">Each document is reviewed separately. If one is rejected, its reason appears directly below it.</p>${documentRows ? `<ul>${documentRows}</ul>` : '<p class="muted">No documents uploaded yet.</p>'}
            ${vendor.status === "rejected" || missingLabels.length === 0 || rejectedCurrentDocuments.length ? `<form id="vendorResubmitForm" style="margin-top:18px"><button type="submit" class="primary-button" ${(missingLabels.length || rejectedCurrentDocuments.length) ? "disabled" : ""}>Resubmit for review</button><p class="muted">${rejectedCurrentDocuments.length ? "Replace every rejected document before resubmitting." : missingLabels.length ? "Upload all required document categories before resubmitting." : "Your documents are ready to resubmit."}</p><p id="vendorResubmitMessage" class="muted" role="status"></p></form>` : ""}
            <p class="muted" style="margin-top:18px">You can use your account to access this page and submit documents. Order receiving and order processing remain disabled until the Ultimate Admin approves your restaurant.</p>
          </section>`;
        renderRestaurantPaymentSettingsPanel();
        return;
      }
      state.restaurantOperations = (await api("/api/restaurant/operations")).operations;
    } else {
      state.restaurantOperations = null;
    }
    const { orders } = await api("/api/orders");
    // The staff member may have started handling an order while the request was in flight.
    if (automatic && Date.now() < dashboardInteractionUntil) return;
    if (account.role === "restaurant") {
      lastRestaurantOrdersSnapshot = JSON.stringify(orders.map(order => [order.id, order.status, order.assignedAgentId, order.updatedAt, order.paymentStatus, order.deliveredAt, order.completedAt, order.total]));
      const awaitingPayments = orders.filter(order =>
        order.paymentMethod === "bank_transfer" &&
        order.paymentStatus !== "Paid — bank transfer verified" &&
        (Boolean(order.paymentReceiptDataUrl) || Boolean(order.paymentReceiptUnavailable))
      );
      const receiptArchive = orders.filter(order =>
        order.paymentMethod === "bank_transfer" &&
        order.paymentStatus === "Paid — bank transfer verified" &&
        (Boolean(order.paymentReceiptDataUrl) || Boolean(order.paymentReceiptUnavailable))
      );
      const incoming = orders.filter(order =>
        order.status === "Confirmed" ||
        (order.status === "Awaiting payment" && !awaitingPayments.some(paymentOrder => paymentOrder.id === order.id))
      );
      const preparing = orders.filter(order => order.status === "Preparing");
      const pickup = orders.filter(order => ["Ready for pickup", "Out for delivery"].includes(order.status));
      const completed = orders.filter(order => ["Completed", "Cancelled"].includes(order.status));
      const section = (title, subtitle, list, key) => {
        const content = key === "payment-receipts"
          ? list.map(order => '<article class="order-card"><div class="dashboard-section-heading"><div><span class="eyebrow">PAYMENT RECEIPT ARCHIVE</span><h3>' + escapeHtml(order.orderNumber || order.id) + '</h3><p>' + escapeHtml(order.customerName || "Student") + ' · ' + money(order.total) + '</p></div><span class="status-pill">Payment verified</span></div><p>Transaction reference: <strong>' + escapeHtml(order.transactionReference || "—") + '</strong></p><p>Confirmed: ' + escapeHtml(order.paymentVerification?.verifiedAt ? new Date(order.paymentVerification.verifiedAt).toLocaleString() : order.paidAt ? new Date(order.paidAt).toLocaleString() : "—") + '</p>' + (order.paymentReceiptDataUrl ? renderPaymentReceiptPreview(order, 420) : '<p class="muted">Receipt file is unavailable. Contact Ultimate Admin if it needs to be restored.</p>') + '</article>').join("")
          : list.map(renderOrderCard).join("");
        return `
        <section class="dashboard-order-section restaurant-view-panel" id="restaurant-section-${key}" hidden>
          <div class="dashboard-section-heading"><div><h2>${title}</h2><p>${subtitle}</p></div><span class="count-pill">${list.length}</span></div>
          ${list.length ? `<div class="order-list">${content}</div>` : `<div class="empty-state compact-empty">No ${key} records right now.</div>`}
        </section>`;
      };
      const totalSales = orders.filter(order => order.status === "Completed").reduce((sum, order) => sum + Number(order.total || 0), 0);
      const restaurantOps = state.restaurantOperations || { online: false, ordersPaused: false, pauseReason: "" };
      const restaurantAccepting = restaurantOps.online && !restaurantOps.ordersPaused;
      const pauseReasons = [{value:"high-demand",label:"High order volume"},{value:"temporary-closure",label:"Temporary closure"},{value:"stock-check",label:"Checking food stock"},{value:"staff-shortage",label:"Staff shortage"},{value:"other",label:"Other reason"}];
      $("#dashboardContent").innerHTML = `
        <div class="restaurant-welcome"><div><span class="eyebrow">RESTAURANT WORKSPACE</span><h2>Welcome, ${escapeHtml(account.name)}!</h2><p>Let's get orders moving. Review incoming orders, prepare meals and coordinate pickup with your delivery agent.</p></div><button class="secondary-button" id="refreshRestaurantOrders" type="button">↻ Refresh orders</button></div>
        <section class="restaurant-operations-panel" aria-label="Restaurant order availability">
          <div class="restaurant-operations-heading"><div><span class="eyebrow">ORDER AVAILABILITY</span><h2>${restaurantAccepting ? "You are accepting orders" : restaurantOps.ordersPaused ? "Incoming orders are paused" : "Your restaurant is offline"}</h2><p>${restaurantAccepting ? "Students can currently place orders from your restaurant." : restaurantOps.ordersPaused ? "Students cannot place new orders until you resume." : "Your restaurant is not accepting new orders until you go online."}</p></div><span class="restaurant-availability-pill ${restaurantAccepting ? "is-open" : "is-closed"}">${restaurantAccepting ? "ONLINE" : restaurantOps.ordersPaused ? "PAUSED" : "OFFLINE"}</span></div>
          <div class="restaurant-operations-actions"><button type="button" id="toggleRestaurantOnline" class="${restaurantOps.online ? "danger-button" : "primary-button"}">${restaurantOps.online ? "Go offline" : "Go online"}</button>
          ${restaurantOps.online && !restaurantOps.ordersPaused
            ? '<label class="restaurant-pause-reason">Pause reason<select id="restaurantPauseReason">' + pauseReasons.map(reason => '<option value="' + reason.value + '">' + reason.label + '</option>').join("") + '</select></label><button type="button" class="secondary-button" id="toggleRestaurantPause">⏸ Pause incoming orders</button>'
            : restaurantOps.online && restaurantOps.ordersPaused
              ? '<p class="muted">Pause reason: ' + escapeHtml(pauseReasons.find(reason => reason.value === restaurantOps.pauseReason)?.label || "Other reason") + '</p><button type="button" class="primary-button" id="toggleRestaurantPause">▶ Resume incoming orders</button>'
              : '<button type="button" class="secondary-button" disabled title="Go online before pausing orders">⏸ Pause incoming orders</button>'}
          </div>
          <p class="restaurant-operations-note">Going offline or pausing affects new orders only. Orders already accepted remain in your dashboard and must still be fulfilled or reported to the Ultimate Admin.</p>
          <p id="restaurantAvailabilityMessage" class="restaurant-operations-note" role="status" aria-live="polite"></p>
        </section>
        <nav class="restaurant-quick-actions" aria-label="Restaurant dashboard shortcuts">
          <button type="button" class="secondary-button" data-restaurant-jump="restaurant-section-awaiting-payments">🏦 Awaiting payments</button>
          <button type="button" class="secondary-button" data-restaurant-jump="restaurant-section-payment-receipts">🧾 Payment receipts</button>
          <button type="button" class="secondary-button" data-restaurant-jump="restaurant-section-incoming">📥 Incoming orders</button>
          <button type="button" class="secondary-button" data-restaurant-jump="restaurant-section-preparing">🍳 In the kitchen</button>
          <button type="button" class="secondary-button" data-restaurant-jump="restaurant-section-pickup">🛵 Pickup & delivery</button>
          <button type="button" class="secondary-button" data-restaurant-jump="restaurant-section-completed">📋 Order history</button>
          <button type="button" class="secondary-button" data-show-menu-editor>➕ Add / Edit food items</button>
          <button type="button" class="secondary-button" data-restaurant-jump="restaurantMenuManager">📍 Manage menu & location</button>
          <button type="button" class="secondary-button" data-restaurant-jump="restaurantPaymentSettingsPanel">🏦 Payment Settings · Add bank account</button>
          <button type="button" class="secondary-button" data-restaurant-jump="restaurantRatingsPanel">⭐ Customer ratings</button>
          <button type="button" class="secondary-button" data-show-password-form>🔐 Change password</button>
        </nav>
        <section class="dashboard-order-section" id="restaurantAdvertisingPanel">
          <div class="dashboard-section-heading"><div><span class="eyebrow">GROW YOUR RESTAURANT</span><h2>Apply for Advertisement</h2><p>Promote your restaurant to students on ChowOnCampus. Applications are reviewed by the Ultimate Admin.</p></div></div>
          <form id="restaurantAdApplicationForm" class="order-card">
            <label>Promotion title<input name="title" required minlength="3" maxlength="90" placeholder="e.g. Campus Bites lunch special"></label>
            <label>Short description<textarea name="description" maxlength="240" placeholder="Tell students what makes this offer worth checking out."></textarea></label>
            <label>Advert image URL (HTTPS, optional if uploading)<input name="imageUrl" type="url" placeholder="https://…"></label>
            <label>Or upload image from phone / computer<input name="imageFile" type="file" accept="image/jpeg,image/png,image/webp"><small class="muted">JPG, PNG or WEBP · maximum 1 MB. Uploading an image takes priority over the URL.</small></label>
            <label>Advertising package<select name="packageKey" required><option value="starter">3 days · ₦2,000</option><option value="basic">7 days · ₦4,000</option><option value="growth">14 days · ₦7,000</option><option value="premium">30 days · ₦12,000</option></select></label>
            <label>Destination type<select name="destinationType" required><option value="internal">ChowOnCampus page · normal price</option><option value="external">External website · double price</option></select></label>
            <label>Destination page / website<input name="targetUrl" required placeholder="/restaurants.html"></label>
            <p id="restaurantAdPriceRule" class="muted">ChowOnCampus page: normal package price.</p>
            <label>Campaign start time (optional)<input name="startsAt" type="datetime-local"></label>
            <button type="submit" class="primary-button">Submit advertisement application</button>
            <p id="restaurantAdApplicationStatus" class="muted" role="status" aria-live="polite">Your application will be reviewed before payment is confirmed or the advert goes live.</p>
          </form>
          <h3>Your advertisement applications</h3><div id="restaurantAdApplicationsList"><p class="muted">Loading your applications…</p></div>
        </section>
        <div class="restaurant-metrics">
          <article><span>Incoming</span><strong>${incoming.length}</strong><small>Awaiting action</small></article>
          <article><span>Preparing</span><strong>${preparing.length}</strong><small>In the kitchen</small></article>
          <article><span>Pickup / delivery</span><strong>${pickup.length}</strong><small>Agent coordination</small></article>
          <article><span>Completed sales</span><strong>${money(totalSales)}</strong><small>${completed.filter(o => o.status === "Completed").length} completed orders</small></article>
        </div>
        ${section("Awaiting payments", "Only transfers still waiting for your bank-credit check appear here.", awaitingPayments, "awaiting-payments")}
        ${section("Payment receipts", "A private record of receipts for bank transfers you have confirmed. Open a record to review its receipt later.", receiptArchive, "payment-receipts")}
        ${section("Incoming orders", "Orders awaiting restaurant action", incoming, "incoming")}
        ${section("In the kitchen", "Paid orders being prepared", preparing, "preparing")}
        ${section("Ready for pickup & delivery", "Contact your assigned agent and coordinate handoff", pickup, "pickup")}
        ${section("Order history", "Completed and cancelled orders", completed, "completed")}<section class="dashboard-order-section restaurant-view-panel" id="restaurantRatingsPanel" hidden><div class="dashboard-section-heading"><div><h2>Customer ratings &amp; feedback</h2><p>Student ratings for your restaurant and delivery experience.</p></div><button class="secondary-button" id="refreshRestaurantRatings" type="button">Refresh ratings</button></div><div id="restaurantRatingsSummary" class="restaurant-metrics"><p class="muted">Loading customer ratings…</p></div><div id="restaurantRecentReviews" class="order-list"></div></section>`;
      loadRestaurantRatings();
      loadRestaurantAdApplications();
      renderRestaurantMenuManager();
      renderRestaurantPaymentSettingsPanel();
      document.querySelectorAll("[data-restaurant-chat-order]").forEach(form => loadRestaurantChat(form.dataset.restaurantChatOrder));
      document.querySelectorAll("[data-agent-chat-order]").forEach(form => loadAgentChat(form.dataset.agentChatOrder));
    } else if (account.role === "business") {
      $("#dashboardContent").innerHTML = `
        <div class="restaurant-welcome">
          <div><span class="eyebrow">BUSINESS WORKSPACE</span><h2>Welcome, ${escapeHtml(account.name)}!</h2><p>Manage your business payment details and incoming orders from here.</p></div>
          <button class="secondary-button" id="refreshBusinessOrders" type="button">↻ Refresh orders</button>
        </div>
        <section class="dashboard-order-section">
          <div class="dashboard-section-heading"><div><span class="eyebrow">BUSINESS PAYMENTS</span><h2>Bank account settings</h2><p>Add or update your account details. Ultimate Admin approval is required before students can use the account.</p></div></div>
          <div id="businessPaymentSettingsMount"></div>
        </section>
        <section class="dashboard-order-section">
          <div class="dashboard-section-heading"><div><h2>Business orders</h2><p>Review submitted receipts and confirm only transfers that have actually arrived in your bank account.</p></div><span class="count-pill">${orders.length}</span></div>
          ${orders.length ? '<div class="order-list">' + orders.map(renderOrderCard).join("") + '</div>' : '<div class="empty-state">No orders or submitted receipts yet.</div>'}
        </section>`;
      renderRestaurantPaymentSettingsPanel();
      $("#refreshBusinessOrders")?.addEventListener("click", () => loadDashboard());
    } else if (account.role === "admin") {
      const [restaurantResult, studentResult] = await Promise.all([
        api("/api/admin/restaurants"),
        api("/api/admin/students")
      ]);
      const studentRows = studentResult.students.map(student => `
        <tr>
          <td>${escapeHtml(student.name)}</td>
          <td>${escapeHtml(student.phone)}</td>
          <td><span class="status">${student.verifiedPhone ? "Verified" : "Not verified"}</span></td>
          <td><span class="status">${student.banned ? "Banned" : "Active"}</span></td>
          <td>${student.createdAt ? escapeHtml(new Date(student.createdAt).toLocaleString()) : "—"}</td>
          <td><button type="button" class="${student.banned ? "secondary-button" : "danger-button"}" data-toggle-student-ban="${escapeHtml(student.id)}" data-student-name="${escapeHtml(student.name)}" data-student-banned="${student.banned ? "true" : "false"}">${student.banned ? "Unban student" : "Ban student"}</button></td>
        </tr>
      `).join("");
      const restaurantRows = restaurantResult.restaurants.map(restaurant => `
        <article class="order-card">
          <div class="order-top"><div><span class="eyebrow">RESTAURANT PARTNER</span><h3>${escapeHtml(restaurant.name)}</h3></div><span class="status">${restaurant.itemCount} items</span></div>
          <p>${escapeHtml(restaurant.description || "No description")}</p>
          <p>📍 Location: ${escapeHtml(restaurant.location || "Not added yet")}</p>
          <p>Login username: <strong>${escapeHtml(restaurant.username)}</strong></p>
          <div class="order-actions"><button type="button" class="danger-button" data-delete-restaurant="${escapeHtml(restaurant.id)}" data-restaurant-name="${escapeHtml(restaurant.name)}">Delete restaurant</button></div>
        </article>
      `).join("");
      $("#dashboardContent").innerHTML = `
        <section class="dashboard-order-section" aria-label="Admin management shortcuts">
          <div class="dashboard-section-heading"><div><h2>Quick management</h2><p>Jump straight to account controls and restaurant management.</p></div></div>
          <div class="order-actions" style="display:flex;gap:10px;flex-wrap:wrap">
            <button type="button" class="secondary-button" data-admin-jump="adminStudentAccounts">Manage students · Ban / Unban</button>
            <button type="button" class="secondary-button" data-admin-jump="adminRestaurantPartners">View / delete restaurants</button>
            ${account.isSuperAdmin ? "<a class=\"primary-button\" href=\"/superadmin-ads.html\" style=\"text-decoration:none;display:inline-flex;align-items:center\">📣 Post / Manage Advertisements</a>" : ""}
          </div>
        </section>
        ${account.isSuperAdmin ? `
        <section class="dashboard-order-section" id="adminDailyReportsPanel">
          <div class="dashboard-section-heading"><div><span class="eyebrow">BUSINESS INTELLIGENCE</span><h2>Daily operations & earnings reports</h2><p>Generate date-based reports in Nigeria time. Reports use recorded platform data and clearly separate sales from confirmed bank credits.</p></div></div>
          <form id="adminDailyReportForm" class="order-card">
            <label>Report date (Nigeria time)<input id="adminReportDate" name="date" type="date" required></label>
            <div class="order-actions"><button type="submit" class="primary-button">Generate daily report</button><button type="button" class="secondary-button" id="downloadDailyReportCsv" disabled>Download CSV</button><button type="button" class="secondary-button" id="printDailyReport" disabled>Print / Save PDF</button></div>
            <p id="dailyReportStatus" class="muted" role="status" aria-live="polite">Choose a date to generate the report.</p>
          </form>
          <form id="restaurantSettlementForm" class="order-card">
            <h3>Record actual restaurant bank settlement</h3>
            <p class="muted">Enter the net amount that has actually reached the restaurant’s bank account after fees. This is an admin-confirmed record, not an automatic bank verification.</p>
            <label>Restaurant<select name="restaurantId" required><option value="">Choose restaurant</option>${restaurantResult.restaurants.map(item => `<option value="${escapeHtml(item.id)}">${escapeHtml(item.name)}</option>`).join("")}</select></label>
            <label>Date credited<input name="settlementDate" type="date" required></label>
            <label>Net amount credited (₦)<input name="amount" type="number" min="1" step="1" required placeholder="Actual amount received"></label>
            <label>Bank / transfer reference<input name="bankReference" required minlength="4" maxlength="120" placeholder="Reference from bank transaction"></label>
            <label>Note (optional)<textarea name="note" maxlength="300" placeholder="Optional reconciliation note"></textarea></label>
            <button type="submit" class="primary-button">Save confirmed bank credit</button>
            <p id="restaurantSettlementStatus" class="muted" role="status" aria-live="polite"></p>
          </form>
          <div id="adminDailyReportOutput" class="order-list"><div class="empty-state">Your daily report will appear here.</div></div>
        </section>` : ""}
        <section class="dashboard-order-section" id="adminFoodBackPanel">
          <div class="dashboard-section-heading"><div><span class="eyebrow">REWARDS CONTROL</span><h2>FoodBack overview</h2><p>Track credits issued and referral activity. This panel is reporting-only; reward percentages are enforced server-side.</p></div><button type="button" class="secondary-button" id="refreshAdminFoodBack">↻ Refresh</button></div>
          <div class="student-foodback-metrics" id="adminFoodBackMetrics"><article><span>Outstanding credits</span><strong>Loading…</strong></article><article><span>Credits issued</span><strong>Loading…</strong></article><article><span>Credits redeemed</span><strong>Loading…</strong></article><article><span>Referral accounts</span><strong>Loading…</strong></article><article><span>Referral rewards issued</span><strong>Loading…</strong></article><article><span>Own-order cashback issued</span><strong>Loading…</strong></article><article><span>FoodBack orders awaiting review</span><strong>Loading…</strong></article></div>
          <div id="adminFoodBackReferrers" class="muted">Loading top referrers…</div>
          <form id="adminFoodBackConfigForm" class="order-card" style="margin-top:16px">
            <h3>Official launch date</h3>
            <p class="muted">Set this before launch. The launch-week referral rate is 4% on the first two successfully delivered orders; the ongoing referral rate is 2%.</p>
            <label>Launch date and time<input id="foodBackLaunchStart" name="launchStartAt" type="datetime-local" required></label>
            <button class="primary-button" type="submit">Save launch window</button>
            <p id="foodBackLaunchStatus" class="muted" role="status"></p>
          </form>
        </section>
        <section class="dashboard-order-section" id="adminRestaurantPartners">
          <div class="dashboard-section-heading"><div><h2>Restaurant partners · Delete</h2><p>Delete controls are shown here for each registered restaurant. Restaurants with active orders cannot be deleted.</p></div></div>
          ${restaurantRows || '<div class="empty-state">No restaurant partners found.</div>'}
        </section>
        <section class="dashboard-order-section">
          <div class="dashboard-section-heading"><div><h2>Add restaurant</h2><p>Create a partner login and add the first menu item.</p></div></div>
          <form id="adminAddRestaurantForm" class="order-card">
            <label>Restaurant name<input name="name" required minlength="2" maxlength="100" placeholder="e.g. Chow House"></label>
            <label>Description<input name="description" maxlength="240" placeholder="Fresh meals for campus students"></label>
            <label>Restaurant location / pickup point<input name="location" maxlength="180" placeholder="e.g. Student Centre, Block B"></label>
            <label>Login username<input name="username" required minlength="3" maxlength="30" pattern="[a-zA-Z0-9._-]+" placeholder="chowhouse"></label>
            <label>Temporary password<input name="password" type="password" required minlength="10" maxlength="128" autocomplete="new-password" placeholder="At least 10 characters"></label>
            <h3>First menu item</h3>
            <label>Item name<input name="firstItemName" required minlength="2" maxlength="80" placeholder="Jollof rice"></label>
            <label>Price (₦)<input name="firstItemPrice" type="number" required min="1" max="1000000" step="1" placeholder="2500"></label>
            <button class="primary-button" type="submit">＋ Add restaurant</button>
            <p id="adminAddRestaurantMessage" class="muted" role="status"></p>
          </form>
        </section>
        <section class="dashboard-order-section">
          <div class="dashboard-section-heading"><div><h2>Add delivery agent</h2><p>Create a delivery login for a new agent.</p></div></div>
          <form id="adminAddAgentForm" class="order-card">
            <label>Agent full name<input name="name" required minlength="2" maxlength="100" placeholder="Full name"></label>
            <label>Agent category
              <select name="agentType" required>
                <option value="leg">Leg Agent — can deliver to rooms</option>
                <option value="shuttle">Shuttle Agent — collection points and normal deliveries</option>
              </select>
            </label>
            <label>Agent gender
              <select name="gender" required>
                <option value="">Select agent gender</option>
                <option value="female">Female</option>
                <option value="male">Male</option>
              </select>
            </label>
            <label>Login username<input name="username" required minlength="3" maxlength="30" pattern="[a-zA-Z0-9._-]+" placeholder="agentname"></label>
            <label>Temporary password<input name="password" type="password" required minlength="10" maxlength="128" autocomplete="new-password" placeholder="At least 10 characters"></label>
            <button class="primary-button" type="submit">＋ Add delivery agent</button>
            <p id="adminAddAgentMessage" class="muted" role="status"></p>
          </form>
        </section>
        <section class="dashboard-order-section" id="adminAgentCategories">
          <div class="dashboard-section-heading"><div><h2>Manage agent categories</h2><p>Update existing agents' Leg/Shuttle category and gender. Active assignments must be completed first.</p></div></div>
          ${state.agents.length ? `<div class="order-list">${state.agents.map(agent => `
            <form class="order-card" data-agent-profile-update="${escapeHtml(agent.id)}" style="display:grid;gap:10px">
              <strong>${escapeHtml(agent.name)} · ${escapeHtml(agent.username || agent.id)}</strong>
              <label>Agent category
                <select name="agentType" required>
                  <option value="leg" ${String(agent.agentType || "leg") === "leg" ? "selected" : ""}>Leg Agent</option>
                  <option value="shuttle" ${String(agent.agentType || "leg") === "shuttle" ? "selected" : ""}>Shuttle Agent</option>
                </select>
              </label>
              <label>Agent gender
                <select name="gender" required>
                  <option value="">Select gender</option>
                  <option value="female" ${agent.gender === "female" ? "selected" : ""}>Female</option>
                  <option value="male" ${agent.gender === "male" ? "selected" : ""}>Male</option>
                </select>
              </label>
              <button class="secondary-button" type="submit">Save agent profile</button>
              <p class="muted" role="status" data-agent-profile-message></p>
            </form>
          `).join("")}</div>` : '<div class="empty-state">No delivery agents have been created yet.</div>'}
        </section>
        <section class="dashboard-order-section" id="adminStudentAccounts">
          <div class="dashboard-section-heading"><div><h2>Student accounts</h2><p>${studentResult.students.length} registered student account(s). Passwords are never displayed.</p></div><button class="secondary-button" id="refreshAdminStudents" type="button">↻ Refresh students</button></div>
          ${studentResult.students.length ? `
            <div style="overflow-x:auto">
              <table class="admin-student-table" style="width:100%;border-collapse:collapse;text-align:left">
                <thead><tr><th style="padding:10px">Student name</th><th style="padding:10px">Phone / username</th><th style="padding:10px">Phone status</th><th style="padding:10px">Account status</th><th style="padding:10px">Created</th><th style="padding:10px">Action</th></tr></thead>
                <tbody>${studentRows}</tbody>
              </table>
            </div>
          ` : '<div class="empty-state">No student accounts registered yet.</div>'}
        </section>
        <section class="dashboard-order-section">
          <div class="dashboard-section-heading"><div><h2>Orders</h2><p>Manage orders and assign delivery agents.</p></div><span class="count-pill">${orders.length}</span></div>
          ${orders.length ? `<div class="order-list">${orders.map(renderOrderCard).join("")}</div>` : '<div class="empty-state">No orders here yet. New orders will appear when customers place them.</div>'}
        </section>`;
          const refreshFoodBackAdmin = async () => {
        const metrics = $("#adminFoodBackMetrics");
        const list = $("#adminFoodBackReferrers");
        if (!metrics || !list) return;
        try {
          const data = await api("/api/superadmin/foodback-summary");
          metrics.innerHTML = [
            ["Outstanding credits", money(data.totalOutstanding)],
            ["Total credits issued", money(data.totalCreditsIssued)],
            ["Credits redeemed", money(data.totalUsed)],
            ["Referral accounts", data.referredAccountCount || 0],
            ["Referral rewards issued", money(data.referralCredits)],
            ["Own-order cashback issued", money(data.ownOrderCredits)],
            ["FoodBack orders awaiting review", data.pendingFoodbackOrders || 0]
          ].map(([label,value]) => '<article><span>' + escapeHtml(label) + '</span><strong>' + escapeHtml(value) + '</strong></article>').join("");
          const topReferrers = data.referrers.length ? data.referrers.map(item => '<p><strong>' + escapeHtml(item.name) + '</strong> · ' + item.referredCount + ' / 5 friends · ' + escapeHtml(item.referralCode) + ' · Wallet ' + money(item.balance) + '</p>').join('') : '<p>No referrals yet.</p>';
          const ledgerRows = (data.ledger || []).slice(0, 100).map(item => '<tr><td>' + escapeHtml(item.studentName || "Student") + '<br><small>' + escapeHtml(item.studentPhone || "") + '</small></td><td>' + escapeHtml(item.kind || item.type || "transaction") + '</td><td>' + escapeHtml(item.description || "") + '</td><td>' + escapeHtml(item.orderId || "—") + '</td><td>' + money(item.amount) + '</td><td>' + escapeHtml(item.createdAt ? new Date(item.createdAt).toLocaleString() : "—") + '</td></tr>').join("");
          list.innerHTML = '<h3>Top referrers</h3>' + topReferrers + '<h3 style="margin-top:18px">FoodBack transaction ledger</h3><p class="muted">Recent rewards, redemptions, expiry and refunds across all student wallets.</p><div style="overflow-x:auto"><table style="width:100%;min-width:760px;border-collapse:collapse;text-align:left"><thead><tr><th>Student</th><th>Type</th><th>Description</th><th>Order</th><th>Amount</th><th>Date</th></tr></thead><tbody>' + (ledgerRows || '<tr><td colspan="6">No FoodBack transactions yet.</td></tr>') + '</tbody></table></div>';
          const launchInput = $("#foodBackLaunchStart");
          const launchStatus = $("#foodBackLaunchStatus");
          if (launchInput && data.launchStartAt && !launchInput.value) {
            const date = new Date(data.launchStartAt);
            const pad = number => String(number).padStart(2, "0");
            launchInput.value = date.getFullYear() + "-" + pad(date.getMonth()+1) + "-" + pad(date.getDate()) + "T" + pad(date.getHours()) + ":" + pad(date.getMinutes());
          }
          if (launchStatus) launchStatus.textContent = data.launchStartAt ? "Launch window starts " + new Date(data.launchStartAt).toLocaleString() + "." : "Launch date is not set. The ongoing 2% referral rate applies until you configure it.";
        } catch (error) { metrics.innerHTML = '<p class="muted">' + escapeHtml(error.message) + '</p>'; }
      };
      if (account.isSuperAdmin) {
        const reportForm = $("#adminDailyReportForm");
        const settlementForm = $("#restaurantSettlementForm");
        const reportDateInput = $("#adminReportDate");
        const reportStatus = $("#dailyReportStatus");
        const reportOutput = $("#adminDailyReportOutput");
        let latestDailyReport = null;
        const todayInNigeria = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Lagos", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
        if (reportDateInput && !reportDateInput.value) reportDateInput.value = todayInNigeria();
        if (settlementForm?.elements.settlementDate && !settlementForm.elements.settlementDate.value) settlementForm.elements.settlementDate.value = todayInNigeria();
        const reportTable = (headers, rows) => '<div style="overflow-x:auto"><table style="width:100%;min-width:640px;border-collapse:collapse;text-align:left"><thead><tr>' + headers.map(h => '<th style="padding:8px">' + escapeHtml(h) + '</th>').join("") + '</tr></thead><tbody>' + (rows.length ? rows.map(row => '<tr>' + row.map(cell => '<td style="padding:8px;border-top:1px solid var(--border-color,#ddd)">' + escapeHtml(cell ?? "—") + '</td>').join("") + '</tr>').join("") : '<tr><td colspan="' + headers.length + '" style="padding:8px">No records for this date.</td></tr>') + '</tbody></table></div>';
        const renderDailyReport = data => {
          const cards = [
            ["Orders", data.orders.total], ["Gate deliveries", data.deliverySummary?.gate ?? 0], ["Room deliveries", data.deliverySummary?.room ?? 0],
            ["Delivery type not recorded", data.deliverySummary?.notRecorded ?? 0], ["Successful", data.orders.successful], ["Cancelled", data.orders.cancelled],
            ["Failed", data.orders.failed], ["Pending", data.orders.pending], ["Food sales", money(data.orders.successfulFoodSales)],
            ["Bank transfers", money(data.payments.bankTransferValue)], ["FoodBack orders", data.payments.foodbackCount],
            ["New students", data.students.newRegistrations], ["Active customers", data.students.activeCustomers],
            ["Agent earnings recorded", money(data.agentTotals.earned)], ["Agent payouts recorded", money(data.agentTotals.paid)]
          ];
          const restaurantsHtml = reportTable(["Restaurant","Orders","Completed","Food sales","Avg rating","Reviews","Unavailable food","Actual bank credits"], data.restaurants.map(x => [x.name,x.orders,x.completedOrders,money(x.foodSales),x.averageRating ?? "No ratings",x.ratingCount,(x.unavailableFood || []).join(", ") || "None recorded",money(x.actualBankAmountCredited)]));
          const settlementsHtml = reportTable(["Restaurant","Net credited","Bank reference","Credited at"], data.restaurants.flatMap(x => (x.bankSettlements || []).map(y => [x.name,money(y.amount),y.reference,y.creditedAt ? new Date(y.creditedAt).toLocaleString() : "—"])));
          const receiptsHtml = (data.bankTransferReceipts || []).map(receipt => {
            const base = "/api/superadmin/orders/" + encodeURIComponent(receipt.orderId) + "/bank-transfer/receipt";
            return '<tr><td>' + escapeHtml(receipt.orderId) + '</td><td>' + escapeHtml(receipt.student) + '</td><td>' + escapeHtml(receipt.restaurant) + '</td><td>' + money(receipt.amount) + '</td><td>' + escapeHtml(receipt.transactionReference) + '</td><td>' + escapeHtml(receipt.verificationStatus) + '</td><td>' + escapeHtml(receipt.uploadedAt ? new Date(receipt.uploadedAt).toLocaleString() : "—") + '</td><td>' + escapeHtml(receipt.confirmedBy || "—") + '</td><td>' + escapeHtml(receipt.confirmedAt ? new Date(receipt.confirmedAt).toLocaleString() : "—") + '</td><td>' + escapeHtml(receipt.fileName || "transfer-receipt") + '</td><td><a class="secondary-button" target="_blank" rel="noopener noreferrer" href="' + base + '">View</a> <a class="secondary-button" href="' + base + '?download=1">Download</a></td></tr>';
          }).join("");
          const bankTransferReceiptsHtml = '<div style="overflow-x:auto"><table style="width:100%;min-width:900px;border-collapse:collapse;text-align:left"><thead><tr>' + ["Order reference","Student","Restaurant / business","Amount","Transaction reference","Verification","Uploaded","Confirmed by","Confirmed at","File name","Receipt"].map(h => '<th style="padding:8px">' + escapeHtml(h) + '</th>').join("") + '</tr></thead><tbody>' + (receiptsHtml || '<tr><td colspan="8" style="padding:8px">No bank transfer receipts uploaded on this date.</td></tr>') + '</tbody></table></div>';
          const agentsHtml = reportTable(["Agent","Completed deliveries","Average rating","Earnings recorded","Paid today","Outstanding"], data.agents.map(x => [x.name,x.completedDeliveries,x.averageRating ?? "No ratings",money(x.earningsRecorded),money(x.paidToday),money(x.outstanding)]));
          const remarksHtml = reportTable(["Source","Student","Restaurant","Order","Remark","Time"], data.studentRemarks.map(x => [x.source,x.student,x.restaurant || "—",x.orderId || "—",x.remark,x.at ? new Date(x.at).toLocaleString() : "—"]));
          const orderRatingsHtml = reportTable(["Order","Student","Restaurant","Restaurant rating","Agent rating","Food ratings","Rated at"], (data.orderRatings || []).map(x => [x.orderId,x.student,x.restaurant,x.restaurantRating ?? "—",x.agentRating ?? "—",(x.foodRatings || []).map(f => f.item + ": " + f.rating + "/5").join("; "),x.ratedAt ? new Date(x.ratedAt).toLocaleString() : "—"]));
          const rankingsHtml = reportTable(["Rank","Restaurant","Orders","Average rating","Ratings"], data.restaurantRanking.map(x => [x.rank,x.restaurant,x.orders,x.averageRating ?? "No ratings",x.ratingCount]));
          const deliveryOrdersHtml = reportTable(["Order reference","Delivery type","Student","Restaurant / business","Status","Assigned agent","Order time","Order total"], (data.deliveryOrders || []).map(x => [x.orderId,x.deliveryType,x.student,x.merchant,x.status,x.agent,x.createdAt ? new Date(x.createdAt).toLocaleString() : "—",money(x.amount)]));
          reportOutput.innerHTML = '<section class="order-card"><h3>Daily overview · ' + escapeHtml(data.date) + '</h3><div class="restaurant-metrics">' + cards.map(x => '<article><span>' + escapeHtml(x[0]) + '</span><strong>' + escapeHtml(x[1]) + '</strong></article>').join("") + '</div><p class="muted">Timezone: Nigeria (Africa/Lagos). Generated: ' + escapeHtml(new Date(data.generatedAt).toLocaleString()) + '</p></section>' +
            '<section class="order-card"><h3>Order delivery breakdown</h3><p>Gate deliveries: <strong>' + (data.deliverySummary?.gate ?? 0) + '</strong> · Room deliveries: <strong>' + (data.deliverySummary?.room ?? 0) + '</strong> · Not recorded: <strong>' + (data.deliverySummary?.notRecorded ?? 0) + '</strong></p><p class="muted">Every order is labelled with its delivery type below.</p>' + deliveryOrdersHtml + '</section>' +
            '<section class="order-card"><h3>Restaurant performance & bank credits</h3>' + restaurantsHtml + '<h4>Confirmed bank settlement entries</h4>' + settlementsHtml + '<p class="muted">Bank credits are based only on settlement entries confirmed by the Ultimate Admin. They are not fetched or independently verified against bank statements.</p></section>' +
            '<section class="order-card"><h3>Bank Transfer Records · Receipts</h3><p class="muted">Receipts are securely stored with the order and can be viewed or downloaded by the Ultimate Admin.</p>' + bankTransferReceiptsHtml + '</section>' +
            '<section class="order-card"><h3>Restaurant rankings</h3>' + rankingsHtml + '</section>' +
            '<section class="order-card"><h3>Delivery agent performance</h3>' + agentsHtml + '<p class="muted">Agent earnings use completed-delivery bookkeeping; recorded payouts do not independently prove a bank transfer.</p></section>' +
            '<section class="order-card"><h3>Students, payments & customer issues</h3><p>Bank transfers: ' + data.payments.bankTransferCount + ' · ' + money(data.payments.bankTransferValue) + '</p><p>FoodBack: ' + data.payments.foodbackCount + ' · ' + money(data.payments.foodbackValue) + '</p><p>Orders with outstanding/unconfirmed payment: ' + data.payments.outstandingPaymentOrders + '</p><p>Cases opened: ' + data.customerIssues.casesOpened + ' · Complaints/disputes: ' + data.customerIssues.complaintsAndDisputes + ' · Refund cases: ' + data.customerIssues.refundsMentionedInCases + '</p><p>Outstanding payment orders: ' + data.payments.outstandingPaymentOrders + ' · Amount: ' + money(data.payments.outstandingAmount) + '</p><p>FoodBack issued: ' + money(data.foodback.issued) + ' · used: ' + money(data.foodback.used) + ' · deducted: ' + money(data.foodback.deducted) + ' · outstanding wallet balance: ' + money(data.foodback.outstandingWalletBalance) + '</p></section>' +
            '<section class="order-card"><h3>System errors & suspicious activity</h3><p>Recorded system events: ' + data.system.events.length + ' · Errors: ' + data.system.errors.length + ' · Suspicious/security events: ' + data.system.suspiciousActivity.length + '</p>' + reportTable(["Event","Type","Date"], data.system.errors.concat(data.system.suspiciousActivity).map(x => [x.message || x.description || x.action || "Event",x.type || x.event || x.action || "—",x.createdAt || x.at || "—"])) + '</section>' +
            '<section class="order-card"><h3>Individual order ratings</h3>' + orderRatingsHtml + '</section>' + '<section class="order-card"><h3>Student remarks</h3>' + remarksHtml + '</section>';
        };
        const generateDailyReport = async () => {
          const date = reportDateInput?.value || "";
          if (!date) return;
          if (reportStatus) reportStatus.textContent = "Generating report…";
          try {
            const data = await api("/api/superadmin/daily-report?date=" + encodeURIComponent(date));
            latestDailyReport = data;
            renderDailyReport(data);
            if (reportStatus) reportStatus.textContent = "Report generated from recorded data for " + data.date + ".";
            $("#downloadDailyReportCsv").disabled = false;
            $("#printDailyReport").disabled = false;
          } catch (error) {
            latestDailyReport = null;
            if (reportStatus) reportStatus.textContent = error.message;
            if (reportOutput) reportOutput.innerHTML = '<div class="empty-state">' + escapeHtml(error.message) + '</div>';
            $("#downloadDailyReportCsv").disabled = true;
            $("#printDailyReport").disabled = true;
          }
        };
        reportForm?.addEventListener("submit", async event => { event.preventDefault(); await generateDailyReport(); });
        $("#downloadDailyReportCsv")?.addEventListener("click", () => {
          if (!latestDailyReport) return;
          const rows = [["Section","Item","Value"]];
          const d = latestDailyReport;
          for (const [key,value] of Object.entries(d.orders)) rows.push(["Orders",key,value]);
          for (const [key,value] of Object.entries(d.payments)) rows.push(["Payments",key,value]);
          for (const item of (d.deliveryOrders || [])) rows.push(["Order delivery",item.orderId,JSON.stringify(item)]);
          for (const item of d.restaurants) rows.push(["Restaurant",item.name,JSON.stringify(item)]);
          for (const item of d.agents) rows.push(["Agent",item.name,JSON.stringify(item)]);
          for (const item of (d.orderRatings || [])) rows.push(["Order rating",item.orderId,JSON.stringify(item)]);
          for (const item of (d.bankTransferReceipts || [])) rows.push(["Bank transfer receipt",item.orderId,JSON.stringify(item)]);
          for (const item of d.studentRemarks) rows.push(["Student remark",item.student,JSON.stringify(item)]);
          for (const item of d.foodback.transactions) rows.push(["FoodBack",item.student,JSON.stringify(item)]);
          const csv = rows.map(row => row.map(value => '"' + String(value ?? "").replace(/"/g,'""') + '"').join(",")).join("\r\n");
          const url = URL.createObjectURL(new Blob(["\uFEFF" + csv], { type: "text/csv;charset=utf-8" }));
          const link = document.createElement("a"); link.href = url; link.download = "chowoncampus-daily-report-" + d.date + ".csv"; link.click(); URL.revokeObjectURL(url);
        });
        $("#printDailyReport")?.addEventListener("click", () => { if (latestDailyReport) window.print(); });
        settlementForm?.addEventListener("submit", async event => {
          event.preventDefault();
          const form = event.currentTarget;
          const button = form.querySelector('button[type="submit"]');
          const status = $("#restaurantSettlementStatus");
          const values = Object.fromEntries(new FormData(form).entries());
          values.amount = Number(values.amount);
          if (!window.confirm("Confirm that this net amount has actually reached the restaurant's bank account after fees?")) return;
          button.disabled = true;
          if (status) status.textContent = "Saving settlement record…";
          try {
            const result = await api("/api/superadmin/restaurant-settlements", { method: "POST", body: JSON.stringify(values) });
            if (status) status.textContent = result.message;
            form.reset();
            form.elements.settlementDate.value = todayInNigeria();
            await generateDailyReport();
          } catch (error) { if (status) status.textContent = error.message; }
          finally { button.disabled = false; }
        });
        generateDailyReport();
      }
      if (account.isSuperAdmin) refreshFoodBackAdmin();
      else $("#adminFoodBackPanel")?.remove();
      $("#refreshAdminFoodBack")?.addEventListener("click", refreshFoodBackAdmin);
      $("#adminFoodBackConfigForm")?.addEventListener("submit", async event => {
        event.preventDefault();
        const input = $("#foodBackLaunchStart");
        const status = $("#foodBackLaunchStatus");
        if (!input?.value) return;
        const button = event.currentTarget.querySelector('button[type="submit"]');
        button.disabled = true;
        try {
          const result = await api("/api/admin/foodback-config", { method: "POST", body: JSON.stringify({ launchStartAt: new Date(input.value).toISOString() }) });
          if (status) status.textContent = result.message;
          await refreshFoodBackAdmin();
        } catch (error) {
          if (status) status.textContent = error.message;
        } finally { button.disabled = false; }
      });

      } else if (account.role === "agent") {
      const activeDeliveryOrders = orders.filter(order =>
        order.assignedAgentId === account.agentId && ["Ready for pickup", "Out for delivery"].includes(order.status)
      );
      const completedDeliveryOrders = orders.filter(order => order.assignedAgentId === account.agentId && order.status === "Completed");
      lastAgentDashboardSnapshot = JSON.stringify({ online: Boolean(state.agentOnline), active: activeDeliveryOrders.map(order => [order.id, order.status, order.assignedAgentId, order.updatedAt, order.deliveredAt, order.completedAt]), completed: completedDeliveryOrders.slice(0, 10).map(order => [order.id, order.status, order.updatedAt, order.deliveredAt, order.completedAt]) });
      $("#dashboardContent").innerHTML = `
        <div class="restaurant-welcome agent-welcome">
          <div><span class="eyebrow">DELIVERY AGENT WORKSPACE</span><h2>Welcome, ${escapeHtml(account.name)}!</h2><p>Go online to share your GPS location and receive pickup offers from the nearest restaurant. Your location is used only while online.</p></div>
          <div class="student-dashboard-actions">
            <button class="${state.agentOnline ? "danger-button" : "primary-button"}" type="button" id="toggleAgentAvailability">${state.agentOnline ? "Go offline" : "Go online"}</button>
            <button class="secondary-button" type="button" id="refreshAgentOrders">↻ Refresh deliveries</button>
          </div>
        </div>
        <section class="dashboard-order-section agent-status-panel">
          <div class="dashboard-section-heading"><div><h2>GPS & availability</h2><p>GPS updates are sent while this dashboard is open. Keep location permission enabled for reliable offers.</p></div><span class="status">${state.agentOnline ? "ONLINE" : "OFFLINE"}</span></div>
          <p id="agentLocationStatus" class="muted" role="status">${state.agentOnline ? "Online · GPS updates are active while this dashboard is open." : "Offline · go online when you are ready to receive delivery offers."}</p>
          <p class="tiny muted">Only online agents with a recent GPS update are eligible. If an agent does not accept within 75 seconds, the request moves to the next nearest eligible agent.</p>
        </section>
        <section class="dashboard-order-section agent-active-panel" id="agentActiveDeliveries">
          <div class="dashboard-section-heading"><div><h2>Active deliveries</h2><p>Use the full-page chat while the order is ready for pickup or out for delivery.</p></div><span class="count-pill">${activeDeliveryOrders.length}</span></div>
          ${activeDeliveryOrders.length ? `<div class="order-list">${activeDeliveryOrders.map(renderOrderCard).join("")}</div>` : `<div class="empty-state">You have no active deliveries right now. New assignments will appear here.</div>`}
        </section>
        <section class="dashboard-order-section agent-history-panel" id="agentCompletedDeliveries">
          <div class="dashboard-section-heading"><div><h2>Completed deliveries</h2><p>Your recent completed orders.</p></div><span class="count-pill">${completedDeliveryOrders.length}</span></div>
          ${completedDeliveryOrders.length ? `<div class="order-list">${completedDeliveryOrders.slice(0,10).map(renderOrderCard).join("")}</div>` : `<div class="empty-state">No completed deliveries yet.</div>`}
        </section>`;
    } else {
      try {
        const bankAccountResult = await api("/api/student/restaurant-bank-accounts", { cache: "no-store" });
        const freshlyLoadedBankAccounts = Array.isArray(bankAccountResult.accounts) ? bankAccountResult.accounts : [];
        if (freshlyLoadedBankAccounts.length) window.cocStudentBankAccounts = freshlyLoadedBankAccounts;
        else if (!Array.isArray(window.cocStudentBankAccounts)) window.cocStudentBankAccounts = [];
      } catch (bankAccountError) {
        // Keep last successful account data through temporary API/network failures.
        console.error("Could not refresh approved merchant bank accounts; retaining cached accounts:", bankAccountError.message);
      }
      const studentOrders = orders.filter(studentOrderIsVisible);
      $("#dashboardContent").innerHTML = `
        <div class="restaurant-welcome">
          <div><span class="eyebrow">STUDENT WORKSPACE</span> <span class="student-community-count" id="studentCommunityTotal">Loading users…</span><h2>Welcome, ${escapeHtml(account.name)}!</h2><p>Track your current orders here. Completed orders remain visible briefly for feedback, then move out of your dashboard. Past orders are available to admins only.</p></div>
          <div class="student-dashboard-actions"><a class="secondary-button" href="/restaurants.html" style="display:inline-flex;align-items:center;text-decoration:none">🍽️ Browse food</a><button class="secondary-button" type="button" data-show-password-form>🔐 Change password</button></div>
        </div>
        <section class="dashboard-order-section" id="studentRestaurantBankAccounts" aria-label="Approved restaurant bank accounts">
          <div class="dashboard-section-heading"><div><span class="eyebrow">DIRECT BANK TRANSFER</span><h2>Restaurant Bank Accounts</h2><p>Use these approved account details when paying a restaurant directly. Always transfer the exact amount shown on your order.</p></div><button class="secondary-button" type="button" id="refreshStudentBankAccounts">↻ Refresh accounts</button></div>
          <div id="studentRestaurantBankAccountsList"><p class="muted">Loading approved restaurant accounts…</p></div>
        </section>
        <section class="dashboard-order-section student-foodback-summary" aria-label="FoodBack rewards">
          <div class="dashboard-section-heading"><div><span class="eyebrow">FOODBACK REWARDS</span><h2>Your FoodBack wallet</h2><p id="studentFoodBackEarnRate">Earn 1% on your own eligible orders and 2% referral rewards when friends order.</p></div><a class="secondary-button" href="/foodback.html" style="display:inline-flex;align-items:center;text-decoration:none">Open wallet →</a></div>
          <div class="student-foodback-metrics"><article><span>Available balance</span><strong id="studentFoodBackBalance">Loading…</strong></article><article><span>Friends referred</span><strong id="studentFoodBackReferrals">—</strong></article><article><span>Referral reward now</span><strong id="studentFoodBackRate">—</strong></article></div>
          <div class="student-dashboard-actions"><a class="primary-button" href="/foodback.html?view=refer" style="display:inline-flex;align-items:center;text-decoration:none">🎁 Refer &amp; Earn</a><a class="secondary-button" href="/foodback.html" style="display:inline-flex;align-items:center;text-decoration:none">View transactions</a></div>
        </section>
        <section class="dashboard-order-section" id="studentTrackOrderSection"><div class="dashboard-section-heading"><div><h2>Track an order</h2><p>Enter your order ID to see its current status, progress and updates.</p></div></div><form id="studentTrackForm" class="form-card"><label for="studentTrackId">Order ID</label><input id="studentTrackId" name="orderId" type="text" maxlength="100" placeholder="Enter your order ID" required><button type="submit" class="primary-button">Track order</button><div id="studentTrackResult" aria-live="polite"></div></form></section>
        <section class="dashboard-order-section" id="student-current-orders" aria-live="polite"><div class="dashboard-section-heading"><div><h2>Current orders</h2><p>Only active orders and the brief post-delivery feedback window appear here.</p><p id="studentOrdersSyncStatus" class="tiny muted" role="status">Order updates are on · checking automatically</p></div><span class="count-pill">${studentOrders.length}</span></div>
        ${studentOrders.length
          ? `<div class="order-list">${studentOrders.map(renderOrderCard).join("")}</div>`
          : `<div class="empty-state">You have no active orders. Browse the menu and place your next order!</div>`}</section>`;
       initializeStudentTrackingMaps(studentOrders);
      const loadStudentBankAccounts = async () => {
        const list = $("#studentRestaurantBankAccountsList");
        if (!list) return;
        list.innerHTML = '<p class="muted">Loading payment details for your active orders…</p>';
        try {
          const result = await api("/api/student/restaurant-bank-accounts", { cache: "no-store" });
          const accounts = Array.isArray(result.accounts) ? result.accounts : [];
          // Replace, never retain, the previous response: this also prevents stale
          // merchant account details from lingering if a student changes accounts.
          window.cocStudentBankAccounts = accounts;
          list.innerHTML = accounts.length ? '<div class="order-list">' + accounts.map(item => {
            const merchantName = item.merchantName || item.restaurantName || "Your merchant";
            const orderRefs = Array.isArray(item.orderIds) ? item.orderIds : [];
            return '<article class="order-card"><div class="order-top"><div><span class="eyebrow">PAYMENT DETAILS FOR YOUR ORDER</span><h3>' + escapeHtml(merchantName) + '</h3></div><span class="status">APPROVED</span></div>' +
              '<p>Bank: <strong>' + escapeHtml(item.bankName) + '</strong></p>' +
              '<p>Account name: <strong>' + escapeHtml(item.accountName) + '</strong></p>' +
              '<p style="font-size:1.2rem">Account number: <strong style="letter-spacing:1px">' + escapeHtml(item.accountNumber) + '</strong></p>' +
              (orderRefs.length ? '<p class="tiny muted">Order: ' + orderRefs.map(escapeHtml).join(", ") + '</p>' : '') +
              '<p class="tiny muted">Transfer only the exact amount shown on your order. These details are shown only because you placed an active order with this merchant.</p></article>';
          }).join("") + '</div>' : '<div class="empty-state compact-empty">Your restaurant account number will appear here after you place a bank-transfer order. You will only see account details for your own active orders.</div>';
          if (Array.isArray(result.accountIssues) && result.accountIssues.length) {
            list.innerHTML += '<div class="tracking-alert" style="margin-top:12px"><strong>Bank account loading needs attention</strong>' + result.accountIssues.map(issue => '<p><strong>' + escapeHtml(issue.merchantName) + ':</strong> ' + escapeHtml(issue.reason) + '</p>').join('') + '<p class="tiny muted">Do not transfer until the full approved account number is visible.</p></div>';
          }
        } catch (error) {
          window.cocStudentBankAccounts = [];
          list.innerHTML = '<p class="error">Could not load your order payment details: ' + escapeHtml(error.message) + '</p>';
        }
      };
      loadStudentBankAccounts();
      $("#refreshStudentBankAccounts")?.addEventListener("click", loadStudentBankAccounts);
      api("/api/student/community-stats", { cache: "no-store" }).then(stats => {
        const total = $("#studentCommunityTotal");
        if (total) {
          const count = Number(stats.totalStudents || 0);
          const milestone = [1000, 500, 200, 100].find(value => count >= value);
          total.textContent = (milestone ? milestone.toLocaleString() + "+" : count.toLocaleString()) + " users";
        }
      }).catch(() => {
        const total = $("#studentCommunityTotal");
        if (total) total.textContent = "Users unavailable";
      });
      api("/api/foodback").then(foodback => {
        const balance = $("#studentFoodBackBalance");
        const referrals = $("#studentFoodBackReferrals");
        const rate = $("#studentFoodBackRate");
        if (balance) balance.textContent = money(foodback.availableBalance);
        if (referrals) referrals.textContent = (foodback.referredCount || 0) + " / " + (foodback.referralLimit || 10);
        if (rate) rate.textContent = (foodback.launchRate || 5) + "%"; const earnRate = $("#studentFoodBackEarnRate"); if (earnRate) earnRate.textContent = "Earn " + (foodback.ownOrderRate || 1) + "% on your own eligible orders" + (foodback.premiumActive ? " while Premium is active" : "") + " and 2% referral rewards when friends order.";
      }).catch(() => { const balance = $("#studentFoodBackBalance"); if (balance) balance.textContent = "Unavailable"; });
    }


    if (["admin", "restaurant", "agent"].includes(account.role)) {
      try {
        const ratingResult = await api("/api/ratings/summary");
        const ratingList = (items, title) => '<div class="rating-summary-group"><h3>' + title + '</h3>' +
          (items.length ? items.map(item => '<article class="rating-summary-row"><div><strong>' + escapeHtml(item.name) + '</strong><p class="muted">' + item.count + ' review(s)</p></div><span class="rating-average">' + (item.average == null ? '—' : '★ ' + item.average + '/5') + '</span></article>').join('') : '<p class="muted">No ratings yet.</p>') + '</div>';
        const reviewRows = ratingResult.reviews.slice(0, 15).map(review =>
          '<article class="rating-review-row"><div><strong>' + escapeHtml(review.restaurantName) + '</strong><span class="muted"> · Order ' + escapeHtml(review.orderId) + '</span></div><p class="muted">Review from ' + escapeHtml(review.studentName || "Student") + '</p>' +
          '<p>Restaurant: ★ ' + review.restaurantRating + '/5' + (review.agentRating ? ' · Agent: ★ ' + review.agentRating + '/5' : '') + '</p>' +
          '<p class="muted">' + (review.foodRatings || []).map(food => escapeHtml(food.itemName) + ' ★ ' + food.rating + '/5').join(' · ') + '</p>' +
          (review.restaurantComment ? '<p><strong>Restaurant/food feedback:</strong> ' + escapeHtml(review.restaurantComment) + '</p>' : '') +
          (review.agentComment ? '<p><strong>Delivery feedback:</strong> ' + escapeHtml(review.agentComment) + '</p>' : '') +
          (review.legacyComment ? '<p><strong>Older combined comment (submitted before separation):</strong> ' + escapeHtml(review.legacyComment) + '</p>' : '') +
          '<small class="muted">' + (review.ratedAt ? escapeHtml(new Date(review.ratedAt).toLocaleDateString()) : '') + '</small></article>').join('');
        const ratingPanel = document.createElement("section");
        ratingPanel.className = "dashboard-order-section ratings-dashboard";
        const ratingHeading = account.role === "admin" ? "All ratings & reviews" : account.role === "restaurant" ? "Your restaurant ratings & reviews" : "Your delivery ratings & reviews";
        const ratingDescription = account.role === "admin" ? "Review customer feedback across every restaurant, food item and delivery agent." : account.role === "restaurant" ? "See ratings for your restaurant and menu items. Only your restaurant's reviews are shown." : "See customer ratings for deliveries assigned to you. Only your delivery feedback is shown.";
        ratingPanel.innerHTML = '<div class="dashboard-section-heading"><div><span class="eyebrow">CUSTOMER FEEDBACK</span><h2>' + ratingHeading + '</h2><p>' + ratingDescription + ' ' + ratingResult.totalReviews + ' review(s) available.</p></div></div>' +
          '<div class="ratings-summary-grid">' + ratingList(ratingResult.restaurants, 'Restaurant ratings') + ratingList(ratingResult.food, 'Food ratings') + ratingList(ratingResult.agents, 'Delivery-agent ratings') + '</div>' +
          '<div class="rating-reviews"><h3>Recent reviews</h3>' + (reviewRows || '<p class="muted">Reviews will appear here after students rate completed orders.</p>') + '</div>';
        $("#dashboardContent").appendChild(ratingPanel);
      } catch (error) { console.error("Could not load rating summary:", error); }
    }

    const securityPanel = document.createElement("section");
    securityPanel.className = "dashboard-order-section" + (["restaurant", "business"].includes(account.role) ? " restaurant-view-panel" : "");
    securityPanel.hidden = ["restaurant", "business"].includes(account.role);
    const canTogglePasswordForm = ["student", "restaurant", "business"].includes(account.role);
    securityPanel.id = "accountSecurityPanel";
    securityPanel.innerHTML = `
      <div class="dashboard-section-heading"><div><span class="eyebrow">ACCOUNT SECURITY</span><h2>Change password</h2><p>Use your current password to set a new one (10–128 characters). You will need to log in again after changing it.</p></div></div>
      ${canTogglePasswordForm ? `<button type="button" class="secondary-button password-toggle-button" id="togglePasswordForm" aria-expanded="false">🔐 Change password</button>` : ""}
      <form id="changePasswordForm" class="order-card" ${canTogglePasswordForm ? "hidden" : ""}>
        <label>Current password<input name="currentPassword" type="password" required autocomplete="current-password"></label>
        <label>New password<input name="newPassword" type="password" required minlength="10" maxlength="128" autocomplete="new-password"></label>
        <label>Confirm new password<input name="confirmPassword" type="password" required minlength="10" maxlength="128" autocomplete="new-password"></label>
        <button class="primary-button" type="submit" id="changePasswordButton">Change password</button>
        <p id="changePasswordMessage" class="muted" role="status"></p>
      </form>`;
    $("#dashboardContent").appendChild(securityPanel);

    if (account.role === "admin" || account.role === "agent") {
      await loadEarningsPanel();
    }
  } catch (error) {
    $("#dashboardContent").innerHTML = `<div class="empty-state">${escapeHtml(error.message)}</div>`;
  } finally {
    dashboardLoadInProgress = false;
    if (dashboardReloadRequested) {
      dashboardReloadRequested = false;
      queueMicrotask(() => loadDashboard());
    }
  }
}

async function loadEarningsPanel(selectedMonth = "") {
  const panel = $("#earningsPanel");
  if (!panel || !state.account || !["admin", "agent"].includes(state.account.role)) return;
  panel.innerHTML = '<div class="earnings-card"><p class="loading">Loading monthly earnings and payment records…</p></div>';
  try {
    const queryMonth = selectedMonth || "";
    const result = await api("/api/earnings" + (queryMonth ? "?month=" + encodeURIComponent(queryMonth) : ""));
    const month = result.month;
    const paymentRows = (result.payments || []).map(payment => {
      const paidDate = payment.paidAt ? new Date(payment.paidAt).toLocaleString() : "—";
      return '<tr><td>' + escapeHtml(paidDate) + '</td>' +
        (state.account.role === "admin" ? '<td>' + escapeHtml(payment.agentName || "Delivery agent") + '</td>' : '') +
        '<td><strong>' + money(payment.amount) + '</strong></td>' +
        '<td>' + escapeHtml(payment.reference || "—") + '</td>' +
        '<td>' + escapeHtml(payment.note || "—") + '</td>' +
        (state.account.role === "admin" ? '<td>' + escapeHtml(payment.paidBy || "—") + '</td>' : '') +
        '</tr>';
    }).join("");
    const historyTable = '<div style="overflow-x:auto"><table class="admin-student-table" style="width:100%;border-collapse:collapse;text-align:left"><thead><tr><th style="padding:10px">Paid date</th>' +
      (state.account.role === "admin" ? '<th style="padding:10px">Agent</th>' : '') +
      '<th style="padding:10px">Amount</th><th style="padding:10px">Transfer reference</th><th style="padding:10px">Note</th>' +
      (state.account.role === "admin" ? '<th style="padding:10px">Recorded by</th>' : '') +
      '</tr></thead><tbody>' + (paymentRows || '<tr><td colspan="' + (state.account.role === "admin" ? 6 : 4) + '" style="padding:12px">No payment records for this month.</td></tr>') + '</tbody></table></div>';

    if (state.account.role === "agent") {
      const agent = result.agent || { completedDeliveries: 0, earned: 0, paid: 0, outstanding: 0 };
      panel.innerHTML = `
        <section class="earnings-card">
          <div class="dashboard-section-heading"><div><span class="eyebrow">${escapeHtml(month)} · YOUR MONTHLY EARNINGS</span><h2>${money(agent.earned)}</h2><p>${agent.completedDeliveries} completed deliveries × delivery earnings rate</p></div></div>
          <div class="restaurant-metrics">
            <article><span>Earned</span><strong>${money(agent.earned)}</strong><small>Completed deliveries</small></article>
            <article><span>Paid</span><strong>${money(agent.paid)}</strong><small>Recorded payouts</small></article>
            <article><span>Outstanding</span><strong>${money(agent.outstanding)}</strong><small>Still to be paid</small></article>
          </div>
          <div class="order-actions" style="display:flex;gap:10px;align-items:end;flex-wrap:wrap;margin-top:14px">
            <label>View month<input id="agentEarningsMonth" type="month" value="${escapeHtml(month)}" max="${escapeHtml(new Date().toISOString().slice(0,7))}"></label>
            <button type="button" class="secondary-button" data-refresh-earnings="agent">View month</button>
          </div>
          <p class="tiny muted">${escapeHtml(result.note || "Monthly delivery earnings and recorded payouts.")}</p>
        </section>
        <section class="dashboard-order-section"><div class="dashboard-section-heading"><div><h3>Monthly payment records</h3><p>Only payments recorded by an administrator appear here.</p></div></div>${historyTable}</section>`;
      return;
    }

    const agents = result.agents || [];
    const agentRows = agents.map(agent => {
      const noBalance = Number(agent.outstanding) <= 0;
      return '<tr>' +
        '<td style="padding:10px"><strong>' + escapeHtml(agent.name) + '</strong><br><small>' + escapeHtml(agent.username || agent.id) + '</small></td>' +
        '<td style="padding:10px">' + agent.completedDeliveries + '</td>' +
        '<td style="padding:10px">' + money(agent.earned) + '</td>' +
        '<td style="padding:10px">' + money(agent.paid) + '</td>' +
        '<td style="padding:10px"><strong>' + money(agent.outstanding) + '</strong></td>' +
        '<td style="padding:10px;min-width:260px">' +
          '<form data-agent-payment-form="' + escapeHtml(agent.id) + '" style="display:grid;gap:7px">' +
            '<label>Amount (₦)<input name="amount" type="number" min="1" max="' + Math.max(0, Number(agent.outstanding) || 0) + '" step="1" value="' + Math.max(0, Number(agent.outstanding) || 0) + '" required ' + (noBalance ? 'disabled' : '') + '></label>' +
            '<label>Transfer reference (optional)<input name="reference" maxlength="120" placeholder="Bank transfer reference" ' + (noBalance ? 'disabled' : '') + '></label>' +
            '<label>Note (optional)<input name="note" maxlength="300" placeholder="Payment note" ' + (noBalance ? 'disabled' : '') + '></label>' +
            '<button class="primary-button" type="submit" ' + (noBalance ? 'disabled' : '') + '>' + (noBalance ? 'No balance due' : 'Record payment') + '</button>' +
          '</form></td></tr>';
    }).join("");
    panel.innerHTML = `
      <section class="earnings-card">
        <div class="dashboard-section-heading"><div><span class="eyebrow">${escapeHtml(month)} · AGENT PAYROLL</span><h2>Monthly earnings &amp; payouts</h2><p>Delivery earnings are calculated at the configured per-delivery rate. Record a payment only after the transfer is actually made.</p></div></div>
        <div class="restaurant-metrics">
          <article><span>Deliveries</span><strong>${result.totals.completedDeliveries}</strong><small>Completed this month</small></article>
          <article><span>Total earned</span><strong>${money(result.totals.earned)}</strong><small>All agents</small></article>
          <article><span>Recorded as paid</span><strong>${money(result.totals.paid)}</strong><small>Recorded payouts</small></article>
          <article><span>Outstanding</span><strong>${money(result.totals.outstanding)}</strong><small>Still to be paid</small></article>
        </div>
        <div class="order-actions" style="display:flex;gap:10px;align-items:end;flex-wrap:wrap;margin-top:14px">
          <label>Payroll month<input id="adminEarningsMonth" type="month" value="${escapeHtml(month)}" max="${escapeHtml(new Date().toISOString().slice(0,7))}"></label>
          <button type="button" class="secondary-button" data-refresh-earnings="admin">View month</button>
        </div>
        <p class="tiny muted">${escapeHtml(result.note || "")}</p>
      </section>
      <section class="dashboard-order-section"><div class="dashboard-section-heading"><div><h3>Agent earnings &amp; payment entry</h3><p>Partial payments are supported. The outstanding balance decreases as payment records are added.</p></div></div>
        <div style="overflow-x:auto"><table class="admin-student-table" style="width:100%;border-collapse:collapse;text-align:left"><thead><tr><th style="padding:10px">Agent</th><th style="padding:10px">Deliveries</th><th style="padding:10px">Earned</th><th style="padding:10px">Paid</th><th style="padding:10px">Outstanding</th><th style="padding:10px">Record a payout</th></tr></thead><tbody>${agentRows || '<tr><td colspan="6" style="padding:12px">No delivery agents have been added yet.</td></tr>'}</tbody></table></div>
      </section>
      <section class="dashboard-order-section"><div class="dashboard-section-heading"><div><h3>Payment history</h3><p>Saved payout records for ${escapeHtml(month)}.</p></div></div>${historyTable}</section>`;
  } catch (error) {
    panel.innerHTML = '<div class="empty-state">Could not load earnings records: ' + escapeHtml(error.message) + '</div>';
  }
}

async function loadRestaurantChat(orderId) {
  const box = document.querySelector("#restaurantChatMessages-" + CSS.escape(orderId));
  if (!box) return;
  try {
    const result = await api("/api/orders/" + encodeURIComponent(orderId) + "/chat");
    const current = document.querySelector("#restaurantChatMessages-" + CSS.escape(orderId));
    if (!current) return;
    current.innerHTML = result.messages.length ? result.messages.map(m =>
      '<div class="dashboard-chat-message"><strong>' + escapeHtml(m.senderName) + '</strong><p>' + escapeHtml(m.message) + '</p><small>' + escapeHtml(new Date(m.sentAt).toLocaleTimeString()) + '</small></div>'
    ).join("") : '<p class="tiny muted">No messages yet. Send a pickup note to your agent.</p>';
    current.scrollTop = current.scrollHeight;
  } catch (error) {
    if (box) box.textContent = error.message;
  }
}

async function loadAgentChat(orderId) {
  const selector = "#agentChatMessages-" + CSS.escape(orderId);
  const box = document.querySelector(selector);
  if (!box) return;
  try {
    const result = await api("/api/orders/" + encodeURIComponent(orderId) + "/chat");
    const current = document.querySelector(selector);
    if (!current) return;
    current.innerHTML = result.messages.length ? result.messages.map(m =>
      '<div class="dashboard-chat-message"><strong>' + escapeHtml(m.senderName) + '</strong><p>' + escapeHtml(m.message) + '</p><small>' + escapeHtml(new Date(m.sentAt).toLocaleTimeString()) + '</small></div>'
    ).join("") : '<p class="tiny muted">No messages yet. Send a note to the student.</p>';
    current.scrollTop = current.scrollHeight;
  } catch (error) {
    box.textContent = error.message;
  }
}

async function saveStatus(orderId) {
  const select = document.querySelector(`[data-status-order="${CSS.escape(orderId)}"]`);
  if (!select) return;

  try {
    const payload = { status: select.value };
    if (state.account.role === "agent" && select.value === "Out for delivery") {
      const pickupVerificationCode = window.prompt("Enter the six-character pickup code given by the restaurant:");
      if (!pickupVerificationCode) return;
      payload.pickupVerificationCode = pickupVerificationCode.trim().toUpperCase();
    }
    await api(`/api/orders/${encodeURIComponent(orderId)}/status`, {
      method: "PATCH",
      body: JSON.stringify(payload)
    });
    showToast("Order status updated.");
    await loadDashboard();
  } catch (error) {
    showToast(error.message);
  }
}

async function assignAgent(orderId) {
  const select = document.querySelector(`[data-agent-order="${CSS.escape(orderId)}"]`);
  if (!select?.value) return showToast("Choose a delivery agent first.");

  try {
    await api(`/api/orders/${encodeURIComponent(orderId)}/assign`, {
      method: "PATCH",
      body: JSON.stringify({ agentId: select.value })
    });
    showToast("Delivery agent assigned.");
    await loadDashboard();
  } catch (error) {
    showToast(error.message);
  }
}

document.addEventListener("click", async event => {
  const button = event.target.closest("[data-reset-pickup-code]");
  if (!button) return;
  if (!window.confirm("Reset the pickup verification code for this order? The restaurant must share the new code with its assigned agent.")) return;
  button.disabled = true;
  try {
    const result = await api("/api/superadmin/orders/" + encodeURIComponent(button.dataset.resetPickupCode) + "/pickup-verification/reset", { method: "POST", body: JSON.stringify({}) });
    showToast(result.message || "Pickup verification reset.");
    await loadDashboard();
  } catch (error) {
    showToast(error.message || "Could not reset pickup verification.");
  } finally {
    button.disabled = false;
  }
});

function selectNextRotatingPopupAd(account, popupAds) {
  const ads = Array.isArray(popupAds) ? popupAds.filter(ad => ad && ad.id && ad.imageUrl && ad.targetUrl) : [];
  if (!ads.length) return null;
  const accountKey = String(account?.username || account?.id || "student").toLowerCase();
  const storageKey = "coc_student_popup_ad_rotation:" + accountKey;
  const byId = new Map(ads.map(ad => [String(ad.id), ad]));
  const shuffle = items => {
    const result = [...items];
    for (let i = result.length - 1; i > 0; i -= 1) {
      const j = Math.floor(Math.random() * (i + 1));
      [result[i], result[j]] = [result[j], result[i]];
    }
    return result;
  };
  try {
    let rotation = null;
    try { rotation = JSON.parse(localStorage.getItem(storageKey) || "null"); } catch {}
    const currentIds = new Set(byId.keys());
    const knownIds = new Set(Array.isArray(rotation?.poolIds) ? rotation.poolIds.map(String) : []);
    let queue = Array.isArray(rotation?.queue)
      ? rotation.queue.map(String).filter(id => currentIds.has(id))
      : [];
    const queuedIds = new Set(queue);
    const newlyEligible = ads.map(ad => String(ad.id)).filter(id => !knownIds.has(id) && !queuedIds.has(id));
    queue.push(...shuffle(newlyEligible));

    if (!queue.length) {
      queue = shuffle([...currentIds]);
      if (queue.length > 1 && queue[0] === String(rotation?.lastAdId || "")) {
        const swapIndex = queue.findIndex(id => id !== String(rotation.lastAdId));
        if (swapIndex > 0) [queue[0], queue[swapIndex]] = [queue[swapIndex], queue[0]];
      }
    }

    const selectedId = queue.shift();
    localStorage.setItem(storageKey, JSON.stringify({ queue, poolIds: [...currentIds], lastAdId: selectedId }));
    return byId.get(selectedId) || null;
  } catch {
    return ads[Math.floor(Math.random() * ads.length)];
  }
}

function showStudentLoginPopupAd(account) {
  if (!account || account.role !== "student") return;
  const storageKey = "coc_student_popup_ad_seen:" + String(account.username || account.id || "student");
  try { if (sessionStorage.getItem(storageKey) === "1") return; } catch {}
  api("/api/ads/public", { cache: "no-store" }).then(data => {
    if (!state.account || state.account.role !== "student" || data.hideAds || !Array.isArray(data.popupAds) || !data.popupAds.length) return;
    const ad = selectNextRotatingPopupAd(state.account, data.popupAds);
    if (!ad || !ad.id || !ad.imageUrl || !ad.targetUrl) return;
    if (document.getElementById("cocStudentPopupAd")) return;
    try { sessionStorage.setItem(storageKey, "1"); } catch {}

    if (!document.getElementById("cocStudentPopupAdStyles")) {
      const style = document.createElement("style");
      style.id = "cocStudentPopupAdStyles";
      style.textContent = "#cocStudentPopupAd{position:fixed;inset:0;z-index:10050;background:rgba(8,15,12,.76);display:grid;place-items:center;padding:18px;backdrop-filter:blur(5px)}#cocStudentPopupAd .coc-popup-card{position:relative;width:min(560px,100%);max-height:calc(100vh - 36px);overflow:auto;background:#fff;border-radius:22px;box-shadow:0 24px 80px #0007}#cocStudentPopupAd .coc-popup-close{position:absolute;right:12px;top:12px;z-index:2;min-width:104px;height:38px;padding:0 12px;border:0;border-radius:20px;background:#101915e8;color:#fff;font-size:12px;font-weight:800;cursor:pointer}#cocStudentPopupAd .coc-popup-close:disabled{opacity:.82;cursor:not-allowed}#cocStudentPopupAd .coc-popup-image{display:block;width:100%;max-height:360px;object-fit:cover;background:#f0f3f0}#cocStudentPopupAd .coc-popup-copy{padding:20px 22px 22px}#cocStudentPopupAd .coc-popup-label{font-size:11px;font-weight:900;letter-spacing:.12em;color:#176b45;text-transform:uppercase}#cocStudentPopupAd h2{margin:7px 0;color:#173e2b;font-size:24px}#cocStudentPopupAd p{color:#607067;line-height:1.55;margin:8px 0 16px}#cocStudentPopupAd .coc-popup-cta{display:inline-flex;justify-content:center;align-items:center;min-height:46px;padding:0 20px;border-radius:12px;background:#f28b19;color:#17120a;text-decoration:none;font-weight:900}@media(max-width:520px){#cocStudentPopupAd{padding:10px}#cocStudentPopupAd .coc-popup-card{border-radius:16px}#cocStudentPopupAd .coc-popup-image{max-height:260px}#cocStudentPopupAd .coc-popup-copy{padding:16px}#cocStudentPopupAd h2{font-size:20px}}";
      document.head.appendChild(style);
    }

    const overlay = document.createElement("div");
    overlay.id = "cocStudentPopupAd";
    overlay.setAttribute("role", "dialog");
    overlay.setAttribute("aria-modal", "true");
    overlay.setAttribute("aria-label", "Sponsored promotion");
    overlay.innerHTML = '<article class="coc-popup-card"><button type="button" class="coc-popup-close" aria-label="Skip advertisement in five seconds" disabled>Skip in 5s</button><img class="coc-popup-image" src="' + escapeHtml(ad.imageUrl) + '" alt="' + escapeHtml(ad.title || "Sponsored promotion") + '"><div class="coc-popup-copy"><span class="coc-popup-label">Sponsored · ChowOnCampus</span><h2>' + escapeHtml(ad.title) + '</h2><p>' + escapeHtml(ad.description || ("A promotion from " + (ad.advertiser || "our campus partner") + ".")) + '</p><a class="coc-popup-cta" href="' + escapeHtml(ad.targetUrl) + '" ' + (ad.destinationType === "external" ? 'target="_blank" rel="noopener noreferrer"' : '') + '>View promotion</a></div></article>';
    document.body.appendChild(overlay);
    api("/api/ads/" + encodeURIComponent(ad.id) + "/impression", { method: "POST", body: JSON.stringify({}) }).catch(() => {});
    const skipButton = overlay.querySelector(".coc-popup-close");
    let skipSeconds = 5;
    let skipTimer = null;
    const close = () => {
      if (skipButton.disabled) return;
      if (skipTimer) clearInterval(skipTimer);
      overlay.remove();
      document.removeEventListener("keydown", onKeyDown);
    };
    const onKeyDown = event => { if (event.key === "Escape") close(); };
    skipTimer = setInterval(() => {
      skipSeconds -= 1;
      if (skipSeconds > 0) {
        skipButton.textContent = "Skip in " + skipSeconds + "s";
      } else {
        clearInterval(skipTimer);
        skipTimer = null;
        skipButton.disabled = false;
        skipButton.textContent = "Skip ad";
        skipButton.setAttribute("aria-label", "Skip advertisement");
      }
    }, 1000);
    skipButton.addEventListener("click", close);
    overlay.addEventListener("click", event => { if (event.target === overlay) close(); });
    overlay.querySelector(".coc-popup-cta").addEventListener("click", () => {
      api("/api/ads/" + encodeURIComponent(ad.id) + "/click", { method: "POST", body: JSON.stringify({}) }).catch(() => {});
    });
    document.addEventListener("keydown", onKeyDown);
    overlay.querySelector(".coc-popup-close").focus();
  }).catch(error => console.warn("Could not load student login promotion:", error.message));
}

async function initialize() {
  const initialParams = new URLSearchParams(location.search);
    if ($("#year")) $("#year").textContent = new Date().getFullYear();
  try { const savedCart = JSON.parse(localStorage.getItem("coc_cart") || "[]"); if (Array.isArray(savedCart)) state.cart = savedCart.filter(item => item && item.id && item.restaurantId && Number(item.qty) > 0); } catch { state.cart = []; }

  try {
    const result = await api("/api/menu");
    state.restaurants = result.restaurants;
    renderRestaurants();
  } catch (error) {
    if ($("#restaurantList")) $("#restaurantList").innerHTML = `<div class="empty-state">Could not load the menu. Please refresh the page.</div>`;
  }

  renderCart();
  updateNavigation();

  // The delivery map starts inside a collapsed disclosure; recalculate its size when opened.
  const deliveryDisclosure = $("#deliveryDetailsDisclosure");
  if (deliveryDisclosure) {
    deliveryDisclosure.addEventListener("toggle", () => {
      if (deliveryDisclosure.open) setTimeout(() => deliveryMap?.invalidateSize(), 180);
    });
  }
  updateDeliveryModeFields();
  initDeliveryMap();

  try {
    const result = await api("/api/me");
    state.account = result.account;
    updateNavigation();
    if (state.account?.role === "student") showStudentLoginPopupAd(state.account);
    const currentParams = new URLSearchParams(location.search);
    // Keep the public homepage available to signed-in students. The dashboard has its own page.
    const isRestaurantDashboardPage = document.body.classList.contains("restaurant-dashboard-page");
    const isStudentDashboardPage = document.body.classList.contains("student-dashboard-page");
    if (isRestaurantDashboardPage && state.account?.role !== "restaurant") {
      location.replace("/restaurant-login.html");
      return;
    }
    if (isStudentDashboardPage && state.account?.role !== "student") {
      location.replace("/student-login.html");
      return;
    }
    const params = new URLSearchParams(location.search);
    if (state.account && ["student", "restaurant", "agent"].includes(state.account.role) &&
        (params.get("dashboard") === "1" || isRestaurantDashboardPage || isStudentDashboardPage)) {
      setView("dashboard");
      history.replaceState({}, "", location.pathname);
    }
  } catch (error) {
    console.error(error);
    if (document.body.classList.contains("restaurant-dashboard-page")) location.replace("/restaurant-login.html");
  }

  document.addEventListener("click", async event => {
    const foodBackReview = event.target.closest("[data-foodback-review]");
    if (foodBackReview) {
      if (!state.account?.isSuperAdmin) return showToast("Only the ultimate admin can review FoodBack orders.");
      const orderId = foodBackReview.dataset.foodbackOrder;
      const decision = foodBackReview.dataset.foodbackReview;
      const actionLabel = decision === "approve" ? "approve this order and notify the restaurant" : "reject this order and refund the student&#39;s FoodBack credits";
      if (!window.confirm("Are you sure you want to " + actionLabel + "?")) return;
      foodBackReview.disabled = true;
      try {
        const result = await api("/api/superadmin/foodback-orders/" + encodeURIComponent(orderId) + "/review", { method: "POST", body: JSON.stringify({ decision }) });
        showToast(result.message || "FoodBack order reviewed.");
        await loadDashboard();
      } catch (error) {
        showToast(error.message || "Could not review FoodBack order.");
        foodBackReview.disabled = false;
      }
      return;
    }
    const earningsRefresh = event.target.closest("[data-refresh-earnings]");
    if (earningsRefresh) {
      const monthInput = $("#adminEarningsMonth") || $("#agentEarningsMonth");
      await loadEarningsPanel(monthInput?.value || "");
      return;
    }
    const gpsButton = event.target.closest("#useMyLocation");
    if (gpsButton) {
      const message = $("#locationMessage");
      if (!navigator.geolocation) { message.textContent = "GPS is not supported by this browser. Please enter your location manually."; return; }
      gpsButton.disabled = true;
      message.textContent = "Requesting your location permission…";
      navigator.geolocation.getCurrentPosition(position => {
        setDeliveryPin(position.coords.latitude, position.coords.longitude, 17, "Current GPS location selected.");
        gpsButton.disabled = false;
      }, error => {
        message.textContent = error.code === 1 ? "Location permission was denied. Enter your hostel and landmark manually, or allow location in browser settings." : "Could not get GPS location. Check device location settings or enter your address manually.";
        gpsButton.disabled = false;
      }, { enableHighAccuracy: true, timeout: 12000, maximumAge: 60000 });
      return;
    }
    const deliveryMapButton = event.target.closest("#deliveryMapPickGps");
    if (deliveryMapButton) {
      const message = $("#locationMessage");
      if (!navigator.geolocation) { message.textContent = "GPS is not supported. Click the map to choose your delivery pin."; return; }
      deliveryMapButton.disabled = true;
      message.textContent = "Requesting location permission…";
      navigator.geolocation.getCurrentPosition(position => {
        setDeliveryPin(position.coords.latitude, position.coords.longitude, 17, "Current GPS location selected.");
        deliveryMapButton.disabled = false;
      }, error => {
        message.textContent = error.code === 1
          ? "Location permission was denied. Allow location in browser settings or click the map to choose a pin."
          : "Could not get GPS. Check device location settings or click the map to choose a pin.";
        deliveryMapButton.disabled = false;
      }, { enableHighAccuracy: true, timeout: 12000, maximumAge: 30000 });
      return;
    }
    const openChatButton = event.target.closest("[data-open-temp-chat]");
    if (openChatButton) { openFullPageChat(openChatButton.dataset.openTempChat, openChatButton.dataset.chatTitle || "Delivery chat"); return; }
    if (event.target.closest("#retryFullPageChat")) { const input = $("#fullPageChatForm")?.elements.message; if (input) input.disabled = false; const send = $("#fullPageChatForm")?.querySelector('button[type="submit"]'); if (send) send.disabled = false; refreshFullPageChat(); return; }
    if (event.target.closest("#closeFullPageChat")) { closeFullPageChat(); return; }
    if (event.target.closest("#temporaryChatPage") && event.target === $("#temporaryChatPage")) { closeFullPageChat(); return; }
    const viewButton = event.target.closest("[data-view]");
    if (viewButton && viewButton.dataset.view !== "login") setView(viewButton.dataset.view);

    if (event.target.closest("#catalogSearchForm")) {
      // Form submission is handled below; this branch intentionally does not intercept the click.
    }
    const clearCatalogSearch = event.target.closest("#clearCatalogSearch");
    if (clearCatalogSearch) {
      state.catalogSearchQuery = "";
      const searchInput = $("#catalogSearchInput");
      if (searchInput) searchInput.value = "";
      renderRestaurants();
      return;
    }

    const openMenu = event.target.closest("[data-open-menu]");
    if (openMenu) {
      state.selectedRestaurantId = openMenu.dataset.openMenu;
      renderMenu();
      $("#menuArea").scrollIntoView({ behavior: "smooth", block: "start" });
    }

    const addButton = event.target.closest("[data-add]");
    if (addButton) addToCart(addButton.dataset.add);

    if (event.target.closest("#addMenuItem")) {
      const rows = $("#restaurantMenuRows");
      if (rows && rows.querySelectorAll("[data-menu-row]").length < 70) {
        rows.insertAdjacentHTML("beforeend", renderMenuRow());
        const count = rows.querySelectorAll("[data-menu-row]").length;
        $("#menuItemCount").textContent = count + "/70 items";
        $("#addMenuItem").disabled = count >= 70;
      }
    }
    const removeMenuImage = event.target.closest("[data-remove-menu-image]");
    if (removeMenuImage) { const row=removeMenuImage.closest("[data-menu-row]"); const hidden=row?.querySelector('[name="image"]'); const picker=row?.querySelector('[name="imageFile"]'); const preview=row?.querySelector("[data-menu-image-preview]"); if(hidden)hidden.value="";if(picker)picker.value="";if(preview){preview.classList.remove("has-image");preview.innerHTML="<span>📷 No picture yet</span>";}removeMenuImage.hidden=true;return; }
    const removeMenuItem = event.target.closest("[data-remove-menu-item]");
    if (removeMenuItem) {
      const rows = $("#restaurantMenuRows");
      if (rows && rows.querySelectorAll("[data-menu-row]").length > 1) {
        removeMenuItem.closest("[data-menu-row]").remove();
        $("#menuItemCount").textContent = rows.querySelectorAll("[data-menu-row]").length + "/70 items";
        $("#addMenuItem").disabled = false;
      } else {
        showToast("Keep at least one menu item.");
      }
    }

    const quantityButton = event.target.closest("[data-qty]");
    if (quantityButton) {
      changeQuantity(quantityButton.dataset.qty, Number(quantityButton.dataset.delta));
    }

    if (event.target.closest("#closeMenu")) {
      state.selectedRestaurantId = null;
      renderMenu();
    }

    if (event.target.closest("#cartJump")) {
      const cartSection = $("#cartSection");
      if (cartSection && !document.body.classList.contains("food-home-page")) {
        event.preventDefault();
        cartSection.scrollIntoView({ behavior: "smooth" });
      } else {
        location.href = "/checkout.html";
      }
    }

    if (event.target.closest("#clearCart")) {
      state.cart = [];
      renderCart();
    }

    if (event.target.closest("#logoutButton") || event.target.closest("#sideLogoutButton")) await logout();

    if (event.target.closest("#refreshAdminStudents")) {
      await loadDashboard();
      return;
    }

    if (event.target.closest("#refreshRestaurantOrders")) {
      await refreshRestaurantOrdersInBackground(true);
      showToast("Orders refreshed without reloading your dashboard.");
      return;
    }

    const showPasswordButton = event.target.closest("[data-show-password-form]");
    if (showPasswordButton) {
      const form = document.getElementById("changePasswordForm");
      const toggle = document.getElementById("togglePasswordForm");
      const panel = document.getElementById("accountSecurityPanel");
      if (state.account?.role === "restaurant") showRestaurantDashboardPanel("accountSecurityPanel");
      if (form) {
        form.hidden = false;
        if (toggle) { toggle.setAttribute("aria-expanded", "true"); toggle.textContent = "✕ Close password form"; }
        panel?.scrollIntoView({ behavior: "smooth", block: "start" });
        form.querySelector("input[name=currentPassword]")?.focus({ preventScroll: true });
      }
      return;
    }

    if (event.target.closest("#togglePasswordForm")) {
      const toggle = event.target.closest("#togglePasswordForm");
      const form = document.getElementById("changePasswordForm");
      if (form) {
        form.hidden = !form.hidden;
        toggle.setAttribute("aria-expanded", String(!form.hidden));
        toggle.textContent = form.hidden ? "🔐 Change password" : "✕ Close password form";
        if (!form.hidden) form.querySelector("input[name=currentPassword]")?.focus({ preventScroll: true });
      }
      return;
    }

    const showMenuEditorButton = event.target.closest("[data-show-menu-editor]");
    if (showMenuEditorButton) {
      const manager = document.getElementById("restaurantMenuManager");
      const editor = document.getElementById("restaurantMenuEditor");
      const locationPanel = manager?.querySelector(".restaurant-location-manager");
      if (state.account?.role === "restaurant") showRestaurantDashboardPanel("restaurantMenuManager");
      if (locationPanel) locationPanel.hidden = true;
      if (editor) {
        editor.hidden = false;
        editor.scrollIntoView({ behavior: "smooth", block: "start" });
        document.getElementById("restaurantMenuForm")?.focus({ preventScroll: true });
      }
      return;
    }

    const restaurantJumpButton = event.target.closest("[data-restaurant-jump]");
    if (restaurantJumpButton) {
      const targetId = restaurantJumpButton.dataset.restaurantJump;
      if (state.account?.role === "restaurant") {
        showRestaurantDashboardPanel(targetId);
        const manager = document.getElementById("restaurantMenuManager");
        if (targetId === "restaurantMenuManager" && manager) {
          const locationPanel = manager.querySelector(".restaurant-location-manager");
          const editor = document.getElementById("restaurantMenuEditor");
          if (locationPanel) locationPanel.hidden = false;
          if (editor) editor.hidden = true;
          if (!restaurantPickupMapReady) {
            const restaurant = state.restaurants.find(item => item.id === state.account.restaurantId);
            if (restaurant) initRestaurantPickupMap(restaurant);
          } else if (restaurantPickupMap) {
            setTimeout(() => restaurantPickupMap && restaurantPickupMap.invalidateSize(), 100);
          }
        }
      } else {
        document.getElementById(targetId)?.scrollIntoView({ behavior: "smooth", block: "start" });
      }
      return;
    }

    const adminJumpButton = event.target.closest("[data-admin-jump]");
    if (adminJumpButton) {
      document.getElementById(adminJumpButton.dataset.adminJump)?.scrollIntoView({ behavior: "smooth", block: "start" });
      return;
    }

    const studentBanButton = event.target.closest("[data-toggle-student-ban]");
    if (studentBanButton) {
      const studentId = studentBanButton.dataset.toggleStudentBan;
      const studentName = studentBanButton.dataset.studentName || "this student";
      const isBanned = studentBanButton.dataset.studentBanned === "true";
      const nextBanned = !isBanned;
      const action = nextBanned ? "ban" : "unban";
      if (!confirm((nextBanned ? "Ban " : "Unban ") + studentName + "? " + (nextBanned ? "They will be signed out and won't be able to log in." : "They will be able to log in again."))) return;
      studentBanButton.disabled = true;
      studentBanButton.textContent = nextBanned ? "Banning…" : "Unbanning…";
      try {
        const result = await api("/api/admin/students/" + encodeURIComponent(studentId) + "/ban", {
          method: "PATCH",
          body: JSON.stringify({ banned: nextBanned })
        });
        showToast(result.message || ("Student " + action + "ned."));
        await loadDashboard();
      } catch (error) {
        showToast(error.message);
        studentBanButton.disabled = false;
        studentBanButton.textContent = isBanned ? "Unban student" : "Ban student";
      }
      return;
    }

    const deleteRestaurantButton = event.target.closest("[data-delete-restaurant]");
    if (deleteRestaurantButton) {
      const restaurantId = deleteRestaurantButton.dataset.deleteRestaurant;
      const restaurantName = deleteRestaurantButton.dataset.restaurantName || "this restaurant";
      if (!confirm("Delete " + restaurantName + "? It will disappear from the student menu and its login will be disabled. Completed order history will be kept. Restaurants with active orders cannot be deleted.")) return;
      deleteRestaurantButton.disabled = true;
      deleteRestaurantButton.textContent = "Deleting…";
      try {
        const result = await api("/api/admin/restaurants/" + encodeURIComponent(restaurantId), { method: "DELETE" });
        showToast(result.message || "Restaurant deleted.");
        await refreshPublicMenu();
        await loadDashboard();
      } catch (error) {
        showToast(error.message);
        deleteRestaurantButton.disabled = false;
        deleteRestaurantButton.textContent = "Delete restaurant";
      }
      return;
    }

    const statusButton = event.target.closest("[data-save-status]");
    if (statusButton) await saveStatus(statusButton.dataset.saveStatus);

    const assignSelect = event.target.closest("[data-agent-order]");
    if (assignSelect) {
      // Assignment is saved by the adjacent button below.
      const orderId = assignSelect.dataset.agentOrder;
      const existing = document.querySelector(`[data-save-agent="${CSS.escape(orderId)}"]`);
      if (!existing) {
        const button = document.createElement("button");
        button.className = "secondary-button";
        button.textContent = "Assign";
        button.dataset.saveAgent = orderId;
        assignSelect.parentElement.parentElement.appendChild(button);
      }
    }

    const assignButton = event.target.closest("[data-save-agent]");
    if (assignButton) await assignAgent(assignButton.dataset.saveAgent);

    if (event.target.closest("#brandHome")) {
      state.selectedRestaurantId = null;
      renderMenu();
      setView("home");
    }
  });

  const catalogSearchForm = $("#catalogSearchForm");
  if (catalogSearchForm) {
    catalogSearchForm.addEventListener("submit", event => {
      event.preventDefault();
      state.catalogSearchQuery = $("#catalogSearchInput").value.trim();
      renderRestaurants();
    });
  }

  $("#checkoutForm")?.addEventListener("submit", placeOrder);

  $("#trackForm")?.addEventListener("submit", event => {
    event.preventDefault();
    trackOrder($("#trackId").value);
  });
  document.addEventListener("submit", event => {
    const studentTrackForm = event.target.closest("#studentTrackForm");
    if (!studentTrackForm) return;
    event.preventDefault();
    trackOrder($("#studentTrackId").value, false, "#studentTrackResult", "#studentTrackId");
  });
  document.addEventListener("submit", async event => {

    const vendorUploadForm = event.target.closest("#vendorDocumentUploadForm");
    if (vendorUploadForm) {
      event.preventDefault();
      const file = vendorUploadForm.elements.document.files[0];
      const message = $("#vendorDocumentUploadMessage");
      const button = vendorUploadForm.querySelector('button[type="submit"]');
      if (!file) { message.textContent = "Choose a document first."; return; }
      if (file.size > 4 * 1024 * 1024) { message.textContent = "Each document must be 4 MB or smaller."; return; }
      if (!["application/pdf", "image/jpeg", "image/png"].includes(file.type)) { message.textContent = "Only PDF, JPG and PNG files are accepted."; return; }
      button.disabled = true;
      message.textContent = "Encrypting and securely uploading your document…";
      try {
        const base64 = await new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onerror = () => reject(new Error("Could not read the selected file."));
          reader.onload = () => resolve(String(reader.result).split(",")[1] || "");
          reader.readAsDataURL(file);
        });
        const result = await api("/api/restaurant/vendor-verification/documents", { method: "POST", body: JSON.stringify({ type: vendorUploadForm.elements.type.value, filename: file.name, mimeType: file.type, dataBase64: base64 }) });
        showToast(result.message || "Document uploaded.");
        await loadDashboard();
      } catch (error) { message.textContent = error.message; }
      finally { button.disabled = false; }
      return;
    }
    const vendorResubmitForm = event.target.closest("#vendorResubmitForm");
    if (vendorResubmitForm) {
      event.preventDefault();
      const button = vendorResubmitForm.querySelector('button[type="submit"]');
      const message = $("#vendorResubmitMessage");
      button.disabled = true;
      message.textContent = "Submitting your application for review…";
      try {
        const result = await api("/api/restaurant/vendor-verification/resubmit", { method: "POST", body: JSON.stringify({}) });
        message.textContent = result.message;
        message.classList.add("success");
        await loadDashboard();
        showToast("Verification application resubmitted.");
      } catch (error) { message.textContent = error.message; }
      finally { button.disabled = false; }
      return;
    }
    const fullChatForm = event.target.closest("#fullPageChatForm");
    if (fullChatForm) {
      event.preventDefault();
      const input = fullChatForm.elements.message;
      const message = input.value.trim();
      const orderId = activeFullPageChatOrderId;
      if (!message || !orderId) return;
      const button = fullChatForm.querySelector('button[type="submit"]');
      button.disabled = true;
      try {
        await api("/api/orders/" + encodeURIComponent(orderId) + "/chat", {method:"POST", body:JSON.stringify({message})});
        input.value = "";
        await refreshFullPageChat(orderId);
        input.focus({preventScroll:true});
      } catch (error) { $("#fullPageChatNotice").textContent = error.message; }
      finally { if (orderId === activeFullPageChatOrderId && input.isConnected && !input.disabled) button.disabled = false; }
      return;
    }
    const agentPaymentForm = event.target.closest("[data-agent-payment-form]");
    if (agentPaymentForm) {
      event.preventDefault();
      const button = agentPaymentForm.querySelector('button[type="submit"]');
      const values = new FormData(agentPaymentForm);
      const month = $("#adminEarningsMonth")?.value || "";
      const payload = {
        agentId: agentPaymentForm.dataset.agentPaymentForm,
        month,
        amount: Number(values.get("amount")),
        reference: String(values.get("reference") || "").trim(),
        note: String(values.get("note") || "").trim()
      };
      button.disabled = true;
      button.textContent = "Saving record…";
      try {
        const result = await api("/api/admin/agent-payments", { method: "POST", body: JSON.stringify(payload) });
        showToast(result.message || "Payment record saved.");
        await loadEarningsPanel(month);
      } catch (error) {
        showToast(error.message);
        button.disabled = false;
        button.textContent = "Record payment";
      }
      return;
    }
    const ratingForm = event.target.closest("[data-order-rating]");
    if (ratingForm) {
      event.preventDefault();
      const button = ratingForm.querySelector('button[type="submit"]');
      const message = ratingForm.querySelector("[data-rating-message]");
      const values = new FormData(ratingForm);
      const foodRatings = Array.from(ratingForm.querySelectorAll('select[name^="food-"]')).map(select => ({ itemId: select.name.slice(5), rating: Number(select.value) }));
      const payload = { restaurantRating: Number(values.get("restaurantRating")), agentRating: values.get("agentRating") ? Number(values.get("agentRating")) : null, foodRatings, restaurantComment: String(values.get("restaurantComment") || "").trim(), agentComment: String(values.get("agentComment") || "").trim() };
      button.disabled = true;
      message.textContent = "Submitting your ratings…";
      try {
        const result = await api("/api/orders/" + encodeURIComponent(ratingForm.dataset.orderRating) + "/rating", { method: "POST", body: JSON.stringify(payload) });
        message.textContent = result.message;
        showToast("Thanks for your feedback!");
        await loadDashboard();
      } catch (error) { message.textContent = error.message; button.disabled = false; }
      return;
    }
    const passwordForm = event.target.closest("#changePasswordForm");
    if (passwordForm) {
      event.preventDefault();
      const message = $("#changePasswordMessage");
      const button = $("#changePasswordButton");
      const values = Object.fromEntries(new FormData(passwordForm).entries());
      if (values.newPassword !== values.confirmPassword) { message.textContent = "New password and confirmation do not match."; return; }
      button.disabled = true;
      message.textContent = "Changing password…";
      try {
        const result = await api("/api/account/change-password", { method: "POST", body: JSON.stringify(values) });
        message.textContent = result.message;
        message.classList.add("success");
        const role = state.account?.role;
        state.account = null;
        updateNavigation();
        setTimeout(() => { location.href = role === "student" ? "/student-login.html" : role === "restaurant" ? "/restaurant-login.html" : role === "agent" ? "/agent-login.html" : "/admin-login.html"; }, 700);
      } catch (error) {
        message.textContent = error.message;
        message.classList.remove("success");
        button.disabled = false;
      }
      return;
    }
    const availabilityButton = event.target.closest("#toggleAgentAvailability");
    if (availabilityButton) {
      await setAgentAvailability(!state.agentOnline);
      return;
    }
    if (event.target.closest("#refreshAgentOrders")) { await refreshAgentDashboardInBackground(true); showToast("Deliveries refreshed."); return; }
    if (event.target.closest("#toggleAgentOnline")) {
      const button = event.target.closest("#toggleAgentOnline");
      const wantsOnline = !Boolean(state.agentProfile?.online);
      button.disabled = true;
      try {
        if (wantsOnline && !navigator.geolocation) throw new Error("This browser does not support GPS. Use a browser with location support.");
        await api("/api/agent/availability", {
          method: "PATCH",
          body: JSON.stringify({ online: wantsOnline })
        });
        state.agentProfile = { ...(state.agentProfile || {}), online: wantsOnline };
        if (!wantsOnline) stopAgentGps();
        await loadDashboard();
        if (wantsOnline && navigator.geolocation) {
          startAgentGps();
          navigator.geolocation.getCurrentPosition(publishAgentGps, error => {
            const status = $("#agentGpsStatus");
            if (status) status.textContent = error.code === 1
              ? "Location permission denied. Allow location access in browser settings, then try again."
              : "GPS unavailable. Check device location services and try again.";
          }, { enableHighAccuracy: true, maximumAge: 0, timeout: 15000 });
        }
      } catch (error) {
        showToast(error.message);
        button.disabled = false;
      }
      return;
    }
    const useRestaurantGps = event.target.closest("#restaurantUseGps");
    if (useRestaurantGps) {
      const message = $("#restaurantPickupMapMessage");
      if (!navigator.geolocation) { message.textContent = "GPS is not supported by this browser. Click the map to place the pin manually."; return; }
      useRestaurantGps.disabled = true;
      message.textContent = "Requesting location permission…";
      navigator.geolocation.getCurrentPosition(position => {
        setRestaurantPickupPin(position.coords.latitude, position.coords.longitude, 17);
        message.textContent = "GPS selected. Save the pickup pin to keep it.";
        useRestaurantGps.disabled = false;
      }, error => {
        message.textContent = error.code === 1 ? "Location permission denied. Allow location in browser settings or click the map to place the pin." : "Could not get GPS. Check device location settings or click the map.";
        useRestaurantGps.disabled = false;
      }, { enableHighAccuracy: true, timeout: 12000, maximumAge: 30000 });
      return;
    }
    const saveRestaurantPin = event.target.closest("#saveRestaurantPickupPin");
    if (saveRestaurantPin) {
      const message = $("#restaurantPickupMapMessage");
      const latitude = $("#restaurantPickupLatitude").value;
      const longitude = $("#restaurantPickupLongitude").value;
      if (latitude === "" || longitude === "") { message.textContent = "Use GPS or click the map to choose a pickup point first."; return; }
      saveRestaurantPin.disabled = true;
      message.textContent = "Saving pickup pin…";
      try {
        const result = await api("/api/restaurant/location-coordinates", { method: "PATCH", body: JSON.stringify({ latitude: Number(latitude), longitude: Number(longitude) }) });
        const restaurant = state.restaurants.find(item => item.id === state.account.restaurantId);
        if (restaurant) { restaurant.latitude = result.latitude; restaurant.longitude = result.longitude; }
        message.textContent = "Pickup pin saved. The system can now use this restaurant location to find the nearest available agent.";
        showToast("Restaurant pickup pin saved.");
      } catch (error) {
        message.textContent = error.message;
      } finally { saveRestaurantPin.disabled = false; }
      return;
    }
    const locationForm = event.target.closest("#restaurantLocationForm");
    if (locationForm) {
      event.preventDefault();
      const button = $("#saveRestaurantLocation");
      const message = $("#restaurantLocationMessage");
      button.disabled = true;
      message.textContent = "Saving location…";
      try {
        const result = await api("/api/restaurant/location", { method: "PUT", body: JSON.stringify({ location: $("#restaurantLocationInput").value.trim() }) });
        const restaurant = state.restaurants.find(item => item.id === state.account.restaurantId);
        if (restaurant) restaurant.location = result.location;
        message.textContent = "Location saved successfully.";
        message.classList.add("success");
        await refreshPublicMenu();
        showToast("Restaurant location updated.");
      } catch (error) {
        message.textContent = error.message;
        message.classList.remove("success");
      } finally { button.disabled = false; }
      return;
    }
    const menuForm = event.target.closest("#restaurantMenuForm");
    if (menuForm) {
      event.preventDefault();
      const message = $("#restaurantMenuMessage");
      const saveButton = $("#saveRestaurantMenu");
      const rows = [...menuForm.querySelectorAll("[data-menu-row]")];
      if (rows.length < 1 || rows.length > 70) return showToast("Your menu must have 1–70 items.");
      const items = rows.map(row => ({
        id: row.querySelector('[name="id"]').value,
        name: row.querySelector('[name="name"]').value.trim(),
        price: Number(row.querySelector('[name="price"]').value),
        category: row.querySelector('[name="category"]').value.trim() || "Meals",
        image: row.querySelector('[name="image"]')?.value || "",
        available: row.querySelector('[name="available"]').checked
      }));
      saveButton.disabled = true;
      message.textContent = "Saving menu…";
      try {
        const result = await api("/api/restaurant/menu", { method: "PUT", body: JSON.stringify({ items }) });
        const restaurant = state.restaurants.find(item => item.id === state.account.restaurantId);
        if (restaurant) restaurant.items = result.items;
        result.items.forEach((item, index) => {
          const idInput = menuForm.querySelectorAll('[name="id"]')[index];
          if (idInput) idInput.value = item.id;
        });
        await refreshPublicMenu();
        message.textContent = "Menu saved. Students will see the updated prices and item availability on their next menu refresh.";
        $("#menuItemCount").textContent = result.items.length + "/70 items";
        $("#addMenuItem").disabled = result.items.length >= 70;
      } catch (error) { message.textContent = error.message; }
      finally { saveButton.disabled = false; }
      return;
    }
    const addRestaurantForm = event.target.closest("#adminAddRestaurantForm");
    if (addRestaurantForm) {
      event.preventDefault();
      const message = $("#adminAddRestaurantMessage");
      const button = addRestaurantForm.querySelector('button[type="submit"]');
      const values = Object.fromEntries(new FormData(addRestaurantForm).entries());
      values.firstItemPrice = Number(values.firstItemPrice);
      button.disabled = true;
      message.textContent = "Creating restaurant…";
      try {
        const result = await api("/api/admin/restaurants", { method: "POST", body: JSON.stringify(values) });
        message.textContent = result.message + " Restaurant ID: " + result.restaurant.id;
        message.classList.add("success");
        if (addRestaurantForm) addRestaurantForm.reset();
        await loadDashboard();
        showToast("Restaurant added successfully.");
      } catch (error) {
        message.textContent = error.message;
        message.classList.remove("success");
      } finally { button.disabled = false; }
      return;
    }
    const agentProfileForm = event.target.closest("[data-agent-profile-update]");
    if (agentProfileForm) {
      event.preventDefault();
      const button = agentProfileForm.querySelector('button[type="submit"]');
      const message = agentProfileForm.querySelector("[data-agent-profile-message]");
      const values = Object.fromEntries(new FormData(agentProfileForm).entries());
      button.disabled = true;
      message.textContent = "Saving agent profile…";
      try {
        const result = await api("/api/admin/agents/" + encodeURIComponent(agentProfileForm.dataset.agentProfileUpdate) + "/profile", {
          method: "PATCH", body: JSON.stringify(values)
        });
        message.textContent = result.message;
        message.classList.add("success");
        await loadDashboard();
        showToast("Agent profile updated.");
      } catch (error) {
        message.textContent = error.message;
        message.classList.remove("success");
        button.disabled = false;
      }
      return;
    }
    const addAgentForm = event.target.closest("#adminAddAgentForm");
    if (addAgentForm) {
      event.preventDefault();
      const message = $("#adminAddAgentMessage");
      const button = addAgentForm.querySelector('button[type="submit"]');
      const values = Object.fromEntries(new FormData(addAgentForm).entries());
      button.disabled = true;
      message.textContent = "Creating delivery agent…";
      try {
        const result = await api("/api/admin/agents", { method: "POST", body: JSON.stringify(values) });
        message.textContent = result.message + " Agent ID: " + result.agent.id;
        message.classList.add("success");
        if (addAgentForm) addAgentForm.reset();
        await loadDashboard();
        showToast("Delivery agent added successfully.");
      } catch (error) {
        message.textContent = error.message;
        message.classList.remove("success");
      } finally { button.disabled = false; }
      return;
    }
    const restaurantForm = event.target.closest("[data-restaurant-chat-order]");
    if (restaurantForm) {
      event.preventDefault();
      const orderId = restaurantForm.dataset.restaurantChatOrder;
      const input = restaurantForm.elements.message;
      const message = input.value.trim();
      if (!message) return;
      const button = restaurantForm.querySelector("button[type=submit]");
      button.disabled = true;
      try {
        await api("/api/orders/" + encodeURIComponent(orderId) + "/chat", { method: "POST", body: JSON.stringify({ message }) });
        input.value = "";
        const status = document.querySelector('[data-restaurant-chat-status="' + CSS.escape(orderId) + '"]');
        if (status) status.textContent = "Message sent to the delivery agent.";
        await loadRestaurantChat(orderId);
      } catch (error) {
        const status = document.querySelector('[data-restaurant-chat-status="' + CSS.escape(orderId) + '"]');
        if (status) status.textContent = error.message;
      } finally { button.disabled = false; }
      return;
    }
    const agentForm = event.target.closest("[data-agent-chat-order]");
    if (agentForm) {
      event.preventDefault();
      const orderId = agentForm.dataset.agentChatOrder;
      const input = agentForm.elements.message;
      const message = input.value.trim();
      if (!message) return;
      const button = agentForm.querySelector("button[type=submit]");
      button.disabled = true;
      try {
        await api("/api/orders/" + encodeURIComponent(orderId) + "/chat", { method: "POST", body: JSON.stringify({ message }) });
        input.value = "";
        const status = document.querySelector('[data-agent-chat-status="' + CSS.escape(orderId) + '"]');
        if (status) status.textContent = "Message sent to the student.";
        await loadAgentChat(orderId);
      } catch (error) {
        const status = document.querySelector('[data-agent-chat-status="' + CSS.escape(orderId) + '"]');
        if (status) status.textContent = error.message;
      } finally { button.disabled = false; }
      return;
    }
    const form = event.target.closest("#customerChatForm");
    if (!form) return;
    event.preventDefault();
    const input = form.elements.message;
    const message = input.value.trim();
    if (!message) return;
    const button = form.querySelector("button[type=submit]");
    button.disabled = true;
    try {
      await api("/api/orders/" + encodeURIComponent(form.dataset.chatOrder) + "/chat", { method: "POST", body: JSON.stringify({ message }) });
      input.value = "";
      $("#customerChatStatus").textContent = "Message sent.";
      await loadCustomerChat(form.dataset.chatOrder);
    } catch (error) { $("#customerChatStatus").textContent = error.message; }
    finally { button.disabled = false; }
  });
  try {
    const savedOrderId = localStorage.getItem("coc_last_order_id");
    if (savedOrderId && $("#trackId")) {
      $("#trackId").value = savedOrderId;
      trackOrder(savedOrderId, true);
    }
  } catch {}
  startTrackingRefresh();
  // Keep orders current without interrupting staff while they handle an order.
  window.setInterval(() => {
    if (state.account?.role === "agent") refreshAgentDashboardInBackground();
    else if (state.account?.role === "restaurant") refreshRestaurantOrdersInBackground();
    else if (state.account?.role === "student") refreshStudentOrdersInBackground();
  }, 10000);
  window.addEventListener("focus", () => {
    if (state.account?.role === "agent") refreshAgentDashboardInBackground();
    else if (state.account?.role === "restaurant") refreshRestaurantOrdersInBackground();
  });
  // Keep student prices and sold-out status current even when the portal stays open.
  window.addEventListener("focus", refreshPublicMenu);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") refreshPublicMenu();
  });
  window.setInterval(() => {
    if (document.visibilityState === "visible") refreshPublicMenu();
  }, 20000);
}

initialize();
