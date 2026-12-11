/* NikaS Water Accounting panel — autonomous Home Assistant frontend core. */

const WATER_APP = Object.freeze({
  title: "Учёт воды",
  uiVersion: "0.3.0-beta006",
  preferredView: "overview",
  safeReturnRoute: "/home/overview",
  tabs: [
    ["overview", "mdi:water-outline", "Обзор"],
    ["consumption", "mdi:chart-bar", "Расход"],
    ["statistics", "mdi:chart-box-outline", "Статистика"],
    ["meters", "mdi:gauge", "Счётчики"],
    ["settings", "mdi:cog-outline", "Настройки"],
  ],
  entities: Object.freeze({
    pressure_drinking: "sensor.nikas_h2000_pro_pitevaia_voda",
    pressure_irrigation: "sensor.nikas_h2000_pro_voda_na_poliv_2",
    zont_online: "binary_sensor.nikas_h2000_pro_online",
    drinking_total: "sensor.schetchik_vody_svd_20_0020989_pokazaniia",
    drinking_temperature: "sensor.schetchik_vody_svd_20_0020989_temperatura",
    drinking_battery: "sensor.schetchik_vody_svd_20_0020989_batareia",
    drinking_signal: "sensor.schetchik_vody_svd_20_0020989_signal",
    drinking_updated: "sensor.schetchik_vody_svd_20_0020989_obnovleno",
    irrigation_total: "sensor.schetchik_vody_svd_20_0020988_pokazaniia",
    irrigation_temperature: "sensor.schetchik_vody_svd_20_0020988_temperatura",
    irrigation_battery: "sensor.schetchik_vody_svd_20_0020988_batareia",
    irrigation_signal: "sensor.schetchik_vody_svd_20_0020988_signal",
    irrigation_updated: "sensor.schetchik_vody_svd_20_0020988_obnovleno",
  }),
  pressurePolicy: Object.freeze({
    drinking: Object.freeze({ normalMin: 2.4, normalMax: 3.1 }),
    irrigation: Object.freeze({
      criticalLowBelow: 0.3,
      normalMin: 2.5,
      normalMax: 3.5,
      warningHighMax: 4.0,
    }),
  }),
});

const WATER_CSS = "__WATER_ACCOUNTING_CSS__";
const VIEW_STORAGE_KEY = "nikas.water-accounting.view.v1";
const PERIOD_STORAGE_KEY = "nikas.water-accounting.period.v1";
const VALID_VIEWS = new Set(WATER_APP.tabs.map(function (tab) { return tab[0]; }));
const VALID_PERIODS = new Set(["24h", "7d", "30d", "12m"]);
const STATISTICS_HOUR_MS = 60 * 60 * 1000;
const BAD_STATES = new Set(["", "unknown", "unavailable", "none", "null"]);
const REFRESH_SUCCESS_LABEL = "Запрос обновления выполнен";
const REFRESH_ERROR_LABEL = "Не удалось обновить данные";

function escapeHtml(value) {
  return String(value == null ? "" : value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function safeReturnRoute(value) {
  return normalizeNikasBaseRoute(value);
}

function resolveReturnRoute(panel) {
  return captureNikasShellReturnRoute({
    panelId: "water-accounting",
    parentRoute: panel._panel && panel._panel.config
      ? panel._panel.config.parent_route
      : null,
    safeReturnRoute: WATER_APP.safeReturnRoute,
  });
}

function navigateToSource(panel) {
  const route = safeReturnRoute(panel._returnRoute) || WATER_APP.safeReturnRoute;
  navigateNikasShell(route);
}

function numeric(value) {
  if (value == null || BAD_STATES.has(String(value).trim().toLowerCase())) return null;
  const result = Number(String(value).replace(",", "."));
  return Number.isFinite(result) ? result : null;
}

function loadStoredChoice(key, valid, fallback) {
  try {
    const value = localStorage.getItem(key);
    return valid.has(value) ? value : fallback;
  } catch (_error) {
    return fallback;
  }
}

function saveStoredChoice(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch (_error) {
    // Local persistence is optional.
  }
}

class WaterTaskPool {
  constructor(limit) {
    this.limit = limit;
    this.active = 0;
    this.queue = [];
  }

  run(task) {
    return new Promise((resolve, reject) => {
      this.queue.push({ task: task, resolve: resolve, reject: reject });
      this._drain();
    });
  }

  _drain() {
    while (this.active < this.limit && this.queue.length) {
      const item = this.queue.shift();
      this.active += 1;
      Promise.resolve()
        .then(item.task)
        .then(item.resolve, item.reject)
        .finally(() => {
          this.active -= 1;
          this._drain();
        });
    }
  }
}

class NikaSWaterAccountingPanel extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this._hass = null;
    this._panel = null;
    this._shellMounted = false;
    this._patchQueued = false;
    this._returnRoute = null;
    this._view = loadStoredChoice(VIEW_STORAGE_KEY, VALID_VIEWS, WATER_APP.preferredView);
    this._period = loadStoredChoice(PERIOD_STORAGE_KEY, VALID_PERIODS, "24h");
    this._views = new Map();
    this._statsLoads = new Map();
    this._chartSelection = new Map();
    this._displayedChart = null;
    this._statsPool = new WaterTaskPool(2);
    this._overviewStatsRequested = false;
    this._refreshing = false;
    this._refreshToken = 0;
    this._refreshDelayTimer = null;
    this._refreshResultTimer = null;
    this._toastTimer = null;
    this._removeScrollBoundaryGuard = null;
    this._hold = null;
    this._holdFiredUntil = 0;
    this._initAccountUI();
  }

  set hass(value) {
    this._hass = value;
    this._queuePatch();
  }

  get hass() {
    return this._hass;
  }

  set panel(value) {
    this._panel = value;
    const preferred = value && value.config ? value.config.preferred_view : null;
    if (VALID_VIEWS.has(preferred) && !this._shellMounted) this._view = preferred;
    this._queuePatch();
  }

  get panel() {
    return this._panel;
  }

  connectedCallback() {
    this._mountShell();
    this._queuePatch();
  }

  disconnectedCallback() {
    this._disconnectAccountUI();
    this._refreshToken += 1;
    this._refreshing = false;
    if (this._refreshDelayTimer !== null) {
      window.clearTimeout(this._refreshDelayTimer.id);
      this._refreshDelayTimer.resolve();
      this._refreshDelayTimer = null;
    }
    if (this._refreshResultTimer !== null) {
      window.clearTimeout(this._refreshResultTimer);
      this._refreshResultTimer = null;
    }
    this._setRefreshVisual("idle");
    if (this._toastTimer !== null) {
      window.clearTimeout(this._toastTimer);
      this._toastTimer = null;
    }
    const previousToast = this.shadowRoot.querySelector(".panel-toast");
    if (previousToast) previousToast.classList.remove("visible");
    if (this._removeScrollBoundaryGuard) {
      this._removeScrollBoundaryGuard();
      this._removeScrollBoundaryGuard = null;
    }
    this._cancelHold();
  }

  _config() {
    const config = this._panel && this._panel.config ? this._panel.config : {};
    const tabs = Array.isArray(config.tabs) && config.tabs.length
      ? config.tabs.slice(0, 5)
      : WATER_APP.tabs;
    const integrationVersion = String(config.integration_version ?? "");
    const installedVersion = /^\d+\.\d+\.\d+(?:-beta\d{3})?$/.test(integrationVersion)
      ? integrationVersion
      : "—";
    return {
      title: config.title || WATER_APP.title,
      versionCaption: `UI v${WATER_APP.uiVersion} / ${installedVersion}`,
      tabs: tabs,
      entities: Object.assign({}, WATER_APP.entities, config.entities || {}),
      pressurePolicy: Object.assign({}, WATER_APP.pressurePolicy, config.pressure_policy || {}),
    };
  }

  _refreshColorMode() {
    const darkMode = this._hass?.themes?.darkMode ?? window.matchMedia?.("(prefers-color-scheme: dark)")?.matches;
    return darkMode ? "dark" : "light";
  }

  _mountShell() {
    if (this._shellMounted || !this.isConnected) return;
    if (this._returnRoute == null) this._returnRoute = resolveReturnRoute(this);
    const config = this._config();
    this.shadowRoot.innerHTML = '<style>' + WATER_CSS + nikasShellV2Styles() + '</style>'
      + '<div class="app-shell nikas-shell">'
      + '<header class="app-header nikas-shell__header">'
      + '<button type="button" class="header-action nikas-shell__side-action" id="menu" aria-label="Меню Home Assistant">'
      + '<ha-icon icon="mdi:menu" aria-hidden="true"></ha-icon></button>'
      + '<button type="button" class="header-title nikas-shell__title" id="return-source" aria-label="Вернуться на главную панель" aria-describedby="panel-versions">'
      + '<strong>' + escapeHtml(config.title) + '</strong>'
      + '<small id="panel-versions">' + escapeHtml(config.versionCaption) + '</small></button>'
      + '<button type="button" class="header-action nikas-shell__side-action nikas-shell__side-action--right nikas-shell__side-action--refresh" id="refresh"'
      + ' data-nikas-color-mode="' + this._refreshColorMode() + '" aria-label="Обновить" aria-busy="false">'
      + '<ha-icon icon="mdi:refresh" aria-hidden="true"></ha-icon></button>'
      + '</header>'
      + '<main class="canvas-viewport nikas-shell__viewport" aria-label="Рабочая область панели">'
      + '<div class="work-canvas nikas-shell__canvas"><div class="work-content nikas-shell__content"></div></div></main>'
      + '<nav class="tabbar nikas-shell__tabs" aria-label="Разделы"></nav>'
      + '<div class="scale-status" role="status" aria-live="polite">Масштаб 100%</div>'
      + '<div class="panel-toast" role="status" aria-live="polite"></div>'
      + '</div>';
    this._removeScrollBoundaryGuard = createNikasShellScrollBoundaryGuard({
      host: this,
      viewport: this.shadowRoot.querySelector(".canvas-viewport"),
    });
    this._bindShellEvents();
    this._renderTabBar();
    this._activateView(this._view, false);
    this._shellMounted = true;
    window.requestAnimationFrame(() => {
      if (this.isConnected) {
        window.NikasPanelZoom && window.NikasPanelZoom.attach
          ? window.NikasPanelZoom.attach(this, { min: 0.75, max: 2.0 })
          : null;
      }
    });
  }

  _bindShellEvents() {
    this._bindAccountEvents();
    this.shadowRoot.addEventListener("click", (event) => {
      const button = event.target && event.target.closest ? event.target.closest("button") : null;
      if (!button) return;
      if (Date.now() < this._holdFiredUntil) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (button.id === "menu") {
        this.dispatchEvent(new CustomEvent("hass-toggle-menu", { bubbles: true, composed: true }));
      } else if (button.id === "return-source") {
        navigateToSource(this);
      } else if (button.id === "refresh") {
        this._refresh();

      } else if (button.dataset.view) {
        this._activateView(button.dataset.view, true);
      } else if (button.dataset.period) {
        this._selectPeriod(button.dataset.period);
      } else if (button.dataset.chartBucket != null) {
        this._selectChartBucket(button, { reveal: true });
      } else if (button.dataset.chartStep) {
        this._stepChartBucket(Number(button.dataset.chartStep));
      }
    });
    this.shadowRoot.addEventListener("keydown", (event) => {
      const button = event.target.closest?.("[data-chart-bucket]");
      if (!button || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      const buckets = button.parentElement.children;
      const index = Number(button.dataset.index);
      const next = {
        ArrowLeft: Math.max(0, index - 1),
        ArrowRight: Math.min(buckets.length - 1, index + 1),
        Home: 0,
        End: buckets.length - 1,
      };
      if (!Object.hasOwn(next, event.key)) return;
      event.preventDefault();
      this._selectChartBucket(buckets[next[event.key]]);
      buckets[next[event.key]].focus({ preventScroll: true });
    });

    this.shadowRoot.addEventListener("pointerdown", (event) => this._beginHold(event));
    this.shadowRoot.addEventListener("pointermove", (event) => this._moveHold(event));
    ["pointerup", "pointercancel", "pointerleave"].forEach((name) => {
      this.shadowRoot.addEventListener(name, () => this._cancelHold());
    });
  }

  _beginHold(event) {
    const target = event.target && event.target.closest
      ? event.target.closest("[data-entity]")
      : null;
    if (!target || !target.dataset.entity) return;
    this._cancelHold();
    this._hold = {
      target: target,
      entityId: target.dataset.entity,
      x: event.clientX,
      y: event.clientY,
      timer: window.setTimeout(() => {
        if (!this._hold) return;
        this._holdFiredUntil = Date.now() + 650;
        this.dispatchEvent(new CustomEvent("hass-more-info", {
          detail: { entityId: this._hold.entityId },
          bubbles: true,
          composed: true,
        }));
        this._cancelHold();
      }, 550),
    };
  }

  _moveHold(event) {
    if (!this._hold) return;
    if (Math.hypot(event.clientX - this._hold.x, event.clientY - this._hold.y) > 8) {
      this._cancelHold();
    }
  }

  _cancelHold() {
    if (this._hold && this._hold.timer) window.clearTimeout(this._hold.timer);
    this._hold = null;
  }

  _renderTabBar() {
    const nav = this.shadowRoot.querySelector(".tabbar");
    if (!nav || nav.childElementCount) return;
    const tabs = this._config().tabs;
    nav.style.setProperty("--nikas-shell-tab-count", String(Math.max(1, tabs.length)));
    tabs.forEach((tab) => {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "nikas-shell__tab";
      button.dataset.view = tab[0];
      button.setAttribute("aria-label", tab[2]);
      button.innerHTML = '<ha-icon icon="' + escapeHtml(tab[1]) + '"></ha-icon>'
        + '<small>' + escapeHtml(tab[2]) + '</small>';
      nav.appendChild(button);
    });
  }

  _viewMarkup(view) {
    if (view === "consumption") return this._consumptionMarkup();
    if (view === "statistics") return this._statisticsReportMarkup();
    if (view === "settings") return this._settingsMarkup();
    if (view === "meters") return this._metersMarkup();
    return this._overviewMarkup();
  }

  _ensureView(view) {
    if (this._views.has(view)) return this._views.get(view);
    const root = document.createElement("section");
    root.className = "page page-" + view;
    root.dataset.viewRoot = view;
    root.hidden = true;
    root.innerHTML = this._viewMarkup(view);
    this.shadowRoot.querySelector(".work-content").appendChild(root);
    this._views.set(view, root);
    this._applyEntityTargets(root);
    return root;
  }

  _applyEntityTargets(root) {
    const entities = this._config().entities;
    root.querySelectorAll("[data-entity-role]").forEach((node) => {
      const entityId = entities[node.dataset.entityRole];
      if (entityId) node.dataset.entity = entityId;
      else node.removeAttribute("data-entity");
    });
  }

  _activateView(view, fromUser) {
    const next = VALID_VIEWS.has(view) ? view : WATER_APP.preferredView;
    const root = this._ensureView(next);
    this._views.forEach((node, key) => {
      node.hidden = key !== next;
    });
    this._view = next;
    saveStoredChoice(VIEW_STORAGE_KEY, next);
    this.shadowRoot.querySelectorAll(".tabbar [data-view]").forEach((button) => {
      const active = button.dataset.view === next;
      button.classList.toggle("active", active);
      button.setAttribute("aria-current", active ? "page" : "false");
    });
    if (fromUser) {
      const controller = window.NikasPanelZoom && window.NikasPanelZoom.attach
        ? window.NikasPanelZoom.attach(this)
        : null;
      if (controller && controller.resetPosition) controller.resetPosition();
      else this.shadowRoot.querySelector(".canvas-viewport").scrollTop = 0;
    }
    if (next === "consumption") this._loadPeriod(this._period);
    if (next === "settings") this._loadAccountSettings(true);
    if (next === "statistics") this._loadWaterReport();
    this._queuePatch();
  }














  _overviewMarkup() {
    return '<article class="system-hero card">'
      + '<div class="hero-heading">'
      + '<div class="hero-icon"><ha-icon icon="mdi:home-flood"></ha-icon></div>'
      + '<div><p class="eyebrow">Водоснабжение</p>'
      + '<h1 data-overall-title>Получение данных…</h1>'
      + '<p data-overall-detail>Питьевая вода и полив</p></div>'
      + '</div>'
      + '<div class="pressure-grid">'
      + this._pressureCardMarkup("drinking", "pressure_drinking", "Питьевая вода", "mdi:cup-water", "Норма 2,4–3,1 бар")
      + this._pressureCardMarkup("irrigation", "pressure_irrigation", "Вода для полива", "mdi:sprinkler-variant", "Норма 2,5–3,5 бар")
      + '</div></article>'
      + '<section class="section-block"><div class="section-heading">'
      + '<div><p class="eyebrow">Текущие показания</p><h2>Счётчики</h2></div>'
      + '<ha-icon icon="mdi:counter"></ha-icon></div>'
      + '<div class="meter-reading-grid">'
      + this._readingTileMarkup("drinking_total", "Питьевая вода", "drinking")
      + this._readingTileMarkup("irrigation_total", "Полив", "irrigation")
      + '</div></section>'
      + '<section class="section-block consumption-snapshots"><div class="section-heading">'
      + '<div><p class="eyebrow">По данным Recorder</p><h2>Расход</h2></div>'
      + '<ha-icon icon="mdi:chart-timeline-variant"></ha-icon></div>'
      + '<div class="snapshot-grid">'
      + this._snapshotMarkup("24h", "За 24 часа")
      + this._snapshotMarkup("30d", "За 30 дней")
      + '</div></section>';
  }

  _thresholdsMarkup() {
    return '<section class="pressure-thresholds meter-thresholds" aria-label="Пороговые значения давления">'
      + '<div class="thresholds-title"><ha-icon icon="mdi:format-list-checks"></ha-icon>'
      + '<strong>Пороговые значения давления</strong></div>'
      + '<div class="threshold-row drinking"><span>Питьевая</span>'
      + '<p><b class="bad">0</b> нет давления · <b class="ok">2,4–3,1</b> норма · '
      + '<b class="warn">остальное</b> отклонение</p></div>'
      + '<div class="threshold-row irrigation"><span>Полив</span>'
      + '<p><b class="bad">0</b> нет давления · <b class="bad">&lt;0,3 ≠ 0</b> аварийно · '
      + '<b class="warn">0,3–&lt;2,5</b> недостаточно · <b class="ok">2,5–3,5</b> норма · '
      + '<b class="warn">&gt;3,5–4,0</b> повышено · '
      + '<b class="bad">&gt;4,0</b> аварийно</p></div>'
      + '</section>';
  }

  _pressureCardMarkup(kind, role, label, icon, range) {
    return '<button type="button" class="pressure-card unknown" data-pressure-card="' + kind
      + '" data-entity-role="' + role + '">'
      + '<span class="pressure-label"><ha-icon icon="' + icon + '"></ha-icon>' + label + '</span>'
      + '<strong data-pressure-value="' + kind + '">—</strong>'
      + '<span class="pressure-status" data-pressure-status="' + kind + '">Нет данных</span>'
      + '<small>' + range + '</small></button>';
  }

  _readingTileMarkup(role, label, category) {
    return '<button type="button" class="reading-tile ' + category + '" data-entity-role="' + role + '">'
      + '<span>' + label + '</span>'
      + '<strong data-value-role="' + role + '" data-format="volume-total">—</strong>'
      + '<small>Накопительное показание</small></button>';
  }

  _snapshotMarkup(period, label) {
    return '<article class="snapshot-card" data-snapshot="' + period + '">'
      + '<span>' + label + '</span><strong data-snapshot-total>Загрузка…</strong>'
      + '<div><small>Питьевая</small><b data-snapshot-drinking>—</b></div>'
      + '<div><small>Полив</small><b data-snapshot-irrigation>—</b></div>'
      + '<small class="statistics-coverage" data-snapshot-coverage>Только завершённые часы</small>'
      + '</article>';
  }

  _consumptionMarkup() {
    return '<article class="card consumption-head">'
      + '<div><p class="eyebrow">Статистика Recorder</p><h1>Расход воды</h1>'
      + '<p>Питьевая вода и полив за выбранный период.</p></div>'
      + '<span class="period-badge" data-period-label>24 часа</span></article>'
      + '<section class="period-selector" aria-label="Период">'
      + '<button type="button" data-period="24h">24 ч</button>'
      + '<button type="button" data-period="7d">7 дней</button>'
      + '<button type="button" data-period="30d">30 дней</button>'
      + '<button type="button" data-period="12m">12 мес.</button></section>'
      + '<section class="stats-summary-grid">'
      + '<article class="stat-total drinking"><span>Питьевая вода</span><strong data-stat-drinking>—</strong></article>'
      + '<article class="stat-total irrigation"><span>Полив</span><strong data-stat-irrigation>—</strong></article>'
      + '<article class="stat-total combined"><span>Всего</span><strong data-stat-total>—</strong></article>'
      + '</section>'
      + '<p class="statistics-coverage" data-stat-coverage>Только завершённые часы</p>'
      + '<article class="card chart-card">'
      + '<div class="chart-heading"><div><p class="eyebrow">Динамика</p><h2>Расход по интервалам</h2></div>'
      + '<div class="chart-legend"><span class="drinking">Питьевая</span><span class="irrigation">Полив</span>'
      + '<span class="gap">Нет данных</span></div></div>'
      + '<div class="chart-host" data-chart-host><div class="chart-state">Загрузка статистики…</div></div>'
      + '</article>';
  }

  _metersMarkup() {
    return '<article class="card page-heading"><p class="eyebrow">Элехант СВД-20</p>'
      + '<h1>Счётчики воды</h1><p>Показания, температура, питание и качество сигнала.</p></article>'
      + '<section class="meters-list">'
      + this._meterCardMarkup("drinking", "Питьевая вода", "mdi:cup-water")
      + this._meterCardMarkup("irrigation", "Полив", "mdi:sprinkler-variant")
      + '</section>'
      + this._thresholdsMarkup()
      + '<details class="card diagnostic-details"><summary>Диагностика и источники данных</summary>'
      + this._diagnosticsMarkup() + '</details>';
  }

  _meterCardMarkup(prefix, title, icon) {
    return '<article class="meter-card card ' + prefix + '">'
      + '<div class="meter-card-head"><div class="meter-card-icon"><ha-icon icon="' + icon + '"></ha-icon></div>'
      + '<div><p>' + title + '</p><strong data-value-role="' + prefix + '_total" data-format="volume-total">—</strong></div>'
      + '<span class="data-badge unknown" data-meter-badge="' + prefix + '">Нет данных</span></div>'
      + '<div class="meter-properties">'
      + this._propertyMarkup(prefix + "_temperature", "mdi:thermometer", "Температура", "temperature")
      + this._propertyMarkup(prefix + "_battery", "mdi:battery", "Батарея", "integer")
      + this._propertyMarkup(prefix + "_signal", "mdi:signal", "Сигнал", "integer")
      + this._propertyMarkup(prefix + "_updated", "mdi:clock-outline", "Обновлено", "timestamp")
      + '</div></article>';
  }

  _propertyMarkup(role, icon, label, format) {
    return '<button type="button" class="meter-property" data-entity-role="' + role + '">'
      + '<ha-icon icon="' + icon + '"></ha-icon><span>' + label + '</span>'
      + '<strong data-value-role="' + role + '" data-format="' + format + '">—</strong></button>';
  }

  _diagnosticsMarkup() {
    const groups = [
      {
        title: "Давление · ZONT",
        roles: [
          ["pressure_drinking", "Питьевая вода"],
          ["pressure_irrigation", "Вода для полива"],
          ["zont_online", "Связь с ZONT"],
        ],
      },
      {
        title: "Счётчик · Питьевая вода",
        roles: [
          ["drinking_total", "Показания"],
          ["drinking_temperature", "Температура"],
          ["drinking_battery", "Батарея"],
          ["drinking_signal", "Сигнал"],
          ["drinking_updated", "Обновлено"],
        ],
      },
      {
        title: "Счётчик · Полив",
        roles: [
          ["irrigation_total", "Показания"],
          ["irrigation_temperature", "Температура"],
          ["irrigation_battery", "Батарея"],
          ["irrigation_signal", "Сигнал"],
          ["irrigation_updated", "Обновлено"],
        ],
      },
    ];
    let content = '<p class="field-help">Фактически привязанные сущности и их доступность.</p>'
      + '<article class="card source-card"><div><span>Источники данных</span>'
      + '<strong>ZONT · Elehant · Recorder</strong></div><div><span>Режим</span>'
      + '<strong>Мониторинг</strong></div><div><span>Интерфейс</span>'
      + '<strong>UI v' + WATER_APP.uiVersion + '</strong></div></article>';
    groups.forEach((group) => {
      content += '<section class="diagnostic-group"><h2>' + group.title + '</h2><div class="diagnostic-list">';
      group.roles.forEach((item) => {
        content += '<button type="button" class="diagnostic-entity" data-diagnostic-role="' + item[0]
          + '" data-entity-role="' + item[0] + '">'
          + '<div><strong>' + item[1] + '</strong><code data-diagnostic-id="' + item[0] + '">—</code></div>'
          + '<span data-diagnostic-state="' + item[0] + '">Нет данных</span>'
          + '<small data-diagnostic-updated="' + item[0] + '">—</small>'
          + '<pre data-diagnostic-attrs="' + item[0] + '">{}</pre></button>';
      });
      content += '</div></section>';
    });
    return content;
  }

  _queuePatch() {
    if (this._patchQueued) return;
    this._patchQueued = true;
    const schedule = window.requestAnimationFrame || function (callback) { queueMicrotask(callback); };
    schedule(() => {
      this._patchQueued = false;
      this._patch();
    });
  }

  _patch() {
    this._mountShell();
    if (!this._shellMounted) return;
    const config = this._config();
    this._setText(".header-title strong", config.title);
    this._setText("#panel-versions", config.versionCaption);
    const refresh = this.shadowRoot.querySelector("#refresh");
    const colorMode = this._refreshColorMode();
    if (refresh.dataset.nikasColorMode !== colorMode) refresh.dataset.nikasColorMode = colorMode;
    this._views.forEach((root) => this._applyEntityTargets(root));
    this._patchGenericValues();
    this._patchPressures();
    this._patchMeterBadges();
    this._patchDiagnostics();
    this._patchPeriodControls();
    this._patchStatistics();
    this._loadAccountSettings();
    this._patchAccountSettings();
    this._patchWaterReport();
    if (this._view === "statistics" && this._settingsTrusted) {
      let key;
      try { key = this._reportKey(this._accountSettings.settings); } catch (_error) { key = null; }
      if (!this._reportLoad || (key && this._reportLoad.key !== key)) this._loadWaterReport();
    }
    if (!this._overviewStatsRequested && this._hass && typeof this._hass.callWS === "function") {
      this._overviewStatsRequested = true;
      this._loadPeriod("24h");
      this._loadPeriod("30d");
    }
    window.NikasPanelZoom && window.NikasPanelZoom.attach
      ? window.NikasPanelZoom.attach(this, { min: 0.75, max: 2.0 }).bind()
      : null;
  }

  _setText(selector, value, root) {
    const scope = root || this.shadowRoot;
    const node = scope.querySelector(selector);
    const text = String(value == null ? "" : value);
    if (node && node.textContent !== text) node.textContent = text;
  }

  _state(role) {
    const entityId = this._config().entities[role];
    return entityId && this._hass && this._hass.states ? this._hass.states[entityId] : null;
  }

  _isAvailable(state) {
    return Boolean(state) && !BAD_STATES.has(String(state.state || "").trim().toLowerCase());
  }

  _formatNumber(value, digits) {
    if (!Number.isFinite(value)) return "—";
    return new Intl.NumberFormat(this._hass && this._hass.locale
      ? this._hass.locale.language || "ru"
      : "ru", {
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    }).format(value);
  }

  _formatState(role, format) {
    const state = this._state(role);
    if (this._isIrrigationRole(role) && this._irrigationInactive() && !this._isAvailable(state)) return "Отключена";
    if (!this._isAvailable(state)) return "Нет данных";
    if (format === "timestamp") {
      const date = new Date(state.state);
      if (!Number.isFinite(date.getTime())) return "Нет данных";
      return new Intl.DateTimeFormat("ru", {
        day: "2-digit",
        month: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        timeZone: "Europe/Moscow",
      }).format(date);
    }
    if (role === "zont_online") {
      if (state.state === "on") return "Доступен";
      if (state.state === "off") return "Нет связи";
      return "Нет данных";
    }
    const value = numeric(state.state);
    const unit = state.attributes && state.attributes.unit_of_measurement
      ? state.attributes.unit_of_measurement
      : "";
    if (value == null) return String(state.state);
    let digits = 2;
    if (format === "volume-total") digits = 3;
    else if (format === "temperature") digits = 1;
    else if (format === "integer") digits = 0;
    const number = this._formatNumber(value, digits);
    return unit ? number + " " + unit : number;
  }

  _patchGenericValues() {
    this.shadowRoot.querySelectorAll("[data-value-role]").forEach((node) => {
      const next = this._formatState(node.dataset.valueRole, node.dataset.format || "");
      if (node.textContent !== next) node.textContent = next;
    });
  }

  _pressureEvaluation(kind) {
    const role = kind === "drinking" ? "pressure_drinking" : "pressure_irrigation";
    const state = this._state(role);
    const value = this._isAvailable(state) ? numeric(state.state) : null;
    if (kind === "irrigation" && this._irrigationInactive()) return { tone: "inactive", label: "Отключена пользователем", value: value };
    if (value == null) return { tone: "unknown", label: "Нет данных", value: null };
    const policy = this._config().pressurePolicy[kind] || WATER_APP.pressurePolicy[kind];
    if (kind === "drinking") {
      const min = Number(policy.normal_min != null ? policy.normal_min : policy.normalMin);
      const max = Number(policy.normal_max != null ? policy.normal_max : policy.normalMax);
      if (value === 0) return { tone: "bad", label: "Нет давления", value: value };
      if (value >= min && value <= max) return { tone: "ok", label: "Норма", value: value };
      return { tone: "warn", label: "Отклонение", value: value };
    }
    const criticalLow = Number(policy.critical_low_below != null
      ? policy.critical_low_below
      : policy.criticalLowBelow);
    const normalMin = Number(policy.normal_min != null ? policy.normal_min : policy.normalMin);
    const normalMax = Number(policy.normal_max != null ? policy.normal_max : policy.normalMax);
    const warningHighMax = Number(policy.warning_high_max != null
      ? policy.warning_high_max
      : policy.warningHighMax);
    if (value === 0) return { tone: "bad", label: "Нет давления", value: value };
    if (value < criticalLow) return { tone: "bad", label: "Аварийно низкое", value: value };
    if (value < normalMin) return { tone: "warn", label: "Недостаточное", value: value };
    if (value <= normalMax) return { tone: "ok", label: "Норма", value: value };
    if (value <= warningHighMax) return { tone: "warn", label: "Повышенное", value: value };
    return { tone: "bad", label: "Аварийно высокое", value: value };
  }

  _patchPressures() {
    const evaluations = {
      drinking: this._pressureEvaluation("drinking"),
      irrigation: this._pressureEvaluation("irrigation"),
    };
    Object.entries(evaluations).forEach((entry) => {
      const kind = entry[0];
      const result = entry[1];
      const card = this.shadowRoot.querySelector('[data-pressure-card="' + kind + '"]');
      if (card) {
        ["ok", "warn", "bad", "unknown", "inactive"].forEach((tone) => {
          card.classList.toggle(tone, tone === result.tone);
        });
      }
      this._setText('[data-pressure-value="' + kind + '"]',
        result.value == null ? "—" : this._formatNumber(result.value, 2) + " бар");
      this._setText('[data-pressure-status="' + kind + '"]', result.label);
    });
    const tones = Object.values(evaluations).map((item) => item.tone);
    let tone = "ok";
    let title = "Давление в норме";
    let detail = "Питьевая вода и полив";
    if (tones.includes("bad")) {
      tone = "bad";
      title = "Требуется внимание";
      detail = "Зафиксировано критическое давление";
    } else if (tones.includes("warn")) {
      tone = "warn";
      title = "Есть отклонение";
      detail = "Давление вне рабочего диапазона";
    } else if (tones.includes("unknown")) {
      tone = "unknown";
      title = "Не все данные доступны";
      detail = "Проверьте источники давления";
    } else if (this._irrigationInactive()) {
      title = "Питьевая вода в норме";
      detail = this._irrigationNote();
    }
    const hero = this.shadowRoot.querySelector(".system-hero");
    if (hero) {
      ["ok", "warn", "bad", "unknown"].forEach((name) => {
        hero.classList.toggle(name, name === tone);
      });
    }
    this._setText("[data-overall-title]", title);
    this._setText("[data-overall-detail]", detail);
  }

  _patchMeterBadges() {
    ["drinking", "irrigation"].forEach((prefix) => {
      const state = this._state(prefix + "_total");
      const badge = this.shadowRoot.querySelector('[data-meter-badge="' + prefix + '"]');
      if (!badge) return;
      const available = this._isAvailable(state) && numeric(state.state) != null;
      const inactive = prefix === "irrigation" && this._irrigationInactive();
      badge.textContent = inactive ? "Отключена" : available ? "Данные получены" : "Нет данных";
      badge.classList.toggle("ok", available && !inactive);
      badge.classList.toggle("unknown", !available && !inactive);
      badge.classList.toggle("inactive", inactive);
    });
  }

  _diagnosticAttributes(state) {
    if (!state || !state.attributes) return {};
    const allowed = ["friendly_name", "device_class", "state_class", "unit_of_measurement", "last_reset"];
    const result = {};
    allowed.forEach((key) => {
      if (state.attributes[key] != null) result[key] = state.attributes[key];
    });
    return result;
  }

  _patchDiagnostics() {
    const root = this._views.get("meters");
    if (!root) return;
    const entities = this._config().entities;
    root.querySelectorAll("[data-diagnostic-role]").forEach((card) => {
      const role = card.dataset.diagnosticRole;
      const entityId = entities[role] || "Не привязано";
      const state = this._state(role);
      const available = this._isAvailable(state);
      const inactive = this._isIrrigationRole(role) && this._irrigationInactive();
      this._setText('[data-diagnostic-id="' + role + '"]', entityId, root);
      this._setText('[data-diagnostic-state="' + role + '"]',
        inactive ? "Отключена пользователем" : available ? this._formatState(role, "") : "Нет данных", root);
      this._setText('[data-diagnostic-updated="' + role + '"]',
        state && state.last_updated ? this._formatDateTime(state.last_updated) : "—", root);
      this._setText('[data-diagnostic-attrs="' + role + '"]',
        JSON.stringify(this._diagnosticAttributes(state), null, 2), root);
      card.classList.toggle("unavailable", !available && !inactive);
      card.classList.toggle("inactive", inactive);
    });
  }

  _formatDateTime(value) {
    const date = new Date(value);
    if (!Number.isFinite(date.getTime())) return "—";
    return new Intl.DateTimeFormat("ru", {
      day: "2-digit",
      month: "2-digit",
      year: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      timeZone: "Europe/Moscow",
    }).format(date);
  }

  _periodDefinition(key) {
    // Do not treat the still-running hour as zero, or shorten a delayed window.
    const end = new Date(Math.floor(Date.now() / STATISTICS_HOUR_MS) * STATISTICS_HOUR_MS);
    const start = new Date(end);
    let period = "hour";
    let label = "24 часа";
    if (key === "7d") {
      start.setDate(start.getDate() - 7);
      period = "day";
      label = "7 дней";
    } else if (key === "30d") {
      start.setDate(start.getDate() - 30);
      period = "day";
      label = "30 дней";
    } else if (key === "12m") {
      start.setDate(1);
      start.setHours(0, 0, 0, 0);
      start.setMonth(start.getMonth() - 11);
      period = "month";
      label = "12 месяцев";
    } else {
      start.setTime(end.getTime() - 24 * STATISTICS_HOUR_MS);
    }
    start.setTime(Math.ceil(start.getTime() / STATISTICS_HOUR_MS) * STATISTICS_HOUR_MS);
    return { key: key, start: start, end: end, period: period, label: label };
  }

  _selectPeriod(key) {
    if (!VALID_PERIODS.has(key) || key === this._period) return;
    this._period = key;
    saveStoredChoice(PERIOD_STORAGE_KEY, key);
    this._patchPeriodControls();
    this._renderActiveStatistics();
    this._loadPeriod(key);
  }

  _patchPeriodControls() {
    const root = this._views.get("consumption");
    if (!root) return;
    root.querySelectorAll("[data-period]").forEach((button) => {
      const active = button.dataset.period === this._period;
      button.classList.toggle("active", active);
      button.setAttribute("aria-pressed", String(active));
    });
    this._setText("[data-period-label]", this._periodDefinition(this._period).label, root);
  }

  _withTimeout(promise, milliseconds) {
    return new Promise((resolve, reject) => {
      const timer = window.setTimeout(() => reject(new Error("Recorder timeout")), milliseconds);
      Promise.resolve(promise).then((value) => {
        window.clearTimeout(timer);
        resolve(value);
      }, (error) => {
        window.clearTimeout(timer);
        reject(error);
      });
    });
  }

  _loadPeriod(key) {
    if (!VALID_PERIODS.has(key)) return Promise.resolve(null);
    const existing = this._statsLoads.get(key);
    if (existing) return existing.promise;
    const definition = this._periodDefinition(key);
    const entities = this._config().entities;
    const statisticIds = [entities.drinking_total, entities.irrigation_total].filter(Boolean);
    const load = {
      key: key,
      status: "loading",
      result: null,
      error: null,
      promise: null,
    };
    load.promise = this._statsPool.run(() => {
      if (!this._hass || typeof this._hass.callWS !== "function") {
        throw new Error("Recorder WebSocket API unavailable");
      }
      return this._withTimeout(this._hass.callWS({
        type: "recorder/statistics_during_period",
        // Recorder change may use an older sum (or zero): validate its baseline.
        start_time: new Date(definition.start.getTime() - STATISTICS_HOUR_MS).toISOString(),
        end_time: definition.end.toISOString(),
        statistic_ids: statisticIds,
        // Day/month reductions hide gaps. Check hourly coverage before grouping.
        period: "hour",
        types: ["change", "sum"],
      }), 60_000);
    }).then((raw) => {
      load.status = "complete";
      load.result = this._normalizeStatistics(raw, definition);
      this._queuePatch();
      return load;
    }).catch((error) => {
      load.status = "error";
      load.error = error;
      this._queuePatch();
      return load;
    });
    this._statsLoads.set(key, load);
    this._queuePatch();
    return load.promise;
  }

  _seriesRows(raw, entityId) {
    const rows = raw && entityId && Array.isArray(raw[entityId]) ? raw[entityId] : [];
    return rows.map((row) => {
      const value = numeric(row && row.change);
      const start = numeric(row && row.start);
      return {
        start: start,
        value: value != null && value >= 0 ? value : null,
        sum: numeric(row && row.sum),
      };
    }).filter((row) => row.start != null);
  }

  _normalizeStatistics(raw, definition) {
    const entities = this._config().entities;
    const start = definition.start.getTime();
    const end = definition.end.getTime();
    const rowsByKind = {};
    ["drinking", "irrigation"].forEach((kind) => {
      const rows = new Map();
      this._seriesRows(raw, entities[kind + "_total"]).forEach((row) => {
        if (row.start < start - STATISTICS_HOUR_MS || row.start >= end
          || row.start % STATISTICS_HOUR_MS !== 0) return;
        // A duplicate makes both the value and its use as a baseline ambiguous.
        rows.set(row.start, rows.has(row.start) ? { value: null, sum: null } : row);
      });
      rowsByKind[kind] = rows;
    });
    const coverage = { expected: 0, drinking: 0, irrigation: 0 };
    const known = { drinking: null, irrigation: null, total: null };
    const buckets = new Map();
    // Generate the requested grid, not the union of returned rows: even a gap
    // in both series must be visible. Bounds are whole UTC Recorder hours.
    for (let timestamp = start; timestamp < end; timestamp += STATISTICS_HOUR_MS) {
      const date = new Date(timestamp);
      if (definition.period === "month") date.setDate(1);
      if (definition.period === "day" || definition.period === "month") date.setHours(0, 0, 0, 0);
      const id = date.getTime();
      if (!buckets.has(id)) buckets.set(id, {
        start: id, drinking: null, irrigation: null,
        coverage: { expected: 0, drinking: 0, irrigation: 0 },
      });
      const bucket = buckets.get(id);
      coverage.expected += 1;
      bucket.coverage.expected += 1;
      ["drinking", "irrigation"].forEach((kind) => {
        const rows = rowsByKind[kind];
        const row = rows.get(timestamp);
        const previous = rows.get(timestamp - STATISTICS_HOUR_MS);
        // No cumulative fallback: change can bridge a gap unless the previous
        // hour exists with a numeric sum. Its own change need not be known.
        if (!row || !previous || row.value == null || row.sum == null || previous.sum == null) return;
        coverage[kind] += 1;
        bucket.coverage[kind] += 1;
        known[kind] = (known[kind] ?? 0) + row.value;
        bucket[kind] = (bucket[kind] ?? 0) + row.value;
      });
    }
    const values = Array.from(buckets.values());
    values.forEach((bucket) => {
      ["drinking", "irrigation"].forEach((kind) => {
        if (bucket.coverage[kind] !== bucket.coverage.expected) bucket[kind] = null;
      });
    });
    const complete = (kind) => coverage.expected > 0 && coverage[kind] === coverage.expected;
    const drinkingTotal = complete("drinking") ? known.drinking : null;
    const irrigationTotal = complete("irrigation") ? known.irrigation : null;
    const total = drinkingTotal != null && irrigationTotal != null ? drinkingTotal + irrigationTotal : null;
    if (known.drinking != null || known.irrigation != null) known.total = (known.drinking ?? 0) + (known.irrigation ?? 0);
    return {
      definition: definition,
      buckets: values,
      drinking: drinkingTotal,
      irrigation: irrigationTotal,
      total: total,
      known: known,
      coverage: coverage,
      status: total != null ? "ready" : known.total != null ? "partial" : "empty",
    };
  }

  _coverageText(result) {
    const coverage = result.coverage;
    const label = result.status === "ready" ? "Часовая статистика полная"
      : result.status === "partial" ? "Неполные данные" : "Нет подтверждённых данных";
    return label + ": питьевая " + coverage.drinking + "/" + coverage.expected
      + ", полив " + coverage.irrigation + "/" + coverage.expected
      + " ч. Только завершённые часы; календарные группы — по времени браузера.";
  }

  _formatVolume(value) {
    if (!Number.isFinite(value)) return "—";
    if (value < 1) return this._formatNumber(value * 1000, value < 0.01 ? 1 : 0) + " л";
    return this._formatNumber(value, 2) + " м³";
  }

  _patchStatistics() {
    ["24h", "30d"].forEach((key) => this._patchSnapshot(key));
    this._renderActiveStatistics();
  }

  _patchSnapshot(key) {
    const root = this._views.get("overview");
    if (!root) return;
    const card = root.querySelector('[data-snapshot="' + key + '"]');
    if (!card) return;
    const load = this._statsLoads.get(key);
    let total = "Загрузка…";
    let drinking = "—";
    let irrigation = "—";
    let state = "loading";
    if (load && load.status === "error") {
      total = "Recorder недоступен";
      state = "error";
    } else if (load && load.status === "complete") {
      state = load.result.status;
      total = state === "ready" ? this._formatVolume(load.result.total)
        : state === "partial" ? "Неполные данные" : "Нет записей";
      drinking = this._formatVolume(load.result.drinking);
      irrigation = this._formatVolume(load.result.irrigation);
    }
    this._setText("[data-snapshot-total]", total, card);
    this._setText("[data-snapshot-drinking]", drinking, card);
    this._setText("[data-snapshot-irrigation]", irrigation, card);
    this._setText("[data-snapshot-coverage]", load && load.status === "complete"
      ? this._coverageText(load.result) : "Только завершённые часы", card);
    card.dataset.state = state;
  }

  _renderActiveStatistics() {
    const root = this._views.get("consumption");
    if (!root) return;
    const load = this._statsLoads.get(this._period);
    const host = root.querySelector("[data-chart-host]");
    if (!load || load.status === "loading") {
      this._setText("[data-stat-drinking]", "—", root);
      this._setText("[data-stat-irrigation]", "—", root);
      this._setText("[data-stat-total]", "—", root);
      this._setText("[data-stat-coverage]", "Загрузка часовой статистики…", root);
      const refreshingChart = this._refreshing && host?.dataset.chartPeriod === this._period
        && host.querySelector(".bar-chart");
      if (refreshingChart) {
        host.setAttribute("aria-busy", "true");
      } else if (host && host.dataset.renderState !== "loading") {
        this._displayedChart = null;
        host.removeAttribute("aria-busy");
        host.dataset.renderState = "loading";
        host.innerHTML = '<div class="chart-state">Загрузка статистики…</div>';
      }
      return;
    }
    host?.removeAttribute("aria-busy");
    if (load.status === "error") {
      this._setText("[data-stat-drinking]", "—", root);
      this._setText("[data-stat-irrigation]", "—", root);
      this._setText("[data-stat-total]", "—", root);
      this._setText("[data-stat-coverage]", "Recorder недоступен", root);
      if (host && host.dataset.renderState !== "error") {
        this._displayedChart = null;
        host.dataset.renderState = "error";
        host.innerHTML = '<div class="chart-state error">Recorder недоступен</div>';
      }
      return;
    }
    const result = load.result;
    this._displayedChart = result;
    this._setText("[data-stat-drinking]", this._formatVolume(result.drinking), root);
    this._setText("[data-stat-irrigation]", this._formatVolume(result.irrigation), root);
    this._setText("[data-stat-total]", this._formatVolume(result.total), root);
    this._setText("[data-stat-coverage]", this._coverageText(result), root);
    const signature = this._period + ":" + JSON.stringify(result.buckets);
    if (host && host.dataset.renderState !== signature) {
      const active = host.dataset.chartPeriod === this._period ? this.shadowRoot.activeElement : null;
      const step = active?.dataset.chartStep;
      const restoreBucketFocus = active?.matches("[data-chart-bucket]");
      host.dataset.renderState = signature;
      host.dataset.chartPeriod = this._period;
      host.innerHTML = this._chartMarkup(result);
      if (step) {
        host.querySelector('[data-chart-step="' + step + '"]')?.focus({ preventScroll: true });
      } else if (restoreBucketFocus) {
        host.querySelector('[data-chart-bucket][tabindex="0"]')?.focus({ preventScroll: true });
      }
    }
  }

  _chartMarkup(result) {
    const { buckets, definition } = result;
    if (!buckets.length) return '<div class="chart-state">Нет подтверждённых записей за выбранный период</div>';
    const max = buckets.reduce((value, bucket) =>
      Math.max(value, bucket.drinking ?? 0, bucket.irrigation ?? 0), 0.000001);
    const remembered = buckets.findIndex((bucket) => bucket.start === this._chartSelection.get(this._period));
    const selected = remembered < 0 ? buckets.length - 1 : remembered;
    let bars = '<div class="bar-chart" role="group" aria-label="Интервалы расхода" style="--bucket-count:' + buckets.length + '">';
    buckets.forEach((bucket, index) => {
      const active = index === selected;
      const label = escapeHtml(this._bucketTitle(bucket, definition));
      bars += '<button type="button" class="bar-bucket" data-chart-bucket data-index="' + index
        + '" tabindex="' + (active ? "0" : "-1") + '" aria-pressed="' + active
        + '" aria-controls="water-chart-details" aria-label="' + label + '">'
        + '<span class="bars" aria-hidden="true">'
        + this._chartBarMarkup("drinking", bucket.drinking, max)
        + this._chartBarMarkup("irrigation", bucket.irrigation, max) + '</span></button>';
    });
    const selectedBucket = buckets[selected];
    return bars + '</div>' + this._chartAxisMarkup(buckets, definition.period)
      + '<div id="water-chart-details" class="chart-detail" data-chart-detail>'
      + '<div class="chart-detail-summary" role="status" aria-atomic="true">'
      + '<strong class="chart-detail-interval">' + escapeHtml(this._bucketInterval(selectedBucket, definition)) + '</strong>'
      + '<span class="chart-detail-value">Питьевая: <span data-detail-value="drinking">'
      + escapeHtml(this._chartBucketValue(selectedBucket, "drinking")) + '</span></span>'
      + '<span class="chart-detail-value">Полив: <span data-detail-value="irrigation">'
      + escapeHtml(this._chartBucketValue(selectedBucket, "irrigation")) + '</span></span></div>'
      + '<div class="chart-detail-nav">'
      + '<button type="button" data-chart-step="-1" aria-label="Предыдущий интервал" aria-disabled="' + (selected === 0)
      + '"><ha-icon icon="mdi:chevron-left" aria-hidden="true"></ha-icon></button>'
      + '<button type="button" data-chart-step="1" aria-label="Следующий интервал" aria-disabled="' + (selected === buckets.length - 1)
      + '"><ha-icon icon="mdi:chevron-right" aria-hidden="true"></ha-icon></button></div></div>';
  }

  _chartBarMarkup(kind, value, max) {
    const state = value == null ? " missing" : value === 0 ? " zero" : "";
    const height = value == null ? 0 : Math.max(1, value / max * 100);
    return '<i class="' + kind + state + '" style="height:' + height.toFixed(2) + '%"></i>';
  }

  _chartAxisMarkup(buckets, period) {
    const count = Math.min(5, buckets.length);
    let labels = '<div class="chart-axis" aria-hidden="true">';
    for (let tick = 0; tick < count; tick += 1) {
      const index = count === 1 ? 0 : Math.round(tick * (buckets.length - 1) / (count - 1));
      const position = (index + 0.5) / buckets.length * 100;
      const edge = count === 1 ? "" : tick === 0 ? " first" : tick === count - 1 ? " last" : "";
      labels += '<span class="chart-axis-label' + edge + '" style="--position:' + position.toFixed(2) + '%">'
        + escapeHtml(this._bucketLabel(buckets[index].start, period)) + '</span>';
    }
    return labels + '</div>';
  }

  _selectChartBucket(button, { reveal = false } = {}) {
    const result = this._displayedChart;
    const index = Number(button.dataset.index);
    const bucket = result?.buckets[index];
    if (!bucket) return;
    this._chartSelection.set(this._period, bucket.start);
    const plot = button.parentElement;
    const previous = plot.querySelector('[aria-pressed="true"]');
    if (previous !== button) {
      previous?.setAttribute("aria-pressed", "false");
      if (previous) previous.tabIndex = -1;
      button.setAttribute("aria-pressed", "true");
      button.tabIndex = 0;
    }
    const details = plot.parentElement.querySelector("[data-chart-detail]");
    this._setText(".chart-detail-interval", this._bucketInterval(bucket, result.definition), details);
    this._setText('[data-detail-value="drinking"]', this._chartBucketValue(bucket, "drinking"), details);
    this._setText('[data-detail-value="irrigation"]', this._chartBucketValue(bucket, "irrigation"), details);
    details.querySelector('[data-chart-step="-1"]').setAttribute("aria-disabled", String(index === 0));
    details.querySelector('[data-chart-step="1"]').setAttribute("aria-disabled", String(index === result.buckets.length - 1));
    if (reveal) {
      const viewport = this.shadowRoot.querySelector(".canvas-viewport");
      if (!viewport.classList.contains("zoomed")) {
        const overflow = details.getBoundingClientRect().bottom - viewport.getBoundingClientRect().bottom + 8;
        if (overflow > 0) viewport.scrollTop += Math.ceil(overflow);
      }
    }
  }

  _stepChartBucket(step) {
    const selected = this._views.get("consumption")?.querySelector('[data-chart-bucket][aria-pressed="true"]');
    if (!selected) return;
    const next = selected.parentElement.children[Number(selected.dataset.index) + step];
    if (next) this._selectChartBucket(next);
  }

  _bucketLabel(timestamp, period) {
    const date = new Date(Number(timestamp));
    if (period === "hour") {
      return new Intl.DateTimeFormat("ru", { hour: "2-digit", hourCycle: "h23" }).format(date);
    }
    if (period === "month") {
      return new Intl.DateTimeFormat("ru", { month: "short" }).format(date).replace(".", "");
    }
    return new Intl.DateTimeFormat("ru", { day: "2-digit", month: "2-digit" }).format(date);
  }

  _bucketInterval(bucket, definition) {
    const start = new Date(Math.max(bucket.start, definition.start.getTime()));
    const bucketStart = new Date(bucket.start);
    const year = bucketStart.getFullYear();
    const month = bucketStart.getMonth();
    let bucketEnd = bucket.start + STATISTICS_HOUR_MS;
    if (definition.period === "day") bucketEnd = new Date(year, month, bucketStart.getDate() + 1).getTime();
    if (definition.period === "month") bucketEnd = new Date(year, month + 1, 1).getTime();
    const end = new Date(Math.min(bucketEnd, definition.end.getTime()));
    const dateFormat = new Intl.DateTimeFormat("ru", { dateStyle: "short" });
    const timeFormat = new Intl.DateTimeFormat("ru", { timeStyle: "short" });
    const startDate = dateFormat.format(start);
    const endDate = dateFormat.format(end);
    return startDate + ", " + timeFormat.format(start) + " – "
      + (endDate === startDate ? "" : endDate + ", ") + timeFormat.format(end);
  }

  _chartBucketValue(bucket, kind) {
    if (Number.isFinite(bucket[kind])) return this._formatVolume(bucket[kind]);
    return "— (нет полных данных, " + bucket.coverage[kind] + "/" + bucket.coverage.expected + " ч)";
  }

  _bucketTitle(bucket, definition) {
    return this._bucketInterval(bucket, definition) + ". Питьевая "
      + this._chartBucketValue(bucket, "drinking") + ", полив " + this._chartBucketValue(bucket, "irrigation");
  }

  _setRefreshVisual(state) {
    const button = this.shadowRoot.querySelector("#refresh");
    if (!button) return;
    const icon = button.querySelector("ha-icon");
    const details = {
      idle: ["mdi:refresh", "Обновить", ""],
      busy: ["mdi:refresh", "Обновление данных", ""],
      success: ["mdi:check", REFRESH_SUCCESS_LABEL, "#43a047"],
      error: ["mdi:alert-circle-outline", REFRESH_ERROR_LABEL, "#e53935"],
    }[state];
    button.classList.toggle("busy", state === "busy");
    button.classList.toggle("success", state === "success");
    button.classList.toggle("error", state === "error");
    button.disabled = state === "busy";
    button.setAttribute("aria-label", details[1]);
    button.setAttribute("aria-busy", String(state === "busy"));
    button.style.color = details[2];
    if (icon) icon.setAttribute("icon", details[0]);
  }

  _delay(milliseconds) {
    return new Promise((resolve) => {
      const timer = {
        id: null,
        resolve: resolve,
      };
      timer.id = window.setTimeout(() => {
        if (this._refreshDelayTimer === timer) this._refreshDelayTimer = null;
        resolve();
      }, milliseconds);
      this._refreshDelayTimer = timer;
    });
  }

  async _refresh() {
    if (this._refreshing) return false;
    if (this._refreshResultTimer !== null) {
      window.clearTimeout(this._refreshResultTimer);
      this._refreshResultTimer = null;
    }
    if (this._toastTimer !== null) {
      window.clearTimeout(this._toastTimer);
      this._toastTimer = null;
    }
    const status = this.shadowRoot.querySelector(".panel-toast");
    if (status) {
      status.classList.remove("visible");
      status.textContent = "";
    }
    const token = ++this._refreshToken;
    this._refreshing = true;
    this._setRefreshVisual("busy");
    const startedAt = typeof performance !== "undefined" && performance.now
      ? performance.now()
      : Date.now();
    const refreshPeriods = this._view === "overview" ? ["24h", "30d"] : [this._period];
    refreshPeriods.forEach((key) => this._statsLoads.delete(key));
    let success = false;
    try {
      let settingsFresh = true;
      if (this._hass && typeof this._hass.callWS === "function") {
        const settings = await this._loadAccountSettings(true);
        settingsFresh = !!settings;
      }
      const entities = Array.from(new Set(Object.entries(this._config().entities)
        .filter(([role]) => !this._irrigationInactive() || !this._isIrrigationRole(role))
        .map(([, entity]) => entity).filter(Boolean)));
      if (!entities.length || !this._hass || typeof this._hass.callService !== "function") {
        throw new Error("Home Assistant refresh service unavailable");
      }
      const updateResult = await this._hass.callService("homeassistant", "update_entity", { entity_id: entities });
      if (updateResult === false) throw new Error("Home Assistant declined refresh");
      const loads = await Promise.all(refreshPeriods.map((key) => this._loadPeriod(key)));
      if (loads.some((load) => !load || load.status !== "complete")) {
        throw new Error("Recorder refresh incomplete");
      }
      if (this._view === "statistics") {
        const report = await this._loadWaterReport(true);
        if (!report || report.status !== "complete" || !report.result.regenerations.available) throw new Error("Report refresh incomplete");
      }
      success = settingsFresh;
    } catch (_error) {
      success = false;
    }
    const elapsed = (typeof performance !== "undefined" && performance.now
      ? performance.now()
      : Date.now()) - startedAt;
    if (elapsed < 900) await this._delay(900 - elapsed);
    if (token !== this._refreshToken || !this.isConnected) return success;
    this._refreshing = false;
    this._setRefreshVisual(success ? "success" : "error");
    if (success) {
      if (status) status.textContent = REFRESH_SUCCESS_LABEL;
    } else {
      this._showToast(REFRESH_ERROR_LABEL);
    }
    this._queuePatch();
    this._refreshResultTimer = window.setTimeout(() => {
      if (token !== this._refreshToken) return;
      this._refreshResultTimer = null;
      this._setRefreshVisual("idle");
      if (success && status) status.textContent = "";
    }, 1400);
    return success;
  }

  _showToast(message) {
    const toast = this.shadowRoot.querySelector(".panel-toast");
    if (!toast) return;
    if (this._toastTimer !== null) window.clearTimeout(this._toastTimer);
    toast.textContent = message;
    toast.classList.add("visible");
    this._toastTimer = window.setTimeout(() => {
      this._toastTimer = null;
      toast.classList.remove("visible");
    }, 1400);
  }
}

Object.assign(NikaSWaterAccountingPanel.prototype, WaterReportUI);

if (!customElements.get("nikas-water-accounting-panel")) {
  customElements.define("nikas-water-accounting-panel", NikaSWaterAccountingPanel);
}
