/* custom:powerengine-page-card: a whole page of the new dashboard (a panel view), so that it can use a wide screen. One
   column, in the order top, left, right, until there is room for the left and right cards side by side. Each card keeps
   its `grid_options.columns` (of 12), as it would in a section. */

/* The width is measured rather than asked of CSS (`container-type`), which would trap the pages that slide over this one
   (the menu card's, fixed to the screen) inside the column. */
const PE_PAGE_MID = 700, PE_PAGE_WIDE = 1100;

const PE_PAGE_CSS = `
  :host { display: block; }
  .page { display: flex; flex-direction: column; gap: 8px; padding: 8px 8px 24px; margin: 0 auto; max-width: 520px; }
  .grid { display: grid; grid-template-columns: repeat(12, minmax(0, 1fr)); gap: 8px; align-content: start; min-width: 0; }
  .grid:empty { display: none; }
  .page.mid { max-width: 760px; }
  .page.mid.one { max-width: 1500px; }
  .page.wide.two { display: grid; max-width: 1500px; align-items: start; gap: 8px 16px;
    grid-template-columns: clamp(480px, calc((100vh - 230px) * 0.82), 50%) minmax(0, 780px); justify-content: center; }
  .page.wide.two .top { grid-column: 1 / -1; }
`;

const peWidthClasses = (width) => ({ mid: width >= PE_PAGE_MID, wide: width >= PE_PAGE_WIDE });

/* A section never draws a tile narrower than half (its least width, unless it is upright), whatever it asks for: narrower,
   its name and state are cut to a letter or two. */
const peSpan = (config) => {
  const c = config && config.grid_options && config.grid_options.columns;
  const least = config && config.type === "tile" && !config.vertical ? 6 : 1;
  return c === undefined || c === "full" ? 12 : Math.max(least, Math.min(12, Number(c) || 12));
};

class PowerEnginePageCard extends (typeof HTMLElement !== "undefined" ? HTMLElement : class {}) {
  setConfig(config) {
    if (!config || !Array.isArray(config.left)) throw new Error("left is needed");
    this._config = config;
    this._children = [];
    if (!this.shadowRoot) this.attachShadow({ mode: "open" });
    this.shadowRoot.innerHTML = `<style>${PE_PAGE_CSS}</style><div class="page"><div class="grid top"></div><div class="grid left"></div><div class="grid right"></div></div>`;
    this.shadowRoot.querySelector(".page").classList.add((config.right || []).length ? "two" : "one");
    this._fit();
    this._build();
  }

  connectedCallback() {
    if (typeof ResizeObserver === "undefined") return;
    this._ro = new ResizeObserver(() => this._fit());
    this._ro.observe(this);
  }

  disconnectedCallback() { if (this._ro) this._ro.disconnect(); }

  _fit() {
    const page = this.shadowRoot && this.shadowRoot.querySelector(".page");
    if (!page) return;
    for (const [name, on] of Object.entries(peWidthClasses(this.clientWidth))) page.classList.toggle(name, on);
  }

  async _build() {
    const config = this._config;
    for (const part of ["top", "left", "right"]) {
      const box = this.shadowRoot.querySelector(`.${part}`);
      // the places are made first, so that cards arriving in any order stay in theirs
      const slots = (config[part] || []).map((card) => {
        const slot = document.createElement("div");
        slot.style.cssText = `grid-column: span ${peSpan(card)}; min-width: 0`;
        box.appendChild(slot);
        return [slot, card];
      });
      for (const [slot, card] of slots) {
        const el = await peCreateCard(card, this._hass);
        if (this._config !== config) return;
        if (this._hass) el.hass = this._hass;
        this._children.push(el);
        // a card its own rules hide takes no room
        el.addEventListener("card-visibility-changed", () => { slot.style.display = el.hidden ? "none" : ""; });
        slot.appendChild(el);
        slot.style.display = el.hidden ? "none" : "";
      }
    }
  }

  set hass(hass) {
    this._hass = hass;
    (this._children || []).forEach((c) => { c.hass = hass; });
  }

  getCardSize() { return 20; }
}

if (typeof module !== "undefined" && module.exports) module.exports = { peSpan, peWidthClasses };

if (typeof customElements !== "undefined" && !customElements.get("powerengine-page-card")) {
  customElements.define("powerengine-page-card", PowerEnginePageCard);
}
