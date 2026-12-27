// @ts-nocheck -- lenient migration baseline (checkJs). Ratchet target: remove this line and add JSDoc types, one file per PR. See memory step2-gnp-port-scope.
import "./styles/overlays.css";
import { startErrorPresentation } from "./components/error-notice.js";
import { mountConnectionBanner } from "./components/connection-banner.js";
startErrorPresentation();
mountConnectionBanner();
/*
  Bootstrap: register the icon library, load styles + Web Awesome components,
  register our own components, mount the app.

  Web Awesome is adopted in HYBRID fashion: WA supplies form controls, icons,
  badges, callouts and spinners; buttons are native `<button>` + `.btn-*` classes
  (ADR 0011); we keep our own shell and bottom nav.
  APIs were pulled from the shipped agent skill in node_modules (never guessed).

  CDN-free note: wa-icon loads from the Font Awesome CDN by default. We self-host a
  small icon set in /public/icons and register it as the `default` library below, so
  every <wa-icon> resolves locally — no kit fetch (the ka-*.fontawesome.com strings
  left in the WA bundle are its default resolver, never reached once we override it).
  WA's built-in "system" icon library (40 kB of inlined SVGs for its components'
  own icons) is aliased to the same self-hosted set in vite.config.js — see
  src/lib/wa-system-icons.js for the rule when adding a WA component.
  The default theme and palette use system fonts and are imported from the installed
  package, so the app remains fully CDN-free at runtime while matching the official
  Web Awesome Figma kit.

  A service worker precaches the built app so it opens offline (deployed dev and
  prod; not the local Vite dev server — see services/service-worker.js and
  vite.config.js). The manifest + icons in
  /public make it installable.
*/
// Error capture installs FIRST — this is the first import in the module graph,
// and the module self-installs its `error` + `unhandledrejection` listeners at
// evaluation time, so exceptions while loading Web Awesome or any later import
// are still captured. No-ops under tests and when `gnp:errors=off`.
import "./services/error-report.js";
// Load photo renewal and its styles only when a screen renders a photo.
// Observe until the first instance; defining the element upgrades all instances.
const photoModules = new Set();
const photoObserver = new MutationObserver(loadArtifactPhotos);
function loadArtifactPhotos() {
  for (const tag of ["artifact-photo", "capture-photo"]) {
    if (photoModules.has(tag) || !document.querySelector(tag)) continue;
    photoModules.add(tag);
    if (tag === "artifact-photo") void import("./components/artifact-photo.js");
    else void import("./components/capture-photo.js");
  }
  if (photoModules.size === 2) photoObserver.disconnect();
}
photoObserver.observe(document.body, { childList: true, subtree: true });
loadArtifactPhotos();

// Hold the browser's install prompt (beforeinstallprompt fires once, early)
// so <install-prompt> can offer it later — see services/install-prompt.js.
import { captureInstallPrompt } from "./services/install-prompt.js";
captureInstallPrompt();

import { registerIconLibrary } from "@awesome.me/webawesome/dist/components/icon/library.js";

// Resolve icons from our self-hosted set. BASE_URL keeps paths correct under a
// GitHub Pages project subpath. The mutator makes each SVG inherit text color.
registerIconLibrary("default", {
  resolver: (name) => `${import.meta.env.BASE_URL}icons/${name}.svg`,
  mutator: (svg) => svg.setAttribute("fill", "currentColor"),
});

// Web Awesome base styles and component behavior utilities. Layout, spacing,
// typography, and pre-upgrade visibility use our own styles. The app uses
// its own .visually-hidden class; keep unused visibility, size, placeholder,
// and wa-cloak utilities out of the main CSS bundle.
import "@awesome.me/webawesome/dist/styles/layers.css";
import "@awesome.me/webawesome/dist/styles/native.css";
import "@awesome.me/webawesome/dist/styles/utilities/scroll-lock.css";
import "@awesome.me/webawesome/dist/styles/utilities/variants.css";
// Match the official Figma kit: Default theme + Default palette. The theme
// stylesheet imports the palette and uses only local/system font stacks.
import "@awesome.me/webawesome/dist/styles/themes/default.css";

// Cherry-picked WA components (tree-shaken — only what we use). Dev-only
// screens live outside the app graph on standalone pages (e.g.
// frontend/dev/guidance-harness.html), so the prod bundle carries only
// production components.
import "@awesome.me/webawesome/dist/components/icon/icon.js";
import "@awesome.me/webawesome/dist/components/textarea/textarea.js";
import "@awesome.me/webawesome/dist/components/spinner/spinner.js";

// Our tokens + layout. Unlayered, so they win over WA's @layer-ed native styles.
import "./styles/tokens.css";
import "./styles/base.css";

// Register custom elements (side-effect imports).
import "./components/theme-toggle.js";
import "./components/today-view.js";
import "./components/ticket-detail-dialog.js";
import "./components/site-switcher.js";
import "./components/location-dialog.js";
import "./components/feedback-dialog.js";
// The session handoff screen shares login styles before site setup loads.
import "./components/site-setup.css";
import "./components/app-toasts.js";
import "./components/app-root.js";

// Checks finished offline wait on the device; send them when the connection
// returns (services/check-submissions.js).
import { startCheckSubmissionRecovery } from "./services/check-submissions.js";
startCheckSubmissionRecovery();

// Page views + app events (services/analytics.js): one `$pageview` per route
// change, beaconed to our own intake and forwarded to PostHog server-side
// with browser/OS/device properties. No vendor SDK ships.
import { currentRoute, onRouteChange } from "./router.js";
import { startPageViewTracking } from "./services/analytics.js";
startPageViewTracking({ currentRoute, onRouteChange });

import { startCareSubmissionRecovery } from "./services/care-submissions.js";
startCareSubmissionRecovery();

import { registerServiceWorker } from "./services/service-worker.js";
registerServiceWorker();

document.addEventListener(
  "toggle",
  async (event) => {
    const details = event.target;
    if (details?.matches?.("details[data-exceptions]") && details.open) {
      const { appliedDetails } = await import(
        "./components/issue-exceptions.js"
      );
      await appliedDetails(details);
    }
  },
  true,
);
