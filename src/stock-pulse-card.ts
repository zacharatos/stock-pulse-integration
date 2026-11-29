import { LitElement, html, nothing, type PropertyValues, type TemplateResult } from "lit";
import { property, state } from "lit/decorators.js";
import { classMap } from "lit/directives/class-map.js";
import { styleMap } from "lit/directives/style-map.js";

import type { Batch, ExternalBus, ExternalCommand, Item, ItemFields, LookupResult, Snapshot, StockPulseCardConfig } from "./types";
import type { HomeAssistant } from "./types";
import {
  MAX_BATCHES,
  adjusted,
  applyFilter,
  batchesOf,
  boughtAmount,
  chipValues,
  diffFields,
  effectiveExpiry,
  fmtQty,
  formatBarcodes,
  groupItems,
  itemIcon,
  itemStatus,
  looksLikeBarcode,
  needsStock,
  norm,
  normBatches,
  parseBarcodeField,
  presentValues,
  scoped,
  sortItems,
  stepFor,
  frozenAge,
  thrownAway,
  todayISO,
  totalOf,
  type Filter,
  type Group,
  type ItemStatus,
} from "./model";
import { fromFormValue, labelFor, localize, toFormValue } from "./localize";
import { errorCode, errorMessage, loadHaElements, toast } from "./ha";
import { cardStyles, dialogStyles } from "./styles";
import { defineElement } from "./register";
import "./editor";

export const VERSION = "1.7.0";
const WS = "stock_pulse";
const GROUP_BY = ["category", "location", "none"];
const FILTER_BY = ["location", "category", "both", "none"];
const SORT = ["name", "quantity", "expiry"];

declare global {
  interface Window {
    customCards?: Array<Record<string, unknown>>;
  }
  interface HTMLElementTagNameMap {
    "stock-pulse-card": StockPulseCard;
  }
}

/** The sheet's form: like an item, but barcodes are one comma-separated text field. */
type FormFields = Omit<ItemFields, "barcodes" | "barcode_amounts"> & { barcodes?: string };

/** How the sheet was reached by a scan, for the line under its title. */
interface ScanNote {
  code: string;
  outcome: "item" | "product" | "none" | "offline";
  source?: string | null;
  image?: string | null;
  amount?: number;
}

/** One line of the sheet's batches: a quantity box can be empty while it is being typed. */
interface BatchRow {
  quantity: number | null;
  expiry: string | null;
}

/** The short sheet a scanned pack of a known item opens: how much, its best-before date, and whether to remember the amount. */
interface RestockState {
  itemId: string;
  code: string;
  /** What this barcode already adds, when it has an amount of its own. */
  stored?: number;
  amount?: number;
  expiry?: string;
  remember: boolean;
  busy: boolean;
  error?: string;
}

interface DialogState {
  mode: "add" | "edit";
  id?: string;
  data: FormFields;
  original: ItemFields;
  /** The sheet is showing batches (two or more, or one being added): quantity and expiry live in these rows. */
  batches?: BatchRow[];
  /** The batches the item had when the sheet opened, if it had any; to tell what changed on Save. */
  originalBatches?: Batch[];
  /** Bought was tapped on an item with batches: this amount is a new row waiting for its date. */
  bought?: number;
  /**
   * A known item's barcode was scanned, which means it was bought: the quantity field (or the new batch row)
   * holds what was bought, and Save adds it to the stock with a fresh best-before date and no opened date.
   */
  restock?: boolean;
  armed: boolean;
  busy: boolean;
  error?: string;
  scan?: ScanNote;
  /** Decided when the sheet opens, so clearing the field doesn't make it vanish while typing. */
  showBarcodes: boolean;
  /** Same for the opened-on date: shown when the item has one. */
  showOpened: boolean;
}

interface ScanState {
  phase: "camera" | "looking" | "error";
  error?: string;
  manual: string;
  manualError?: string;
  /** No camera here (plain http in a browser, or "type it" from the app's scanner): just the field. */
  manualOnly?: boolean;
}

// The Shape Detection API isn't in TypeScript's DOM types yet.
interface DetectedBarcode {
  rawValue: string;
  format: string;
}
interface BarcodeDetectorLike {
  detect(source: CanvasImageSource): Promise<DetectedBarcode[]>;
}
interface BarcodeDetectorClass {
  new (options?: { formats: string[] }): BarcodeDetectorLike;
  getSupportedFormats(): Promise<string[]>;
}
const PRODUCT_FORMATS = ["ean_13", "ean_8", "upc_a", "upc_e"];
const SOURCES: Record<string, string> = {
  openfoodfacts: "Open Food Facts",
  openbeautyfacts: "Open Beauty Facts",
  openproductsfacts: "Open Products Facts",
};

/**
 * The companion app's own scanner, when the app offers one. It runs natively, so it works on plain
 * http:// (a local IP) too. Only used when the frontend's command handler can be chained, so the
 * app's other commands keep reaching the frontend.
 */
function nativeScanner(hass?: { auth?: { external?: ExternalBus } }): ExternalBus | undefined {
  const bus = hass?.auth?.external;
  return bus?.config?.hasBarCodeScanner && typeof bus.fireMessage === "function" && typeof bus._commandHandler === "function"
    ? bus
    : undefined;
}

/** The in-page camera path needs a secure page (HTTPS), the Barcode Detection API and a camera. */
function canScan(): boolean {
  return (
    typeof window !== "undefined" &&
    window.isSecureContext &&
    "BarcodeDetector" in window &&
    !!navigator.mediaDevices?.getUserMedia
  );
}

interface View {
  statuses: Map<string, ItemStatus>;
  inScope: Item[];
  groups: Group[];
  shown: number;
  counts: { items: number; low: number; expiring: number; list: number };
  locations: string[];
  categories: string[];
  exact: boolean;
}

const EDITABLE: (keyof ItemFields)[] = [
  "name",
  "quantity",
  "unit",
  "category",
  "location",
  "expiry",
  "min_quantity",
  "restock_quantity",
  "auto_shop",
  "notes",
  "icon",
  "barcodes",
  "barcode_amounts",
  "opened_on",
  "days_after_opening",
  "frozen_on",
  "freezer_months",
];

/** The sheet's barcodes text as the two item fields: the codes, and the amounts some of them carry (issue #17). */
function barcodeFields(text: string | undefined): { barcodes: string[]; barcode_amounts: Record<string, number> } {
  const { codes, amounts } = parseBarcodeField(text);
  return { barcodes: codes, barcode_amounts: amounts };
}

export class StockPulseCard extends LitElement {
  @property({ attribute: false }) hass?: HomeAssistant;
  @property({ type: Boolean, reflect: true }) compact = false;
  @state() private _config?: StockPulseCardConfig;
  @state() private _snap?: Snapshot;
  @state() private _error?: string;
  @state() private _query = "";
  @state() private _filter: Filter = { kind: "all" };
  @state() private _dialog?: DialogState;
  @state() private _scan?: ScanState;
  @state() private _restock?: RestockState;

  private _unsub?: Promise<() => unknown>;
  private _subscribedTo?: string;
  private _retry?: number;
  private _view?: View;
  private _today = todayISO();
  private _stream?: MediaStream;
  private _scanTimer?: number;

  static styles = [cardStyles, dialogStyles];

  // ---- Lovelace API ---------------------------------------------------------

  static getConfigElement(): HTMLElement {
    return document.createElement("stock-pulse-card-editor");
  }

  static getStubConfig(): Partial<StockPulseCardConfig> {
    return {};
  }

  setConfig(config: StockPulseCardConfig): void {
    if (!config) throw new Error("Invalid configuration");
    if (config.group_by && !GROUP_BY.includes(config.group_by)) {
      throw new Error(`group_by must be one of ${GROUP_BY.join(", ")}`);
    }
    if (config.filter_by && !FILTER_BY.includes(config.filter_by)) {
      throw new Error(`filter_by must be one of ${FILTER_BY.join(", ")}`);
    }
    if (config.sort && !SORT.includes(config.sort)) throw new Error(`sort must be one of ${SORT.join(", ")}`);
    for (const key of ["locations", "categories"] as const) {
      if (config[key] !== undefined && !Array.isArray(config[key])) throw new Error(`${key} must be a list`);
    }
    const inventoryChanged = this._config && (this._config.inventory ?? "") !== (config.inventory ?? "");
    this._config = config;
    // A value chip that this config no longer shows can't be tapped off, so drop its filter.
    const filterBy = config.filter_by ?? "location";
    if (
      (this._filter.kind === "location" && filterBy !== "location" && filterBy !== "both") ||
      (this._filter.kind === "category" && filterBy !== "category" && filterBy !== "both")
    ) {
      this._filter = { kind: "all" };
    }
    this.compact = !!config.compact;
    if (inventoryChanged) this._resubscribe();
  }

  getCardSize(): number {
    const rows = this._view?.shown ?? 3;
    return 2 + Math.ceil(Math.min(rows, 12) / 1.5);
  }

  getGridOptions() {
    return { columns: 12, min_columns: 6, rows: "auto" as const };
  }

  // ---- Lifecycle ------------------------------------------------------------

  private _resize = new ResizeObserver(() => {
    for (const el of this.renderRoot.querySelectorAll<HTMLElement>(".chips, .list")) this._markEdges(el);
  });

  connectedCallback(): void {
    super.connectedCallback();
    this._resize.observe(this);
    if (this.hass && this._config) this._subscribe();
  }

  disconnectedCallback(): void {
    super.disconnectedCallback();
    this._resize.disconnect();
    this._stopCamera();
    this._unsubscribe();
  }

  protected willUpdate(changed: PropertyValues): void {
    if (changed.has("hass") && this.hass && this._config && !this._unsub) this._subscribe();
    // Recompute what the list shows only when its inputs change, not on every hass update.
    const today = todayISO();
    if (
      !this._view ||
      today !== this._today ||
      changed.has("_snap") ||
      changed.has("_config") ||
      changed.has("_query") ||
      changed.has("_filter")
    ) {
      this._today = today;
      this._view = this._buildView();
    }
  }

  protected shouldUpdate(changed: PropertyValues): boolean {
    if (changed.size === 1 && changed.has("hass")) {
      // Only language changes matter; data comes over our own subscription.
      const old = changed.get("hass") as HomeAssistant | undefined;
      return !old || old.language !== this.hass?.language || !this._snap;
    }
    return true;
  }

  protected updated(): void {
    for (const el of this.renderRoot.querySelectorAll<HTMLElement>(".chips, .list")) this._markEdges(el);
    const dialog = this.renderRoot.querySelector<HTMLDialogElement>("dialog.sp-dialog");
    if (dialog && !dialog.open) {
      try {
        dialog.showModal();
      } catch {
        dialog.setAttribute("open", "");
      }
    }
  }

  /** Mark which ends of a scroller have more content, for the edge fades. */
  private _markEdges(el: HTMLElement): void {
    const horizontal = el.classList.contains("chips");
    const pos = horizontal ? el.scrollLeft : el.scrollTop;
    const size = horizontal ? el.clientWidth : el.clientHeight;
    const total = horizontal ? el.scrollWidth : el.scrollHeight;
    el.classList.toggle("more-start", pos > 1);
    el.classList.toggle("more-end", pos + size < total - 1);
  }

  private _onScroll = (ev: Event) => this._markEdges(ev.currentTarget as HTMLElement);

  private _subscribe(): void {
    if (!this.hass || !this._config || this._unsub || !this.isConnected) return;
    const inventory = this._config.inventory || undefined;
    this._subscribedTo = inventory ?? "";
    this._unsub = this.hass.connection
      .subscribeMessage<Snapshot>(
        (snap) => {
          this._snap = snap;
          this._error = undefined;
        },
        { type: `${WS}/subscribe`, ...(inventory ? { inventory } : {}) }
      )
      .catch((err: unknown) => {
        const code = errorCode(err);
        this._error =
          code === "unknown_command"
            ? localize(this.hass, "not_installed")
            : code === "not_found" && inventory
              ? localize(this.hass, "not_found", { inventory })
              : errorMessage(err);
        this._unsub = undefined;
        // The integration may still be starting: try again in a while.
        window.clearTimeout(this._retry);
        this._retry = window.setTimeout(() => this._subscribe(), 30_000);
        return () => undefined;
      });
  }

  private _unsubscribe(): void {
    window.clearTimeout(this._retry);
    const unsub = this._unsub;
    this._unsub = undefined;
    unsub?.then((fn) => fn()).catch(() => undefined);
  }

  private _resubscribe(): void {
    this._unsubscribe();
    this._snap = undefined;
    this._subscribe();
  }

  // ---- View model -----------------------------------------------------------

  private _buildView(): View {
    const snap = this._snap;
    const config = this._config!;
    const statuses = new Map<string, ItemStatus>();
    if (!snap) {
      return {
        statuses,
        inScope: [],
        groups: [],
        shown: 0,
        counts: { items: 0, low: 0, expiring: 0, list: 0 },
        locations: [],
        categories: [],
        exact: false,
      };
    }
    const soonDays = snap.settings.expiring_days;
    for (const item of snap.items) statuses.set(item.id, itemStatus(item, this._today, soonDays));
    const inScope = scoped(snap.items, config);
    const counts = { items: 0, low: 0, expiring: 0, list: 0 };
    for (const item of inScope) {
      const s = statuses.get(item.id)!;
      counts.items++;
      if (needsStock(s)) counts.low++;
      if (s.expired || s.soon) counts.expiring++;
      if (s.onList) counts.list++;
    }
    const filtered = applyFilter(inScope, this._filter, this._query, statuses, !!config.hide_out_of_stock);
    const sorted = sortItems(filtered, config.sort ?? "name", statuses);
    const groupBy = config.group_by ?? "category";
    const builtIn = groupBy === "location" ? snap.locations : snap.categories;
    const q = norm(this._query);
    return {
      statuses,
      inScope,
      groups: groupItems(sorted, groupBy, builtIn),
      shown: sorted.length,
      counts,
      locations: presentValues(inScope, "location", snap.locations),
      categories: presentValues(inScope, "category", snap.categories),
      exact: !!q && snap.items.some((i) => norm(i.name) === q),
    };
  }

  private _t = (key: string, vars?: Record<string, string | number>) => localize(this.hass, key, vars);

  // ---- Render ---------------------------------------------------------------

  protected render(): TemplateResult | typeof nothing {
    if (!this._config) return nothing;
    const config = this._config;
    const view = this._view!;
    const snap = this._snap;
    const title = config.title ?? snap?.title ?? "Stock";
    const maxHeight = config.max_height;

    return html`
      <ha-card>
        <div class="content">
          <div class="header">
            <div class="badge"><ha-icon .icon=${config.icon || "mdi:package-variant-closed"}></ha-icon></div>
            <div class="titles">
              <div class="title">${title}</div>
              ${snap ? html`<div class="secondary">${this._summary(view)}</div>` : nothing}
            </div>
            ${snap && config.show_scan !== false && (nativeScanner(this.hass) || canScan())
              ? html`<button class="round" title=${this._t("scan")} aria-label=${this._t("scan")} @click=${this._onScanButton}>
                  <ha-icon icon="mdi:barcode-scan"></ha-icon>
                </button>`
              : nothing}
            ${snap
              ? html`<button class="round" title=${this._t("add_item")} aria-label=${this._t("add_item")} @click=${() => this._openAdd("")}>
                  <ha-icon icon="mdi:plus"></ha-icon>
                </button>`
              : nothing}
          </div>
          ${this._error
            ? html`<div class="notice">${this._error}</div>`
            : snap
              ? html`
                  ${config.show_search !== false ? this._renderSearch() : nothing}
                  ${config.show_filters !== false ? this._renderChips(view, snap) : nothing}
                  <div class="list" style=${styleMap(maxHeight ? { maxHeight } : {})} @scroll=${this._onScroll}>${this._renderList(view, snap)}</div>
                `
              : nothing}
        </div>
        ${this._dialog && snap
          ? this._renderDialog(this._dialog, snap)
          : this._restock && snap
            ? this._renderRestock(this._restock, snap)
            : this._scan && snap
              ? this._renderScan(this._scan)
              : nothing}
      </ha-card>
    `;
  }

  private _summary(view: View): TemplateResult {
    const parts: TemplateResult[] = [html`<span>${this._t("n_items", { n: view.counts.items })}</span>`];
    if (view.counts.low) parts.push(html`<span class="warn">${this._t("n_low", { n: view.counts.low })}</span>`);
    if (view.counts.expiring) parts.push(html`<span class="warn">${this._t("n_expiring", { n: view.counts.expiring })}</span>`);
    // Nothing to act on: say so, so a quiet card reads as "checked, fine" rather than "no data".
    if (view.counts.items && !view.counts.low && !view.counts.expiring) parts.push(html`<span>${this._t("all_stocked")}</span>`);
    return html`${parts.map((p, i) => html`${i ? html`<span class="dot">·</span>` : nothing}${p}`)}`;
  }

  private _renderSearch(): TemplateResult {
    return html`
      <div class="search">
        <ha-icon icon="mdi:magnify"></ha-icon>
        <input
          type="search"
          enterkeyhint="done"
          autocomplete="off"
          .value=${this._query}
          placeholder=${this._t("search_or_add")}
          aria-label=${this._t("search_or_add")}
          @input=${(ev: Event) => (this._query = (ev.target as HTMLInputElement).value)}
          @keydown=${this._onSearchKey}
        />
        ${this._query
          ? html`<button class="clear" aria-label=${this._t("close")} @click=${() => (this._query = "")}>
              <ha-icon icon="mdi:close"></ha-icon>
            </button>`
          : nothing}
      </div>
    `;
  }

  private _onSearchKey = (ev: KeyboardEvent) => {
    if (ev.key === "Escape") {
      this._query = "";
      return;
    }
    if (ev.key !== "Enter" || !this._query.trim() || !this._snap) return;
    // Otherwise the same key press lands on the dialog's first button and closes it again.
    ev.preventDefault();
    // A handheld barcode scanner types the digits and presses Enter: treat it like a camera scan.
    if (looksLikeBarcode(this._query.trim())) {
      const code = this._query.trim();
      this._query = "";
      void this._onScanned(code);
      return;
    }
    const q = norm(this._query);
    const match = this._snap.items.find((i) => norm(i.name) === q);
    if (match) this._openEdit(match);
    else this._openAdd(this._query.trim());
  };

  private _renderChips(view: View, snap: Snapshot): TemplateResult | typeof nothing {
    const chips: { filter: Filter; label: string; count?: number; icon?: string }[] = [
      { filter: { kind: "all" }, label: this._t("chip_all") },
    ];
    if (view.counts.low || this._filter.kind === "low") {
      chips.push({ filter: { kind: "low" }, label: this._t("chip_low"), count: view.counts.low });
    }
    if (view.counts.expiring || this._filter.kind === "expiring") {
      chips.push({ filter: { kind: "expiring" }, label: this._t("chip_expiring"), count: view.counts.expiring });
    }
    if (snap.settings.shopping_list && (view.counts.list || this._filter.kind === "list")) {
      chips.push({ filter: { kind: "list" }, label: this._t("chip_list"), count: view.counts.list, icon: "mdi:cart-outline" });
    }
    // Value chips follow the status chips, in the order of filter_by (categories first when both).
    const filterBy = this._config!.filter_by ?? "location";
    if (filterBy === "category" || filterBy === "both") {
      for (const cat of chipValues(view.categories, this._filter, "category")) {
        chips.push({ filter: { kind: "category", value: cat }, label: labelFor(this.hass, "cat", cat) });
      }
    }
    if (filterBy === "location" || filterBy === "both") {
      for (const loc of chipValues(view.locations, this._filter, "location")) {
        chips.push({ filter: { kind: "location", value: loc }, label: labelFor(this.hass, "loc", loc) });
      }
    }
    if (chips.length < 2) return nothing;
    const same = (a: Filter, b: Filter) =>
      a.kind === b.kind && (!("value" in a) || ("value" in b && a.value === b.value));
    return html`
      <div class="chips" role="toolbar" @scroll=${this._onScroll}>
        ${chips.map(
          (c) => html`
            <button
              class=${classMap({ chip: true, selected: same(c.filter, this._filter) })}
              aria-pressed=${same(c.filter, this._filter) ? "true" : "false"}
              @click=${() => (this._filter = same(c.filter, this._filter) ? { kind: "all" } : c.filter)}
            >
              ${c.icon ? html`<ha-icon .icon=${c.icon}></ha-icon>` : nothing}${c.label}
              ${c.count != null ? html`<span class="count">${c.count}</span>` : nothing}
            </button>
          `
        )}
      </div>
    `;
  }

  private _renderList(view: View, snap: Snapshot): TemplateResult {
    const query = this._query.trim();
    const addRow =
      query && !view.exact
        ? html`<button class="add-row" @click=${() => this._openAdd(query)}>
            <span class="ricon"><ha-icon icon="mdi:plus"></ha-icon></span>
            <span>${this._t("add_named", { name: query })}</span>
          </button>`
        : nothing;

    if (!snap.items.length && !query) {
      return html`<div class="empty">
        <ha-icon icon="mdi:package-variant"></ha-icon>
        <div class="big">${this._t("empty")}</div>
        <div>${this._t("empty_hint")}</div>
      </div>`;
    }
    if (!view.shown) {
      return html`${addRow}${query ? nothing : html`<div class="empty"><div>${this._t("no_match")}</div></div>`}`;
    }
    const groupBy = this._config!.group_by ?? "category";
    const showHeads = groupBy !== "none" && view.groups.length > 1;
    return html`
      ${addRow}
      ${view.groups.map(
        (g) => html`
          ${showHeads
            ? html`<div class="group-head">
                ${g.key
                  ? labelFor(this.hass, groupBy === "location" ? "loc" : "cat", g.key)
                  : this._t(groupBy === "location" ? "no_location" : "no_category")}
                <span class="n">${g.items.length}</span>
              </div>`
            : nothing}
          ${g.items.map((item) => this._renderRow(item, view.statuses.get(item.id)!))}
        `
      )}
    `;
  }

  private _expiryText(s: ItemStatus, item: Item): string | undefined {
    if (s.days == null || s.out) return undefined;
    if (s.byOpening) {
      // The open pack sets the date: say so, since the label's date is still far away.
      if (s.days < 0) return this._t("opened_ago", { n: s.openedDays ?? 0 });
      if (s.days === 0) return this._t("open_use_today");
      if (s.days === 1) return this._t("open_use_tomorrow");
      if (s.soon) return this._t("open_use_in", { n: s.days });
      return this._t("open_use_by", { date: this._formatDate(effectiveExpiry(item).date!) });
    }
    if (s.byFreezer) {
      // The months it keeps in the freezer set the date: say it that way.
      if (s.days < 0) return this._t("freezer_past");
      if (s.soon) return s.days === 0 ? this._t("freezer_use_today") : this._t("freezer_use_in", { n: s.days });
      return this._t("freezer_use_by", { date: this._formatDate(effectiveExpiry(item).date!) });
    }
    if (s.days < 0) return s.days === -1 ? this._t("expired_yesterday") : this._t("expired_ago", { n: -s.days });
    if (s.days === 0) return this._t("expires_today");
    if (s.days === 1) return this._t("expires_tomorrow");
    if (s.soon) return this._t("expires_in", { n: s.days });
    return this._t("expires_on", { date: this._formatDate(item.expiry!) });
  }

  private _frozenText(days: number): string {
    const { unit, n } = frozenAge(days);
    return n === 0 ? this._t("frozen_today") : this._t(`frozen_${unit}`, { n });
  }

  private _formatDate(iso: string): string {
    try {
      const [y, m, d] = iso.split("-").map(Number);
      return new Date(y, m - 1, d).toLocaleDateString(this.hass?.locale?.language ?? this.hass?.language, {
        day: "numeric",
        month: "short",
      });
    } catch {
      return iso;
    }
  }

  private _renderRow(item: Item, s: ItemStatus): TemplateResult {
    const tone = s.out || s.expired ? "bad" : s.low || s.soon ? "warn" : "";
    const groupBy = this._config!.group_by ?? "category";
    const scopedTo = this._config!.locations?.length === 1;
    // Facts under the name, most important first. Ones that don't fit drop out whole (see .meta).
    const meta: { text: string; tone?: string }[] = [];
    if (s.out) meta.push({ text: this._t("out_of_stock"), tone: "bad" });
    else if (s.low) meta.push({ text: this._t("low"), tone: "warn" });
    // A date far away is noise in the list (it's in the sheet); it earns a place when sorting by date.
    const expiry = s.expired || s.soon || this._config!.sort === "expiry" ? this._expiryText(s, item) : undefined;
    if (expiry) meta.push({ text: expiry, tone: s.expired ? "bad" : s.soon ? "warn" : undefined });
    // "Frozen 3 months ago" (issue #8): calm text; the colour comes only from the expiry above, once past its time.
    if (s.frozenDays != null && !(expiry && s.byFreezer)) meta.push({ text: this._frozenText(s.frozenDays) });
    if (item.location && groupBy !== "location" && !scopedTo) {
      meta.push({ text: labelFor(this.hass, "loc", item.location) });
    }
    if (!meta.length && s.days != null && !s.out) meta.push({ text: this._expiryText(s, item)! });
    const important = s.out || s.low || s.expired || s.soon;
    const step = stepFor(item.unit);
    const unit = item.unit === "pcs" ? "" : labelFor(this.hass, "unit", item.unit, item.quantity);

    return html`
      <div class=${classMap({ row: true, out: s.out })}>
        <button class="main" @click=${() => this._openEdit(item)} aria-label=${item.name}>
          <span class=${classMap({ ricon: true, [tone]: !!tone })}><ha-icon .icon=${itemIcon(item)}></ha-icon></span>
          <span class="text">
            <span class="rname">${item.name}</span>
            ${meta.length || s.onList
              ? html`<span class=${classMap({ meta: true, important })}>
                  ${s.onList
                    ? html`<ha-icon class="cart" icon="mdi:cart-outline" title=${this._t("on_list")}></ha-icon>`
                    : nothing}
                  ${meta.map(
                    (m, i) =>
                      html`<span class=${classMap({ part: true, [m.tone ?? ""]: !!m.tone })}
                        >${i ? html`<span class="dot">·</span>` : nothing}${m.text}</span
                      >`
                  )}
                </span>`
              : nothing}
          </span>
        </button>
        <div class="stepper">
          <button
            class="step"
            ?disabled=${item.quantity <= 0}
            aria-label=${this._t("decrease", { step: fmtQty(step) })}
            @click=${() => this._adjust(item, -step)}
          >
            <ha-icon icon="mdi:minus"></ha-icon>
          </button>
          <span class="qty"><b>${fmtQty(item.quantity)}</b>${unit ? html`<small>${unit}</small>` : nothing}</span>
          <button class="step" aria-label=${this._t("increase", { step: fmtQty(step) })} @click=${() => this._adjust(item, step)}>
            <ha-icon icon="mdi:plus"></ha-icon>
          </button>
        </div>
      </div>
    `;
  }

  // ---- Dialog ---------------------------------------------------------------

  /**
   * The sheet's fields. With batches the sheet is two forms around the batch rows: "name" above them, and
   * "rest" below, without the quantity and date the rows hold. Otherwise "all": the one form it has always been.
   */
  private _schema(
    snap: Snapshot,
    withBarcodes: boolean,
    withOpened: boolean,
    part: "all" | "name" | "rest" = "all",
    withFrozen = false
  ): Record<string, unknown>[] {
    const items = snap.items;
    const options = (field: "unit" | "category" | "location", builtIn: string[], prefix: "unit" | "cat" | "loc") => {
      const custom = [...new Set(items.map((i) => i[field]).filter((v): v is string => !!v && !builtIn.includes(v)))];
      return [...builtIn, ...custom.sort()].map((value) => {
        const label = toFormValue(this.hass, prefix, value)!;
        return { value: label, label };
      });
    };
    const select = (opts: { value: string; label: string }[]) => ({
      select: { options: opts, custom_value: true, mode: "dropdown" },
    });
    const number = { number: { min: 0, step: "any", mode: "box" } };
    const name = { name: "name", required: true, selector: { text: {} } };
    if (part === "name") return [name];
    const unit = { name: "unit", selector: select(options("unit", snap.units, "unit")) };
    const keeps = { name: "days_after_opening", selector: { number: { min: 1, max: 3650, step: 1, mode: "box" } } };
    // The batch rows hold the quantity and the date, so a grid left with one field is just that field.
    const batched = part === "rest";
    return [
      ...(batched ? [] : [name]),
      batched ? unit : { type: "grid", name: "", schema: [{ name: "quantity", selector: number }, unit] },
      {
        type: "grid",
        name: "",
        schema: [
          { name: "category", selector: select(options("category", snap.categories, "cat")) },
          { name: "location", selector: select(options("location", snap.locations, "loc")) },
        ],
      },
      batched ? keeps : { type: "grid", name: "", schema: [{ name: "expiry", selector: { date: {} } }, keeps] },
      ...(withOpened ? [{ name: "opened_on", selector: { date: {} } }] : []),
      // Home-frozen food (issue #8): only for things in the freezer, or that already have a frozen-on date.
      ...(withFrozen
        ? [
            {
              type: "grid",
              name: "",
              schema: [
                { name: "frozen_on", selector: { date: {} } },
                { name: "freezer_months", selector: { number: { min: 1, max: 60, step: 1, mode: "box" } } },
              ],
            },
          ]
        : []),
      {
        type: "grid",
        name: "",
        schema: [
          { name: "min_quantity", selector: number },
          { name: "restock_quantity", selector: number },
        ],
      },
      ...(snap.settings.shopping_list ? [{ name: "auto_shop", selector: { boolean: {} } }] : []),
      { name: "notes", selector: { text: { multiline: true } } },
      { name: "icon", selector: { icon: {} } },
      // Calm by default: the field appears once an item has a barcode (scanned, or set by an action).
      ...(withBarcodes ? [{ name: "barcodes", selector: { text: {} } }] : []),
    ];
  }

  private async _openAdd(name: string, extra: ItemFields = {}, scan?: ScanNote): Promise<void> {
    const config = this._config!;
    const data: ItemFields = { name, quantity: 1, unit: "pcs", auto_shop: true };
    // Start from what the card is looking at: a freezer card adds to the freezer.
    if (this._filter.kind === "location") data.location = this._filter.value;
    else if (config.locations?.length === 1) data.location = config.locations[0];
    if (this._filter.kind === "category") data.category = this._filter.value;
    else if (config.categories?.length === 1) data.category = config.categories[0];
    // What the product databases said wins over the card's scope only where they say something.
    for (const [key, value] of Object.entries(extra)) if (value != null && value !== "") (data as Record<string, unknown>)[key] = value;
    // Something added to the freezer was frozen today (issue #8); the date can be changed in the sheet.
    if (data.location === "freezer" && !data.frozen_on) data.frozen_on = todayISO();
    await loadHaElements();
    const form = this._toForm(data);
    this._dialog = { mode: "add", data: form, original: {}, armed: false, busy: false, scan, showBarcodes: !!form.barcodes, showOpened: false };
  }

  private async _openEdit(item: Item, scan?: ScanNote): Promise<void> {
    const data: ItemFields = {};
    for (const key of EDITABLE) (data as Record<string, unknown>)[key] = item[key] ?? undefined;
    const form = this._toForm(data);
    // An item with batches opens showing them; a scanned pack is a new row there, waiting for its date.
    const stored = item.batches ?? [];
    const batches: BatchRow[] | undefined = stored.length >= 2 ? stored.map((b) => ({ ...b })) : undefined;
    // A known pack was scanned: it was bought. The sheet asks how much (one pack to start) and its best-before
    // date, and Save adds that to the stock. New packs are sealed, so the old opened date goes.
    if (scan?.amount) {
      if (batches) this._appendRow(batches, scan.amount);
      else {
        form.quantity = scan.amount;
        form.expiry = undefined;
      }
      form.opened_on = undefined;
    }
    await loadHaElements();
    this._dialog = {
      mode: "edit",
      id: item.id,
      data: form,
      original: data,
      batches,
      originalBatches: batches ? stored.map((b) => ({ ...b })) : undefined,
      armed: false,
      busy: false,
      scan,
      restock: !!scan?.amount,
      showBarcodes: !!form.barcodes,
      showOpened: !!form.opened_on,
    };
  }

  private _toForm(data: ItemFields): FormFields {
    return {
      ...data,
      unit: toFormValue(this.hass, "unit", data.unit),
      category: toFormValue(this.hass, "cat", data.category),
      location: toFormValue(this.hass, "loc", data.location),
      barcodes: data.barcodes?.length ? formatBarcodes(data.barcodes, data.barcode_amounts) : undefined,
    };
  }

  private _fromForm(data: FormFields): ItemFields {
    const snap = this._snap!;
    return {
      ...data,
      name: String(data.name ?? "").trim(),
      unit: fromFormValue(this.hass, "unit", data.unit, snap.units) ?? "pcs",
      category: fromFormValue(this.hass, "cat", data.category, snap.categories),
      location: fromFormValue(this.hass, "loc", data.location, snap.locations),
      ...barcodeFields(data.barcodes),
    };
  }

  private _renderDialog(d: DialogState, snap: Snapshot): TemplateResult {
    const item = d.id ? snap.items.find((i) => i.id === d.id) : undefined;
    const s = item ? this._view!.statuses.get(item.id) : undefined;
    const title = d.mode === "add" ? this._t("new_item") : item?.name ?? d.data.name ?? "";
    const icon = d.data.icon || (item ? itemIcon(item) : "mdi:package-variant-plus");
    const image = d.scan?.image;
    const canShop = !!snap.settings.shopping_list && d.mode === "edit" && !!item;
    const expiry = item && s ? this._expiryText(s, item) : undefined;
    // Only for items already saved; a new item has nothing to restock yet.
    const bought = item && s && d.mode === "edit" ? boughtAmount(item, s) : null;
    // "Opened" for a pack in stock that isn't marked open yet; once it is, a pill says since when
    // (unless the date pill already says it).
    // Not while a purchase is being entered: the new packs are sealed, and Save clears the opened date.
    const buying = !!d.restock || d.bought != null;
    const openable = !!item && !!s && d.mode === "edit" && !s.out && !item.opened_on && !buying;
    const openedPill = !!s && s.openedDays != null && !(s.byOpening && (s.expired || s.soon)) && !buying;
    // A plain item's best-before is replaced by the new packs' on Save, so the old date's pill would mislead.
    const datePill = !!s && (s.expired || s.soon) && !!expiry && !(buying && !d.batches && !d.originalBatches);
    // Clearing out the fridge (issue #13): what has gone off goes to 0 in one tap. Not while buying.
    const throwable = item && d.mode === "edit" && !buying ? thrownAway(item, todayISO(), snap.settings.expiring_days) : null;

    return html`
      <dialog class="sp-dialog" aria-label=${title} @close=${this._onDialogClosed} @click=${this._onBackdrop}>
        <div class="surface">
          <div class="d-head">
            <div class="badge">${image ? html`<img src=${image} alt="" referrerpolicy="no-referrer" />` : html`<ha-icon .icon=${icon}></ha-icon>`}</div>
            <div class="d-title">${title}</div>
            <button class="round" aria-label=${this._t("close")} @click=${this._closeDialog}>
              <ha-icon icon="mdi:close"></ha-icon>
            </button>
          </div>
          <div class="d-body">
            ${d.scan ? html`<div class="d-note">${this._scanNote(d.scan, item)}</div>` : nothing}
            ${item && s && (s.out || s.low || s.onList || datePill || openable || openedPill || throwable)
              ? html`<div class="d-status">
                  ${s.out
                    ? html`<span class="pill bad"><ha-icon icon="mdi:alert-circle-outline"></ha-icon>${this._t("out_of_stock")}</span>`
                    : s.low
                      ? html`<span class="pill warn"><ha-icon icon="mdi:alert-circle-outline"></ha-icon>${this._t("low")}</span>`
                      : nothing}
                  ${datePill
                    ? html`<span class=${classMap({ pill: true, bad: s.expired, warn: s.soon })}
                        ><ha-icon icon="mdi:clock-alert-outline"></ha-icon>${expiry}</span
                      >`
                    : nothing}
                  ${s.onList
                    ? html`<span class="pill"><ha-icon icon="mdi:cart-outline"></ha-icon>${this._t("on_list")}</span>`
                    : nothing}
                  ${openedPill
                    ? html`<span class="pill"><ha-icon icon="mdi:package-variant"></ha-icon>${s.openedDays === 0
                        ? this._t("opened_today")
                        : this._t("opened_ago", { n: s.openedDays! })}</span>`
                    : nothing}
                  ${throwable
                    ? html`<button
                        class="bought"
                        aria-label=${this._t("threw_away_aria", { amount: this._amountText(item!, throwable.amount) })}
                        ?disabled=${d.busy}
                        @click=${() => this._onThrewAway(item!)}
                      >
                        <ha-icon icon="mdi:delete-variant"></ha-icon>${this._t("threw_away")}
                        <span class="amount">−${this._amountText(item!, throwable.amount)}</span>
                      </button>`
                    : nothing}
                  ${openable
                    ? html`<button class="bought" aria-label=${this._t("opened_aria")} ?disabled=${d.busy} @click=${() => this._onOpened(item!)}>
                        <ha-icon icon="mdi:package-variant"></ha-icon>${this._t("opened")}
                      </button>`
                    : nothing}
                  ${bought != null && !buying
                    ? html`<button
                        class="bought"
                        aria-label=${this._t("bought_aria", { amount: this._amountText(item, bought) })}
                        ?disabled=${d.busy}
                        @click=${() => this._onBought(item, bought)}
                      >
                        <ha-icon icon="mdi:cart-check"></ha-icon>${this._t("bought")}
                        <span class="amount">+${this._amountText(item, bought)}</span>
                      </button>`
                    : nothing}
                </div>`
              : nothing}
            ${d.batches
              ? html`${this._renderForm(d, snap, "name")}${this._renderBatches(d)}${this._renderForm(d, snap, "rest")}`
              : html`${this._renderForm(d, snap, "all")}${snap.settings.batches && !d.restock ? this._renderAddBatch() : nothing}`}
            ${d.error ? html`<div class="d-error">${d.error}</div>` : nothing}
          </div>
          <div class="d-foot">
            ${d.mode === "edit"
              ? html`<button
                  class=${classMap({ btn: true, danger: true, armed: d.armed })}
                  aria-label=${d.armed ? this._t("delete_confirm") : this._t("delete")}
                  ?disabled=${d.busy}
                  @click=${this._onDelete}
                >
                  <ha-icon icon="mdi:delete-outline"></ha-icon><span class=${d.armed ? "" : "lbl"}>${d.armed ? this._t("delete_confirm") : this._t("delete")}</span>
                </button>`
              : nothing}
            ${canShop
              ? html`<button
                  class="btn"
                  aria-label=${item!.shopping ? this._t("remove_from_list") : this._t("add_to_list")}
                  ?disabled=${d.busy}
                  @click=${() => this._toggleShopping(item!)}
                >
                  <ha-icon .icon=${item!.shopping ? "mdi:cart-remove" : "mdi:cart-plus"}></ha-icon>
                  <span class="lbl">${item!.shopping ? this._t("remove_from_list") : this._t("add_to_list")}</span>
                </button>`
              : nothing}
            <span class="spacer"></span>
            <button class="btn cancel" @click=${this._closeDialog}>${this._t("cancel")}</button>
            <button class="btn filled" ?disabled=${d.busy || !String(d.data.name ?? "").trim()} @click=${this._onSave}>
              ${this._t("save")}
            </button>
          </div>
        </div>
      </dialog>
    `;
  }

  private _renderForm(d: DialogState, snap: Snapshot, part: "all" | "name" | "rest"): TemplateResult {
    // After a scan the quantity field is what was bought, added on Save to what is in stock.
    const item = d.restock && !d.batches && !d.originalBatches ? snap.items.find((i) => i.id === d.id) : undefined;
    return html`<ha-form
      .hass=${this.hass}
      .data=${d.data}
      .schema=${this._schema(snap, d.showBarcodes, d.showOpened, part, part !== "name" && this._inFreezer(d.data, snap))}
      .computeLabel=${(f: { name: string }) => (item && f.name === "quantity" ? this._t("f_bought") : this._t(`f_${f.name}`))}
      .computeHelper=${(f: { name: string }) =>
        item && f.name === "quantity"
          ? this._t("h_bought", { have: this._amountText(item, item.quantity) })
          : ["min_quantity", "restock_quantity", "barcodes", "freezer_months"].includes(f.name)
            ? this._t(`h_${f.name}`)
            : undefined}
      @value-changed=${this._onFormChanged}
    ></ha-form>`;
  }

  /** Whether the sheet is about something in the freezer: its location, or a frozen-on date or freezer time it has. */
  private _inFreezer(data: FormFields, snap: Snapshot): boolean {
    return fromFormValue(this.hass, "loc", data.location, snap.locations) === "freezer" || !!data.frozen_on || !!data.freezer_months;
  }

  private _onFormChanged = (ev: CustomEvent<{ value: FormFields }>) => {
    ev.stopPropagation();
    const d = this._dialog;
    if (!d) return;
    // With batches there are two forms, each holding its part of the item: keep the other's fields.
    const data = d.batches ? { ...d.data, ...ev.detail.value } : { ...ev.detail.value };
    // A new item moved to the freezer was frozen today, unless a date was given (issue #8).
    if (d.mode === "add" && this._snap && !data.frozen_on && this._inFreezer(data, this._snap) && !this._inFreezer(d.data, this._snap)) {
      data.frozen_on = todayISO();
    }
    this._dialog = { ...d, data, armed: false, error: undefined };
  };

  // ---- Batches in the sheet --------------------------------------------------------

  /** A new row for some stock, or its amount onto the last row when there is no room for another batch. */
  private _appendRow(rows: BatchRow[], quantity: number): void {
    if (rows.length < MAX_BATCHES) rows.push({ quantity, expiry: null });
    else rows[rows.length - 1].quantity = Math.round(((rows[rows.length - 1].quantity ?? 0) + quantity) * 1000) / 1000;
  }

  private _unitKey(d: DialogState): string {
    return fromFormValue(this.hass, "unit", d.data.unit, this._snap?.units ?? []) ?? "pcs";
  }

  /** Plain sheet -> batches: what it had becomes the first batch, and a second one waits for its date. */
  private _addBatch = () => {
    const d = this._dialog;
    if (!d || d.busy) return;
    const rows: BatchRow[] = d.batches
      ? d.batches.map((r) => ({ ...r }))
      : [{ quantity: d.data.quantity ?? null, expiry: d.data.expiry || null }];
    if (rows.length < MAX_BATCHES) rows.push({ quantity: stepFor(this._unitKey(d)), expiry: null });
    this._dialog = { ...d, batches: rows };
  };

  private _removeBatch(index: number): void {
    const d = this._dialog;
    if (!d?.batches) return;
    const rows = d.batches.filter((_, i) => i !== index);
    // Down to one batch is a plain item again: its quantity and date go back to the form's fields.
    this._dialog =
      rows.length > 1
        ? { ...d, batches: rows, bought: undefined }
        : { ...d, batches: undefined, bought: undefined, data: { ...d.data, quantity: rows[0].quantity ?? undefined, expiry: rows[0].expiry ?? undefined } };
  }

  private _onBatchChanged(index: number, ev: CustomEvent<{ value: { quantity?: number; expiry?: string } }>): void {
    ev.stopPropagation();
    const d = this._dialog;
    if (!d?.batches) return;
    const { quantity, expiry } = ev.detail.value;
    const rows = d.batches.map((r, i) => (i === index ? { quantity: quantity ?? null, expiry: expiry || null } : r));
    this._dialog = { ...d, batches: rows, error: undefined };
  }

  private _renderBatches(d: DialogState): TemplateResult {
    const rows = d.batches ?? [];
    const unit = this._unitKey(d);
    const total = totalOf(rows.map((r) => ({ quantity: r.quantity ?? 0, expiry: r.expiry })));
    const schema = [
      {
        type: "grid",
        name: "",
        schema: [
          { name: "quantity", selector: { number: { min: 0, step: "any", mode: "box" } } },
          { name: "expiry", selector: { date: {} } },
        ],
      },
    ];
    return html`
      <div class="batches" role="group" aria-label=${this._t("batches")}>
        <div class="batches-head">
          <span class="batches-title">${this._t("batches")}</span>
          <span class="batches-sum">${this._t("batches_summary", { qty: this._amountText({ unit }, total), n: rows.length })}</span>
        </div>
        <div class="batches-help">${this._t("h_batches")}</div>
        ${rows.map(
          (row, i) => html`
            <div class="batch">
              <ha-form
                .hass=${this.hass}
                .data=${{ quantity: row.quantity ?? undefined, expiry: row.expiry ?? undefined }}
                .schema=${schema}
                .computeLabel=${(f: { name: string }) => this._t(`f_${f.name}`)}
                @value-changed=${(ev: CustomEvent<{ value: { quantity?: number; expiry?: string } }>) => this._onBatchChanged(i, ev)}
              ></ha-form>
              <button class="round" title=${this._t("batch_remove")} aria-label=${this._t("batch_remove")} @click=${() => this._removeBatch(i)}>
                <ha-icon icon="mdi:close"></ha-icon>
              </button>
            </div>
          `
        )}
        ${d.bought != null
          ? html`<div class="batches-note">${this._t("batch_bought", { amount: this._amountText({ unit }, d.bought) })}</div>`
          : nothing}
        ${rows.length < MAX_BATCHES ? this._renderAddBatch() : nothing}
      </div>
    `;
  }

  private _renderAddBatch(): TemplateResult {
    return html`<button class="link-btn" aria-label=${this._t("batch_add_aria")} @click=${this._addBatch}>
      <ha-icon icon="mdi:plus"></ha-icon>${this._t("batch_add")}
    </button>`;
  }

  private _onBackdrop = (ev: MouseEvent) => {
    if (ev.target === ev.currentTarget) this._closeDialog();
  };

  private _closeDialog = () => {
    this.renderRoot.querySelector<HTMLDialogElement>("dialog.sp-dialog")?.close();
  };

  private _onDialogClosed = () => {
    this._dialog = undefined;
  };

  private async _call<T>(msg: Record<string, unknown>): Promise<T> {
    return this.hass!.callWS<T>({ ...msg, inventory: this._snap!.entry_id });
  }

  private _onSave = async () => {
    const d = this._dialog;
    if (!d || d.busy) return;
    const data = this._fromForm(d.data);
    this._dialog = { ...d, busy: true, error: undefined };
    // With batches (or an item that had them) the batches are the stock; quantity and expiry are derived from them.
    const batched = !!d.batches || !!d.originalBatches;
    const rows = batched
      ? normBatches(
          d.batches
            ? d.batches.map((r) => ({ quantity: r.quantity ?? 0, expiry: r.expiry }))
            : [{ quantity: Number(data.quantity) || 0, expiry: data.expiry || null }]
        )
      : [];
    const item = d.id ? this._snap?.items.find((i) => i.id === d.id) : undefined;
    try {
      if (d.mode === "add") {
        const { quantity, expiry, ...others } = data;
        const fields = Object.fromEntries(
          Object.entries(batched ? others : data).filter(([, v]) => v !== undefined && v !== null && v !== "")
        );
        // A list of batches carries the total; with none of them left the item starts empty.
        if (batched) fields[rows.length ? "batches" : "quantity"] = rows.length ? rows : 0;
        await this._call({ type: `${WS}/item/add`, item: fields });
        this._query = "";
      } else {
        const { barcodes, barcode_amounts, ...rest } = data;
        const was = normBatches(batchesOf({ quantity: d.original.quantity ?? 0, expiry: d.original.expiry ?? null, batches: d.originalBatches }));
        // After a scan: what was bought, added to what is in stock now (the form's best-before is the new packs').
        let restocked = 0;
        if (d.restock && item) {
          restocked = batched ? totalOf(rows) - totalOf(was) : Math.max(0, Number(rest.quantity) || 0);
          if (!batched) rest.quantity = Math.round((item.quantity + restocked) * 1000) / 1000;
        }
        const changes = diffFields<Record<string, unknown>>({ ...d.original, barcodes: undefined, barcode_amounts: undefined }, rest) as ItemFields;
        if (formatBarcodes(barcodes, barcode_amounts) !== formatBarcodes(d.original.barcodes, d.original.barcode_amounts)) {
          changes.barcodes = barcodes;
          changes.barcode_amounts = barcode_amounts;
        }
        if (batched) {
          delete changes.quantity;
          delete changes.expiry;
          if (JSON.stringify(rows) !== JSON.stringify(was)) changes.batches = rows;
        }
        if (Object.keys(changes).length) {
          await this._call({ type: `${WS}/item/update`, item_id: d.id, changes });
        }
        if (d.bought != null && item) await this._finishBought(item, d.bought);
        else if (restocked > 0 && item) await this._finishBought(item, Math.round(restocked * 1000) / 1000);
      }
      this._closeDialog();
    } catch (err) {
      if (this._dialog) this._dialog = { ...this._dialog, busy: false, error: errorMessage(err) };
    }
  };

  private _onDelete = async () => {
    const d = this._dialog;
    if (!d?.id || d.busy) return;
    if (!d.armed) {
      this._dialog = { ...d, armed: true };
      return;
    }
    this._dialog = { ...d, busy: true };
    try {
      await this._call({ type: `${WS}/item/remove`, item_id: d.id });
      this._closeDialog();
    } catch (err) {
      if (this._dialog) this._dialog = { ...this._dialog, busy: false, armed: false, error: errorMessage(err) };
    }
  };

  private async _toggleShopping(item: Item): Promise<void> {
    const d = this._dialog;
    if (!d) return;
    this._dialog = { ...d, busy: true };
    try {
      await this._call({ type: `${WS}/item/shop`, item_id: item.id, on: !item.shopping });
      if (this._dialog) this._dialog = { ...this._dialog, busy: false };
    } catch (err) {
      if (this._dialog) this._dialog = { ...this._dialog, busy: false, error: errorMessage(err) };
    }
  }

  /** "+9 rolls", "+2" for pieces, as the rows show quantities. */
  private _amountText(item: Pick<Item, "unit">, amount: number): string {
    const unit = item.unit === "pcs" ? "" : labelFor(this.hass, "unit", item.unit, amount);
    return unit ? `${fmtQty(amount)} ${unit}` : fmtQty(amount);
  }

  /**
   * Bought without ticking the list (on the way home): add the amount in one go. The integration then
   * clears the entry it added; an entry put on the list by hand from this sheet is removed here too,
   * so "bought" never leaves the item on the list. New packs are sealed and don't share the old
   * best-before date, so the opened date and the best-before date are cleared with it.
   */
  private async _onBought(item: Item, amount: number): Promise<void> {
    const d = this._dialog;
    if (!d || d.busy) return;
    if (d.batches) {
      // Bought stock has its own date: add a row for it and let Save send it, instead of guessing a batch.
      // The other batches keep their dates (that stock is still there); the opened date goes on Save.
      const rows = d.batches.map((r) => ({ ...r }));
      this._appendRow(rows, amount);
      this._dialog = { ...d, batches: rows, bought: amount, data: { ...d.data, opened_on: undefined }, showOpened: false, error: undefined };
      return;
    }
    this._dialog = { ...d, busy: true, error: undefined };
    try {
      const quantity = Math.round((item.quantity + amount) * 1000) / 1000;
      await this._call({ type: `${WS}/item/update`, item_id: item.id, changes: { quantity, opened_on: null, expiry: null } });
      await this._finishBought(item, amount);
      this._closeDialog();
    } catch (err) {
      if (this._dialog) this._dialog = { ...this._dialog, busy: false, error: errorMessage(err) };
    }
  }

  /** After the stock is in: an entry put on the list by hand goes, and a toast says what was added. */
  private async _finishBought(item: Item, amount: number): Promise<void> {
    if (item.shopping && !item.shopping.auto) {
      await this._call({ type: `${WS}/item/shop`, item_id: item.id, on: false });
    }
    toast(this, this._t("restocked", { name: item.name, amount: this._amountText(item, amount) }));
  }

  /** Threw it away (issue #13): what has gone off goes, in one tap; the shopping list follows its normal rules. */
  private async _onThrewAway(item: Item): Promise<void> {
    const d = this._dialog;
    const snap = this._snap;
    if (!d || d.busy || !snap) return;
    const result = thrownAway(item, todayISO(), snap.settings.expiring_days);
    if (!result) return;
    this._dialog = { ...d, busy: true, error: undefined };
    try {
      await this._call({ type: `${WS}/item/update`, item_id: item.id, changes: result.changes });
      if (result.clearDate) await this._call({ type: `${WS}/item/update`, item_id: item.id, changes: { expiry: null } });
      toast(this, this._t("threw_away_toast", { name: item.name, amount: this._amountText(item, result.amount) }));
      this._closeDialog();
    } catch (err) {
      if (this._dialog) this._dialog = { ...this._dialog, busy: false, error: errorMessage(err) };
    }
  }

  /** Opened a pack: today becomes its opened-on date, one tap, like Bought. */
  private async _onOpened(item: Item): Promise<void> {
    const d = this._dialog;
    if (!d || d.busy) return;
    this._dialog = { ...d, busy: true, error: undefined };
    try {
      await this._call({ type: `${WS}/item/update`, item_id: item.id, changes: { opened_on: todayISO() } });
      toast(this, this._t("opened_toast", { name: item.name }));
      this._closeDialog();
    } catch (err) {
      if (this._dialog) this._dialog = { ...this._dialog, busy: false, error: errorMessage(err) };
    }
  }

  // ---- Scanning -------------------------------------------------------------

  // ---- A known pack scanned: the short restock sheet ----------------------------------------------

  /**
   * A scanned pack of something we already have was bought. Ask only how much and its best-before date, and add
   * it as stock (a batch of its own when it has a date). One pack's worth to start: the barcode's own amount
   * (issue #17), else the item's buy amount (a 9-pack of rolls, a 400 g block), else one step of its unit.
   */
  private async _openRestock(item: Item, code: string, stored?: number | null): Promise<void> {
    await loadHaElements();
    this._restock = {
      itemId: item.id,
      code,
      stored: stored ?? undefined,
      amount: stored || item.restock_quantity || stepFor(item.unit),
      expiry: undefined,
      remember: !!stored,
      busy: false,
    };
  }

  private _renderRestock(r: RestockState, snap: Snapshot): TemplateResult {
    const item = snap.items.find((i) => i.id === r.itemId);
    if (!item) return html``;
    const unit = item.unit === "pcs" ? undefined : labelFor(this.hass, "unit", item.unit, r.amount ?? 2);
    const schema = [
      {
        type: "grid",
        name: "",
        schema: [
          { name: "amount", required: true, selector: { number: { min: 0, step: "any", mode: "box", ...(unit ? { unit_of_measurement: unit } : {}) } } },
          { name: "expiry", selector: { date: {} } },
        ],
      },
      { name: "remember", selector: { boolean: {} } },
    ];
    const amountText = r.amount ? this._amountText(item, r.amount) : "";
    const label = (f: { name: string }) =>
      f.name === "amount"
        ? this._t("f_bought")
        : f.name === "expiry"
          ? this._t("f_expiry")
          : this._t("restock_remember", { amount: amountText });
    const helper = (f: { name: string }) =>
      f.name === "amount" ? this._t("h_bought", { have: this._amountText(item, item.quantity) }) : f.name === "remember" ? r.code : undefined;
    const valid = !!r.amount && r.amount > 0;
    return html`
      <dialog class="sp-dialog restock" aria-label=${item.name} @close=${this._onRestockClosed} @click=${this._onBackdrop}>
        <div class="surface">
          <div class="d-head">
            <div class="badge"><ha-icon .icon=${itemIcon(item)}></ha-icon></div>
            <div class="d-title">${item.name}</div>
            <button class="round" aria-label=${this._t("close")} @click=${this._closeDialog}>
              <ha-icon icon="mdi:close"></ha-icon>
            </button>
          </div>
          <div class="d-body">
            <div class="d-note">${this._t("restock_note")}</div>
            <ha-form
              .hass=${this.hass}
              .data=${{ amount: r.amount, expiry: r.expiry, remember: r.remember }}
              .schema=${schema}
              .computeLabel=${label}
              .computeHelper=${helper}
              @value-changed=${this._onRestockChanged}
            ></ha-form>
            ${r.error ? html`<div class="d-error">${r.error}</div>` : nothing}
          </div>
          <div class="d-foot">
            <button class="btn" aria-label=${this._t("restock_edit")} ?disabled=${r.busy} @click=${() => this._restockToSheet(item)}>
              <ha-icon icon="mdi:pencil-outline"></ha-icon><span class="lbl">${this._t("restock_edit")}</span>
            </button>
            <span class="spacer"></span>
            <button class="btn cancel" @click=${this._closeDialog}>${this._t("cancel")}</button>
            <button class="btn filled" ?disabled=${r.busy || !valid} @click=${() => this._onRestockSave(item)}>
              ${this._t("restock_add")}
            </button>
          </div>
        </div>
      </dialog>
    `;
  }

  private _onRestockChanged = (ev: CustomEvent<{ value: { amount?: number; expiry?: string; remember?: boolean } }>) => {
    ev.stopPropagation();
    const r = this._restock;
    if (!r) return;
    const v = ev.detail.value;
    const amount = v.amount == null || (v.amount as unknown) === "" ? undefined : Number(v.amount);
    this._restock = { ...r, amount, expiry: v.expiry || undefined, remember: !!v.remember, error: undefined };
  };

  private _onRestockClosed = () => {
    this._restock = undefined;
  };

  /** The full item sheet instead, as before 1.7.0: the scanned amount waits in its quantity field (or a new batch row). */
  private async _restockToSheet(item: Item): Promise<void> {
    const r = this._restock;
    if (!r) return;
    this._restock = undefined;
    await this._openEdit(item, { code: r.code, outcome: "item", amount: r.amount || item.restock_quantity || stepFor(item.unit) });
  }

  private async _onRestockSave(item: Item): Promise<void> {
    const r = this._restock;
    if (!r || r.busy || !r.amount || r.amount <= 0) return;
    const amount = Math.round(r.amount * 1000) / 1000;
    this._restock = { ...r, busy: true, error: undefined };
    try {
      // Remember what this barcode adds, so the next scan of it starts there (issue #17).
      if (r.remember && amount !== r.stored) {
        await this._call({
          type: `${WS}/item/update`,
          item_id: item.id,
          changes: { barcode_amounts: { ...(item.barcode_amounts ?? {}), [r.code]: amount } },
        });
      }
      // With a date it joins or starts the batch for that date; without one it tops up the stock.
      await this._call({ type: `${WS}/item/adjust`, item_id: item.id, amount, ...(r.expiry ? { expiry: r.expiry } : {}) });
      // Back from nothing into the freezer: the new bag was frozen today (topping up keeps the oldest bag's date).
      if (item.quantity <= 0 && item.location === "freezer") {
        await this._call({ type: `${WS}/item/update`, item_id: item.id, changes: { frozen_on: todayISO() } });
      }
      await this._finishBought(item, amount);
      this._closeDialog();
    } catch (err) {
      if (this._restock) this._restock = { ...this._restock, busy: false, error: errorMessage(err) };
    }
  }

  private _scanNote(scan: ScanNote, item?: Item): string {
    if (scan.outcome === "item" && item) return this._t("scan_known", { have: this._amountText(item, item.quantity) });
    if (scan.outcome === "product") return this._t("scan_found", { source: SOURCES[scan.source ?? ""] ?? scan.source ?? "" });
    if (scan.outcome === "offline") return this._t("scan_offline");
    return this._t("scan_not_found");
  }

  private _renderScan(scan: ScanState): TemplateResult {
    const title = this._t("scan");
    return html`
      <dialog class="sp-dialog" aria-label=${title} @close=${this._onScanClosed} @click=${this._onBackdrop}>
        <div class="surface">
          <div class="d-head">
            <div class="badge"><ha-icon icon="mdi:barcode-scan"></ha-icon></div>
            <div class="d-title">${title}</div>
            <button class="round" aria-label=${this._t("close")} @click=${this._closeDialog}>
              <ha-icon icon="mdi:close"></ha-icon>
            </button>
          </div>
          <div class="d-body">
            ${scan.manualOnly
              ? html`<p class="scan-hint">${this._t("scan_type_only")}</p>`
              : html`<div class="scan-view">
              <video playsinline muted autoplay></video>
              ${scan.phase === "camera" ? html`<div class="guide"></div>` : nothing}
              ${scan.phase === "looking"
                ? html`<div class="state"><ha-icon icon="mdi:barcode"></ha-icon>${this._t("scan_looking")}</div>`
                : scan.phase === "error"
                  ? html`<div class="state">${scan.error}</div>`
                  : nothing}
            </div>
            <p class="scan-hint">${this._t("scan_hint")}</p>`}
            <form class="scan-manual" @submit=${this._onManualScan}>
              <input
                inputmode="numeric"
                autocomplete="off"
                enterkeyhint="search"
                placeholder=${this._t("scan_manual")}
                aria-label=${this._t("scan_manual")}
                .value=${scan.manual}
                @input=${(ev: Event) =>
                  this._scan && (this._scan = { ...this._scan, manual: (ev.target as HTMLInputElement).value, manualError: undefined })}
              />
              <button class="btn" type="submit" ?disabled=${scan.phase === "looking" || !scan.manual.trim()}>${this._t("scan_find")}</button>
            </form>
            ${scan.manualError ? html`<div class="d-error">${scan.manualError}</div>` : nothing}
          </div>
        </div>
      </dialog>
    `;
  }

  /**
   * Open the companion app's scanner. The app answers with a bar_code/scan_result or bar_code/aborted
   * command; the card listens by chaining onto the frontend's command handler for as long as the scan is
   * open, and passes every command on, so nothing else the app sends is lost.
   */
  private _openNativeScan(bus: ExternalBus): void {
    const previous = bus._commandHandler;
    const restore = () => {
      if (bus._commandHandler === handler) bus.addCommandHandler(previous);
    };
    const handler = (msg: ExternalCommand): boolean => {
      if (msg.command === "bar_code/scan_result") {
        const code = String(msg.payload?.rawValue ?? "");
        if (!looksLikeBarcode(code)) {
          // A QR code or similar: say so and keep the scanner open, as HA's own scanner does.
          bus.fireMessage({ type: "bar_code/notify", payload: { message: this._t("not_a_barcode") } });
        } else {
          restore();
          bus.fireMessage({ type: "bar_code/close" });
          void this._onScanned(code);
        }
      } else if (msg.command === "bar_code/aborted") {
        restore();
        // "Type the numbers" in the app's scanner: our sheet with the field (its camera stays off on http).
        if (msg.payload?.reason === "alternative_options") void this._openScan(true);
      }
      return previous ? previous(msg) : true;
    };
    bus.addCommandHandler(handler);
    bus.fireMessage({
      type: "bar_code/scan",
      payload: { title: this._t("scan"), description: this._t("scan_hint"), alternative_option_label: this._t("scan_manual") },
    });
  }

  private _onScanButton = () => {
    const bus = nativeScanner(this.hass);
    if (bus) this._openNativeScan(bus);
    else void this._openScan();
  };

  private _openScan = async (manualOnly = false) => {
    this._scan = { phase: "camera", manual: "" };
    if (manualOnly || !canScan()) {
      this._scan = { phase: "error", manual: "", manualOnly: true };
      return;
    }
    await this.updateComplete;
    const video = this.renderRoot.querySelector<HTMLVideoElement>(".scan-view video");
    if (!video) return;
    try {
      const Detector = (window as unknown as { BarcodeDetector: BarcodeDetectorClass }).BarcodeDetector;
      const supported = await Detector.getSupportedFormats();
      const formats = PRODUCT_FORMATS.filter((f) => supported.includes(f));
      const detector = new Detector({ formats: formats.length ? formats : PRODUCT_FORMATS });
      this._stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: "environment" } }, audio: false });
      if (!this._scan) return this._stopCamera(); // closed while asking for the camera
      video.srcObject = this._stream;
      await video.play();
      const tick = async () => {
        if (!this._scan || this._scan.phase !== "camera") return;
        try {
          const found = (await detector.detect(video)).find((b) => looksLikeBarcode(b.rawValue));
          if (found) return void this._onScanned(found.rawValue);
        } catch {
          /* a frame that couldn't be read: try the next one */
        }
        this._scanTimer = window.setTimeout(tick, 200);
      };
      void tick();
    } catch (err) {
      this._stopCamera();
      const denied = err instanceof DOMException && (err.name === "NotAllowedError" || err.name === "SecurityError");
      if (this._scan) {
        this._scan = {
          ...this._scan,
          phase: "error",
          error: denied ? this._t("scan_denied") : this._t("scan_no_camera", { error: errorMessage(err) }),
        };
      }
    }
  };

  private _stopCamera(): void {
    window.clearTimeout(this._scanTimer);
    this._stream?.getTracks().forEach((t) => t.stop());
    this._stream = undefined;
  }

  private _onScanClosed = () => {
    this._stopCamera();
    this._scan = undefined;
  };

  private _onManualScan = (ev: Event) => {
    ev.preventDefault();
    const code = this._scan?.manual.trim() ?? "";
    if (!looksLikeBarcode(code)) {
      if (this._scan) this._scan = { ...this._scan, manualError: this._t("not_a_barcode") };
      return;
    }
    void this._onScanned(code);
  };

  /** A barcode from the camera, the typed field or a handheld scanner: open the right sheet for it. */
  private async _onScanned(code: string): Promise<void> {
    const snap = this._snap;
    if (!snap) return;
    this._stopCamera();
    navigator.vibrate?.(30);
    if (this._scan) this._scan = { ...this._scan, phase: "looking" };
    let result: LookupResult;
    try {
      result = await this._call<LookupResult>({ type: `${WS}/item/lookup`, barcode: code });
    } catch (err) {
      if (this._scan) this._scan = { ...this._scan, phase: "error", error: errorMessage(err) };
      else toast(this, this._t("failed", { error: errorMessage(err) }));
      return;
    }
    // Swap the scanner for the item sheet.
    this._scan = undefined;
    const item = result.item_id ? this._snap?.items.find((i) => i.id === result.item_id) : undefined;
    if (item) {
      await this._openRestock(item, result.barcode, result.amount ?? item.barcode_amounts?.[result.barcode]);
      return;
    }
    const product = result.product;
    await this._openAdd(
      product?.name ?? "",
      { barcodes: [result.barcode], category: product?.category ?? undefined, notes: product?.notes ?? undefined },
      {
        code: result.barcode,
        outcome: product ? "product" : result.error ? "offline" : "none",
        source: result.source,
        image: product?.image,
      }
    );
  }

  // ---- Quantity -------------------------------------------------------------

  private async _adjust(item: Item, delta: number): Promise<void> {
    const snap = this._snap;
    if (!snap) return;
    // Show the new count straight away; the integration's update follows. It stores the same: the first-expiring
    // batch is used first, + joins the latest, and using up the open pack drops its Opened date.
    const next = adjusted(item, delta);
    if (next.quantity === item.quantity) return;
    this._snap = { ...snap, items: snap.items.map((i) => (i.id === item.id ? next : i)) };
    try {
      await this._call({ type: `${WS}/item/adjust`, item_id: item.id, amount: next.quantity - item.quantity });
    } catch (err) {
      toast(this, this._t("failed", { error: errorMessage(err) }));
    }
  }
}

if (!window.customCards?.some((c) => c.type === "stock-pulse-card")) {
  window.customCards = window.customCards || [];
  window.customCards.push({
    type: "stock-pulse-card",
    name: "Stock Pulse Card",
    description: "What you have at home, what is running low, and a shopping list that fills itself.",
    preview: true,
    documentationURL: "https://github.com/zacharatos/stock-pulse-integration",
  });
  defineElement("stock-pulse-card", StockPulseCard).then(() =>
    // eslint-disable-next-line no-console
    console.info(
      `%c STOCK-PULSE-CARD %c ${VERSION} `,
      "color:white;background:#555;font-weight:600;border-radius:4px 0 0 4px;padding:2px 4px",
      "color:white;background:var(--primary-color,#03a9f4);border-radius:0 4px 4px 0;padding:2px 4px"
    )
  );
}
