/* custom:powerengine-menu-card: a list of rows; each opens a page that slides in from the right and holds ordinary
 * dashboard cards. The back arrow and the phone's back gesture close it. Used by the new dashboard (pe_core/newdash.py).
 *   rows: [{name, icon, cards: [card configs]}]   title: optional heading above the list */

const MENU_CSS = `
  :host { display: block; }
  h3 { margin: 6px 4px 8px; font-size: 13px; font-weight: 600; color: var(--secondary-text-color); }
  ha-card { overflow: hidden; }
  button.row { display: flex; align-items: center; gap: 14px; width: 100%; min-height: 56px; padding: 8px 16px; border: 0;
    border-top: 1px solid var(--divider-color); background: none; color: var(--primary-text-color); font: inherit; font-size: 15px;
    text-align: left; cursor: pointer; }
  button.row:first-child { border-top: 0; }
  button.row span { flex: 1; }
  button.row ha-icon { color: var(--secondary-text-color); }
  /* a sheet over the page that lets the theme show: its background image where it has one, else the page behind, frosted */
  .page { position: fixed; inset: 0; z-index: 6; display: flex; flex-direction: column; color: var(--primary-text-color);
    background: var(--lovelace-background, color-mix(in srgb, var(--primary-background-color) 78%, transparent));
    -webkit-backdrop-filter: blur(22px) saturate(1.2); backdrop-filter: blur(22px) saturate(1.2); }
  .page.in { animation: pe-in .22s ease-out; }
  .page.out { animation: pe-in .18s ease-in reverse forwards; }
  @keyframes pe-in { from { transform: translateX(100%); } to { transform: none; } }
  @media (prefers-reduced-motion: reduce) { .page.in, .page.out { animation: none; } }
  .bar { display: flex; align-items: center; gap: 8px; padding: calc(env(safe-area-inset-top, 0px) + 6px) 8px 6px;
    background: color-mix(in srgb, var(--primary-background-color) 35%, transparent); border-bottom: 1px solid var(--divider-color); }
  .bar button { width: 44px; height: 44px; border: 0; background: none; color: inherit; cursor: pointer; }
  .bar b { font-size: 18px; font-weight: 500; }
  .body { flex: 1; overflow-y: auto; overscroll-behavior: contain; padding: 12px 12px calc(env(safe-area-inset-bottom, 0px) + 24px); }
  .body .in-col { display: flex; flex-direction: column; gap: 12px; max-width: 1100px; margin: 0 auto; }
`;

/** A card as the dashboard would make it (with its `visibility` rules where Home Assistant's own wrapper exists). */
async function peCreateCard(config, hass) {
  if (customElements.get("hui-card")) {
    const el = document.createElement("hui-card");
    el.hass = hass;
    el.config = config;
    if (el.load) el.load();
    return el;
  }
  const helpers = await window.loadCardHelpers();
  const el = helpers.createCardElement(config);
  el.hass = hass;
  return el;
}

class PowerEngineMenuCard extends (typeof HTMLElement !== "undefined" ? HTMLElement : class {}) {
  setConfig(config) {
    if (!config || !Array.isArray(config.rows)) throw new Error("rows is needed");
    this._config = config;
    this._children = [];
    if (!this.shadowRoot) this.attachShadow({ mode: "open" });
    const root = this.shadowRoot;
    root.textContent = "";
    const style = document.createElement("style");
    style.textContent = MENU_CSS;
    root.appendChild(style);
    if (config.title) {
      const h = document.createElement("h3");
      h.textContent = config.title;
      root.appendChild(h);
    }
    const card = document.createElement("ha-card");
    config.rows.forEach((row) => {
      const b = document.createElement("button");
      b.className = "row";
      const icon = document.createElement("ha-icon");
      icon.setAttribute("icon", row.icon || "mdi:chevron-right");
      const name = document.createElement("span");
      name.textContent = row.name;
      const chev = document.createElement("ha-icon");
      chev.setAttribute("icon", "mdi:chevron-right");
      b.append(icon, name, chev);
      b.addEventListener("click", () => this.open(row));
      card.appendChild(b);
    });
    root.appendChild(card);
  }

  set hass(hass) {
    this._hass = hass;
    (this._children || []).forEach((c) => { c.hass = hass; });
  }

  getCardSize() { return (this._config && this._config.rows.length) || 1; }

  async open(row) {
    if (this._page) return;
    const id = `pe${(PowerEngineMenuCard.opened = (PowerEngineMenuCard.opened || 0) + 1)}`;
    const page = document.createElement("div");
    page.className = "page in";
    page.addEventListener("animationend", () => page.classList.remove("in"), { once: true });   // no transform left behind
    const bar = document.createElement("div");
    bar.className = "bar";
    const back = document.createElement("button");
    back.setAttribute("aria-label", "Back");
    const arrow = document.createElement("ha-icon");
    arrow.setAttribute("icon", "mdi:arrow-left");
    back.appendChild(arrow);
    const title = document.createElement("b");
    title.textContent = row.name;
    bar.append(back, title);
    const body = document.createElement("div");
    body.className = "body";
    const col = document.createElement("div");
    col.className = "in-col";
    body.appendChild(col);
    page.append(bar, body);
    this.shadowRoot.appendChild(page);
    this._page = page;
    history.pushState({ ...(history.state || {}), peSub: id }, "");
    this._pop = () => {
      if (history.state && history.state.peSub === id) return;     // something opened over this page (a dialog) has closed
      if (this._unsaved() && !window.confirm("Leave without saving your changes?")) { history.pushState({ ...(history.state || {}), peSub: id }, ""); return; }
      this.close();
    };
    window.addEventListener("popstate", this._pop);
    back.addEventListener("click", () => history.back());
    for (const config of row.cards) {
      const el = await peCreateCard(config, this._hass);
      if (this._page !== page) return;
      this._children.push(el);
      col.appendChild(el);
    }
  }

  /** Has a card on the open page got changes that leaving would lose? */
  _unsaved() {
    return (this._children || []).some((c) => [c, c._element, c.firstElementChild].some((x) => x && x.peUnsaved));
  }

  close() {
    const page = this._page;
    if (!page) return;
    this._page = null;
    window.removeEventListener("popstate", this._pop);
    this._children = [];
    page.classList.add("out");
    setTimeout(() => page.remove(), 190);
  }

  disconnectedCallback() {
    if (this._page) { this._page.remove(); this._page = null; this._children = []; }
    window.removeEventListener("popstate", this._pop);
  }
}

if (typeof customElements !== "undefined" && !customElements.get("powerengine-menu-card")) {
  customElements.define("powerengine-menu-card", PowerEngineMenuCard);
}
