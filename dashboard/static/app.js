'use strict';

// ── Constants ──────────────────────────────────────────────────────────────

// Countries whose CBM data is submitted to the ISU but not publicly available
const RESTRICTED = new Set(['CHN', 'FRA', 'RUS', 'IND']);
// This GeoJSON dataset gives France ISO code '-99'; match by name as fallback
const RESTRICTED_NAMES = new Set(['France']);

// BWC membership status — fetched from /api/bwc-membership on startup.
// Maps ISO3 → 'restricted' | 'signatory' | 'non_party'; absence = full BWC state party.
let bwcMembership = {};

// Read a colour from the stylesheet. Every colour is a named CSS variable, set once
// per theme in style.css; Leaflet needs actual colour strings for the country shapes,
// so they are read here and re-read when the theme changes.
function cssVar(name) {
    return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

// Choropleth layer styles — shared between loadChoropleth() and updateChoropleth()
const _choroBase = () => ({ weight: 0.5, color: cssVar('--choro-outline'), opacity: 0.7 });
const CHORO_STYLE_RESTRICTED  = () => ({ ..._choroBase(), fillColor: cssVar('--choro-restricted'), fillOpacity: 0.8 });
const CHORO_STYLE_CBM         = (step) => ({ ..._choroBase(), fillColor: cssVar(`--choro-${step}`), fillOpacity: 0.8 });
const CHORO_STYLE_NON_PARTY   = () => ({ ..._choroBase(), fillColor: 'url(#country-hatch)', fillOpacity: 1 });
const CHORO_STYLE_SIGNATORY   = () => ({ ..._choroBase(), fillColor: 'url(#country-dots)', fillOpacity: 0.8 });
const CHORO_STYLE_NO_DATA     = () => ({ ..._choroBase(), fillColor: cssVar('--choro-none'), fillOpacity: 0.7 });

// Map tile URLs for light / dark themes. Esri Canvas basemaps are keyless;
// CARTO basemaps started serving "API KEY REQUIRED" watermark tiles in 2026.
const TILE_URLS = {
    light: 'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Light_Gray_Base/MapServer/tile/{z}/{y}/{x}',
    dark:  'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}',
};
const TILE_ATTRIBUTION =
    'Tiles &copy; <a href="https://www.esri.com/">Esri</a> &mdash; Esri, HERE, Garmin, &copy; OpenStreetMap contributors';
// Canvas tiles stop at z16; Leaflet upscales beyond that
const TILE_MAX_NATIVE_ZOOM = 16;

let _tileLayer = null;

// ── State ──────────────────────────────────────────────────────────────────

const STATE = {
    layers:     { A1: true, A2: true, G: true },
    bsl:        { 'BSL-4': true, 'BSL-3': true, 'BSL-2': true, 'BSL-1': true, unknown: true },
    year:       null,   // null = all years
    hideLow:    false,
    aiFilterIds: null,  // Set of "layer:id" keys from AI query results (null = no filter)
    // Lapsed declarations: show facilities that haven't appeared in recent CBMs
    showLapsed:       false,
    lapsedThreshold:  3,   // years before country's latest submission counts as lapsed
};

// Raw GeoJSON data keyed by layer
const DATA = { A1: null, A2: null, G: null };

// Latest submission year per country per layer (for default deduplication)
const LATEST_YEAR = {};

// Leaflet MarkerClusterGroup per layer
const CLUSTERS = {};

let map;
let choroLayer    = null;
let complianceRates = {};   // iso3 → {a1_rate, submission_count}
let entityModal   = null;
// FEATURE 4: which form the choropleth is currently showing
let choroForm     = 'A1';
let filterCollapsed = false;
const _searchMode = 'ai';
let _countriesData  = [];   // full /api/countries response, for global table
let _playInterval   = null; // year animation interval
// Reduced-motion preference — checked once, updated on change
const _prefersReducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
// Track whether timeline hover listeners have been attached for the current modal render
let _timelineHoverInitialised = false;
let _hashTimer      = null; // debounce for history.replaceState
let _tableSort      = { col: 'submission_count', dir: 'desc' };

// Lapsed declarations: max year seen per facility id (across all DATA.A1 records)
const LATEST_FACILITY_YEAR = {};  // canonical_facility_id → max year in dataset
// Set of facility ids currently classified as "lapsed" — recomputed in applyFilters()
let _lapsedIds = new Set();
// Transparency scores fetched from /api/countries/transparency
let _transparencyMap = {};  // iso3 → transparency_score

/**
 * Show a Bootstrap modal with proper focus management (WCAG 2.4.3).
 * Focuses the first interactive element inside; restores focus to trigger on close.
 * @param {bootstrap.Modal} modal - Bootstrap Modal instance
 */
function _showModalWithFocus(modal) {
    const trigger = document.activeElement;
    const el = modal._element;
    el.addEventListener('shown.bs.modal', () => {
        const first = el.querySelector('input:not([type="hidden"]), select, button:not([data-bs-dismiss]), [tabindex="0"]');
        if (first) first.focus();
    }, { once: true });
    el.addEventListener('hidden.bs.modal', () => {
        if (trigger && typeof trigger.focus === 'function') trigger.focus();
    }, { once: true });
    modal.show();
}

// ── Bootstrap ──────────────────────────────────────────────────────────────

document.addEventListener('DOMContentLoaded', async () => {
    initTheme();
    initMap();
    initClusters();
    entityModal = new bootstrap.Modal(document.getElementById('entity-modal'));

    // Clean up SVG listeners when entity modal closes to prevent accumulation
    document.getElementById('entity-modal').addEventListener('hidden.bs.modal', () => {
        _timelineHoverInitialised = false;
    });

    initSearch();
    initStaticListeners();
    initEventDelegation();
    initTabKeys();
    restoreFromHash();

    // Show skeleton loading in the country list while data fetches
    const _countryListEl = document.getElementById('country-list');
    if (_countryListEl) _showSkeleton(_countryListEl, 8);

    try {
        const _INIT_DEFAULTS = [
            {}, [], { type: 'FeatureCollection', features: [] },
            { type: 'FeatureCollection', features: [] },
            { type: 'FeatureCollection', features: [] },
            [], [], {}
        ];
        const results = await Promise.allSettled([
            api('/api/stats'),
            api('/api/countries'),
            api('/api/map/facilities'),
            api('/api/map/defence'),
            api('/api/map/vaccines'),
            api('/api/map/compliance'),
            api('/api/countries/transparency').catch(() => []),
            api('/api/bwc-membership').catch(() => ({})),
        ]);
        const [stats, countries, a1, a2, vaccines, compliance, transparency, membershipResp] =
            results.map((r, i) => {
                if (r.status === 'fulfilled') return r.value;
                console.error(`Init fetch #${i} failed:`, r.reason);
                return _INIT_DEFAULTS[i];
            });
        if (membershipResp && membershipResp.membership) {
            bwcMembership = membershipResp.membership;
        }

        renderStats(stats);
        // Fall back to the years present in the facility data if /api/stats failed
        const dataYears = (a1?.features || []).map(f => f.properties.year).filter(Boolean);
        initYearSlider(stats.year_min ?? (dataYears.length ? Math.min(...dataYears) : 1988),
                       stats.year_max ?? (dataYears.length ? Math.max(...dataYears) : new Date().getFullYear()));

        compliance.forEach(c => { complianceRates[c.country_iso3] = c; });

        // Build transparency lookup for use in country list and global table
        transparency.forEach(t => { _transparencyMap[t.country_iso3] = t.transparency_score; });

        _countriesData = countries;
        renderCountryList(countries);

        /** Ensure GeoJSON has a valid features array; return safe default if not. */
        function _validateGeoJSON(data) {
            if (!data || typeof data !== 'object') return { type: 'FeatureCollection', features: [] };
            if (!Array.isArray(data.features)) return { ...data, features: [] };
            return data;
        }
        DATA.A1 = _validateGeoJSON(a1);
        DATA.A2 = _validateGeoJSON(a2);
        DATA.G  = _validateGeoJSON(vaccines);

        computeLatestYears();
        computeLatestFacilityYears();  // for lapsed declarations feature
        applyFilters();
        addLegend();
        loadChoropleth();

        // Review queue badge: non-critical, fire-and-forget
        refreshReviewBadge().catch(() => {});
        updateReviewerUI();
    } catch (e) {
        console.error('Init failed:', e);
        document.getElementById('country-list').innerHTML =
            '<div class="side-placeholder"><span class="msg-error">The data could not be loaded. Please reload the page in a minute.</span></div>';
    }

    // Prevent map interaction through the filter panel
    const fp = document.getElementById('filter-panel');
    L.DomEvent.disableClickPropagation(fp);
    L.DomEvent.disableScrollPropagation(fp);

    // Mobile: start with sidebar, filter panel and legend collapsed
    if (window.innerWidth < 768) {
        setSidebarCollapsed(true);
        if (!filterCollapsed) toggleFilterPanel();
        const legBtn = document.querySelector('.leg-toggle');
        if (legBtn) setLegendOpen(legBtn, false);
    }
});

// ── API ────────────────────────────────────────────────────────────────────

/**
 * Fetch JSON from an API endpoint with timeout and error classification.
 * @param {string} url - API endpoint path
 * @param {object} [opts] - fetch options; supports extra `timeout` (ms, default 15000)
 * @returns {Promise<any>} parsed JSON response
 */
async function api(url, opts = {}) {
    const timeout = opts.timeout || 15000;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeout);
    try {
        const r = await fetch(url, { ...opts, signal: ctrl.signal });
        if (!r.ok) {
            let detail = `${r.status} ${r.statusText}`;
            try { const d = await r.json(); if (d.detail) detail = d.detail; } catch { /* non-JSON error body */ }
            const err = new Error(`${detail} — ${url}`);
            err.status = r.status;
            throw err;
        }
        return await r.json();
    } catch (e) {
        if (e.name === 'AbortError') throw new Error(`Request timeout: ${url}`);
        throw e;
    } finally {
        clearTimeout(timer);
    }
}

// ── Stats bar ──────────────────────────────────────────────────────────────

let _stats = null; // kept so updateStatsBar() can re-render after layer toggles

/** Render global statistics in the stats bar. */
function renderStats(s) {
    _stats = s;
    const n = v => Number(v || 0).toLocaleString('en-GB');
    document.getElementById('stats-bar').innerHTML =
        `<span id="stat-a1">${n(s.total_unique_facilities)} research</span>` +
        `<span id="stat-a1-sep">&nbsp;·&nbsp;</span>` +
        `<span id="stat-a2">${n(s.total_unique_defence)} defence</span>` +
        `<span id="stat-a2-sep">&nbsp;·&nbsp;</span>` +
        `<span id="stat-g">${n(s.total_unique_vaccine)} vaccine</span>` +
        `<span id="stat-g-sep">&nbsp;·&nbsp;</span>` +
        `${n(s.total_countries)} countries`;
    // About dialog: counts, year range and the share not on the map come from /api/stats,
    // so they stay right after each annual data load.
    const set = (id, v) => { const el = document.getElementById(id); if (el && v != null) el.textContent = v; };
    set('about-sub-count', s.total_submissions);
    set('about-country-count', s.total_countries);
    if (s.year_min && s.year_max) set('about-year-range', `${s.year_min}–${s.year_max}`);
    if (s.total_facility_years && s.geocoded_facility_years != null) {
        const missing = 1 - s.geocoded_facility_years / s.total_facility_years;
        set('about-ungeocoded', `about ${Math.max(1, Math.round(missing * 100))}%`);
    }
    updateStatsBar();
}

// Show/hide per-layer counts in the stats bar to match the active layer checkboxes.
function updateStatsBar() {
    if (!_stats) return;
    [['A1','a1'], ['A2','a2'], ['G','g']].forEach(([layer, key]) => {
        const el  = document.getElementById(`stat-${key}`);
        const sep = document.getElementById(`stat-${key}-sep`);
        const show = STATE.layers[layer];
        if (el)  el.hidden  = !show;
        if (sep) sep.hidden = !show;
    });
}

// ── Map ────────────────────────────────────────────────────────────────────

// ── Theme ──────────────────────────────────────────────────────────────────

const _systemDark = window.matchMedia('(prefers-color-scheme: dark)');

function _savedTheme() {
    try {
        const saved = localStorage.getItem('cbm-theme');
        if (saved === 'light' || saved === 'dark') return saved;
    } catch (_) {}
    return null;
}

function initTheme() {
    // theme-init.js already applied the theme before CSS rendered. Repeat the same
    // rule here in case that script was blocked: a saved choice, else the device setting.
    const theme = _savedTheme() || (_systemDark.matches ? 'dark' : 'light');
    document.documentElement.dataset.theme = theme;
    _syncThemeControls();
    // Follow the device setting live, unless the visitor has chosen a theme here
    _systemDark.addEventListener('change', () => {
        if (!_savedTheme()) applyTheme(_systemDark.matches ? 'dark' : 'light', false);
    });
}

/** Switch theme. `save` false = follow the device (nothing stored). */
function applyTheme(theme, save = true) {
    document.documentElement.dataset.theme = theme;
    try {
        if (save) localStorage.setItem('cbm-theme', theme);
        else localStorage.removeItem('cbm-theme');
    } catch (_) {}
    _swapTile(theme);
    restyleChoropleth();
    _syncThemeControls();
}

/** Theme choice from the About dialog: 'light', 'dark' or 'system'. */
function setThemeChoice(choice) {
    if (choice === 'system') applyTheme(_systemDark.matches ? 'dark' : 'light', false);
    else applyTheme(choice, true);
}

function _syncThemeControls() {
    const theme = document.documentElement.dataset.theme;
    const saved = _savedTheme();
    const toggle = document.getElementById('theme-toggle');
    if (toggle) toggle.setAttribute('aria-pressed', String(theme === 'dark'));
    [['theme-btn-light', saved === 'light'], ['theme-btn-dark', saved === 'dark'], ['theme-btn-system', !saved]]
        .forEach(([id, on]) => {
            const b = document.getElementById(id);
            if (b) b.setAttribute('aria-pressed', String(on));
        });
}

function _swapTile(theme) {
    if (!map || !_tileLayer) return;
    map.removeLayer(_tileLayer);
    _tileLayer = _makeTileLayer(theme).addTo(map);
    _tileLayer.bringToBack();
}

// Leaflet's noWrap still requests tiles past the antimeridian (x < 0 or
// x >= 2^z); Esri answers those with a "Map data not yet available" tile, so
// clamp requests to the real world with `bounds`.
function _makeTileLayer(theme) {
    return L.tileLayer(TILE_URLS[theme], {
        attribution: TILE_ATTRIBUTION,
        maxNativeZoom: TILE_MAX_NATIVE_ZOOM,
        maxZoom: 19,
        noWrap: true,
        bounds: [[-90, -180], [90, 180]],
    });
}

// Lowest zoom at which the world (256 * 2^z px) still fills the map's width,
// so wide screens don't show empty gutters either side. Never below 2.
function _fitWorldMinZoom() {
    const z = Math.log2(map.getSize().x / 256);
    return Math.max(2, Math.ceil(z * 4) / 4);
}

// ── Map ────────────────────────────────────────────────────────────────────

/** Initialize Leaflet map, tile layers, and marker cluster groups. */
function initMap() {
    map = L.map('map', {
        zoomControl: false,
        minZoom: 2,
        zoomSnap: 0.25,
        maxBounds: [[-90, -180], [90, 180]],
        maxBoundsViscosity: 1.0,
    });
    map.setMinZoom(_fitWorldMinZoom());
    map.setView([20, 0], map.getMinZoom());
    map.on('resize', () => map.setMinZoom(_fitWorldMinZoom()));
    const theme = document.documentElement.dataset.theme || 'light';
    _tileLayer = _makeTileLayer(theme).addTo(map);
    L.control.zoom({ position: 'topright' }).addTo(map);
}

function initClusters() {
    for (const layer of ['A1', 'A2', 'G']) {
        CLUSTERS[layer] = L.markerClusterGroup({
            showCoverageOnHover: false,
            maxClusterRadius: 40,
            chunkedLoading: true,
            // Plain navy/cream bubble with the count (a number, never data text)
            iconCreateFunction: cluster => L.divIcon({
                html: `<div><span>${Number(cluster.getChildCount())}</span></div>`,
                className: 'marker-cluster',
                iconSize: L.point(40, 40),
            }),
        });
        map.addLayer(CLUSTERS[layer]);
    }
}

// ── Marker shape and BSL helpers ───────────────────────────────────────────
// Layers differ by shape (circle / square / diamond). Research markers show the
// BSL level as an ordered light-to-dark ramp, and BSL-4 is larger with a ring.
// The colours themselves live in style.css (--bsl-1 … --bsl-4, --layer-a2, --layer-g).

function bslClass(containment) {
    const b = normalizeBsl(containment);
    return b === 'unknown' ? 'mk-bsl0' : 'mk-' + b.replace('-', '').toLowerCase();
}

/** Small inline marker shape, matching the map, for lists, pop-ups and the key. */
function markHtml(layer, containment) {
    if (layer === 'A2') return '<span class="mk mk-a2" aria-hidden="true"></span>';
    if (layer === 'G')  return '<span class="mk mk-g" aria-hidden="true"></span>';
    return `<span class="mk mk-a1 ${bslClass(containment)}" aria-hidden="true"></span>`;
}

/** A BSL value as a shape plus its text, e.g. ● BSL-3. Text is always in the ink colour. */
function bslTag(containment) {
    if (!containment) return '';
    return `<span class="bsl-tag">${markHtml('A1', containment)}${esc(containment)}</span>`;
}

function normalizeBsl(containment) {
    if (!containment) return 'unknown';
    const u = containment.toUpperCase();
    if (u.includes('4')) return 'BSL-4';
    if (u.includes('3')) return 'BSL-3';
    if (u.includes('2')) return 'BSL-2';
    if (u.includes('1')) return 'BSL-1';
    return 'unknown';
}

/** Leaflet icon for one facility: an HTML shape styled by style.css, so it follows the theme. */
function markerIcon(layer, feature) {
    const p = feature.properties;
    let cls;
    if (layer === 'A1' && STATE.showLapsed && _lapsedIds.has(p.id)) cls = 'mk mk-a1 mk-lapsed';
    else if (layer === 'A1') cls = `mk mk-a1 ${bslClass(p.containment)}`;
    else if (layer === 'A2') cls = 'mk mk-a2';
    else cls = 'mk mk-g';
    const big = cls.includes('mk-bsl4');
    const size = big ? 30 : 22;
    return L.divIcon({
        html: `<span class="${cls}"></span>`,
        className: 'mk-wrap',
        iconSize: [size, size],
        iconAnchor: [size / 2, size / 2],
        tooltipAnchor: [0, -size / 2],
        popupAnchor: [0, -size / 2],
    });
}

// ── Filter logic ───────────────────────────────────────────────────────────

function computeLatestYears() {
    for (const layer of ['A1', 'A2', 'G']) {
        if (!DATA[layer]) continue;
        const m = {};
        for (const f of DATA[layer].features) {
            const { country_iso3, year } = f.properties;
            if (!m[country_iso3] || year > m[country_iso3]) m[country_iso3] = year;
        }
        LATEST_YEAR[layer] = m;
    }
}

// Pre-compute latest year seen per canonical_facility_id across all A1 records.
// Used by the lapsed declarations view to find a facility's last known appearance.
function computeLatestFacilityYears() {
    if (!DATA.A1) return;
    for (const f of DATA.A1.features) {
        const id   = f.properties.id;
        const year = f.properties.year;
        if (!LATEST_FACILITY_YEAR[id] || year > LATEST_FACILITY_YEAR[id]) {
            LATEST_FACILITY_YEAR[id] = year;
        }
    }
}

// Return a Set of facility ids that are "lapsed": their last known declaration was
// STATE.lapsedThreshold or more years before the country's most recent submission.
function computeLapsedIds() {
    const lapsed = new Set();
    if (!DATA.A1) return lapsed;
    const facilityIds = new Set(DATA.A1.features.map(f => f.properties.id));
    facilityIds.forEach(fid => {
        const facilityLastYear = LATEST_FACILITY_YEAR[fid];
        if (!facilityLastYear) return;
        // Find the country for this facility (any feature with this id)
        const sample = DATA.A1.features.find(f => f.properties.id === fid);
        if (!sample) return;
        const countryIso3     = sample.properties.country_iso3;
        const countryLastYear = LATEST_YEAR.A1?.[countryIso3] ?? facilityLastYear;
        if ((countryLastYear - facilityLastYear) >= STATE.lapsedThreshold) {
            lapsed.add(fid);
        }
    });
    return lapsed;
}

// ── Lapsed filter UI handlers ───────────────────────────────────────────────

function onLapsedToggle() {
    STATE.showLapsed = document.getElementById('lapsed-toggle').checked;
    const row = document.getElementById('lapsed-threshold-row');
    if (row) row.hidden = !STATE.showLapsed;
    // Lapsed mode ignores the year filter (always shows latest per facility)
    if (STATE.showLapsed && STATE.year !== null) {
        // Force to "all years" mode
        const allYears = document.getElementById('all-years');
        if (allYears) allYears.checked = true;
        onAllYearsToggle();
        return; // onAllYearsToggle already calls applyFilters
    }
    applyFilters();
}

function onLapsedThresholdChange(val) {
    const n = parseInt(val);
    if (!isNaN(n) && n >= 1) {
        STATE.lapsedThreshold = n;
        applyFilters();
    }
}

function matchesFilter(layer, feature) {
    const p = feature.properties;

    if (layer === 'A1' && STATE.showLapsed && STATE.year === null) {
        // Lapsed mode: show only the latest record per facility (not per country)
        // so each facility gets exactly one marker, styled lapsed if it went dark
        const facilityLatest = LATEST_FACILITY_YEAR[p.id];
        if (facilityLatest && p.year !== facilityLatest) return false;
    } else if (STATE.year !== null) {
        if (p.year !== STATE.year) return false;
    } else {
        // Default: show only each country's latest submission year
        const latest = LATEST_YEAR[layer]?.[p.country_iso3];
        if (latest && p.year !== latest) return false;
    }

    if (STATE.hideLow && p.geocode_conf === 'low') return false;
    if (layer === 'A1' && !STATE.bsl[normalizeBsl(p.containment)]) return false;
    // AI results identify defence facilities by canonical entity id
    if (STATE.aiFilterIds && !STATE.aiFilterIds.has(`${layer}:${layer === 'A2' ? p.entity_id : p.id}`)) return false;
    return true;
}

/** Apply current filter state to map layers and update visible markers. */
function applyFilters() {
    // Recompute lapsed set before any layer is processed
    if (STATE.showLapsed && DATA.A1) {
        _lapsedIds = computeLapsedIds();
    } else {
        _lapsedIds = new Set();
    }

    for (const layer of ['A1', 'A2', 'G']) {
        CLUSTERS[layer].clearLayers();
        if (!STATE.layers[layer] || !DATA[layer]) continue;

        const visible = DATA[layer].features.filter(f => matchesFilter(layer, f));
        if (visible.length === 0) continue;

        const leafletLayers = L.geoJSON(
            { type: 'FeatureCollection', features: visible },
            {
                // keyboard: false — hundreds of map markers would each be a tab stop;
                // the country list is the keyboard route to the same records.
                // bubblingMouseEvents: false keeps a marker click from reaching the
                // country shape underneath.
                pointToLayer: (f, ll) => L.marker(ll, {
                    icon: markerIcon(layer, f), keyboard: false, bubblingMouseEvents: false,
                }),
                onEachFeature: (f, lyr) => {
                    lyr.bindPopup(() => buildPopup(layer, f), { maxWidth: 300 });
                    // Hover tooltip: brief summary before committing to a click
                    lyr.bindTooltip(() => buildHoverTooltip(layer, f), {
                        permanent:   false,
                        direction:   'top',
                        sticky:      false,
                        opacity:     1,
                        className:   'marker-tooltip',
                    });
                },
            }
        ).getLayers();

        CLUSTERS[layer].addLayers(leafletLayers);
    }

    updateActiveFiltersBar();
    updateHash();
}

/** A small tooltip built with textContent (never parsed as HTML). */
function tipEl(title, sub) {
    const div = document.createElement('div');
    const strong = document.createElement('strong');
    strong.textContent = title;
    div.appendChild(strong);
    if (sub) {
        const s = document.createElement('span');
        s.className = 'tip-sub';
        s.textContent = sub;
        div.appendChild(s);
    }
    return div;
}

// Build a compact hover tooltip (shown on desktop mouse-over before click)
function buildHoverTooltip(layer, feature) {
    const p = feature.properties;
    const name = p.name || '[Unnamed facility]';
    const yearStr = p.year ? ` · ${p.year}` : '';
    const lapsed = layer === 'A1' && STATE.showLapsed && _lapsedIds.has(p.id) ? ' · lapsed' : '';
    if (layer === 'A1') return tipEl(name, `Research, ${p.containment || 'containment unknown'}${yearStr}${lapsed}`);
    if (layer === 'A2') return tipEl(name, `Defence facility${yearStr}`);
    return tipEl(name, `Vaccine facility${yearStr}`);
}

function buildPopup(layer, feature) {
    const p = feature.properties;
    const loc = [p.city, p.country_name].filter(Boolean).join(', ');
    const kind = layer === 'A1'
        ? `<span class="bsl-tag">${markHtml('A1', p.containment)}Research, ${esc(p.containment || 'containment unknown')}</span>`
        : layer === 'A2'
        ? `<span class="bsl-tag">${markHtml('A2')}Defence facility</span>`
        : `<span class="bsl-tag">${markHtml('G')}Vaccine facility</span>`;

    const historyLink = layer === 'A1'
        ? `<button type="button" class="link-btn" data-action="show-entity" data-entity-id="${esc(p.id)}">Full history</button>`
        : layer === 'G'
        ? `<button type="button" class="link-btn" data-action="show-vaccine-entity" data-entity-id="${esc(p.id)}">Full history</button>`
        : p.entity_id
        ? `<button type="button" class="link-btn" data-action="show-defence-entity" data-entity-id="${esc(p.entity_id)}">Full history</button>`
        : '';

    // Agents preview line (A1 only)
    const agentsLine = (layer === 'A1' && p.agents_summary)
        ? `<div class="popup-agents">${esc(p.agents_summary.slice(0, 80))}${p.agents_summary.length > 80 ? '…' : ''}</div>`
        : '';

    return `<div class="fac-popup">
        <span class="fac-popup-name">${esc(p.name || 'Unnamed facility')}</span>
        <div class="popup-loc">${esc(loc)}</div>
        <div class="popup-meta">${kind}<span class="decl">declared ${esc(p.year)}</span></div>
        ${agentsLine}
        ${historyLink}
    </div>`;
}

// ── Filter panel UI ────────────────────────────────────────────────────────

function setSidebarCollapsed(collapsed) {
    const sidebar = document.getElementById('sidebar');
    const tab     = document.getElementById('sidebar-tab');
    const overlay = document.getElementById('mobile-overlay');
    sidebar.classList.toggle('collapsed', collapsed);
    tab.setAttribute('aria-expanded', String(!collapsed));
    tab.title = collapsed ? 'Show the country list' : 'Hide the country list';
    if (overlay) overlay.classList.toggle('show', !collapsed && window.innerWidth < 768);
    setTimeout(() => map && map.invalidateSize(), 260);
}

function toggleSidebar() {
    setSidebarCollapsed(!document.getElementById('sidebar').classList.contains('collapsed'));
}

// On mobile, open the sidebar if it is currently collapsed (e.g. after tapping a map marker).
function ensureSidebarOpen() {
    if (window.innerWidth < 768 && document.getElementById('sidebar').classList.contains('collapsed')) {
        toggleSidebar();
    }
}

function toggleFilterPanel() {
    filterCollapsed = !filterCollapsed;
    document.getElementById('fp-body').hidden = filterCollapsed;
    const btn = document.getElementById('fp-collapse');
    btn.setAttribute('aria-expanded', String(!filterCollapsed));
    btn.title = filterCollapsed ? 'Show filters' : 'Hide filters';
    btn.querySelector('svg').style.transform = filterCollapsed ? 'rotate(180deg)' : '';
}

function onFilterChange() {
    // Read layer checkboxes
    for (const layer of ['A1', 'A2', 'G']) {
        STATE.layers[layer] = document.getElementById(`layer-${layer}`).checked;
    }

    // Read BSL checkboxes
    document.querySelectorAll('input[name="bsl"]').forEach(cb => {
        STATE.bsl[cb.value] = cb.checked;
    });

    // Show warning when BSL filter is partial and other layers are visible
    const bslAllChecked = Object.values(STATE.bsl).every(Boolean);
    const otherLayersVisible = STATE.layers.A2 || STATE.layers.G;
    const warn = document.getElementById('bsl-warning');
    if (warn) warn.hidden = !(!bslAllChecked && otherLayersVisible);

    // Read geocode confidence
    STATE.hideLow = document.getElementById('hide-low').checked;

    applyFilters();
    updateStatsBar();
    updateActiveFiltersBar();
}

// Called from the pathogen chart — redirects to AI search instead of organism filter.
function applyOrganismFilter(term) {
    if (!term) return;
    showAIQuery('facilities working with ' + term);
}

// ── AI filter ───────────────────────────────────────────────────────────────

function clearAIFilter() {
    STATE.aiFilterIds = null;
    updateActiveFilterChips();
    applyFilters();
}

function clearAllFilters() {
    STATE.aiFilterIds = null;
    STATE.hideLow = false;
    STATE.showLapsed = false;
    STATE.year = null;
    STATE.bsl    = { 'BSL-4': true, 'BSL-3': true, 'BSL-2': true, 'BSL-1': true, unknown: true };
    STATE.layers = { A1: true, A2: true, G: true };
    // Sync layer checkboxes
    ['A1', 'A2', 'G'].forEach(l => {
        const cb = document.getElementById('layer-' + l);
        if (cb) cb.checked = true;
    });
    // Sync BSL checkboxes
    document.querySelectorAll('input[name="bsl"]').forEach(cb => { cb.checked = true; });
    const allYears = document.getElementById('all-years');
    if (allYears) allYears.checked = true;
    const yearSlider = document.getElementById('year-slider');
    if (yearSlider) { yearSlider.setAttribute('disabled', ''); }
    const yearInput = document.getElementById('year-input');
    if (yearInput) { yearInput.setAttribute('disabled', ''); }
    const playBtn = document.getElementById('year-play');
    if (playBtn) { playBtn.setAttribute('disabled', ''); stopYearPlay(); }
    const hideLowCb = document.getElementById('hide-low');
    if (hideLowCb) hideLowCb.checked = false;
    const lapsedToggle = document.getElementById('lapsed-toggle');
    if (lapsedToggle) lapsedToggle.checked = false;
    const lapsedRow = document.getElementById('lapsed-threshold-row');
    if (lapsedRow) lapsedRow.hidden = true;
    const bslWarn = document.getElementById('bsl-warning');
    if (bslWarn) bslWarn.hidden = true;
    updateActiveFilterChips();
    applyFilters();
    _announceFilters('All filters cleared.');
}

function updateActiveFilterChips() {
    updateActiveFiltersBar();
}

function onAllYearsToggle() {
    const allChecked = document.getElementById('all-years').checked;
    const slider   = document.getElementById('year-slider');
    const numInput = document.getElementById('year-input');
    const playBtn  = document.getElementById('year-play');
    if (allChecked) {
        stopYearPlay();
        slider.setAttribute('disabled', '');
        numInput.setAttribute('disabled', '');
        if (playBtn) playBtn.setAttribute('disabled', '');
        STATE.year = null;
    } else {
        slider.removeAttribute('disabled');
        numInput.removeAttribute('disabled');
        if (playBtn) playBtn.removeAttribute('disabled');
        STATE.year = parseInt(slider.value);
        numInput.value = STATE.year;
    }
    applyFilters();
}

// ── Year animation ──────────────────────────────────────────────────────────

function getDataYears() {
    // Return sorted list of years that have at least one visible-layer feature
    const years = new Set();
    for (const layer of ['A1', 'A2', 'G']) {
        if (!DATA[layer]) continue;
        for (const f of DATA[layer].features) years.add(f.properties.year);
    }
    return [...years].sort((a, b) => a - b);
}

let _playYears = [];
let _playIdx   = 0;

function toggleYearPlay() {
    if (_playInterval) stopYearPlay();
    else startYearPlay();
}

function startYearPlay() {
    // Respect prefers-reduced-motion: skip animation entirely, jump to last year
    if (_prefersReducedMotion.matches) {
        const years = getDataYears();
        if (years.length) _setPlayYear(years[years.length - 1]);
        return;
    }

    // Ensure specific-year mode is active
    const allYears = document.getElementById('all-years');
    if (allYears && allYears.checked) {
        allYears.checked = false;
        onAllYearsToggle();
    }
    const slider = document.getElementById('year-slider');
    const btn    = document.getElementById('year-play');
    if (!slider) return;

    // Build the list of years that actually have data
    _playYears = getDataYears();
    if (_playYears.length === 0) return;

    // Start from the beginning if at (or past) the last data year
    const current = parseInt(slider.value);
    const lastDataYear = _playYears[_playYears.length - 1];
    if (current >= lastDataYear) {
        _playIdx = 0;
    } else {
        // Resume from nearest data year >= current
        _playIdx = _playYears.findIndex(y => y >= current);
        if (_playIdx < 0) _playIdx = 0;
    }

    // Jump immediately to starting year
    _setPlayYear(_playYears[_playIdx]);

    _setPlayButton(true);

    _playInterval = setInterval(() => {
        _playIdx++;
        if (_playIdx >= _playYears.length) { stopYearPlay(); return; }
        _setPlayYear(_playYears[_playIdx]);
    }, 900);
}

function _setPlayYear(year) {
    const slider = document.getElementById('year-slider');
    const numInput = document.getElementById('year-input');
    slider.value   = year;
    numInput.value = year;
    STATE.year     = year;
    applyFilters();
}

function stopYearPlay() {
    const wasPlaying = !!_playInterval;
    clearInterval(_playInterval);
    _playInterval = null;
    _setPlayButton(false);
    if (wasPlaying) updateActiveFiltersBar();   // announce the year it stopped on
}

/** Play/pause button: icon, name and tooltip change together (screen readers hear the same). */
function _setPlayButton(playing) {
    const btn = document.getElementById('year-play');
    if (!btn) return;
    const label = playing ? 'Pause year animation' : 'Play year animation';
    btn.setAttribute('aria-label', label);
    btn.title = label;
    btn.querySelector('.icon-play').hidden = playing;
    btn.querySelector('.icon-pause').hidden = !playing;
}

let _yearInputTimer = null;

// Called when the number input is typed into
function onYearInput(val) {
    const y = parseInt(val);
    if (isNaN(y)) return;
    STATE.year = y;
    const slider = document.getElementById('year-slider');
    if (y >= parseInt(slider.min) && y <= parseInt(slider.max)) slider.value = y;
    clearTimeout(_yearInputTimer);
    _yearInputTimer = setTimeout(applyFilters, 400);
}

// Called when the range slider is dragged
function onYearSlider(val) {
    const y = parseInt(val);
    STATE.year = y;
    document.getElementById('year-input').value = y;
}

function initYearSlider(minYear, maxYear) {
    const slider   = document.getElementById('year-slider');
    const numInput = document.getElementById('year-input');
    slider.min   = minYear;   slider.max   = maxYear;
    numInput.min = minYear;   numInput.max = maxYear;
    document.getElementById('yr-min').textContent = minYear;
    document.getElementById('yr-max').textContent = maxYear;
    // Set the value only after min/max: a permalink year restored earlier by
    // restoreFromHash would otherwise have been clamped to the default range.
    slider.value   = STATE.year ?? maxYear;
    numInput.value = STATE.year ?? maxYear;
    // Ensure disabled state matches checkbox
    const allChecked = document.getElementById('all-years').checked;
    const playBtn = document.getElementById('year-play');
    if (allChecked) {
        slider.setAttribute('disabled', '');
        numInput.setAttribute('disabled', '');
        if (playBtn) playBtn.setAttribute('disabled', '');
    } else {
        slider.removeAttribute('disabled');
        numInput.removeAttribute('disabled');
        if (playBtn) playBtn.removeAttribute('disabled');
    }
}

// ── CSV Export ─────────────────────────────────────────────────────────────

function exportCSV() {
    // FEATURE 3: added agents_summary column; filename encodes active layers
    const header = ['layer', 'id', 'name', 'country_iso3', 'country_name', 'year',
                    'containment', 'city', 'geocode_conf', 'lat', 'lon', 'agents_summary'];
    const rows = [header];

    const activeLayers = [];
    for (const layer of ['A1', 'A2', 'G']) {
        if (!STATE.layers[layer] || !DATA[layer]) continue;
        activeLayers.push(layer);
        DATA[layer].features
            .filter(f => matchesFilter(layer, f))
            .forEach(f => {
                const p = f.properties;
                const [lon, lat] = f.geometry.coordinates;
                rows.push([
                    layer,
                    p.id, p.name, p.country_iso3, p.country_name, p.year,
                    p.containment || '', p.city || '', p.geocode_conf || '',
                    lat.toFixed(5), lon.toFixed(5),
                    p.agents_summary || '',   // FEATURE 3: agents column
                ]);
            });
    }

    const csv = rows.map(csvRow).join('\n');

    // FEATURE 3: filename encodes active layers (e.g. cbm-A1-G-2023.csv)
    const layerStr = activeLayers.join('-');
    const yearStr  = STATE.year ? '-' + STATE.year : '';
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
    a.download = `cbm-${layerStr}${yearStr}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
}

// ── JSON Export ─────────────────────────────────────────────────────────────

/** Export currently filtered map features as a JSON file. */
function exportJSON() {
    const features = [];
    const activeLayers = [];
    for (const layer of ['A1', 'A2', 'G']) {
        if (!STATE.layers[layer] || !DATA[layer]) continue;
        activeLayers.push(layer);
        DATA[layer].features
            .filter(f => matchesFilter(layer, f))
            .forEach(f => features.push(f.properties));
    }
    if (!features.length) return;
    const blob = new Blob([JSON.stringify(features, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    const layerStr = activeLayers.join('-');
    const yearStr  = STATE.year ? '-' + STATE.year : '';
    a.download = `cbm-${layerStr}${yearStr}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
}

// ── URL Hash (permalink) ───────────────────────────────────────────────────

function updateHash() {
    const p = new URLSearchParams();

    const activeLayers = Object.keys(STATE.layers).filter(k => STATE.layers[k]);
    if (activeLayers.length < 3) p.set('layers', activeLayers.join(','));

    const activeBsl = Object.keys(STATE.bsl).filter(k => STATE.bsl[k]);
    if (activeBsl.length < 5) p.set('bsl', activeBsl.join(','));

    if (STATE.year)    p.set('year', STATE.year);
    if (STATE.hideLow) p.set('conf', 'nol');

    const qs = p.toString();
    const href = qs ? '#' + qs : location.pathname + location.search;
    clearTimeout(_hashTimer);
    _hashTimer = setTimeout(() => history.replaceState(null, '', href), 100);
}

function restoreFromHash() {
    const hash = location.hash.slice(1);
    if (!hash) return;
    const p = new URLSearchParams(hash);

    if (p.has('layers')) {
        const active = new Set(p.get('layers').split(','));
        for (const k of Object.keys(STATE.layers)) {
            STATE.layers[k] = active.has(k);
            const el = document.getElementById(`layer-${k}`);
            if (el) el.checked = STATE.layers[k];
        }
    }

    if (p.has('bsl')) {
        const active = new Set(p.get('bsl').split(','));
        for (const k of Object.keys(STATE.bsl)) {
            STATE.bsl[k] = active.has(k);
        }
        document.querySelectorAll('input[name="bsl"]').forEach(cb => {
            cb.checked = STATE.bsl[cb.value] ?? true;
        });
    }

    if (p.has('year')) {
        STATE.year = parseInt(p.get('year'));
        const slider   = document.getElementById('year-slider');
        const numInput = document.getElementById('year-input');
        if (slider)   { slider.value   = STATE.year; slider.disabled   = false; }
        if (numInput) { numInput.value = STATE.year; numInput.disabled = false; }
        const allYears = document.getElementById('all-years');
        if (allYears) allYears.checked = false;
    }

    if (p.get('conf') === 'nol') {
        STATE.hideLow = true;
        const el = document.getElementById('hide-low');
        if (el) el.checked = true;
    }
}

// ── Choropleth ─────────────────────────────────────────────────────────────

/** Ordered step 0–5 of the teal ramp for a submission rate (0 = no substantive returns). */
function choroStep(rate) {
    if (rate == null || !(rate > 0)) return 0;
    if (rate > 0.8) return 5;
    if (rate > 0.6) return 4;
    if (rate > 0.4) return 3;
    if (rate > 0.2) return 2;
    return 1;
}

// FEATURE 4: Stored world GeoJSON so updateChoropleth() can re-render without re-fetching
let _worldGeoJSON = null;
// Rates the choropleth is currently showing (so a theme change can re-colour it)
let _choroRates = null;

/** Style and tooltip text for one country shape. */
function _choroFor(iso3, name, rates) {
    const isRestricted = bwcMembership[iso3] === 'restricted' || RESTRICTED_NAMES.has(name);
    const d = rates[iso3];
    if (isRestricted) return { style: CHORO_STYLE_RESTRICTED(), status: 'Submitted CBM (restricted, not public)', d: null };
    if (d) {
        const pct = d.a1_rate != null ? `, ${Math.round(+d.a1_rate * 100)}% with a substantive Form ${choroForm}` : '';
        return { style: CHORO_STYLE_CBM(choroStep(+d.a1_rate)),
                 status: `${d.submission_count} public submission${d.submission_count !== 1 ? 's' : ''}${pct}`, d };
    }
    if (bwcMembership[iso3] === 'non_party') return { style: CHORO_STYLE_NON_PARTY(), status: 'Not a BWC member', d: null };
    if (bwcMembership[iso3] === 'signatory') return { style: CHORO_STYLE_SIGNATORY(), status: 'BWC signatory (signed, not ratified)', d: null };
    return { style: CHORO_STYLE_NO_DATA(), status: 'BWC state party, no public CBM data', d: null };
}

/**
 * FEATURE 4: Apply a new set of compliance rates to the existing choropleth layer.
 * Updates both fill colours and tooltips. Called on initial load, on form change and on theme change.
 * @param {Object} rates - Map of iso3 → {a1_rate, submission_count, country_name}
 */
function updateChoropleth(rates) {
    if (!choroLayer) return;
    _choroRates = rates;
    choroLayer.eachLayer(layer => {
        const iso3 = layer.feature.properties['ISO3166-1-Alpha-3'];
        const name = layer.feature.properties.name;
        const c = _choroFor(iso3, name, rates);
        layer.setStyle(c.style);
        layer.setTooltipContent(tipEl(name, c.status));
    });

    // FEATURE 4: update legend title to reflect current form
    const titleEl = document.getElementById('leg-rate-title');
    if (titleEl) titleEl.textContent = `Share substantive, Form ${choroForm}`;
}

/** Re-read the theme's colours into the country shapes. */
function restyleChoropleth() {
    if (choroLayer && _choroRates) updateChoropleth(_choroRates);
}

/**
 * FEATURE 4: Called when the choropleth form selector changes.
 * Fetches new compliance rates and re-renders the choropleth.
 */
async function onChoroFormChange() {
    const sel = document.getElementById('choro-form-select');
    if (!sel) return;
    const form = sel.value;
    choroForm = form;
    try {
        const newRates = await api(`/api/map/compliance/${form}`);
        if (choroForm !== form) return; // a newer selection superseded this one
        const rateMap = {};
        // The form-specific endpoint returns 'rate'; updateChoropleth reads 'a1_rate'.
        // These rates are for the choropleth only: complianceRates must keep the
        // A1 rates, which the subtitle, global table and report label as "A1".
        newRates.forEach(c => { rateMap[c.country_iso3] = { ...c, a1_rate: c.rate ?? c.a1_rate }; });
        updateChoropleth(rateMap);
    } catch (e) {
        console.warn('Failed to fetch compliance for form', choroForm, e);
    }
}

/** Load/update the choropleth background layer on the map. */
async function loadChoropleth() {
    try {
        if (!_worldGeoJSON) {
            _worldGeoJSON = await fetch('/static/countries.geojson').then(r => r.json());
        }
        const world = _worldGeoJSON;

        _choroRates = complianceRates;
        choroLayer = L.geoJSON(world, {
            style: feature => _choroFor(feature.properties['ISO3166-1-Alpha-3'], feature.properties.name, complianceRates).style,
            onEachFeature: (feature, layer) => {
                const iso3 = feature.properties['ISO3166-1-Alpha-3'];
                const name = feature.properties.name;
                const c = _choroFor(iso3, name, complianceRates);
                layer.bindTooltip(tipEl(name, c.status), { sticky: true, className: 'choro-tip' });
                if (c.d) layer.on('click', () => selectCountry(iso3));
            },
        });

        choroLayer.addTo(map);
        choroLayer.bringToBack();
    } catch (e) {
        console.warn('Choropleth unavailable (network?):', e.message);
    }
}

// ── Legend ─────────────────────────────────────────────────────────────────

function addLegend() {
    const LegendControl = L.Control.extend({
        onAdd() {
            const div = L.DomUtil.create('section', 'map-legend');
            div.setAttribute('aria-labelledby', 'leg-heading');
            const row = (mark, label) => `<div class="leg-row">${mark}${label}</div>`;
            const sw = cls => `<span class="sw ${cls}" aria-hidden="true"></span>`;
            div.innerHTML =
                `<div class="leg-header">
                    <h2 class="leg-header-title m-0" id="leg-heading">Key</h2>
                    <button class="btn-secondary btn-small leg-toggle" data-action="toggle-legend" aria-expanded="true" aria-controls="leg-body">Hide</button>
                </div>` +
                `<div class="leg-body" id="leg-body">` +
                `<h3 class="leg-title">Research, circles, by BSL</h3>` +
                [['BSL-4 (larger, ringed)','BSL-4'],['BSL-3','BSL-3'],['BSL-2','BSL-2'],['BSL-1','BSL-1'],['Unknown (hollow)',null]]
                    .map(([l, c]) => row(markHtml('A1', c), l)).join('') +
                `<h3 class="leg-title">Other layers</h3>` +
                row(markHtml('A2'), 'Defence (A2), squares') +
                row(markHtml('G'), 'Vaccine (G), diamonds') +
                `<h3 class="leg-title" id="leg-rate-title">Share substantive, Form ${esc(choroForm)}</h3>` +
                [['Over 80%', 'sw-choro-5'], ['60–80%', 'sw-choro-4'], ['40–60%', 'sw-choro-3'],
                 ['20–40%', 'sw-choro-2'], ['1–20%', 'sw-choro-1'], ['None', 'sw-choro-0']]
                    .map(([l, c]) => row(sw(c), l)).join('') +
                `<h3 class="leg-title">BWC membership</h3>` +
                row(sw('sw-restricted'), 'Restricted (CHN, FRA, RUS, IND)') +
                row(sw('sw-none'), 'State party, no public CBM') +
                row(sw('sw-none sw-dots'), 'Signatory (not ratified)') +
                row(sw('sw-hatch'), 'Not a member') +
                `</div>`;
            L.DomEvent.disableClickPropagation(div);
            L.DomEvent.disableScrollPropagation(div);
            return div;
        },
    });
    new LegendControl({ position: 'bottomright' }).addTo(map);
}

/** Toggle legend body visibility and update ARIA state. */
function setLegendOpen(btn, open) {
    const body = document.getElementById(btn.getAttribute('aria-controls'));
    if (body) body.hidden = !open;
    btn.textContent = open ? 'Hide' : 'Show';
    btn.setAttribute('aria-expanded', String(open));
}

function toggleLegend(btn) {
    setLegendOpen(btn, btn.getAttribute('aria-expanded') !== 'true');
}

// ── Sidebar panel switcher ─────────────────────────────────────────────────

function showPanel(name, focus = false) {
    document.getElementById('panel-list').hidden   = name !== 'list';
    document.getElementById('panel-detail').hidden = name !== 'detail';
    if (!focus) return;
    // Move keyboard focus to where the content now is (the old control has been hidden)
    if (name === 'detail') {
        document.getElementById('detail-title').focus();
    } else {
        const current = _currentIso3 &&
            document.querySelector(`.country-item[data-iso3="${CSS.escape(_currentIso3)}"]`);
        (current || document.getElementById('country-list')).focus();
    }
}

// ── Country list ───────────────────────────────────────────────────────────

function _plural(n, one, many) { return `${n} ${n === 1 ? one : many}`; }

function renderCountryList(countries) {
    document.getElementById('country-count').textContent = `${countries.length}`;
    // Each country is a real button: reachable by Tab, opened with Enter or Space
    const html = countries.map(c => {
        const ts   = _transparencyMap[c.country_iso3];
        const tBadge = ts != null ? transparencyBadge(ts) : '';
        return `
        <button type="button" class="country-item" data-iso3="${esc(c.country_iso3)}" data-action="select-country">
            <span class="country-name"><span class="country-name-text">${esc(c.country_name || c.country_iso3)}</span>${tBadge}</span>
            <span class="country-meta d-block">
                ${_plural(Number(c.submission_count) || 0, 'submission', 'submissions')}
                &nbsp;·&nbsp; ${_plural(Number(c.facility_count) || 0, 'facility', 'facilities')}
                ${c.bsl4_count ? `&nbsp;·&nbsp; ${Number(c.bsl4_count)} BSL-4` : ''}
            </span>
        </button>`;
    }).join('');
    document.getElementById('country-list').innerHTML =
        html || '<div class="side-placeholder">No data</div>';
}

// Returns a badge for a 0–100 transparency score: dark text on a light tint, the score written out
const _TRANSP_TIP = 'Transparency index (0\u2013100): weighted composite of regularity (40%: how consistently this country submits CBMs each year), substantive A1 rate (40%: share of submissions with detailed facility declarations), and recency (20%: whether the country submitted in the last 3 years).';
function transparencyBadge(score, long = false) {
    const s = Math.round(Number(score));
    const cls = s >= 65 ? 'badge-good' : s >= 35 ? 'badge-mid' : 'badge-warn';
    // The tint is backed by text: a visible label in the panel and comparison, hidden text in the list
    const label = long ? 'Transparency ' : '<span class="visually-hidden">Transparency index </span>';
    return `<span class="badge-tint ${cls}" title="${esc(_TRANSP_TIP)}">${label}${s}<span class="visually-hidden"> out of 100</span></span>`;
}

// ── Country detail ─────────────────────────────────────────────────────────

/** Load and display detail panel for the selected country. */
async function selectCountry(iso3, opts = {}) {
    ensureSidebarOpen();
    _currentIso3 = iso3;
    document.querySelectorAll('.country-item').forEach(el => {
        if (el.dataset.iso3 === iso3) el.setAttribute('aria-current', 'true');
        else el.removeAttribute('aria-current');
    });
    // Clear the previous country's content first, so nothing of it can show under the new name
    const known = _countriesData.find(c => c.country_iso3 === iso3);
    document.getElementById('detail-title').textContent = (known && known.country_name) || iso3;
    document.getElementById('detail-subtitle').innerHTML = '';
    document.getElementById('compliance-grid').innerHTML = '';
    document.getElementById('facility-list').innerHTML = '';
    document.getElementById('detail-content').hidden = true;
    document.getElementById('detail-tabs').hidden = true;
    const detailLoading = document.getElementById('detail-loading');
    detailLoading.hidden = false;
    _showSkeleton(detailLoading, 5);
    _setDetailStatus(`Loading ${(known && known.country_name) || iso3}`);
    showPanel('detail', opts.focus !== false);

    try {
        const data = await api(`/api/country/${iso3}`);
        if (iso3 !== _currentIso3) return; // user selected another country meanwhile
        renderCountryDetail(data);

        // Zoom map to this country's geocoded A1 facilities
        if (DATA.A1) {
            const pts = DATA.A1.features
                .filter(f => f.properties.country_iso3 === iso3)
                .map(f => [f.geometry.coordinates[1], f.geometry.coordinates[0]]);
            if (pts.length > 0) {
                map.fitBounds(L.latLngBounds(pts), { padding: [60, 60], maxZoom: 8 });
            }
        }
    } catch (e) {
        if (iso3 !== _currentIso3) return;
        console.error(`Country ${iso3} failed to load:`, e);
        document.getElementById('detail-loading').innerHTML =
            '<span class="msg-error">This country\'s data could not be loaded. Please try again in a minute.</span>';
        _setDetailStatus('The country data could not be loaded.');
    }
}

function _setDetailStatus(text) {
    const el = document.getElementById('detail-status');
    if (el) el.textContent = text;
}

let _currentIso3  = null;
let _tabLoaded    = {};   // track which tabs have been fetched
let _defenceData  = null; // cached defence API response for current country
let _defenceSubtab = 'def-programmes'; // active defence sub-tab

function renderCountryDetail(data) {
    document.getElementById('detail-loading').hidden = true;
    document.getElementById('detail-content').hidden = false;
    document.getElementById('detail-tabs').hidden = false;
    document.getElementById('detail-title').textContent = data.country_name;
    _setDetailStatus(`${data.country_name || ''} loaded`);

    // Subtitle: submission count + A1 rate + transparency score + report export link
    const cr  = complianceRates[data.country_iso3 || _currentIso3];
    const ts  = _transparencyMap[data.country_iso3 || _currentIso3];
    const sub = document.getElementById('detail-subtitle');
    if (sub && cr) {
        const rate  = cr.a1_rate != null ? `<span>A1 substantive ${Math.round(cr.a1_rate * 100)}%</span>` : '';
        const tBadge = ts != null ? transparencyBadge(ts, true) : '';
        const exportBtn = `<button type="button" class="link-btn" data-action="export-country-report" data-iso3="${esc(data.country_iso3 || _currentIso3)}">Report card</button>`;
        sub.innerHTML = `<span>${_plural(Number(cr.submission_count) || 0, 'submission year', 'submission years')}</span>${rate}${tBadge}${exportBtn}`;
    } else if (sub) { sub.innerHTML = ''; }

    renderComplianceGrid(data.compliance);
    renderFacilityList(data.facilities);
    // Reset lazy-loaded tabs
    _tabLoaded = {};
    _defenceData = null;
    _defenceSubtab = 'def-programmes';
    _selectTabs('#defence-subtab-bar', b => b.dataset.subtab === 'def-programmes');
    document.getElementById('defence-content').setAttribute('aria-labelledby', 'def-programmes-btn');
    document.getElementById('defence-content').innerHTML    = '<div class="side-placeholder">Loading…</div>';
    document.getElementById('vaccine-content').innerHTML    = '<div class="side-placeholder">Loading…</div>';
    document.getElementById('legislation-content').innerHTML= '<div class="side-placeholder">Loading…</div>';
    document.getElementById('history-content').innerHTML    = '<div class="side-placeholder">Loading…</div>';
    // Switch to compliance tab by default
    switchDetailTab('compliance');
}

/** Mark one tab in a tab list as selected (aria-selected + roving tabindex). */
function _selectTabs(listSelector, isActive) {
    const list = typeof listSelector === 'string' ? document.querySelector(listSelector) : listSelector;
    if (!list) return;
    list.querySelectorAll('[role="tab"]').forEach(b => {
        const on = isActive(b);
        b.setAttribute('aria-selected', String(on));
        b.tabIndex = on ? 0 : -1;
    });
}

/** Switch the active tab in the country detail panel. */
function switchDetailTab(name) {
    _selectTabs('#detail-tabs', b => b.dataset.tab === name);
    document.querySelectorAll('#detail-content > .tab-pane').forEach(p => {
        p.hidden = p.id !== `tab-${name}`;
    });
    // Lazy-load tab data
    if (_currentIso3 && !_tabLoaded[name]) {
        _tabLoaded[name] = true;
        if      (name === 'defence')     loadDefenceTab(_currentIso3);
        else if (name === 'vaccine')     loadVaccineTab(_currentIso3);
        else if (name === 'legislation') loadLegislationTab(_currentIso3);
        else if (name === 'history')     loadHistoryTab(_currentIso3);
    }
}

// ── Compliance grid ────────────────────────────────────────────────────────

function renderComplianceGrid(compliance) {
    const el    = document.getElementById('compliance-grid');
    const FORMS = ['A1', 'A2', 'B', 'C', 'E', 'F', 'G'];

    if (!compliance || compliance.length === 0) {
        el.innerHTML = '<div class="side-note">No submission data</div>';
        return;
    }

    const byYear = {};
    compliance.forEach(r => {
        if (!byYear[r.year]) byYear[r.year] = {};
        byYear[r.year][r.form] = r.status;
    });
    const years = Object.keys(byYear).map(Number).sort((a, b) => b - a);

    const tdClass = s =>
        s === 'substantive'        ? 'td-sub' :
        s === 'nothing_to_declare' ? 'td-ntd' :
        s === 'limited'            ? 'td-ltd' : 'td-abs';

    // A plain table: column headers are forms, row headers are years, and each cell
    // holds its status as text for screen readers (the pattern shows it visually).
    let html =
        `<table><caption class="visually-hidden">Form submission status by year</caption>` +
        `<colgroup><col class="yr-col">${FORMS.map(() => `<col class="frm-col">`).join('')}</colgroup>` +
        `<thead><tr><th scope="col" class="yr-col">Year</th>${FORMS.map(f => `<th scope="col">${f}</th>`).join('')}</tr></thead>` +
        `<tbody>`;

    years.forEach(yr => {
        html += `<tr><th scope="row" class="yr-col num">${esc(yr)}</th>`;
        FORMS.forEach(f => {
            const s = byYear[yr][f];
            const label = s ? String(s).replace(/_/g, ' ') : 'absent';
            html += `<td class="${tdClass(s)}" title="${f} ${esc(yr)}: ${esc(label)}"><span class="visually-hidden">${esc(label)}</span></td>`;
        });
        html += '</tr>';
    });

    el.innerHTML = html + '</tbody></table>';
}

// ── Facility list in sidebar ───────────────────────────────────────────────

function renderFacilityList(facilities) {
    const el = document.getElementById('facility-list');
    if (!facilities || facilities.length === 0) {
        el.innerHTML = '<div class="side-note">No declared research facilities</div>';
        return;
    }
    el.innerHTML = facilities.map(f => {
        const yrs = f.years_declared ? _plural(f.years_declared.length, 'year', 'years') : '';
        // Source link sits beside the button, never inside it
        const sourceLink = sourceLinkHtml(f.latest_source_url, f.canonical_name);
        // Agents second meta line (truncated to 60 chars)
        const agentsMeta = f.agents_summary
            ? `<span class="fac-meta d-block">${esc(f.agents_summary.slice(0, 60))}${f.agents_summary.length > 60 ? '…' : ''}</span>`
            : '';
        return `
            <div class="fac-item">
                <button type="button" class="fac-open" data-action="show-entity" data-entity-id="${esc(f.canonical_facility_id)}">
                    <span class="fac-name d-block">${esc(f.canonical_name || '[Unnamed facility]')}</span>
                    <span class="fac-meta d-block">${f.latest_containment ? bslTag(f.latest_containment) + ' &nbsp;·&nbsp; ' : ''}${yrs}</span>
                    ${agentsMeta}
                </button>${sourceLink}
            </div>`;
    }).join('');
}

/** "Source" link for a submission PDF; the address must be http(s) or no link is drawn. */
function sourceLinkHtml(url, name) {
    const safe = safeUrl(url);
    if (safe === '#') return '';
    const label = name ? `<span class="visually-hidden"> for ${esc(name)} (opens in a new tab)</span>` : '<span class="visually-hidden"> (opens in a new tab)</span>';
    return `<a href="${esc(safe)}" target="_blank" rel="noopener noreferrer" class="src-link">Source${label}</a>`;
}

// ── Tab loaders ────────────────────────────────────────────────────────────

const _LOAD_ERROR = '<div class="side-placeholder"><span class="msg-error">This could not be loaded. Please try again in a minute.</span></div>';

async function loadDefenceTab(iso3) {
    const el = document.getElementById('defence-content');
    try {
        const data = await api(`/api/country/${iso3}/defence`);
        if (iso3 !== _currentIso3) return; // user selected another country meanwhile
        _defenceData = data;
        if (!data.programmes.length && !data.entities.length) {
            el.innerHTML = '<div class="side-placeholder">No defence data declared</div>';
            return;
        }
        if (_defenceSubtab === 'def-programmes') renderDefenceProgrammes(data.programmes);
        else renderDefenceFacilityList(data.entities);
    } catch (e) {
        if (iso3 !== _currentIso3) return;
        console.error(`Defence data for ${iso3} failed:`, e);
        el.innerHTML = _LOAD_ERROR;
    }
}

function switchDefenceSubtab(name) {
    _defenceSubtab = name;
    _selectTabs('#defence-subtab-bar', b => b.dataset.subtab === name);
    document.getElementById('defence-content').setAttribute('aria-labelledby', `${name}-btn`);
    if (!_defenceData) return;
    if (name === 'def-programmes') {
        renderDefenceProgrammes(_defenceData.programmes);
    } else {
        renderDefenceFacilityList(_defenceData.entities);
    }
}

function renderDefenceProgrammes(programmes) {
    const el = document.getElementById('defence-content');
    if (!programmes || !programmes.length) {
        el.innerHTML = '<div class="side-placeholder">No programmes declared</div>';
        return;
    }
    const uniqueYears = [...new Set(programmes.map(p => p.year))].sort((a, b) => b - a);
    el.innerHTML =
        `<h3 class="side-section-label">Programmes (Form A2) · ${_plural(uniqueYears.length, 'year', 'years')}</h3>` +
        programmes.map(p => `
            <div class="def-prog">
                <div class="def-prog-name">${esc(p.programme_name || 'National Programme')}
                    <span class="def-prog-year num">${esc(p.year)}</span></div>
                ${p.responsible_org ? `<div class="def-prog-org">${esc(p.responsible_org)}</div>` : ''}
                ${p.objectives_summary ? `<div class="def-prog-obj">${esc(p.objectives_summary)}</div>` : ''}
                ${p.total_funding_amount ? `<div class="def-prog-org">Funding: ${esc(p.total_funding_amount)} ${esc(p.total_funding_currency || '')}</div>` : ''}
            </div>`).join('');
}

function renderDefenceFacilityList(entities) {
    const el = document.getElementById('defence-content');
    if (!entities || !entities.length) {
        el.innerHTML = '<div class="side-placeholder">No defence facilities declared</div>';
        return;
    }
    el.innerHTML =
        `<h3 class="side-section-label">Declared facilities · ${entities.length}</h3>` +
        entities.map(e => {
            const yrs = e.first_year === e.last_year
                ? esc(e.first_year)
                : `${esc(e.first_year)}–${esc(e.last_year)}`;
            const bsl = e.has_bsl4 ? bslTag('BSL-4') : e.has_bsl3 ? bslTag('BSL-3') : '';
            return `<div class="fac-item">
                <button type="button" class="fac-open" data-action="show-defence-entity" data-entity-id="${esc(e.canonical_id)}">
                    <span class="fac-name d-block">${esc(e.canonical_name || '[Unnamed facility]')}</span>
                    <span class="fac-meta d-block">${bsl ? bsl + ' &nbsp;·&nbsp; ' : ''}${yrs}</span>
                </button>
            </div>`;
        }).join('');
}

const _MODAL_ERROR = '<div class="msg-error">This facility could not be loaded. Please try again in a minute.</div>';

async function showDefenceEntityModal(entityId) {
    map.closePopup();
    document.getElementById('modal-title').textContent = 'Loading…';
    document.getElementById('modal-body').innerHTML = '<div class="msg-empty">Loading…</div>';
    _showModalWithFocus(entityModal);
    try {
        const data = await api(`/api/entity/defence/${encodeURIComponent(entityId)}`);
        renderDefenceEntityModal(data);
    } catch (e) {
        console.error(`Defence facility ${entityId} failed:`, e);
        document.getElementById('modal-title').textContent = 'Facility history';
        document.getElementById('modal-body').innerHTML = _MODAL_ERROR;
    }
}

/** Header line of a year record: the year, a source link and any confidence notes. */
function _yrHead(year, sourceUrl, extras = '') {
    return `<div class="yr-head"><span class="yr-year">${esc(year)}</span>${sourceLinkHtml(sourceUrl)}${extras}</div>`;
}

function renderDefenceEntityModal(data) {
    document.getElementById('modal-title').textContent = data.canonical_name || '[Unnamed facility]';

    let html = `
        <div class="em-summary">
            <strong>${esc(data.country_name || data.country_iso3)}</strong>
            <span>ID <code>${esc(data.canonical_defence_facility_id)}</code></span>
            <span class="bsl-tag">${markHtml('A2')}Defence facility</span>
            <span class="num">${esc(data.first_year)}–${esc(data.last_year)}</span>
        </div>`;

    if (data.all_names && data.all_names.length > 1) {
        html += `<div class="em-aka"><strong>Also known as:</strong> ${data.all_names.map(esc).join('; ')}</div>`;
    }

    const yearGroups = [];
    for (const yr of (data.year_records || [])) {
        const last = yearGroups[yearGroups.length - 1];
        if (last && last.year === yr.year) { last.rows.push(yr); }
        else { yearGroups.push({ year: yr.year, rows: [yr] }); }
    }

    function _defenceYrRow(yr, showYear) {
        const bslParts = [];
        if (yr.bsl4_area_m2) bslParts.push(`BSL-4: ${yr.bsl4_area_m2} m²`);
        if (yr.bsl3_area_m2) bslParts.push(`BSL-3: ${yr.bsl3_area_m2} m²`);
        if (yr.bsl2_area_m2) bslParts.push(`BSL-2: ${yr.bsl2_area_m2} m²`);
        const kvs = [
            ['Facility name',    yr.facility_name],
            ['City',             yr.city],
            ['Address',          yr.address],
            ['Containment',      bslParts.join(', ') || null],
            ['Personnel (total)',yr.personnel_total],
            ['Personnel (mil.)', yr.personnel_military],
            ['Personnel (civ.)', yr.personnel_civilian],
            ['MoD funded',       yr.mod_funded != null ? (yr.mod_funded ? 'Yes' : 'No') : null],
            ['Work description', yr.work_description],
            ['Funding source',   yr.funding_source],
        ].filter(([, v]) => v != null && v !== '');
        const extras =
            (yr.confidence != null ? `<span>confidence ${Math.round(yr.confidence * 100)}%</span>` : '') +
            (yr.geocode_confidence ? `<span>location match: ${esc(yr.geocode_confidence)}</span>` : '');
        const head = showYear ? _yrHead(yr.year, yr.source_url, extras) : '';
        return `${head}<dl class="yr-kv">${kvs.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(String(v))}</dd>`).join('')}</dl>`;
    }

    html += yearGroups.map(({ year, rows }) => {
        if (rows.length === 1) {
            return `<div class="year-record">${_defenceYrRow(rows[0], true)}</div>`;
        }
        return `<div class="year-record">
            ${_yrHead(year, rows[0].source_url, `<span>${rows.length} sub-facilities</span>`)}
            ${rows.map((r, i) => `
                <div class="sub-facility">
                    <div class="sub-facility-label">Facility ${i + 1}</div>
                    ${_defenceYrRow(r, false)}
                </div>`).join('')}
        </div>`;
    }).join('') || '<div class="msg-empty">No year records found.</div>';

    document.getElementById('modal-body').innerHTML = html;
}

// ── Vaccine entity modal ─────────────────────────────────────────────────────

async function showVaccineEntityModal(entityId) {
    map.closePopup();
    document.getElementById('modal-title').textContent = 'Loading…';
    document.getElementById('modal-body').innerHTML = '<div class="msg-empty">Loading…</div>';
    _showModalWithFocus(entityModal);
    try {
        const data = await api(`/api/entity/vaccine/${encodeURIComponent(entityId)}`);
        renderVaccineEntityModal(data);
    } catch (e) {
        console.error(`Vaccine facility ${entityId} failed:`, e);
        document.getElementById('modal-title').textContent = 'Facility history';
        document.getElementById('modal-body').innerHTML = _MODAL_ERROR;
    }
}

function renderVaccineEntityModal(data) {
    document.getElementById('modal-title').textContent =
        data.canonical_name || '[Unnamed vaccine facility]';

    const yr = data.year_records || [];
    const header = `<div class="em-summary">
        <strong>${esc(data.country_name || data.country_iso3)}</strong>
        <span class="bsl-tag">${markHtml('G')}Vaccine facility</span>
        <span>${_plural(yr.length, 'year record', 'year records')}</span>
        <span class="num">${esc(data.first_year || '?')}–${esc(data.last_year || '?')}</span>
    </div>`;

    const recordsHtml = yr.map(rec => {
        const kvs = [
            ['Facility name',    rec.facility_name],
            ['City',             rec.city],
            ['Address',          rec.address],
            ['Diseases covered', rec.diseases_covered],
            ['Vaccines',         rec.vaccines_summary],
        ].filter(([, v]) => v);
        const extras =
            (safeUrl(rec.source_url) === '#' && rec.document_id ? `<span>${esc(rec.document_id)}</span>` : '') +
            (rec.confidence != null ? `<span>confidence ${Math.round(rec.confidence * 100)}%</span>` : '');
        return `
            <div class="year-record">
                ${_yrHead(rec.year, rec.source_url, extras)}
                <dl class="yr-kv">${kvs.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(String(v))}</dd>`).join('')}</dl>
            </div>`;
    }).join('') || '<div class="msg-empty">No year records found.</div>';

    document.getElementById('modal-body').innerHTML = header + recordsHtml;
}

async function loadVaccineTab(iso3) {
    const el = document.getElementById('vaccine-content');
    try {
        const data = await api(`/api/country/${iso3}/vaccine`);
        if (iso3 !== _currentIso3) return; // user selected another country meanwhile
        if (!data.entities.length) {
            el.innerHTML = '<div class="side-placeholder">No vaccine facilities declared</div>';
            return;
        }
        el.innerHTML = `<h3 class="side-section-label">Vaccine facilities (Form G)</h3>` +
            data.entities.map(vf => {
                const recs = data.records.filter(r => r.canonical_vaccine_facility_id === vf.canonical_id);
                const years = recs.map(r => r.year).filter(Boolean);
                const yStr = years.length
                    ? `${Math.min(...years)}–${Math.max(...years)}`
                    : (vf.first_year ? `${esc(vf.first_year)}–${esc(vf.last_year)}` : '');
                const diseases = recs.find(r => r.diseases_covered)?.diseases_covered || '';
                return `<div class="fac-item">
                    <button type="button" class="fac-open" data-action="show-vaccine-entity" data-entity-id="${esc(vf.canonical_id)}">
                        <span class="fac-name d-block">${esc(vf.canonical_name || '[Unnamed]')}</span>
                        <span class="fac-meta d-block">${yStr}${diseases ? ' · ' + esc(diseases.slice(0, 60)) : ''}</span>
                    </button>
                </div>`;
            }).join('');
    } catch (e) {
        if (iso3 !== _currentIso3) return;
        console.error(`Vaccine data for ${iso3} failed:`, e);
        el.innerHTML = _LOAD_ERROR;
    }
}

async function loadLegislationTab(iso3) {
    const el = document.getElementById('legislation-content');
    try {
        const data = await api(`/api/country/${iso3}/legislation`);
        if (iso3 !== _currentIso3) return; // user selected another country meanwhile
        if (!data.length) {
            el.innerHTML = '<div class="side-placeholder">No legislation data declared</div>';
            return;
        }
        // Yes / No are written as words; colour is not needed to read them
        const yn = v => v === true  ? `<span class="leg-yn-yes">Yes</span>`
                      : v === false ? `<span class="leg-yn-no">No</span>`
                      : `<span class="leg-yn-na"><span aria-hidden="true">—</span><span class="visually-hidden">not stated</span></span>`;
        const cats = [
            ['prohibitions', 'Prohibitions'],
            ['exports',      'Export controls'],
            ['imports',      'Import controls'],
            ['biosafety',    'Biosafety'],
        ];
        const flds = ['legislation', 'regulations', 'other_measures'];
        let html = `<h3 class="side-section-label">Form E · ${_plural(data.length, 'year', 'years')}</h3>`;
        data.forEach(rec => {
            const laws = rec.key_laws && Array.isArray(rec.key_laws) ? rec.key_laws : [];
            html += `<div class="leg-year-block">
                <div class="leg-year-head"><span class="num">${esc(rec.year)}</span>${sourceLinkHtml(rec.source_url)}</div>
                <table class="leg-table">
                    <caption class="visually-hidden">Legislation declared in ${esc(rec.year)}</caption>
                    <thead><tr><td></td><th scope="col">Legis.</th><th scope="col">Regs.</th><th scope="col">Other</th><th scope="col">Amended</th></tr></thead>
                    <tbody>
                    ${cats.map(([key, label]) => `
                    <tr><th scope="row">${label}</th>
                        ${flds.map(f => `<td>${yn(rec[key + '_' + f])}</td>`).join('')}
                        <td>${yn(rec[key + '_amended'])}</td>
                    </tr>`).join('')}
                    </tbody>
                </table>
                ${laws.length ? `<div class="leg-laws">${esc(laws.join('; ').slice(0, 200))}</div>` : ''}
            </div>`;
        });
        el.innerHTML = html;
    } catch (e) {
        if (iso3 !== _currentIso3) return;
        console.error(`Legislation for ${iso3} failed:`, e);
        el.innerHTML = _LOAD_ERROR;
    }
}

async function loadHistoryTab(iso3) {
    const el = document.getElementById('history-content');
    try {
        const data = await api(`/api/country/${iso3}/past-programmes`);
        if (iso3 !== _currentIso3) return; // user selected another country meanwhile
        if (!data.length) {
            el.innerHTML = '<div class="side-placeholder">No past programme data declared</div>';
            return;
        }
        el.innerHTML = `<h3 class="side-section-label">Form F · past programmes</h3>` +
            data.map(rec => {
                const hasBadge = (flag, cls, label) =>
                    `<span class="badge-tint ${flag ? cls : ''}">${label}: ${flag ? 'Yes' : 'No'}</span>`;
                return `<div class="hist-item">
                    <div class="hist-year"><span class="num">${esc(rec.year)}</span>${sourceLinkHtml(rec.source_url)}</div>
                    <div class="hist-badges">
                        ${hasBadge(rec.has_offensive_programme, 'badge-warn', 'Offensive')}
                        ${hasBadge(rec.has_defensive_programme, 'badge-info', 'Defensive')}
                    </div>
                    ${rec.offensive_summary ? `<div class="hist-summary">${esc(rec.offensive_summary.slice(0, 300))}</div>` : ''}
                    ${rec.defensive_summary ? `<div class="hist-summary">${esc(rec.defensive_summary.slice(0, 300))}</div>` : ''}
                </div>`;
            }).join('');
    } catch (e) {
        if (iso3 !== _currentIso3) return;
        console.error(`Past programmes for ${iso3} failed:`, e);
        el.innerHTML = _LOAD_ERROR;
    }
}

// ── Entity modal ───────────────────────────────────────────────────────────

/** Open modal with full history for a canonical facility entity. */
async function showEntityModal(entityId) {
    map.closePopup();
    document.getElementById('modal-title').textContent = 'Loading…';
    document.getElementById('modal-body').innerHTML = '<div class="msg-empty">Loading…</div>';
    _showModalWithFocus(entityModal);

    try {
        // A signed-in reviewer's request carries the key, so the server adds the
        // review flags and notes; everyone else gets the record without them.
        const reviewKey = sessionStorage.getItem(REVIEW_KEY_STORAGE);
        const data = await api(`/api/entity/${encodeURIComponent(entityId)}`,
            reviewKey ? { headers: { 'X-Review-Key': reviewKey } } : {});
        renderEntityModal(data);
    } catch (e) {
        console.error(`Facility ${entityId} failed:`, e);
        document.getElementById('modal-title').textContent = 'Facility history';
        document.getElementById('modal-body').innerHTML = _MODAL_ERROR;
    }
}

function renderEntityModal(data) {
    _timelineHoverInitialised = false; // reset for fresh SVG listeners
    document.getElementById('modal-title').textContent = data.canonical_name || '[Unnamed facility]';
    const yr = data.year_records || [];

    const header = `
        <div class="em-summary">
            <strong>${esc(data.country_name || data.country_iso3)}</strong>
            <span>ID <code>${esc(data.canonical_facility_id)}</code></span>
            ${data.latest_containment ? bslTag(data.latest_containment) : ''}
            <span>${_plural(yr.length, 'year', 'years')} on record</span>
        </div>
        ${data.all_names && data.all_names.length > 1
            ? `<div class="em-aka"><strong>Also known as:</strong> ${data.all_names.map(esc).join('; ')}</div>`
            : ''}`;

    // Build year-records panel
    const recordsHtml = yr.map(rec => {
        const bsl4 = rec.has_bsl4 != null
            ? (rec.has_bsl4 ? `Yes${rec.bsl4_area_m2 ? ` (${rec.bsl4_area_m2} m²)` : ''}` : 'No') : null;
        const bsl3 = rec.has_bsl3 != null
            ? (rec.has_bsl3 ? `Yes${rec.bsl3_area_m2 ? ` (${rec.bsl3_area_m2} m²)` : ''}` : 'No') : null;
        const kvs = [
            ['Facility name',       rec.facility_name],
            ['Organisation',        rec.responsible_org],
            ['City',                rec.city],
            ['Address',             rec.address],
            ['BSL-4 unit',          bsl4],
            ['BSL-3 unit',          bsl3],
            ['Highest containment', rec.highest_containment],
            ['MoD funded',          rec.mod_funded != null ? (rec.mod_funded ? 'Yes' : 'No') : null],
            ['Agents / activities', rec.agents_summary],
        ].filter(([, v]) => v);
        // Flags and notes are for the reviewer only: the server leaves them out for
        // everyone else, and the buttons appear only after reviewer sign-in.
        const flagUI = !isReviewer() ? ''
            : rec.flagged_for_review
            ? `<span class="badge-tint badge-warn">Flagged for review${rec.flag_note ? ': ' + esc(rec.flag_note) : ''}</span>
               <button class="btn-secondary btn-small" data-action="unflag-facility" data-entity-id="${esc(data.canonical_facility_id)}" data-year="${esc(rec.year)}">Unflag</button>`
            : `<button class="btn-secondary btn-small" data-action="flag-facility" data-entity-id="${esc(data.canonical_facility_id)}" data-year="${esc(rec.year)}">Flag for review</button>`;
        const extras =
            (safeUrl(rec.source_url) === '#' && rec.document_id ? `<span>${esc(rec.document_id)}</span>` : '') +
            (rec.confidence != null ? `<span>confidence ${Math.round(rec.confidence * 100)}%</span>` : '') +
            (rec.geocode_confidence ? `<span>location match: ${esc(rec.geocode_confidence)}</span>` : '') +
            flagUI;
        return `
            <div class="year-record">
                ${_yrHead(rec.year, rec.source_url, extras)}
                <dl class="yr-kv">${kvs.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(String(v))}</dd>`).join('')}</dl>
            </div>`;
    }).join('') || '<div class="msg-empty">No year records found.</div>';

    // Build changes and timeline panels (only show tabs if ≥2 records)
    const changesHtml  = renderFacilityChangesTab(yr);
    const timelineHtml = renderTimelineTab(yr);
    const showChangeTab = yr.length >= 2;

    const tab = (key, label, on) =>
        `<button class="tab" role="tab" id="em-${key}-tab" aria-controls="em-${key}-panel" aria-selected="${on}" tabindex="${on ? 0 : -1}"
                 data-tab="${key}" data-action="switch-entity-tab">${label}</button>`;
    const tabBar = `<div class="tabs tabs-dialog em-tab-bar" role="tablist" aria-label="Facility history views">
        ${tab('records', `Year records (${yr.length})`, true)}
        ${showChangeTab ? tab('changes', 'Changes', false) : ''}
        ${showChangeTab ? tab('timeline', 'Timeline', false) : ''}
    </div>`;

    const panel = (key, body, on) =>
        `<div id="em-${key}-panel" role="tabpanel" aria-labelledby="em-${key}-tab"${on ? '' : ' hidden'}>${body}</div>`;
    const html = header + tabBar + panel('records', recordsHtml, true) +
        (showChangeTab ? panel('changes', changesHtml, false) + panel('timeline', timelineHtml, false) : '');

    document.getElementById('modal-body').innerHTML = html;
}

function switchEntityTab(btn, tab) {
    _selectTabs(btn.closest('[role="tablist"]'), b => b.dataset.tab === tab);
    const body = document.getElementById('modal-body');
    ['records', 'changes', 'timeline'].forEach(key => {
        const el = body.querySelector(`#em-${key}-panel`);
        if (el) el.hidden = key !== tab;
    });
    // Attach hover listeners once the timeline SVG is visible
    if (tab === 'timeline') {
        const tlPanel = body.querySelector('#em-timeline-panel');
        if (tlPanel) initTimelineHover(tlPanel);
    }
}

// ── Search ─────────────────────────────────────────────────────────────────

const _SHORT_QUERY = 'Type at least 3 characters.';

function initSearch() {
    const input = document.getElementById('search-input');
    const hint  = document.getElementById('search-hint');

    // The search box runs an AI query on Enter; Escape leaves the box.
    input.addEventListener('keydown', e => {
        if (e.key === 'Enter') {
            e.preventDefault();
            const q = input.value.trim();
            if (q.length >= 3) { hint.textContent = ''; showAIQuery(q); }
            else hint.textContent = _SHORT_QUERY;
        } else if (e.key === 'Escape') {
            hint.textContent = '';
            input.blur();
        }
    });
    input.addEventListener('input', () => { if (input.value.trim().length >= 3) hint.textContent = ''; });
    input.addEventListener('blur', () => { hint.textContent = ''; });
}

// ── Copy permalink ─────────────────────────────────────────────────────────

function copyPermalink() {
    updateHash();
    // Small delay to let the hash settle
    setTimeout(() => {
        navigator.clipboard.writeText(location.href).then(() => {
            const btn = document.getElementById('fp-copy');
            if (!btn) return;
            const orig = btn.textContent;
            btn.textContent = 'Link copied';
            _announceFilters('Link to this view copied.');
            setTimeout(() => { btn.textContent = orig; }, 1800);
        }).catch(() => {
            // Fallback for browsers without clipboard API
            prompt('Copy this link:', location.href);
        });
    }, 120);
}

// ── Global submission table ─────────────────────────────────────────────────

function _globalRows() {
    return _countriesData.map(c => {
        const cr = complianceRates[c.country_iso3] || {};
        return { ...c, a1_rate: cr.a1_rate != null ? +cr.a1_rate : null };
    });
}

function showGlobalTable() {
    renderGlobalTable(_globalRows(), _tableSort.col, _tableSort.dir);
    _showModalWithFocus(bootstrap.Modal.getOrCreateInstance(document.getElementById('global-table-modal')));
}

const _GT_COLS = [
    ['country_name',     'Country'],
    ['submission_count', 'Submissions'],
    ['a1_rate',          'A1 rate'],
    ['facility_count',   'Research fac.'],
    ['bsl4_count',       'BSL-4'],
    ['latest_year',      'Latest year'],
];

function sortGlobalTable(col) {
    const newDir = (_tableSort.col === col && _tableSort.dir === 'desc') ? 'asc' : 'desc';
    renderGlobalTable(_globalRows(), col, newDir);
    // The header was re-drawn: put keyboard focus back on the same header button
    const btn = document.querySelector(`#gt-tbody .th-sort[data-col="${CSS.escape(col)}"]`);
    if (btn) btn.focus();
    const label = (_GT_COLS.find(([k]) => k === col) || [col, col])[1];
    const status = document.getElementById('gt-status');
    if (status) status.textContent = `Sorted by ${label}, ${newDir === 'asc' ? 'ascending' : 'descending'}.`;
}

function renderGlobalTable(rows, sortCol, sortDir) {
    _tableSort = { col: sortCol, dir: sortDir };

    const sorted = [...rows].sort((a, b) => {
        let av = a[sortCol], bv = b[sortCol];
        const nullVal = sortDir === 'asc' ? Infinity : -Infinity;
        if (av == null) av = typeof bv === 'string' ? (sortDir === 'asc' ? 'zzz' : '') : nullVal;
        if (bv == null) bv = typeof av === 'string' ? (sortDir === 'asc' ? 'zzz' : '') : nullVal;
        if (typeof av === 'string') return sortDir === 'asc' ? av.localeCompare(bv) : bv.localeCompare(av);
        return sortDir === 'asc' ? av - bv : bv - av;
    });

    // Sortable headers are buttons; the sort order is announced through aria-sort
    const arrow = col => col !== sortCol ? '' : (sortDir === 'asc' ? '▲' : '▼');
    const th = (col, label) => {
        const sort = col === sortCol ? (sortDir === 'asc' ? 'ascending' : 'descending') : 'none';
        return `<th scope="col" aria-sort="${sort}"><button type="button" class="th-sort" data-action="sort-global-table" data-col="${col}">${label}<span class="th-sort-arrow" aria-hidden="true">${arrow(col)}</span></button></th>`;
    };

    let html = `<table class="gt-table">
        <caption class="visually-hidden">Submission overview for every country. Select a column heading to sort.</caption>
        <thead><tr>${_GT_COLS.map(([k, l]) => th(k, l)).join('')}</tr></thead><tbody>`;

    sorted.forEach(c => {
        const rate = c.a1_rate != null
            ? `<span class="gt-rate"><span class="sw sw-choro-${choroStep(c.a1_rate)}" aria-hidden="true"></span>${Math.round(c.a1_rate * 100)}%</span>`
            : `<span class="gt-rate"><span aria-hidden="true">—</span><span class="visually-hidden">no data</span></span>`;
        html += `<tr class="gt-row" data-action="select-country-close-modal" data-iso3="${esc(c.country_iso3)}" data-modal-id="global-table-modal">
            <th scope="row" class="fw-normal"><button type="button" class="link-btn" data-action="select-country-close-modal" data-iso3="${esc(c.country_iso3)}" data-modal-id="global-table-modal">${esc(c.country_name || c.country_iso3)}</button></th>
            <td class="num">${Number(c.submission_count) || 0}</td>
            <td>${rate}</td>
            <td class="num">${Number(c.facility_count) || 0}</td>
            <td class="num">${c.bsl4_count ? Number(c.bsl4_count) : '—'}</td>
            <td class="num">${c.latest_year ? esc(c.latest_year) : '—'}</td>
        </tr>`;
    });

    html += '</tbody></table>';
    document.getElementById('gt-tbody').innerHTML = html;
}

// ── FEATURE 5: Longitudinal trends chart + pathogen frequency ─────────────────

let _trendsChartLoaded = false;
let _trendsPathogens   = null;  // null = not yet fetched
let _trendsChanges     = null;  // null = not yet fetched
let _trendsCapacity    = null;  // null = not yet fetched

const _TRENDS_TABS = [
    ['chart',     'Trends',          'trends-chart-panel'],
    ['pathogens', 'Pathogens',       'trends-pathogen-panel'],
    ['changes',   'Changes',         'trends-changes-panel'],
    ['capacity',  'BSL-4 capacity',  'trends-capacity-panel'],
];

async function showTrends() {
    const modalEl = document.getElementById('trends-modal');
    if (!modalEl) return;
    const modal = bootstrap.Modal.getOrCreateInstance(modalEl);

    document.getElementById('trends-body').innerHTML =
        `<div id="trends-tab-bar" class="tabs tabs-dialog" role="tablist" aria-label="Trends views">
            ${_TRENDS_TABS.map(([key, label, panel], i) =>
                `<button class="tab" role="tab" id="trends-${key}-tab" aria-controls="${panel}" aria-selected="${i === 0}"
                         tabindex="${i === 0 ? 0 : -1}" data-tab="${key}" data-action="switch-trends-tab">${label}</button>`).join('')}
         </div>
         ${_TRENDS_TABS.map(([key, , panel], i) =>
            `<div id="${panel}" role="tabpanel" aria-labelledby="trends-${key}-tab"${i === 0 ? '' : ' hidden'}><div class="msg-empty">Loading…</div></div>`).join('')}`;

    _trendsChartLoaded = false;
    _trendsPathogens   = null;
    _trendsChanges     = null;
    _trendsCapacity    = null;
    _showModalWithFocus(modal);
    loadTrendsChart();
}

function switchTrendsTab(tab) {
    _selectTabs('#trends-tab-bar', b => b.dataset.tab === tab);
    _TRENDS_TABS.forEach(([key, , panel]) => {
        const el = document.getElementById(panel);
        if (el) el.hidden = key !== tab;
    });
    if (tab === 'pathogens' && !_trendsPathogens) loadPathogens();
    if (tab === 'changes'   && !_trendsChanges)   loadNotableChanges();
    if (tab === 'capacity'  && !_trendsCapacity)  loadBsl4Capacity();
}

const _PANEL_ERROR = '<div class="msg-error">This could not be loaded. Please try again in a minute.</div>';

async function loadTrendsChart() {
    const panel = document.getElementById('trends-chart-panel');
    try {
        const d = await api('/api/stats/timeline');
        const years = d.years || [];
        if (!years.length) { panel.innerHTML = '<p class="msg-empty">No data.</p>'; return; }
        const series = [
            { label: 'Research facility-years', short: 'Research fac.-years', values: d.a1_facility_years || [],   cls: 'series-c1', dash: '' },
            { label: 'BSL-4 facility-years',    short: 'BSL-4 fac.-years',    values: d.bsl4_facility_years || [], cls: 'series-c2', dash: 'series-d1' },
            { label: 'Submitting countries',    short: 'Countries',           values: d.submitting_countries || [], cls: 'series-c3', dash: 'series-d2' },
        ];
        panel.innerHTML =
            `<p class="chart-header">Declarations per year across all public submissions. Shaded bands are years with no public data; lines are not drawn across them.</p>` +
            renderLineChart('trends', years, series, {
                title: 'Line chart of declarations per year',
                gaps: true,
                fmt: v => Number(v).toLocaleString('en-GB'),
                yTick: v => Number(v).toLocaleString('en-GB'),
            });
        initLineChart('trends');
        _trendsChartLoaded = true;
    } catch (e) {
        console.error('Timeline failed:', e);
        panel.innerHTML = _PANEL_ERROR;
    }
}

async function loadPathogens() {
    const panel = document.getElementById('trends-pathogen-panel');
    if (!panel) return;
    try {
        const data = await api('/api/pathogens/frequency');
        _trendsPathogens = data;
        renderPathogenChart(data, panel);
    } catch (e) {
        console.error('Pathogen frequency failed:', e);
        panel.innerHTML = _PANEL_ERROR;
    }
}

function renderPathogenChart(data, container) {
    if (!data || !data.length) {
        container.innerHTML = '<div class="msg-empty">No organism data available.</div>';
        return;
    }
    const maxCount = Math.max(...data.map(d => d.count), 1);
    container.innerHTML =
        `<p class="chart-header">Number of unique declared research facilities mentioning each organism. Click a row to search for facilities working with it.</p>` +
        `<div role="list">` +
        data.map(d => {
            const pct = (d.count / maxCount * 100).toFixed(1);
            return `<div role="listitem"><button type="button" class="pathogen-row" data-action="apply-organism-filter" data-term="${esc(d.term)}">
                <span class="pathogen-label">${esc(d.label)}</span>
                <span class="pathogen-bar-wrap" aria-hidden="true"><span class="pathogen-bar" style="width:${pct}%"></span></span>
                <span class="pathogen-count">${Number(d.count)}<span class="visually-hidden"> facilities. Search for facilities working with ${esc(d.label)}</span></span>
            </button></div>`;
        }).join('') + `</div>`;
}

// ── Shared line chart (Trends and BSL-4 capacity) ────────────────────────────
// Brand chart rules: mono 12px labels, axes 0.5px navy-70, grid 0.5px navy-40,
// series told apart by colour AND dash pattern AND a direct label at the line end.
// Each chart has a text summary (role="img"), a "Show as table" switch, and can be
// read year by year with the arrow keys.

const _charts = {};
const _SVGNS = 'http://www.w3.org/2000/svg';

function _keySample(s) {
    return `<svg viewBox="0 0 26 10" aria-hidden="true" focusable="false"><line x1="1" y1="5" x2="25" y2="5" class="series-line ${s.cls} ${s.dash}"/></svg>`;
}

function renderLineChart(id, years, series, opts) {
    const W = 660, H = 300;
    const pad = { top: 16, right: 150, bottom: 36, left: 56 };
    const innerW = W - pad.left - pad.right;
    const innerH = H - pad.top - pad.bottom;
    const fmt = opts.fmt || (v => String(v));
    const yTick = opts.yTick || fmt;

    const allVals = series.flatMap(s => s.values).filter(v => v != null);
    const maxVal  = Math.max(...allVals, 1);
    const minYear = years[0], maxYear = years[years.length - 1];
    const yearRange = maxYear - minYear || 1;
    const x = yr => pad.left + ((yr - minYear) / yearRange) * innerW;
    const y = v  => pad.top + (1 - v / maxVal) * innerH;

    // Gaps between years with data: shaded band, dashed edges, a label
    let gaps = '';
    if (opts.gaps) {
        for (let i = 0; i < years.length - 1; i++) {
            if (years[i + 1] - years[i] > 1) {
                const x1 = x(years[i]), x2 = x(years[i + 1]);
                const mx = ((x1 + x2) / 2).toFixed(1), my = (pad.top + innerH / 2).toFixed(1);
                gaps += `<rect class="chart-gap-fill" x="${x1.toFixed(1)}" y="${pad.top}" width="${(x2 - x1).toFixed(1)}" height="${innerH}"/>` +
                    `<line class="chart-gap-line" x1="${x1.toFixed(1)}" y1="${pad.top}" x2="${x1.toFixed(1)}" y2="${pad.top + innerH}"/>` +
                    `<line class="chart-gap-line" x1="${x2.toFixed(1)}" y1="${pad.top}" x2="${x2.toFixed(1)}" y2="${pad.top + innerH}"/>` +
                    (x2 - x1 > 18 ? `<text x="${mx}" y="${my}" text-anchor="middle" transform="rotate(-90,${mx},${my})">no public data</text>` : '');
            }
        }
    }

    // Lines, broken at gaps so nothing is drawn through years without data
    const lines = series.map(s => {
        const segs = [];
        let cur = [];
        years.forEach((yr, i) => {
            const v = s.values[i];
            if (v == null) { if (cur.length) { segs.push(cur); cur = []; } return; }
            if (opts.gaps && cur.length && yr - years[i - 1] > 1) { segs.push(cur); cur = []; }
            cur.push(`${x(yr).toFixed(1)},${y(v).toFixed(1)}`);
        });
        if (cur.length) segs.push(cur);
        return segs.map(pts => `<polyline class="series-line ${s.cls} ${s.dash}" points="${pts.join(' ')}"/>`).join('');
    }).join('');

    // Direct labels at the right-hand end of each line, nudged apart so they do not overlap
    const ends = series.map(s => {
        let i = s.values.length - 1;
        while (i >= 0 && s.values[i] == null) i--;
        return { s, yy: i >= 0 ? y(s.values[i]) : pad.top + innerH, xx: i >= 0 ? x(years[i]) : pad.left + innerW };
    }).sort((a, b) => a.yy - b.yy);
    // Push labels down to clear each other, then back up from the bottom edge only as far as needed
    const GAP = 14, bottom = pad.top + innerH + 4;
    for (let i = 1; i < ends.length; i++) ends[i].yy = Math.max(ends[i].yy, ends[i - 1].yy + GAP);
    for (let i = ends.length - 1; i >= 0; i--) {
        const limit = i === ends.length - 1 ? bottom : ends[i + 1].yy - GAP;
        ends[i].yy = Math.min(ends[i].yy, limit);
    }
    ends.forEach(e => { e.yy = Math.max(e.yy, pad.top - 6); });
    const labels = ends.map(e =>
        `<text x="${(pad.left + innerW + 8).toFixed(1)}" y="${(e.yy + 4).toFixed(1)}">${esc(e.s.short || e.s.label)}</text>`).join('');

    // Axes, grid and ticks
    const ySteps = 4;
    const grid = Array.from({ length: ySteps + 1 }, (_, i) => {
        const v = (maxVal / ySteps) * i;
        const yy = y(v).toFixed(1);
        return (i ? `<line class="chart-grid" x1="${pad.left}" y1="${yy}" x2="${pad.left + innerW}" y2="${yy}"/>` : '') +
            `<text x="${pad.left - 8}" y="${(+yy + 4).toFixed(1)}" text-anchor="end">${esc(yTick(Math.round(v)))}</text>`;
    }).join('');
    const tickYears = years.filter(yr => yr % 5 === 0);
    const xTicks = tickYears.map(yr =>
        `<line class="chart-axis" x1="${x(yr).toFixed(1)}" y1="${pad.top + innerH}" x2="${x(yr).toFixed(1)}" y2="${pad.top + innerH + 4}"/>` +
        `<text x="${x(yr).toFixed(1)}" y="${pad.top + innerH + 18}" text-anchor="middle">${yr}</text>`).join('');
    const axes =
        `<line class="chart-axis" x1="${pad.left}" y1="${pad.top}" x2="${pad.left}" y2="${pad.top + innerH}"/>` +
        `<line class="chart-axis" x1="${pad.left}" y1="${pad.top + innerH}" x2="${pad.left + innerW}" y2="${pad.top + innerH}"/>` +
        (opts.yLabel ? `<text x="14" y="${pad.top + innerH / 2}" text-anchor="middle" transform="rotate(-90,14,${pad.top + innerH / 2})">${esc(opts.yLabel)}</text>` : '');

    // Text alternative: first and last value of each line
    const firstLast = s => {
        const idx = s.values.map((v, i) => v == null ? -1 : i).filter(i => i >= 0);
        if (!idx.length) return `${s.label}: no data`;
        const a = idx[0], b = idx[idx.length - 1];
        return `${s.label}: ${fmt(s.values[a])} in ${years[a]}, ${fmt(s.values[b])} in ${years[b]}`;
    };
    const summary = `${opts.title}, ${minYear} to ${maxYear}. ${series.map(firstLast).join('; ')}.`;

    _charts[id] = { years, series, fmt, x, pad, innerW, innerH, W, minYear, yearRange };

    const tableRows = years.map((yr, i) =>
        `<tr><th scope="row" class="num">${yr}</th>${series.map(s => `<td class="num">${s.values[i] == null ? '—' : esc(fmt(s.values[i]))}</td>`).join('')}</tr>`).join('');

    return `<div class="chart-wrap" id="chart-${id}" tabindex="0"
                 aria-describedby="chart-${id}-help">
            <svg class="trends-chart" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="${esc(summary)}">
                ${gaps}${grid}${axes}${xTicks}${lines}${labels}
                <line class="chart-cursor" id="chart-${id}-cursor" x1="0" y1="${pad.top}" x2="0" y2="${pad.top + innerH}" visibility="hidden"/>
            </svg>
            <p id="chart-${id}-help" class="visually-hidden">Use the left and right arrow keys to read the values year by year.</p>
            <div class="visually-hidden" role="status" id="chart-${id}-live"></div>
        </div>
        <div class="chart-key">${series.map(s => `<span class="chart-key-item">${_keySample(s)}${esc(s.label)}</span>`).join('')}</div>
        <div class="chart-tools">
            <button type="button" class="btn-secondary btn-small" data-action="toggle-chart-table" aria-expanded="false" aria-controls="chart-${id}-table">Show as table</button>
        </div>
        <div class="chart-table-wrap" id="chart-${id}-table" hidden>
            <table class="chart-table">
                <caption class="visually-hidden">${esc(opts.title)}</caption>
                <thead><tr><th scope="col">Year</th>${series.map(s => `<th scope="col">${esc(s.label)}</th>`).join('')}</tr></thead>
                <tbody>${tableRows}</tbody>
            </table>
        </div>`;
}

function toggleChartTable(btn) {
    const table = document.getElementById(btn.getAttribute('aria-controls'));
    const open = btn.getAttribute('aria-expanded') !== 'true';
    if (table) table.hidden = !open;
    btn.setAttribute('aria-expanded', String(open));
    btn.textContent = open ? 'Hide table' : 'Show as table';
}

/** Shared tooltip for both charts, built with textContent (never parsed as HTML). */
function _chartTip() {
    let tip = document.getElementById('trends-tooltip');
    if (!tip) {
        tip = document.createElement('div');
        tip.id = 'trends-tooltip';
        tip.className = 'trends-tooltip';
        tip.setAttribute('aria-hidden', 'true');
        document.body.appendChild(tip);
    }
    return tip;
}

function _fillChartTip(tip, c, idx) {
    tip.textContent = '';
    const title = document.createElement('span');
    title.className = 'tip-title';
    title.textContent = String(c.years[idx]);
    tip.appendChild(title);
    const parts = [];
    c.series.forEach(s => {
        const v = s.values[idx];
        if (v == null || (c.skipZero && !v)) return;
        const row = document.createElement('span');
        row.className = 'tip-row';
        const sample = document.createElementNS(_SVGNS, 'svg');
        sample.setAttribute('viewBox', '0 0 18 8');
        const ln = document.createElementNS(_SVGNS, 'line');
        ln.setAttribute('x1', '1'); ln.setAttribute('y1', '4'); ln.setAttribute('x2', '17'); ln.setAttribute('y2', '4');
        ln.setAttribute('class', `series-line ${s.cls} ${s.dash}`);
        sample.appendChild(ln);
        const name = document.createElement('span');
        name.textContent = s.label;
        const val = document.createElement('strong');
        val.textContent = c.fmt(v);
        row.append(sample, name, val);
        tip.appendChild(row);
        parts.push(`${s.label} ${c.fmt(v)}`);
    });
    return `${c.years[idx]}: ${parts.join(', ') || 'no data'}`;
}

/** Mouse hover and arrow-key reading for a chart drawn by renderLineChart(). */
function initLineChart(id, extra = {}) {
    const c = _charts[id];
    const wrap = document.getElementById(`chart-${id}`);
    if (!c || !wrap) return;
    Object.assign(c, extra);
    const svg = wrap.querySelector('svg');
    const cursor = document.getElementById(`chart-${id}-cursor`);
    const live = document.getElementById(`chart-${id}-live`);
    const tip = _chartTip();
    let idx = -1;

    const show = (i, clientX, clientY, announce) => {
        idx = i;
        const text = _fillChartTip(tip, c, i);
        const cx = c.x(c.years[i]);
        cursor.setAttribute('x1', cx.toFixed(1));
        cursor.setAttribute('x2', cx.toFixed(1));
        cursor.setAttribute('visibility', 'visible');
        tip.style.display = 'block';
        if (clientX == null) {
            const r = svg.getBoundingClientRect();
            const scale = r.width / c.W;
            clientX = r.left + cx * scale;
            clientY = r.top + c.pad.top * scale + 20;
        }
        const left = Math.min(clientX + 14, window.innerWidth - tip.offsetWidth - 8);
        tip.style.left = Math.max(8, left) + 'px';
        tip.style.top  = (clientY - 14) + 'px';
        if (announce && live) live.textContent = text;
    };
    const hide = () => {
        tip.style.display = 'none';
        cursor.setAttribute('visibility', 'hidden');
    };

    svg.addEventListener('mousemove', e => {
        const r = svg.getBoundingClientRect();
        const relX = (e.clientX - r.left) / (r.width / c.W);
        if (relX < c.pad.left || relX > c.pad.left + c.innerW) { hide(); return; }
        const rawYear = c.minYear + ((relX - c.pad.left) / c.innerW) * c.yearRange;
        let best = -1, dist = Infinity;
        c.years.forEach((yr, i) => { const d = Math.abs(yr - rawYear); if (d < dist) { dist = d; best = i; } });
        if (best < 0 || dist > 2) { hide(); return; }
        show(best, e.clientX, e.clientY, false);
    });
    svg.addEventListener('mouseleave', hide);
    wrap.addEventListener('blur', hide);
    wrap.addEventListener('keydown', e => {
        const last = c.years.length - 1;
        let next = null;
        if (e.key === 'ArrowRight') next = idx < 0 ? 0 : Math.min(last, idx + 1);
        else if (e.key === 'ArrowLeft') next = idx < 0 ? last : Math.max(0, idx - 1);
        else if (e.key === 'Home') next = 0;
        else if (e.key === 'End') next = last;
        else if (e.key === 'Escape') { hide(); return; }
        if (next == null) return;
        e.preventDefault();
        show(next, null, null, true);
    });
}

// ── Review key auth ─────────────────────────────────────────────────────────
//
// The API requires X-Review-Key on all flag/unflag writes and on GET /api/flagged.
// The key is stored in sessionStorage so the user only needs to enter it once
// per browser session.  It is never persisted to localStorage or sent with any
// other request.

const REVIEW_KEY_STORAGE = 'cbm_review_key';

/**
 * Return the stored review key, prompting the user if it has not been entered
 * yet this session.  Returns null if the user cancels the prompt.
 */
function getWriteKey() {
    let key = sessionStorage.getItem(REVIEW_KEY_STORAGE);
    if (!key) {
        key = prompt('Enter review key to continue:');
        if (!key) return null;
        sessionStorage.setItem(REVIEW_KEY_STORAGE, key);
    }
    return key;
}

/** True once a review key has been entered this browser session. */
function isReviewer() {
    return !!sessionStorage.getItem(REVIEW_KEY_STORAGE);
}

/** Show the reviewer sign-in button's current state in the About dialog. */
function updateReviewerUI() {
    const btn = document.getElementById('reviewer-sign-in');
    const status = document.getElementById('reviewer-status');
    if (btn) btn.textContent = isReviewer() ? 'Reviewer sign out' : 'Reviewer sign in';
    if (status && !isReviewer()) status.textContent = '';
}

/** About dialog button: sign in with the review key (checked against the
 *  server), or sign out, which forgets the key and hides the review tools. */
async function toggleReviewerSignIn() {
    const status = document.getElementById('reviewer-status');
    if (isReviewer()) {
        clearWriteKey();
        const btn = document.getElementById('navbar-review');
        if (btn) btn.hidden = true;
        updateReviewerUI();
        if (status) status.textContent = 'Signed out.';
        return;
    }
    const key = getWriteKey();
    if (key === null) return;
    try {
        const rows = await authedGet('/api/flagged');
        if (rows === null) {
            if (status) status.textContent = 'That key was not accepted.';
        } else {
            if (status) status.textContent = 'Signed in as reviewer for this browser session.';
            const btn = document.getElementById('navbar-review');
            if (btn) btn.hidden = false;
            refreshReviewBadge();
        }
    } catch (e) {
        console.error('Reviewer sign-in failed:', e);
        if (status) status.textContent = 'Sign-in is unavailable right now. Please try again in a minute.';
    }
    updateReviewerUI();
}

/**
 * Called when the API returns 401 — clears the cached key so the user is
 * re-prompted on their next action.
 */
function clearWriteKey() {
    sessionStorage.removeItem(REVIEW_KEY_STORAGE);
}

/**
 * Wrapper around fetch for write operations that adds the review key header
 * and handles 401 by clearing the cached key and surfacing a clear error.
 */
async function authedPost(url, body) {
    const key = getWriteKey();
    if (key === null) throw new Error('Cancelled');
    const resp = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Review-Key': key },
        body: JSON.stringify(body),
    });
    if (resp.status === 401) {
        clearWriteKey();
        const e = new Error('Incorrect review key');
        e.badKey = true;
        throw e;
    }
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    return resp;
}

/** Plain message for a failed review action; details go to the console. */
function _reviewError(e, fallback) {
    return e && e.badKey ? 'Incorrect review key. Please try again.' : `${fallback} Please try again in a minute.`;
}

/**
 * Wrapper around the api() helper for protected GET endpoints (e.g. /api/flagged).
 * Returns null without throwing if no key is stored (badge just stays hidden).
 */
async function authedGet(path) {
    const key = sessionStorage.getItem(REVIEW_KEY_STORAGE);
    if (!key) return null;  // Don't prompt for reads; just stay silent
    const resp = await fetch(path, { headers: { 'X-Review-Key': key } });
    if (resp.status === 401) { clearWriteKey(); return null; }
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    return resp.json();
}

// ── FEATURE 8: Flag for review ─────────────────────────────────────────────────

async function flagFacility(entityId, year) {
    const note = prompt(`Add a note for flagging ${entityId} (${year}):`, '');
    if (note === null) return; // user cancelled
    try {
        await authedPost(`/api/entity/${encodeURIComponent(entityId)}/flag/${year}`,
                         { flag: true, note: note || null });
        // Re-fetch and re-render the entity modal, then update navbar badge
        showEntityModal(entityId);
        await refreshReviewBadge();
    } catch (e) {
        if (e.message !== 'Cancelled') { console.error('Flag failed:', e); alert(_reviewError(e, 'The flag could not be saved.')); }
    }
}

async function unflagFacility(entityId, year) {
    try {
        await authedPost(`/api/entity/${encodeURIComponent(entityId)}/flag/${year}`,
                         { flag: false, note: null });
        // Refresh entity modal if open, then update queue badge and list
        showEntityModal(entityId);
        await refreshReviewBadge();
        // If review modal is currently open, reload its contents
        const modal = document.getElementById('review-modal');
        if (modal && modal.classList.contains('show')) loadReviewQueue();
    } catch (e) {
        if (e.message !== 'Cancelled') { console.error('Unflag failed:', e); alert(_reviewError(e, 'The flag could not be removed.')); }
    }
}

// ── Review Queue ────────────────────────────────────────────────────────────

/**
 * Fetch flagged count and update the navbar badge.
 * Only runs if a review key is already cached — never prompts automatically.
 * Called on init and after any flag/unflag action.
 */
async function refreshReviewBadge() {
    try {
        const rows = await authedGet('/api/flagged');
        const btn   = document.getElementById('navbar-review');
        const badge = document.getElementById('review-badge');
        if (!btn || !badge) return;
        if (!rows || rows.length === 0) {
            btn.hidden = true;
        } else {
            badge.textContent = rows.length;
            btn.hidden = false;
        }
    } catch (_) { /* non-critical */ }
}

/** Open the review queue modal and load current flags. */
function showReviewQueue() {
    const modal = bootstrap.Modal.getOrCreateInstance(document.getElementById('review-modal'));
    _showModalWithFocus(modal);
    loadReviewQueue();
}

/** Populate the review queue modal body from /api/flagged. */
async function loadReviewQueue() {
    const body = document.getElementById('review-modal-body');
    if (!body) return;
    body.innerHTML = '<div class="msg-empty">Loading…</div>';
    try {
        // authedGet prompts if no key stored, returns null on cancel/401
        let rows = await authedGet('/api/flagged');
        if (rows === null) {
            // Key was missing or wrong — prompt explicitly this time
            const key = getWriteKey();
            if (!key) { body.innerHTML = '<div class="msg-empty">A review key is needed to see the review queue.</div>'; return; }
            const resp = await fetch('/api/flagged', { headers: { 'X-Review-Key': key } });
            if (resp.status === 401) { clearWriteKey(); body.innerHTML = '<div class="msg-empty"><span class="msg-error">Incorrect review key.</span></div>'; return; }
            rows = await resp.json();
        }
        if (rows.length === 0) {
            body.innerHTML = '<div class="msg-empty">No facilities are currently flagged for review.</div>';
            return;
        }
        const tableRows = rows.map(r => `
            <tr class="rq-row">
                <th scope="row" class="fw-normal">
                    <button type="button" class="link-btn" data-action="review-show-entity" data-entity-id="${esc(r.canonical_facility_id)}">${esc(r.canonical_name)}</button>
                </th>
                <td>${esc(r.country_iso3)}</td>
                <td class="num">${esc(r.year)}</td>
                <td class="rq-note">${r.flag_note ? esc(r.flag_note) : '—'}</td>
                <td>
                    ${sourceLinkHtml(r.source_url, r.canonical_name)}
                </td>
                <td>
                    <button class="btn-secondary btn-small"
                            data-action="rq-unflag" data-entity-id="${esc(r.canonical_facility_id)}" data-year="${esc(r.year)}">
                        Unflag<span class="visually-hidden"> ${esc(r.canonical_name)}, ${esc(r.year)}</span>
                    </button>
                </td>
            </tr>`).join('');

        body.innerHTML = `
            <table class="rq-table">
                <thead>
                    <tr>
                        <th scope="col">Facility</th>
                        <th scope="col">Country</th>
                        <th scope="col">Year</th>
                        <th scope="col">Note</th>
                        <th scope="col">Source</th>
                        <th scope="col"><span class="visually-hidden">Action</span></th>
                    </tr>
                </thead>
                <tbody>${tableRows}</tbody>
            </table>`;
    } catch (e) {
        console.error('Review queue failed:', e);
        body.innerHTML = '<div class="msg-empty"><span class="msg-error">The review queue could not be loaded. Please try again in a minute.</span></div>';
    }
}

/**
 * Unflag directly from the review queue row without opening the entity modal.
 * Removes the row on success and refreshes the badge.
 */
async function rqUnflag(entityId, year, btn) {
    btn.disabled = true;
    btn.textContent = 'Removing…';
    try {
        await authedPost(`/api/entity/${encodeURIComponent(entityId)}/flag/${year}`,
                         { flag: false, note: null });
        // Remove the row from the table
        btn.closest('tr').remove();
        // If table body is now empty, show the empty state
        const tbody = document.querySelector('#review-modal-body tbody');
        if (tbody && tbody.children.length === 0) {
            document.getElementById('review-modal-body').innerHTML =
                '<div class="msg-empty">No facilities are currently flagged for review.</div>';
        }
        await refreshReviewBadge();
    } catch (e) {
        btn.disabled = false;
        btn.textContent = 'Unflag';
        if (e.message !== 'Cancelled') { console.error('Unflag failed:', e); alert(_reviewError(e, 'The flag could not be removed.')); }
    }
}

// ── Notable changes ────────────────────────────────────────────────────────

async function loadNotableChanges() {
    const panel = document.getElementById('trends-changes-panel');
    if (!panel) return;
    try {
        const data = await api('/api/changes/notable');
        _trendsChanges = data;
        renderChangesPanel(data, panel);
    } catch (e) {
        console.error('Notable changes failed:', e);
        panel.innerHTML = _PANEL_ERROR;
    }
}

const _CHG_SEVERITY = { high: { cls: 'badge-warn', label: 'High' }, medium: { cls: 'badge-mid', label: 'Medium' } };
// Change types written as words (no emoji, which screen readers read out by name)
const _CHG_LABELS = {
    bsl4_gained:        'BSL-4 gained',
    bsl4_lost:          'BSL-4 lost',
    bsl4_area_change:   'BSL-4 area',
    bsl3_area_change:   'BSL-3 area',
    containment_change: 'Containment',
    personnel_change:   'Personnel',
};

function renderChangesPanel(data, container) {
    if (!data || !data.length) {
        container.innerHTML = '<div class="msg-empty">No notable changes found in the dataset.</div>';
        return;
    }

    // Group by type for a summary header
    const byType = {};
    data.forEach(c => { byType[c.type] = (byType[c.type] || 0) + 1; });

    const summary = Object.entries(byType)
        .sort((a, b) => b[1] - a[1])
        .map(([t, n]) => `<span>${esc(_CHG_LABELS[t] || t)}: <strong>${Number(n)}</strong></span>`)
        .join('');

    container.innerHTML =
        `<div class="chg-summary">${summary}</div>` +
        `<p class="chart-header">Year-on-year changes at facilities with at least 3 years on record. Select a row to open the facility.</p>` +
        `<div role="list">` +
        data.map(c => {
            const sev = _CHG_SEVERITY[c.severity];
            const yearRange = `${esc(c.from_year)}–${esc(c.to_year)}`;
            const actionAttrs = c.canonical_facility_id
                ? `data-action="show-entity" data-entity-id="${esc(c.canonical_facility_id)}"`
                : `data-action="select-country" data-iso3="${esc(c.country_iso3)}"`;
            return `<div role="listitem"><button type="button" class="chg-row" ${actionAttrs}>
                <span class="chg-left">
                    <span class="chg-facility">${esc(c.facility_name || '[Unnamed]')}</span>
                    <span class="chg-meta">${esc(c.country_name || c.country_iso3)} &nbsp;·&nbsp; ${yearRange} &nbsp;·&nbsp; ${Number(c.years_on_record)} years on record</span>
                </span>
                <span class="chg-right">
                    <span class="d-flex gap-1 flex-wrap justify-content-end">
                        <span class="badge-tint">${esc(_CHG_LABELS[c.type] || c.type)}</span>
                        ${sev ? `<span class="badge-tint ${sev.cls}">${sev.label}<span class="visually-hidden"> significance</span></span>` : ''}
                    </span>
                    <span class="chg-detail">${esc(c.label)}</span>
                </span>
            </button></div>`;
        }).join('') + `</div>`;
}

// Per-facility change diff (used in entity modal "Changes" tab)
function computeFacilityDiffs(yearRecords) {
    // yearRecords are ordered DESC by year; reverse for sequential comparison
    const asc = [...yearRecords].reverse();
    const diffs = [];
    for (let i = 1; i < asc.length; i++) {
        const prev = asc[i - 1], curr = asc[i];
        if (curr.year - prev.year > 4) continue; // skip long gaps

        const items = [];

        // Containment level
        if (prev.highest_containment !== curr.highest_containment &&
            prev.highest_containment && curr.highest_containment) {
            items.push({ key: 'Containment', from: prev.highest_containment, to: curr.highest_containment, dir: '' });
        }

        // BSL-4 area
        const p4 = prev.bsl4_area_m2, c4 = curr.bsl4_area_m2;
        if (p4 != null && c4 != null && p4 !== c4) {
            const pct = p4 > 0 ? ((c4 - p4) / p4 * 100).toFixed(0) : null;
            items.push({ key: 'BSL-4 area (m²)', from: p4, to: c4,
                         dir: c4 > p4 ? 'up' : 'down', pct });
        } else if (!p4 && c4) {
            items.push({ key: 'BSL-4 area (m²)', from: 'none', to: c4, dir: 'up' });
        } else if (p4 && !c4) {
            items.push({ key: 'BSL-4 area (m²)', from: p4, to: 'none declared', dir: 'down' });
        }

        // BSL-3 area
        const p3 = prev.bsl3_area_m2, c3 = curr.bsl3_area_m2;
        if (p3 != null && c3 != null && p3 !== c3) {
            const pct = p3 > 0 ? ((c3 - p3) / p3 * 100).toFixed(0) : null;
            items.push({ key: 'BSL-3 area (m²)', from: p3, to: c3,
                         dir: c3 > p3 ? 'up' : 'down', pct });
        }

        // Personnel
        const pp = prev.personnel_total, cp = curr.personnel_total;
        if (pp != null && cp != null && pp !== cp) {
            const pct = pp > 0 ? ((cp - pp) / pp * 100).toFixed(0) : null;
            items.push({ key: 'Personnel (total)', from: pp, to: cp,
                         dir: cp > pp ? 'up' : 'down', pct });
        }

        // MoD funded status
        if (prev.mod_funded != null && curr.mod_funded != null && prev.mod_funded !== curr.mod_funded) {
            items.push({ key: 'MoD funded', from: prev.mod_funded ? 'Yes' : 'No',
                         to: curr.mod_funded ? 'Yes' : 'No', dir: '' });
        }

        if (items.length) diffs.push({ from_year: prev.year, to_year: curr.year, items });
    }
    return diffs.reverse(); // most recent first
}

function renderFacilityChangesTab(yearRecords) {
    const diffs = computeFacilityDiffs(yearRecords);
    if (!diffs.length) {
        return '<div class="msg-empty">No notable year-on-year changes detected.</div>';
    }
    return diffs.map(d =>
        `<div class="fac-diff-block">
            <div class="fac-diff-head">${esc(d.from_year)} to ${esc(d.to_year)}</div>
            ${d.items.map(item => {
                const arrow = item.dir === 'up'   ? '<span aria-hidden="true"> ▲ </span><span class="visually-hidden"> increased to </span>'
                            : item.dir === 'down' ? '<span aria-hidden="true"> ▼ </span><span class="visually-hidden"> decreased to </span>'
                            : '<span aria-hidden="true"> → </span><span class="visually-hidden"> changed to </span>';
                const pct = item.pct ? ` <span class="diff-pct">(${item.pct > 0 ? '+' : ''}${item.pct}%)</span>` : '';
                return `<div class="fac-diff-row">
                    <span class="diff-key">${esc(item.key)}</span>
                    <span class="diff-val">${esc(String(item.from))} ${arrow} <strong>${esc(String(item.to))}</strong>${pct}</span>
                </div>`;
            }).join('')}
        </div>`
    ).join('');
}

// ── AI Query ───────────────────────────────────────────────────────────────

let _aiResults = null;  // last AI query result set, for export / show-on-map
let _aiQuery   = '';    // last AI query string, for export filename / header

function showAIQuery(initialQuery = '') {
    const modalEl = document.getElementById('ai-query-modal');
    const modal   = bootstrap.Modal.getOrCreateInstance(modalEl);
    if (initialQuery) {
        const inp = document.getElementById('ai-query-input');
        if (inp) {
            inp.value = initialQuery;
            // Clear any stale results from a previous query
            document.getElementById('ai-query-results').innerHTML  = '';
        }
    }
    _showModalWithFocus(modal);
    // Auto-run if a query was passed (e.g. from the unified search bar)
    if (initialQuery) setTimeout(runAIQuery, 350);
}

function _renderFacilityList(facilities) {
    return `<div class="ai-results-header">
                <span>${_plural(facilities.length, 'matching facility', 'matching facilities')}</span>
                <div class="ai-results-actions">
                    <button class="btn-secondary btn-small" data-action="apply-ai-filter">Show on map</button>
                    <button class="btn-secondary btn-small" data-action="export-ai-results">Download CSV</button>
                </div>
             </div>
             <ul class="ai-results-list list-unstyled m-0">` +
        facilities.map(f => {
            const layer = f.layer === 'A2' ? 'A2' : f.layer === 'G' ? 'G' : 'A1';
            const typeLabel = layer === 'A2' ? 'Defence' : layer === 'G' ? 'Vaccine' : 'Research';
            // Each result opens its facility history: a real button, so Enter and Space work
            const open = f.id
                ? `<button type="button" class="link-btn ai-result-name" data-action="nq-facility" data-id="${esc(f.id)}" data-layer="${layer}">${esc(f.name || '[Unnamed]')}</button>`
                : `<span class="ai-result-name">${esc(f.name || '[Unnamed]')}</span>`;
            return `<li class="ai-result-item">
                ${open}
                <div class="ai-result-meta">
                    <span>${esc(f.country_name || f.country_iso3)}</span>
                    <span class="layer-tag">${markHtml(layer, f.latest_containment)}${typeLabel}</span>
                    ${f.latest_containment ? `<span>${esc(f.latest_containment)}</span>` : ''}
                </div>
             </li>`;
        }).join('') +
        `</ul>`;
}

// Status cells reuse the submission grid's patterns, and carry the status as text
const _STATUS_TEXT = { substantive: 'Substantive', nothing_to_declare: 'Nothing to declare', limited: 'Limited', absent: 'Absent' };
const _STATUS_CLASS = { substantive: 'td-sub', nothing_to_declare: 'td-ntd', limited: 'td-ltd', absent: 'td-abs' };

function _renderSubmissionTable(rows) {
    const years = [...new Set(rows.map(r => r.year))].sort();
    const forms = [...new Set(rows.map(r => r.form))].sort();
    let html = '<div class="compliance-legend mt-2" aria-hidden="true">' +
        Object.keys(_STATUS_TEXT).map(k => `<span><span class="leg-swatch ${_STATUS_CLASS[k]}"></span>${_STATUS_TEXT[k]}</span>`).join('') +
        '</div>';
    html += '<table class="nq-data-table nq-dot-grid"><thead><tr><th scope="col">Year</th>';
    for (const f of forms) html += `<th scope="col">${esc(f)}</th>`;
    html += '</tr></thead><tbody>';
    for (const y of years) {
        html += `<tr><th scope="row" class="num fw-normal">${esc(y)}</th>`;
        for (const f of forms) {
            const match = rows.find(r => r.year === y && r.form === f);
            if (match) {
                const text = _STATUS_TEXT[match.status] || String(match.status || '');
                html += `<td title="${esc(text)}"><span class="nq-status ${_STATUS_CLASS[match.status] || ''}" aria-hidden="true"></span><span class="visually-hidden">${esc(text)}</span></td>`;
            } else {
                html += '<td><span class="visually-hidden">no record</span></td>';
            }
        }
        html += '</tr>';
    }
    html += '</tbody></table>';
    return html;
}

function _renderRankedTable(rows) {
    if (!rows.length) return '';
    const keys = Object.keys(rows[0]).filter(k => k !== 'country_iso3');
    let html = '<table class="nq-data-table"><thead><tr>';
    for (const k of keys) html += `<th scope="col">${esc(k.replace(/_/g, ' '))}</th>`;
    html += '</tr></thead><tbody>';
    for (const r of rows) {
        html += '<tr>';
        for (const k of keys) html += `<td>${esc(String(r[k] ?? ''))}</td>`;
        html += '</tr>';
    }
    html += '</tbody></table>';
    return html;
}

function _renderLegislationTable(rows) {
    const categories = ['prohibitions', 'exports', 'imports', 'biosafety'];
    let html = '<table class="nq-data-table"><thead><tr><th scope="col">Country</th><th scope="col">Year</th>';
    for (const cat of categories) html += `<th scope="col">${cat.charAt(0).toUpperCase() + cat.slice(1)}</th>`;
    html += '<th scope="col">Key laws</th></tr></thead><tbody>';
    for (const r of rows.slice(0, 50)) {
        html += `<tr><td>${esc(r.country_name || r.country_iso3)}</td><td class="num">${esc(r.year)}</td>`;
        for (const cat of categories) {
            const has = r[cat + '_legislation'] || r[cat + '_regulations'] || r[cat + '_other_measures'];
            html += `<td>${has ? 'Yes' : '<span aria-hidden="true">\u2014</span><span class="visually-hidden">No</span>'}</td>`;
        }
        const laws = r.key_laws || [];
        html += `<td>${laws.slice(0, 3).map(esc).join('; ') || '\u2014'}</td></tr>`;
    }
    html += '</tbody></table>';
    return html;
}

function _renderDefenceTable(rows) {
    let html = '<table class="nq-data-table"><thead><tr><th scope="col">Country</th><th scope="col">Year</th><th scope="col">Details</th></tr></thead><tbody>';
    for (const r of rows.slice(0, 50)) {
        const name = esc(r.country_name || r.country_iso3);
        let detail = '';
        if (r.source === 'past_programme') {
            if (r.has_offensive_programme) detail += `Offensive (${esc(r.offensive_period || '?')})`;
            if (r.has_defensive_programme) detail += `${detail ? '; ' : ''}Defensive (${esc(r.defensive_period || '?')})`;
        } else {
            detail = esc(r.programme_name || 'Defence programme');
            if (r.total_funding_amount) detail += ` \u2014 ${esc(r.total_funding_amount)} ${esc(r.total_funding_currency || '')}`;
        }
        html += `<tr><td>${name}</td><td class="num">${esc(r.year)}</td><td>${detail}</td></tr>`;
    }
    html += '</tbody></table>';
    return html;
}

function _renderStatsTable(rows) {
    let html = '<table class="nq-data-table"><thead><tr><th scope="col">Metric</th><th scope="col">Value</th></tr></thead><tbody>';
    for (const r of rows) {
        html += `<tr><td>${esc(String(r.metric || ''))}</td><td><strong>${esc(String(r.value ?? ''))}</strong></td></tr>`;
    }
    html += '</tbody></table>';
    return html;
}

let _aiQuerySeq = 0;

function _setAIStatus(text) {
    const el = document.getElementById('ai-query-status');
    if (el) el.textContent = text;
}

/** Plain message for the public; the technical detail goes to the browser console only. */
function _aiErrorMessage(status) {
    if (status === 429) return 'Too many searches in a short time. Please wait a minute and try again.';
    if (status === 400 || status === 422) return 'That question could not be read. Please rephrase it and try again.';
    return 'Search is temporarily unavailable. Please try again in a minute.';
}

async function runAIQuery() {
    const seq = ++_aiQuerySeq;
    const input      = document.getElementById('ai-query-input');
    const resultsEl  = document.getElementById('ai-query-results');
    const hint       = document.getElementById('ai-query-hint');
    const btn        = document.getElementById('ai-query-submit');
    const q = input?.value?.trim();
    if (!q || q.length < 3) {
        if (hint) hint.textContent = _SHORT_QUERY;
        return;
    }
    if (hint) hint.textContent = '';
    _aiQuery = q;

    resultsEl.innerHTML = '<div class="msg-empty">Searching…</div>';
    _setAIStatus('Searching…');
    // aria-disabled, not disabled: disabling the focused button would drop keyboard focus
    // to the page body, and Escape would then no longer close the dialog.
    if (btn) btn.setAttribute('aria-disabled', 'true');
    resultsEl.setAttribute('aria-busy', 'true');

    try {
        const resp = await fetch('/api/natural-query', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ q }),
        });
        if (!resp.ok) {
            const err = await resp.json().catch(() => ({}));
            const e = new Error(err.detail || `HTTP ${resp.status}`);
            e.status = resp.status;
            throw e;
        }
        const data = await resp.json();
        if (seq !== _aiQuerySeq) return; // a newer query superseded this one

        const qt = data.query_type || 'facility_search';

        // ── Answer bar ──────────────────────────────────
        let html = '';
        const answer = data.answer || data.rationale;
        if (answer) {
            html += `<div class="nq-answer"><span class="nq-answer-label tag">Answer</span>${esc(answer)}</div>`;
        }

        // ── Entity cards: buttons, so they can be opened from the keyboard ──
        const entities = data.entities || [];
        if (entities.length > 0) {
            html += '<div class="nq-entities" role="group" aria-label="Open a result">';
            for (const e of entities) {
                if (e.type === 'compare' && Array.isArray(e.countries)) {
                    const names = e.countries.map(c => esc(c.name)).join(' and ');
                    const isos = e.countries.map(c => c.iso3).join(',');
                    html += `<button type="button" class="btn-primary btn-small nq-entity-card" data-action="nq-compare" data-countries="${esc(isos)}">Compare ${names}</button>`;
                } else if (e.type === 'country') {
                    html += `<button type="button" class="btn-secondary btn-small nq-entity-card" data-action="nq-country" data-iso3="${esc(e.iso3)}">${esc(e.name)}</button>`;
                } else if (e.type === 'facility') {
                    const layer = e.layer === 'A2' ? 'A2' : e.layer === 'G' ? 'G' : 'A1';
                    const layerLabel = layer === 'A2' ? 'Defence' : layer === 'G' ? 'Vaccine' : 'Research';
                    html += `<button type="button" class="btn-secondary btn-small nq-entity-card" data-action="nq-facility" data-id="${esc(e.id)}" data-layer="${layer}">
                        ${markHtml(layer)}${esc(e.name)} <span class="visually-hidden">(${layerLabel} facility)</span></button>`;
                }
            }
            html += '</div>';
        }

        // ── Data table / facility list (type-specific) ──
        const facilities = data.facilities || [];
        const nqData = data.data;

        if (qt === 'facility_search' && facilities.length > 0) {
            _aiResults = facilities;
            html += _renderFacilityList(facilities);
        } else if (qt === 'submission_history' && Array.isArray(nqData) && nqData.length > 0) {
            html += _renderSubmissionTable(nqData);
        } else if (qt === 'comparative' && !data.use_compare_mode && Array.isArray(nqData) && nqData.length > 0) {
            html += _renderRankedTable(nqData);
        } else if (qt === 'legislation' && Array.isArray(nqData) && nqData.length > 0) {
            html += _renderLegislationTable(nqData);
        } else if (qt === 'defence_programmes' && Array.isArray(nqData) && nqData.length > 0) {
            html += _renderDefenceTable(nqData);
        } else if (qt === 'aggregate_stats' && Array.isArray(nqData) && nqData.length > 0) {
            html += _renderStatsTable(nqData);
        } else if (qt === 'facility_search' && facilities.length === 0) {
            html += '<div class="msg-empty">No matching facilities found. Try rephrasing your question.</div>';
        }

        resultsEl.innerHTML = html;

        // Announce the outcome for screen readers
        const count = facilities.length || entities.length;
        _setAIStatus(count ? `Search finished: ${_plural(count, 'result', 'results')}.` : (answer ? 'Search finished.' : 'Search finished: no results.'));
    } catch (e) {
        if (seq !== _aiQuerySeq) return;
        console.error('AI search failed:', e);
        const msg = _aiErrorMessage(e.status);
        resultsEl.innerHTML = `<div class="msg-error">${esc(msg)}</div>`;
        _setAIStatus(msg);
    } finally {
        if (seq === _aiQuerySeq) {
            if (btn) btn.removeAttribute('aria-disabled');
            resultsEl.removeAttribute('aria-busy');
        }
    }
}

function applyAIFilter(facilities) {
    if (!facilities || !facilities.length) return;
    STATE.aiFilterIds = new Set(facilities.filter(f => f.id).map(f => `${f.layer || 'A1'}:${f.id}`));
    bootstrap.Modal.getOrCreateInstance(document.getElementById('ai-query-modal'))?.hide();
    updateActiveFilterChips();
    applyFilters();
    // Zoom map to show filtered results
    setTimeout(() => {
        const bounds = L.latLngBounds([]);
        for (const layer of ['A1', 'A2', 'G']) {
            if (CLUSTERS[layer] && map.hasLayer(CLUSTERS[layer]) && CLUSTERS[layer].getLayers().length > 0) {
                bounds.extend(CLUSTERS[layer].getBounds());
            }
        }
        if (bounds.isValid()) map.fitBounds(bounds.pad(0.15));
    }, 350); // wait for modal fade-out to complete
}

function exportAIResults(facilities) {
    if (!facilities || !facilities.length) return;
    const today = new Date().toISOString().slice(0, 10);
    const slug = (_aiQuery || 'results')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 60);
    const filename = `cbm-ai-${slug}-${today}.csv`;
    const meta = [
        ['# CBM Lens — AI Search Export'],
        [`# Query: "${(_aiQuery || '').replace(/[\r\n]+/g, ' ').replace(/"/g, '""')}"`],
        [`# Date: ${today}`],
        [`# Results: ${facilities.length} facilit${facilities.length !== 1 ? 'ies' : 'y'}`],
        ['#'],
    ];
    const header = ['id', 'name', 'country_iso3', 'country_name', 'facility_type', 'latest_containment', 'years_declared'];
    const rows = facilities.map(f => {
        const typeLabel = f.layer === 'A2' ? 'Defence' : f.layer === 'G' ? 'Vaccine' : 'Research';
        return [
            f.id || '', f.name || '', f.country_iso3 || '', f.country_name || '',
            typeLabel,
            f.latest_containment || '',
            Array.isArray(f.years_declared) ? f.years_declared.join('|') : (f.years_declared || ''),
        ];
    });
    const csvRows = [
        ...meta.map(r => r[0]),
        csvRow(header),
        ...rows.map(csvRow),
    ];
    const csv = csvRows.join('\n');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
    a.download = filename;
    a.click();
    URL.revokeObjectURL(a.href);
}

// ── Active filter chips bar (inside filter panel, below actions) ─────────────

// Shows dismissible chips for every non-default filter that is currently active.
// While the year animation plays, the summary is not announced (it would repeat every second).
function updateActiveFiltersBar() {
    const el = document.getElementById('map-filter-chips');
    if (!el) return;

    const chips = [];
    const said = [];
    const chip = (text, action, clearLabel) => {
        said.push(text);
        return `<span class="map-chip${action ? '' : ' map-chip-plain'}">${esc(text)}` +
            (action ? `<button type="button" class="map-chip-clear" data-action="${action}" aria-label="${esc(clearLabel)}" title="${esc(clearLabel)}"><span aria-hidden="true">×</span></button>` : '') +
            `</span>`;
    };

    if (STATE.aiFilterIds) {
        const n = STATE.aiFilterIds.size;
        chips.push(chip(`Search results: ${_plural(n, 'facility', 'facilities')}`, 'clear-ai-filter', 'Clear the search-results filter'));
    }
    if (STATE.showLapsed) {
        chips.push(chip(`Lapsed ${STATE.lapsedThreshold}+ years`, 'clear-lapsed-chip', 'Clear the lapsed filter'));
    }
    if (STATE.year !== null) {
        chips.push(chip(`Year ${STATE.year}`, 'clear-year-chip', 'Clear the year filter'));
    }
    const bslAll = Object.values(STATE.bsl).every(Boolean);
    if (!bslAll) {
        const active = Object.keys(STATE.bsl).filter(k => STATE.bsl[k]);
        chips.push(chip(`BSL: ${active.join(', ') || 'none'}`, null));
    }
    if (STATE.hideLow) {
        chips.push(chip('High and medium location matches only', 'clear-hide-low-chip', 'Clear the location-confidence filter'));
    }

    if (chips.length > 0) {
        chips.push(`<button type="button" class="btn-secondary btn-small" data-action="clear-all-filters">Clear all filters</button>`);
    }

    el.innerHTML = chips.join('');
    el.hidden = chips.length === 0;
    if (!_playInterval) _announceFilters(said.length ? `Filters: ${said.join('; ')}.` : '');
}

let _lastFilterAnnouncement = '';
function _announceFilters(text) {
    const live = document.getElementById('filter-status');
    if (!live || text === _lastFilterAnnouncement) return;
    _lastFilterAnnouncement = text;
    live.textContent = text;
}

// ── BSL-4 capacity chart ─────────────────────────────────────────────────────

async function loadBsl4Capacity() {
    const panel = document.getElementById('trends-capacity-panel');
    if (!panel) return;
    try {
        const data = await api('/api/stats/bsl4-capacity');
        _trendsCapacity = data;
        renderBsl4CapacityChart(data, panel);
    } catch (e) {
        console.error('BSL-4 capacity failed:', e);
        panel.innerHTML = _PANEL_ERROR;
    }
}

/**
 * Line chart of declared BSL-4 area (m²) per year per country.
 * Top-N countries are shown individually; the rest are summed as "Other countries".
 */
function renderBsl4CapacityChart(rows, container) {
    if (!rows || !rows.length) {
        container.innerHTML = '<div class="msg-empty">No BSL-4 area data in the database.</div>';
        return;
    }

    const years = [...new Set(rows.map(r => r.year))].sort((a, b) => a - b);
    const countryTotals = {};
    rows.forEach(r => {
        countryTotals[r.country_iso3] = (countryTotals[r.country_iso3] || 0) + (r.total_bsl4_area_m2 || 0);
    });

    // Show top 8 countries individually; rest summed as "Other"
    const TOP_N = 8;
    const topCountries = Object.entries(countryTotals).sort((a, b) => b[1] - a[1]).slice(0, TOP_N).map(([iso3]) => iso3);

    const lookup = {};
    rows.forEach(r => {
        if (!lookup[r.year]) lookup[r.year] = {};
        lookup[r.year][r.country_iso3] = r.total_bsl4_area_m2 || 0;
    });
    const nameMap = {};
    rows.forEach(r => { nameMap[r.country_iso3] = r.country_name || r.country_iso3; });

    // Four brand data colours × two dash patterns = eight distinct lines, each also labelled directly
    const COLS = ['series-c1', 'series-c2', 'series-c3', 'series-c4'];
    const DASH = ['', 'series-d1'];
    const series = topCountries.map((iso3, i) => {
        const name = nameMap[iso3] || iso3;
        return {
            label: name, short: name.length > 18 ? iso3 : name,
            cls: COLS[i % 4], dash: DASH[Math.floor(i / 4) % 2],
            values: years.map(y => lookup[y]?.[iso3] || 0),
        };
    });
    const otherValues = years.map(y => Object.keys(lookup[y] || {})
        .filter(iso3 => !topCountries.includes(iso3))
        .reduce((s, iso3) => s + (lookup[y][iso3] || 0), 0));
    if (otherValues.some(v => v > 0)) {
        series.push({ label: 'Other countries', short: 'Other', cls: 'series-c0', dash: 'series-d3', values: otherValues });
    }

    const m2 = v => `${Number(v).toLocaleString('en-GB')} m²`;
    container.innerHTML =
        `<p class="chart-header">Total declared BSL-4 laboratory area (m²) per country per year. Only includes submissions reporting a positive BSL-4 area figure.</p>` +
        renderLineChart('capacity', years, series, {
            title: 'Line chart of declared BSL-4 laboratory area in square metres, by country',
            yLabel: 'm² declared',
            fmt: m2,
            yTick: v => v >= 1000 ? `${(v / 1000).toFixed(v % 1000 ? 1 : 0)}k` : String(v),
        });
    initLineChart('capacity', { skipZero: true });
}

// ── Country comparison ────────────────────────────────────────────────────────

let _compareModal = null;

function showCompare() {
    const modalEl = document.getElementById('compare-modal');
    if (!modalEl) return;

    // Populate selects with all known countries
    const selA = document.getElementById('cmp-country-a');
    const selB = document.getElementById('cmp-country-b');
    if (selA && _countriesData.length && selA.options.length <= 1) {
        _countriesData.forEach(c => {
            const opt = `<option value="${esc(c.country_iso3)}">${esc(c.country_name || c.country_iso3)}</option>`;
            selA.insertAdjacentHTML('beforeend', opt);
            selB.insertAdjacentHTML('beforeend', opt);
        });
        // Pre-fill with currently viewed country if any
        if (_currentIso3) selA.value = _currentIso3;
    }

    _compareModal = bootstrap.Modal.getOrCreateInstance(modalEl);
    _showModalWithFocus(_compareModal);
}

async function onCompareSelect() {
    const iso3a = document.getElementById('cmp-country-a')?.value;
    const iso3b = document.getElementById('cmp-country-b')?.value;
    if (!iso3a || !iso3b) return;
    const body = document.getElementById('cmp-body');
    body.innerHTML = '<div class="msg-empty">Loading…</div>';
    try {
        const [dataA, dataB, defA, defB, vacA, vacB] = await Promise.all([
            api(`/api/country/${iso3a}`),
            api(`/api/country/${iso3b}`),
            api(`/api/country/${iso3a}/defence`).catch(() => ({ entities: [] })),
            api(`/api/country/${iso3b}/defence`).catch(() => ({ entities: [] })),
            api(`/api/country/${iso3a}/vaccine`).catch(() => ({ entities: [] })),
            api(`/api/country/${iso3b}/vaccine`).catch(() => ({ entities: [] })),
        ]);
        dataA._defCount = defA.entities.length;
        dataA._vacCount = vacA.entities.length;
        dataB._defCount = defB.entities.length;
        dataB._vacCount = vacB.entities.length;
        body.innerHTML = renderComparison(dataA, dataB);
    } catch (e) {
        console.error('Comparison failed:', e);
        body.innerHTML = '<div class="msg-error">The comparison could not be loaded. Please try again in a minute.</div>';
    }
}

function renderComparison(a, b) {
    // Helper: count A1 facilities and BSL-4 from compliance + facilities array
    const bsl4Count = d => d.facilities.filter(f => (f.latest_containment || '').includes('4')).length;
    const bsl3Count = d => d.facilities.filter(f => (f.latest_containment || '').includes('3')).length;

    // Extract organism names from agents_summary.  Split on semicolons/commas
    // first (these delimit distinct organisms), then keep terms that look like
    // scientific or common names rather than single short words.
    const organisms = d => {
        const terms = new Set();
        d.facilities.forEach(f => {
            if (!f.agents_summary) return;
            f.agents_summary.split(/[;,\/]/).forEach(part => {
                const t = part.trim();
                if (t.length > 3) terms.add(t);
            });
        });
        return [...terms].slice(0, 12).join('; ');
    };

    const years = d => {
        const byYear = {};
        d.compliance.forEach(r => {
            if (!byYear[r.year]) byYear[r.year] = {};
            byYear[r.year][r.form] = r.status;
        });
        return byYear;
    };

    const miniGrid = (byYear, countryName) => {
        const sortedYears = Object.keys(byYear).map(Number).sort((a, b) => a - b);
        // Same patterns as the submission grid; each square carries its meaning as text
        return `<div class="cmp-compliance-mini" role="list" aria-label="Form A1 by year">${sortedYears.map(yr => {
            const a1 = byYear[yr]['A1'];
            const cls = a1 === 'substantive' ? 'td-sub' : a1 === 'nothing_to_declare' ? 'td-ntd'
                      : a1 === 'limited' ? 'td-ltd' : 'td-abs';
            const tip = a1 === 'substantive' ? `${countryName} submitted Form A1 in ${yr}`
                      : a1 === 'nothing_to_declare' ? `${countryName} declared nothing for Form A1 in ${yr}`
                      : a1 === 'limited' ? `${countryName} submitted a limited Form A1 in ${yr}`
                      : `${countryName} did not submit Form A1 in ${yr}`;
            return `<span class="cmp-yr-dot ${cls}" role="listitem" title="${esc(tip)}"><span class="visually-hidden">${esc(tip)}</span></span>`;
        }).join('')}</div>
        <div class="compliance-legend mt-2" aria-hidden="true">
            <span><span class="leg-swatch td-sub"></span>Substantive</span>
            <span><span class="leg-swatch td-ltd"></span>Limited</span>
            <span><span class="leg-swatch td-ntd"></span>Nothing to declare</span>
            <span><span class="leg-swatch td-abs"></span>Not submitted</span>
        </div>`;
    };

    const tsA = _transparencyMap[a.country_iso3];
    const tsB = _transparencyMap[b.country_iso3];
    const subA = (a.compliance.map(r => r.year)).filter((v,i,arr)=>arr.indexOf(v)===i).length;
    const subB = (b.compliance.map(r => r.year)).filter((v,i,arr)=>arr.indexOf(v)===i).length;

    const col = (d, ts, subCount) => `
        <section class="cmp-col">
            <h3 class="cmp-col-head">${esc(d.country_name)}
                ${ts != null ? transparencyBadge(ts, true) : ''}
            </h3>

            <h4 class="cmp-section-label">Submissions</h4>
            <div class="cmp-stat-row"><span class="cmp-stat-key" title="Distinct years in which this country filed at least one CBM form (any of A1, A2, B, C, E, F, G). Most countries' earliest public records on the UN portal date from 2011; some have earlier records back to 1988.">Years with submissions</span><span class="cmp-stat-val">${subCount}</span></div>
            ${miniGrid(years(d), d.country_name)}

            <h4 class="cmp-section-label">Declared facilities</h4>
            <div class="cmp-stat-row"><span class="cmp-stat-key">${markHtml('A1', 'BSL-3')}Research (A1)</span>
                <span class="cmp-stat-val">${d.facilities.length}</span></div>
            <div class="cmp-stat-row"><span class="cmp-stat-key">${markHtml('A2')}Defence (A2)</span>
                <span class="cmp-stat-val">${d._defCount || '—'}</span></div>
            <div class="cmp-stat-row"><span class="cmp-stat-key">${markHtml('G')}Vaccine (G)</span>
                <span class="cmp-stat-val">${d._vacCount || '—'}</span></div>
            <div class="cmp-stat-row"><span class="cmp-stat-key">${markHtml('A1', 'BSL-4')}BSL-4</span>
                <span class="cmp-stat-val">${bsl4Count(d) || '—'}</span></div>
            <div class="cmp-stat-row"><span class="cmp-stat-key">${markHtml('A1', 'BSL-3')}BSL-3</span>
                <span class="cmp-stat-val">${bsl3Count(d) || '—'}</span></div>

            ${organisms(d) ? `<h4 class="cmp-section-label">Declared organisms (sample)</h4>
                <div class="cmp-organisms">${esc(organisms(d))}</div>` : ''}
        </section>`;

    return `<div class="cmp-grid">${col(a, tsA, subA)}${col(b, tsB, subB)}</div>
        <p class="note mt-3">Years with submissions: distinct years in which the country filed at least one CBM form. Most countries' earliest public records on the UN portal date from 2011.</p>
        <div class="cmp-actions">
            <button class="btn-secondary btn-small" data-action="export-comparison" data-iso3-a="${esc(a.country_iso3)}" data-iso3-b="${esc(b.country_iso3)}">Download comparison CSV</button>
        </div>`;
}

function exportComparison(iso3a, iso3b) {
    const dataA = _countriesData.find(c => c.country_iso3 === iso3a);
    const dataB = _countriesData.find(c => c.country_iso3 === iso3b);
    if (!dataA || !dataB) return;
    const rows = [
        ['metric', iso3a, iso3b],
        ['Country', dataA.country_name || iso3a, dataB.country_name || iso3b],
        ['Submissions', dataA.submission_count, dataB.submission_count],
        ['Latest year', dataA.latest_year, dataB.latest_year],
        ['Research facilities', dataA.facility_count, dataB.facility_count],
        ['BSL-4 facilities', dataA.bsl4_count || 0, dataB.bsl4_count || 0],
        ['Transparency score', _transparencyMap[iso3a] ?? '', _transparencyMap[iso3b] ?? ''],
    ];
    const csv = rows.map(csvRow).join('\n');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([csv], {type:'text/csv'}));
    a.download = `cbm-compare-${iso3a}-${iso3b}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
}

// ── Country report card export ────────────────────────────────────────────────

/**
 * Generates a self-contained HTML report card for the currently selected country
 * and opens it in a new browser tab. Designed to be printable.
 */
async function exportCountryReport(iso3) {
    if (!iso3) iso3 = _currentIso3;
    if (!iso3) return;
    const data = await api(`/api/country/${iso3}`).catch(e => { console.error('Report card failed:', e); return null; });
    if (!data) { alert('The report card could not be made. Please try again in a minute.'); return; }

    const ts = _transparencyMap[iso3];
    const cr = complianceRates[iso3] || {};
    const bsl4facs = data.facilities.filter(f => (f.latest_containment || '').includes('4'));
    const subYears = [...new Set(data.compliance.map(r => r.year))].sort((a,b) => b - a);
    const a1sub = data.compliance.filter(r => r.form === 'A1' && r.status === 'substantive').length;

    const html = `<!DOCTYPE html>
<html lang="en-GB">
<head><meta charset="UTF-8"><title>CBM report card: ${esc(data.country_name)}</title>
<style>
  /* CLTR brand: cream page, navy text, Newsreader headings, Plus Jakarta Sans text, IBM Plex Mono tags */
  body { font-family: "TT Hoves Pro", "Plus Jakarta Sans", Arial, sans-serif; max-width: 800px; margin: 40px auto; padding: 0 20px;
         background: #fcf9f2; color: #061927; font-size: 14px; line-height: 1.5; }
  h1 { font-family: "Publico Headline", "Newsreader", Georgia, serif; font-weight: 300; font-size: 32px; margin: 4px 0 12px; }
  h2 { font-family: "TT Hoves Pro Mono", "IBM Plex Mono", ui-monospace, monospace; font-weight: 500; font-size: 12px;
       text-transform: uppercase; color: #515e68; margin-top: 24px; }
  .org { font-family: "TT Hoves Pro Mono", "IBM Plex Mono", ui-monospace, monospace; font-weight: 500; font-size: 12px; text-transform: uppercase; color: #515e68; }
  table { border-collapse: collapse; width: 100%; margin-top: 8px; }
  th, td { border-bottom: 1px solid #d8d6cd; padding: 6px 10px; text-align: left; font-size: 13px; }
  th { background: #ede9dd; font-family: "TT Hoves Pro Mono", "IBM Plex Mono", ui-monospace, monospace; font-weight: 500; font-size: 12px; text-transform: uppercase; color: #061927; }
  .badge { display: inline-block; padding: 1px 7px; border-radius: 3px; font-size: 12px; background: #ede9dd; color: #061927; }
  .bsl4 { background: #fff0f8; }
  .footer { margin-top: 30px; color: #515e68; font-size: 12px; border-top: 1px solid #d8d6cd; padding-top: 8px; }
</style></head>
<body>
<p class="org">Centre for Long-Term Resilience · CBM Lens</p>
<h1>CBM report card: ${esc(data.country_name)}</h1>
<p><strong>ISO3:</strong> ${esc(iso3)} &nbsp; <strong>Submissions:</strong> ${subYears.length}
(${subYears[subYears.length-1] || '?'}–${subYears[0] || '?'})
&nbsp; <strong>A1 substantive rate:</strong> ${cr.a1_rate != null ? Math.round(cr.a1_rate*100)+'%' : 'N/A'}
${ts != null ? `&nbsp; <strong>Transparency index:</strong> ${ts}/100` : ''}</p>

<h2>SUBMISSION YEARS</h2>
<p>${subYears.join(', ')}</p>

<h2>DECLARED RESEARCH FACILITIES (A1)</h2>
${data.facilities.length ? `<table>
<tr><th>Facility</th><th>Containment</th><th>Years</th></tr>
${data.facilities.map(f => `<tr>
  <td>${esc(f.canonical_name) || '[Unnamed]'}</td>
  <td>${f.latest_containment
      ? `<span class="badge ${(f.latest_containment || '').includes('4') ? 'bsl4' : 'bsl3'}">${esc(f.latest_containment)}</span>`
      : '&mdash;'}</td>
  <td>${(f.years_declared || []).length}</td>
</tr>`).join('')}
</table>` : '<p><em>No A1 facilities declared.</em></p>'}

${bsl4facs.length ? `<h2>BSL-4 FACILITIES</h2>
<ul>${bsl4facs.map(f => `<li><strong>${esc(f.canonical_name) || '[Unnamed]'}</strong></li>`).join('')}</ul>` : ''}

<div class="footer">Generated from CBM Lens, a project of the Centre for Long-Term Resilience &middot; source documents: bwc-cbm.un.org &middot; Data as of ${new Date().toISOString().slice(0, 10)}</div>
</body></html>`;

    const blob = new Blob([html], {type: 'text/html'});
    const url  = URL.createObjectURL(blob);
    const win  = window.open(url, '_blank');
    if (!win) {
        // Fallback: download file
        const a = document.createElement('a');
        a.href = url; a.download = `cbm-report-${iso3}.html`; a.click();
    }
    setTimeout(() => URL.revokeObjectURL(url), 5000);
}

// ── Facility biography timeline ───────────────────────────────────────────────

/**
 * Renders a horizontal SVG timeline for a facility's declaration history.
 * Each year is marked with a dot; notable events (BSL-4 gained, area change) are annotated.
 * @param {Array} yearRecords  — year_records array from /api/entity/{id} (DESC order)
 * @returns {string} HTML string
 */
function renderTimelineTab(yearRecords) {
    if (!yearRecords || yearRecords.length < 2) {
        return '<div class="msg-empty">Not enough data for a timeline (need at least 2 years).</div>';
    }

    // Work in ascending order for layout
    const asc = [...yearRecords].reverse();
    const years = asc.map(r => r.year);
    const minY = years[0], maxY = years[years.length - 1];
    const span = maxY - minY || 1;

    const W = 600, H = 112;
    const padL = 30, padR = 30, midY = 50;
    const innerW = W - padL - padR;
    const xOf = y => padL + ((y - minY) / span) * innerW;

    // Events from year-on-year diffs, written as words (labels are ink, never the mark colour)
    const events = [];
    for (let i = 1; i < asc.length; i++) {
        const prev = asc[i - 1], curr = asc[i];
        if (curr.year - prev.year > 4) continue;
        if (!prev.has_bsl4 && curr.has_bsl4)  events.push({ year: curr.year, label: 'BSL-4 gained' });
        if (prev.has_bsl4  && !curr.has_bsl4) events.push({ year: curr.year, label: 'BSL-4 lost' });
        const p4 = prev.bsl4_area_m2, c4 = curr.bsl4_area_m2;
        if (p4 && c4 && Math.abs((c4 - p4) / p4) >= 0.25) {
            events.push({ year: curr.year, label: `BSL-4 area ${c4 > p4 ? '+' : '−'}${Math.abs(((c4 - p4) / p4) * 100).toFixed(0)}%` });
        }
    }

    // Year labels every 5 years or all years if span ≤ 10
    const labelYears = span <= 10 ? years : years.filter(y => y % 5 === 0 || y === minY || y === maxY);

    const baseline = `<line class="tl-base" x1="${padL}" y1="${midY}" x2="${W - padR}" y2="${midY}"/>`;

    // Each year is a focusable point; focus or hover shows its details
    const dots = asc.map(r => {
        const x = xOf(r.year).toFixed(1);
        const desc = `${r.year}: containment ${r.highest_containment || 'not stated'}` +
            (r.bsl4_area_m2 ? `, BSL-4 area ${r.bsl4_area_m2} m²` : '') +
            (r.personnel_total ? `, personnel ${r.personnel_total}` : '');
        return (r.has_bsl4 ? `<circle class="tl-ring" cx="${x}" cy="${midY}" r="9"/>` : '') +
            `<circle class="tl-dot${r.has_bsl4 ? ' tl-dot-bsl4' : ''}" cx="${x}" cy="${midY}" r="${r.has_bsl4 ? 6 : 5}"
                     data-year="${esc(r.year)}" tabindex="0" role="img" aria-label="${esc(desc)}"/>`;
    }).join('');

    const yearLabels = labelYears.map(y =>
        `<text x="${xOf(y).toFixed(1)}" y="${midY + 26}" text-anchor="middle">${esc(y)}</text>`).join('');

    // Event annotation: alternate above/below to avoid overlap
    const eventSvg = events.map((ev, i) => {
        const x = xOf(ev.year).toFixed(1);
        const up = i % 2 === 0;
        const y1 = up ? midY - 10 : midY + 10, y2 = up ? midY - 26 : midY + 36;
        const ty = up ? midY - 30 : midY + 50;
        return `<line class="tl-leader" x1="${x}" y1="${y1}" x2="${x}" y2="${y2}"/>
            <text x="${x}" y="${ty}" text-anchor="middle">${esc(ev.label)}</text>`;
    }).join('');

    // Year details for the tooltip, kept as data and written with textContent (never as HTML)
    const recMap = JSON.stringify(Object.fromEntries(asc.map(r => [r.year, {
        cont: r.highest_containment || 'not stated',
        b4:   r.bsl4_area_m2 || null,
        p:    r.personnel_total || null,
    }])));

    const summary = `Timeline of ${years.length} declarations from ${minY} to ${maxY}` +
        (events.length ? `. Events: ${events.map(e => `${e.label} in ${e.year}`).join('; ')}` : '') + '.';

    const svg = `<svg class="timeline-svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}"
            xmlns="http://www.w3.org/2000/svg" role="group" aria-label="${esc(summary)}"
            data-recs="${esc(recMap)}">
        ${baseline}${eventSvg}${dots}${yearLabels}
    </svg>`;

    const legend = `<div class="chart-key">
        <span class="chart-key-item"><span class="mk mk-a1 mk-bsl4" aria-hidden="true"></span>Year with a BSL-4 unit (ringed)</span>
        <span class="chart-key-item"><svg class="key-dot" viewBox="0 0 10 10" aria-hidden="true"><circle class="tl-dot" cx="5" cy="5" r="4"/></svg>Other years</span>
    </div>`;

    return `<div class="timeline-wrap">${svg}${legend}</div>
        <p class="note mt-2">Hover over a point, or Tab to it, for that year's details. Annotated events: BSL-4 gained or lost, large area changes.</p>`;
}

// Hover and focus handlers for the timeline points. Guarded by _timelineHoverInitialised to
// prevent listener accumulation when the user switches back to the Timeline tab.
function initTimelineHover(container) {
    if (_timelineHoverInitialised) return;
    const svg = container.querySelector('svg.timeline-svg');
    if (!svg) return;
    let tip = document.getElementById('tl-tooltip');
    if (!tip) {
        tip = document.createElement('div');
        tip.id = 'tl-tooltip';
        tip.className = 'tl-tooltip';
        tip.setAttribute('aria-hidden', 'true');
        document.body.appendChild(tip);
    }
    _timelineHoverInitialised = true;

    let recs = {};
    try { recs = JSON.parse(svg.dataset.recs || '{}'); } catch (_) { recs = {}; }
    const hide = () => { tip.style.display = 'none'; };

    const show = (dot, clientX, clientY) => {
        const year = parseInt(dot.getAttribute('data-year') || '0', 10) || null;
        const r = year && recs[year];
        if (!r) return;
        tip.textContent = '';
        const add = (cls, text) => { const el = document.createElement('span'); el.className = cls; el.textContent = text; tip.appendChild(el); };
        add('tip-title', String(year));
        add('d-block', `Containment: ${r.cont}`);
        if (r.b4) add('d-block', `BSL-4 area: ${r.b4} m²`);
        if (r.p)  add('d-block', `Personnel: ${r.p}`);
        tip.style.display = 'block';
        tip.style.left = (clientX + 12) + 'px';
        tip.style.top  = (clientY - 10) + 'px';
    };

    svg.addEventListener('mouseleave', hide);
    svg.querySelectorAll('circle.tl-dot').forEach(dot => {
        dot.addEventListener('mouseover', e => show(dot, e.clientX, e.clientY));
        dot.addEventListener('mouseleave', hide);
        dot.addEventListener('focus', () => {
            const b = dot.getBoundingClientRect();
            show(dot, b.right, b.top);
        });
        dot.addEventListener('blur', hide);
    });
}

// ── Static element listeners (replaces inline onchange/oninput/onkeydown) ──

function initStaticListeners() {
    // "Skip to the country list" must also open the list when it is folded away (phones)
    const skipList = document.querySelector('.skip-link[href="#country-list"]');
    if (skipList) skipList.addEventListener('click', e => {
        e.preventDefault();
        if (document.getElementById('sidebar').classList.contains('collapsed')) setSidebarCollapsed(false);
        if (document.getElementById('panel-list').hidden) showPanel('list');
        setTimeout(() => document.getElementById('country-list').focus(), 60);
    });
    // Layer checkboxes
    ['A1', 'A2', 'G'].forEach(layer => {
        const el = document.getElementById(`layer-${layer}`);
        if (el) el.addEventListener('change', onFilterChange);
    });
    // BSL checkboxes
    document.querySelectorAll('input[name="bsl"]').forEach(cb =>
        cb.addEventListener('change', onFilterChange)
    );
    // All-years checkbox
    const allYears = document.getElementById('all-years');
    if (allYears) allYears.addEventListener('change', onAllYearsToggle);
    // Year input
    const yearInput = document.getElementById('year-input');
    if (yearInput) {
        yearInput.addEventListener('input', () => onYearInput(yearInput.value));
        yearInput.addEventListener('change', onFilterChange);
    }
    // Year slider
    const yearSlider = document.getElementById('year-slider');
    if (yearSlider) {
        yearSlider.addEventListener('input', () => onYearSlider(yearSlider.value));
        yearSlider.addEventListener('change', onFilterChange);
    }
    // Hide low-confidence geocodes
    const hideLow = document.getElementById('hide-low');
    if (hideLow) hideLow.addEventListener('change', onFilterChange);
    // Lapsed toggle
    const lapsedToggle = document.getElementById('lapsed-toggle');
    if (lapsedToggle) lapsedToggle.addEventListener('change', onLapsedToggle);
    // Lapsed threshold
    const lapsedYears = document.getElementById('lapsed-years');
    if (lapsedYears) lapsedYears.addEventListener('input', () => onLapsedThresholdChange(lapsedYears.value));
    // Choropleth form selector
    const choroSelect = document.getElementById('choro-form-select');
    if (choroSelect) choroSelect.addEventListener('change', onChoroFormChange);
    // AI query input
    const aiInput = document.getElementById('ai-query-input');
    if (aiInput) aiInput.addEventListener('keydown', e => { if (e.key === 'Enter') runAIQuery(); });
    // Compare country selects
    const cmpA = document.getElementById('cmp-country-a');
    const cmpB = document.getElementById('cmp-country-b');
    if (cmpA) cmpA.addEventListener('change', onCompareSelect);
    if (cmpB) cmpB.addEventListener('change', onCompareSelect);
}

// ── Centralized event delegation (replaces inline onclick attributes) ────────

/**
 * Hide a modal and run `next` once it has fully closed. Opening another modal
 * before Bootstrap finishes hiding this one leaves the page scroll-unlocked.
 */
function _hideModalThen(modalId, next) {
    const modalEl = document.getElementById(modalId);
    if (!modalEl || !modalEl.classList.contains('show')) { next(); return; }
    modalEl.addEventListener('hidden.bs.modal', () => next(), { once: true });
    bootstrap.Modal.getOrCreateInstance(modalEl).hide();
}

function initEventDelegation() {
    document.addEventListener('click', e => {
        const el = e.target.closest('[data-action]');
        if (!el) return;
        // A real link nested inside an actionable row (e.g. "source ↗" in a
        // facility item) should navigate, not trigger the row's action.
        const link = e.target.closest('a[href]');
        if (link && link !== el && el.contains(link) && link.getAttribute('href') !== '#') return;
        e.preventDefault();
        const action = el.dataset.action;
        switch (action) {
            // ── Navigation ──
            case 'select-country':
                selectCountry(el.dataset.iso3);
                break;
            case 'select-country-close-modal': {
                // Wait for the dialog to close, so its focus return does not pull focus back
                const iso3 = el.dataset.iso3;
                _hideModalThen(el.dataset.modalId || 'global-table-modal', () => selectCountry(iso3));
                break;
            }
            case 'show-entity':
                showEntityModal(el.dataset.entityId);
                break;
            case 'show-defence-entity':
                showDefenceEntityModal(el.dataset.entityId);
                break;
            case 'show-vaccine-entity':
                showVaccineEntityModal(el.dataset.entityId);
                break;

            // ── Sidebar / panels ──
            case 'toggle-sidebar':
                toggleSidebar();
                break;
            case 'toggle-filter-panel':
                toggleFilterPanel();
                break;
            case 'show-panel-list':
                showPanel('list', true);
                break;
            case 'switch-tab':
                switchDetailTab(el.dataset.tab);
                break;
            case 'switch-defence-subtab':
                switchDefenceSubtab(el.dataset.subtab);
                break;

            // ── Search / AI ──
            case 'run-ai-query':
                runAIQuery();
                break;
            case 'apply-ai-filter':
                applyAIFilter(_aiResults);
                break;
            case 'export-ai-results':
                exportAIResults(_aiResults);
                break;
            case 'nq-country': {
                const iso3 = el.dataset.iso3;
                _hideModalThen('ai-query-modal', () => selectCountry(iso3));
                break;
            }
            case 'nq-facility': {
                const id = el.dataset.id;
                const layer = el.dataset.layer;
                _hideModalThen('ai-query-modal', () => {
                    if (layer === 'A2') showDefenceEntityModal(id);
                    else if (layer === 'G') showVaccineEntityModal(id);
                    else showEntityModal(id);
                });
                break;
            }
            case 'nq-compare': {
                const isos = el.dataset.countries.split(',');
                _hideModalThen('ai-query-modal', () => {
                    const selA = document.getElementById('cmp-country-a');
                    const selB = document.getElementById('cmp-country-b');
                    if (selA && isos[0]) selA.value = isos[0];
                    if (selB && isos[1]) selB.value = isos[1];
                    const compareModal = bootstrap.Modal.getOrCreateInstance(document.getElementById('compare-modal'));
                    if (compareModal) _showModalWithFocus(compareModal);
                    onCompareSelect();
                });
                break;
            }

            // ── Actions / exports ──
            case 'export-csv':
                exportCSV();
                break;
            case 'export-json':
                exportJSON();
                break;
            case 'copy-permalink':
                copyPermalink();
                break;
            case 'show-global-table':
                showGlobalTable();
                break;
            case 'show-trends':
                showTrends();
                break;
            case 'show-compare':
                showCompare();
                break;
            case 'show-review-queue':
                showReviewQueue();
                break;
            case 'reviewer-sign-in':
                toggleReviewerSignIn();
                break;
            case 'toggle-year-play':
                toggleYearPlay();
                break;
            case 'export-country-report':
                exportCountryReport(el.dataset.iso3);
                break;
            case 'export-comparison':
                exportComparison(el.dataset.iso3A, el.dataset.iso3B);
                break;

            // ── Entity modal tabs ──
            case 'switch-entity-tab':
                switchEntityTab(el, el.dataset.tab);
                break;

            // ── Flag / review ──
            case 'flag-facility':
                flagFacility(el.dataset.entityId, parseInt(el.dataset.year));
                break;
            case 'unflag-facility':
                unflagFacility(el.dataset.entityId, parseInt(el.dataset.year));
                break;
            case 'rq-unflag':
                rqUnflag(el.dataset.entityId, parseInt(el.dataset.year), el);
                break;
            case 'review-show-entity': {
                const id = el.dataset.entityId;
                _hideModalThen('review-modal', () => showEntityModal(id));
                break;
            }

            // ── Trends tabs ──
            case 'switch-trends-tab':
                switchTrendsTab(el.dataset.tab);
                break;
            case 'apply-organism-filter':
                applyOrganismFilter(el.dataset.term);
                break;

            // ── Global table ──
            case 'sort-global-table':
                sortGlobalTable(el.dataset.col);
                break;

            // ── Legend ──
            case 'toggle-legend':
                toggleLegend(el);
                break;

            // ── Theme ──
            case 'toggle-theme':
                setThemeChoice(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
                break;
            case 'set-theme':
                setThemeChoice(el.dataset.theme);
                break;

            // ── Charts ──
            case 'toggle-chart-table':
                toggleChartTable(el);
                break;

            // ── Filter chip clears ──
            case 'clear-ai-filter':
                clearAIFilter();
                break;
            case 'clear-lapsed-chip': {
                const lt = document.getElementById('lapsed-toggle');
                if (lt) lt.checked = false;
                onLapsedToggle();
                break;
            }
            case 'clear-year-chip': {
                const ay = document.getElementById('all-years');
                if (ay) ay.checked = true;
                onAllYearsToggle();
                break;
            }
            case 'clear-hide-low-chip': {
                const hl = document.getElementById('hide-low');
                if (hl) hl.checked = false;
                onFilterChange();
                break;
            }
            case 'clear-all-filters':
                clearAllFilters();
                break;
        }
    });
}

// ── Skeleton loading helper ────────────────────────────────────────────────

/** Show skeleton placeholders in a container until real content loads. */
function _showSkeleton(container, count = 3) {
    container.innerHTML = '<span class="visually-hidden">Loading…</span>' + Array.from({ length: count },
        () => `<div class="skeleton" aria-hidden="true" style="width:${Math.round(60 + Math.random() * 30)}%"></div>`
    ).join('');
}

// ── Connection status monitor ─────────────────────────────────────────────

(function initConnStatus() {
    const badge = document.getElementById('conn-status');
    if (!badge) return;
    // A written word, shown only when something is wrong (empty means connected)
    const set = text => { if (badge.textContent !== text) badge.textContent = text; };

    function update() { set(navigator.onLine ? '' : 'Offline'); }
    window.addEventListener('online', update);
    window.addEventListener('offline', update);
    update();

    /** Periodically ping health endpoint to detect slow connections. */
    async function ping() {
        if (!navigator.onLine) return;
        const t0 = performance.now();
        try {
            await fetch('/health', { method: 'HEAD', cache: 'no-store' });
            set(performance.now() - t0 > 2000 ? 'Slow connection' : '');
        } catch {
            set('Offline');
        }
    }
    setInterval(ping, 30000);
    ping();
})();

// ── Utilities ──────────────────────────────────────────────────────────────

function esc(s) {
    if (s == null) return '';
    return String(s)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

/**
 * Return a URL only if it is a plain http(s) link; anything else (javascript:, data:, …)
 * becomes '#'. Values from the database are never put into href without this.
 */
function safeUrl(u) {
    if (u == null) return '#';
    const str = String(u).trim();
    if (!str) return '#';
    try {
        const url = new URL(str, location.origin);
        return (url.protocol === 'https:' || url.protocol === 'http:') ? url.href : '#';
    } catch (_) {
        return '#';
    }
}

/**
 * One CSV cell. Text that a spreadsheet would run as a formula (starting with
 * = + - @, a tab or a carriage return) gets a leading apostrophe so it stays text.
 * Plain numbers, including negatives, are left as they are.
 */
function csvCell(v) {
    let str = v == null ? '' : String(v);
    if (/^[=+\-@\t\r]/.test(str) && !/^-?\d+(\.\d+)?$/.test(str)) str = "'" + str;
    return `"${str.replace(/"/g, '""')}"`;
}

function csvRow(values) { return values.map(csvCell).join(','); }

/** Arrow keys, Home and End move between tabs in any role="tablist" (roving tabindex). */
function initTabKeys() {
    document.addEventListener('keydown', e => {
        const tab = e.target.closest && e.target.closest('[role="tab"]');
        if (!tab) return;
        const list = tab.closest('[role="tablist"]');
        if (!list) return;
        const tabs = [...list.querySelectorAll('[role="tab"]')].filter(t => !t.hidden && !t.disabled);
        const i = tabs.indexOf(tab);
        let next = null;
        if (e.key === 'ArrowRight' || e.key === 'ArrowDown') next = tabs[(i + 1) % tabs.length];
        else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') next = tabs[(i - 1 + tabs.length) % tabs.length];
        else if (e.key === 'Home') next = tabs[0];
        else if (e.key === 'End') next = tabs[tabs.length - 1];
        if (!next) return;
        e.preventDefault();
        next.focus();
        next.click(); // tabs switch on focus (automatic activation)
    });
}
