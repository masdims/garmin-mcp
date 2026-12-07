(function () {
  "use strict";

  var ORIGIN = window.location.origin;
  var MCP_URL = ORIGIN + "/mcp";
  var RESOURCE_URL = MCP_URL;
  var STORAGE_KEY = "garmin_runlab_oauth_v1";
  var CLIENT_KEY = "garmin_runlab_client_v1";
  var PENDING_KEY = "garmin_runlab_oauth_pending";
  var PROTOCOL_VERSION = "2025-11-25";
  var rpcId = 0;
  var initialized = false;
  var initializationPromise = null;
  var mcpSessionId = null;
  var tools = [];
  var latestExport = {};
  var toastTimer = null;
  var installPrompt = null;

  function $(selector) { return document.querySelector(selector); }
  function $all(selector) { return Array.prototype.slice.call(document.querySelectorAll(selector)); }
  function todayJakarta() {
    var parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Jakarta", year: "numeric", month: "2-digit", day: "2-digit"
    }).formatToParts(new Date());
    var map = {};
    parts.forEach(function (p) { map[p.type] = p.value; });
    return map.year + "-" + map.month + "-" + map.day;
  }
  function dateOffset(days) {
    var d = new Date(todayJakarta() + "T12:00:00+07:00");
    d.setDate(d.getDate() + days);
    var parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Jakarta", year: "numeric", month: "2-digit", day: "2-digit"
    }).formatToParts(d);
    var map = {};
    parts.forEach(function (p) { map[p.type] = p.value; });
    return map.year + "-" + map.month + "-" + map.day;
  }
  function formatDate(value, options) {
    if (!value) return "—";
    var date = new Date(value.length === 10 ? value + "T12:00:00+07:00" : value);
    if (isNaN(date.getTime())) return String(value);
    return new Intl.DateTimeFormat("en-GB", Object.assign({
      day: "2-digit", month: "short", year: "numeric", timeZone: "Asia/Jakarta"
    }, options || {})).format(date);
  }
  function escapeHtml(value) {
    return String(value == null ? "" : value).replace(/[&<>"']/g, function (c) {
      return ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c];
    });
  }
  function number(value, digits) {
    if (value === null || value === undefined || value === "" || !isFinite(Number(value))) return "—";
    return new Intl.NumberFormat("en-US", { maximumFractionDigits: digits == null ? 0 : digits }).format(Number(value));
  }
  function km(meters, digits) {
    if (meters === null || meters === undefined || !isFinite(Number(meters))) return "—";
    return number(Number(meters) / 1000, digits == null ? 2 : digits);
  }
  function paceFromSpeed(speed) {
    if (!speed || !isFinite(Number(speed)) || Number(speed) <= 0) return "—";
    var total = Math.round(1000 / Number(speed));
    return Math.floor(total / 60) + ":" + String(total % 60).padStart(2, "0");
  }
  function duration(seconds) {
    if (seconds == null || !isFinite(Number(seconds))) return "—";
    var n = Math.max(0, Math.round(Number(seconds)));
    var h = Math.floor(n / 3600), m = Math.floor((n % 3600) / 60), s = n % 60;
    if (h) return h + "h " + String(m).padStart(2, "0") + "m";
    return m + "m " + String(s).padStart(2, "0") + "s";
  }
  function firstValue(object, keys) {
    if (!object || typeof object !== "object") return undefined;
    for (var i = 0; i < keys.length; i++) {
      if (object[keys[i]] !== undefined && object[keys[i]] !== null) return object[keys[i]];
    }
    return undefined;
  }
  function recursiveValue(object, keys, depth) {
    if (!object || typeof object !== "object" || depth > 5) return undefined;
    var direct = firstValue(object, keys);
    if (direct !== undefined) return direct;
    var vals = Array.isArray(object) ? object : Object.keys(object).map(function (k) { return object[k]; });
    for (var i = 0; i < vals.length; i++) {
      var found = recursiveValue(vals[i], keys, depth + 1);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  function showToast(message, kind) {
    var node = $("#toast");
    node.textContent = message;
    node.className = "toast show" + (kind ? " " + kind : "");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { node.className = "toast"; }, 4300);
  }
  function setAlert(message) {
    var node = $("#globalAlert");
    node.textContent = message;
    node.hidden = !message;
  }
  function setLoading(on, title, subtitle) {
    $("#loadingOverlay").hidden = !on;
    if (title) $("#loadingTitle").textContent = title;
    if (subtitle) $("#loadingSubtitle").textContent = subtitle;
  }
  function getStoredTokens() {
    try { return JSON.parse(localStorage.getItem(STORAGE_KEY) || "null"); } catch (_) { return null; }
  }
  function storeTokens(tokens) {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(tokens));
    updateConnectionUI(true);
    window.dispatchEvent(new Event("runlab:connected"));
  }
  function clearTokens() {
    localStorage.removeItem(STORAGE_KEY);
    initialized = false;
    initializationPromise = null;
    mcpSessionId = null;
    updateConnectionUI(false);
  }
  function getClient() {
    try { return JSON.parse(localStorage.getItem(CLIENT_KEY) || "null"); } catch (_) { return null; }
  }
  function randomB64Url(length) {
    var bytes = new Uint8Array(length);
    crypto.getRandomValues(bytes);
    var binary = "";
    bytes.forEach(function (b) { binary += String.fromCharCode(b); });
    return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
  }
  async function sha256B64Url(value) {
    var digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
    var bytes = new Uint8Array(digest), binary = "";
    bytes.forEach(function (b) { binary += String.fromCharCode(b); });
    return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
  }
  async function getJson(url, options) {
    var response = await fetch(url, options || { headers: { "Accept": "application/json" }, cache: "no-store" });
    var text = await response.text();
    var data = {};
    try { data = text ? JSON.parse(text) : {}; } catch (_) { data = { raw: text }; }
    if (!response.ok) {
      var message = (data && (data.error_description || data.error || data.message)) || ("HTTP " + response.status);
      throw new Error(String(message));
    }
    return data;
  }
  async function oauthMetadata() {
    var pair = await Promise.all([
      getJson(ORIGIN + "/.well-known/oauth-authorization-server"),
      getJson(ORIGIN + "/.well-known/oauth-protected-resource/mcp")
    ]);
    return { auth: pair[0], resource: pair[1] };
  }
  async function startOAuth() {
    setLoading(true, "Opening secure Garmin connection…", "Preparing OAuth 2.1 authorization");
    try {
      var metadata = await oauthMetadata();
      var redirectUri = ORIGIN + "/oauth/callback";
      var client = getClient();
      if (!client || !client.client_id || !Array.isArray(client.redirect_uris) || client.redirect_uris[0] !== redirectUri) {
        var registration = await getJson(metadata.auth.registration_endpoint, {
          method: "POST",
          headers: { "Content-Type": "application/json", "Accept": "application/json" },
          body: JSON.stringify({
            client_name: "Garmin RunLab",
            redirect_uris: [redirectUri],
            grant_types: ["authorization_code", "refresh_token"],
            response_types: ["code"],
            token_endpoint_auth_method: "none"
          })
        });
        if (!registration.client_id) throw new Error("OAuth registration did not return a client_id.");
        client = registration;
        localStorage.setItem(CLIENT_KEY, JSON.stringify(client));
      }
      var verifier = randomB64Url(64);
      var challenge = await sha256B64Url(verifier);
      var state = randomB64Url(24);
      sessionStorage.setItem(PENDING_KEY, JSON.stringify({
        verifier: verifier, state: state, clientId: client.client_id,
        redirectUri: redirectUri, resource: metadata.resource.resource || RESOURCE_URL,
        tokenEndpoint: metadata.auth.token_endpoint
      }));
      var authorize = new URL(metadata.auth.authorization_endpoint);
      authorize.searchParams.set("response_type", "code");
      authorize.searchParams.set("client_id", client.client_id);
      authorize.searchParams.set("redirect_uri", redirectUri);
      authorize.searchParams.set("code_challenge", challenge);
      authorize.searchParams.set("code_challenge_method", "S256");
      authorize.searchParams.set("state", state);
      authorize.searchParams.set("scope", "garmin:read offline_access");
      authorize.searchParams.set("resource", metadata.resource.resource || RESOURCE_URL);
      window.location.assign(authorize.toString());
    } catch (error) {
      setLoading(false);
      showToast("Could not start Garmin authorization: " + error.message, "error");
      setAlert("Connection could not be started. Check the app's OAuth settings and try again.");
    }
  }
  async function handleOAuthCallback() {
    if (window.location.pathname !== "/oauth/callback") return false;
    var params = new URLSearchParams(window.location.search);
    var oauthError = params.get("error");
    if (oauthError) {
      var description = params.get("error_description") || oauthError;
      sessionStorage.removeItem(PENDING_KEY);
      window.history.replaceState({}, "", "/");
      setAlert("Garmin authorization was not completed: " + description);
      return true;
    }
    var code = params.get("code"), state = params.get("state");
    var pending = null;
    try { pending = JSON.parse(sessionStorage.getItem(PENDING_KEY) || "null"); } catch (_) {}
    if (!code || !pending || !state || state !== pending.state) {
      window.history.replaceState({}, "", "/");
      setAlert("OAuth callback could not be verified. Please connect Garmin again.");
      return true;
    }
    setLoading(true, "Finishing secure connection…", "Exchanging the authorization code");
    try {
      var form = new URLSearchParams();
      form.set("grant_type", "authorization_code");
      form.set("code", code);
      form.set("redirect_uri", pending.redirectUri);
      form.set("client_id", pending.clientId);
      form.set("code_verifier", pending.verifier);
      form.set("resource", pending.resource);
      var token = await getJson(pending.tokenEndpoint, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", "Accept": "application/json" },
        body: form.toString()
      });
      if (!token.access_token) throw new Error("Token endpoint did not return an access_token.");
      storeTokens({
        access_token: token.access_token,
        refresh_token: token.refresh_token || null,
        expires_at: Date.now() + (Number(token.expires_in || 3600) * 1000),
        scope: token.scope || "garmin:read",
        client_id: pending.clientId,
        resource: pending.resource,
        token_endpoint: pending.tokenEndpoint
      });
      sessionStorage.removeItem(PENDING_KEY);
      window.history.replaceState({}, "", "/");
      setLoading(false);
      showToast("Garmin account connected successfully.", "success");
      await loadOverview();
      return true;
    } catch (error) {
      sessionStorage.removeItem(PENDING_KEY);
      window.history.replaceState({}, "", "/");
      setLoading(false);
      setAlert("Token exchange failed: " + error.message);
      return true;
    }
  }
  async function refreshAccessToken(force) {
    var tokens = getStoredTokens();
    if (!tokens) throw new Error("Connect Garmin to continue.");
    if (!force && tokens.expires_at && tokens.expires_at > Date.now() + 60000) return tokens.access_token;
    if (!tokens.refresh_token || !tokens.token_endpoint) {
      clearTokens();
      throw new Error("Your session needs authorization again. Connect Garmin.");
    }
    var form = new URLSearchParams();
    form.set("grant_type", "refresh_token");
    form.set("refresh_token", tokens.refresh_token);
    form.set("client_id", tokens.client_id);
    form.set("resource", tokens.resource || RESOURCE_URL);
    var refreshed = await getJson(tokens.token_endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", "Accept": "application/json" },
      body: form.toString()
    });
    if (!refreshed.access_token) throw new Error("Refresh response did not contain an access token.");
    var next = Object.assign({}, tokens, {
      access_token: refreshed.access_token,
      refresh_token: refreshed.refresh_token || tokens.refresh_token,
      expires_at: Date.now() + (Number(refreshed.expires_in || 3600) * 1000),
      scope: refreshed.scope || tokens.scope
    });
    storeTokens(next);
    return next.access_token;
  }
  async function parseMcpResponse(response) {
    var body = await response.text();
    if (!body) return null;
    try { return JSON.parse(body); } catch (_) {}
    var dataLines = body.split(/\r?\n/).filter(function (line) { return line.indexOf("data:") === 0; });
    for (var i = dataLines.length - 1; i >= 0; i--) {
      var candidate = dataLines[i].slice(5).trim();
      if (!candidate) continue;
      try { return JSON.parse(candidate); } catch (_) {}
    }
    throw new Error("MCP returned an unreadable response.");
  }
  async function sendMcp(payload, allowRefresh) {
    var accessToken = await refreshAccessToken(false);
    var headers = {
      "Authorization": "Bearer " + accessToken,
      "Content-Type": "application/json",
      "Accept": "application/json, text/event-stream",
      "MCP-Protocol-Version": PROTOCOL_VERSION
    };
    if (mcpSessionId) headers["Mcp-Session-Id"] = mcpSessionId;
    var response = await fetch(MCP_URL, { method: "POST", headers: headers, body: JSON.stringify(payload), cache: "no-store" });
    var session = response.headers.get("Mcp-Session-Id");
    if (session) mcpSessionId = session;
    if (response.status === 401 && allowRefresh !== false) {
      await refreshAccessToken(true);
      return sendMcp(payload, false);
    }
    if (response.status === 202 || response.status === 204) return null;
    var parsed = await parseMcpResponse(response);
    if (!response.ok) {
      var message = parsed && parsed.error && parsed.error.message ? parsed.error.message : ("MCP HTTP " + response.status);
      throw new Error(message);
    }
    if (parsed && parsed.error) throw new Error(parsed.error.message || "MCP JSON-RPC error");
    return parsed;
  }
  async function mcpRpc(method, params, notification) {
    rpcId += 1;
    var payload = { jsonrpc: "2.0", method: method, params: params || {} };
    if (!notification) payload.id = rpcId;
    return sendMcp(payload, true);
  }
  async function ensureMcp() {
    if (initialized) return;
    if (!initializationPromise) {
      initializationPromise = (async function () {
        var init = await mcpRpc("initialize", {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: "Garmin RunLab", version: "1.0.0" }
        }, false);
        if (!init || !init.result) throw new Error("MCP initialization did not return server capabilities.");
        await mcpRpc("notifications/initialized", {}, true);
        initialized = true;
      })();
    }
    try {
      await initializationPromise;
    } catch (error) {
      initialized = false;
      throw error;
    } finally {
      initializationPromise = null;
    }
  }
  function parseToolData(result) {
    if (!result) return null;
    if (result.isError) {
      var errText = (result.content || []).map(function (part) { return part.text || ""; }).join(" ");
      throw new Error(errText || "Garmin tool returned an error.");
    }
    if (result.structuredContent !== undefined) return result.structuredContent;
    var content = result.content || [];
    for (var i = content.length - 1; i >= 0; i--) {
      if (content[i].type !== "text" || !content[i].text) continue;
      try { return JSON.parse(content[i].text); } catch (_) {}
    }
    return content.length ? content.map(function (part) { return part.text || ""; }).join("\n") : null;
  }
  async function callTool(name, args) {
    await ensureMcp();
    var response = await mcpRpc("tools/call", { name: name, arguments: args || {} }, false);
    return parseToolData(response && response.result);
  }

  // Narrow public bridge for the RunLab V2 feature modules; credentials stay private.
  window.RunLabAPI = {
    callTool: callTool,
    isConnected: function () { return !!getStoredTokens(); },
    showView: showView,
    toast: showToast,
    setLoading: setLoading,
    getToday: todayJakarta,
    dateOffset: dateOffset,
    formatDate: formatDate,
    refreshOverview: loadOverview,
    escapeHtml: escapeHtml
  };
  async function loadToolCatalog() {
    await ensureMcp();
    var response = await mcpRpc("tools/list", {}, false);
    tools = response && response.result && response.result.tools ? response.result.tools : [];
    $("#accountToolCount").textContent = tools.length + " tools loaded";
    $("#toolsLabel").textContent = tools.length + " available";
    $("#toolList").innerHTML = tools.map(function (tool) {
      return '<span class="tool-chip">' + escapeHtml(tool.name) + "</span>";
    }).join("");
  }
  function getActivityDate(activity) {
    var value = activity.startTimeLocal || activity.startTimeGMT || activity.startTime;
    return value ? String(value).slice(0, 10) : "";
  }
  function activityTitle(activity) {
    return activity.activityName || (activity.activityType && (activity.activityType.typeKey || activity.activityType)) || "Running session";
  }
  function activityMetrics(activity) {
    return {
      distance: activity.distance == null ? null : Number(activity.distance),
      duration: activity.duration == null ? null : Number(activity.duration),
      speed: activity.averageSpeed == null ? null : Number(activity.averageSpeed),
      hr: activity.averageHR == null ? (activity.averageHeartRate == null ? null : activity.averageHeartRate) : activity.averageHR,
      elevation: activity.elevationGain == null ? null : Number(activity.elevationGain)
    };
  }
  function activityRow(activity) {
    var m = activityMetrics(activity);
    var date = getActivityDate(activity);
    var sub = [formatDate(date), duration(m.duration), m.hr ? number(m.hr) + " bpm avg" : ""].filter(Boolean).join(" · ");
    return '<article class="activity-row">' +
      '<div class="activity-icon">↗</div>' +
      '<div class="activity-main"><strong>' + escapeHtml(activityTitle(activity)) + '</strong><small>' + escapeHtml(sub) + '</small></div>' +
      '<div class="activity-stats"><div class="activity-stat"><strong>' + (m.distance == null ? "—" : km(m.distance, 2) + " km") + '</strong><small>DISTANCE</small></div>' +
      '<div class="activity-stat"><strong>' + paceFromSpeed(m.speed) + '</strong><small>PACE</small></div></div></article>';
  }
  function renderActivityRows(container, items, emptyMessage) {
    container.innerHTML = items && items.length ? items.map(activityRow).join("") : '<div class="empty-state">' + escapeHtml(emptyMessage) + "</div>";
  }
  function dailyDistance(data) {
    var value = firstValue(data, ["totalDistanceMeters", "totalDistance", "distance"]);
    return value == null ? null : Number(value);
  }
  function renderDaily(data) {
    if (!data || typeof data !== "object") return;
    $("#metricDistance").textContent = dailyDistance(data) == null ? "—" : km(dailyDistance(data), 2);
    $("#metricSteps").textContent = number(firstValue(data, ["totalSteps", "steps"]));
    $("#metricRhr").textContent = number(firstValue(data, ["restingHeartRate", "restingHr"]));
    $("#metricCalories").textContent = number(firstValue(data, ["activeKilocalories", "activeCalories"]));
    $("#dailyDataDate").textContent = data.calendarDate ? formatDate(data.calendarDate) : todayJakarta();
    var stress = firstValue(data, ["averageStressLevel", "averageStress"]);
    var rhr = firstValue(data, ["restingHeartRate", "restingHr"]);
    $("#heroCaption").textContent = (rhr != null ? "Resting HR " + number(rhr) + " bpm" : "Daily signals") +
      (stress != null ? " · average stress " + number(stress) : "") + ". Keep consistency ahead of intensity.";
  }
  function lastSevenDays() {
    var days = [];
    for (var i = 6; i >= 0; i--) {
      var d = dateOffset(-i);
      days.push({ date: d, label: new Intl.DateTimeFormat("en", { weekday: "short", timeZone: "Asia/Jakarta" }).format(new Date(d + "T12:00:00+07:00")), km: 0 });
    }
    return days;
  }
  function renderWeekly(items) {
    var days = lastSevenDays();
    var lookup = {};
    days.forEach(function (d) { lookup[d.date] = d; });
    (items || []).forEach(function (a) {
      var date = getActivityDate(a);
      if (lookup[date] && a.distance != null) lookup[date].km += Number(a.distance) / 1000;
    });
    var total = days.reduce(function (sum, d) { return sum + d.km; }, 0);
    $("#weekMileage").textContent = number(total, 1) + " km";
    $("#weekRunCount").textContent = (items || []).filter(function (a) { return !!lookup[getActivityDate(a)]; }).length + " runs";
    var max = Math.max.apply(null, days.map(function (d) { return d.km; }).concat([1]));
    $("#weeklyChart").innerHTML = days.map(function (d) {
      var height = d.km ? Math.max(5, d.km / max * 100) : 2;
      return '<div class="chart-day ' + (d.date === todayJakarta() ? "today" : "") + '">' +
        '<div class="chart-bar-track"><div class="chart-bar" style="height:' + height + '%" title="' + number(d.km, 2) + ' km"></div></div>' +
        '<small>' + escapeHtml(d.label) + "</small></div>";
    }).join("");
    return { days: days, total: total };
  }
  function renderCoachNotes(daily, activities, hrv, sleep) {
    var notes = [];
    var longest = (activities || []).reduce(function (max, a) { return Math.max(max, Number(a.distance || 0)); }, 0);
    var week = (activities || []).filter(function (a) { return getActivityDate(a) >= dateOffset(-6); });
    notes.push({
      title: number(week.length) + " runs in the last 7 days",
      text: number(week.reduce(function (s, a) { return s + Number(a.distance || 0); }, 0) / 1000, 1) + " km recorded in the current 7-day window."
    });
    if (longest > 0) notes.push({ title: "Longest recent session", text: km(longest, 2) + " km. Use the activity detail for split and heart-rate analysis." });
    var hrvStatus = recursiveValue(hrv, ["status", "hrvStatus", "lastNightStatus"], 0);
    if (hrvStatus) notes.push({ title: "Overnight HRV status", text: String(hrvStatus).replace(/_/g, " ").toLowerCase() + " according to Garmin's recorded status." });
    var sleepSeconds = recursiveValue(sleep, ["sleepTimeSeconds", "totalSleepSeconds", "sleepDurationSeconds"], 0);
    if (sleepSeconds) notes.push({ title: "Latest sleep record", text: duration(sleepSeconds) + " recorded for the wake-up date " + todayJakarta() + "." });
    var stress = daily && firstValue(daily, ["averageStressLevel", "averageStress"]);
    if (stress != null) notes.push({ title: "Daily stress", text: "Garmin recorded an average stress level of " + number(stress) + " on its 0–100 scale." });
    $("#coachNotes").innerHTML = notes.map(function (n) {
      return '<div class="coach-note"><i class="note-dot"></i><div><strong>' + escapeHtml(n.title) + '</strong><p>' + escapeHtml(n.text) + "</p></div></div>";
    }).join("");
  }
  function updateConnectionUI(connected) {
    $("#connectionStatus").className = "connection-pill " + (connected ? "connected" : "disconnected");
    $("#connectionStatus").querySelector("span").textContent = connected ? "Garmin connected" : "Not connected";
    $("#connectButton").hidden = connected;
    $("#disconnectButton").hidden = !connected;
    $("#connectPanel").hidden = connected;
    $("#dashboardContent").hidden = !connected;
    $("#sidebarSync").textContent = connected ? "OAuth session active" : "Waiting for connection";
    $("#accountStatusTitle").textContent = connected ? "Garmin connected" : "Not connected";
    $("#accountStatusText").textContent = connected ? "This browser has an active read-only OAuth session." : "Connect your Garmin account to load your data.";
    $("#accountStatusTag").textContent = connected ? "CONNECTED" : "OFFLINE";
    $("#accountStatusTag").classList.toggle("online", connected);
    $("#accountConnect").hidden = connected;
    $("#accountDisconnect").hidden = !connected;
    $("#exportData").disabled = !connected || !Object.keys(latestExport).length;
  }
  function showView(view) {
    $all(".page-view").forEach(function (page) { page.classList.toggle("active", page.id === "view-" + view); });
    $all("[data-view-target]").forEach(function (button) {
      button.classList.toggle("active", button.getAttribute("data-view-target") === view);
    });
    if (view === "recovery" && getStoredTokens()) loadRecovery();
    if (view === "activities" && getStoredTokens() && !window.__activitiesLoaded) {
      $("#activityStart").value = dateOffset(-29);
      $("#activityEnd").value = todayJakarta();
      searchActivities();
    }
    window.scrollTo({ top: 0, behavior: "smooth" });
  }
  function updateHeaderDate() {
    $("#dateChip").textContent = formatDate(todayJakarta());
    $("#todayLabel").textContent = new Intl.DateTimeFormat("en-GB", {
      weekday: "long", day: "2-digit", month: "long", year: "numeric", timeZone: "Asia/Jakarta"
    }).format(new Date());
  }
  async function loadOverview() {
    if (!getStoredTokens()) return;
    setAlert("");
    setLoading(true, "Syncing Garmin data…", "Reading your daily metrics and recent runs");
    try {
      var start = dateOffset(-13), end = todayJakarta();
      var results = await Promise.allSettled([
        callTool("garmin_get_daily_summary", { date: end }),
        callTool("garmin_search_activities", { startDate: start, endDate: end, activityType: "running", limit: 100, sortOrder: "desc", detail: "summary" }),
        callTool("garmin_get_sleep", { date: end }),
        callTool("garmin_get_hrv", { date: end })
      ]);
      var daily = results[0].status === "fulfilled" ? results[0].value : null;
      var activities = results[1].status === "fulfilled" && Array.isArray(results[1].value) ? results[1].value : [];
      var sleep = results[2].status === "fulfilled" ? results[2].value : null;
      var hrv = results[3].status === "fulfilled" ? results[3].value : null;
      if (results[0].status === "rejected") throw results[0].reason;
      latestExport = { generatedAt: new Date().toISOString(), dailySummary: daily, activities: activities, sleep: sleep, hrv: hrv };
      renderDaily(daily);
      renderWeekly(activities);
      renderActivityRows($("#recentRuns"), activities.slice(0, 5), "No running sessions were found in the last 14 days.");
      renderCoachNotes(daily, activities, hrv, sleep);
      $("#activityNavCount").textContent = String(activities.length);
      $("#lastSync").textContent = "Last synced " + new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "Asia/Jakarta" }).format(new Date()) + " WIB";
      updateConnectionUI(true);
      await loadToolCatalog();
      var failedOptional = results.slice(1).filter(function (r) { return r.status === "rejected"; }).length;
      if (failedOptional) showToast("Daily summary loaded. Some optional recovery records were unavailable.", "success");
      else showToast("Garmin data synced successfully.", "success");
    } catch (error) {
      if (/401|refresh|authorization/i.test(error.message)) clearTokens();
      setAlert("Could not load Garmin data: " + error.message);
      showToast("Garmin sync failed: " + error.message, "error");
    } finally {
      setLoading(false);
      $("#exportData").disabled = !Object.keys(latestExport).length;
    }
  }
  async function searchActivities() {
    if (!getStoredTokens()) { showToast("Connect Garmin first.", "error"); return; }
    var start = $("#activityStart").value || dateOffset(-29);
    var end = $("#activityEnd").value || todayJakarta();
    var sport = $("#activitySport").value;
    if (start > end) { showToast("Start date must be before end date.", "error"); return; }
    setLoading(true, "Loading activity history…", "Searching Garmin Connect");
    try {
      var args = { startDate: start, endDate: end, limit: 100, sortOrder: "desc", detail: "summary" };
      if (sport) args.activityType = sport;
      var data = await callTool("garmin_search_activities", args);
      var items = Array.isArray(data) ? data : [];
      window.__activitiesLoaded = true;
      latestExport.activities = items;
      latestExport.activityRange = { startDate: start, endDate: end, sport: sport || "all" };
      $("#activityRangeLabel").textContent = formatDate(start) + " – " + formatDate(end);
      $("#activityCount").textContent = number(items.length);
      var total = items.reduce(function (sum, a) { return sum + Number(a.distance || 0); }, 0);
      $("#activityDistance").textContent = km(total, 1) + " km";
      var longest = items.reduce(function (max, a) { return Math.max(max, Number(a.distance || 0)); }, 0);
      $("#activityLongest").textContent = longest ? km(longest, 1) + " km" : "—";
      var avgSpeeds = items.map(function (a) { return Number(a.averageSpeed || 0); }).filter(function (v) { return v > 0; });
      var avgSpeed = avgSpeeds.length ? avgSpeeds.reduce(function (s, v) { return s + v; }, 0) / avgSpeeds.length : 0;
      $("#activityPace").textContent = paceFromSpeed(avgSpeed);
      renderActivityRows($("#activityResults"), items, "No activities found for this date range.");
      if (sport === "running") renderActivityRows($("#recentRuns"), items.slice(0, 5), "No running sessions found.");
      updateConnectionUI(true);
    } catch (error) {
      showToast("Activity search failed: " + error.message, "error");
    } finally { setLoading(false); }
  }
  async function loadRecovery() {
    if (!getStoredTokens()) return;
    setLoading(true, "Loading recovery signals…", "Reading sleep, HRV and heart-rate records");
    try {
      var date = todayJakarta();
      var results = await Promise.allSettled([
        callTool("garmin_get_sleep", { date: date }),
        callTool("garmin_get_hrv", { date: date }),
        callTool("garmin_get_heart_rate", { date: date }),
        callTool("garmin_get_daily_summary", { date: date })
      ]);
      var sleep = results[0].status === "fulfilled" ? results[0].value : null;
      var hrv = results[1].status === "fulfilled" ? results[1].value : null;
      var heart = results[2].status === "fulfilled" ? results[2].value : null;
      var daily = results[3].status === "fulfilled" ? results[3].value : null;
      var hrvAvg = recursiveValue(hrv, ["lastNightAvg", "lastNightAverage", "overnightAverage", "hrvLastNightAvg"], 0);
      var hrvStatus = recursiveValue(hrv, ["status", "hrvStatus", "lastNightStatus"], 0);
      var baseline = recursiveValue(hrv, ["baseline", "baselineRange", "weeklyAvg"], 0);
      var sleepSeconds = recursiveValue(sleep, ["sleepTimeSeconds", "totalSleepSeconds", "sleepDurationSeconds"], 0);
      var sleepScore = recursiveValue(sleep, ["overallScore", "sleepScore", "score"], 0);
      var deep = recursiveValue(sleep, ["deepSleepSeconds", "deepSeconds"], 0);
      var rem = recursiveValue(sleep, ["remSleepSeconds", "remSeconds"], 0);
      var rhr = firstValue(daily, ["restingHeartRate", "restingHr"]) || recursiveValue(heart, ["restingHeartRate", "restingHR"], 0);
      var rhr7 = recursiveValue(heart, ["lastSevenDaysAvgRestingHeartRate", "sevenDayAvgRestingHeartRate"], 0);
      var stress = firstValue(daily, ["averageStressLevel", "averageStress"]);
      $("#recoveryHrv").textContent = hrvAvg == null ? "—" : number(hrvAvg) + " ms";
      $("#recoveryHrvStatus").textContent = hrvStatus ? String(hrvStatus).replace(/_/g, " ") : "No status available";
      $("#recoveryHrvBaseline").textContent = "Baseline / weekly: " + (baseline == null ? "—" : (typeof baseline === "object" ? JSON.stringify(baseline) : number(baseline)));
      $("#recoverySleep").textContent = sleepSeconds == null ? "—" : duration(sleepSeconds);
      $("#recoverySleepScore").textContent = "Sleep score " + (sleepScore == null ? "—" : number(typeof sleepScore === "object" ? firstValue(sleepScore, ["value", "overall"]) : sleepScore));
      $("#recoverySleepStages").textContent = "Deep " + (deep == null ? "—" : duration(deep)) + " · REM " + (rem == null ? "—" : duration(rem));
      $("#recoveryRhr").textContent = rhr == null ? "—" : number(rhr) + " bpm";
      $("#recoveryRhrTrend").textContent = "7-day average " + (rhr7 == null ? "—" : number(rhr7) + " bpm");
      $("#recoveryStress").textContent = stress == null ? "—" : number(stress);
      $("#recoveryStressNote").textContent = "Garmin scale 0–100";
      $("#recoveryDate").textContent = formatDate(date);
      var detailItems = [
        ["HRV status", hrvStatus || "Unavailable"],
        ["Last-night HRV", hrvAvg == null ? "Unavailable" : number(hrvAvg) + " ms"],
        ["Sleep duration", sleepSeconds == null ? "Unavailable" : duration(sleepSeconds)],
        ["Sleep score", sleepScore == null ? "Unavailable" : (typeof sleepScore === "object" ? JSON.stringify(sleepScore) : number(sleepScore))],
        ["Resting HR", rhr == null ? "Unavailable" : number(rhr) + " bpm"],
        ["Average stress", stress == null ? "Unavailable" : number(stress)]
      ];
      $("#recoveryDetails").innerHTML = detailItems.map(function (item) {
        return '<div class="detail-item"><span>' + escapeHtml(item[0]) + '</span><strong>' + escapeHtml(item[1]) + "</strong></div>";
      }).join("");
      latestExport.sleep = sleep; latestExport.hrv = hrv; latestExport.heartRate = heart;
      if (results.every(function (r) { return r.status === "rejected"; })) showToast("No recovery records were returned for today.", "error");
    } catch (error) {
      showToast("Recovery data could not be loaded: " + error.message, "error");
    } finally { setLoading(false); }
  }
  function exportLatest() {
    if (!Object.keys(latestExport).length) return;
    var blob = new Blob([JSON.stringify(latestExport, null, 2)], { type: "application/json" });
    var url = URL.createObjectURL(blob);
    var a = document.createElement("a");
    a.href = url; a.download = "garmin-runlab-" + todayJakarta() + ".json";
    document.body.appendChild(a); a.click(); a.remove(); URL.revokeObjectURL(url);
  }
  function disconnect() {
    if (!window.confirm("Remove the Garmin OAuth session stored on this device? You will need to authorize again to reconnect.")) return;
    clearTokens();
    latestExport = {};
    tools = [];
    initialized = false;
    $("#toolList").innerHTML = '<div class="empty-state">Connect to load available tools.</div>';
    $("#toolsLabel").textContent = "Not loaded";
    $("#accountToolCount").textContent = "26 tools after connection";
    $("#recentRuns").innerHTML = '<div class="empty-state">Connect Garmin to load recent runs.</div>';
    $("#coachNotes").innerHTML = '<div class="empty-state">Your training signals will appear after sync.</div>';
    $("#weeklyChart").innerHTML = '<div class="empty-chart">Connect Garmin to load your running volume.</div>';
    setAlert("");
    showToast("This device's local OAuth session was removed.", "success");
  }
  function bindEvents() {
    $all("[data-view-target]").forEach(function (button) {
      button.addEventListener("click", function () { showView(button.getAttribute("data-view-target")); });
    });
    $("#connectButton").addEventListener("click", startOAuth);
    $("#connectPanelButton").addEventListener("click", startOAuth);
    $("#accountConnect").addEventListener("click", startOAuth);
    $("#disconnectButton").addEventListener("click", disconnect);
    $("#accountDisconnect").addEventListener("click", disconnect);
    $("#refreshButton").addEventListener("click", loadOverview);
    $("#overviewRefresh").addEventListener("click", loadOverview);
    $("#recoveryRefresh").addEventListener("click", loadRecovery);
    $("#searchActivities").addEventListener("click", searchActivities);
    $("#exportData").addEventListener("click", exportLatest);
    window.addEventListener("beforeinstallprompt", function (event) {
      event.preventDefault();
      installPrompt = event;
      $("#installButton").hidden = false;
    });
    $("#installButton").addEventListener("click", async function () {
      if (!installPrompt) {
        showToast("On iPhone/iPad: open Share in Safari, then choose Add to Home Screen.", "success");
        return;
      }
      installPrompt.prompt();
      await installPrompt.userChoice;
      installPrompt = null;
      $("#installButton").hidden = true;
    });
  }
  async function init() {
    updateHeaderDate();
    bindEvents();
    if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(function () {});
    if (await handleOAuthCallback()) return;
    var stored = getStoredTokens();
    updateConnectionUI(!!stored);
    if (stored) {
      setLoading(true, "Restoring Garmin session…", "Checking your secure access token");
      try {
        await refreshAccessToken(false);
        await loadOverview();
      } catch (error) {
        clearTokens();
        setLoading(false);
        setAlert("Your stored Garmin session could not be restored: " + error.message + ". Connect again to continue.");
      }
    }
  }
  document.addEventListener("DOMContentLoaded", init);
})();