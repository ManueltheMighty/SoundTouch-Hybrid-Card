/**
 * SoundTouch Hybrid Card - standalone Home Assistant Lovelace custom card
 *
 * Example configuration:
 *
 * type: custom:soundtouch-hybrid-card
 * bose_url: /api/hassio_ingress/YOUR-BOSE-INGRESS-TOKEN
 * mass_url: /api/hassio_ingress/YOUR-MASS-INGRESS-TOKEN
 * speakers:
 *   Kitchen: media_player.kitchen_speaker
 *   Living Room: media_player.living_room
 *
 * bose_url / mass_url can also be full external URLs
 * (e.g. http://192.168.1.50:8095), if MASS/Bose run on a
 * different server and are not reachable via HA ingress.
 * In that case the respective server must allow CORS
 * requests from the Home Assistant domain.
 *
 * Optional: mass_config_entry_id - ID of the Music Assistant integration
 * entry. Only needed for the search popup if it cannot be detected
 * automatically (e.g. for non-admin users).
 *
 * The search popup (magnifier button) uses the Home Assistant actions
 * music_assistant.search and music_assistant.play_media and is shown for
 * every speaker that is listed under "speakers".
 *
 * "speakers" maps the name as reported by the Bose backend
 * to the matching Home Assistant media_player entity. This is
 * only needed for the heart ("favorite") button, to read the
 * currently playing media_content_id. If a speaker is not
 * listed here, the heart button is simply hidden for it.
 */

// ---------- Security helpers ----------
// Everything coming from the backend (speaker names, track/artist metadata,
// artwork URLs) is untrusted: it can originate from internet radio metadata,
// Bluetooth/AUX sources or streaming services.

const escapeHtml = (value) =>
  String(value ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;"
  }[c]));

// Returns a normalized http(s) URL (relative URLs are resolved against `base`,
// by default the current origin), or null for anything else
// (javascript:, data:, etc.).
const safeUrl = (value, base = window.location.origin) => {
  if (typeof value !== "string" || !value) return null;
  try {
    const u = new URL(value, base);
    if (u.protocol === "http:" || u.protocol === "https:") return u.href;
  } catch (e) {
    // invalid URL
  }
  return null;
};

// ---- helpers for search results (all fields are untrusted) ----
const nameOf = (v) => (typeof v === "string" ? v : v && typeof v.name === "string" ? v.name : "");

const itemSubtitle = (it, group) => {
  const a = it.artists ?? it.artist;
  let artists = "";
  if (Array.isArray(a)) artists = a.map(nameOf).filter(Boolean).join(", ");
  else artists = nameOf(a);
  const album = nameOf(it.album);
  if (group.type === "track") return [artists, album].filter(Boolean).join(" · ") || group.single;
  if (group.type === "album") return artists || group.single;
  return group.single;
};

// Pictogram for a preset without cover: globe for radio / URL streams
const presetPictogram = (item) => {
  const type = String((item && item.type) || "").toLowerCase();
  return type === "radio" || type === "custom_url" ? GLOBE_ICON : NOTE_ICON;
};

const itemImage = (it) => {
  const first = it.metadata && Array.isArray(it.metadata.images) ? it.metadata.images[0] : null;
  const candidates = [it.image, it.thumb, it.image_url, first];
  for (const c of candidates) {
    const raw = typeof c === "string" ? c : c && typeof c.path === "string" ? c.path : null;
    const url = safeUrl(raw);
    if (url) return url;
  }
  return null;
};

const toNumber = (value, fallback = 0) => {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
};

class SoundtouchHybridCard extends HTMLElement {

  setConfig(config) {
    if (!config.bose_url) {
      throw new Error("bose_url is required (e.g. the Bose add-on's ingress path)");
    }
    this._config = config;
    // Only a validated number ever reaches the stylesheet
    const maxWidth = this._maxWidthPx();
    this.style.setProperty("--sth-max-width", maxWidth ? `${maxWidth}px` : "none");
    this._boseBase = null;
    this._speakers = config.speakers || {};
    this._activeIndex = 0;
    this._devices = [];
    this._presetMap = {};
    this._settings = {};
    this._interacting = false;
    this._likedIds = {};
    this._likePending = {};
    this._likeError = {};

    if (!this.shadowRoot) {
      this.attachShadow({ mode: "open" });
      this._buildBaseDom();
    }
  }

  set hass(hass) {
    this._hass = hass;
    // Only re-render if we already have device data, and not while the
    // user is actively dragging a slider (hass updates for unrelated
    // entities would otherwise reset the slider mid-drag).
    if (this._devices.length && !this._interacting) this._render();
  }

  // Height in the masonry view (1 = 50px). The card is square by default.
  getCardSize() {
    const width = Math.min(this.offsetWidth || 360, this._maxWidthPx() || Infinity);
    return Math.max(4, Math.ceil(width / 50));
  }

  // Configured maximum width in px, or 0 for "no limit"
  _maxWidthPx() {
    const mw = this._config ? this._config.max_width : undefined;
    if (mw === undefined || mw === null || mw === "") return 480;
    const n = Number(mw);
    if (!Number.isFinite(n) || n < 0) return 480; // invalid value: use the default
    return n; // 0 = no limit
  }

  connectedCallback() {
    this._loadStatus();
    this._loadPresetMap();
    this._loadSettings();
    this._pollTimer = setInterval(() => this._loadStatus(), 2000);
  }

  disconnectedCallback() {
    if (this._pollTimer) clearInterval(this._pollTimer);
    if (this._searchDlg) this._closeSearch();
  }

  // ---------- Backend communication ----------

  // Images delivered by the Hybrid app (cover art, preset images) may be
  // relative to the Hybrid app, not to Home Assistant. Resolve them against
  // the configured bose_url.
  _boseBaseUrl() {
    if (!this._boseBase) {
      try {
        this._boseBase = new URL(this._config.bose_url.replace(/\/$/, "") + "/", window.location.origin).href;
      } catch (e) {
        this._boseBase = window.location.origin + "/";
      }
    }
    return this._boseBase;
  }

  // Resolves an image address delivered by the Hybrid app. Paths such as
  // "/api/manager/proxy_image?..." are meant relative to the Hybrid app itself,
  // so they are kept below the configured bose_url (this matters when bose_url
  // is a Home Assistant ingress path). Absolute http(s) URLs are used as is.
  _boseImageUrl(value) {
    if (typeof value !== "string") return null;
    const rel = /^\/(?!\/)/.test(value) ? value.slice(1) : value;
    return safeUrl(rel, this._boseBaseUrl());
  }

  async _boseFetch(path, options) {
    const base = this._config.bose_url.replace(/\/$/, "");
    return fetch(`${base}/${path}`, options);
  }

  async _massFetch(command, args) {
    const base = this._config.mass_url ? this._config.mass_url.replace(/\/$/, "") : null;
    if (!base) {
      console.warn("soundtouch-hybrid-card: mass_url not configured, cannot set favorite");
      return Promise.resolve();
    }
    const res = await fetch(`${base}/api`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message_id: "1", command, args })
    });
    if (!res.ok) {
      console.warn(`soundtouch-hybrid-card: Music Assistant answered ${res.status} for ${command}`);
    }
    return res;
  }

  async _loadStatus() {
    if (this._interacting) return;
    try {
      const res = await this._boseFetch("api/status");
      this._devices = await res.json();
      this._render();
    } catch (e) {
      console.error("soundtouch-hybrid-card: could not load status", e);
    }
  }

  async _loadPresetMap() {
    try {
      const res = await this._boseFetch("api/manager/library");
      if (!res.ok) return;
      const items = await res.json();
      const map = {};
      for (const item of items) {
        if (item.slot > 0) {
          if (item.speakerIp) {
            map[item.speakerIp + "_" + item.slot] = item;
          } else {
            map["_" + item.slot] = item;
          }
        }
      }
      this._presetMap = map;
      this._render();
    } catch (e) {
      console.error("soundtouch-hybrid-card: could not load preset map", e);
    }
  }

  async _loadSettings() {
    try {
      const res = await this._boseFetch("api/admin/settings");
      if (!res.ok) return;
      this._settings = await res.json();
      this._render();
    } catch (e) {
      console.error("soundtouch-hybrid-card: could not load settings", e);
    }
  }

  async _sendKey(ip, key) {
    await this._boseFetch("api/key", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ip, key })
    });
    setTimeout(() => this._loadStatus(), 600);
  }

  async _sendVolume(ip, value) {
    await this._boseFetch("api/volume", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ip, value })
    });
  }

  async _sendGroupVolume(masterIp, delta) {
    await this._boseFetch("api/zone_volume", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ masterIp, delta })
    });
  }

  async _sendJoin(slaveIp) {
    const candidates = this._devices.filter(d =>
      d.ip !== slaveIp && d.online && !d.isStandby
    );
    const body = { slaveIp };
    if (candidates.length === 1) body.targetMasterIp = candidates[0].ip;
    await this._boseFetch("api/join", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    });
    setTimeout(() => this._loadStatus(), 600);
  }

  // media_content_id of the song currently playing on the given speaker
  _currentMediaId(deviceName) {
    const entityId = this._speakers[deviceName];
    if (!entityId || !this._hass) return null;
    const state = this._hass.states[entityId];
    return (state && state.attributes && state.attributes.media_content_id) || null;
  }

  // Identifies the current song, used to remember which song was liked.
  // Falls back to title + artist if the entity exposes no media_content_id.
  _likeKey(deviceName) {
    const id = this._currentMediaId(deviceName);
    if (id) return id;
    const dev = this._devices.find((x) => x.name === deviceName);
    return dev && dev.track ? `${dev.track}|${dev.artist || ""}` : null;
  }

  // The Music Assistant integration creates a "Favorite current song" button
  // for every player. Find the one that belongs to the given media player.
  _favoriteButtonFor(entityId) {
    const hass = this._hass;
    if (!hass || !entityId) return null;
    const registry = hass.entities || {};
    const deviceId = registry[entityId] && registry[entityId].device_id;
    if (deviceId) {
      for (const [id, entry] of Object.entries(registry)) {
        if (id.startsWith("button.") && entry.device_id === deviceId &&
            (entry.translation_key === "favorite_now_playing" || /favorite|favourite/i.test(id))) {
          return id;
        }
      }
    }
    // Naming convention fallback: button.<player>_favorite_current_song
    const guess = `button.${entityId.split(".")[1]}_favorite_current_song`;
    return hass.states && hass.states[guess] ? guess : null;
  }

  // Returns true if the song was added. Throws if the request failed.
  async _addFavorite(deviceName) {
    const entityId = this._speakers[deviceName];
    if (!entityId || !this._hass) return false;

    // Preferred: press the button entity through Home Assistant
    // (no extra URL, no CORS, no separate login).
    const button = this._favoriteButtonFor(entityId);
    if (button) {
      await this._hass.callService("button", "press", {}, { entity_id: button });
      return true;
    }

    // Fallback: talk to the Music Assistant API directly (needs mass_url)
    const mediaId = this._currentMediaId(deviceName);
    if (!mediaId) {
      console.warn("soundtouch-hybrid-card: no favorite button and no media_content_id found for", deviceName);
      return false;
    }
    const res = await this._massFetch("music/favorites/add_item", { item: mediaId });
    return !!(res && res.ok);
  }

  // Shuffle state / support as reported by the speaker's media player entity
  _shuffleInfo(deviceName) {
    const entityId = this._speakers[deviceName];
    const state = entityId && this._hass && this._hass.states[entityId];
    if (!state) return { supported: false, on: false };
    const attrs = state.attributes || {};
    const SHUFFLE_SET = 32768; // MediaPlayerEntityFeature.SHUFFLE_SET
    const supported = attrs.supported_features === undefined || (attrs.supported_features & SHUFFLE_SET) !== 0;
    return { supported, on: !!attrs.shuffle };
  }

  async _toggleShuffle(deviceName) {
    const entityId = this._speakers[deviceName];
    if (!entityId || !this._hass) return;
    const { on } = this._shuffleInfo(deviceName);
    try {
      await this._hass.callService("media_player", "shuffle_set", { shuffle: !on }, { entity_id: entityId });
    } catch (e) {
      console.warn("soundtouch-hybrid-card: could not change shuffle mode", e);
    }
  }

  _isLiked(deviceName) {
    const key = this._likeKey(deviceName);
    return !!key && this._likedIds[deviceName] === key;
  }

  // ---------- UI ----------

  _buildBaseDom() {
    const style = document.createElement("style");
    style.textContent = CARD_CSS;
    this.shadowRoot.appendChild(style);

    this._cardEl = document.createElement("div");
    this._cardEl.className = "card";
    this.shadowRoot.appendChild(this._cardEl);

    // The search popup lives next to (not inside) the card element, because
    // the card element is re-rendered every couple of seconds.
    this._buildSearchDialog();
  }

  // ---------- Search popup ----------

  _buildSearchDialog() {
    const dlg = document.createElement("dialog");
    dlg.className = "search-dlg";
    dlg.innerHTML = `
      <div class="dlg">
        <div class="dlg-head">
          <input type="search" class="dlg-input" placeholder="Search songs, albums, artists…"
                 autocomplete="off" autocapitalize="off" spellcheck="false" enterkeyhint="search">
          <span class="dlg-head-title" hidden>Playlists</span>
          <button type="button" class="dlg-close" aria-label="Close">${CLOSE_ICON}</button>
        </div>
        <div class="dlg-tabs" role="tablist" hidden>
          <button type="button" class="dlg-tab active" role="tab" aria-selected="true" data-tab="search">Search</button>
          <button type="button" class="dlg-tab" role="tab" aria-selected="false" data-tab="playlists">Playlists</button>
        </div>
        <div class="dlg-target"></div>
        <div class="dlg-addto" hidden>
          <label for="dlg-addto-select">Add songs to</label>
          <select class="dlg-addto-select" id="dlg-addto-select"></select>
        </div>
        <div class="dlg-notice" hidden></div>
        <div class="dlg-body"></div>
      </div>`;
    this.shadowRoot.appendChild(dlg);

    this._searchDlg = dlg;
    this._searchInput = dlg.querySelector(".dlg-input");
    this._searchTargetEl = dlg.querySelector(".dlg-target");
    this._searchBody = dlg.querySelector(".dlg-body");
    this._searchSeq = 0;
    this._searchTimer = null;
    this._searchLastQuery = "";
    this._lastSearchData = null;

    // playlist state
    this._tab = "search";
    this._playlists = null;
    this._playlistsError = null;
    this._playlistsLoading = null;
    this._targetPlaylist = null;
    this._addedKeys = new Set();
    this._plTracks = new Map();
    this._plView = null;
    this._plSeq = 0;
    this._noticeTimer = null;
    this._headTitle = dlg.querySelector(".dlg-head-title");
    this._searchTabs = dlg.querySelector(".dlg-tabs");
    this._addToWrap = dlg.querySelector(".dlg-addto");
    this._addToSelect = dlg.querySelector(".dlg-addto-select");
    this._noticeEl = dlg.querySelector(".dlg-notice");
    dlg.querySelectorAll(".dlg-tab").forEach((b) =>
      b.addEventListener("click", () => this._setTab(b.dataset.tab)));
    this._addToSelect.addEventListener("change", () => {
      const pl = (this._playlists || []).find((x) => String(x.item_id) === this._addToSelect.value);
      this._targetPlaylist = pl || null;
      if (this._lastSearchData) this._renderSearchResults(this._lastSearchData);
    });

    dlg.querySelector(".dlg-close").addEventListener("click", () => this._closeSearch());
    // Click on the backdrop (the dialog element itself) closes the popup
    dlg.addEventListener("click", (e) => { if (e.target === dlg) this._closeSearch(); });
    this._searchInput.addEventListener("input", () => {
      clearTimeout(this._searchTimer);
      const q = this._searchInput.value.trim();
      if (q.length < 2) {
        this._searchSeq++;
        this._lastSearchData = null;
        this._setSearchStatus("Type at least 2 characters to search.");
        return;
      }
      this._searchTimer = setTimeout(() => this._runSearch(q), 350);
    });
    this._searchInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        clearTimeout(this._searchTimer);
        const q = this._searchInput.value.trim();
        if (q.length >= 2) this._runSearch(q);
      }
    });
    this._setSearchStatus("Search your music library and streaming services.");
  }

  _openSearch(speakerName) {
    this._searchTarget = speakerName;
    this._searchTargetEl.textContent = `Play on ${speakerName}`;
    this._searchTabs.hidden = !this._playlistsEnabled();
    this._setTab("search");
    if (this._playlistsEnabled()) this._loadPlaylists();
    if (typeof this._searchDlg.showModal === "function") {
      if (!this._searchDlg.open) this._searchDlg.showModal();
    } else {
      this._searchDlg.setAttribute("open", "");
    }
    requestAnimationFrame(() => {
      this._searchInput.focus();
      this._searchInput.select();
    });
  }

  _closeSearch() {
    clearTimeout(this._searchTimer);
    this._searchSeq++;
    this._hideNotice();
    if (typeof this._searchDlg.close === "function") {
      if (this._searchDlg.open) this._searchDlg.close();
    } else {
      this._searchDlg.removeAttribute("open");
    }
  }

  _statusEl(text, isError = false) {
    const el = document.createElement("div");
    el.className = "dlg-status" + (isError ? " error" : "");
    el.textContent = text;
    return el;
  }

  _setSearchStatus(text, isError = false) {
    this._searchBody.replaceChildren(this._statusEl(text, isError));
  }

  _showNotice(text, isError = false) {
    clearTimeout(this._noticeTimer);
    this._noticeEl.textContent = text;
    this._noticeEl.classList.toggle("error", isError);
    this._noticeEl.hidden = false;
    this._noticeTimer = setTimeout(() => this._hideNotice(), 6000);
  }

  _hideNotice() {
    clearTimeout(this._noticeTimer);
    if (this._noticeEl) this._noticeEl.hidden = true;
  }

  // ---------- Playlists (Music Assistant API, needs mass_url) ----------

  _playlistsEnabled() {
    return !!(this._config && this._config.mass_url);
  }

  _userError(message, extra = {}) {
    const e = new Error(message);
    e.userMessage = message;
    return Object.assign(e, extra);
  }

  // Calls a Music Assistant API command and returns the parsed result.
  // Errors carry a message that is safe to show to the user.
  async _massJson(command, args) {
    let res;
    try {
      res = await this._massFetch(command, args);
    } catch (e) {
      throw this._userError("Could not reach Music Assistant. Check mass_url (a direct address also needs CORS to be allowed).", { network: true });
    }
    if (!res) throw this._userError("mass_url is not configured.", { network: true });
    if (res.status === 401 || res.status === 403) {
      throw this._userError(`Music Assistant requires a login (HTTP ${res.status}). Use the ingress path of Music Assistant as mass_url. The card does not store access tokens.`, { authError: true });
    }
    let body = null;
    try { body = await res.json(); } catch (e) { /* no JSON body */ }
    if (!res.ok) {
      const detail = body && (body.details || body.error || body.message);
      throw this._userError(`Music Assistant answered ${res.status}${detail ? `: ${String(detail).slice(0, 160)}` : ""}`);
    }
    return body;
  }

  async _loadPlaylists(force = false) {
    if (!this._playlistsEnabled()) return;
    if (this._playlists && !force) return;
    if (this._playlistsLoading) return this._playlistsLoading;
    this._playlistsLoading = (async () => {
      try {
        const data = await this._massJson("music/playlists/library_items", { limit: 500 });
        const list = Array.isArray(data) ? data : data && Array.isArray(data.items) ? data.items : [];
        this._playlists = list
          .filter((pl) => pl && pl.item_id !== undefined && pl.item_id !== null && typeof pl.name === "string")
          .sort((a, b) => a.name.localeCompare(b.name));
        this._playlistsError = null;
      } catch (e) {
        console.error("soundtouch-hybrid-card: could not load playlists", e);
        this._playlists = null;
        this._playlistsError = e.userMessage || "Could not load the playlists.";
      } finally {
        this._playlistsLoading = null;
        this._refreshAddTo();
        if (this._tab === "playlists" && !this._plView) this._renderPlaylistsView();
      }
    })();
    return this._playlistsLoading;
  }

  // "Add songs to" selector in the search tab
  _refreshAddTo() {
    const show = this._playlistsEnabled() && this._tab === "search" && !!this._playlists;
    this._addToWrap.hidden = !show;
    if (!show) return;
    const sel = this._addToSelect;
    const editable = this._playlists.filter((pl) => pl.is_editable !== false);
    sel.replaceChildren(new Option("Choose a playlist…", ""));
    for (const pl of editable) sel.add(new Option(pl.name, String(pl.item_id)));
    const keep = this._targetPlaylist &&
      editable.find((pl) => String(pl.item_id) === String(this._targetPlaylist.item_id));
    this._targetPlaylist = keep || null;
    sel.value = keep ? String(keep.item_id) : "";
  }

  _setTab(tab) {
    this._tab = tab;
    this._searchDlg.classList.toggle("mode-playlists", tab === "playlists");
    this._searchDlg.querySelectorAll(".dlg-tab").forEach((b) => {
      const on = b.dataset.tab === tab;
      b.classList.toggle("active", on);
      b.setAttribute("aria-selected", String(on));
    });
    this._searchInput.hidden = tab !== "search";
    this._headTitle.hidden = tab === "search";
    this._hideNotice();
    this._refreshAddTo();
    if (tab === "search") {
      if (this._lastSearchData) this._renderSearchResults(this._lastSearchData);
      else this._setSearchStatus("Search your music library and streaming services.");
      requestAnimationFrame(() => this._searchInput.focus());
    } else {
      this._renderPlaylistsView();
      this._loadPlaylists();
    }
  }

  _buildThumb(it) {
    const thumb = document.createElement("span");
    thumb.className = "res-thumb";
    const imgUrl = itemImage(it);
    if (imgUrl) {
      const img = document.createElement("img");
      img.alt = "";
      img.loading = "lazy";
      img.addEventListener("error", () => { img.remove(); thumb.innerHTML = NOTE_ICON; });
      img.src = imgUrl;
      thumb.appendChild(img);
    } else {
      thumb.innerHTML = NOTE_ICON;
    }
    return thumb;
  }

  _buildTextBlock(title, subtitle) {
    const text = document.createElement("span");
    text.className = "res-text";
    const t = document.createElement("span");
    t.className = "res-title";
    t.textContent = title;
    const sub = document.createElement("span");
    sub.className = "res-sub";
    sub.textContent = subtitle;
    text.append(t, sub);
    return text;
  }

  _useAsTarget(pl) {
    this._targetPlaylist = pl;
    this._setTab("search");
    this._showNotice(`Adding songs to “${pl.name}”. Search for a song and tap +.`);
  }

  _renderPlaylistsView() {
    this._plView = null;
    this._plSeq++;
    const body = this._searchBody;
    body.replaceChildren();

    const form = document.createElement("form");
    form.className = "dlg-create";
    const input = document.createElement("input");
    input.type = "text";
    input.className = "dlg-create-input";
    input.placeholder = "New playlist name";
    input.maxLength = 100;
    input.autocomplete = "off";
    input.setAttribute("aria-label", "New playlist name");
    const btn = document.createElement("button");
    btn.type = "submit";
    btn.className = "dlg-btn";
    btn.textContent = "Create";
    form.append(input, btn);
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const name = input.value.trim().slice(0, 100);
      if (!name) return;
      btn.disabled = true;
      try {
        const created = await this._createPlaylist(name);
        if (created) this._targetPlaylist = created;
        this._refreshAddTo();
        this._renderPlaylistsView();
        this._showNotice(`Playlist “${name}” created. Use “Add songs” to fill it.`);
      } catch (err) {
        console.error("soundtouch-hybrid-card: could not create playlist", err);
        this._showNotice(err.userMessage || "Could not create the playlist.", true);
        btn.disabled = false;
      }
    });
    body.appendChild(form);

    if (this._playlistsError) {
      body.appendChild(this._statusEl(this._playlistsError, true));
      return;
    }
    if (!this._playlists) {
      body.appendChild(this._statusEl("Loading playlists…"));
      return;
    }
    if (!this._playlists.length) {
      body.appendChild(this._statusEl("No playlists yet. Create one above."));
      return;
    }

    for (const pl of this._playlists) {
      const editable = pl.is_editable !== false;
      const row = document.createElement("div");
      row.className = "res";
      const main = document.createElement("button");
      main.type = "button";
      main.className = "res-main";
      main.append(this._buildThumb(pl), this._buildTextBlock(pl.name, editable ? "Playlist" : "Playlist · read-only"));
      main.addEventListener("click", () => this._openPlaylist(pl));
      row.appendChild(main);
      if (editable) {
        const add = document.createElement("button");
        add.type = "button";
        add.className = "res-add";
        add.title = `Add songs to “${pl.name}”`;
        add.setAttribute("aria-label", add.title);
        add.innerHTML = PLUS_ICON;
        add.addEventListener("click", () => this._useAsTarget(pl));
        row.appendChild(add);
      }
      body.appendChild(row);
    }
  }

  async _createPlaylist(name) {
    const created = await this._massJson("music/playlists/create_playlist", { name });
    await this._loadPlaylists(true);
    if (created && created.item_id !== undefined && created.item_id !== null) {
      const found = (this._playlists || []).find((x) => String(x.item_id) === String(created.item_id));
      return found || created;
    }
    return null;
  }

  async _playlistTracks(pl) {
    const key = String(pl.item_id);
    if (this._plTracks.has(key)) return this._plTracks.get(key);
    const provider = pl.provider || "library";
    let data;
    try {
      data = await this._massJson("music/playlists/playlist_tracks", {
        item_id: pl.item_id, provider_instance_id_or_domain: provider
      });
    } catch (e) {
      if (e.authError || e.network) throw e;
      // The name of this argument differs between Music Assistant versions
      data = await this._massJson("music/playlists/playlist_tracks", {
        item_id: pl.item_id, provider_instance_or_domain: provider
      });
    }
    const tracks = Array.isArray(data) ? data : data && Array.isArray(data.items) ? data.items : [];
    this._plTracks.set(key, tracks);
    return tracks;
  }

  async _openPlaylist(pl) {
    this._plView = pl;
    const seq = ++this._plSeq;
    const body = this._searchBody;
    body.replaceChildren();

    const head = document.createElement("div");
    head.className = "dlg-detail-head";
    const back = document.createElement("button");
    back.type = "button";
    back.className = "dlg-btn";
    back.textContent = "‹ Playlists";
    back.addEventListener("click", () => this._renderPlaylistsView());
    const title = document.createElement("span");
    title.className = "dlg-detail-title";
    title.textContent = pl.name;
    head.append(back, title);

    const actions = document.createElement("div");
    actions.className = "dlg-detail-actions";
    if (typeof pl.uri === "string" && pl.uri) {
      const play = document.createElement("button");
      play.type = "button";
      play.className = "dlg-btn";
      play.textContent = "▶ Play";
      play.addEventListener("click", () => this._playMedia(pl.uri, "playlist", play));
      actions.appendChild(play);
    }
    if (pl.is_editable !== false) {
      const add = document.createElement("button");
      add.type = "button";
      add.className = "dlg-btn";
      add.textContent = "+ Add songs";
      add.addEventListener("click", () => this._useAsTarget(pl));
      actions.appendChild(add);
    }

    const list = document.createElement("div");
    list.className = "dlg-detail-list";
    list.appendChild(this._statusEl("Loading tracks…"));
    body.append(head, actions, list);

    try {
      const tracks = await this._playlistTracks(pl);
      if (seq !== this._plSeq) return;
      list.replaceChildren();
      if (!tracks.length) {
        list.appendChild(this._statusEl("This playlist is empty."));
        return;
      }
      const group = { type: "track", single: "Track" };
      for (const tr of tracks) {
        if (!tr || typeof tr !== "object") continue;
        const row = document.createElement("div");
        row.className = "res";
        const main = document.createElement("button");
        main.type = "button";
        main.className = "res-main";
        main.append(this._buildThumb(tr), this._buildTextBlock(String(tr.name ?? tr.title ?? "Unknown"), itemSubtitle(tr, group)));
        if (typeof tr.uri === "string" && tr.uri) {
          main.addEventListener("click", () => this._playMedia(tr.uri, "track", row));
        } else {
          main.disabled = true;
        }
        row.appendChild(main);
        list.appendChild(row);
      }
    } catch (e) {
      if (seq !== this._plSeq) return;
      console.error("soundtouch-hybrid-card: could not load playlist tracks", e);
      list.replaceChildren(this._statusEl(e.userMessage || "Could not load the tracks of this playlist.", true));
    }
  }

  async _addTrackToTarget(uri, btn) {
    const pl = this._targetPlaylist;
    if (!pl || typeof uri !== "string" || !uri) return;
    const key = `${pl.item_id}|${uri}`;
    if (this._addedKeys.has(key)) return;
    btn.disabled = true;
    btn.classList.add("busy");
    try {
      await this._massJson("music/playlists/add_playlist_tracks", { db_playlist_id: pl.item_id, uris: [uri] });
      this._addedKeys.add(key);
      this._plTracks.delete(String(pl.item_id));
      btn.classList.remove("busy");
      btn.classList.add("done");
      btn.title = `Added to “${pl.name}”`;
      btn.innerHTML = CHECK_ICON;
    } catch (e) {
      console.error("soundtouch-hybrid-card: could not add the song", e);
      btn.disabled = false;
      btn.classList.remove("busy");
      this._showNotice(e.userMessage || "Could not add the song to the playlist.", true);
    }
  }

  async _getMaEntryId() {
    if (this._config.mass_config_entry_id) return this._config.mass_config_entry_id;
    if (this._maEntryId) return this._maEntryId;
    const entries = await this._hass.callWS({ type: "config_entries/get", domain: "music_assistant" });
    const list = Array.isArray(entries) ? entries : [];
    const entry = list.find((e) => e.domain === "music_assistant" && e.state === "loaded") || list[0];
    if (!entry) {
      const err = new Error("The Music Assistant integration was not found in Home Assistant.");
      err.userMessage = err.message;
      throw err;
    }
    this._maEntryId = entry.entry_id;
    return this._maEntryId;
  }

  async _searchMedia(query) {
    let entryId;
    try {
      entryId = await this._getMaEntryId();
    } catch (e) {
      if (e.userMessage) throw e;
      const err = new Error("Could not look up the Music Assistant integration. Set mass_config_entry_id in the card configuration.");
      err.userMessage = err.message;
      throw err;
    }
    const res = await this._hass.callWS({
      type: "call_service",
      domain: "music_assistant",
      service: "search",
      service_data: {
        config_entry_id: entryId,
        name: query,
        media_type: ["track", "album", "artist", "playlist", "radio"],
        limit: 5
      },
      return_response: true
    });
    return (res && res.response) || res || {};
  }

  async _runSearch(query) {
    if (!this._hass) return;
    const seq = ++this._searchSeq;
    this._searchLastQuery = query;
    // Only touch the popup content while the search tab is showing. If the
    // user switched to the playlists tab in the meantime, the result is kept
    // and shown when they come back.
    const visible = () => this._tab === "search";
    if (visible()) this._setSearchStatus("Searching…");
    try {
      const data = await this._searchMedia(query);
      if (seq !== this._searchSeq) return; // a newer search replaced this one
      this._lastSearchData = data;
      if (visible()) this._renderSearchResults(data);
    } catch (e) {
      if (seq !== this._searchSeq) return;
      console.error("soundtouch-hybrid-card: search failed", e);
      if (visible()) this._setSearchStatus(e.userMessage || "Search failed. Check that Music Assistant is running.", true);
    }
  }

  _renderSearchResults(data) {
    const groups = [
      { key: "tracks", label: "Tracks", type: "track", single: "Track" },
      { key: "albums", label: "Albums", type: "album", single: "Album" },
      { key: "artists", label: "Artists", type: "artist", single: "Artist" },
      { key: "playlists", label: "Playlists", type: "playlist", single: "Playlist" },
      { key: "radio", label: "Radio", type: "radio", single: "Radio" }
    ];
    this._searchBody.replaceChildren();
    let total = 0;

    for (const g of groups) {
      const items = (Array.isArray(data[g.key]) ? data[g.key] : []).filter(
        (it) => it && typeof it.uri === "string" && it.uri
      );
      if (!items.length) continue;
      total += items.length;

      const heading = document.createElement("div");
      heading.className = "dlg-heading";
      heading.textContent = g.label;
      this._searchBody.appendChild(heading);

      for (const it of items) {
        const row = document.createElement("div");
        row.className = "res";

        const main = document.createElement("button");
        main.type = "button";
        main.className = "res-main";
        main.append(
          this._buildThumb(it),
          this._buildTextBlock(String(it.name ?? it.title ?? it.uri), itemSubtitle(it, g))
        );
        main.addEventListener("click", () => this._playMedia(it.uri, g.type, row));
        row.appendChild(main);

        // "+" adds a track to the chosen playlist
        if (g.type === "track" && this._playlistsEnabled() && this._targetPlaylist) {
          const pl = this._targetPlaylist;
          const done = this._addedKeys.has(`${pl.item_id}|${it.uri}`);
          const add = document.createElement("button");
          add.type = "button";
          add.className = "res-add" + (done ? " done" : "");
          add.title = done ? `Added to “${pl.name}”` : `Add to “${pl.name}”`;
          add.setAttribute("aria-label", add.title);
          add.innerHTML = done ? CHECK_ICON : PLUS_ICON;
          add.disabled = done;
          add.addEventListener("click", () => this._addTrackToTarget(it.uri, add));
          row.appendChild(add);
        }
        this._searchBody.appendChild(row);
      }
    }

    if (!total) this._setSearchStatus(`No results for “${this._searchLastQuery}”.`);
  }

  // In the search tab the message replaces the results; in the playlist views
  // it is shown as a notice so the playlist stays on screen.
  _playbackProblem(message) {
    if (this._tab === "search") this._setSearchStatus(message, true);
    else this._showNotice(message, true);
  }

  async _playMedia(uri, mediaType, row) {
    const entityId = this._speakers[this._searchTarget];
    if (!entityId || !this._hass) {
      this._playbackProblem("This speaker is not mapped to a Home Assistant entity (see “speakers” in the card configuration).");
      return;
    }
    row.classList.add("busy");
    try {
      await this._hass.callService(
        "music_assistant", "play_media",
        { media_id: uri, media_type: mediaType },
        { entity_id: entityId }
      );
      this._closeSearch();
      setTimeout(() => this._loadStatus(), 1500);
    } catch (e) {
      console.error("soundtouch-hybrid-card: could not start playback", e);
      row.classList.remove("busy");
      const msg = (e && e.message) ? e.message : "Could not start playback.";
      this._playbackProblem(`Could not start playback: ${msg}`);
    }
  }

  _cycle(direction) {
    if (!this._devices.length) return;
    this._activeIndex = (this._activeIndex + direction + this._devices.length) % this._devices.length;
    this._render();
  }

  _renderPresetRow(d, nums, extraClass) {
    const cells = nums.map(n => {
      const active = d.activePreset === n;
      const item = this._presetMap[d.ip + "_" + n] || this._presetMap["_" + n];
      const hasImage = !!(item && item.image && item.image !== "custom_url" && this._boseImageUrl(item.image));
      // The image URL is NOT interpolated here; it is assigned via the DOM
      // property in _applyPresetImages() after rendering.
      let inner;
      if (hasImage) {
        inner = `<img class="preset-img" data-n="${n}" alt="">
           <span class="preset-num-badge">${n}</span>`;
      } else if (item) {
        // Assigned preset without a usable cover: show a pictogram like the
        // Hybrid app does (globe for radio/URL streams, note for the rest)
        inner = `<span class="preset-picto">${presetPictogram(item)}</span>
           <span class="preset-num-badge">${n}</span>`;
      } else {
        inner = `<span class="preset-num-fallback">${n}</span>`;
      }
      return `<button class="preset ${item ? "" : "preset-empty"} ${active ? "active" : ""}" data-preset="${n}">${inner}</button>`;
    }).join("");
    return `<div class="presets ${extraClass || ""}">${cells}</div>`;
  }

  _render() {
    if (!this._devices.length) {
      this._cardEl.innerHTML = `<div class="empty">No speakers found</div>`;
      return;
    }
    if (this._activeIndex >= this._devices.length) this._activeIndex = 0;
    const d = this._devices[this._activeIndex];

    if (!d.online) {
      this._cardEl.innerHTML = `
        <div class="nav">
          <button class="arrow" data-dir="-1">‹</button>
          <span class="name">${escapeHtml(d.name)} (Offline)</span>
          <button class="arrow" data-dir="1">›</button>
        </div>
        <div class="offline-msg">Offline</div>
      `;
      this._bindNav();
      return;
    }

    const isStandby = d.isStandby;
    const artUrl = d.art && d.art !== "custom_url" ? this._boseImageUrl(d.art) : null;
    const hasArt = !!artUrl;
    const showHeart = !!this._speakers[d.name];
    const volume = toNumber(d.volume);
    const showSync = true;

    const source = (d.source || "").toUpperCase();
    let stateIconHtml = "";
    if (!hasArt) {
      if (isStandby) {
        stateIconHtml = SOUNDWAVE_ICON;
      } else if (source.includes("BLUETOOTH")) {
        stateIconHtml = BLUETOOTH_ICON;
      } else if (source.includes("AUX")) {
        stateIconHtml = `<span class="state-icon-text">AUX</span>`;
      }
    }

    this._cardEl.style.backgroundImage = hasArt
      ? `url("${artUrl.replace(/["\\\n\r]/g, encodeURIComponent)}")`
      : "none";
    this._cardEl.classList.toggle("has-bg-art", hasArt);
    this._cardEl.classList.toggle("controls-playing", hasArt);

    const basePresetsHtml = this._renderPresetRow(d, [1, 2, 3, 4, 5, 6]);
    const extPresetsHtml = this._settings.doubleTapPresets
      ? this._renderPresetRow(d, [11, 22, 33, 44, 55, 66], "presets-ext")
      : "";

    const isGroupMaster = d.zone && d.zone.master === d.mac;
    const members = isGroupMaster
      ? this._devices.filter(dev => dev.zone && dev.zone.master === d.mac)
      : [];
    const groupMaxVolume = members.length
      ? Math.max(volume, ...members.map(m => toNumber(m.volume)))
      : 0;

    this._cardEl.innerHTML = `
      ${stateIconHtml ? `<div class="state-icon">${stateIconHtml}</div>` : ""}
      <div class="shadow-top"></div>
      <div class="shadow-bottom"></div>

      <div class="nav">
        <button class="arrow" data-dir="-1">‹</button>
        <span class="name">${escapeHtml(d.name)}</span>
        <button class="arrow" data-dir="1">›</button>
      </div>

      <div class="playing-info">
        <div class="meta">
          <div class="title-row">
            <span class="track">${isStandby ? "Off" : escapeHtml(d.track || d.source || "")}</span>
            <div class="title-actions">
              ${showHeart ? `<button class="search-btn" title="Search music">${SEARCH_ICON}</button>` : ""}
              ${showHeart && !isStandby && this._shuffleInfo(d.name).supported ? (() => {
                const on = this._shuffleInfo(d.name).on;
                return `<button class="shuffle-btn ${on ? "on" : ""}" aria-pressed="${on}" title="${on ? "Shuffle on" : "Shuffle off"}">${SHUFFLE_ICON}</button>`;
              })() : ""}
              ${showHeart && !isStandby ? (() => {
                const liked = this._isLiked(d.name);
                const pending = !!this._likePending[d.name];
                const failed = !!this._likeError[d.name];
                return `<button class="heart ${liked ? "liked" : ""} ${pending ? "pending" : ""} ${failed ? "error" : ""}" title="${failed ? "Could not add to favorites" : liked ? "Added to favorites" : "Add to favorites"}">${liked ? HEART_FILLED_ICON : HEART_OUTLINE_ICON}</button>`;
              })() : ""}
            </div>
          </div>
          <span class="artist">${isStandby ? "" : escapeHtml(d.artist || "")}</span>
        </div>
      </div>

      <div class="controls">
        <button class="btn power ${!isStandby ? "on" : ""}" data-action="power">${POWER_ICON}</button>
        <button class="btn" data-action="prev" ${isStandby ? "disabled" : ""}>⏮</button>
        <button class="btn" data-action="playpause" ${isStandby ? "disabled" : ""}>⏯</button>
        <button class="btn" data-action="next" ${isStandby ? "disabled" : ""}>⏭</button>
        ${showSync ? `<button class="btn join" data-action="join" title="Sync to Master">🔗</button>` : ""}
      </div>

      ${basePresetsHtml}
      ${extPresetsHtml}

      <div class="volume-row">
        <span class="vol-label">VOL</span>
        <div class="slider-wrap">
          <span class="vol-bubble"></span>
          <input type="range" class="volume slider-guarded" min="0" max="100" value="${volume}" ${isStandby ? "disabled" : ""}>
          <div class="thumb-handle"></div>
        </div>
        <span class="vol-value">${volume}</span>
      </div>

      ${isGroupMaster && members.length ? `
      <div class="volume-row group-volume-row">
        <span class="vol-label">GRP</span>
        <div class="slider-wrap">
          <span class="vol-bubble"></span>
          <input type="range" class="group-volume slider-guarded" min="0" max="100" value="${groupMaxVolume}">
          <div class="thumb-handle"></div>
        </div>
        <span class="vol-value">${groupMaxVolume}</span>
      </div>` : ""}
    `;

    this._bindNav();
    this._bindControls(d);
    this._applyPresetImages(d);
  }

  _applyPresetImages(d) {
    this._cardEl.querySelectorAll("img.preset-img").forEach((img) => {
      const n = img.dataset.n;
      const item = this._presetMap[d.ip + "_" + n] || this._presetMap["_" + n];
      const url = this._boseImageUrl(item && item.image);
      if (!url) {
        img.remove();
        return;
      }
      img.addEventListener("error", () => {
        console.warn("soundtouch-hybrid-card: could not load preset image", url);
        // Cover could not be loaded: fall back to the pictogram
        const picto = document.createElement("span");
        picto.className = "preset-picto";
        picto.innerHTML = presetPictogram(item);
        img.replaceWith(picto);
      });
      img.src = url;
    });
  }

  _bindNav() {
    this._cardEl.querySelectorAll(".arrow").forEach(btn => {
      btn.onclick = () => this._cycle(parseInt(btn.dataset.dir, 10));
    });
  }

  _bindControls(d) {
    const searchBtn = this._cardEl.querySelector(".search-btn");
    if (searchBtn) searchBtn.onclick = () => this._openSearch(d.name);

    const shuffleBtn = this._cardEl.querySelector(".shuffle-btn");
    if (shuffleBtn) shuffleBtn.onclick = () => this._toggleShuffle(d.name);

    const heart = this._cardEl.querySelector(".heart");
    if (heart) {
      heart.onclick = async () => {
        const name = d.name;
        // Already liked or request in flight: nothing to do
        if (this._isLiked(name) || this._likePending[name]) return;

        // The card re-renders regularly, so the state lives on the card,
        // not on the button element.
        const key = this._likeKey(name);
        this._likePending[name] = true;
        this._likeError[name] = false;
        this._render();
        let ok = false;
        try {
          ok = await this._addFavorite(name);
        } catch (e) {
          console.error("soundtouch-hybrid-card: could not add favorite", e);
        }
        if (ok) {
          this._likedIds[name] = key;
        } else {
          // Show the failure briefly instead of failing silently
          this._likeError[name] = true;
          setTimeout(() => { this._likeError[name] = false; this._render(); }, 3000);
        }
        this._likePending[name] = false;
        this._render();
      };
    }

    const power = this._cardEl.querySelector('[data-action="power"]');
    if (power) power.onclick = () => this._sendKey(d.ip, "POWER");

    const prev = this._cardEl.querySelector('[data-action="prev"]');
    if (prev) prev.onclick = () => this._sendKey(d.ip, "PREV_TRACK");

    const playpause = this._cardEl.querySelector('[data-action="playpause"]');
    if (playpause) playpause.onclick = () => this._sendKey(d.ip, "PLAY_PAUSE");

    const next = this._cardEl.querySelector('[data-action="next"]');
    if (next) next.onclick = () => this._sendKey(d.ip, "NEXT_TRACK");

    const join = this._cardEl.querySelector('[data-action="join"]');
    if (join) join.onclick = () => this._sendJoin(d.ip);

    this._cardEl.querySelectorAll(".preset").forEach(btn => {
      btn.onclick = () => this._sendKey(d.ip, `PRESET_${btn.dataset.preset}`);
    });

    const volume = this._cardEl.querySelector(".volume");
    if (volume) {
      let throttle = null;
      this._bindSliderBubble(volume);
      volume.addEventListener("input", () => {
        this._cardEl.querySelector(".volume-row:not(.group-volume-row) .vol-value").textContent = volume.value;
        if (!throttle) {
          throttle = setTimeout(() => {
            this._sendVolume(d.ip, volume.value);
            throttle = null;
          }, 150);
        }
      });
    }

    const groupVolume = this._cardEl.querySelector(".group-volume");
    if (groupVolume) {
      let lastRef = parseInt(groupVolume.value, 10);
      let throttle = null;
      this._bindSliderBubble(groupVolume);
      groupVolume.addEventListener("input", () => {
        const val = parseInt(groupVolume.value, 10);
        groupVolume.closest(".volume-row").querySelector(".vol-value").textContent = val;
        if (!throttle) {
          throttle = setTimeout(() => {
            const delta = val - lastRef;
            if (delta !== 0) this._sendGroupVolume(d.ip, delta);
            lastRef = val;
            throttle = null;
          }, 150);
        }
      });
    }
  }

  _bindSliderBubble(input) {
    const wrap = input.closest(".slider-wrap");
    const bubble = wrap && wrap.querySelector(".vol-bubble");
    const handle = wrap && wrap.querySelector(".thumb-handle");
    if (!wrap || !bubble || !handle) return;

    const THUMB = 18;         // normal thumb size (px), see CSS
    const THUMB_ACTIVE = 30;  // enlarged thumb size while dragging (px)
    const min = parseFloat(input.min);
    const max = parseFloat(input.max);
    const thumbSize = () => (input.classList.contains("active") ? THUMB_ACTIVE : THUMB);
    const fraction = () => (parseFloat(input.value) - min) / (max - min);

    // Pure CSS positioning, no layout measurement needed
    const leftFor = () => `calc(${thumbSize() / 2}px + (100% - ${thumbSize()}px) * ${fraction()})`;
    const place = () => {
      const left = leftFor();
      bubble.style.left = left;
      handle.style.left = left;
      bubble.textContent = input.value;
    };

    const start = () => {
      this._interacting = true;
      input.classList.add("active");
      bubble.classList.add("visible");
      place();
    };
    const end = () => {
      input.classList.remove("active");
      bubble.classList.remove("visible");
      place();
      // Keep polling paused briefly so the device has time to catch up
      // to the value we just sent, avoiding a visible snap-back.
      setTimeout(() => { this._interacting = false; }, 600);
    };

    // Mouse / pen: the native slider works as usual
    input.addEventListener("pointerdown", () => { if (!input.disabled) start(); });
    input.addEventListener("pointerup", end);
    input.addEventListener("pointercancel", end);
    input.addEventListener("input", place);

    // Touch screens: the input itself ignores touches (see CSS), so a stray
    // tap or a scroll gesture over the slider never changes the volume.
    // Only dragging the thumb handle does.
    let grabOffset = 0;
    handle.addEventListener("pointerdown", (e) => {
      if (input.disabled) return;
      e.preventDefault();
      handle.setPointerCapture(e.pointerId);
      start();
      const rect = input.getBoundingClientRect();
      const size = thumbSize();
      const thumbCenterX = rect.left + size / 2 + fraction() * (rect.width - size);
      grabOffset = e.clientX - thumbCenterX;
    });
    handle.addEventListener("pointermove", (e) => {
      if (!handle.hasPointerCapture(e.pointerId)) return;
      const rect = input.getBoundingClientRect();
      const size = thumbSize();
      const centerX = e.clientX - grabOffset;
      const f = Math.max(0, Math.min(1, (centerX - rect.left - size / 2) / (rect.width - size)));
      const value = Math.round(min + f * (max - min));
      if (String(value) === input.value) return;
      input.value = value;
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const release = (e) => {
      if (handle.hasPointerCapture(e.pointerId)) handle.releasePointerCapture(e.pointerId);
      end();
    };
    handle.addEventListener("pointerup", release);
    handle.addEventListener("pointercancel", release);

    place();
  }

  static getConfigElement() {
    return document.createElement("soundtouch-hybrid-card-editor");
  }

  static getStubConfig() {
    return { bose_url: "", mass_url: "", speakers: {} };
  }
}

// ---------- Visual editor ----------

class SoundtouchHybridCardEditor extends HTMLElement {
  setConfig(config) {
    this._config = { ...(config || {}) };
    if (!this._config.speakers) this._config.speakers = {};
    this._render();
  }

  set hass(hass) {
    this._hass = hass;
    this.querySelectorAll("ha-entity-picker").forEach(p => { p.hass = this._hass; });
  }

  connectedCallback() {
    if (this._config) this._render();
  }

  _fireChanged() {
    this.dispatchEvent(new CustomEvent("config-changed", {
      detail: { config: this._config },
      bubbles: true,
      composed: true
    }));
  }

  _render() {
    this.innerHTML = `
      <style>
        .field { margin-bottom: 14px; padding: 0 16px; }
        label { display:block; font-size: 0.85em; margin-bottom: 4px; color: var(--secondary-text-color); }
        input[type=text], input[type=number] {
          width: 100%; box-sizing: border-box; padding: 8px; border-radius: 4px;
          border: 1px solid var(--divider-color, #ccc);
          background: var(--card-background-color, #fff);
          color: var(--primary-text-color, #000);
        }
        .hint { font-size: 0.75em; color: var(--secondary-text-color); margin-top: 2px; }
        .speaker-row { display: flex; gap: 6px; margin-bottom: 6px; align-items: center; }
        .speaker-row input[type=text] { flex: 1; }
        .speaker-row ha-entity-picker { flex: 2; }
        .remove-btn {
          cursor: pointer; background: none; border: none;
          color: var(--error-color, #e74c3c); font-size: 1.2em; line-height: 1; padding: 4px;
        }
        .add-btn {
          margin-top: 4px; cursor: pointer; background: var(--secondary-background-color, #eee);
          border: 1px solid var(--divider-color, #ccc); border-radius: 4px; padding: 6px 12px;
          color: var(--primary-text-color, #000);
        }
      </style>
      <div class="field">
        <label>Bose add-on URL</label>
        <input type="text" id="bose_url" value="${escapeHtml(this._config.bose_url || "")}" placeholder="/api/hassio_ingress/... or http://IP:PORT">
        <div class="hint">Ingress path of the Bose SoundTouch Hybrid add-on, or a full external URL</div>
      </div>
      <div class="field">
        <label>Music Assistant URL (optional, for the favorite button)</label>
        <input type="text" id="mass_url" value="${escapeHtml(this._config.mass_url || "")}" placeholder="/api/hassio_ingress/... or http://IP:PORT">
      </div>
      <div class="field">
        <label>Music Assistant config entry ID (optional, for the search popup)</label>
        <input type="text" id="mass_config_entry_id" value="${escapeHtml(this._config.mass_config_entry_id || "")}" placeholder="Detected automatically if left empty">
        <div class="hint">Only needed if the search popup cannot find the Music Assistant integration on its own</div>
      </div>
      <div class="field">
        <label>Maximum card width in px (optional)</label>
        <input type="number" id="max_width" min="0" step="10" value="${escapeHtml(this._config.max_width ?? "")}" placeholder="480">
        <div class="hint">Keeps the card from growing too large in panel views. Leave empty for 480, enter 0 for no limit</div>
      </div>
      <div class="field">
        <label>Speaker mapping (Bose name → Home Assistant entity)</label>
        <div id="speakers-list"></div>
        <button type="button" class="add-btn">+ Add speaker</button>
      </div>
    `;

    this.querySelector("#bose_url").addEventListener("change", (e) => {
      this._config.bose_url = e.target.value;
      this._fireChanged();
    });
    this.querySelector("#mass_url").addEventListener("change", (e) => {
      this._config.mass_url = e.target.value;
      this._fireChanged();
    });
    this.querySelector("#max_width").addEventListener("change", (e) => {
      const raw = e.target.value.trim();
      const n = Number(raw);
      if (raw !== "" && Number.isFinite(n) && n >= 0) this._config.max_width = n;
      else delete this._config.max_width;
      this._fireChanged();
    });
    this.querySelector("#mass_config_entry_id").addEventListener("change", (e) => {
      const v = e.target.value.trim();
      if (v) this._config.mass_config_entry_id = v;
      else delete this._config.mass_config_entry_id;
      this._fireChanged();
    });
    this.querySelector(".add-btn").addEventListener("click", () => {
      const speakers = { ...this._config.speakers };
      let key = "New speaker";
      let i = 2;
      while (key in speakers) { key = `New speaker ${i++}`; }
      speakers[key] = "";
      this._config.speakers = speakers;
      this._fireChanged();
      this._render();
    });

    this._renderSpeakerRows();
  }

  _renderSpeakerRows() {
    const list = this.querySelector("#speakers-list");
    list.innerHTML = "";
    const entries = Object.entries(this._config.speakers || {});

    entries.forEach(([name, entity], index) => {
      const row = document.createElement("div");
      row.className = "speaker-row";

      const nameInput = document.createElement("input");
      nameInput.type = "text";
      nameInput.placeholder = "Bose name (e.g. Kitchen)";
      nameInput.value = name;
      nameInput.addEventListener("change", () => {
        const newSpeakers = {};
        Object.entries(this._config.speakers).forEach(([n, e], i) => {
          newSpeakers[i === index ? nameInput.value : n] = e;
        });
        this._config.speakers = newSpeakers;
        this._fireChanged();
      });

      const picker = document.createElement("ha-entity-picker");
      picker.hass = this._hass;
      picker.value = entity;
      picker.includeDomains = ["media_player"];
      picker.addEventListener("value-changed", (e) => {
        e.stopPropagation();
        const currentName = Object.keys(this._config.speakers)[index];
        this._config.speakers = { ...this._config.speakers, [currentName]: e.detail.value };
        this._fireChanged();
      });

      const removeBtn = document.createElement("button");
      removeBtn.type = "button";
      removeBtn.className = "remove-btn";
      removeBtn.textContent = "✕";
      removeBtn.addEventListener("click", () => {
        const newSpeakers = {};
        Object.entries(this._config.speakers).forEach(([n, e], i) => {
          if (i !== index) newSpeakers[n] = e;
        });
        this._config.speakers = newSpeakers;
        this._fireChanged();
        this._render();
      });

      row.appendChild(nameInput);
      row.appendChild(picker);
      row.appendChild(removeBtn);
      list.appendChild(row);
    });
  }
}

customElements.define("soundtouch-hybrid-card-editor", SoundtouchHybridCardEditor);

const POWER_ICON = `<svg viewBox="0 0 24 24" fill="currentColor">
  <path d="M13 3h-2v10h2V3zm4.83 2.17l-1.42 1.42C17.99 7.86 19 9.81 19 12c0 3.87-3.13 7-7 7s-7-3.13-7-7c0-2.19 1.01-4.14 2.58-5.42L6.17 5.17C4.23 6.82 3 9.26 3 12c0 4.97 4.03 9 9 9s9-4.03 9-9c0-2.74-1.23-5.18-3.17-6.83z"/>
</svg>`;

const SHUFFLE_ICON = `<svg viewBox="0 0 24 24" fill="currentColor">
  <path d="M10.59 9.17 5.41 4 4 5.41l5.17 5.17 1.42-1.41zM14.5 4l2.04 2.04L4 18.59 5.41 20 17.96 7.46 20 9.5V4h-5.5zm.33 9.41-1.41 1.41 3.13 3.13L14.5 20H20v-5.5l-2.04 2.04-3.13-3.13z"/>
</svg>`;

const GLOBE_ICON = `<svg viewBox="0 0 24 24" fill="currentColor">
  <path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm-1 17.93c-3.95-.49-7-3.85-7-7.93 0-.62.08-1.21.21-1.79L9 15v1c0 1.1.9 2 2 2v1.93zm6.9-2.54c-.26-.81-1-1.39-1.9-1.39h-1v-3c0-.55-.45-1-1-1H8v-2h2c.55 0 1-.45 1-1V7h2c1.1 0 2-.9 2-2v-.41c2.93 1.19 5 4.06 5 7.41 0 2.08-.8 3.97-2.1 5.39z"/>
</svg>`;

const SEARCH_ICON = `<svg viewBox="0 0 24 24" fill="currentColor">
  <path d="M15.5 14h-.79l-.28-.27A6.471 6.471 0 0 0 16 9.5 6.5 6.5 0 1 0 9.5 16c1.61 0 3.09-.59 4.23-1.57l.27.28v.79l5 4.99L20.49 19l-4.99-5zm-6 0C7.01 14 5 11.99 5 9.5S7.01 5 9.5 5 14 7.01 14 9.5 11.99 14 9.5 14z"/>
</svg>`;

const PLUS_ICON = `<svg viewBox="0 0 24 24" fill="currentColor">
  <path d="M19 13h-6v6h-2v-6H5v-2h6V5h2v6h6v2z"/>
</svg>`;

const CHECK_ICON = `<svg viewBox="0 0 24 24" fill="currentColor">
  <path d="M9 16.17 4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/>
</svg>`;

const CLOSE_ICON = `<svg viewBox="0 0 24 24" fill="currentColor">
  <path d="M19 6.41 17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z"/>
</svg>`;

const NOTE_ICON = `<svg viewBox="0 0 24 24" fill="currentColor">
  <path d="M12 3v10.55A4 4 0 1 0 14 17V7h4V3h-6z"/>
</svg>`;

const HEART_OUTLINE_ICON = `<svg viewBox="0 0 24 24" fill="currentColor">
  <path d="M16.5 3c-1.74 0-3.41.81-4.5 2.09C10.91 3.81 9.24 3 7.5 3 4.42 3 2 5.42 2 8.5c0 3.78 3.4 6.86 8.55 11.54L12 21.35l1.45-1.32C18.6 15.36 22 12.28 22 8.5 22 5.42 19.58 3 16.5 3zm-4.4 15.55l-.1.1-.1-.1C7.14 14.24 4 11.39 4 8.5 4 6.5 5.5 5 7.5 5c1.54 0 3.04.99 3.57 2.36h1.87C13.46 5.99 14.96 5 16.5 5c2 0 3.5 1.5 3.5 3.5 0 2.89-3.14 5.74-7.9 10.05z"/>
</svg>`;

const HEART_FILLED_ICON = `<svg viewBox="0 0 24 24" fill="currentColor">
  <path d="M12 21.35l-1.45-1.32C5.4 15.36 2 12.28 2 8.5 2 5.42 4.42 3 7.5 3c1.74 0 3.41.81 4.5 2.09C13.09 3.81 14.76 3 16.5 3 19.58 3 22 5.42 22 8.5c0 3.78-3.4 6.86-8.55 11.54L12 21.35z"/>
</svg>`;

const SOUNDWAVE_ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
  <line x1="3" y1="10" x2="3" y2="14"/>
  <line x1="7" y1="6" x2="7" y2="18"/>
  <line x1="11" y1="9" x2="11" y2="15"/>
  <line x1="15" y1="4" x2="15" y2="20"/>
  <line x1="19" y1="8" x2="19" y2="16"/>
</svg>`;

const BLUETOOTH_ICON = `<svg viewBox="0 0 24 24" fill="currentColor">
  <path d="M17.71 7.71L12 2h-1v7.59L6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 11 14.41V22h1l5.71-5.71-4.3-4.29 4.3-4.29zM13 5.83l1.88 1.88L13 9.59V5.83zm1.88 10.46L13 18.17v-3.76l1.88 1.88z"/>
</svg>`;

const CARD_CSS = `
/* ---------- Search popup ---------- */
.search-dlg {
  padding: 0;
  border: none;
  border-radius: 16px;
  width: min(92vw, 560px);
  max-width: none;
  height: min(80vh, 640px);
  height: min(80dvh, 640px);
  background: var(--card-background-color, #1c1c1c);
  color: var(--primary-text-color, #e0e0e0);
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  box-shadow: 0 12px 40px rgba(0,0,0,0.5);
  overflow: hidden;
}
.search-dlg[open] { display: block; }
.search-dlg::backdrop { background: rgba(0,0,0,0.55); }
.dlg {
  display: flex;
  flex-direction: column;
  height: 100%;
}
.dlg-head {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 12px;
  border-bottom: 1px solid var(--divider-color, rgba(128,128,128,0.3));
}
.dlg-input {
  flex: 1;
  min-width: 0;
  box-sizing: border-box;
  font-size: 16px; /* 16px prevents iOS from zooming into the field */
  padding: 10px 12px;
  border-radius: 10px;
  border: 1px solid var(--divider-color, rgba(128,128,128,0.4));
  background: var(--secondary-background-color, rgba(128,128,128,0.12));
  color: inherit;
  outline: none;
}
.dlg-input:focus { border-color: var(--accent-color, #2ecc71); }
.dlg-close {
  background: none;
  border: none;
  color: inherit;
  cursor: pointer;
  width: 40px;
  height: 40px;
  padding: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}
.dlg-close svg { width: 24px; height: 24px; }
.dlg-target {
  padding: 8px 16px 0;
  font-size: 0.75rem;
  opacity: 0.65;
}
.dlg-body {
  flex: 1;
  overflow-y: auto;
  -webkit-overflow-scrolling: touch;
  padding: 4px 8px 12px;
}
.dlg-status {
  padding: 28px 16px;
  text-align: center;
  opacity: 0.7;
  font-size: 0.9rem;
}
.dlg-status.error { color: var(--error-color, #e74c3c); opacity: 1; }
.dlg-heading {
  padding: 14px 8px 4px;
  font-size: 0.7rem;
  font-weight: 700;
  letter-spacing: 1px;
  text-transform: uppercase;
  opacity: 0.6;
}
[hidden] { display: none !important; }
.res {
  width: 100%;
  display: flex;
  align-items: center;
  gap: 4px;
  border-radius: 10px;
}
.res-main {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 6px 8px;
  border: none;
  border-radius: 10px;
  background: none;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.res-main:disabled { cursor: default; opacity: 0.8; }
.res:hover, .res:focus-within { background: var(--secondary-background-color, rgba(128,128,128,0.15)); outline: none; }
.res-add {
  width: 44px;
  height: 44px;
  flex-shrink: 0;
  margin-right: 4px;
  border-radius: 50%;
  border: 1px solid var(--divider-color, rgba(128,128,128,0.4));
  background: none;
  color: inherit;
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
}
.res-add svg { width: 22px; height: 22px; }
.res-add.busy { opacity: 0.5; }
.res-add.done { color: var(--accent-color, #2ecc71); border-color: transparent; cursor: default; }
.dlg-head-title { flex: 1; font-weight: 700; font-size: 1.05rem; padding-left: 6px; }
.dlg-tabs { display: flex; gap: 6px; padding: 8px 12px 0; }
.dlg-tab {
  flex: 1;
  min-height: 40px;
  padding: 8px 10px;
  border-radius: 10px;
  border: 1px solid var(--divider-color, rgba(128,128,128,0.4));
  background: none;
  color: inherit;
  font: inherit;
  font-size: 0.85rem;
  cursor: pointer;
}
.dlg-tab.active { background: var(--accent-color, #2ecc71); color: #000; border-color: transparent; font-weight: 700; }
.dlg-addto { display: flex; align-items: center; gap: 8px; padding: 8px 16px 0; font-size: 0.8rem; }
.dlg-addto label { opacity: 0.7; white-space: nowrap; }
.dlg-addto-select, .dlg-create-input {
  flex: 1;
  min-width: 0;
  box-sizing: border-box;
  font-size: 16px;
  padding: 8px 10px;
  border-radius: 10px;
  border: 1px solid var(--divider-color, rgba(128,128,128,0.4));
  background: var(--secondary-background-color, rgba(128,128,128,0.12));
  color: inherit;
}
.dlg-notice {
  margin: 8px 12px 0;
  padding: 8px 10px;
  border-radius: 8px;
  font-size: 0.8rem;
  background: rgba(46, 204, 113, 0.15);
  border: 1px solid rgba(46, 204, 113, 0.4);
}
.dlg-notice.error {
  background: rgba(231, 76, 60, 0.12);
  border-color: rgba(231, 76, 60, 0.45);
  color: var(--error-color, #e74c3c);
}
.dlg-create { display: flex; gap: 8px; padding: 8px 4px 4px; }
.dlg-btn {
  min-height: 40px;
  padding: 8px 14px;
  border-radius: 10px;
  border: 1px solid var(--divider-color, rgba(128,128,128,0.4));
  background: var(--secondary-background-color, rgba(128,128,128,0.12));
  color: inherit;
  font: inherit;
  font-size: 0.85rem;
  cursor: pointer;
  white-space: nowrap;
}
.dlg-btn:disabled { opacity: 0.5; cursor: default; }
.dlg-detail-head { display: flex; align-items: center; gap: 8px; padding: 6px 4px; }
.dlg-detail-title { flex: 1; min-width: 0; font-weight: 700; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.dlg-detail-actions { display: flex; gap: 8px; padding: 0 4px 6px; }
.res.busy { opacity: 0.5; pointer-events: none; }
.res-thumb {
  width: 48px;
  height: 48px;
  flex-shrink: 0;
  border-radius: 6px;
  overflow: hidden;
  background: var(--secondary-background-color, rgba(128,128,128,0.2));
  display: flex;
  align-items: center;
  justify-content: center;
  opacity: 1;
}
.res-thumb img { width: 100%; height: 100%; object-fit: cover; display: block; }
.res-thumb svg { width: 24px; height: 24px; opacity: 0.5; }
.res-text { display: flex; flex-direction: column; min-width: 0; }
.res-title {
  font-weight: 600;
  font-size: 0.95rem;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.res-sub {
  font-size: 0.8rem;
  opacity: 0.65;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

/* ---------- Card ---------- */
:host {
  display: block;
  width: 100%;
  /* In a panel view (or any wide container) the card would otherwise become
     huge. Configurable with the max_width option (0 = no limit). */
  max-width: var(--sth-max-width, 480px);
  margin-inline: auto;
  /* Sizes inside the card follow the card's own width (container query units) */
  container-type: inline-size;
}
.card {
  /* Fallbacks for browsers without container query units */
  --sth-btn: 48px;
  --sth-icon-btn: 44px;
  --sth-pad: 16px;
  position: relative;
  width: 100%;
  /* Square by default, but never smaller than its content: with overflow
     "clip" (not a scroll container) the browser lets the content raise the
     minimum height, so very narrow cards grow taller instead of cutting off
     the volume slider. */
  aspect-ratio: 1 / 1;
  border-radius: var(--ha-card-border-radius, 12px);
  background: var(--card-background-color, #181818);
  background-size: cover;
  background-position: center;
  color: var(--primary-text-color, #e0e0e0);
  padding: var(--sth-pad);
  display: flex;
  flex-direction: column;
  overflow: hidden;
  overflow: clip;
  box-sizing: border-box;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
}
@supports (width: 1cqw) {
  .card {
    --sth-btn: clamp(36px, 13cqw, 60px);        /* transport buttons */
    --sth-icon-btn: clamp(44px, 12.5cqw, 56px); /* search, shuffle, heart */
    --sth-pad: clamp(10px, 4.2cqw, 20px);
  }
}
.card.has-bg-art::before {
  content: "";
  position: absolute;
  inset: 0;
  background: rgba(0,0,0,0.35);
  z-index: 1;
}
.card > * {
  position: relative;
  z-index: 2;
}
.empty, .offline-msg {
  margin: auto;
  opacity: 0.6;
  text-align: center;
}
.nav {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding-bottom: 8px;
  border-bottom: 1px solid rgba(255,255,255,0.15);
  margin-bottom: 10px;
}
.arrow {
  width: 30px;
  height: 30px;
  border-radius: 50%;
  border: 1px solid var(--divider-color, rgba(128,128,128,0.4));
  background: var(--secondary-background-color, rgba(128,128,128,0.12));
  color: inherit;
  font-size: 1.1rem;
  cursor: pointer;
}
.name {
  font-weight: 600;
  font-size: 0.85rem;
  letter-spacing: 0.5px;
}
.card.has-bg-art .name {
  color: #fff;
}
.playing-info {
  flex-grow: 1;
  display: flex;
  align-items: flex-end;
  margin-bottom: 10px;
}
.meta { width: 100%; overflow: hidden; }
.title-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.track {
  font-weight: bold;
  font-size: 1rem;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.artist {
  font-size: 0.8rem;
  opacity: 0.75;
}
.card.has-bg-art .track,
.card.has-bg-art .artist {
  color: #fff;
  opacity: 1;
}
.card.has-bg-art .artist {
  opacity: 0.85;
}
.heart {
  background: none;
  border: none;
  color: inherit;
  cursor: pointer;
  padding: 0;
  flex-shrink: 0;
  width: var(--sth-icon-btn);
  height: var(--sth-icon-btn);
  display: flex;
  align-items: center;
  justify-content: center;
}
.heart svg {
  width: 64%;
  height: 64%;
}
.title-actions {
  display: flex;
  align-items: center;
  flex-shrink: 0;
}
.search-btn,
.shuffle-btn {
  background: none;
  border: none;
  color: inherit;
  cursor: pointer;
  padding: 0;
  flex-shrink: 0;
  width: var(--sth-icon-btn);
  height: var(--sth-icon-btn);
  display: flex;
  align-items: center;
  justify-content: center;
}
.search-btn svg,
.shuffle-btn svg {
  width: 64%;
  height: 64%;
}
.card.has-bg-art .search-btn,
.card.has-bg-art .shuffle-btn:not(.on) {
  color: #fff;
}
.shuffle-btn:not(.on) { opacity: 0.55; }
.shuffle-btn.on,
.card.has-bg-art .shuffle-btn.on {
  color: var(--accent-color, #2ecc71);
}
.heart.pending {
  opacity: 0.5;
  cursor: default;
}
.heart.error,
.card.has-bg-art .heart.error {
  color: var(--error-color, #e74c3c);
}
.heart.liked {
  color: #e74c3c;
  cursor: default;
}
.card.has-bg-art .heart:not(.liked) {
  color: #fff;
}
.controls {
  display: grid;
  grid-template-columns: repeat(5, var(--sth-btn));
  justify-content: space-between;
  gap: 6px;
  margin-bottom: 10px;
}
.master-badge,
.resume-badge {
  grid-column: 1 / -1;
  padding: 6px 8px;
  border-radius: 6px;
  font-size: 0.7rem;
  font-weight: 700;
  letter-spacing: 0.5px;
  text-align: center;
  text-transform: uppercase;
}
.master-badge {
  color: #b07cc6;
  background: rgba(155, 89, 182, 0.15);
  border: 1px solid rgba(155, 89, 182, 0.35);
}
.resume-badge {
  color: #e0b81a;
  background: rgba(241, 196, 15, 0.15);
  border: 1px solid rgba(241, 196, 15, 0.35);
}
.btn {
  aspect-ratio: 1 / 1;
  border-radius: 50%;
  border: 1px solid var(--divider-color, rgba(128,128,128,0.4));
  background: var(--secondary-background-color, rgba(128,128,128,0.12));
  color: inherit;
  font-size: 1.7rem;
  font-size: calc(var(--sth-btn) * 0.46); /* symbols scale with the button */
  line-height: 1;
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
}
.btn:disabled { opacity: 0.35; cursor: default; }
.btn svg {
  width: 55%;
  height: 55%;
}
.btn.power.on {
  background: var(--accent-color, #2ecc71);
  color: #000;
  border: none;
}
.controls-playing .btn {
  background: rgba(255,255,255,0.15);
  color: #fff;
  border-color: rgba(255,255,255,0.3);
}
.controls-playing .btn.power.on {
  background: rgba(255,255,255,0.9);
  color: #000;
}
.presets {
  display: grid;
  grid-template-columns: repeat(6, 1fr);
  gap: 4px;
  margin-bottom: 10px;
}
.presets.presets-ext {
  margin-top: -6px;
}
.preset {
  position: relative;
  aspect-ratio: 1 / 1;
  border-radius: 4px;
  border: 1px solid var(--divider-color, rgba(128,128,128,0.3));
  background: var(--secondary-background-color, rgba(128,128,128,0.1));
  color: inherit;
  font-size: 0.7rem;
  cursor: pointer;
  overflow: hidden;
  padding: 0;
  display: flex;
  align-items: center;
  justify-content: center;
}
.preset img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  position: absolute;
  top: 0;
  left: 0;
}
.preset-num-badge {
  position: absolute;
  bottom: 1px;
  right: 2px;
  background: rgba(0,0,0,0.65);
  color: #fff;
  font-size: 0.6em;
  font-weight: bold;
  padding: 0 3px;
  border-radius: 3px;
  z-index: 2;
}
.preset-picto {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  opacity: 0.75;
}
.preset-picto svg { width: 55%; height: 55%; }
.card.has-bg-art .preset-picto { color: #fff; }
.preset-num-fallback {
  display: flex;
  align-items: center;
  justify-content: center;
}
.preset.preset-empty {
  background: transparent;
  border-color: var(--divider-color, rgba(128,128,128,0.25));
}
.preset.active {
  box-shadow: 0 0 0 2px var(--accent-color, #2ecc71);
}
.card.has-bg-art .preset-num-fallback {
  color: #fff;
}
.card.has-bg-art .preset.preset-empty {
  border-color: rgba(255,255,255,0.3);
}
.volume-row {
  position: relative;
  display: flex;
  align-items: center;
  gap: 8px;
}
.group-volume-row {
  margin-top: 6px;
}
.group-volume-row .vol-label { color: #9b59b6; }
.group-volume {
  accent-color: #9b59b6 !important;
}
.vol-label, .vol-value {
  font-size: 0.7rem;
  opacity: 0.7;
  width: 24px;
}
.vol-value { text-align: right; }
.card.has-bg-art .vol-label,
.card.has-bg-art .vol-value {
  color: #fff;
  opacity: 0.9;
}
input[type=range] {
  -webkit-appearance: none;
  appearance: none;
  flex-grow: 1;
  height: 4px;
  border-radius: 2px;
  background: var(--divider-color, rgba(128,128,128,0.3));
  cursor: pointer;
  touch-action: pan-y;
}
input[type=range]::-webkit-slider-thumb {
  -webkit-appearance: none;
  width: 18px;
  height: 18px;
  border-radius: 50%;
  background: var(--accent-color, #2ecc71);
  cursor: pointer;
  transition: width 0.1s ease, height 0.1s ease;
}
input[type=range]::-moz-range-thumb {
  width: 18px;
  height: 18px;
  border: none;
  border-radius: 50%;
  background: var(--accent-color, #2ecc71);
  cursor: pointer;
  transition: width 0.1s ease, height 0.1s ease;
}
input[type=range].active::-webkit-slider-thumb {
  width: 30px;
  height: 30px;
}
input[type=range].active::-moz-range-thumb {
  width: 30px;
  height: 30px;
}
input[type=range].group-volume::-webkit-slider-thumb { background: #9b59b6; }
input[type=range].group-volume::-moz-range-thumb { background: #9b59b6; }
input[type=range]:disabled { opacity: 0.4; cursor: default; }

.slider-wrap {
  position: relative;
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
}
.slider-wrap input[type=range] {
  width: 100%;
  margin: 0;
}
.thumb-handle {
  display: none;
  position: absolute;
  top: 50%;
  width: 48px;
  height: 48px;
  transform: translate(-50%, -50%);
  touch-action: none;
  z-index: 2;
}
/* Touch screens: only the thumb handle reacts, never the track */
@media (pointer: coarse) {
  input[type=range].slider-guarded { pointer-events: none; }
  .thumb-handle { display: block; }
}
input[type=range]:disabled ~ .thumb-handle { display: none; }

.vol-bubble {
  position: absolute;
  top: -26px;
  transform: translateX(-50%);
  background: var(--accent-color, #2ecc71);
  color: #000;
  font-weight: bold;
  font-size: 0.75rem;
  padding: 2px 7px;
  border-radius: 4px;
  opacity: 0;
  pointer-events: none;
  white-space: nowrap;
  z-index: 3;
}
.group-volume-row .vol-bubble {
  background: #9b59b6;
  color: #fff;
}
.vol-bubble.visible {
  opacity: 1;
}
.shadow-top, .shadow-bottom {
  position: absolute;
  left: 0;
  right: 0;
  z-index: 1;
  pointer-events: none;
}
.shadow-top {
  top: 0;
  height: 70px;
  background: linear-gradient(to bottom, rgba(0,0,0,0.55), rgba(0,0,0,0));
}
.shadow-bottom {
  bottom: 0;
  height: 90px;
  background: linear-gradient(to top, rgba(0,0,0,0.55), rgba(0,0,0,0));
}
.state-icon {
  position: absolute;
  inset: 0;
  z-index: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  opacity: 0.16;
  color: var(--primary-text-color, #999);
}
.state-icon svg {
  width: 42%;
  height: 42%;
}
.state-icon-text {
  font-size: 2.6rem;
  font-weight: 800;
  letter-spacing: 2px;
}
`;

customElements.define("soundtouch-hybrid-card", SoundtouchHybridCard);

window.customCards = window.customCards || [];
window.customCards.push({
  type: "soundtouch-hybrid-card",
  name: "SoundTouch Hybrid Card",
  description: "Control card for Bose SoundTouch speakers via SoundTouch Hybrid + Music Assistant"
});
