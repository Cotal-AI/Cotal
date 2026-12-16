/** The Agent apps panel's parts as index.html lays them out, so a jsdom case renders the panel the window renders. */
export const PANEL = `<main><section id="apps-panel" role="tabpanel">
  <h1 id="apps-title" tabindex="-1">Agent apps</h1>
  <p id="apps-description"></p>
  <div id="app-detail" hidden>
    <button id="app-detail-back" type="button" aria-label="Back to Agent apps">Agent apps</button>
    <div><span id="app-detail-logo"></span><h1 id="app-detail-title" tabindex="-1"></h1></div>
    <div id="app-detail-body"></div>
  </div>
  <div id="apps-actions"><button id="apps-refresh" type="button">Check again</button></div>
  <h2 id="apps-group-heading">Apps on this computer</h2>
  <p id="apps-message" role="status"></p>
  <ul id="app-list"></ul>
  <p id="apps-footer"></p>
</section></main>`;

/** The arguments `renderPanel` takes, read from a document built from {@link PANEL}, in main.ts's order. */
export function panelParts(doc: Document) {
  const el = <T extends HTMLElement = HTMLElement>(id: string) => doc.getElementById(id) as T;
  return {
    list: el("app-list"),
    message: el("apps-message"),
    refresh: el<HTMLButtonElement>("apps-refresh"),
    detail: { root: el("app-detail"), logo: el("app-detail-logo"), title: el("app-detail-title"), body: el("app-detail-body") },
    listParts: ["apps-title", "apps-description", "apps-actions", "apps-group-heading", "app-list", "apps-footer"].map(id => el(id)),
  };
}
