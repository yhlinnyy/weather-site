"use strict";

const $ = (id) => document.getElementById(id);

const Storage = {
  key: "weather.app.v1",
  version: 1,
};

const TIMEOUT_MS = 12000;

const state = {
  app: {
    version: Storage.version,
    favorites: [],
    lastSelectedId: null,
  },
  selected: null,
  suggestions: {
    items: [],
    activeIndex: -1,
    requestSeq: 0,
  },
  inflight: {
    geocodeSuggestAbort: null,
    geocodeSearchAbort: null,
    weatherAbort: null,
  },
};

function fmtNum(n, digits = 0) {
  if (n === null || n === undefined || Number.isNaN(n)) return "--";
  return Number(n).toFixed(digits);
}

function clamp(n, min, max) {
  return Math.max(min, Math.min(max, n));
}

function safeText(s) {
  if (s === null || s === undefined) return "";
  return String(s);
}

function placeId(latitude, longitude) {
  return `${Number(latitude).toFixed(4)},${Number(longitude).toFixed(4)}`;
}

function normalizePlaceName(r) {
  const parts = [];
  if (r?.name) parts.push(r.name);
  const admin = [r?.admin1, r?.admin2, r?.admin3, r?.admin4].filter(Boolean).join(" ");
  if (admin) parts.push(admin);
  if (r?.country) parts.push(r.country);
  return parts.join(" · ");
}

function weatherText(code) {
  const map = new Map([
    [0, "晴"],
    [1, "大部晴朗"],
    [2, "多云"],
    [3, "阴"],
    [45, "雾"],
    [48, "雾凇雾"],
    [51, "毛毛雨（弱）"],
    [53, "毛毛雨（中）"],
    [55, "毛毛雨（强）"],
    [56, "冻毛毛雨（弱）"],
    [57, "冻毛毛雨（强）"],
    [61, "小雨"],
    [63, "中雨"],
    [65, "大雨"],
    [66, "冻雨（弱）"],
    [67, "冻雨（强）"],
    [71, "小雪"],
    [73, "中雪"],
    [75, "大雪"],
    [77, "雪粒"],
    [80, "阵雨（弱）"],
    [81, "阵雨（中）"],
    [82, "阵雨（强）"],
    [85, "阵雪（弱）"],
    [86, "阵雪（强）"],
    [95, "雷暴"],
    [96, "雷暴伴冰雹（弱）"],
    [99, "雷暴伴冰雹（强）"],
  ]);
  if (map.has(code)) return map.get(code);
  if (code === null || code === undefined || Number.isNaN(code)) return "—";
  return `天气码 ${code}`;
}

function degToDir(deg) {
  if (deg === null || deg === undefined || Number.isNaN(deg)) return "--";
  const dirs = ["北", "东北", "东", "东南", "南", "西南", "西", "西北", "北"];
  const idx = Math.round(clamp(Number(deg), 0, 360) / 45);
  return dirs[idx];
}

function setMessage(text) {
  $("message").textContent = safeText(text);
}

function setStatus(kind, text) {
  const badge = $("status");
  badge.classList.remove("is-warn", "is-bad");
  if (kind === "warn") badge.classList.add("is-warn");
  if (kind === "bad") badge.classList.add("is-bad");
  $("statusText").textContent = safeText(text);
}

function isPlace(x) {
  if (!x || typeof x !== "object") return false;
  if (typeof x.id !== "string") return false;
  if (typeof x.name !== "string") return false;
  if (typeof x.latitude !== "number" || Number.isNaN(x.latitude)) return false;
  if (typeof x.longitude !== "number" || Number.isNaN(x.longitude)) return false;
  if (typeof x.timezone !== "string") return false;
  return true;
}

function isAppState(x) {
  if (!x || typeof x !== "object") return false;
  if (x.version !== Storage.version) return false;
  if (!Array.isArray(x.favorites)) return false;
  if (!(x.lastSelectedId === null || typeof x.lastSelectedId === "string")) return false;
  for (const p of x.favorites) if (!isPlace(p)) return false;
  return true;
}

function loadAppState() {
  try {
    const raw = localStorage.getItem(Storage.key);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!isAppState(parsed)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function saveAppState() {
  try {
    localStorage.setItem(Storage.key, JSON.stringify(state.app));
  } catch {
    // ignore
  }
}

function findFavoriteById(id) {
  return state.app.favorites.find((p) => p.id === id) || null;
}

function upsertFavorite(place) {
  const idx = state.app.favorites.findIndex((p) => p.id === place.id);
  if (idx >= 0) {
    state.app.favorites[idx] = place;
    return;
  }
  state.app.favorites.unshift(place);
}

function removeFavorite(id) {
  state.app.favorites = state.app.favorites.filter((p) => p.id !== id);
  if (state.app.lastSelectedId === id) {
    state.app.lastSelectedId = state.app.favorites.length ? state.app.favorites[0].id : null;
  }
  saveAppState();
  renderFavorites();
  // 不强制切换当前选择：取消收藏不等于“把当前天气清空/跳走”。
}

function clearFavorites() {
  state.app.favorites = [];
  state.app.lastSelectedId = null;
  saveAppState();
  renderFavorites();
  renderSelectedMeta();
}

function setSelected(place) {
  state.selected = place;
  $("btnRefresh").disabled = false;
  $("btnFavToggle").disabled = false;
  renderSelectedMeta();
}

function clearSelection() {
  state.selected = null;
  $("placeName").textContent = "—";
  $("placeMeta").textContent = "未选择地点";
  $("nowDesc").textContent = "—";
  $("nowTemp").textContent = "--°";
  $("nowFeels").textContent = "--";
  $("nowRH").textContent = "--";
  $("nowWind").textContent = "--";
  $("nowPrecip").textContent = "--";
  $("updatedAt").textContent = "—";
  $("lastQueryAt").textContent = "—";
  $("forecast").innerHTML = "";
  $("tz").textContent = "—";
  $("btnRefresh").disabled = true;
  $("btnFavToggle").disabled = true;
  setStatus("ok", "待查询");
  setMessage("");
}

function renderSelectedMeta() {
  const p = state.selected;
  if (!p) return;
  $("placeName").textContent = p.name;
  $("placeMeta").textContent = `${fmtNum(p.latitude, 3)}, ${fmtNum(p.longitude, 3)} · ${p.timezone || "auto"}`;
  $("tz").textContent = p.timezone || "auto";

  const inFav = !!findFavoriteById(p.id);
  $("btnFavToggle").textContent = inFav ? "取消收藏" : "收藏";
}

function renderFavorites() {
  const box = $("favorites");
  box.innerHTML = "";
  if (state.app.favorites.length === 0) {
    const empty = document.createElement("div");
    empty.className = "small muted";
    empty.textContent = "还没有收藏。";
    box.appendChild(empty);
    return;
  }

  for (const p of state.app.favorites) {
    const pill = document.createElement("div");
    pill.className = "pill";
    if (state.selected?.id === p.id) pill.classList.add("is-active");
    pill.setAttribute("role", "button");
    pill.setAttribute("tabindex", "0");
    pill.setAttribute("aria-label", `选择：${p.name}`);

    const name = document.createElement("div");
    name.className = "pill__name";
    name.textContent = p.name;

    const x = document.createElement("div");
    x.className = "pill__x";
    x.setAttribute("role", "button");
    x.setAttribute("tabindex", "0");
    x.setAttribute("aria-label", `取消收藏：${p.name}`);
    x.textContent = "×";

    pill.addEventListener("click", (e) => {
      if (e.target === x) return;
      selectPlace(p, { from: "favorites" });
    });
    pill.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        selectPlace(p, { from: "favorites" });
      }
    });
    x.addEventListener("click", (e) => {
      e.stopPropagation();
      removeFavorite(p.id);
    });
    x.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        e.stopPropagation();
        removeFavorite(p.id);
      }
    });

    pill.appendChild(name);
    pill.appendChild(x);
    box.appendChild(pill);
  }
}

function showSuggest(items) {
  const box = $("suggest");
  box.innerHTML = "";
  state.suggestions.items = items;
  state.suggestions.activeIndex = items.length ? 0 : -1;
  if (!items.length) {
    box.style.display = "none";
    return;
  }

  items.forEach((item, idx) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.setAttribute("role", "option");
    btn.className = "suggest__item";
    if (idx === state.suggestions.activeIndex) btn.classList.add("is-active");

    const name = document.createElement("div");
    name.className = "suggest__name";
    name.textContent = item.name;

    const meta = document.createElement("div");
    meta.className = "suggest__meta";
    meta.textContent = `${fmtNum(item.latitude, 3)}, ${fmtNum(item.longitude, 3)} · ${item.timezone || "auto"}`;

    btn.appendChild(name);
    btn.appendChild(meta);
    btn.addEventListener("mousemove", () => {
      state.suggestions.activeIndex = idx;
      syncSuggestActive();
    });
    btn.addEventListener("click", () => {
      hideSuggest();
      selectPlace(item, { from: "suggest" });
    });

    box.appendChild(btn);
  });

  box.style.display = "block";
}

function hideSuggest() {
  const box = $("suggest");
  box.style.display = "none";
  state.suggestions.items = [];
  state.suggestions.activeIndex = -1;
}

function syncSuggestActive() {
  const box = $("suggest");
  const nodes = Array.from(box.querySelectorAll(".suggest__item"));
  nodes.forEach((n, i) => {
    if (i === state.suggestions.activeIndex) n.classList.add("is-active");
    else n.classList.remove("is-active");
  });
}

async function fetchJson(url, { timeoutMs = TIMEOUT_MS, signal } = {}) {
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), timeoutMs);

  const signals = [];
  if (signal) signals.push(signal);
  signals.push(controller.signal);

  const combined = signals.length === 1 ? signals[0] : anySignal(signals);

  try {
    const res = await fetch(url, { cache: "no-store", signal: combined });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    window.clearTimeout(timeout);
  }
}

function anySignal(signals) {
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  for (const s of signals) {
    if (!s) continue;
    if (s.aborted) {
      controller.abort();
      break;
    }
    s.addEventListener("abort", onAbort, { once: true });
  }
  return controller.signal;
}

async function geocodeRaw(name, signal) {
  const q = name.trim();
  if (!q) return [];

  const url = new URL("https://geocoding-api.open-meteo.com/v1/search");
  url.searchParams.set("name", q);
  url.searchParams.set("count", "8");
  url.searchParams.set("language", "zh");
  url.searchParams.set("format", "json");

  const data = await fetchJson(url.toString(), { signal });
  const results = Array.isArray(data?.results) ? data.results : [];
  return results.map((r) => {
    const latitude = Number(r.latitude);
    const longitude = Number(r.longitude);
    const timezone = typeof r.timezone === "string" ? r.timezone : "auto";
    return {
      id: placeId(latitude, longitude),
      name: normalizePlaceName(r),
      latitude,
      longitude,
      timezone,
    };
  });
}

async function geocodeSuggest(name) {
  if (state.inflight.geocodeSuggestAbort) state.inflight.geocodeSuggestAbort.abort();
  const abort = new AbortController();
  state.inflight.geocodeSuggestAbort = abort;
  return geocodeRaw(name, abort.signal);
}

async function geocodeSearch(name) {
  if (state.inflight.geocodeSearchAbort) state.inflight.geocodeSearchAbort.abort();
  const abort = new AbortController();
  state.inflight.geocodeSearchAbort = abort;
  return geocodeRaw(name, abort.signal);
}

async function fetchWeather(place) {
  if (state.inflight.weatherAbort) state.inflight.weatherAbort.abort();
  const abort = new AbortController();
  state.inflight.weatherAbort = abort;

  const url = new URL("https://api.open-meteo.com/v1/forecast");
  url.searchParams.set("latitude", String(place.latitude));
  url.searchParams.set("longitude", String(place.longitude));
  url.searchParams.set(
    "current",
    "temperature_2m,relative_humidity_2m,apparent_temperature,precipitation,weather_code,wind_speed_10m,wind_direction_10m"
  );
  url.searchParams.set("daily", "temperature_2m_max,temperature_2m_min,precipitation_probability_max,weather_code");
  url.searchParams.set("timezone", place.timezone || "auto");

  return fetchJson(url.toString(), { signal: abort.signal });
}

function fmtDateCN(isoDate) {
  const d = new Date(isoDate + "T00:00:00");
  const w = ["日", "一", "二", "三", "四", "五", "六"][d.getDay()];
  return `${d.getMonth() + 1}/${d.getDate()} 周${w}`;
}

function renderNow(place, data) {
  const cur = data?.current || null;
  const curUnits = data?.current_units || {};

  $("nowDesc").textContent = weatherText(cur?.weather_code);
  $("nowTemp").textContent = `${fmtNum(cur?.temperature_2m, 0)}°`;

  const feelsUnit = curUnits?.apparent_temperature || "°C";
  const rhUnit = curUnits?.relative_humidity_2m || "%";
  const windUnit = curUnits?.wind_speed_10m || "km/h";
  const precipUnit = curUnits?.precipitation || "mm";

  $("nowFeels").textContent = `${fmtNum(cur?.apparent_temperature, 0)}${feelsUnit}`;
  $("nowRH").textContent = `${fmtNum(cur?.relative_humidity_2m, 0)}${rhUnit}`;
  $("nowWind").textContent = `${fmtNum(cur?.wind_speed_10m, 0)}${windUnit} · ${degToDir(cur?.wind_direction_10m)}`;
  $("nowPrecip").textContent = `${fmtNum(cur?.precipitation, 1)}${precipUnit}`;

  $("updatedAt").textContent = cur?.time ? new Date(cur.time).toLocaleString() : new Date().toLocaleString();
  $("tz").textContent = place.timezone || data?.timezone || "auto";
}

function renderForecast(data) {
  const daily = data?.daily || null;
  const dailyUnits = data?.daily_units || {};

  const days = Array.isArray(daily?.time) ? daily.time : [];
  const tmax = Array.isArray(daily?.temperature_2m_max) ? daily.temperature_2m_max : [];
  const tmin = Array.isArray(daily?.temperature_2m_min) ? daily.temperature_2m_min : [];
  const pop = Array.isArray(daily?.precipitation_probability_max) ? daily.precipitation_probability_max : [];
  const codes = Array.isArray(daily?.weather_code) ? daily.weather_code : [];

  const unitTemp = dailyUnits?.temperature_2m_max || "°C";
  const unitPop = dailyUnits?.precipitation_probability_max || "%";

  const box = $("forecast");
  box.innerHTML = "";

  const count = Math.min(7, days.length);
  for (let i = 0; i < count; i++) {
    const row = document.createElement("div");
    row.className = "frow";

    const day = document.createElement("div");
    day.className = "frow__day";
    day.textContent = fmtDateCN(days[i]);

    const desc = document.createElement("div");
    desc.innerHTML = `<div class="frow__num">${weatherText(codes[i])}</div><div class="frow__small">天气</div>`;

    const temp = document.createElement("div");
    temp.innerHTML = `<div class="frow__num">${fmtNum(tmax[i], 0)} / ${fmtNum(tmin[i], 0)}${unitTemp}</div><div class="frow__small">最高 / 最低</div>`;

    const rain = document.createElement("div");
    rain.innerHTML = `<div class="frow__num">${fmtNum(pop[i], 0)}${unitPop}</div><div class="frow__small">降水概率</div>`;

    row.appendChild(day);
    row.appendChild(desc);
    row.appendChild(temp);
    row.appendChild(rain);
    box.appendChild(row);
  }
}

async function refresh() {
  if (!state.selected) return;
  $("btnRefresh").disabled = true;
  setStatus("warn", "获取中");
  setMessage("正在获取天气数据…");
  try {
    const data = await fetchWeather(state.selected);
    renderNow(state.selected, data);
    renderForecast(data);
    setStatus("ok", "已更新");
    setMessage("");
    $("lastQueryAt").textContent = new Date().toLocaleString();
  } catch (e) {
    setStatus("bad", "失败");
    setMessage(`获取失败：${e instanceof Error ? e.message : String(e)}`);
  } finally {
    $("btnRefresh").disabled = false;
  }
}

function selectPlace(place, { from } = {}) {
  const p = {
    id: place.id,
    name: place.name,
    latitude: Number(place.latitude),
    longitude: Number(place.longitude),
    timezone: place.timezone || "auto",
  };

  setSelected(p);
  upsertFavorite(p);
  state.app.lastSelectedId = p.id;
  saveAppState();
  renderFavorites();
  renderSelectedMeta();
  setMessage(from === "favorites" ? "" : "已选择地点，正在更新…");
  refresh();
}

async function searchFirst(name) {
  const q = name.trim();
  if (!q) {
    setMessage("请输入城市/地点名称。");
    return;
  }

  $("btnSearch").disabled = true;
  setStatus("warn", "搜索中");
  setMessage("正在搜索地点…");

  try {
    const results = await geocodeSearch(q);
    if (!results.length) {
      setStatus("bad", "没找到");
      setMessage("没找到结果，试试加上省/国家。");
      hideSuggest();
      return;
    }
    hideSuggest();
    selectPlace(results[0], { from: "search" });
  } catch (e) {
    setStatus("bad", "失败");
    setMessage(`搜索失败：${e instanceof Error ? e.message : String(e)}`);
  } finally {
    $("btnSearch").disabled = false;
  }
}

async function locate() {
  if (!navigator.geolocation) {
    setStatus("bad", "不支持定位");
    setMessage("浏览器不支持 Geolocation。");
    return;
  }

  $("btnLocate").disabled = true;
  setStatus("warn", "定位中");
  setMessage("正在请求定位权限…");

  try {
    const pos = await new Promise((resolve, reject) =>
      navigator.geolocation.getCurrentPosition(resolve, reject, {
        enableHighAccuracy: false,
        timeout: TIMEOUT_MS,
        maximumAge: 5 * 60 * 1000,
      })
    );
    const latitude = pos.coords.latitude;
    const longitude = pos.coords.longitude;
    const p = {
      id: placeId(latitude, longitude),
      name: "我的位置",
      latitude,
      longitude,
      timezone: "auto",
    };
    $("q").value = p.name;
    hideSuggest();
    selectPlace(p, { from: "locate" });
  } catch (e) {
    setStatus("bad", "定位失败");
    const msg =
      e && typeof e === "object" && "message" in e ? String(e.message) : "请检查浏览器定位权限";
    setMessage(`定位失败：${msg}`);
  } finally {
    $("btnLocate").disabled = false;
  }
}

function debounce(fn, waitMs) {
  let t = 0;
  return (...args) => {
    window.clearTimeout(t);
    t = window.setTimeout(() => fn(...args), waitMs);
  };
}

async function updateSuggestForInput() {
  const v = $("q").value.trim();
  const seq = ++state.suggestions.requestSeq;
  if (v.length < 2) {
    hideSuggest();
    return;
  }
  try {
    const results = await geocodeSuggest(v);
    if (seq !== state.suggestions.requestSeq) return;
    showSuggest(results);
  } catch {
    if (seq !== state.suggestions.requestSeq) return;
    hideSuggest();
  }
}

function applyEnvironmentHints() {
  const env = $("envHint");
  const parts = [];

  if (location.protocol === "file:") parts.push("当前以 file:// 打开");

  const secure =
    typeof window.isSecureContext === "boolean"
      ? window.isSecureContext
      : location.protocol === "https:" || location.hostname === "localhost" || location.hostname === "127.0.0.1";

  if (!secure) {
    parts.push("非安全上下文（定位不可用）");
    $("btnLocate").disabled = true;
    $("btnLocate").title = "定位需要 https 或 http://localhost";
  }

  if (parts.length) {
    env.style.display = "inline-flex";
    env.textContent = parts.join(" · ");
  } else {
    env.style.display = "none";
    env.textContent = "";
  }
}

function boot() {
  applyEnvironmentHints();

  const loaded = loadAppState();
  if (loaded) state.app = loaded;
  renderFavorites();

  const initial =
    (state.app.lastSelectedId && findFavoriteById(state.app.lastSelectedId)) ||
    (state.app.favorites.length ? state.app.favorites[0] : null);
  if (initial) {
    $("q").value = initial.name;
    setSelected(initial);
    renderSelectedMeta();
    refresh();
  } else {
    clearSelection();
  }

  $("btnSearch").addEventListener("click", () => searchFirst($("q").value));
  $("btnLocate").addEventListener("click", locate);
  $("btnRefresh").addEventListener("click", refresh);
  $("btnClearFav").addEventListener("click", clearFavorites);

  $("btnFavToggle").addEventListener("click", () => {
    if (!state.selected) return;
    const inFav = !!findFavoriteById(state.selected.id);
    if (inFav) {
      removeFavorite(state.selected.id);
      renderSelectedMeta();
      return;
    }
    upsertFavorite(state.selected);
    state.app.lastSelectedId = state.selected.id;
    saveAppState();
    renderFavorites();
    renderSelectedMeta();
  });

  $("q").addEventListener("input", debounce(updateSuggestForInput, 260));

  $("q").addEventListener("keydown", (e) => {
    const visible = $("suggest").style.display !== "none";
    if (e.key === "Escape") {
      hideSuggest();
      return;
    }
    if (e.key === "Enter") {
      if (visible && state.suggestions.activeIndex >= 0) {
        e.preventDefault();
        const item = state.suggestions.items[state.suggestions.activeIndex];
        if (item) {
          hideSuggest();
          selectPlace(item, { from: "suggest" });
          return;
        }
      }
      hideSuggest();
      searchFirst($("q").value);
      return;
    }
    if (e.key === "ArrowDown" && visible) {
      e.preventDefault();
      state.suggestions.activeIndex = clamp(
        state.suggestions.activeIndex + 1,
        0,
        state.suggestions.items.length - 1
      );
      syncSuggestActive();
      return;
    }
    if (e.key === "ArrowUp" && visible) {
      e.preventDefault();
      state.suggestions.activeIndex = clamp(state.suggestions.activeIndex - 1, 0, state.suggestions.items.length - 1);
      syncSuggestActive();
      return;
    }
  });

  document.addEventListener("click", (e) => {
    const box = $("suggest");
    const field = $("q");
    if (box.style.display === "none") return;
    if (box.contains(e.target) || field.contains(e.target)) return;
    hideSuggest();
  });
}

boot();

