import { t } from "../../frontend/src/i18n/i18n.js";
import { escapeHtml } from "./dom.js";

/** @param {string} nav */
export function sectionStrip(nav) {
  /** @param {"previous"|"next"} direction */
  const arrow = (direction) =>
    `<button type="button" class="btn-icon" data-scroll="${direction}" aria-label="${escapeHtml(t(`admin.nav.${direction}Sections`))}" hidden><wa-icon aria-hidden="true" name="chevron-${direction === "previous" ? "left" : "right"}"></wa-icon></button>`;
  return `<section-strip>${arrow("previous")}${nav}${arrow("next")}</section-strip>`;
}

class SectionStrip extends HTMLElement {
  connectedCallback() {
    const nav = this.querySelector("nav");
    const prev = this.querySelector('button[data-scroll="previous"]');
    const next = this.querySelector('button[data-scroll="next"]');
    if (!nav || !prev || !next) return;
    const update = () => {
      prev.toggleAttribute("disabled", nav.scrollLeft < 1);
      next.toggleAttribute(
        "disabled",
        nav.scrollLeft + nav.clientWidth >= nav.scrollWidth - 1,
      );
    };
    /** @param {Element} link */
    const reveal = (link) => {
      const a = link.getBoundingClientRect();
      const b = nav.getBoundingClientRect();
      if (a.left < b.left) nav.scrollLeft += a.left - b.left;
      else if (a.right > b.right) nav.scrollLeft += a.right - b.right;
      update();
    };
    const layout = () => {
      prev.toggleAttribute("hidden", true);
      next.toggleAttribute("hidden", true);
      const fits = nav.scrollWidth <= nav.clientWidth + 1;
      prev.toggleAttribute("hidden", fits);
      next.toggleAttribute("hidden", fits);
      const current =
        nav.querySelector("a:focus") ??
        nav.querySelector("[aria-current=page]");
      if (current) reveal(current);
      update();
    };
    const { signal } = (this.controller = new AbortController());
    nav.addEventListener("scroll", update, { signal });
    nav.addEventListener(
      "focusin",
      (e) => {
        if (e.target instanceof Element) reveal(e.target);
      },
      { signal },
    );
    for (const button of [prev, next])
      button.addEventListener(
        "click",
        () => {
          const links = [...nav.querySelectorAll("a")];
          const box = nav.getBoundingClientRect();
          const link =
            button === next
              ? links.find(
                  (a) => a.getBoundingClientRect().right > box.right + 0.5,
                )
              : links
                  .reverse()
                  .find((a) => a.getBoundingClientRect().left < box.left - 0.5);
          if (link) reveal(link);
        },
        { signal },
      );
    this.observer = new ResizeObserver(layout);
    this.observer.observe(this);
    for (const link of nav.querySelectorAll("a")) this.observer.observe(link);
    layout();
  }
  disconnectedCallback() {
    this.controller?.abort();
    this.observer?.disconnect();
  }
}
customElements.define("section-strip", SectionStrip);
