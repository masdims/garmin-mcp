(function () {
  "use strict";

  const api = window.RunLabAPI;
  if (!api) return;

  const CACHE_TTL = 3 * 60 * 1000;
  const cache = new Map();
  const state = {
    activities: [],
    recovery: null,
    daily: null,
    performance: null,
    selectedPlanWeek: mondayOf(api.getToday()),
    plan: readLocal("runlab_training_plan_v1", []),
    uploadStatuses: readLocal("runlab_training_uploads_v1", {}),
    uploadAvailability: "unknown",
    history: [],
    runningActivities: [],
    otherCandidates: [],
    manualRunningKeys: readLocal("runlab_manual_running_activity_ids_v1", []),
    historyMeta: null,
    wellness: { hrv: [], sleep: [], daily: [], weight: [], fitnessAge: null },
    historyScanning: false,
    athleteProfile: readLocal("runlab_athlete_profile_v1", { age: 35, sex: "male", weightKg: 67, heightCm: 170, lthr: 167, lthrSource: "user-confirmed" }),
    race: readLocal("runlab_race_goal_v1", null),
    checklist: readLocal("runlab_race_checklist_v1", {}),
    aiCoachDaily: readLocal("runlab_ai_coach_daily_v1", null),
    coachConversation: readLocal("runlab_ai_coach_history_v1", []),
    loading: new Set()
  };

  const $ = (selector) => document.querySelector(selector);
  const all = (selector) => Array.from(document.querySelectorAll(selector));
  const today = () => api.getToday();
  const esc = (value) => api.escapeHtml(value);
  const num = (value) => value === null || value === undefined || value === "" || !Number.isFinite(Number(value)) ? null : Number(value);
  const fmt = (value, digits = 0) => value === null || value === undefined ? "—" : new Intl.NumberFormat("en-US", { maximumFractionDigits: digits }).format(value);
  const km = (meters, digits = 1) => num(meters) === null ? "—" : fmt(Number(meters) / 1000, digits);
  const secondsToDuration = (seconds) => {
    if (num(seconds) === null) return "—";
    const total = Math.max(0, Math.round(Number(seconds)));
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const secs = total % 60;
    return hours ? hours + "h " + String(minutes).padStart(2, "0") + "m" : minutes + "m " + String(secs).padStart(2, "0") + "s";
  };
  const pace = (speed) => {
    if (num(speed) === null || Number(speed) <= 0) return "—";
    const seconds = Math.round(1000 / Number(speed));
    return Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0");
  };
  function readLocal(key, fallback) {
    try { const value = JSON.parse(localStorage.getItem(key) || "null"); return value === null ? fallback : value; }
    catch (_) { return fallback; }
  }
  function writeLocal(key, value) { localStorage.setItem(key, JSON.stringify(value)); }
  function dateParts(date) {
    const value = new Date(date + "T12:00:00+07:00");
    return {
      year: value.getFullYear(), month: value.getMonth(), day: value.getDate(),
      weekday: value.getDay()
    };
  }
  function dateAdd(date, days) {
    const d = new Date(date + "T12:00:00+07:00");
    d.setDate(d.getDate() + days);
    return dateString(d);
  }
  function dateString(date) {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, "0");
    const d = String(date.getDate()).padStart(2, "0");
    return y + "-" + m + "-" + d;
  }
  function mondayOf(date) {
    const d = new Date(date + "T12:00:00+07:00");
    const offset = (d.getDay() + 6) % 7;
    d.setDate(d.getDate() - offset);
    return dateString(d);
  }
  function dateLabel(date, options) {
    if (!date) return "—";
    const d = new Date(String(date).slice(0, 10) + "T12:00:00+07:00");
    if (isNaN(d.getTime())) return String(date);
    return new Intl.DateTimeFormat("en-GB", Object.assign({ day: "2-digit", month: "short" }, options || {})).format(d);
  }
  function getDate(item) {
    return String(item && (item.startTimeLocal || item.calendarDate || item.date || item.startTimeGMT || "")).slice(0, 10);
  }
  function arrayOf(data, keys) {
    if (Array.isArray(data)) return data;
    if (!data || typeof data !== "object") return [];
    for (const key of keys || ["data", "items", "activities", "results", "dailySummaries", "hrvSummaries", "sleepSummaries", "reports"]) {
      if (Array.isArray(data[key])) return data[key];
    }
    return [];
  }
  function recursive(item, keys, depth = 0) {
    if (!item || typeof item !== "object" || depth > 5) return undefined;
    for (const key of keys) if (item[key] !== undefined && item[key] !== null) return item[key];
    const values = Array.isArray(item) ? item : Object.values(item);
    for (const value of values) {
      const found = recursive(value, keys, depth + 1);
      if (found !== undefined) return found;
    }
    return undefined;
  }
  function activityName(item) {
    return item.activityName || (typeof item.activityType === "string" ? item.activityType : item.activityType && item.activityType.typeKey) || "Running session";
  }
  function activityId(item) { return num(item.activityId || item.activityID || item.id); }
  function cacheKey(name, args) { return name + ":" + JSON.stringify(args || {}); }
  async function call(name, args, options) {
    const key = cacheKey(name, args);
    const hit = cache.get(key);
    if (!(options && options.force) && hit && Date.now() - hit.time < CACHE_TTL) return hit.value;
    const result = await api.callTool(name, args || {});
    cache.set(key, { time: Date.now(), value: result });
    return result;
  }
  function normalizeActivities(data) {
    return arrayOf(data, ["activities", "items", "results", "data"]).filter((item) => item && typeof item === "object");
  }
  async function searchRuns(startDate, endDate, maxPages = 2, force = false) {
    const joined = [];
    for (let page = 0; page < maxPages; page++) {
      const result = await call("garmin_search_activities", {
        startDate, endDate, activityType: "running",
        start: page * 100, limit: 100, sortOrder: "desc", detail: "summary"
      }, { force });
      const rows = normalizeActivities(result);
      joined.push(...rows);
      if (rows.length < 100) break;
    }
    const seen = new Set();
    return joined.filter((activity) => {
      const id = activityId(activity);
      const key = id === null ? activityName(activity) + getDate(activity) + activity.distance : String(id);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }).sort((a, b) => getDate(b).localeCompare(getDate(a)));
  }
  function notify(message, type) {
    if (api.toast) api.toast(message, type || "success");
  }
  function isConnected() { return api.isConnected && api.isConnected(); }
  function showBusy(message) {
    const overlay = $("#loadingOverlay");
    if (overlay) {
      $("#loadingTitle").textContent = message || "Loading Garmin data…";
      $("#loadingSubtitle").textContent = "Reading your Garmin Connect records";
      overlay.hidden = false;
    }
  }
  function hideBusy() { if ($("#loadingOverlay")) $("#loadingOverlay").hidden = true; }
  function empty(message) { return '<div class="empty-state">' + esc(message) + "</div>"; }

  function svgLineChart(points, options) {
    const opts = options || {};
    const valid = points.filter((p) => num(p.value) !== null);
    if (valid.length < 2) return empty(opts.empty || "Not enough records to draw a trend yet.");
    const width = 620, height = 205, left = 34, right = 12, top = 15, bottom = 30;
    const values = valid.map((p) => Number(p.value));
    let min = Math.min.apply(null, values), max = Math.max.apply(null, values);
    if (min === max) { min -= 1; max += 1; }
    const pad = (max - min) * 0.15;
    min -= pad; max += pad;
    const x = (i) => left + (i / (valid.length - 1)) * (width - left - right);
    const y = (value) => top + (1 - (value - min) / (max - min)) * (height - top - bottom);
    const path = valid.map((p, i) => (i ? "L" : "M") + x(i).toFixed(1) + "," + y(Number(p.value)).toFixed(1)).join(" ");
    const area = path + " L" + x(valid.length - 1).toFixed(1) + "," + (height - bottom) + " L" + left + "," + (height - bottom) + " Z";
    const grid = [0, .5, 1].map((ratio) => {
      const gy = top + ratio * (height - top - bottom);
      const labelValue = max - ratio * (max - min);
      return '<line x1="' + left + '" y1="' + gy + '" x2="' + (width - right) + '" y2="' + gy + '" class="chart-gridline"/>' +
        '<text x="0" y="' + (gy + 3) + '" class="chart-axis-label">' + esc(fmt(labelValue, opts.digits == null ? 0 : opts.digits)) + "</text>";
    }).join("");
    const step = Math.max(1, Math.floor(valid.length / 5));
    const labels = valid.filter((_, i) => i % step === 0 || i === valid.length - 1).map((p) => {
      const index = valid.indexOf(p);
      return '<text x="' + x(index) + '" y="' + (height - 7) + '" text-anchor="middle" class="chart-axis-label">' + esc(p.label || "") + "</text>";
    }).join("");
    const dots = valid.map((p, i) => '<circle cx="' + x(i) + '" cy="' + y(Number(p.value)) + '" r="3.2" class="chart-point"><title>' + esc(p.label + ": " + fmt(p.value, 1)) + "</title></circle>").join("");
    return '<svg viewBox="0 0 ' + width + " " + height + '" role="img" aria-label="' + esc(opts.label || "Trend chart") + '">' +
      '<defs><linearGradient id="runlabArea" x1="0" x2="0" y1="0" y2="1"><stop offset="0%" stop-color="#b8e36a" stop-opacity=".18"/><stop offset="100%" stop-color="#b8e36a" stop-opacity="0"/></linearGradient></defs>' +
      grid + '<path d="' + area + '" class="chart-area"/><path d="' + path + '" class="chart-line ' + (opts.orange ? "orange" : "") + '"/>' + dots + labels + "</svg>";
  }
  function svgBars(points) {
    if (!points.length) return empty("No running sessions in this range.");
    const max = Math.max(1, ...points.map((p) => p.value));
    const w = 620, h = 205, top = 16, bottom = 32, left = 24, right = 10;
    const gap = 10, barW = Math.max(7, Math.min(28, (w - left - right - gap * (points.length - 1)) / points.length));
    const usable = w - left - right - barW * points.length - gap * (points.length - 1);
    const startX = left + Math.max(0, usable / 2);
    const bars = points.map((p, i) => {
      const bh = p.value ? Math.max(3, p.value / max * (h - top - bottom)) : 2;
      const x = startX + i * (barW + gap);
      const y = h - bottom - bh;
      return '<rect x="' + x + '" y="' + y + '" width="' + barW + '" height="' + bh + '" rx="4" fill="' + (p.highlight ? "#ff7b39" : "#b8e36a") + '" opacity=".92"><title>' + esc(p.label + ": " + fmt(p.value, 1) + " km") + "</title></rect>" +
        '<text x="' + (x + barW / 2) + '" y="' + (h - 8) + '" text-anchor="middle" class="chart-axis-label">' + esc(p.shortLabel || p.label) + "</text>";
    }).join("");
    const guides = [0, .5, 1].map((v) => {
      const y = top + v * (h - top - bottom);
      return '<line x1="' + left + '" y1="' + y + '" x2="' + (w - right) + '" y2="' + y + '" class="chart-gridline"/>';
    }).join("");
    return '<svg viewBox="0 0 ' + w + " " + h + '" role="img" aria-label="Weekly running mileage">' + guides + bars + "</svg>";
  }
  function weekGroups(activities) {
    const groups = new Map();
    (activities || []).forEach((activity) => {
      const date = getDate(activity);
      if (!date) return;
      const week = mondayOf(date);
      if (!groups.has(week)) groups.set(week, []);
      groups.get(week).push(activity);
    });
    return Array.from(groups.entries()).sort((a, b) => a[0].localeCompare(b[0])).map(([week, rows]) => {
      const distance = rows.reduce((sum, row) => sum + (Number(row.distance) || 0), 0) / 1000;
      const seconds = rows.reduce((sum, row) => sum + (Number(row.duration) || 0), 0);
      const elevation = rows.reduce((sum, row) => sum + (Number(row.elevationGain) || 0), 0);
      const load = rows.reduce((sum, row) => sum + (Number(row.activityTrainingLoad) || 0), 0);
      return { week, rows, count: rows.length, distance, seconds, elevation, load };
    });
  }
  function getWeeklyZoneSeconds(activities) {
    const totals = [1, 2, 3, 4, 5].map((zone) => (activities || []).reduce((sum, activity) => sum + (Number(activity["hrTimeInZone_" + zone]) || 0), 0));
    return totals;
  }
  function renderZones(activities) {
    const totals = getWeeklyZoneSeconds(activities);
    const total = totals.reduce((s, v) => s + v, 0);
    if (!total) { $("#zoneDistribution").innerHTML = empty("No per-activity heart-rate zone time was returned for this range."); return; }
    $("#zoneDistribution").innerHTML = totals.map((value, i) => {
      const percent = value / total * 100;
      return '<div class="zone-row"><div class="zone-name">ZONE ' + (i + 1) + '</div><div class="zone-track"><div class="zone-fill" role="progressbar" aria-valuenow="' + percent.toFixed(0) + '" aria-valuemin="0" aria-valuemax="100" data-width="' + percent.toFixed(1) + '"></div></div><div class="zone-value">' + fmt(value / 60) + "m · " + fmt(percent) + "%</div></div>";
    }).join("");
    all(".zone-fill").forEach((node) => { node.style.width = node.getAttribute("data-width") + "%"; });
  }
  function renderLoad(activities) {
    const now = today();
    const d7 = dateAdd(now, -6), d28 = dateAdd(now, -27);
    const week = activities.filter((a) => getDate(a) >= d7 && getDate(a) <= now);
    const month = activities.filter((a) => getDate(a) >= d28 && getDate(a) <= now);
    const sum = (items) => items.reduce((s, a) => s + (Number(a.activityTrainingLoad) || 0), 0);
    const seven = sum(week), twentyEight = sum(month);
    const sessionsWithLoad = activities.filter((a) => num(a.activityTrainingLoad) !== null).length;
    $("#trainingLoadSummary").innerHTML =
      '<div class="load-box"><span>LAST 7 DAYS</span><strong>' + fmt(seven) + '</strong><small>' + week.length + " running sessions in range</small></div>" +
      '<div class="load-box"><span>LAST 28 DAYS</span><strong>' + fmt(twentyEight) + '</strong><small>' + month.length + " running sessions in range</small></div>" +
      '<div class="load-box"><span>ACTIVITIES WITH LOAD</span><strong>' + fmt(sessionsWithLoad) + '</strong><small>of ' + activities.length + " activities retrieved</small></div>" +
      '<div class="load-box"><span>AVG. LOAD / SESSION</span><strong>' + (sessionsWithLoad ? fmt(sum(activities) / sessionsWithLoad, 1) : "—") + '</strong><small>Garmin activityTrainingLoad</small></div>';
  }
  function renderWeeklyTable(groups) {
    const target = $("#weeklyBreakdown");
    if (!groups.length) { target.innerHTML = '<tr><td colspan="6" class="table-empty">No running records found for this date range.</td></tr>'; return; }
    target.innerHTML = groups.slice().reverse().map((g) =>
      "<tr><td>" + esc(dateLabel(g.week)) + "</td><td>" + g.count + "</td><td>" + fmt(g.distance, 1) + " km</td><td>" + esc(secondsToDuration(g.seconds)) + "</td><td>" + fmt(g.elevation) + " m</td><td>" + (g.rows.some((r) => num(r.activityTrainingLoad) !== null) ? fmt(g.load) : "—") + "</td></tr>"
    ).join("");
  }
  function renderActivityButton(activity) {
    const id = activityId(activity);
    const date = dateLabel(getDate(activity), { day: "2-digit", month: "short", year: "numeric" });
    const dist = num(activity.distance) === null ? "—" : km(activity.distance, 2) + " km";
    const paceValue = pace(activity.averageSpeed);
    const hr = num(activity.averageHR) === null ? "—" : fmt(activity.averageHR) + " bpm";
    return '<button class="activity-row activity-open" type="button" data-activity-id="' + (id === null ? "" : id) + '" ' + (id === null ? "disabled" : "") + '>' +
      '<span class="activity-icon">↗</span><span class="activity-main"><strong>' + esc(activityName(activity)) + '</strong><small>' + esc(date + " · " + secondsToDuration(activity.duration) + " · " + hr) + '</small></span>' +
      '<span class="activity-stats"><span class="activity-stat"><strong>' + esc(dist) + '</strong><small>DISTANCE</small></span><span class="activity-stat"><strong>' + esc(paceValue) + '</strong><small>PACE</small></span></span></button>';
  }
  function renderActivitiesList(target, activities, message) {
    target.innerHTML = activities && activities.length ? activities.map(renderActivityButton).join("") : empty(message || "No activities found.");
  }
  async function loadBodyMetrics(force) {
    if (!isConnected() || state.loading.has("bodyMetrics")) return;
    state.loading.add("bodyMetrics");
    try {
      const end = today(), start = dateAdd(end, -89);
      const results = await Promise.allSettled([
        call("garmin_get_weigh_ins", { startDate: start, endDate: end, period: "day" }, { force }),
        call("garmin_get_fitness_age", { date: end, fullHistoryScan: false }, { force })
      ]);
      const weighIns = results[0].status === "fulfilled" ? arrayOf(results[0].value, ["data", "weighIns", "entries"]) : [];
      const latest = weighIns.slice().sort((a, b) => getDate(b).localeCompare(getDate(a)))[0];
      if (latest) {
        const weight = num(latest.weight);
        const fat = num(latest.bodyFat) ?? num(latest.bodyFatPercent) ?? num(latest.bodyFatPercentage);
        const bmi = num(latest.bmi);
        $("#bodyLatestWeight").textContent = weight === null ? "—" : fmt(weight, 1) + " kg";
        $("#bodyWeightDate").textContent = getDate(latest) ? "Recorded " + dateLabel(getDate(latest)) : "Latest recorded weigh-in";
        $("#bodyFat").textContent = fat === null ? "—" : fmt(fat, 1) + "%";
        $("#bodyBmi").textContent = bmi === null ? "—" : fmt(bmi, 1);
        const sorted = weighIns.filter((item) => num(item.weight) !== null).sort((a, b) => getDate(a).localeCompare(getDate(b)));
        $("#bodyWeightChart").innerHTML = svgLineChart(sorted.slice(-20).map((item) => ({ label: dateLabel(getDate(item)), value: num(item.weight) })), {
          label: "Body weight history", digits: 1, orange: true, empty: "Not enough weigh-ins for a weight trend."
        });
      } else {
        $("#bodyLatestWeight").textContent = "—";
        $("#bodyWeightDate").textContent = "No weigh-in found in the last 90 days";
        $("#bodyFat").textContent = "—";
        $("#bodyBmi").textContent = "—";
        $("#bodyWeightChart").innerHTML = empty("No weigh-ins were returned for the last 90 days.");
      }
      if (results[1].status === "fulfilled" && results[1].value) {
        const fitness = results[1].value;
        const age = recursive(fitness, ["fitnessAge", "currentFitnessAge", "fitnessAgeValue"], 0);
        const achievable = recursive(fitness, ["achievableFitnessAge"], 0);
        $("#bodyFitnessAge").textContent = age == null ? "—" : fmt(age, 1) + " yrs";
        $("#bodyFitnessAgeNote").textContent = achievable == null ? "Garmin Fitness Age" : "Achievable " + fmt(achievable, 1) + " yrs";
      } else {
        $("#bodyFitnessAge").textContent = "—";
        $("#bodyFitnessAgeNote").textContent = results[1].status === "rejected" ? "Not available for this account" : "No record returned";
      }
      state.body = { weighIns, fitnessAge: results[1].status === "fulfilled" ? results[1].value : null };
    } catch (error) {
      notify("Body metrics could not be loaded: " + error.message, "error");
    } finally {
      state.loading.delete("bodyMetrics");
    }
  }

  async function loadPerformance(force) {
    if (!isConnected()) { notify("Connect Garmin first.", "error"); return; }
    if (state.loading.has("performance")) return;
    state.loading.add("performance");
    showBusy("Building your performance view…");
    try {
      const days = Number($("#performanceRange").value || 90);
      const end = today(), start = dateAdd(end, -(days - 1));
      const activities = await searchRuns(start, end, days > 90 ? 3 : 2);
      state.activities = activities;
      state.performance = { start, end, activities, loadedAt: Date.now() };
      const groups = weekGroups(activities);
      const meters = activities.reduce((s, a) => s + (Number(a.distance) || 0), 0);
      const seconds = activities.reduce((s, a) => s + (Number(a.duration) || 0), 0);
      const longest = activities.reduce((max, a) => Math.max(max, Number(a.distance) || 0), 0);
      $("#perfDistance").textContent = fmt(meters / 1000, 1) + " km";
      $("#perfSessions").textContent = fmt(activities.length);
      $("#perfLongest").textContent = longest ? fmt(longest / 1000, 1) + " km" : "—";
      $("#perfPace").textContent = meters > 0 && seconds > 0 ? (Math.floor(seconds / (meters / 1000) / 60) + ":" + String(Math.round(seconds / (meters / 1000)) % 60).padStart(2, "0")) : "—";
      const tail = groups.slice(-12);
      $("#performanceVolumeChart").innerHTML = svgBars(tail.map((g) => ({ label: dateLabel(g.week), shortLabel: dateLabel(g.week, { month: "short", day: "2-digit" }), value: g.distance, highlight: g.week === mondayOf(today()) })));
      $("#perfVolumeMeta").textContent = fmt(groups.length) + " weeks";
      const pacePoints = groups.slice(-12).map((g) => {
        const d = g.rows.reduce((s, a) => s + (Number(a.distance) || 0), 0);
        const t = g.rows.reduce((s, a) => s + (Number(a.duration) || 0), 0);
        return { label: dateLabel(g.week), value: d > 0 ? t / (d / 1000) / 60 : null };
      });
      $("#performancePaceChart").innerHTML = svgLineChart(pacePoints, { label: "Weekly average pace", digits: 1, orange: true, empty: "Not enough pace data to draw a trend." });
      renderZones(activities);
      renderLoad(activities);
      renderWeeklyTable(groups);
      $("#perfUpdatedAt").textContent = "Updated " + new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "Asia/Jakarta" }).format(new Date()) + " WIB";
      $("#activityCount").textContent = fmt(activities.length);
      $("#activityDistance").textContent = fmt(meters / 1000, 1) + " km";
      renderActivitiesList($("#activityResults"), activities, "No running sessions found for the selected range.");
      loadBodyMetrics(force);
      notify("Performance history updated.", "success");
    } catch (error) {
      notify("Performance could not be loaded: " + error.message, "error");
    } finally {
      state.loading.delete("performance");
      hideBusy();
    }
  }
  function parseSleep(item) {
    return {
      date: getDate(item),
      sleep: num(item.sleepTimeSeconds),
      score: num(item.sleepScore) ?? num(recursive(item, ["overallScore", "sleepScore", "score"])),
      qualifier: item.sleepScoreQualifier || item.sleepScoreFeedback || null,
      deep: num(item.deepSleepSeconds),
      rem: num(item.remSleepSeconds)
    };
  }
  function parseHrv(item) {
    return {
      date: getDate(item),
      avg: num(item.lastNightAvg) ?? num(item.lastNightAverage) ?? num(item.overnightAverage) ?? num(item.hrvValue) ?? num(item.weeklyAvg),
      weekly: num(item.weeklyAvg) ?? num(item.weeklyAverage),
      status: item.status || item.hrvStatus || item.lastNightStatus || "—",
      baseline: item.baseline || item.baselineRange
    };
  }
  function renderRecoveryHistory(hrvRows, sleepRows, dailyRows) {
    const hrvMap = new Map(hrvRows.map((r) => [getDate(r), parseHrv(r)]));
    const sleepMap = new Map(sleepRows.map((r) => [getDate(r), parseSleep(r)]));
    const dailyMap = new Map(dailyRows.map((r) => [getDate(r), r]));
    const dates = Array.from(new Set([...hrvMap.keys(), ...sleepMap.keys(), ...dailyMap.keys()])).filter(Boolean).sort().slice(-28);
    const hrvPoints = dates.map((date) => ({ label: dateLabel(date, { day: "2-digit", month: "short" }), value: hrvMap.get(date)?.avg }));
    const sleepPoints = dates.map((date) => ({ label: dateLabel(date, { day: "2-digit", month: "short" }), value: sleepMap.get(date)?.sleep == null ? null : sleepMap.get(date).sleep / 3600 }));
    $("#recoveryHrvChart").innerHTML = svgLineChart(hrvPoints, { label: "Overnight HRV trend", digits: 0, empty: "Garmin did not return enough HRV records for a trend." });
    $("#recoverySleepChart").innerHTML = svgLineChart(sleepPoints, { label: "Sleep duration trend", digits: 1, orange: true, empty: "Garmin did not return enough sleep records for a trend." });
    const recent = dates.slice(-14).reverse();
    $("#recoveryHistoryRows").innerHTML = recent.length ? recent.map((date) => {
      const h = hrvMap.get(date) || {};
      const s = sleepMap.get(date) || {};
      const d = dailyMap.get(date) || {};
      return "<tr><td>" + esc(dateLabel(date, { day: "2-digit", month: "short", year: "numeric" })) + "</td><td>" + esc(s.sleep == null ? "—" : secondsToDuration(s.sleep)) + "</td><td>" + esc(s.score == null ? "—" : fmt(s.score)) + "</td><td>" + esc(h.avg == null ? "—" : fmt(h.avg) + " ms") + "</td><td>" + esc(String(h.status || "—").replace(/_/g, " ")) + "</td><td>" + esc(d.restingHeartRate == null ? "—" : fmt(d.restingHeartRate) + " bpm") + "</td></tr>";
    }).join("") : '<tr><td colspan="6" class="table-empty">No recovery records returned in this date range.</td></tr>';
  }
  async function loadRecoveryV2(force) {
    if (!isConnected() || state.loading.has("recovery")) return;
    state.loading.add("recovery");
    showBusy("Loading recovery trends…");
    try {
      const end = today(), start = dateAdd(end, -27);
      const results = await Promise.allSettled([
        call("garmin_get_hrv_history", { startDate: start, endDate: end }, { force }),
        call("garmin_get_sleep_history", { startDate: start, endDate: end, detail: "summary", period: "day" }, { force }),
        call("garmin_get_daily_summaries", { startDate: start, endDate: end, detail: "summary", period: "day" }, { force }),
        call("garmin_get_body_battery", { startDate: dateAdd(end, -6), endDate: end }, { force })
      ]);
      const hrv = results[0].status === "fulfilled" ? arrayOf(results[0].value, ["hrvSummaries", "data"]) : [];
      const sleep = results[1].status === "fulfilled" ? arrayOf(results[1].value, ["data", "sleepSummaries"]) : [];
      const daily = results[2].status === "fulfilled" ? arrayOf(results[2].value, ["data", "dailySummaries"]) : [];
      const body = results[3].status === "fulfilled" ? arrayOf(results[3].value, ["reports", "data"]) : [];
      const todayHrv = hrv.slice().sort((a, b) => getDate(b).localeCompare(getDate(a)))[0];
      const todaySleep = sleep.slice().sort((a, b) => getDate(b).localeCompare(getDate(a)))[0];
      const todayDaily = daily.slice().sort((a, b) => getDate(b).localeCompare(getDate(a)))[0];
      const latestHrv = todayHrv ? parseHrv(todayHrv) : {};
      const latestSleep = todaySleep ? parseSleep(todaySleep) : {};
      $("#recoveryHrv").textContent = latestHrv.avg == null ? "—" : fmt(latestHrv.avg) + " ms";
      $("#recoveryHrvStatus").textContent = String(latestHrv.status || "No HRV status returned").replace(/_/g, " ");
      $("#recoveryHrvBaseline").textContent = "Weekly avg " + (latestHrv.weekly == null ? "—" : fmt(latestHrv.weekly) + " ms");
      $("#recoverySleep").textContent = latestSleep.sleep == null ? "—" : secondsToDuration(latestSleep.sleep);
      $("#recoverySleepScore").textContent = "Sleep score " + (latestSleep.score == null ? "—" : fmt(latestSleep.score));
      $("#recoverySleepStages").textContent = "Deep " + (latestSleep.deep == null ? "—" : secondsToDuration(latestSleep.deep)) + " · REM " + (latestSleep.rem == null ? "—" : secondsToDuration(latestSleep.rem));
      const rhr = todayDaily && num(todayDaily.restingHeartRate);
      const rhr7 = num(todayDaily && todayDaily.lastSevenDaysAvgRestingHeartRate);
      const stress = num(todayDaily && (todayDaily.avgStress ?? todayDaily.averageStressLevel));
      $("#recoveryRhr").textContent = rhr == null ? "—" : fmt(rhr) + " bpm";
      $("#recoveryRhrTrend").textContent = "7-day average " + (rhr7 == null ? "—" : fmt(rhr7) + " bpm");
      $("#recoveryStress").textContent = stress == null ? "—" : fmt(stress);
      $("#recoveryStressNote").textContent = "Garmin stress scale 0–100";
      $("#recoveryDate").textContent = todayDaily && todayDaily.calendarDate ? dateLabel(todayDaily.calendarDate) : dateLabel(end);
      const bodyLatest = body.slice().sort((a, b) => getDate(b).localeCompare(getDate(a)))[0];
      const bbMax = recursive(bodyLatest, ["maxValue", "bodyBatteryMax", "chargedValue", "max"]);
      const bbMin = recursive(bodyLatest, ["minValue", "bodyBatteryMin", "min"]);
      const details = [
        ["HRV status", latestHrv.status || "Unavailable"],
        ["Last-night HRV", latestHrv.avg == null ? "Unavailable" : fmt(latestHrv.avg) + " ms"],
        ["Weekly HRV average", latestHrv.weekly == null ? "Unavailable" : fmt(latestHrv.weekly) + " ms"],
        ["Sleep duration", latestSleep.sleep == null ? "Unavailable" : secondsToDuration(latestSleep.sleep)],
        ["Sleep score", latestSleep.score == null ? "Unavailable" : fmt(latestSleep.score)],
        ["Resting HR", rhr == null ? "Unavailable" : fmt(rhr) + " bpm"],
        ["Average stress", stress == null ? "Unavailable" : fmt(stress)],
        ["Body Battery max / min", bbMax == null && bbMin == null ? "Unavailable" : fmt(bbMax) + " / " + fmt(bbMin)]
      ];
      $("#recoveryDetails").innerHTML = details.map((item) => '<div class="detail-item"><span>' + esc(item[0]) + '</span><strong>' + esc(item[1]) + "</strong></div>").join("");
      renderRecoveryHistory(hrv, sleep, daily);
      state.recovery = { hrv, sleep, daily, body, latestHrv, latestSleep, rhr, rhr7, stress, bodyMax: num(bbMax), bodyMin: num(bbMin), loadedAt: Date.now() };
      latestExportRecovery();
      await loadCoachV2(true);
    } catch (error) {
      notify("Recovery trend could not be loaded: " + error.message, "error");
    } finally {
      state.loading.delete("recovery");
      hideBusy();
    }
  }
  function latestExportRecovery() {
    if (window.RunLabV2Export) window.RunLabV2Export.recovery = state.recovery;
  }
  function addSignal(container, label, value, note, kind) {
    return '<article class="signal-card ' + (kind || "unknown") + '"><span>' + esc(label) + '</span><strong>' + esc(value) + '</strong><small>' + esc(note) + "</small></article>";
  }

  function buildCoachContext() {
    const profile = state.athleteProfile || {};
    let history = null;
    try { if (state.history.length) history = historyInsights(state.history); } catch (_) {}
    const recovery = state.recovery || {};
    const daily = recovery.daily && recovery.daily.length ? recovery.daily[recovery.daily.length - 1] : null;
    const latestRuns = (state.history.length ? state.history : state.activities)
      .slice().sort((a, b) => getDate(b).localeCompare(getDate(a))).slice(0, 24)
      .map((item) => ({
        date: getDate(item),
        name: activityName(item),
        subtype: item.activitySubType || item.subActivityType || item.activityType || null,
        distanceKm: num(item.distance) == null ? null : Math.round(Number(item.distance) / 10) / 100,
        durationMinutes: num(item.duration) == null ? null : Math.round(Number(item.duration) / 6) / 10,
        averageHr: num(item.averageHR) ?? num(item.averageHeartRate),
        maxHr: num(item.maxHR) ?? num(item.maxHeartRate),
        elevationGainM: num(item.elevationGain),
        trainingLoad: num(item.activityTrainingLoad),
        aerobicEffect: num(item.aerobicTrainingEffect),
        anaerobicEffect: num(item.anaerobicTrainingEffect)
      }));
    const weeklyRows = history && Array.isArray(history.latest8)
      ? history.latest8.slice(-8).map((week) => ({
          week: week.week,
          distanceKm: num(week.distanceKm),
          sessions: num(week.count) ?? num(week.sessions)
        }))
      : [];
    const upcomingPlan = state.plan.filter((item) => item.date >= today() && item.date <= dateAdd(today(), 14))
      .sort((a, b) => a.date.localeCompare(b.date))
      .slice(0, 24)
      .map((item) => ({
        date: item.date, type: item.type, distanceKm: num(item.distance),
        durationMinutes: num(item.duration), targetHr: item.targetHr,
        phase: item.phase, completed: !!item.done, notes: item.notes || item.workoutDetail || ""
      }));
    const wellness = (() => {
      try { return wellnessSummary(); } catch (_) { return null; }
    })();
    const race = state.race ? {
      name: state.race.name || null,
      date: state.race.date || null,
      distanceMeters: num(state.race.distance),
      targetFinish: state.race.target || null,
      personalBests: Array.isArray(state.race.personalBests) ? state.race.personalBests : (state.race.personalBest ? [state.race.personalBest] : [])
    } : null;
    return {
      asOf: today(),
      timezone: "Asia/Jakarta",
      athlete: {
        age: num(profile.age), sex: profile.sex || null, weightKg: num(profile.weightKg),
        heightCm: num(profile.heightCm), runningLthrBpm: num(profile.lthr),
        lthrSource: profile.lthrSource || "unknown"
      },
      readinessRuleReview: state.coach || null,
      recoverySnapshot: wellness || {
        latestHrv: recovery.latestHrv || null, latestSleep: recovery.latestSleep || null,
        restingHr: num(recovery.rhr), restingHr7DayAverage: num(recovery.rhr7),
        stress: num(recovery.stress), bodyBatteryMax: num(recovery.bodyMax)
      },
      latestDailySummary: daily ? {
        date: getDate(daily),
        restingHeartRate: num(daily.restingHeartRate),
        averageStress: num(daily.averageStressLevel) ?? num(daily.avgStress),
        steps: num(daily.totalSteps),
        activeCalories: num(daily.activeKilocalories),
        bodyBattery: num(daily.bodyBatteryAtWakeTime)
      } : null,
      runningHistory: history ? {
        firstRunDate: history.firstDate, lastRunDate: history.lastDate,
        totalRuns: history.totalRuns, lifetimeDistanceKm: Math.round(history.totalKm * 10) / 10,
        lifetimeHours: Math.round(history.totalHours * 10) / 10,
        longestRunKm: Math.round(history.longestKm * 100) / 100,
        activeWeeks: history.activeWeeks,
        activeWeekAverageKm: Math.round((history.activeWeekAverage || 0) * 10) / 10,
        latestFourCompleteWeekAverageKm: Math.round(history.recent4Average * 10) / 10,
        previousFourWeekAverageKm: Math.round(history.preceding4Average * 10) / 10,
        recentSevenDayKm: Math.round(history.recent7Km * 10) / 10,
        recent28DayTrainingLoad: num(history.recentLoad),
        weeklyVolumes: weeklyRows,
        recentActivitySamples: latestRuns
      } : { available: false, note: "Full Garmin history has not been analyzed in this browser." },
      activeTrainingPlan: upcomingPlan,
      raceGoal: race,
      historyScan: state.historyMeta ? {
        firstDate: state.historyMeta.firstDate,
        lastDate: state.historyMeta.lastDate,
        totalRecords: state.historyMeta.totalRecords,
        partial: !!state.historyMeta.truncated
      } : null
    };
  }

  function renderAiCoachChat() {
    const node = $("#coachAiChatLog");
    if (!node) return;
    const messages = (state.coachConversation || []).slice(-10);
    if (!messages.length) {
      node.innerHTML = '<div class="coach-ai-chat-empty">Contoh: “Apakah volume 47 km minggu ini terlalu tinggi?” atau “Tinjau kesiapan saya untuk long run Minggu.”</div>';
      return;
    }
    node.innerHTML = messages.map((message) =>
      '<div class="coach-ai-message ' + (message.role === "user" ? "user" : "assistant") + '">' +
      '<small>' + (message.role === "user" ? "YOU" : "RUNLAB AI COACH") + '</small>' +
      esc(message.content || "") + '</div>'
    ).join("");
    node.scrollTop = node.scrollHeight;
  }

  function renderAiCoachDaily() {
    const node = $("#coachAiDailyAnswer");
    const meta = $("#coachAiDailyMeta");
    const status = $("#coachAiStatus");
    if (!node) return;
    if (state.aiCoachDaily && state.aiCoachDaily.answer) {
      node.textContent = state.aiCoachDaily.answer;
      if (meta) meta.textContent = state.aiCoachDaily.generatedAt
        ? "Generated " + dateLabel(state.aiCoachDaily.generatedAt.slice(0, 10)) + " · Cloudflare AI"
        : "Cloudflare AI";
      if (status) status.textContent = "CLOUDFLARE WORKERS AI";
    } else {
      node.textContent = "No AI briefing generated yet. Use the refresh button to request your first personalized assessment.";
      if (meta) meta.textContent = "Waiting for first assessment";
    }
    renderAiCoachChat();
  }

  async function requestAiCoach(mode, question, options) {
    const opts = options || {};
    if (!isConnected()) {
      notify("Connect Garmin before asking AI Coach.", "error");
      return null;
    }
    const status = $("#coachAiStatus");
    const askButton = $("#coachAiAsk");
    const reassessButton = $("#coachAiReassess");
    if (status) status.textContent = "AI COACH IS THINKING…";
    if (opts.chat && askButton) askButton.disabled = true;
    if (!opts.chat && reassessButton) reassessButton.disabled = true;
    try {
      const context = buildCoachContext();
      if (opts.chat && state.coachConversation.length) {
        context.recentCoachConversation = state.coachConversation.slice(-6);
      }
      const response = await call("runlab_ai_coach", {
        mode,
        question: question || undefined,
        context: JSON.stringify(context)
      }, { force: true });
      const answer = response && typeof response === "object" ? response.answer : null;
      if (typeof answer !== "string" || !answer.trim()) {
        const detail = typeof response === "string" ? response : "The AI tool returned an unexpected response.";
        throw new Error(detail);
      }
      const item = {
        date: today(),
        answer: answer.trim(),
        mode,
        model: response.model || "Cloudflare Workers AI",
        generatedAt: response.generatedAt || new Date().toISOString()
      };
      if (opts.chat) {
        state.coachConversation.push({ role: "user", content: question, at: new Date().toISOString() });
        state.coachConversation.push({ role: "assistant", content: item.answer, at: item.generatedAt });
        state.coachConversation = state.coachConversation.slice(-10);
        writeLocal("runlab_ai_coach_history_v1", state.coachConversation);
        renderAiCoachChat();
      } else {
        state.aiCoachDaily = item;
        writeLocal("runlab_ai_coach_daily_v1", item);
        renderAiCoachDaily();
      }
      if (status) status.textContent = "CLOUDFLARE WORKERS AI · ACTIVE";
      return item;
    } catch (error) {
      if (status) status.textContent = "AI TEMPORARILY UNAVAILABLE";
      if (!opts.silent) notify("AI Coach could not answer: " + error.message, "error");
      if (!opts.silent) {
        state.coachConversation.push({ role: "user", content: question || "Generate a daily coach briefing", at: new Date().toISOString() });
        state.coachConversation.push({ role: "assistant", content: "AI service unavailable: " + error.message, at: new Date().toISOString() });
        state.coachConversation = state.coachConversation.slice(-10);
        renderAiCoachChat();
      }
      return null;
    } finally {
      if (askButton) askButton.disabled = false;
      if (reassessButton) reassessButton.disabled = false;
    }
  }

  async function askAiCoach(mode, question) {
    const prompt = String(question || "").trim();
    if (!prompt) return;
    $("#coachAiQuestion").value = "";
    await requestAiCoach(mode || "chat", prompt, { chat: true });
  }

  async function loadCoachV2(force) {
    if (!isConnected() || state.loading.has("coach")) return;
    state.loading.add("coach");
    try {
      const rec = state.recovery;
      const now = today();
      let daily = rec && rec.daily && rec.daily.find((d) => getDate(d) === now);
      if (!daily) {
        try { daily = await call("garmin_get_daily_summary", { date: now }, { force }); } catch (_) {}
      }
      const runs = state.activities.length ? state.activities : await searchRuns(dateAdd(now, -13), now, 1);
      const hrvNow = rec && rec.latestHrv;
      const sleepNow = rec && rec.latestSleep;
      const rhr = rec && rec.rhr;
      const rhr7 = rec && rec.rhr7;
      const stress = rec && rec.stress;
      const battery = rec && rec.bodyMax;
      const signals = [];
      let score = 50, scored = 0, cautions = [];
      if (hrvNow && hrvNow.status && hrvNow.status !== "—") {
        const status = String(hrvNow.status).toUpperCase();
        if (/BALANCED/.test(status)) { score += 12; signals.push({ title: "HRV status", note: "Garmin reports " + status.toLowerCase().replace(/_/g, " ") + ".", kind: "good" }); }
        else if (/LOW|UNBALANCED|POOR/.test(status)) { score -= 16; cautions.push("Overnight HRV is reported as " + status.toLowerCase().replace(/_/g, " ") + "."); signals.push({ title: "HRV status", note: "Garmin reports " + status.toLowerCase().replace(/_/g, " ") + ".", kind: "caution" }); }
        else signals.push({ title: "HRV status", note: status, kind: "unknown" });
        scored++;
      } else signals.push({ title: "HRV", note: "No overnight HRV status available.", kind: "unknown" });
      if (sleepNow && sleepNow.sleep != null) {
        const hours = sleepNow.sleep / 3600;
        if (hours >= 7) { score += 9; signals.push({ title: "Sleep", note: fmt(hours, 1) + " hours recorded.", kind: "good" }); }
        else if (hours < 6) { score -= 13; cautions.push("Sleep duration was below 6 hours."); signals.push({ title: "Sleep", note: fmt(hours, 1) + " hours recorded; below 6 hours.", kind: "caution" }); }
        else { signals.push({ title: "Sleep", note: fmt(hours, 1) + " hours recorded.", kind: "unknown" }); }
        scored++;
      } else signals.push({ title: "Sleep", note: "No sleep duration returned for the latest wake-up date.", kind: "unknown" });
      if (rhr != null && rhr7 != null) {
        const delta = rhr - rhr7;
        if (delta >= 5) { score -= 12; cautions.push("Resting HR is " + fmt(delta) + " bpm above the 7-day average."); signals.push({ title: "Resting HR", note: fmt(rhr) + " bpm, " + fmt(delta) + " above 7-day average.", kind: "caution" }); }
        else if (delta <= 1) { score += 6; signals.push({ title: "Resting HR", note: fmt(rhr) + " bpm, close to or below 7-day average.", kind: "good" }); }
        else signals.push({ title: "Resting HR", note: fmt(rhr) + " bpm; " + fmt(delta) + " above 7-day average.", kind: "unknown" });
        scored++;
      } else signals.push({ title: "Resting HR", note: "A comparable 7-day average was not returned.", kind: "unknown" });
      if (stress != null) {
        if (stress >= 75) { score -= 8; cautions.push("Average daily stress is elevated on Garmin's scale."); signals.push({ title: "Stress", note: "Average " + fmt(stress) + " on Garmin's 0–100 scale.", kind: "caution" }); }
        else if (stress < 50) { score += 3; signals.push({ title: "Stress", note: "Average " + fmt(stress) + " on Garmin's 0–100 scale.", kind: "good" }); }
        else signals.push({ title: "Stress", note: "Average " + fmt(stress) + " on Garmin's 0–100 scale.", kind: "unknown" });
        scored++;
      } else signals.push({ title: "Stress", note: "No average daily stress value available.", kind: "unknown" });
      if (battery != null) {
        if (battery >= 70) { score += 5; signals.push({ title: "Body Battery", note: "Observed maximum " + fmt(battery) + ".", kind: "good" }); }
        else if (battery < 30) { score -= 7; cautions.push("Body Battery maximum was below 30."); signals.push({ title: "Body Battery", note: "Observed maximum " + fmt(battery) + ".", kind: "caution" }); }
        else signals.push({ title: "Body Battery", note: "Observed maximum " + fmt(battery) + ".", kind: "unknown" });
        scored++;
      } else signals.push({ title: "Body Battery", note: "No Body Battery maximum returned.", kind: "unknown" });
      const weekStart = dateAdd(now, -6);
      const recent = runs.filter((a) => getDate(a) >= weekStart && getDate(a) <= now);
      const recentKm = recent.reduce((s, a) => s + (Number(a.distance) || 0), 0) / 1000;
      const prior = runs.filter((a) => getDate(a) >= dateAdd(now, -13) && getDate(a) < weekStart);
      const priorKm = prior.reduce((s, a) => s + (Number(a.distance) || 0), 0) / 1000;
      if (priorKm > 0 && recentKm > priorKm * 1.35) {
        score -= 6;
        cautions.push("Recent 7-day running volume is more than 35% above the previous 7 days.");
        signals.push({ title: "Running volume", note: fmt(recentKm, 1) + " km vs " + fmt(priorKm, 1) + " km in the preceding week.", kind: "caution" });
      } else if (recent.length) signals.push({ title: "Running volume", note: fmt(recentKm, 1) + " km across " + recent.length + " sessions in the last 7 days.", kind: "good" });
      else signals.push({ title: "Running volume", note: "No runs found in the last 7 days.", kind: "unknown" });
      if (recent.length || prior.length) scored++;
      score = Math.max(0, Math.min(100, score));
      let headline = "Signals are mixed";
      let session = "Easy aerobic or recovery";
      let detail = "Keep the session controlled. Use conversational effort and reassess how you feel during the warm-up.";
      if (scored < 2) {
        headline = "More data needed";
        session = "Use effort and context";
        detail = "Too few recovery signals are available for a useful recommendation. Sync your watch and review how you feel before choosing intensity.";
      } else if (score >= 76 && cautions.length === 0) {
        headline = "Supportive recovery signals";
        session = "Planned session may fit";
        detail = "Several available signals look supportive. Follow your existing plan, warm up progressively, and keep quality work aligned with your current training block.";
      } else if (score < 50 || cautions.length >= 2) {
        headline = "Take a conservative day";
        session = "Recovery or rest";
        detail = "More than one available signal deserves caution. Consider rest, mobility or a short easy session only if you feel well. Avoid forcing intensity.";
      } else {
        headline = "Keep the effort controlled";
        session = "Easy aerobic run";
        detail = "Some signals are supportive, but the picture is not fully clear. Favor an easy effort and postpone hard work if warm-up or perceived effort feels unusually difficult.";
      }
      $("#coachHeadline").textContent = headline;
      $("#coachSummary").textContent = "Signal review: " + score + "/100 from " + scored + " evaluated signal groups. " + (cautions.length ? cautions.length + " caution(s) identified." : "No major caution flagged by the available rules.");
      $("#coachGauge").querySelector("strong").textContent = scored < 2 ? "—" : String(score);
      $("#coachSignals").innerHTML = signals.map((s) => addSignal(null, s.title, s.kind === "good" ? "Supportive" : s.kind === "caution" ? "Caution" : "Info", s.note, s.kind)).join("");
      $("#coachRecommendation").innerHTML = '<span class="recommendation-tag">SUGGESTED FOCUS</span><h3>' + esc(session) + '</h3><p>' + esc(detail) + "</p>";
      const evidence = signals.map((s) => '<div class="evidence-item ' + s.kind + '"><i></i><span><strong>' + esc(s.title) + ":</strong> " + esc(s.note) + "</span></div>");
      if (!cautions.length) evidence.push('<div class="evidence-item"><i></i><span>These are observed signals only. No Garmin Training Readiness score is exposed by this Personal API.</span></div>');
      $("#coachEvidence").innerHTML = evidence.join("");
      state.coach = { score, scored, headline, session, detail, signals, cautions, recentKm, priorKm };
      renderOverviewCoach(state.coach);
      renderAiCoachDaily();
      if (force || !state.aiCoachDaily || state.aiCoachDaily.date !== now) {
        await requestAiCoach("daily", "Buat briefing latihan hari ini dengan rekomendasi sesi yang realistis dan alasan berbasis data.", { silent: true });
      }
    } catch (error) {
      notify("Coach signal review failed: " + error.message, "error");
    } finally { state.loading.delete("coach"); }
  }


  function renderOverviewZones(activities) {
    const totals = getWeeklyZoneSeconds(activities || []);
    const total = totals.reduce((sum, value) => sum + value, 0);
    const target = $("#overviewZoneDistribution");
    if (!target) return;
    if (!total) {
      target.innerHTML = empty("Garmin has not returned time-in-zone values for this period.");
      return;
    }
    target.innerHTML = totals.map((value, index) => {
      const percent = value / total * 100;
      return '<div class="zone-row"><div class="zone-name">ZONE ' + (index + 1) +
        '</div><div class="zone-track"><div class="zone-fill" data-width="' + percent.toFixed(1) + '"></div></div>' +
        '<div class="zone-value">' + fmt(value / 60) + 'm · ' + fmt(percent) + '%</div></div>';
    }).join("");
    all("#overviewZoneDistribution .zone-fill").forEach((node) => {
      node.style.width = node.getAttribute("data-width") + "%";
    });
  }

  function renderOverviewLoad(activities) {
    const end = today();
    const sevenStart = dateAdd(end, -6);
    const priorStart = dateAdd(end, -13);
    const week = activities.filter((a) => getDate(a) >= sevenStart && getDate(a) <= end);
    const prior = activities.filter((a) => getDate(a) >= priorStart && getDate(a) < sevenStart);
    const loadSum = (rows) => rows.reduce((sum, a) => sum + (Number(a.activityTrainingLoad) || 0), 0);
    const withLoad = (rows) => rows.filter((a) => num(a.activityTrainingLoad) !== null);
    const currentRows = withLoad(week), priorRows = withLoad(prior), allRows = withLoad(activities);
    const current = currentRows.length ? loadSum(currentRows) : null;
    const previous = priorRows.length ? loadSum(priorRows) : null;
    const total28 = allRows.length ? loadSum(allRows) : null;
    let delta = "—";
    if (current !== null && previous !== null && previous > 0) {
      const percent = (current - previous) / previous * 100;
      delta = (percent > 0 ? "+" : "") + fmt(percent, 0) + "%";
    }
    const items = [
      ["LAST 7 DAYS", current === null ? "—" : fmt(current), currentRows.length + " activities with load"],
      ["PREVIOUS 7 DAYS", previous === null ? "—" : fmt(previous), priorRows.length + " activities with load"],
      ["LAST 28 DAYS", total28 === null ? "—" : fmt(total28), allRows.length + " activities with load"],
      ["WEEK CHANGE", delta, "Versus previous 7-day period"]
    ];
    $("#overviewLoadSummary").innerHTML = items.map((item) =>
      '<div class="overview-load-item"><span>' + esc(item[0]) + '</span><strong>' + esc(item[1]) +
      '</strong><small>' + esc(item[2]) + '</small></div>'
    ).join("");
  }

  function renderOverviewPerformance(activities) {
    const rows = (activities || []).filter((a) => getDate(a) >= dateAdd(today(), -27) && getDate(a) <= today());
    const distance = rows.reduce((sum, a) => sum + (Number(a.distance) || 0), 0);
    const duration = rows.reduce((sum, a) => sum + (Number(a.duration) || 0), 0);
    const longest = rows.reduce((max, a) => Math.max(max, Number(a.distance) || 0), 0);
    const ascent = rows.reduce((sum, a) => sum + (Number(a.elevationGain) || 0), 0);
    const averagePaceSeconds = distance > 0 && duration > 0 ? duration / (distance / 1000) : null;
    $("#overview28Distance").textContent = fmt(distance / 1000, 1) + " km";
    $("#overview28Runs").textContent = fmt(rows.length);
    $("#overviewLongestRun").textContent = longest ? fmt(longest / 1000, 1) + " km" : "—";
    $("#overviewAvgPace").textContent = averagePaceSeconds === null ? "—" : formatPace(averagePaceSeconds);
    $("#overviewAscent").textContent = rows.length ? fmt(ascent) + " m" : "—";
    $("#overviewPerformanceMeta").textContent = rows.length + " running records · last 28 days";
    const groups = weekGroups(rows);
    const points = Array.from({ length: 4 }, (_, index) => {
      const week = mondayOf(dateAdd(today(), -21 + index * 7));
      const group = groups.find((item) => item.week === week);
      return { label: dateLabel(week), shortLabel: dateLabel(week, { month: "short", day: "2-digit" }), value: group ? group.distance : 0, highlight: index === 3 };
    });
    $("#overviewFourWeekChart").innerHTML = svgBars(points);
    renderOverviewZones(rows);
    renderOverviewLoad(rows);
    state.overviewPerformance = { rows, distance, duration, longest, ascent, averagePaceSeconds, groups };
  }

  function renderOverviewRecovery(recovery) {
    const target = $("#overviewRecoverySnapshot");
    if (!target) return;
    if (!recovery) {
      target.innerHTML = empty("Recovery records have not been loaded.");
      return;
    }
    const hrv = recovery.latestHrv || {};
    const sleep = recovery.latestSleep || {};
    const rhrValue = recovery.rhr == null ? "—" : fmt(recovery.rhr) + " bpm";
    const rhrNote = recovery.rhr7 == null ? "7-day comparison unavailable" : "Previous 7-day avg " + fmt(recovery.rhr7) + " bpm";
    const hrvNote = [hrv.status && hrv.status !== "—" ? String(hrv.status).replace(/_/g, " ") : null,
      hrv.weekly == null ? null : "Weekly avg " + fmt(hrv.weekly) + " ms"].filter(Boolean).join(" · ") || "No HRV status returned";
    const sleepValue = sleep.sleep == null ? "—" : fmt(sleep.sleep / 3600, 1) + " h";
    const sleepNote = sleep.score == null ? "Latest sleep duration" : "Sleep score " + fmt(sleep.score) + (sleep.qualifier ? " · " + String(sleep.qualifier).replace(/_/g, " ") : "");
    const items = [
      ["OVERNIGHT HRV", hrv.avg == null ? "—" : fmt(hrv.avg) + " ms", hrvNote],
      ["SLEEP DURATION", sleepValue, sleepNote],
      ["RESTING HR", rhrValue, rhrNote],
      ["BODY BATTERY MAX", recovery.bodyMax == null ? "—" : fmt(recovery.bodyMax), recovery.bodyMin == null ? "Daily max level" : "Daily min " + fmt(recovery.bodyMin)],
      ["AVERAGE STRESS", recovery.stress == null ? "—" : fmt(recovery.stress), "Garmin average · scale 0–100"],
      ["AVERAGE SPO₂", recovery.spo2 == null ? "—" : fmt(recovery.spo2) + "%", recovery.spo2 == null ? "No pulse-ox value returned" : "Garmin daily average"]
    ];
    target.innerHTML = items.map((item) =>
      '<div class="overview-recovery-item"><span>' + esc(item[0]) + '</span><strong>' + esc(item[1]) +
      '</strong><small>' + esc(item[2]) + '</small></div>'
    ).join("");
    $("#overviewRecoveryDate").textContent = recovery.latestDailyDate ? "Daily record · " + dateLabel(recovery.latestDailyDate) : "Latest available records";
  }

  function renderOverviewCoach(coach) {
    const target = $("#coachNotes");
    if (!target) return;
    if (!coach || coach.scored < 1) {
      target.innerHTML = '<div class="coach-overview-state"><strong>More Garmin data needed</strong><p>No comparable training or recovery signals were returned for the latest sync. Retry after Garmin Connect has finished syncing your watch.</p></div>';
      return;
    }
    const kind = coach.cautions.length >= 2 ? "caution" : coach.cautions.length === 1 ? "watch" : "good";
    const statusText = coach.scored < 3 ? coach.scored + " signal groups available · limited context" :
      coach.cautions.length >= 2 ? "Multiple caution signals" :
      coach.cautions.length === 1 ? "One signal to watch" : "No major caution in available records";
    const signalRows = coach.signals.map((signal) =>
      '<div class="coach-note ' + esc(signal.kind) + '"><i class="note-dot"></i><div><strong>' +
      esc(signal.title) + '</strong><p>' + esc(signal.note) + "</p></div></div>"
    ).join("");
    target.innerHTML =
      '<div class="coach-overview-summary ' + kind + '"><div><strong>' + esc(coach.headline) +
      '</strong><small>' + esc(statusText) + '</small></div><span class="coach-score"><b>' + fmt(coach.score) +
      '</b><small>RUNLAB<br>SIGNAL</small></span></div>' +
      '<div class="coach-overview-focus"><span>Suggested focus</span><strong>' + esc(coach.session) +
      '</strong><p>' + esc(coach.detail) + '</p></div>' +
      '<div class="coach-overview-list">' + signalRows + '</div>' +
      '<p class="coach-overview-disclaimer">Rule-based summary of available Garmin records. Not Garmin Training Readiness or medical advice.</p>';
  }

  async function loadOverviewRecovery(force) {
    if (!isConnected()) return false;
    const end = today(), start = dateAdd(end, -27);
    const results = await Promise.allSettled([
      call("garmin_get_hrv_history", { startDate: start, endDate: end }, { force: !!force }),
      call("garmin_get_sleep_history", { startDate: start, endDate: end, detail: "summary", period: "day" }, { force: !!force }),
      call("garmin_get_daily_summaries", { startDate: start, endDate: end, detail: "summary", period: "day" }, { force: !!force })
    ]);
    const hrvRows = results[0].status === "fulfilled" ? arrayOf(results[0].value, ["hrvSummaries", "data"]) : [];
    const sleepRows = results[1].status === "fulfilled" ? arrayOf(results[1].value, ["sleepSummaries", "data"]) : [];
    const dailyRows = results[2].status === "fulfilled" ? arrayOf(results[2].value, ["dailySummaries", "data"]) : [];
    const latestByDate = (rows) => rows.slice().filter((row) => getDate(row) && getDate(row) <= end).sort((a, b) => getDate(b).localeCompare(getDate(a)))[0];
    const hrvRow = latestByDate(hrvRows), sleepRow = latestByDate(sleepRows);
    const todayRow = dailyRows.find((row) => getDate(row) === end);
    const latestDaily = todayRow || latestByDate(dailyRows);
    const latestHrv = hrvRow ? parseHrv(hrvRow) : {};
    const latestSleep = sleepRow ? parseSleep(sleepRow) : {};
    const rhr = num(latestDaily && latestDaily.restingHeartRate) ?? num(state.daily && state.daily.restingHeartRate);
    const priorRhr = dailyRows.filter((row) => {
      const date = getDate(row);
      return date >= dateAdd(end, -7) && date < end && num(row.restingHeartRate) !== null;
    }).map((row) => Number(row.restingHeartRate));
    const rhr7 = priorRhr.length >= 3 ? priorRhr.reduce((sum, value) => sum + value, 0) / priorRhr.length : null;
    const stress = num(latestDaily && latestDaily.avgStress) ?? num(latestDaily && latestDaily.averageStressLevel) ??
      num(state.daily && state.daily.averageStressLevel) ?? num(state.daily && state.daily.avgStress);
    const bodyMax = num(latestDaily && latestDaily.bodyBatteryMax) ?? num(state.daily && recursive(state.daily, ["bodyBatteryMax", "maxValue"], 0));
    const bodyMin = num(latestDaily && latestDaily.bodyBatteryMin) ?? num(state.daily && recursive(state.daily, ["bodyBatteryMin", "minValue"], 0));
    const spo2 = num(latestDaily && latestDaily.avgSpO2) ?? num(state.daily && recursive(state.daily, ["averageSpO2", "avgSpO2"], 0));
    state.recovery = { hrv: hrvRows, sleep: sleepRows, daily: dailyRows, body: [], latestHrv, latestSleep, rhr, rhr7, stress, bodyMax, bodyMin, spo2, latestDailyDate: latestDaily ? getDate(latestDaily) : null, loadedAt: Date.now() };
    renderOverviewRecovery(state.recovery);
    const anyLoaded = results.some((result) => result.status === "fulfilled");
    if (anyLoaded) await loadCoachV2(!!force);
    else renderOverviewCoach(null);
    return anyLoaded;
  }

  function planWeekDates() { return Array.from({ length: 7 }, (_, i) => dateAdd(state.selectedPlanWeek, i)); }
  function workoutClass(type) {
    if (/interval|tempo|hill/i.test(type)) return "quality";
    if (/rest/i.test(type)) return "rest";
    return "";
  }
  function sessionsForWeek() {
    const dates = planWeekDates();
    return state.plan.filter((item) => dates.includes(item.date)).sort((a, b) => a.date.localeCompare(b.date));
  }
  function isRunningUploadCandidate(item) {
    const type = String(item && item.type || "").toLowerCase();
    return !/strength|rest|race day|cross.?training/.test(type) &&
      /run|tempo|interval|threshold|hill|fartlek|aerobic|marathon steady|tune.?up/.test(type);
  }
  function uploadStatusText(status) {
    return ({
      uploading: "Uploading…",
      scheduled: "Scheduled in Garmin",
      uploaded_not_scheduled: "Uploaded · schedule failed",
      unsupported: "Needs workout review",
      needs_review: "Verify in Garmin",
      failed: "Failed · retry"
    })[status] || "Pending upload";
  }
  function uploadSessionAction(item) {
    const record = state.uploadStatuses[item.id] || {};
    if (record.status === "scheduled" || record.status === "unsupported" || record.status === "needs_review") return "";
    if (!isRunningUploadCandidate(item) || item.done || item.date < today()) return "";
    const disabled = record.status === "uploading" || state.uploadAvailability !== "ready";
    const label = record.status === "uploaded_not_scheduled" ? "Schedule" :
      record.status === "failed" ? "Retry" : "Upload";
    return '<button class="small-action upload-session-action" type="button" data-upload-plan="' +
      esc(item.id) + '"' + (disabled ? " disabled" : "") + '>' + label + "</button>";
  }
  function renderTrainingPlan() {
    const dates = planWeekDates();
    $("#trainingWeekLabel").textContent = dateLabel(dates[0]) + " — " + dateLabel(dates[6]);
    const weekly = sessionsForWeek();
    const total = weekly.reduce((sum, s) => sum + (Number(s.distance) || 0), 0);
    $("#trainingWeekMileage").textContent = fmt(total, 1) + " km planned";
    $("#trainingWeekSummary").textContent = weekly.length + " planned sessions · " + weekly.filter((s) => s.done).length + " completed";
    $("#trainingCalendar").innerHTML = dates.map((date) => {
      const d = new Date(date + "T12:00:00+07:00");
      const sessions = state.plan.filter((item) => item.date === date);
      return '<div class="calendar-day ' + (date === today() ? "today " : "") + (sessions.length ? "selected" : "") + '">' +
        '<div class="calendar-day-head"><span>' + esc(new Intl.DateTimeFormat("en", { weekday: "short" }).format(d)) + '</span><strong>' + d.getDate() + "</strong></div>" +
        (sessions.length ? sessions.map((s) => '<div class="calendar-session ' + workoutClass(s.type) + '" data-plan-id="' + esc(s.id) + '"><strong>' + esc(s.type) + (s.done ? " ✓" : "") + '</strong><small>' + (s.distance ? fmt(s.distance, 1) + " km" : s.duration ? fmt(s.duration) + " min" : "Planned") + "</small></div>").join("") : '<div class="calendar-add" data-plan-date="' + date + '">＋ Plan</div>') +
        "</div>";
    }).join("");
    $("#planSessionCount").textContent = weekly.length + " sessions";
    const exportButton = $("#exportTrainingPlanBtn");
    if (exportButton) exportButton.disabled = !state.plan.length;
    const uploadButton = $("#uploadTrainingWeekBtn");
    const uploadable = weekly.filter((s) => isRunningUploadCandidate(s) && !s.done && s.date >= today() &&
      (!state.uploadStatuses[s.id] || !["scheduled", "unsupported", "needs_review"].includes(state.uploadStatuses[s.id].status)));
    if (uploadButton) uploadButton.disabled = state.uploadAvailability !== "ready" || !uploadable.length;
    $("#planSessionList").innerHTML = weekly.length ? weekly.map((s) => {
      const upload = state.uploadStatuses[s.id] || {};
      const uploadMeta = isRunningUploadCandidate(s)
        ? '<span class="upload-status ' + esc(upload.status || "pending") + '">' + esc(uploadStatusText(upload.status)) + "</span>"
        : '<span class="upload-status not-applicable">Not a running workout</span>';
      return '<div class="plan-session ' + (s.generated === "history-lthr" ? "generated-session" : "") + '"><div class="plan-session-date">' +
        esc(dateLabel(s.date, { weekday: "short", day: "2-digit", month: "short" })) + '</div><div class="plan-session-main"><strong>' +
        esc(s.type) + (s.done ? " · Completed" : "") + (s.generated ? " · W" + s.weekNumber : "") +
        '</strong><small>' + esc([s.distance ? fmt(s.distance, 1) + " km" : "", s.duration ? fmt(s.duration) + " min" : "", s.targetHr || "", s.notes || ""].filter(Boolean).join(" · ") || "No additional notes") +
        '</small><div class="plan-upload-meta">' + uploadMeta +
        (upload.message ? '<small class="upload-message">' + esc(upload.message) + "</small>" : "") +
        '</div></div><div class="plan-session-actions">' + uploadSessionAction(s) +
        '<button class="small-action" type="button" data-toggle-plan="' + esc(s.id) + '">' + (s.done ? "Undo" : "Done") +
        '</button><button class="small-action" type="button" data-delete-plan="' + esc(s.id) + '">×</button></div></div>';
    }).join("") : empty("No planned sessions for this week. Analyze history and generate a program.");
  }

  async function refreshTrainingUploadStatus() {
    const statusNode = $("#trainingUploadStatus");
    const button = $("#uploadTrainingWeekBtn");
    if (!api.isConnected()) {
      state.uploadAvailability = "unavailable";
      if (statusNode) statusNode.textContent = "Connect Garmin to check workout upload availability.";
      renderTrainingPlan();
      return;
    }
    if (statusNode) statusNode.textContent = "Checking the Garmin upload bridge…";
    try {
      const result = await api.callTool("runlab_training_upload_status", {});
      state.uploadAvailability = result && result.reachable && result.tokenStorePresent ? "ready" : "unavailable";
      if (statusNode) statusNode.textContent = result && result.message
        ? result.message
        : "Upload bridge status is unavailable.";
    } catch (error) {
      state.uploadAvailability = "unavailable";
      if (statusNode) {
        const message = String(error && error.message || error);
        statusNode.textContent = /403|insufficient.?scope|garmin:workouts:write/i.test(message)
          ? "Workout-write permission is missing. Disconnect Garmin from the Connection page, reconnect, and approve the garmin:workouts:write permission."
          : "Upload bridge status unavailable: " + message;
      }
    }
    if (button) button.disabled = state.uploadAvailability !== "ready" || !sessionsForWeek().some((s) =>
      isRunningUploadCandidate(s) && !s.done && s.date >= today() &&
      (!state.uploadStatuses[s.id] || !["scheduled", "unsupported", "needs_review"].includes(state.uploadStatuses[s.id].status)));
    renderTrainingPlan();
  }

  async function uploadPlanSession(item, quiet) {
    if (!item || !isRunningUploadCandidate(item) || item.done || item.date < today()) return false;
    const existing = state.uploadStatuses[item.id] || {};
    if (existing.status === "scheduled" || existing.status === "unsupported" || existing.status === "needs_review") return false;
    state.uploadStatuses[item.id] = { status: "uploading", updatedAt: new Date().toISOString() };
    writeLocal("runlab_training_uploads_v1", state.uploadStatuses);
    renderTrainingPlan();
    try {
      const result = await api.callTool("runlab_upload_training_session", {
        sessionId: String(item.id),
        date: item.date,
        type: item.type,
        distanceKm: num(item.distance),
        durationMinutes: num(item.duration),
        targetHr: item.targetHr || "",
        notes: item.notes || "",
        workoutDetail: item.workoutDetail || item.notes || ""
      });
      const status = result && result.status ? result.status : "failed";
      state.uploadStatuses[item.id] = {
        status: status === "scheduled" ? "scheduled" :
          status === "uploaded_not_scheduled" ? "uploaded_not_scheduled" :
          status === "unsupported" ? "unsupported" :
          status === "needs_review" ? "needs_review" : "failed",
        workoutId: result && result.workoutId ? String(result.workoutId) : null,
        scheduledDate: result && result.scheduledDate ? result.scheduledDate : null,
        message: result && result.message ? String(result.message) : "",
        updatedAt: new Date().toISOString()
      };
      writeLocal("runlab_training_uploads_v1", state.uploadStatuses);
      renderTrainingPlan();
      if (!quiet) {
        const message = status === "scheduled" ? "Workout scheduled in Garmin Connect. Sync your watch with Garmin Connect to receive it." :
          (result && result.message) || "Garmin did not confirm this workout as scheduled.";
        notify(message, status === "scheduled" ? "success" : "warning");
      }
      return status === "scheduled";
    } catch (error) {
      state.uploadStatuses[item.id] = {
        status: "failed",
        message: String(error.message || error).slice(0, 240),
        updatedAt: new Date().toISOString()
      };
      writeLocal("runlab_training_uploads_v1", state.uploadStatuses);
      renderTrainingPlan();
      if (!quiet) notify("Upload failed: " + error.message, "error");
      return false;
    }
  }

  async function uploadTrainingWeek() {
    const sessions = sessionsForWeek().filter((s) => isRunningUploadCandidate(s) && !s.done && s.date >= today() &&
      (!state.uploadStatuses[s.id] || !["scheduled", "unsupported", "needs_review"].includes(state.uploadStatuses[s.id].status)));
    if (!sessions.length) {
      notify("There are no pending future running sessions in this week.", "info");
      return;
    }
    const button = $("#uploadTrainingWeekBtn");
    if (button) button.disabled = true;
    let scheduled = 0, notScheduled = 0;
    for (const session of sessions) {
      const ok = await uploadPlanSession(session, true);
      if (ok) scheduled++;
      else notScheduled++;
    }
    renderTrainingPlan();
    if (button) button.disabled = state.uploadAvailability !== "ready";
    notify("Garmin calendar upload finished: " + scheduled + " scheduled, " + notScheduled + " not scheduled. Check each session status before syncing your watch.", scheduled ? "success" : "warning");
  }
  function icsEscape(value) {
    return String(value == null ? "" : value)
      .replace(/\\/g, "\\\\")
      .replace(/\r?\n/g, "\\n")
      .replace(/,/g, "\\,")
      .replace(/;/g, "\\;");
  }

  function exportTrainingPlanIcs() {
    const events = state.plan.slice().sort((a, b) => a.date.localeCompare(b.date));
    if (!events.length) {
      notify("Generate or add a training session before exporting.", "error");
      return;
    }
    const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
    const lines = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "PRODID:-//Garmin RunLab//Personal Training Plan//EN",
      "CALSCALE:GREGORIAN",
      "METHOD:PUBLISH"
    ];
    events.forEach((item) => {
      const date = String(item.date).replace(/-/g, "");
      const endDate = dateAdd(item.date, 1).replace(/-/g, "");
      const summary = item.type + (item.distance ? " · " + fmt(item.distance, 1) + " km" : "");
      const description = [
        item.notes || item.workoutDetail || "",
        item.targetHr ? "HR target: " + item.targetHr : "",
        item.phase ? "Training phase: " + item.phase : "",
        item.done ? "Status: completed in RunLab" : "Status: planned in RunLab"
      ].filter(Boolean).join(" | ");
      lines.push(
        "BEGIN:VEVENT",
        "UID:" + icsEscape(item.id) + "@garmin-runlab",
        "DTSTAMP:" + stamp,
        "DTSTART;VALUE=DATE:" + date,
        "DTEND;VALUE=DATE:" + endDate,
        "SUMMARY:" + icsEscape(summary),
        "DESCRIPTION:" + icsEscape(description),
        "END:VEVENT"
      );
    });
    lines.push("END:VCALENDAR");
    const blob = new Blob([lines.join("\r\n") + "\r\n"], { type: "text/calendar;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = "garmin-runlab-training-plan.ics";
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
    notify("Training program exported to calendar (.ics).", "success");
  }

  function addPlanSession(event) {
    event.preventDefault();
    const date = $("#planDate").value;
    if (!date) { notify("Choose a date for this session.", "error"); return; }
    const item = {
      id: String(Date.now()) + "-" + Math.random().toString(36).slice(2, 7),
      date, type: $("#planType").value,
      distance: num($("#planDistance").value),
      duration: num($("#planDuration").value),
      notes: $("#planNotes").value.trim(),
      done: false
    };
    state.plan.push(item);
    state.plan.sort((a, b) => a.date.localeCompare(b.date));
    writeLocal("runlab_training_plan_v1", state.plan);
    state.selectedPlanWeek = mondayOf(date);
    $("#planForm").reset();
    $("#planDate").value = date;
    renderTrainingPlan();
    notify("Training session saved on this device.", "success");
  }

  const HISTORY_DB_NAME = "garmin-runlab-history";
  const HISTORY_DB_VERSION = 1;
  const HISTORY_CACHE_KEY = "runlab_running_history_v1";
  const ATHLETE_PROFILE_KEY = "runlab_athlete_profile_v1";

  function openHistoryDb() {
    return new Promise((resolve, reject) => {
      if (!("indexedDB" in window)) { reject(new Error("IndexedDB is not available in this browser.")); return; }
      const request = indexedDB.open(HISTORY_DB_NAME, HISTORY_DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains("cache")) db.createObjectStore("cache");
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error("Could not open local history storage."));
      request.onblocked = () => reject(new Error("Local history storage is blocked by another RunLab tab."));
    });
  }

  async function historyDbGet(key) {
    const db = await openHistoryDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction("cache", "readonly");
      const request = tx.objectStore("cache").get(key);
      request.onsuccess = () => resolve(request.result ?? null);
      request.onerror = () => reject(request.error || new Error("Could not read Garmin history cache."));
      tx.oncomplete = () => db.close();
      tx.onerror = () => { db.close(); reject(tx.error || new Error("History read transaction failed.")); };
    });
  }

  async function historyDbPut(key, value) {
    const db = await openHistoryDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction("cache", "readwrite");
      tx.objectStore("cache").put(value, key);
      tx.oncomplete = () => { db.close(); resolve(true); };
      tx.onerror = () => { db.close(); reject(tx.error || new Error("Could not save Garmin history.")); };
      tx.onabort = () => { db.close(); reject(tx.error || new Error("Garmin history save was aborted.")); };
    });
  }

  function compactHistoryActivity(activity) {
    const fields = [
      "activityId", "activityName", "activityType", "activitySubType", "subActivityType", "eventType", "locationName", "startTimeLocal",
      "distance", "duration", "movingDuration", "elevationGain", "averageSpeed",
      "averageHR", "maxHR", "calories", "activityTrainingLoad",
      "aerobicTrainingEffect", "anaerobicTrainingEffect", "trainingEffectLabel",
      "vO2MaxValue", "lapCount", "hrTimeInZone_1", "hrTimeInZone_2",
      "hrTimeInZone_3", "hrTimeInZone_4", "hrTimeInZone_5"
    ];
    const out = {};
    fields.forEach((field) => {
      if (activity[field] !== undefined && activity[field] !== null) out[field] = activity[field];
    });
    return out;
  }

  function historyKey(activity) {
    const id = activityId(activity);
    return id == null ? [getDate(activity), activityName(activity), activity.distance, activity.duration].join("|") : String(id);
  }

  async function saveHistoryCache(rows, meta, wellness, otherCandidates) {
    const value = {
      rows,
      otherCandidates: otherCandidates || [],
      manualRunningKeys: state.manualRunningKeys || [],
      meta,
      wellness: wellness || { hrv: [], sleep: [], daily: [], weight: [], fitnessAge: null },
      savedAt: new Date().toISOString()
    };
    try {
      await historyDbPut("running", value);
      return "IndexedDB";
    } catch (error) {
      try {
        localStorage.setItem(HISTORY_CACHE_KEY, JSON.stringify(value));
        return "localStorage";
      } catch (_) {
        throw new Error("Browser storage is full. Export or clear old site data before saving this history. " + error.message);
      }
    }
  }

  async function loadHistoryCache() {
    let value = null;
    try { value = await historyDbGet("running"); } catch (_) {}
    if (!value) value = readLocal(HISTORY_CACHE_KEY, null);
    if (!value || !Array.isArray(value.rows)) return false;
    state.runningActivities = value.rows;
    state.otherCandidates = Array.isArray(value.otherCandidates) ? value.otherCandidates : [];
    state.manualRunningKeys = Array.isArray(value.manualRunningKeys) ? value.manualRunningKeys : state.manualRunningKeys;
    writeLocal("runlab_manual_running_activity_ids_v1", state.manualRunningKeys);
    rebuildCombinedRunningHistory();
    state.historyMeta = value.meta || null;
    state.wellness = Object.assign({ hrv: [], sleep: [], daily: [], weight: [], fitnessAge: null }, value.wellness || {});
    renderHistoryInsights();
    renderRunningCategoryCoverage();
    renderWellnessHistory();
    $("#generateTrainingPlanButton").disabled = !state.history.length;
    $("#exportHistoryBtn").disabled = !(state.history.length || state.otherCandidates.length);
    if (state.historyMeta) {
      setHistoryStatus("Loaded " + fmt(state.history.length) + " cached running activities from " +
        (state.historyMeta.firstDate || "the earliest available record") + " to " +
        (state.historyMeta.lastDate || today()) + ". You can generate a plan offline or rescan Garmin.");
    }
    return true;
  }

  function setHistoryStatus(message, type) {
    const node = $("#planGeneratorStatus");
    if (!node) return;
    node.textContent = message;
    node.className = "history-status" + (type ? " " + type : "");
  }

  function setHistoryProgress(percent, title, detail) {
    const wrap = $("#historyProgressWrap");
    if (wrap) wrap.hidden = false;
    $("#historyProgress").value = Math.max(0, Math.min(100, percent));
    $("#historyProgressCount").textContent = Math.round(percent) + "%";
    $("#historyProgressTitle").textContent = title;
    if (detail) setHistoryStatus(detail);
  }

  function walkObjects(value, visit, depth = 0) {
    if (!value || typeof value !== "object" || depth > 8) return;
    visit(value);
    if (Array.isArray(value)) value.forEach((item) => walkObjects(item, visit, depth + 1));
    else Object.values(value).forEach((item) => walkObjects(item, visit, depth + 1));
  }

  function findGarminRunningZoneProfile(payload) {
    const candidates = [];
    let threshold = null;
    walkObjects(payload, (obj) => {
      if (Array.isArray(obj.zones) || Array.isArray(obj.zoneList) || Array.isArray(obj.heartRateZones)) candidates.push(obj);
      if (threshold === null) threshold = num(obj.lactateThresholdHeartRate) ?? num(obj.lactateThreshold) ?? num(obj.lthr);
    });
    const sportName = (item) => String(item.sportType || item.sport || item.activityType || item.sportId || "").toUpperCase();
    const running = candidates.find((item) => /RUN/.test(sportName(item))) ||
      candidates.find((item) => /DEFAULT|ALL/.test(sportName(item))) || candidates[0] || {};
    const method = String(running.trainingMethod || running.method || running.zoneType || "").toUpperCase();
    const ownThreshold = num(running.lactateThresholdHeartRate) ?? num(running.lactateThreshold) ?? threshold;
    const zoneArray = running.zones || running.zoneList || running.heartRateZones || [];
    const zones = Array.isArray(zoneArray) ? zoneArray.map((item) => ({
      number: num(item.zoneNumber) ?? num(item.number),
      low: num(item.lowBoundary) ?? num(item.minHeartRate) ?? num(item.min),
      high: num(item.highBoundary) ?? num(item.maxHeartRate) ?? num(item.max),
      name: item.name || item.zoneName || ""
    })) : [];
    return { method, lthr: ownThreshold, zones, sport: sportName(running) };
  }

  function lthrZones(lthr) {
    const threshold = Math.round(Number(lthr));
    const ceil = (percent) => Math.ceil(threshold * percent);
    return [
      { key: "Z1", name: "Recovery", low: null, high: ceil(.85) - 1, color: "#70a8ff" },
      { key: "Z2", name: "Aerobic endurance", low: ceil(.85), high: ceil(.90) - 1, color: "#8fd36b" },
      { key: "Z3", name: "Tempo", low: ceil(.90), high: ceil(.95) - 1, color: "#f0ce63" },
      { key: "Z4", name: "Threshold", low: ceil(.95), high: ceil(1.00) - 1, color: "#f29a55" },
      { key: "Z5a", name: "Anaerobic", low: ceil(1.00), high: ceil(1.03) - 1, color: "#ed7767" },
      { key: "Z5b", name: "High anaerobic", low: ceil(1.03), high: ceil(1.06) - 1, color: "#d16f99" },
      { key: "Z5c", name: "Neuromuscular", low: ceil(1.06), high: null, color: "#a78bfa" }
    ].map((zone) => Object.assign({}, zone, {
      range: zone.low == null ? "< " + zone.high + " bpm" :
        zone.high == null ? "≥ " + zone.low + " bpm" : zone.low + "–" + zone.high + " bpm"
    }));
  }

  function renderLthrZones() {
    const lthr = num(state.athleteProfile.lthr);
    if (!lthr) { $("#lthrZoneTable").innerHTML = empty("Enter your running LTHR to calculate training zones."); return; }
    const zones = lthrZones(lthr);
    $("#lthrZoneTable").innerHTML = zones.map((zone) =>
      '<div class="lthr-zone" style="--zone-color:' + zone.color + '"><span class="lthr-zone-name"><i class="lthr-zone-dot"></i>' +
      esc(zone.key + " · " + zone.name) + '</span><strong class="lthr-zone-range">' + esc(zone.range) + "</strong></div>"
    ).join("");
    $("#lthrZoneExplanation").textContent = "Running LTHR " + lthr + " bpm · Joe Friel running zones. Garmin's own running zone configuration is used only when it is threshold-based.";
  }

  function syncAthleteProfileFromForm() {
    state.athleteProfile = {
      age: num($("#athleteAge").value) || 35,
      sex: $("#athleteSex").value || "male",
      weightKg: num($("#athleteWeight").value) || 67,
      heightCm: num($("#athleteHeight").value) || 170,
      lthr: num($("#athleteLthr").value) || 167,
      lthrSource: state.athleteProfile.lthrSource || "user-confirmed"
    };
    writeLocal(ATHLETE_PROFILE_KEY, state.athleteProfile);
    renderLthrZones();
    return state.athleteProfile;
  }

  function populateAthleteProfile() {
    const p = state.athleteProfile;
    $("#athleteAge").value = p.age || 35;
    $("#athleteSex").value = p.sex || "male";
    $("#athleteWeight").value = p.weightKg || 67;
    $("#athleteHeight").value = p.heightCm || 170;
    $("#athleteLthr").value = p.lthr || 167;
    $("#lthrSourceLabel").textContent = p.lthrSource === "garmin" ? "bpm · read from Garmin running zones" : "bpm · user-confirmed working value";
    renderLthrZones();
  }

  function recentCompleteWeekVolumes(rows, count = 8) {
    const lastCompleteMonday = dateAdd(mondayOf(today()), -7);
    const volumes = [];
    for (let offset = count - 1; offset >= 0; offset--) {
      const week = dateAdd(lastCompleteMonday, -offset * 7);
      const items = rows.filter((activity) => mondayOf(getDate(activity)) === week);
      volumes.push({
        week,
        distanceKm: items.reduce((sum, item) => sum + (Number(item.distance) || 0), 0) / 1000,
        runs: items.length,
        load: items.reduce((sum, item) => sum + (Number(item.activityTrainingLoad) || 0), 0)
      });
    }
    return volumes;
  }


  function rebuildCombinedRunningHistory() {
    const selected = new Set(state.manualRunningKeys || []);
    const manuallyIncluded = (state.otherCandidates || [])
      .filter((item) => selected.has(historyKey(item)))
      .map((item) => Object.assign({}, item, { _runlabManualRunning: true }));
    const map = new Map();
    [...(state.runningActivities || []), ...manuallyIncluded].forEach((item) => map.set(historyKey(item), item));
    state.history = Array.from(map.values()).sort((a, b) => getDate(a).localeCompare(getDate(b)));
    return state.history;
  }

  function runningSubtypeKey(activity) {
    if (activity._runlabManualRunning) return "manual_track_me_running";
    return String(activity.activitySubType || activity.subActivityType || activity.activityType || "running");
  }

  function displayActivityType(type) {
    const labels = {
      street_running: "Road running",
      trail_running: "Trail running",
      treadmill_running: "Treadmill running",
      manual_track_me_running: "Manually confirmed Track Me",
      track_running: "Track running",
      virtual_running: "Virtual running"
    };
    return labels[type] || String(type).replace(/_/g, " ").replace(/\b\w/g, (letter) => letter.toUpperCase());
  }

  function renderRunningCategoryCoverage() {
    const breakdownTarget = $("#runningTypeBreakdown");
    const reviewTarget = $("#otherRunningReview");
    if (breakdownTarget) {
      const summary = new Map();
      (state.history || []).forEach((item) => {
        const key = runningSubtypeKey(item);
        const current = summary.get(key) || { count: 0, meters: 0 };
        current.count += 1;
        current.meters += Number(item.distance) || 0;
        summary.set(key, current);
      });
      const rows = Array.from(summary.entries()).sort((a, b) => b[1].meters - a[1].meters);
      breakdownTarget.innerHTML = rows.length ? rows.map(([key, value]) =>
        '<div class="history-stat"><span>' + esc(displayActivityType(key).toUpperCase()) +
        '</span><strong>' + fmt(value.count) + ' runs</strong><small>' + fmt(value.meters / 1000, 1) + ' km</small></div>'
      ).join("") : empty("No running activities have been loaded yet.");
    }
    if (reviewTarget) {
      const candidates = (state.otherCandidates || []).slice()
        .sort((a, b) => getDate(b).localeCompare(getDate(a)));
      const selected = new Set(state.manualRunningKeys || []);
      const visible = candidates.slice(0, 150);
      const header = '<div class="other-review-header"><div><strong>Unclassified / Track Me activities</strong><small>' +
        fmt(candidates.length) + ' Garmin “other” records · showing ' + fmt(visible.length) +
        ' most recent. These are not counted as running until you confirm them.</small></div></div>';
      if (!candidates.length) {
        reviewTarget.innerHTML = header + empty("No Garmin “other” activities were returned. Garmin's Running parent category already includes road, trail and treadmill subtypes.");
      } else {
        const rows = visible.map((item) => {
          const key = historyKey(item);
          const included = selected.has(key);
          const distance = num(item.distance) == null ? "—" : fmt(Number(item.distance) / 1000, 2) + " km";
          const elevation = num(item.elevationGain) == null ? "—" : fmt(item.elevationGain) + " m";
          const subtype = item.activitySubType || item.subActivityType || item.activityType || "other";
          return '<div class="other-review-row"><div class="other-review-main"><strong>' +
            esc(activityName(item)) + '</strong><small>' + esc(getDate(item)) + ' · ' +
            esc(String(subtype)) + ' · ' + distance + ' · ' + elevation + '</small></div>' +
            '<button type="button" class="small-action ' + (included ? "selected" : "") +
            '" data-manual-running-key="' + esc(key) + '">' +
            (included ? "Included as running ✓" : "Include as running") + '</button></div>';
        }).join("");
        reviewTarget.innerHTML = header + '<div class="other-review-list">' + rows + '</div>';
      }
    }
  }

  async function toggleManualRunningClassification(key) {
    const keys = new Set(state.manualRunningKeys || []);
    if (keys.has(key)) keys.delete(key);
    else keys.add(key);
    state.manualRunningKeys = Array.from(keys);
    writeLocal("runlab_manual_running_activity_ids_v1", state.manualRunningKeys);
    rebuildCombinedRunningHistory();
    if (state.historyMeta) {
      state.historyMeta.manualRunningCount = state.history.filter((item) => item._runlabManualRunning).length;
      state.historyMeta.confirmedRunningCount = state.history.length;
      try {
        const storage = await saveHistoryCache(state.runningActivities, state.historyMeta, state.wellness, state.otherCandidates);
        state.historyMeta.storage = storage;
      } catch (error) {
        notify("Classification saved for this browser, but history cache could not be updated: " + error.message, "error");
      }
    }
    renderHistoryInsights();
    renderRunningCategoryCoverage();
    $("#generateTrainingPlanButton").disabled = !state.history.length;
    $("#exportHistoryBtn").disabled = !(state.history.length || state.otherCandidates.length);
    setHistoryStatus("Running history now contains " + fmt(state.history.length) +
      " confirmed running activities, including " + fmt(state.historyMeta ? state.historyMeta.manualRunningCount || 0 : state.manualRunningKeys.length) +
      " manually confirmed Track Me / Other records.", "success");
  }

  function historyInsights(rows) {
    const valid = rows.filter((item) => getDate(item) && num(item.distance) !== null && num(item.distance) > 0);
    const dates = valid.map(getDate).sort();
    const firstDate = dates[0] || null;
    const lastDate = dates[dates.length - 1] || null;
    const totalMeters = valid.reduce((sum, item) => sum + Number(item.distance), 0);
    const totalSeconds = valid.reduce((sum, item) => sum + (Number(item.duration) || 0), 0);
    const longestMeters = valid.reduce((max, item) => Math.max(max, Number(item.distance) || 0), 0);
    const hrRows = valid.filter((item) => num(item.averageHR) !== null && Number(item.averageHR) > 0 && num(item.duration) > 0);
    const hrSeconds = hrRows.reduce((sum, item) => sum + Number(item.duration), 0);
    const weightedHr = hrSeconds ? hrRows.reduce((sum, item) => sum + Number(item.averageHR) * Number(item.duration), 0) / hrSeconds : null;
    const weeks = weekGroups(valid);
    const activeWeeks = weeks.filter((week) => week.distanceKm > 0);
    const activeWeekAverage = activeWeeks.length ? activeWeeks.reduce((sum, week) => sum + week.distance, 0) / activeWeeks.length : null;
    const latest8 = recentCompleteWeekVolumes(valid, 8);
    const recent4 = latest8.slice(-4);
    const preceding4 = latest8.slice(0, 4);
    const recent4Average = recent4.reduce((sum, week) => sum + week.distanceKm, 0) / Math.max(1, recent4.length);
    const preceding4Average = preceding4.reduce((sum, week) => sum + week.distanceKm, 0) / Math.max(1, preceding4.length);
    const recentLoad = valid.filter((item) => getDate(item) >= dateAdd(today(), -27) && getDate(item) <= today() && num(item.activityTrainingLoad) !== null)
      .reduce((sum, item) => sum + Number(item.activityTrainingLoad), 0);
    const recent7 = valid.filter((item) => getDate(item) >= dateAdd(today(), -6) && getDate(item) <= today());
    const recent7Km = recent7.reduce((sum, item) => sum + (Number(item.distance) || 0), 0) / 1000;
    const recentLongest = valid.filter((item) => getDate(item) >= dateAdd(today(), -27) && getDate(item) <= today())
      .reduce((max, item) => Math.max(max, Number(item.distance) || 0), 0) / 1000;
    return { firstDate, lastDate, totalRuns: valid.length, totalKm: totalMeters / 1000, totalHours: totalSeconds / 3600,
      longestKm: longestMeters / 1000, weightedHr, activeWeeks: activeWeeks.length, activeWeekAverage,
      recent4Average, preceding4Average, recentLoad, recent7Km, recentLongest, weeks, latest8, valid,
      typeBreakdown: Array.from(valid.reduce((map, item) => {
        const key = runningSubtypeKey(item);
        const row = map.get(key) || { count: 0, meters: 0 };
        row.count += 1;
        row.meters += Number(item.distance) || 0;
        map.set(key, row);
        return map;
      }, new Map()).entries()) };
  }

  function renderHistoryInsights() {
    if (!state.history.length) return;
    const insight = historyInsights(state.history);
    const p = state.athleteProfile;
    const bmi = p.weightKg && p.heightCm ? p.weightKg / Math.pow(p.heightCm / 100, 2) : null;
    const values = [
      ["FIRST RUN", insight.firstDate ? dateLabel(insight.firstDate, { day: "2-digit", month: "short", year: "numeric" }) : "—", "Earliest Garmin record"],
      ["TOTAL RUNS", fmt(insight.totalRuns), "Retrieved running activities"],
      ["LIFETIME DISTANCE", fmt(insight.totalKm, 0) + " km", fmt(insight.totalHours, 0) + " training hours"],
      ["LONGEST RUN", fmt(insight.longestKm, 2) + " km", "Single recorded activity"],
      ["ACTIVE-WEEK AVG", insight.activeWeekAverage == null ? "—" : fmt(insight.activeWeekAverage, 1) + " km", fmt(insight.activeWeeks) + " weeks with running"],
      ["RECENT 4-WEEK AVG", fmt(insight.recent4Average, 1) + " km", "Latest four completed weeks"],
      ["WEIGHTED AVG HR", insight.weightedHr == null ? "—" : fmt(insight.weightedHr) + " bpm", "Weighted by activity duration"],
      ["RECENT TRAINING LOAD", fmt(insight.recentLoad), "Garmin activityTrainingLoad · 28 days"],
      ["LIFETIME AVG PACE", insight.totalKm > 0 && insight.totalHours > 0 ? formatPace(insight.totalHours * 3600 / insight.totalKm) + " /km" : "—", "Timer duration divided by distance"],
      ["TOTAL ASCENT", fmt(valid.reduce((sum, item) => sum + (Number(item.elevationGain) || 0), 0)) + " m", "Recorded elevation gain"]
    ];
    $("#historyAnalytics").innerHTML = values.map((item) =>
      '<div class="history-stat"><span>' + esc(item[0]) + '</span><strong>' + esc(item[1]) + '</strong><small>' + esc(item[2]) + "</small></div>"
    ).join("");
    const meta = state.historyMeta || {};
    $("#historyCoverageLabel").textContent = meta.truncated ? "PARTIAL SCAN" : "HISTORY LOADED";
    $("#historyDataQuality").textContent =
      "Profile: " + p.age + " years · " + (p.sex === "male" ? "male" : p.sex) + " · " + fmt(p.weightKg, 1) +
      " kg · " + fmt(p.heightCm) + " cm" + (bmi ? " · BMI " + fmt(bmi, 1) : "") +
      ". Garmin records: " + fmt(insight.totalRuns) + " runs from " + (insight.firstDate || "unknown") +
      " to " + (insight.lastDate || "unknown") + ". " +
      (meta.truncated ? "At least one year reached the scan page limit; history may be incomplete." :
      "All returned activity pages were read. Wellness windows: " + fmt(meta.wellnessWindows || 0) + " · failed wellness calls: " + fmt(meta.wellnessFailedCalls || 0) + ". Activity and wellness records are cached locally in IndexedDB.");
    renderLthrZones();
    renderRunningCategoryCoverage();
    renderRacePerformance();
    renderPlanPerformanceProjection();
  }

  async function loadGarminRunningZones() {
    if (!isConnected()) return null;
    try {
      const data = await call("garmin_get_heart_rate_zones", { generateDefaults: true }, { force: true });
      const profile = findGarminRunningZoneProfile(data);
      if (profile.method.includes("LACTATE_THRESHOLD") && profile.lthr && $("#useGarminZones").checked) {
        state.athleteProfile.lthr = Math.round(profile.lthr);
        state.athleteProfile.lthrSource = "garmin";
        $("#athleteLthr").value = state.athleteProfile.lthr;
        $("#lthrSourceLabel").textContent = "bpm · read from Garmin running zones";
        writeLocal(ATHLETE_PROFILE_KEY, state.athleteProfile);
      }
      return profile;
    } catch (error) {
      console.warn("[RunLab] Garmin HR zone profile unavailable; using entered LTHR.", error);
      return null;
    }
  }


  async function scanHistoricalWellness(startDate, endDate) {
    const result = { hrv: [], sleep: [], daily: [], weight: [], fitnessAge: null, windows: 0, failedWindows: 0, failedCalls: 0 };
    let cursor = startDate;
    const totalDays = Math.max(1, Math.round((new Date(endDate + "T12:00:00Z") - new Date(startDate + "T12:00:00Z")) / 86400000) + 1);
    let daysDone = 0;
    while (cursor <= endDate) {
      const windowEnd = dateAdd(cursor, Math.min(359, totalDays - daysDone - 1));
      const safeCall = async (name, args) => {
        try { return { status: "fulfilled", value: await call(name, args, { force: true }) }; }
        catch (reason) { return { status: "rejected", reason }; }
      };
      // Keep Garmin requests sequential across endpoints and windows to reduce rate-limit pressure.
      const hrvResult = await safeCall("garmin_get_hrv_history", { startDate: cursor, endDate: windowEnd });
      const sleepResult = await safeCall("garmin_get_sleep_history", { startDate: cursor, endDate: windowEnd, detail: "summary", period: "day" });
      const dailyResult = await safeCall("garmin_get_daily_summaries", { startDate: cursor, endDate: windowEnd, detail: "summary", period: "day" });
      const weightResult = await safeCall("garmin_get_weigh_ins", { startDate: cursor, endDate: windowEnd, period: "day" });
      if (hrvResult.status === "fulfilled") result.hrv.push(...arrayOf(hrvResult.value, ["hrvSummaries", "data"]));
      if (sleepResult.status === "fulfilled") result.sleep.push(...arrayOf(sleepResult.value, ["sleepSummaries", "data"]));
      if (dailyResult.status === "fulfilled") result.daily.push(...arrayOf(dailyResult.value, ["dailySummaries", "data"]));
      if (weightResult.status === "fulfilled") result.weight.push(...arrayOf(weightResult.value, ["weighIns", "data", "entries"]));
      result.failedCalls += [hrvResult, sleepResult, dailyResult, weightResult].filter((item) => item.status === "rejected").length;
      if ([hrvResult, sleepResult, dailyResult, weightResult].every((item) => item.status === "rejected")) result.failedWindows++;
      result.windows++;
      daysDone += Math.min(360, totalDays - daysDone);
      const progress = 62 + daysDone / totalDays * 30;
      setHistoryProgress(progress, "Reading historical wellness · " + result.windows + " window(s)",
        "Activities are loaded. Now reading available HRV, sleep and daily health summaries from " + cursor + " to " + windowEnd + ".");
      cursor = dateAdd(windowEnd, 1);
    }
    const uniqueByDate = (rows) => {
      const map = new Map();
      rows.forEach((row) => {
        const date = getDate(row);
        if (date) map.set(date, row);
      });
      return Array.from(map.values()).sort((a, b) => getDate(a).localeCompare(getDate(b)));
    };
    result.hrv = uniqueByDate(result.hrv);
    result.sleep = uniqueByDate(result.sleep);
    result.daily = uniqueByDate(result.daily);
    result.weight = uniqueByDate(result.weight);
    try {
      result.fitnessAge = await call("garmin_get_fitness_age", { date: endDate, fullHistoryScan: true }, { force: true });
    } catch (error) {
      result.failedCalls++;
      console.warn("[RunLab] Garmin Fitness Age history unavailable:", error);
    }
    return result;
  }

  function wellnessSummary() {
    const now = today();
    const in7 = (row) => getDate(row) >= dateAdd(now, -6) && getDate(row) <= now;
    const in28 = (row) => getDate(row) >= dateAdd(now, -27) && getDate(row) <= now;
    const hrv7 = state.wellness.hrv.filter(in7);
    const sleep7 = state.wellness.sleep.filter(in7);
    const daily7 = state.wellness.daily.filter(in7);
    const daily28 = state.wellness.daily.filter(in28);
    const latest = (rows) => rows.slice().sort((a, b) => getDate(b).localeCompare(getDate(a)))[0] || null;
    const latestHrv = latest(state.wellness.hrv);
    const latestSleep = latest(state.wellness.sleep);
    const latestDaily = latest(state.wellness.daily);
    const avg = (items) => items.length ? items.reduce((sum, value) => sum + value, 0) / items.length : null;
    const hrvValues = hrv7.map((row) => num(row.lastNightAvg) ?? num(row.lastNightAverage) ?? num(row.overnightAverage) ?? num(row.hrvValue)).filter((v) => v !== null);
    const sleepValues = sleep7.map((row) => num(row.sleepTimeSeconds)).filter((v) => v !== null).map((v) => v / 3600);
    const rhrValues = daily7.map((row) => num(row.restingHeartRate)).filter((v) => v !== null);
    const priorRhrValues = state.wellness.daily.filter((row) => getDate(row) >= dateAdd(now, -27) && getDate(row) < dateAdd(now, -6))
      .map((row) => num(row.restingHeartRate)).filter((v) => v !== null);
    const stressValues = daily7.map((row) => num(row.avgStress)).filter((v) => v !== null);
    const bodyBatteryValues = daily7.map((row) => num(row.bodyBatteryMax)).filter((v) => v !== null);
    return {
      latestHrv: latestHrv ? parseHrv(latestHrv) : null,
      latestSleep: latestSleep ? parseSleep(latestSleep) : null,
      latestDaily,
      latestWeight: state.wellness.weight.slice().sort((a, b) => getDate(b).localeCompare(getDate(a)))[0] || null,
      fitnessAge: state.wellness.fitnessAge,
      hrv7Average: avg(hrvValues),
      sleep7Average: avg(sleepValues),
      rhr7Average: avg(rhrValues),
      rhrPriorAverage: avg(priorRhrValues),
      stress7Average: avg(stressValues),
      bodyBattery7MaxAverage: avg(bodyBatteryValues),
      counts: { hrv: state.wellness.hrv.length, sleep: state.wellness.sleep.length, daily: state.wellness.daily.length, weight: state.wellness.weight.length }
    };
  }

  function renderWellnessHistory() {
    const target = $("#historyWellnessAnalytics");
    if (!target) return;
    const summary = wellnessSummary();
    const hrv = summary.latestHrv;
    const sleep = summary.latestSleep;
    const daily = summary.latestDaily || {};
    const items = [
      ["LATEST HRV", hrv && hrv.avg != null ? fmt(hrv.avg) + " ms" : "—", hrv && hrv.status ? String(hrv.status).replace(/_/g, " ") : "No HRV value"],
      ["7-DAY AVG SLEEP", summary.sleep7Average == null ? "—" : fmt(summary.sleep7Average, 1) + " h", fmt(summary.counts.sleep) + " lifetime sleep records"],
      ["7-DAY AVG RESTING HR", summary.rhr7Average == null ? "—" : fmt(summary.rhr7Average, 0) + " bpm", summary.rhrPriorAverage == null ? "No historical comparison" : "Prior period " + fmt(summary.rhrPriorAverage, 0) + " bpm"],
      ["7-DAY AVG STRESS", summary.stress7Average == null ? "—" : fmt(summary.stress7Average), "Garmin 0–100 scale"],
      ["BODY BATTERY MAX", num(daily.bodyBatteryMax) == null ? "—" : fmt(daily.bodyBatteryMax), "Latest daily summary"],
      ["SLEEP SCORE", sleep && sleep.score != null ? fmt(sleep.score) : "—", sleep && sleep.qualifier ? String(sleep.qualifier).replace(/_/g, " ") : "Latest available record"],
      ["LATEST WEIGHT", summary.latestWeight && num(summary.latestWeight.weight) != null ? fmt(summary.latestWeight.weight, 1) + " kg" : "—", summary.latestWeight ? "Garmin weigh-in · " + getDate(summary.latestWeight) : "No weigh-in returned"],
      ["BODY FAT", summary.latestWeight && num(summary.latestWeight.bodyFat) != null ? fmt(summary.latestWeight.bodyFat, 1) + "%" : "—", "Latest available weigh-in"],
      ["BMI", summary.latestWeight && num(summary.latestWeight.bmi) != null ? fmt(summary.latestWeight.bmi, 1) : "—", "Garmin-reported BMI"],
      ["FITNESS AGE", num(recursive(summary.fitnessAge, ["fitnessAge", "currentFitnessAge", "fitnessAgeValue"], 0)) == null ? "—" : fmt(recursive(summary.fitnessAge, ["fitnessAge", "currentFitnessAge", "fitnessAgeValue"], 0), 1) + " yrs", "Garmin Fitness Age"],
      ["BODY WATER", summary.latestWeight && num(summary.latestWeight.bodyWater) != null ? fmt(summary.latestWeight.bodyWater, 1) + "%" : "—", "Latest available weigh-in"]
    ];
    target.innerHTML = items.map((item) =>
      '<div class="history-stat"><span>' + esc(item[0]) + '</span><strong>' + esc(item[1]) + '</strong><small>' + esc(item[2]) + "</small></div>"
    ).join("");
  }

  async function scanFullGarminHistory() {
    if (state.historyScanning) return;
    if (!isConnected()) {
      setHistoryStatus("Connect Garmin first. Historical scans require an active Garmin OAuth session.", "error");
      return;
    }

    state.historyScanning = true;
    $("#analyzeHistoryBtn").disabled = true;
    $("#generateTrainingPlanButton").disabled = true;
    $("#exportHistoryBtn").disabled = true;
    $("#historyProgressWrap").hidden = false;

    const running = new Map();
    const other = new Map();
    let truncated = false;
    const failedCategories = [];

    try {
      setHistoryProgress(0, "Finding the earliest Garmin activities…",
        "Checking the earliest records in both Running and Other categories.");

      let seedRunningData = null;
      let seedOtherData = null;
      try {
        seedRunningData = await call("garmin_search_activities", {
          startDate: "2000-01-01", endDate: today(), activityType: "running",
          start: 0, limit: 100, sortOrder: "asc", detail: "summary"
        }, { force: true });
      } catch (seedError) {
        failedCategories.push("Running seed: " + seedError.message);
      }
      try {
        seedOtherData = await call("garmin_search_activities", {
          startDate: "2000-01-01", endDate: today(), activityType: "other",
          start: 0, limit: 100, sortOrder: "asc", detail: "summary"
        }, { force: true });
      } catch (seedError) {
        failedCategories.push("Other seed: " + seedError.message);
      }

      const seedRunning = normalizeActivities(seedRunningData)
        .map(compactHistoryActivity).filter((item) => getDate(item));
      const seedOther = normalizeActivities(seedOtherData)
        .map(compactHistoryActivity).filter((item) => getDate(item));
      if (!seedRunning.length && !seedOther.length) {
        throw new Error("Garmin returned no Running or Other activities from 2000 to today.");
      }

      seedRunning.forEach((item) => running.set(historyKey(item), item));
      seedOther.forEach((item) => other.set(historyKey(item), item));

      const firstDate = [...seedRunning, ...seedOther].map(getDate).sort()[0];
      const firstYear = Number(firstDate.slice(0, 4));
      const currentYear = Number(today().slice(0, 4));
      const years = Math.max(1, currentYear - firstYear + 1);
      let pagesDone = 0;
      let runningPages = 0;
      let otherPages = 0;

      for (let year = firstYear; year <= currentYear; year++) {
        for (const category of ["running", "other"]) {
          const target = category === "running" ? running : other;
          let page = 0;
          try {
            while (page < 100) {
              const result = await call("garmin_search_activities", {
                startDate: year + "-01-01", endDate: year + "-12-31",
                activityType: category,
                start: page * 100, limit: 100, sortOrder: "desc", detail: "summary"
              }, { force: true });
              const rows = normalizeActivities(result).map(compactHistoryActivity)
                .filter((item) => getDate(item));
              rows.forEach((item) => target.set(historyKey(item), item));
              pagesDone++;
              if (category === "running") runningPages++;
              else otherPages++;

              const progress = ((year - firstYear) + (category === "other" ? .8 : .35) +
                Math.min(.15, (page + 1) / 100 * .15)) / years * 55;
              setHistoryProgress(progress, "Scanning " + year + " · " +
                (category === "running" ? "Running" : "Other / Track Me") + " · page " + (page + 1),
                "Retrieved " + fmt(running.size) + " Running activities and " +
                fmt(other.size) + " unclassified Other activities. Reading all available pages.");

              if (rows.length < 100) break;
              page++;
            }
            if (page >= 100) {
              truncated = true;
              failedCategories.push(year + " " + category + " page cap");
            }
          } catch (categoryError) {
            truncated = true;
            failedCategories.push(year + " " + category + ": " + categoryError.message);
            setHistoryProgress(((year - firstYear + 1) / years) * 55,
              "Some " + category + " records unavailable · " + year,
              "Garmin returned an error for " + year + " " + category +
              "; continuing with remaining categories and years. " + categoryError.message);
          }
        }
      }

      const runningRows = Array.from(running.values())
        .sort((a, b) => getDate(a).localeCompare(getDate(b)));
      const otherRows = Array.from(other.values())
        .sort((a, b) => getDate(a).localeCompare(getDate(b)));

      state.runningActivities = runningRows;
      state.otherCandidates = otherRows;
      rebuildCombinedRunningHistory();

      const wellnessStart = runningRows.length ? getDate(runningRows[0]) : firstDate;
      setHistoryProgress(58, "Activity history loaded · " + fmt(state.history.length) + " running",
        "Loaded " + fmt(runningRows.length) + " Garmin Running activities and " +
        fmt(otherRows.length) + " Other candidates. Reading historical recovery and wellness.");
      state.wellness = await scanHistoricalWellness(wellnessStart, today());

      const subtypeCounts = {};
      runningRows.forEach((item) => {
        const key = String(item.activitySubType || item.subActivityType || item.activityType || "running");
        subtypeCounts[key] = (subtypeCounts[key] || 0) + 1;
      });

      const meta = {
        firstDate: state.history.length ? getDate(state.history[0]) : firstDate,
        lastDate: state.history.length ? getDate(state.history[state.history.length - 1]) : today(),
        runningFirstDate: runningRows.length ? getDate(runningRows[0]) : null,
        runningLastDate: runningRows.length ? getDate(runningRows[runningRows.length - 1]) : null,
        scannedAt: new Date().toISOString(),
        yearFrom: firstYear,
        yearTo: currentYear,
        yearsScanned: years,
        pages: pagesDone,
        runningPages,
        otherPages,
        failedCategories,
        truncated,
        totalRecords: runningRows.length,
        otherCandidateCount: otherRows.length,
        subtypeCounts,
        manualRunningCount: state.history.filter((item) => item._runlabManualRunning).length,
        confirmedRunningCount: state.history.length
      };

      meta.wellnessWindows = state.wellness.windows;
      meta.wellnessFailedWindows = state.wellness.failedWindows;
      meta.wellnessFailedCalls = state.wellness.failedCalls;

      const storage = await saveHistoryCache(runningRows, meta, state.wellness, otherRows);
      state.historyMeta = Object.assign({}, meta, { storage });

      await loadGarminRunningZones();
      syncAthleteProfileFromForm();
      renderHistoryInsights();
      renderWellnessHistory();
      renderRunningCategoryCoverage();

      $("#generateTrainingPlanButton").disabled = !state.history.length;
      $("#exportHistoryBtn").disabled = !(state.history.length || state.otherCandidates.length);

      setHistoryProgress(100, truncated ? "History scan completed with gaps" : "Running history analyzed",
        "Loaded " + fmt(runningRows.length) + " Garmin Running activities, including all returned running subtypes, plus " +
        fmt(otherRows.length) + " unclassified Other candidates. " +
        (state.manualRunningKeys.length ? fmt(state.history.filter((item) => item._runlabManualRunning).length) + " Other activities manually added as running. " : "") +
        "Saved in " + storage + ". " +
        (truncated ? "Some categories/years reached the page limit or could not be read: " + failedCategories.join("; ") :
        "All returned Running and Other pages were read. Review Other / Track Me candidates below to include any trail runs Garmin stored without a Running category."));

      notify("Garmin history analyzed: " + fmt(runningRows.length) +
        " Running activities and " + fmt(otherRows.length) + " Other candidates.", "success");
    } catch (error) {
      setHistoryStatus("History analysis failed: " + error.message, "error");
      notify("Could not analyze Garmin history: " + error.message, "error");
    } finally {
      state.historyScanning = false;
      $("#analyzeHistoryBtn").disabled = false;
      $("#generateTrainingPlanButton").disabled = !state.history.length;
      $("#exportHistoryBtn").disabled = !(state.history.length || state.otherCandidates.length);
    }
  }

  function exportGarminHistory() {
    if (!state.history.length) return;
    const payload = {
      exportedAt: new Date().toISOString(),
      source: "Garmin Connect Personal API",
      profile: state.athleteProfile,
      meta: state.historyMeta,
      wellness: state.wellness,
      activities: state.history,
      officialRunningActivities: state.runningActivities,
      otherCandidates: state.otherCandidates,
      manuallyClassifiedRunningKeys: state.manualRunningKeys
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = "runlab-garmin-running-history.json";
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
    notify("Garmin running history exported.", "success");
  }

  function median(values) {
    const sorted = values.filter(Number.isFinite).slice().sort((a, b) => a - b);
    if (!sorted.length) return null;
    const middle = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
  }

  function weeklyTrainingBaseline(rows) {
    const weeks = recentCompleteWeekVolumes(rows, 8);
    const last4 = weeks.slice(-4);
    const avg = (items) => items.length ? items.reduce((sum, item) => sum + item.distanceKm, 0) / items.length : 0;
    const recentAvg = avg(last4);
    const activeWeeks = weeks.filter((week) => week.distanceKm > 0);
    const activeMedian = median(activeWeeks.map((week) => week.distanceKm));
    const recentLongest = rows.filter((item) => getDate(item) >= dateAdd(today(), -27) && getDate(item) <= today())
      .reduce((max, item) => Math.max(max, Number(item.distance) || 0), 0) / 1000;
    const recent7 = rows.filter((item) => getDate(item) >= dateAdd(today(), -6) && getDate(item) <= today())
      .reduce((sum, item) => sum + (Number(item.distance) || 0), 0) / 1000;
    const history = historyInsights(rows);
    let base = recentAvg;
    let confidence = "good";
    let warning = "";
    if (recentAvg <= 0) {
      base = Math.min(20, Math.max(8, (activeMedian || history.activeWeekAverage || 16) * 0.5));
      confidence = "low";
      warning = "No running was found in the latest four completed weeks. The block starts conservatively; assess your readiness before the first session.";
    } else if (activeWeeks.length < 3) {
      confidence = "limited";
      warning = "Fewer than three of the latest eight weeks contain running. Starting volume is deliberately conservative.";
      base = Math.min(recentAvg, activeMedian || recentAvg);
    }
    if (recent7 > base * 1.4 && base > 0) {
      base *= .88;
      warning = (warning ? warning + " " : "") + "The last seven days are above the completed-week baseline, so the first generated week is reduced.";
    }
    return { weeks, recentAvg, recentLongest, recent7, baseKm: Math.max(6, base), confidence, warning, history };
  }

  function roundKm(value) { return Math.max(0, Math.round(value * 2) / 2); }

  function qualityWorkout(goal, weekNumber, phase, zones, goalPaceSeconds) {
    const z2 = zones.find((z) => z.key === "Z2");
    const z3 = zones.find((z) => z.key === "Z3");
    const z4 = zones.find((z) => z.key === "Z4");
    const z5 = zones.find((z) => z.key === "Z5a");
    const hr = (zone) => zone ? zone.range : "controlled effort";
    if (phase === "recovery") return { type: "Easy aerobic", detail: "30–45 min relaxed running. No hard repetitions; finish fresh.", target: "Z1–Z2 · " + hr(z2) };
    if (goal === "5k") return weekNumber % 3 === 0
      ? { type: "Intervals", detail: "Warm up 15 min, then 8 × 400 m at controlled 5K effort with 200 m easy jog; cool down 10–15 min. HR lags on short reps, so use repeatable effort and do not chase the watch.", target: "Mostly Z4–Z5 · " + hr(z4) + " / " + hr(z5) }
      : { type: "Intervals", detail: "Warm up 15 min, then 5–6 × 800 m at controlled 5K–10K effort with 2–3 min easy jog; cool down 10 min.", target: "Z4 · " + hr(z4) + "; HR is a guide after the first minutes" };
    if (goal === "10k") return { type: "Threshold intervals", detail: "Warm up 15 min, then 4–5 × 1 km at strong but even 10K/threshold effort with 2 min easy jog; cool down 10–15 min.", target: "Z4 · " + hr(z4) };
    if (goal === "half") return { type: "Tempo", detail: "Warm up 15 min, then 3 × 10 min comfortably hard with 3 min easy jog; cool down 10 min.", target: "Upper Z3–low Z4 · " + hr(z3) + " to " + hr(z4) };
    if (goal === "marathon") return {
      type: "Marathon steady",
      detail: "Warm up 15 min, then 2 × 15 min at controlled marathon effort with 5 min easy jog; cool down 10 min. " +
        (goalPaceSeconds ? "Use " + formatPace(goalPaceSeconds) + " min/km as the race-pace reference, but keep effort controlled and do not force pace on tired or hot days. " : "") +
        "Do not turn this into a threshold test.",
      target: "Z2–Z3 · " + hr(z2) + " to " + hr(z3) +
        (goalPaceSeconds ? " · race pace reference " + formatPace(goalPaceSeconds) + "/km" : "")
    };
    if (goal === "ultra") return { type: "Hill endurance", detail: "Warm up 15 min, then 6 × 3 min uphill at strong aerobic effort; jog or hike down fully. Keep form relaxed and finish with a cool down.", target: "Z3 · " + hr(z3) };
    if (weekNumber === 1) return { type: "Easy + strides", detail: "Easy aerobic run, then 6 × 20 sec relaxed strides with full walking/jog recovery. Strides are smooth, not sprinting.", target: "Easy Z1–Z2 · " + hr(z2) };
    if (weekNumber % 3 === 0) return { type: "Tempo", detail: "Warm up 15 min, then 3 × 8 min steady tempo with 3 min easy jog; cool down 10 min.", target: "Z3 · " + hr(z3) };
    return { type: "Aerobic fartlek", detail: "Warm up 12–15 min, then 6 × 2 min at upper-aerobic effort with 2 min easy jog; cool down 10 min.", target: "Z3 · " + hr(z3) };
  }

  function programPhase(weekNumber, totalWeeks, hasRace) {
    if (hasRace && weekNumber >= totalWeeks - 1) return "taper";
    if (weekNumber % 4 === 0) return "recovery";
    if (weekNumber <= Math.max(2, Math.ceil(totalWeeks * .25))) return "base";
    if (weekNumber <= Math.ceil(totalWeeks * .7)) return "build";
    return hasRace ? "specific" : "consolidation";
  }

  function calendarDayDifference(startDate, endDate) {
    const toUtcDay = (value) => {
      const parts = String(value || "").split("-").map(Number);
      if (parts.length !== 3 || parts.some((part) => !Number.isFinite(part))) return NaN;
      return Date.UTC(parts[0], parts[1] - 1, parts[2]);
    };
    return Math.round((toUtcDay(endDate) - toUtcDay(startDate)) / 86400000);
  }

  function updateProgramDurationPreview() {
    const target = $("#planDurationAuto");
    if (!target) return;
    const raceDate = $("#planRaceDate").value || (state.race && state.race.date) || "";
    if (!raceDate) {
      target.textContent = "8 weeks · General development block";
      target.classList.remove("invalid");
      return;
    }
    const daysRemaining = calendarDayDifference(today(), raceDate);
    if (!Number.isFinite(daysRemaining) || daysRemaining < 1) {
      target.textContent = daysRemaining === 0 ? "Race day is today · no future training block" : "Choose a future race date";
      target.classList.add("invalid");
      return;
    }
    const startDate = dateAdd(today(), 1);
    const firstWeek = mondayOf(startDate);
    const calendarWeeks = Math.floor(calendarDayDifference(firstWeek, raceDate) / 7) + 1;
    const wholeWeeks = Math.floor(daysRemaining / 7);
    const extraDays = daysRemaining % 7;
    const duration = wholeWeeks ? wholeWeeks + " weeks" + (extraDays ? " + " + extraDays + " days" : "") :
      daysRemaining + " days";
    target.textContent = duration + " · " + daysRemaining + " days to race";
    target.classList.remove("invalid");
    target.setAttribute("title", "Starts " + startDate + " · " + calendarWeeks +
      " calendar weeks, including partial first and final weeks · race day " + raceDate);
  }

  function generateWeeklyProgram(event) {
    if (event) event.preventDefault();
    if (!state.history.length) {
      setHistoryStatus("Analyze your Garmin running history before generating a personalized plan.", "error");
      return;
    }
    const profile = syncAthleteProfileFromForm();
    const lthr = Number(profile.lthr);
    if (!Number.isFinite(lthr) || lthr < 100 || lthr > 220) {
      setHistoryStatus("Enter a valid running LTHR between 100 and 220 bpm.", "error");
      return;
    }

    const createdDate = today();
    const daysPerWeek = Number($("#runDaysPerWeek").value) || 5;
    const goal = $("#planGoal").value;
    const includeStrength = $("#includeStrength").checked;
    const raceDate = $("#planRaceDate").value || (state.race && state.race.date) || "";
    const targetTimeText = $("#planTargetTime").value.trim() || (state.race && state.race.target) || "";
    if (targetTimeText && !parseTime(targetTimeText)) {
      setHistoryStatus("Enter target finish time in HH:MM:SS (for example 04:00:00).", "error");
      return;
    }
    const objectiveDistance = goalDistanceMeters(goal, state.race && state.race.distance);
    if (targetTimeText || raceDate) {
      state.race = Object.assign({}, state.race || {}, {
        date: raceDate || (state.race && state.race.date) || "",
        distance: objectiveDistance || (state.race && state.race.distance) || 42195,
        target: targetTimeText
      });
      writeLocal("runlab_race_goal_v1", state.race);
      $("#raceDate").value = state.race.date || "";
      $("#raceDistance").value = String(state.race.distance);
      $("#raceTarget").value = state.race.target || "";
    }
    const targetSeconds = parseTime(targetTimeText);
    const targetDistance = objectiveDistance || Number((state.race && state.race.distance) || 0);
    const targetPaceSeconds = targetSeconds && targetDistance ? targetSeconds / (targetDistance / 1000) : null;
    const fallbackWeeks = 8;
    const planStartDate = raceDate ? dateAdd(createdDate, 1) : dateAdd(mondayOf(createdDate), 7);
    const firstWeekMonday = mondayOf(planStartDate);
    let weeks = fallbackWeeks;
    let daysUntilRace = null;

    if (raceDate) {
      daysUntilRace = calendarDayDifference(createdDate, raceDate);
      if (!Number.isFinite(daysUntilRace) || daysUntilRace < 1) {
        setHistoryStatus("Race date must be at least tomorrow. Choose a future event date.", "error");
        return;
      }
      weeks = Math.floor(calendarDayDifference(firstWeekMonday, raceDate) / 7) + 1;
      if (weeks < 1) {
        setHistoryStatus("Could not calculate a valid training period for this race date.", "error");
        return;
      }
    }

    const baseline = weeklyTrainingBaseline(state.history);
    const zones = lthrZones(lthr);
    const recovery = wellnessSummary();
    const hrvStatus = String(recovery.latestHrv && recovery.latestHrv.status || "").toUpperCase();
    const recoveryCautions = [];
    if (/(UNBALANCED|LOW|POOR)/.test(hrvStatus)) recoveryCautions.push("Latest HRV status is " + hrvStatus + ".");
    if (recovery.sleep7Average != null && recovery.sleep7Average < 6.5) recoveryCautions.push("Seven-day average sleep is " + fmt(recovery.sleep7Average, 1) + " hours.");
    if (recovery.rhr7Average != null && recovery.rhrPriorAverage != null && recovery.rhr7Average >= recovery.rhrPriorAverage + 5) {
      recoveryCautions.push("Seven-day resting HR is " + fmt(recovery.rhr7Average) + " bpm, above the preceding period.");
    }
    if (recoveryCautions.length >= 2) {
      baseline.baseKm *= .9;
      baseline.warning = (baseline.warning ? baseline.warning + " " : "") +
        "Recent recovery records add caution: " + recoveryCautions.join(" ");
    }

    const oldGenerated = state.plan.filter((item) => item.generated === "history-lthr");
    if (oldGenerated.length && !window.confirm("Replace your existing Garmin-history generated plan? Manually added sessions will be kept.")) return;

    const runDays = { 3: [2, 4, 7], 4: [2, 4, 6, 7], 5: [2, 3, 4, 6, 7], 6: [1, 2, 3, 4, 6, 7] }[daysPerWeek];
    const shares = { 3: [.27, .35, .38], 4: [.20, .20, .28, .32], 5: [.18, .20, .14, .18, .30], 6: [.14, .17, .15, .14, .12, .28] }[daysPerWeek];
    const longRunCeiling = Math.max(baseline.recentLongest, baseline.baseKm * .28) * 1.08;
    const planId = "lthr-" + Date.now();
    const generated = [];

    for (let index = 0; index < weeks; index++) {
      const weekNumber = index + 1;
      const phase = programPhase(weekNumber, weeks, !!raceDate);
      let factor = 1 + Math.min(.12, index * .025);
      if (phase === "recovery") factor *= .84;
      if (phase === "taper") factor *= weekNumber === weeks ? .62 : .78;

      const weekStart = dateAdd(firstWeekMonday, index * 7);
      const weekEnd = dateAdd(weekStart, 6);
      const activeStart = planStartDate > weekStart ? planStartDate : weekStart;
      const activeEnd = raceDate && raceDate < weekEnd ? raceDate : weekEnd;
      const activeDays = Math.max(0, calendarDayDifference(activeStart, activeEnd) + 1);
      if (activeDays <= 0) continue;
      const weekFraction = Math.min(1, activeDays / 7);
      const targetKm = baseline.baseKm * factor * weekFraction;
      const isRaceWeek = !!raceDate && raceDate >= weekStart && raceDate <= weekEnd;
      const workout = qualityWorkout(goal, weekNumber, phase, zones, targetPaceSeconds);
      if (targetPaceSeconds && !String(workout.target || "").includes("race pace reference")) {
        workout.detail += " Race-goal benchmark: " + formatPace(targetPaceSeconds) +
          " min/km on goal-pace portions only; keep the prescribed LTHR and effort limits first.";
        workout.target += " · race pace reference " + formatPace(targetPaceSeconds) + "/km";
      }
      const raceTuneUp = {
        type: "Race tune-up",
        detail: "Short controlled session: 15 min easy, 3 × 3 min at planned race effort" +
          (targetPaceSeconds ? " near " + formatPace(targetPaceSeconds) + " min/km" : "") +
          " with 2 min easy jog, then cool down. Keep the full session comfortable; skip it if fatigue is elevated.",
        target: "Z2–Z3 · " + zones.find((z) => z.key === "Z2").range + " to " + zones.find((z) => z.key === "Z3").range +
          (targetPaceSeconds ? " · race pace reference " + formatPace(targetPaceSeconds) + "/km" : "")
      };

      const availableRuns = runDays.map((day, originalIndex) => ({
        day,
        originalIndex,
        date: dateAdd(weekStart, day - 1)
      })).filter((item) =>
        item.date >= planStartDate && (!raceDate || item.date < raceDate)
      );
      const shareTotal = availableRuns.reduce((sum, item) => sum + shares[item.originalIndex], 0);
      const qualityIndex = availableRuns.length >= 3 ?
        Math.min(daysPerWeek >= 6 ? 2 : 1, availableRuns.length - 2) : -1;

      availableRuns.forEach((session, runIndex) => {
        const { day, originalIndex, date } = session;
        let share = shareTotal > 0 ? shares[originalIndex] / shareTotal : 0;
        let type = "Easy aerobic";
        let detail = "Conversational aerobic running. Keep the effort relaxed and finish with reserve.";
        let target = "Z1–Z2 · up to " + zones.find((z) => z.key === "Z2").high + " bpm";

        if (isRaceWeek && runIndex === availableRuns.length - 1) {
          type = "Pre-race shakeout";
          detail = "Short 20–30 min relaxed run. Optional 4 × 15 sec smooth strides with full recovery. Finish fresh; skip if tired.";
          target = "Z1–Z2 · " + zones.find((z) => z.key === "Z2").range;
          share = Math.min(share, .08);
        } else if (!isRaceWeek && runIndex === availableRuns.length - 1) {
          type = "Long run";
          detail = goal === "ultra"
            ? "Long aerobic trail/endurance run. Practise hiking steep climbs, controlled descents and familiar fueling; do not race the training run."
            : "Continuous easy long run. Keep the first half deliberately relaxed; practise fueling only when duration warrants it.";
          target = "Z1–Z2 · " + zones.find((z) => z.key === "Z2").range + " (cap near Z2)";
          share = Math.min(share, longRunCeiling / Math.max(1, targetKm));
        } else if (runIndex === qualityIndex) {
          if (phase === "taper") {
            type = raceTuneUp.type;
            detail = raceTuneUp.detail;
            target = raceTuneUp.target;
          } else if (weekNumber === 1 && recoveryCautions.length >= 2) {
            type = "Easy aerobic";
            detail = "The first quality workout has been replaced by easy running because the available recovery history has multiple caution signals. Reassess before reintroducing intensity.";
            target = "Z1–Z2 · " + zones.find((z) => z.key === "Z2").range;
          } else {
            type = workout.type;
            detail = workout.detail;
            target = workout.target;
          }
        } else if (runIndex === 0) {
          type = "Easy run";
          detail = "Easy aerobic run. Add 4–6 × 20 sec relaxed strides only if legs feel normal; full easy recovery between strides.";
          target = "Z1–Z2 · " + zones.find((z) => z.key === "Z2").range;
        } else if (runIndex === availableRuns.length - 2) {
          type = "Recovery run";
          detail = "Very easy running before the long run or race. Keep it short and relaxed; skip strides and any fast finish.";
          target = "Z1 · up to " + zones.find((z) => z.key === "Z1").high + " bpm";
        } else {
          type = "Recovery run";
          detail = "Very easy recovery run; shorten it if warm-up feels unusually heavy.";
          target = "Z1 · up to " + zones.find((z) => z.key === "Z1").high + " bpm";
        }

        if (phase === "recovery" && runIndex === qualityIndex) {
          type = "Easy aerobic";
          detail = "Recovery week: 30–45 min relaxed running. Skip hard repetitions and keep the next day fresh.";
          target = "Z1–Z2 · " + zones.find((z) => z.key === "Z2").range;
        }

        const distance = roundKm(targetKm * share);
        generated.push({
          id: planId + "-w" + weekNumber + "-d" + day,
          planId, weekNumber, phase, generated: "history-lthr",
          date, type, distance, duration: null, targetHr: target,
          notes: "W" + weekNumber + " · " + phase.toUpperCase() + " · " + fmt(distance, 1) +
            " km. " + detail + " HR guide: " + target + ".",
          workoutDetail: detail, done: false
        });
      });

      if (includeStrength && phase !== "taper") {
        const strengthDays = daysPerWeek === 6 ? [5] : [1, 5];
        strengthDays.forEach((day) => {
          const strengthDate = dateAdd(weekStart, day - 1);
          if (strengthDate < planStartDate || (raceDate && strengthDate >= raceDate)) return;
          generated.push({
            id: planId + "-w" + weekNumber + "-strength-" + day,
            planId, weekNumber, phase, generated: "history-lthr",
            date: strengthDate, type: "Strength",
            distance: null, duration: 30, targetHr: "No running HR target",
            notes: "W" + weekNumber + " · 30 min strength. Single-leg stability, glutes/hips, calves, hamstrings, trunk and controlled mobility. Leave 2–3 reps in reserve; avoid maximal lifting.",
            workoutDetail: "Strength maintenance for runners", done: false
          });
        });
      }

      if (raceDate && raceDate >= weekStart && raceDate <= weekEnd) {
        const raceDistance = state.race && Number(state.race.distance) > 0
          ? Number(state.race.distance)
          : ({ "5k": 5000, "10k": 10000, "half": 21097.5, "marathon": 42195, "ultra": 50000 }[goal] || null);
        generated.push({
          id: planId + "-w" + weekNumber + "-race",
          planId, weekNumber, phase, generated: "history-lthr",
          date: raceDate, type: "Race day",
          distance: raceDistance ? raceDistance / 1000 : null, duration: null,
          targetHr: "Race-specific effort · pace and RPE guide; avoid chasing HR early",
          notes: "Race week. Prioritise sleep, familiar fueling, warm-up and controlled early pacing. " +
            (targetTimeText ? "Target finish: " + targetTimeText + (targetPaceSeconds ? " · average target pace " + formatPace(targetPaceSeconds) + " min/km. " : ". ") : "") +
            "Event: " + (state.race && state.race.name ? state.race.name : goal) + ".",
          workoutDetail: "Event day", done: false
        });
      }
    }

    state.plan = state.plan.filter((item) => item.generated !== "history-lthr")
      .concat(generated).sort((a, b) => a.date.localeCompare(b.date));
    writeLocal("runlab_training_plan_v1", state.plan);
    state.selectedPlanWeek = firstWeekMonday;
    renderTrainingPlan();

    const summary = $("#generatedProgramSummary");
    const totalKm = generated.filter((item) => item.distance).reduce((sum, item) => sum + item.distance, 0);
    const runCount = generated.filter((item) => item.distance).length;
    const strengthCount = generated.filter((item) => item.type === "Strength").length;
    const durationLabel = raceDate ?
      (Math.floor(daysUntilRace / 7) + " weeks" + (daysUntilRace % 7 ? " + " + (daysUntilRace % 7) + " days" : "") +
        " · " + daysUntilRace + " days from creation to race") :
      fallbackWeeks + " weeks · no race date";
    summary.hidden = false;
    summary.innerHTML =
      '<div class="panel-heading"><div><p class="eyebrow">PROGRAM GENERATED</p><h2>' + weeks + ' calendar-week' +
      (weeks === 1 ? "" : "s") + ' · ' + esc($("#planGoal").selectedOptions[0].textContent) +
      '</h2><p class="panel-subtitle">Created ' + esc(dateLabel(createdDate, { day: "2-digit", month: "short", year: "numeric" })) +
      ' · Starts ' + esc(dateLabel(planStartDate, { day: "2-digit", month: "short", year: "numeric" })) +
      (raceDate ? ' · Race ' + esc(dateLabel(raceDate, { day: "2-digit", month: "short", year: "numeric" })) : "") +
      ' · ' + daysPerWeek + ' run days/week · LTHR ' + lthr + ' bpm</p></div><span class="section-meta">' +
      esc(baseline.confidence.toUpperCase()) + " HISTORY CONFIDENCE</span></div>" +
      '<div class="program-summary-grid"><div class="program-summary-item"><span>PROGRAM DURATION</span><strong>' +
      esc(durationLabel) + '</strong></div><div class="program-summary-item"><span>TARGET FINISH</span><strong>' +
      (targetTimeText ? esc(targetTimeText) : "Not set") + '</strong></div><div class="program-summary-item"><span>TARGET PACE</span><strong>' +
      (targetPaceSeconds ? formatPace(targetPaceSeconds) + " /km" : "—") + '</strong></div><div class="program-summary-item"><span>BASE WEEKLY VOLUME</span><strong>' +
      fmt(baseline.baseKm, 1) + ' km</strong></div><div class="program-summary-item"><span>RUN SESSIONS</span><strong>' +
      runCount + '</strong></div><div class="program-summary-item"><span>TOTAL RUN VOLUME</span><strong>' +
      fmt(totalKm, 1) + ' km</strong></div><div class="program-summary-item"><span>STRENGTH SESSIONS</span><strong>' +
      strengthCount + '</strong></div><div class="program-summary-item"><span>RACE DAY</span><strong>' +
      (raceDate ? esc(dateLabel(raceDate, { day: "2-digit", month: "short" })) : "Not set") + '</strong></div></div>' +
      '<p class="fine-print">' + esc(baseline.warning || "Volume progression is anchored to your latest four completed Garmin weeks, with regular recovery weeks. Reassess after this block.") + '</p>' +
      (recoveryCautions.length ? '<p class="fine-print">Historical recovery caution: ' + esc(recoveryCautions.join(" ")) + '</p>' :
      '<p class="fine-print">Historical recovery data: ' + fmt(recovery.counts.hrv) + ' HRV days · ' + fmt(recovery.counts.sleep) +
      ' sleep nights · ' + fmt(recovery.counts.daily) + ' daily summaries. No extra recovery warning was triggered by the simple rules.</p>');

    updateProgramDurationPreview();
    setHistoryStatus("Program generated from " + fmt(state.history.length) +
      " historical Garmin runs. " + durationLabel + ". The calendar ends on race day and is saved locally.", "success");
    notify("Your personalized training program has been generated through race day.", "success");
  }

  async function loadStoredHistoryOnStartup() {
    try {
      const loaded = await loadHistoryCache();
      populateAthleteProfile();
      if (!loaded) setHistoryStatus("No local Garmin history cache found. Connect Garmin and analyze full history to begin.");
    } catch (error) {
      console.warn("[RunLab] Could not load locally cached Garmin history:", error);
      populateAthleteProfile();
      setHistoryStatus("No local Garmin history cache found. Run Analyze full Garmin history to begin.");
    }
  }

  function loadRaceForm() {
    const race = state.race || {};
    $("#raceName").value = race.name || "";
    $("#raceDate").value = race.date || "";
    $("#raceDistance").value = String(race.distance || 42195);
    $("#raceTarget").value = race.target || "";
    $("#planRaceDate").value = race.date || "";
    $("#planTargetTime").value = race.target || "";
    const savedBests = Array.isArray(race.personalBests) ? race.personalBests : (race.personalBest ? [race.personalBest] : []);
    const targetDistance = Number(race.distance || 42195);
    const pb = savedBests.length
      ? savedBests.slice().sort((a, b) =>
          Math.abs(Math.log(Number(a.distance) / targetDistance)) -
          Math.abs(Math.log(Number(b.distance) / targetDistance))
        )[0]
      : (race.personalBest || {});
    $("#pbDistance").value = String(pb.distance || 5000);
    $("#pbTime").value = pb.time || "";
    $("#pbDate").value = pb.date || "";
    updateProgramDurationPreview();
    renderRace();
    renderPlanPerformanceProjection();
  }
  function parseTime(value) {
    if (!value) return null;
    const match = String(value).trim().match(/^(\d{1,2}):([0-5]\d):([0-5]\d)$/);
    if (!match) return null;
    return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
  }
  function formatPace(secondsPerKm) {
    if (!Number.isFinite(secondsPerKm) || secondsPerKm <= 0) return "—:—";
    const n = Math.round(secondsPerKm);
    return Math.floor(n / 60) + ":" + String(n % 60).padStart(2, "0");
  }

  function goalDistanceMeters(goal, fallback) {
    const map = { "5k": 5000, "10k": 10000, half: 21097.5, marathon: 42195, ultra: 50000 };
    return map[goal] || Number(fallback) || null;
  }

  function getBestGarminEffort(targetMeters) {
    const cutoff = dateAdd(today(), -365);
    let candidates = (state.history || []).filter((item) => {
      const distance = num(item.distance), duration = num(item.duration);
      return getDate(item) && distance >= 3000 && distance <= 100000 &&
        duration > 0 && getDate(item) >= cutoff && getDate(item) <= today();
    });
    if (candidates.length < 2) {
      candidates = (state.history || []).filter((item) => {
        const distance = num(item.distance), duration = num(item.duration);
        return getDate(item) && distance >= 3000 && distance <= 100000 && duration > 0;
      });
    }
    if (!candidates.length || !targetMeters) return null;

    const trail = (item) => /trail/.test(String(item.activitySubType || item.subActivityType || item.activityType || "").toLowerCase());
    if (targetMeters <= 42195) {
      const road = candidates.filter((item) => !trail(item));
      if (road.length >= 2) candidates = road;
    }

    const valid = candidates.map((item) => {
      const distance = Number(item.distance), duration = Number(item.duration);
      return Object.assign({}, item, {
        _equivalentSeconds: duration * Math.pow(targetMeters / distance, 1.06),
        _isRaceResult: String(item.eventType || "").toLowerCase() === "race" ||
          /\b(race|marathon|half marathon|10k|5k|ultra)\b/i.test(String(item.activityName || ""))
      });
    }).filter((item) => Number.isFinite(item._equivalentSeconds) && item._equivalentSeconds > 0);
    const raceResults = valid.filter((item) => item._isRaceResult);
    const pool = raceResults.length ? raceResults : valid;
    pool.sort((a, b) => a._equivalentSeconds - b._equivalentSeconds);
    return pool.length ? {
      activity: pool[0],
      effortCount: pool.length,
      candidates: pool,
      usesRaceResult: raceResults.length > 0
    } : null;
  }

  function calculateRaceProjection(targetMeters, pbOverride) {
    if (!targetMeters || targetMeters <= 0) return null;
    const savedPb = pbOverride || null;
    const savedBests = state.race && Array.isArray(state.race.personalBests)
      ? state.race.personalBests.filter((item) => Number(item.distance) > 0 && parseTime(item.time))
      : (state.race && state.race.personalBest ? [state.race.personalBest] : []);
    let source = null;
    let equivalentSeconds = null;
    let effortCount = 0;
    let sourceDistance = null;
    let sourceTime = null;
    let sourceDate = "";
    let sourceLabel = "";

    if (savedPb && Number(savedPb.distance) > 0 && parseTime(savedPb.time)) {
      source = savedPb;
      sourceDistance = Number(savedPb.distance);
      sourceTime = parseTime(savedPb.time);
      sourceDate = savedPb.date || "";
      sourceLabel = "User-confirmed PB";
      equivalentSeconds = sourceTime * Math.pow(targetMeters / sourceDistance, 1.06);
      effortCount = 1;
    } else if (savedBests.length) {
      // Prefer the closest saved PB distance to the target event to reduce long extrapolations.
      savedBests.sort((a, b) =>
        Math.abs(Math.log(Number(a.distance) / targetMeters)) -
        Math.abs(Math.log(Number(b.distance) / targetMeters))
      );
      source = savedBests[0];
      sourceDistance = Number(source.distance);
      sourceTime = parseTime(source.time);
      sourceDate = source.date || "";
      sourceLabel = "Saved personal best · " + fmt(sourceDistance / 1000, 2) + " km";
      equivalentSeconds = sourceTime * Math.pow(targetMeters / sourceDistance, 1.06);
      effortCount = savedBests.length;
    } else {
      const best = getBestGarminEffort(targetMeters);
      if (!best) return null;
      const activity = best.activity;
      source = activity;
      sourceDistance = Number(activity.distance);
      sourceTime = Number(activity.duration);
      sourceDate = getDate(activity);
      sourceLabel = best.usesRaceResult ? "Recent Garmin race result" : "Best eligible Garmin running activity";
      equivalentSeconds = Number(activity._equivalentSeconds);
      effortCount = best.effortCount;
    }

    if (!Number.isFinite(equivalentSeconds) || equivalentSeconds <= 0) return null;
    const insight = state.history.length ? historyInsights(state.history) : null;
    const baseline = insight ? weeklyTrainingBaseline(state.history) : null;
    const recentKm = baseline ? baseline.baseKm : 0;
    const activeWeeks = insight ? insight.latest8.filter((week) => week.distanceKm > 0).length : 0;

    let readinessMargin = .035;
    if (targetMeters >= 40000) readinessMargin = recentKm < 25 ? .10 : recentKm < 40 ? .075 : recentKm < 55 ? .05 : .035;
    else if (targetMeters >= 20000) readinessMargin = recentKm < 20 ? .075 : recentKm < 35 ? .05 : .035;
    else if (targetMeters >= 10000) readinessMargin = recentKm < 15 ? .055 : recentKm < 30 ? .035 : .025;
    else readinessMargin = recentKm < 15 ? .04 : .025;

    const realisticSeconds = equivalentSeconds * (1 + readinessMargin);
    const fastSeconds = equivalentSeconds * (1 + readinessMargin * .25);
    const conservativeSeconds = equivalentSeconds * (1 + readinessMargin + .06);
    const confidence = effortCount >= 8 && activeWeeks >= 6 && recentKm >= (targetMeters >= 40000 ? 35 : 20)
      ? "GOOD"
      : effortCount >= 4 && activeWeeks >= 4
        ? "MODERATE"
        : "LIMITED";

    return {
      targetMeters, equivalentSeconds, realisticSeconds, fastSeconds, conservativeSeconds,
      confidence, effortCount, activeWeeks, recentWeeklyKm: recentKm,
      sourceLabel, sourceDistance, sourceTime, sourceDate,
      sourceName: source && source.activityName ? source.activityName : "",
      readinessMargin
    };
  }

  function targetFeasibility(targetSeconds, projection) {
    if (!targetSeconds || !projection) return "";
    const ratio = targetSeconds / projection.realisticSeconds;
    if (ratio < .92) return "Very ambitious relative to current evidence";
    if (ratio < .97) return "Stretch goal · requires strong race-specific development";
    if (ratio <= 1.03) return "Aligned with the current realistic projection";
    if (ratio <= 1.10) return "Conservative target relative to the current projection";
    return "Very conservative compared with the current projection";
  }

  function renderPlanPerformanceProjection() {
    const node = $("#planPerformanceProjection");
    const useButton = $("#useProjectionTargetPlan");
    if (!node) return;
    const targetMeters = goalDistanceMeters($("#planGoal").value, state.race && state.race.distance);
    const projection = targetMeters ? calculateRaceProjection(targetMeters) : null;
    if (!projection) {
      node.textContent = state.history.length
        ? "No suitable PB or running effort is available for this distance yet. Enter a current PB in Race Center."
        : "Analyze your Garmin history to see a realistic finish-time projection.";
      if (useButton) useButton.disabled = true;
      return;
    }
    const targetText = $("#planTargetTime").value.trim() || (state.race && state.race.target) || "";
    const targetSeconds = parseTime(targetText);
    const feasibility = targetSeconds ? " · " + targetFeasibility(targetSeconds, projection) : "";
    node.innerHTML = '<strong>' + esc(secondsToDuration(projection.realisticSeconds)) +
      '</strong> realistic estimate · range ' + esc(secondsToDuration(projection.fastSeconds)) +
      '–' + esc(secondsToDuration(projection.conservativeSeconds)) +
      ' · confidence ' + esc(projection.confidence) + feasibility +
      '<br><span>Evidence: ' + esc(projection.sourceLabel) + ' · ' +
      fmt(projection.sourceDistance / 1000, 2) + ' km in ' + esc(secondsToDuration(projection.sourceTime)) +
      (projection.sourceDate ? ' · ' + esc(projection.sourceDate) : '') +
      ' · recent baseline ' + fmt(projection.recentWeeklyKm, 1) + ' km/week.</span>';
    if (useButton) useButton.disabled = false;
  }

  function renderRacePerformance() {
    const race = state.race || {};
    const targetMeters = Number($("#raceDistance").value || race.distance || 42195);
    const pb = race.personalBest || null;
    const savedBests = Array.isArray(race.personalBests) ? race.personalBests : (pb ? [pb] : []);
    const summary = $("#personalBestSummary");
    if (summary) {
      summary.textContent = savedBests.length
        ? savedBests.length + " saved PB record(s) across " +
          savedBests.map((item) => fmt(Number(item.distance) / 1000, 2) + " km · " + item.time).join(" | ") +
          ". Select or save another distance; records are stored locally."
        : state.history.length
          ? "No manual PB saved. RunLab can use eligible Garmin running activities as performance evidence; verify the source before treating it as an official PB."
          : "No current PB saved yet. Enter a verified PB or analyze Garmin history to use recorded running activities as a reference.";
    }
    const records = $("#personalBestRecords");
    if (records) records.innerHTML = savedBests.length
      ? savedBests.slice().sort((a, b) => Number(a.distance) - Number(b.distance)).map((item) =>
          '<div class="pb-record-item"><strong>' + fmt(Number(item.distance) / 1000, 2) + ' km</strong><span>' +
          esc(item.time) + '</span><small>' + esc(item.date || "Date not recorded") + '</small></div>'
        ).join("")
      : "";
    const projection = calculateRaceProjection(targetMeters);
    const output = $("#raceProjection");
    const confidence = $("#raceProjectionConfidence");
    const apply = $("#useProjectionTargetRace");
    if (!output) return;
    if (!projection) {
      output.textContent = "No eligible PB or Garmin running effort is available yet. Save a PB or analyze Garmin history.";
      if (confidence) confidence.textContent = "WAITING FOR DATA";
      if (apply) apply.disabled = true;
      return;
    }
    if (confidence) confidence.textContent = projection.confidence + " CONFIDENCE";
    const targetSeconds = parseTime(race.target);
    const assessment = targetSeconds ? targetFeasibility(targetSeconds, projection) : "Set a target finish time to compare goal feasibility.";
    output.innerHTML =
      '<div class="projection-time">' + esc(secondsToDuration(projection.realisticSeconds)) + '</div>' +
      '<strong>Estimated realistic finish</strong><br>' +
      'Indicative range: ' + esc(secondsToDuration(projection.fastSeconds)) + '–' +
      esc(secondsToDuration(projection.conservativeSeconds)) + '<br>' +
      'Equivalent performance: ' + esc(secondsToDuration(projection.equivalentSeconds)) + '<br>' +
      'Evidence: ' + esc(projection.sourceLabel) +
      (projection.sourceName ? ' · ' + esc(projection.sourceName) : '') + ' · ' +
      fmt(projection.sourceDistance / 1000, 2) + ' km in ' + esc(secondsToDuration(projection.sourceTime)) +
      (projection.sourceDate ? ' · ' + esc(projection.sourceDate) : '') + '<br>' +
      'Training context: ' + fmt(projection.recentWeeklyKm, 1) + ' km/week · ' +
      projection.activeWeeks + '/8 recent active weeks · ' + projection.effortCount + ' eligible efforts.<br>' +
      '<strong>Goal assessment:</strong> ' + esc(assessment) +
      '<br><small>Model uses Riegel distance equivalency plus a conservative volume-readiness margin. This is an estimate, not a guarantee or medical assessment.</small>';
    if (apply) apply.disabled = false;
  }

  function applyProjectedTarget(targetId) {
    const distance = targetId === "plan"
      ? Number(goalDistanceMeters($("#planGoal").value, state.race && state.race.distance) || 42195)
      : Number((state.race && state.race.distance) || $("#raceDistance").value || 42195);
    const projection = calculateRaceProjection(distance);
    if (!projection) { notify("No suitable PB or Garmin effort is available for a projection.", "error"); return; }
    const target = secondsToDuration(projection.realisticSeconds);
    $("#planTargetTime").value = target;
    $("#raceTarget").value = target;
    $("#raceDistance").value = String(distance);
    state.race = Object.assign({}, state.race || {}, {
      distance, target,
      date: $("#planRaceDate").value || (state.race && state.race.date) || ""
    });
    writeLocal("runlab_race_goal_v1", state.race);
    renderRace();
    renderPlanPerformanceProjection();
    notify("Realistic projected finish time copied into your race goal.", "success");
  }

  function renderRace() {
    const race = state.race;
    if (!race) {
      $("#raceCountdown").textContent = "Choose your next race.";
      $("#raceCountdownText").textContent = "Add an event date to start your countdown.";
      $("#racePace").textContent = "—:—";
      $("#raceGoalDetails").textContent = "Set a finish-time goal to calculate target pace.";
      renderRacePerformance();
      renderChecklist();
      return;
    }
    const distance = Number(race.distance);
    const raceDays = race.date ? Math.ceil((new Date(race.date + "T12:00:00+07:00") - new Date(today() + "T12:00:00+07:00")) / 86400000) : null;
    $("#raceCountdown").textContent = race.name || "Your next race";
    $("#raceCountdownText").textContent = raceDays === null ? "Race date not set." : raceDays < 0 ? "This race date has passed." : raceDays === 0 ? "Race day is today. Good luck!" : raceDays + " days to race day · " + dateLabel(race.date, { weekday: "long", year: "numeric" });
    const targetSeconds = parseTime(race.target);
    const targetPace = targetSeconds && distance ? targetSeconds / (distance / 1000) : null;
    $("#racePace").textContent = targetPace ? formatPace(targetPace) : "—:—";
    $("#raceGoalDetails").textContent = targetPace ? "Goal finish " + race.target + " over " + fmt(distance / 1000, 2) + " km · average target pace " + formatPace(targetPace) + " min/km." : "Enter a target finish time in HH:MM:SS.";
    renderRacePerformance();
    renderChecklist();
  }

  function savePersonalBest() {
    const distance = Number($("#pbDistance").value);
    const time = $("#pbTime").value.trim();
    const achieved = $("#pbDate").value;
    if (!distance || !parseTime(time)) {
      notify("Enter a PB distance and valid time in HH:MM:SS.", "error");
      return;
    }
    const record = { distance, time, date: achieved, source: "user-confirmed" };
    const bests = Array.isArray(state.race && state.race.personalBests)
      ? state.race.personalBests.slice()
      : (state.race && state.race.personalBest ? [state.race.personalBest] : []);
    const existing = bests.findIndex((item) => Number(item.distance) === distance);
    if (existing >= 0) bests[existing] = record;
    else bests.push(record);
    bests.sort((a, b) => Number(a.distance) - Number(b.distance));
    state.race = Object.assign({}, state.race || {}, { personalBest: record, personalBests: bests });
    writeLocal("runlab_race_goal_v1", state.race);
    renderRace();
    renderPlanPerformanceProjection();
    notify("Current PB saved locally and linked to Training Plan projections.", "success");
  }

  function saveRace(event) {
    event.preventDefault();
    state.race = Object.assign({}, state.race || {}, {
      name: $("#raceName").value.trim(),
      date: $("#raceDate").value,
      distance: Number($("#raceDistance").value),
      target: $("#raceTarget").value.trim()
    });
    if (state.race.target && !parseTime(state.race.target)) { notify("Use target time format HH:MM:SS.", "error"); return; }
    writeLocal("runlab_race_goal_v1", state.race);
    $("#planRaceDate").value = state.race.date || "";
    $("#planTargetTime").value = state.race.target || "";
    const planGoalForDistance = { 5000: "5k", 10000: "10k", 21097.5: "half", 42195: "marathon", 50000: "ultra" };
    if (planGoalForDistance[state.race.distance]) $("#planGoal").value = planGoalForDistance[state.race.distance];
    updateProgramDurationPreview();
    renderRace();
    renderPlanPerformanceProjection();
    notify("Race goal saved on this device.", "success");
  }
  function calculatePrediction() {
    const targetMeters = Number((state.race && state.race.distance) || $("#raceDistance").value || 42195);
    const pbDistance = Number($("#pbDistance").value);
    const pbSeconds = parseTime($("#pbTime").value);
    let pbOverride = null;
    if (pbSeconds) {
      pbOverride = {
        distance: pbDistance,
        time: $("#pbTime").value.trim(),
        date: $("#pbDate").value,
        source: "user-entered"
      };
    }
    const projection = calculateRaceProjection(targetMeters, pbOverride);
    if (!projection) {
      notify("Enter a current PB or analyze Garmin history to produce a performance projection.", "error");
      return;
    }
    if (pbOverride && pbOverride.source === "user-entered") {
      $("#racePrediction").textContent = "Riegel-equivalent estimate: " +
        secondsToDuration(projection.equivalentSeconds) + " (" +
        formatPace(projection.equivalentSeconds / (targetMeters / 1000)) +
        " min/km). Based on your entered " + fmt(pbDistance / 1000, 2) +
        " km PB. The realistic projection adds a training-volume readiness margin.";
    } else {
      $("#racePrediction").textContent = "Garmin-based equivalent estimate: " +
        secondsToDuration(projection.equivalentSeconds) + " (" +
        formatPace(projection.equivalentSeconds / (targetMeters / 1000)) +
        " min/km), using " + projection.sourceLabel + ". " +
        "The projection is adjusted conservatively for your recent training volume.";
    }
    renderRacePerformance();
    renderPlanPerformanceProjection();
  }
  const CHECK_ITEMS = [
    "Consistent easy mileage block",
    "Long runs progressed gradually",
    "Race-specific pace practice",
    "Fueling plan rehearsed",
    "Race shoes and kit tested",
    "Taper and recovery planned"
  ];
  function renderChecklist() {
    $("#raceChecklist").innerHTML = CHECK_ITEMS.map((label, i) =>
      '<label class="checklist-item"><input type="checkbox" data-race-check="' + i + '" ' + (state.checklist[i] ? "checked" : "") + '> <span>' + esc(label) + "</span></label>"
    ).join("");
  }
  function detailObject(value) {
    if (Array.isArray(value)) return value[0] || {};
    return value && typeof value === "object" ? value : {};
  }
  function routeSvg(fit) {
    const table = recursive(fit, ["records"], 0);
    if (!table || !Array.isArray(table.columns) || !Array.isArray(table.rows)) return "";
    const latIndex = table.columns.indexOf("lat"), lonIndex = table.columns.indexOf("lon");
    if (latIndex < 0 || lonIndex < 0) return "";
    const points = table.rows.map((row) => ({ lat: Number(row[latIndex]), lon: Number(row[lonIndex]) })).filter((p) => Number.isFinite(p.lat) && Number.isFinite(p.lon));
    if (points.length < 3) return "";
    const minLat = Math.min(...points.map((p) => p.lat)), maxLat = Math.max(...points.map((p) => p.lat));
    const minLon = Math.min(...points.map((p) => p.lon)), maxLon = Math.max(...points.map((p) => p.lon));
    const dx = maxLon - minLon || 1, dy = maxLat - minLat || 1;
    const coords = points.map((p) => (18 + (p.lon - minLon) / dx * 564).toFixed(1) + "," + (180 - (p.lat - minLat) / dy * 145).toFixed(1)).join(" ");
    return '<div class="route-wrap"><p class="eyebrow">GPS ROUTE · ' + points.length + ' SAMPLED POINTS</p><svg viewBox="0 0 600 200" role="img" aria-label="Activity GPS route"><polyline points="' + coords + '" fill="none" stroke="#b8e36a" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/><circle cx="' + coords.split(" ")[0].split(",")[0] + '" cy="' + coords.split(" ")[0].split(",")[1] + '" r="5" fill="#ff7b39"/></svg></div>';
  }
  async function openActivity(activityIdValue) {
    const id = Number(activityIdValue);
    if (!Number.isFinite(id) || id <= 0) return;
    $("#activityDetailModal").hidden = false;
    $("#activityDetailTitle").textContent = "Loading activity…";
    $("#activityDetailSubtitle").textContent = "Activity ID " + id;
    $("#activityDetailBody").innerHTML = '<div class="empty-state">Fetching activity summary and FIT splits…</div>';
    showBusy("Loading activity detail…");
    try {
      const results = await Promise.allSettled([
        call("garmin_get_activity", { activityId: id }, { force: true }),
        call("garmin_get_activity_fit", { activityId: id, includeRecords: true, maxRecords: 300, splitDistanceMeters: 1000 }, { force: true })
      ]);
      const detail = results[0].status === "fulfilled" ? detailObject(results[0].value) : {};
      const fit = results[1].status === "fulfilled" ? detailObject(results[1].value) : {};
      if (results[0].status === "rejected" && results[1].status === "rejected") throw results[0].reason;
      const activity = detail.activity || detail;
      const title = activity.activityName || recursive(detail, ["activityName"]) || "Running activity";
      const date = activity.startTimeLocal || activity.startTimeGMT || "";
      const distance = num(activity.distance);
      const duration = num(activity.duration);
      const avgSpeed = num(activity.averageSpeed);
      const avgHr = num(activity.averageHR);
      const splits = recursive(fit, ["distanceSplits"], 0) || [];
      const rows = Array.isArray(splits) ? splits : [];
      const route = routeSvg(fit);
      const kpis = [
        ["DISTANCE", distance == null ? "—" : km(distance, 2) + " km"],
        ["DURATION", secondsToDuration(duration)],
        ["AVG PACE", pace(avgSpeed) + " /km"],
        ["AVG HR", avgHr == null ? "—" : fmt(avgHr) + " bpm"],
        ["ELEVATION", num(activity.elevationGain) == null ? "—" : fmt(activity.elevationGain) + " m"],
        ["CALORIES", num(activity.calories) == null ? "—" : fmt(activity.calories) + " kcal"],
        ["TRAINING LOAD", num(activity.activityTrainingLoad) == null ? "—" : fmt(activity.activityTrainingLoad)],
        ["AEROBIC EFFECT", num(activity.aerobicTrainingEffect) == null ? "—" : fmt(activity.aerobicTrainingEffect, 1)]
      ];
      const splitTable = rows.length ? '<div class="table-scroll"><table class="split-table"><thead><tr><th>KM</th><th>Distance</th><th>Time</th><th>Pace</th><th>Avg HR</th><th>Ascent</th></tr></thead><tbody>' + rows.map((s) =>
        "<tr><td>" + esc(s.split) + "</td><td>" + esc(km(s.distanceMeters, 2)) + " km</td><td>" + esc(secondsToDuration(s.seconds)) + "</td><td>" + esc(s.pacePerKm || "—") + "</td><td>" + esc(s.avgHeartRate == null ? "—" : fmt(s.avgHeartRate)) + "</td><td>" + esc(s.ascentMeters == null ? "—" : fmt(s.ascentMeters) + " m") + "</td></tr>"
      ).join("") + "</tbody></table></div>" : empty("No per-kilometre FIT splits were returned for this activity.");
      $("#activityDetailTitle").textContent = title;
      $("#activityDetailSubtitle").textContent = date ? dateLabel(String(date).slice(0, 10), { day: "2-digit", month: "long", year: "numeric" }) + " · " + id : "Activity ID " + id;
      $("#activityDetailBody").innerHTML = '<div class="detail-kpis">' + kpis.map((item) => '<div class="detail-kpi"><span>' + esc(item[0]) + '</span><strong>' + esc(item[1]) + "</strong></div>").join("") + "</div>" +
        (route || "") + '<div class="panel-heading" style="margin-top:20px"><div><p class="eyebrow">PER-KILOMETRE ANALYSIS</p><h2>Splits</h2></div><span class="section-meta">' + rows.length + " splits</span></div>" + splitTable +
        (results[0].status === "rejected" ? '<p class="fine-print">Activity summary unavailable: ' + esc(results[0].reason.message) + "</p>" : "") +
        (results[1].status === "rejected" ? '<p class="fine-print">FIT data unavailable: ' + esc(results[1].reason.message) + "</p>" : "");
    } catch (error) {
      $("#activityDetailBody").innerHTML = empty("Could not load this activity: " + error.message);
    } finally { hideBusy(); }
  }
  function closeActivity() { $("#activityDetailModal").hidden = true; }
  async function loadDashboardInsights(force) {
    if (!isConnected() || state.loading.has("dashboard")) return;
    state.loading.add("dashboard");
    const setPanelStatus = (message) => {
      const meta = $("#overviewPerformanceMeta");
      if (meta) meta.textContent = message;
      const sync = $("#lastSync");
      if (sync) sync.textContent = message;
    };
    setPanelStatus("Syncing Garmin activity and recovery records…");
    $("#coachNotes").innerHTML = '<div class="coach-overview-state"><strong>Loading training signals</strong><p>Combining your recent runs, HRV, sleep and daily wellness records.</p></div>';
    $("#overviewFourWeekChart").innerHTML = empty("Loading 4-week running history…");
    $("#overviewZoneDistribution").innerHTML = empty("Loading heart-rate zone records…");
    $("#overviewRecoverySnapshot").innerHTML = empty("Loading recovery records…");
    $("#overviewLoadSummary").innerHTML = empty("Calculating recorded activity load…");

    const refreshButtons = [$("#refreshButton"), $("#overviewRefresh")].filter(Boolean);
    const previousLabels = refreshButtons.map((button) => button.innerHTML);
    refreshButtons.forEach((button) => {
      button.disabled = true;
      button.setAttribute("aria-busy", "true");
      if (button.id === "overviewRefresh") button.innerHTML = "↻ <span>Refreshing…</span>";
      else button.title = "Refreshing Garmin data…";
    });

    try {
      const end = today();
      const start = dateAdd(end, -27);
      const [historyResult, todayResult, dailyResult] = await Promise.allSettled([
        searchRuns(start, end, 2, !!force),
        // Query today independently so the daily running card does not depend on
        // pagination or on whether the 14-day history request succeeds.
        call("garmin_search_activities", {
          startDate: end,
          endDate: end,
          activityType: "running",
          start: 0,
          limit: 100,
          sortOrder: "desc",
          detail: "summary"
        }, { force: !!force }),
        call("garmin_get_daily_summary", { date: end }, { force: !!force })
      ]);

      let historyActivities = historyResult.status === "fulfilled"
        ? normalizeActivities(historyResult.value)
        : [];
      let todayActivities = todayResult.status === "fulfilled"
        ? normalizeActivities(todayResult.value)
        : [];

      if (todayResult.status === "fulfilled") {
        const todayRows = todayActivities.filter((activity) => getDate(activity) === end);
        const todayRunningMeters = todayRows.reduce((sum, activity) => sum + (Number(activity.distance) || 0), 0);
        $("#metricRunDistance").textContent = fmt(todayRunningMeters / 1000, 2);
      } else {
        $("#metricRunDistance").textContent = "—";
        console.error("[RunLab] Could not load today's running activities:", todayResult.reason);
      }

      if (historyResult.status === "fulfilled") {
        state.activities = historyActivities;
        renderActivitiesList($("#recentRuns"), state.activities.slice(0, 5), "No running sessions found in the last 28 days.");
        const weekActivities = state.activities.filter((activity) => getDate(activity) >= dateAdd(end, -6) && getDate(activity) <= end);
        const groups = weekGroups(weekActivities);
        const total = groups.reduce((sum, group) => sum + group.distance, 0);
        $("#weekMileage").textContent = fmt(total, 1) + " km";
        $("#weekRunCount").textContent = weekActivities.length + " runs";
        $("#weeklyChart").innerHTML = svgBars(Array.from({ length: 7 }, (_, i) => {
          const date = dateAdd(end, i - 6);
          const distance = state.activities
            .filter((activity) => getDate(activity) === date)
            .reduce((sum, activity) => sum + (Number(activity.distance) || 0), 0) / 1000;
          return {
            label: dateLabel(date),
            shortLabel: new Intl.DateTimeFormat("en", { weekday: "short", timeZone: "Asia/Jakarta" }).format(new Date(date + "T12:00:00+07:00")),
            value: distance,
            highlight: date === end
          };
        }));
        renderOverviewPerformance(state.activities);
        $("#activityNavCount").textContent = String(state.activities.length);
      } else {
        console.error("[RunLab] Could not load 28-day running history:", historyResult.reason);
      }

      if (dailyResult.status === "fulfilled" && dailyResult.value) {
        state.daily = dailyResult.value;
        const daily = dailyResult.value;
        const steps = num(daily.totalSteps) ?? num(daily.steps);
        const movementDistance = num(daily.totalDistanceMeters) ?? num(daily.distanceMeters);
        const restingHeartRate = num(daily.restingHeartRate);
        const activeCalories = num(daily.activeKilocalories) ?? num(daily.activeCalories);

        if (steps !== null) $("#metricSteps").textContent = fmt(steps);
        if (movementDistance !== null) $("#metricMovement").textContent = km(movementDistance, 2);
        if (restingHeartRate !== null) $("#metricRhr").textContent = fmt(restingHeartRate);
        if (activeCalories !== null) $("#metricCalories").textContent = fmt(activeCalories);

        const stress = num(daily.averageStressLevel) ?? num(daily.avgStress);
        $("#heroCaption").textContent =
          (restingHeartRate !== null ? "Resting HR " + fmt(restingHeartRate) + " bpm" : "Daily summary available") +
          (stress !== null ? " · average stress " + fmt(stress) : "") +
          ". Keep consistency ahead of intensity.";
        $("#dailyDataDate").textContent = "Garmin daily summary · " + dateLabel(end);
      } else {
        // Still try the history endpoint if the single-day summary is temporarily unavailable.
        const summariesResult = await Promise.resolve().then(() =>
          call("garmin_get_daily_summaries", {
            startDate: end,
            endDate: end,
            detail: "summary",
            period: "day"
          }, { force: !!force })
        ).then((value) => ({ status: "fulfilled", value })).catch((reason) => ({ status: "rejected", reason }));

        if (summariesResult.status === "fulfilled") {
          const rows = arrayOf(summariesResult.value, ["dailySummaries", "data"]);
          const latest = rows.find((row) => getDate(row) === end) || rows[0];
          if (latest) {
            state.daily = latest;
            const steps = num(latest.totalSteps) ?? num(latest.steps);
            const movementDistance = num(latest.totalDistanceMeters) ?? num(latest.distanceMeters);
            const restingHeartRate = num(latest.restingHeartRate);
            const activeCalories = num(latest.activeKilocalories) ?? num(latest.activeCalories);
            if (steps !== null) $("#metricSteps").textContent = fmt(steps);
            if (movementDistance !== null) $("#metricMovement").textContent = km(movementDistance, 2);
            if (restingHeartRate !== null) $("#metricRhr").textContent = fmt(restingHeartRate);
            if (activeCalories !== null) $("#metricCalories").textContent = fmt(activeCalories);
            $("#dailyDataDate").textContent = "Garmin daily summary · " + dateLabel(end);
          }
        } else {
          console.error("[RunLab] Could not load Garmin daily summary:", dailyResult.reason);
        }
      }

      const recoveryLoaded = await loadOverviewRecovery(!!force);
      setPanelStatus("Synced " + new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: "Asia/Jakarta" }).format(new Date()) + " WIB · 28-day overview");
      if (historyResult.status === "fulfilled" && todayResult.status === "fulfilled" && dailyResult.status === "fulfilled" && recoveryLoaded) {
        notify(force ? "Garmin overview and recovery data refreshed." : "Garmin overview synced.", "success");
      } else if (todayResult.status === "fulfilled") {
        notify("Running distance updated. Some performance or recovery records were unavailable; see the affected panels.", "error");
      } else {
        notify("Could not refresh today's running distance. Open Connection or retry in a moment.", "error");
      }
    } catch (error) {
      console.error("[RunLab] Overview refresh failed:", error);
      setPanelStatus("Sync failed · " + error.message);
      $("#coachNotes").innerHTML = '<div class="coach-overview-state"><strong>Training signals could not be loaded</strong><p>' + esc(error.message) + '</p></div>';
      $("#overviewFourWeekChart").innerHTML = empty("Could not load running history: " + error.message);
      $("#overviewZoneDistribution").innerHTML = empty("Could not load HR-zone data: " + error.message);
      $("#overviewRecoverySnapshot").innerHTML = empty("Could not load recovery records: " + error.message);
      $("#overviewLoadSummary").innerHTML = empty("Could not calculate training load: " + error.message);
      notify("Overview refresh failed: " + error.message, "error");
    } finally {
      refreshButtons.forEach((button, index) => {
        button.disabled = false;
        button.removeAttribute("aria-busy");
        if (button.id === "overviewRefresh") button.innerHTML = previousLabels[index];
        else button.title = "Refresh data";
      });
      state.loading.delete("dashboard");
    }
  }
  async function searchActivityPage(force) {
    if (!isConnected()) return;
    const start = $("#activityStart").value || dateAdd(today(), -29);
    const end = $("#activityEnd").value || today();
    const sport = $("#activitySport").value;
    if (start > end) { notify("Start date must be before end date.", "error"); return; }
    try {
      showBusy("Searching your activity history…");
      const args = { startDate: start, endDate: end, start: 0, limit: 100, sortOrder: "desc", detail: "summary" };
      if (sport) args.activityType = sport;
      const data = await call("garmin_search_activities", args, { force: !!force });
      const activities = normalizeActivities(data);
      renderActivitiesList($("#activityResults"), activities, "No activities found for this date range.");
      const meters = activities.reduce((s, a) => s + (Number(a.distance) || 0), 0);
      const seconds = activities.reduce((s, a) => s + (Number(a.duration) || 0), 0);
      const longest = activities.reduce((s, a) => Math.max(s, Number(a.distance) || 0), 0);
      const avgSecondsPerKm = meters > 0 ? Math.round(seconds / (meters / 1000)) : null;
      $("#activityCount").textContent = fmt(activities.length);
      $("#activityDistance").textContent = fmt(meters / 1000, 1) + " km";
      $("#activityLongest").textContent = longest ? fmt(longest / 1000, 1) + " km" : "—";
      $("#activityPace").textContent = avgSecondsPerKm === null ? "—" : formatPace(avgSecondsPerKm);
      $("#activityRangeLabel").textContent = dateLabel(start) + " – " + dateLabel(end);
      if (sport === "running" || !sport) state.activities = activities;
    } catch (error) {
      notify("Activity search failed: " + error.message, "error");
    } finally {
      hideBusy();
    }
  }

  function showV2View(view) {
    // Training plans and race goals are local-first and must work without Garmin OAuth.
    if (view === "training") {
      renderTrainingPlan();
      if (!state.history.length) loadStoredHistoryOnStartup();
    }
    if (view === "race") renderRace();
    if (!isConnected()) return;
    if (view === "activities") {
      if (!$("#activityStart").value) $("#activityStart").value = dateAdd(today(), -29);
      if (!$("#activityEnd").value) $("#activityEnd").value = today();
      searchActivityPage(false);
    }
    if (view === "performance" && !state.performance) loadPerformance(false);
    if (view === "recovery" && (!state.recovery || Date.now() - state.recovery.loadedAt > CACHE_TTL)) loadRecoveryV2(false);
    if (view === "coach") {
      if (!state.recovery) loadRecoveryV2(false);
      else loadCoachV2(false);
    }
  }
  function bind() {
    document.addEventListener("click", (event) => {
      const nav = event.target.closest("[data-view-target]");
      if (nav) {
        const view = nav.getAttribute("data-view-target");
        setTimeout(() => showV2View(view), 80);
      }
      const activity = event.target.closest("[data-activity-id]");
      if (activity) openActivity(activity.getAttribute("data-activity-id"));
      if (event.target.closest("[data-close-detail]")) closeActivity();
      const uploadSession = event.target.closest("[data-upload-plan]");
      if (uploadSession) {
        const item = state.plan.find((s) => s.id === uploadSession.getAttribute("data-upload-plan"));
        if (item) uploadPlanSession(item, false);
      }
      const planDone = event.target.closest("[data-toggle-plan]");
      if (planDone) {
        const item = state.plan.find((s) => s.id === planDone.getAttribute("data-toggle-plan"));
        if (item) { item.done = !item.done; writeLocal("runlab_training_plan_v1", state.plan); renderTrainingPlan(); }
      }
      const planDelete = event.target.closest("[data-delete-plan]");
      if (planDelete) {
        state.plan = state.plan.filter((s) => s.id !== planDelete.getAttribute("data-delete-plan"));
        writeLocal("runlab_training_plan_v1", state.plan); renderTrainingPlan();
      }
      const addDate = event.target.closest("[data-plan-date]");
      if (addDate) { $("#planDate").value = addDate.getAttribute("data-plan-date"); $("#planDate").focus(); }
      const manualRunning = event.target.closest("[data-manual-running-key]");
      if (manualRunning) {
        toggleManualRunningClassification(manualRunning.getAttribute("data-manual-running-key"));
      }
      const prompt = event.target.closest("[data-coach-prompt]");
      if (prompt) {
        const value = prompt.getAttribute("data-coach-prompt");
        const mode = prompt.getAttribute("data-coach-mode") || "chat";
        askAiCoach(mode, value);
      }
    });
    document.addEventListener("change", (event) => {
      const check = event.target.closest("[data-race-check]");
      if (check) {
        state.checklist[check.getAttribute("data-race-check")] = check.checked;
        writeLocal("runlab_race_checklist_v1", state.checklist);
      }
    });
    $("#searchActivities").addEventListener("click", () => searchActivityPage(true));
    $("#performanceRefresh").addEventListener("click", () => loadPerformance(true));
    $("#performanceRange").addEventListener("change", () => loadPerformance(true));
    $("#coachRefresh").addEventListener("click", async () => {
      state.recovery = null;
      await loadRecoveryV2(true);
    });
    $("#coachAiAsk").addEventListener("click", () => askAiCoach("chat", $("#coachAiQuestion").value));
    $("#coachAiReassess").addEventListener("click", async () => {
      await requestAiCoach("daily", "Perbarui briefing latihan hari ini. Bandingkan dengan sinyal terbaru dan berikan sesi yang paling sesuai.", { silent: false });
    });
    $("#coachAiQuestion").addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !event.shiftKey) {
        event.preventDefault();
        askAiCoach("chat", $("#coachAiQuestion").value);
      }
    });
    renderAiCoachDaily();
    $("#planForm").addEventListener("submit", addPlanSession);
    $("#trainingGeneratorForm").addEventListener("submit", generateWeeklyProgram);
    $("#analyzeHistoryBtn").addEventListener("click", scanFullGarminHistory);
    $("#exportHistoryBtn").addEventListener("click", exportGarminHistory);
    $("#exportTrainingPlanBtn").addEventListener("click", exportTrainingPlanIcs);
    $("#uploadTrainingWeekBtn").addEventListener("click", uploadTrainingWeek);
    all("#trainingGeneratorForm input, #trainingGeneratorForm select").forEach((field) => {
      field.addEventListener("change", () => { syncAthleteProfileFromForm(); });
    });
    $("#planTargetTime").value = (state.race && state.race.target) || "";
    $("#athleteLthr").addEventListener("input", () => {
      state.athleteProfile.lthrSource = "user-confirmed";
      $("#lthrSourceLabel").textContent = "bpm · manually confirmed by you";
    });
    $("#planRaceDate").addEventListener("input", updateProgramDurationPreview);
    $("#planRaceDate").addEventListener("change", updateProgramDurationPreview);
    $("#planPrevWeek").addEventListener("click", () => { state.selectedPlanWeek = dateAdd(state.selectedPlanWeek, -7); renderTrainingPlan(); });
    $("#planNextWeek").addEventListener("click", () => { state.selectedPlanWeek = dateAdd(state.selectedPlanWeek, 7); renderTrainingPlan(); });
    $("#planToday").addEventListener("click", () => { state.selectedPlanWeek = mondayOf(today()); renderTrainingPlan(); });
    $("#raceForm").addEventListener("submit", saveRace);
    $("#calculatePrediction").addEventListener("click", calculatePrediction);
    $("#savePersonalBest").addEventListener("click", savePersonalBest);
    $("#useProjectionTargetRace").addEventListener("click", () => applyProjectedTarget("race"));
    $("#useProjectionTargetPlan").addEventListener("click", () => applyProjectedTarget("plan"));
    $("#planTargetTime").addEventListener("input", () => {
      const value = $("#planTargetTime").value.trim();
      if (state.race && (!value || parseTime(value))) state.race.target = value;
      renderPlanPerformanceProjection();
    });
    $("#planTargetTime").addEventListener("change", () => {
      const value = $("#planTargetTime").value.trim();
      if (state.race && (!value || parseTime(value))) {
        state.race.target = value;
        writeLocal("runlab_race_goal_v1", state.race);
        $("#raceTarget").value = value;
        renderRace();
      }
    });
    $("#planGoal").addEventListener("change", renderPlanPerformanceProjection);
    $("#raceDistance").addEventListener("change", () => {
      if (state.race) state.race.distance = Number($("#raceDistance").value);
      renderRace();
      renderPlanPerformanceProjection();
    });
    $("#raceTarget").addEventListener("input", () => {
      if (!state.race) return;
      state.race.target = $("#raceTarget").value.trim();
      renderRace();
      renderPlanPerformanceProjection();
    });
    $("#pbDistance").addEventListener("change", renderRacePerformance);
    $("#pbTime").addEventListener("input", renderRacePerformance);
    $("#recoveryRefresh").addEventListener("click", () => loadRecoveryV2(true));
    $("#refreshButton").addEventListener("click", () => loadDashboardInsights(true));
    $("#overviewRefresh").addEventListener("click", () => loadDashboardInsights(true));

    document.addEventListener("keydown", (event) => { if (event.key === "Escape") closeActivity(); });
    $("#planDate").value = today();
  }
  function init() {
    // Expose a narrow refresh hook so the app shell and diagnostics can trigger
    // V2 without relying on timing between OAuth and DOMContentLoaded.
    window.RunLabV2 = {
      refreshOverview: (force = true) => loadDashboardInsights(!!force),
      refreshRecovery: (force = true) => loadOverviewRecovery(!!force),
      getState: () => ({
        connected: isConnected(),
        dashboardLoaded: !!state.daily,
        activityCount: state.activities.length,
        recoveryLoaded: !!state.recovery,
        coachLoaded: !!state.coach,
        performanceLoaded: !!state.overviewPerformance
      })
    };
    try {
      bind();
      renderTrainingPlan();
      loadRaceForm();
      populateAthleteProfile();
      loadStoredHistoryOnStartup();
    } catch (error) {
      console.error("[RunLab V2] UI initialization failed:", error);
      notify("RunLab dashboard initialization failed: " + error.message, "error");
      return;
    }

    const startSync = () => {
      if (!isConnected()) return;
      // The loading guard prevents duplicate requests when both auth and boot events fire.
      loadDashboardInsights(false);
      refreshTrainingUploadStatus();
    };
    window.addEventListener("runlab:session-restored", startSync);
    window.addEventListener("runlab:connected", startSync);
    if (isConnected()) {
      setTimeout(startSync, 350);
    }
  }
  document.addEventListener("DOMContentLoaded", init);
})();