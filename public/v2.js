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
    race: readLocal("runlab_race_goal_v1", null),
    checklist: readLocal("runlab_race_checklist_v1", {}),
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
    $("#planSessionList").innerHTML = weekly.length ? weekly.map((s) =>
      '<div class="plan-session"><div class="plan-session-date">' + esc(dateLabel(s.date, { weekday: "short", day: "2-digit", month: "short" })) + '</div><div class="plan-session-main"><strong>' + esc(s.type) + (s.done ? " · Completed" : "") + '</strong><small>' + esc([s.distance ? fmt(s.distance, 1) + " km" : "", s.duration ? fmt(s.duration) + " min" : "", s.notes || ""].filter(Boolean).join(" · ") || "No additional notes") + '</small></div><div class="plan-session-actions"><button class="small-action" type="button" data-toggle-plan="' + esc(s.id) + '">' + (s.done ? "Undo" : "Done") + '</button><button class="small-action" type="button" data-delete-plan="' + esc(s.id) + '">×</button></div></div>'
    ).join("") : empty("No planned sessions for this week. Add a session above.");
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
  function loadRaceForm() {
    if (!state.race) return;
    $("#raceName").value = state.race.name || "";
    $("#raceDate").value = state.race.date || "";
    $("#raceDistance").value = String(state.race.distance || 42195);
    $("#raceTarget").value = state.race.target || "";
    renderRace();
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
  function renderRace() {
    const race = state.race;
    if (!race) {
      $("#raceCountdown").textContent = "Choose your next race.";
      $("#raceCountdownText").textContent = "Add an event date to start your countdown.";
      $("#racePace").textContent = "—:—";
      $("#raceGoalDetails").textContent = "Set a finish-time goal to calculate target pace.";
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
    renderChecklist();
  }
  function saveRace(event) {
    event.preventDefault();
    state.race = {
      name: $("#raceName").value.trim(),
      date: $("#raceDate").value,
      distance: Number($("#raceDistance").value),
      target: $("#raceTarget").value.trim()
    };
    if (state.race.target && !parseTime(state.race.target)) { notify("Use target time format HH:MM:SS.", "error"); return; }
    writeLocal("runlab_race_goal_v1", state.race);
    renderRace();
    notify("Race goal saved on this device.", "success");
  }
  function calculatePrediction() {
    const pbDistance = Number($("#pbDistance").value);
    const pbSeconds = parseTime($("#pbTime").value);
    if (!pbSeconds) { notify("Enter a PB time using HH:MM:SS.", "error"); return; }
    if (!state.race) { notify("Save a race goal first.", "error"); return; }
    const targetMeters = Number(state.race.distance);
    // Riegel equivalency: T2 = T1 × (D2 / D1)^1.06. It is a model, not a promise.
    const predicted = pbSeconds * Math.pow(targetMeters / pbDistance, 1.06);
    const raceDistanceKm = targetMeters / 1000;
    $("#racePrediction").textContent = "Riegel-equivalent estimate: " + secondsToDuration(predicted) + " (" + formatPace(predicted / raceDistanceKm) + " min/km). Based on your manually entered " + fmt(pbDistance / 1000, 2) + " km PB. This is a simple distance-equivalency model, not a race prediction or guarantee.";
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
    if (view === "training") renderTrainingPlan();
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
      const prompt = event.target.closest("[data-coach-prompt]");
      if (prompt) {
        const value = prompt.getAttribute("data-coach-prompt");
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(value).then(() => notify("Coach prompt copied. Paste it into your AI assistant.", "success")).catch(() => notify(value, "success"));
        } else notify(value, "success");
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
    $("#planForm").addEventListener("submit", addPlanSession);
    $("#planPrevWeek").addEventListener("click", () => { state.selectedPlanWeek = dateAdd(state.selectedPlanWeek, -7); renderTrainingPlan(); });
    $("#planNextWeek").addEventListener("click", () => { state.selectedPlanWeek = dateAdd(state.selectedPlanWeek, 7); renderTrainingPlan(); });
    $("#planToday").addEventListener("click", () => { state.selectedPlanWeek = mondayOf(today()); renderTrainingPlan(); });
    $("#raceForm").addEventListener("submit", saveRace);
    $("#calculatePrediction").addEventListener("click", calculatePrediction);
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
    } catch (error) {
      console.error("[RunLab V2] UI initialization failed:", error);
      notify("RunLab dashboard initialization failed: " + error.message, "error");
      return;
    }

    const startSync = () => {
      if (!isConnected()) return;
      // The loading guard prevents duplicate requests when both auth and boot events fire.
      loadDashboardInsights(false);
    };
    window.addEventListener("runlab:session-restored", startSync);
    window.addEventListener("runlab:connected", startSync);
    if (isConnected()) {
      setTimeout(startSync, 350);
    }
  }
  document.addEventListener("DOMContentLoaded", init);
})();