// Owner pages (reply inbox, Settings): swap pages in place instead of reloading (docs/BRAND.md, Owner pages).
// Progressive enhancement only: every link and form works the same without this file. Loaded from our own origin
// (CSP script-src 'self'); it never runs inline code or builds HTML, it only moves in the server's own page.
(() => {
  "use strict";
  // Same-origin pages this script may fetch and swap. /account itself stays a real navigation: it can open an inbox
  // session on a GET, which the server allows only for a real navigation.
  const SWAP = /^\/(inbox|account\/(settings|inbox\/|businesses\/))/;
  let busy = false;

  const local = (url) => url.origin === location.origin && SWAP.test(url.pathname);

  async function go(url, init, push) {
    if (busy) return true;
    busy = true;
    document.body.setAttribute("aria-busy", "true");
    try {
      const res = await fetch(url, { credentials: "same-origin", redirect: "follow", ...init });
      const type = res.headers.get("content-type") || "";
      const final = new URL(res.url);
      if (!type.includes("text/html") || final.origin !== location.origin) return false;
      const doc = new DOMParser().parseFromString(await res.text(), "text/html");
      document.title = doc.title;
      document.body.className = doc.body.className;
      document.body.replaceChildren(...doc.body.childNodes);
      const where = final.pathname + final.search;
      if (push) history.pushState(null, "", where);
      else history.replaceState(null, "", where);
      window.scrollTo(0, 0);
      // Move focus to the result so keyboard and screen reader users hear it: the notice, else the heading.
      const target = document.querySelector(".notice, main h1");
      if (target) {
        target.setAttribute("tabindex", "-1");
        target.focus({ preventScroll: true });
      }
      return true;
    } catch {
      return false;
    } finally {
      busy = false;
      document.body.removeAttribute("aria-busy");
    }
  }

  document.addEventListener("click", async (ev) => {
    if (ev.defaultPrevented || ev.button !== 0 || ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
    const a = ev.target instanceof Element ? ev.target.closest("a[href]") : null;
    if (!a || a.target || a.hasAttribute("download")) return;
    const url = new URL(a.href, location.href);
    if (!local(url) || url.hash) return;
    ev.preventDefault();
    if (!(await go(url, {}, true))) location.href = url.href;
  });

  document.addEventListener("submit", async (ev) => {
    const form = ev.target;
    if (!(form instanceof HTMLFormElement) || ev.defaultPrevented) return;
    if (form.dataset.native) return; // a fallback resubmit: let the browser do it
    const url = new URL(form.getAttribute("action") || location.href, location.href);
    if (!local(url)) return;
    // The clicked button's name and value (Approve or Reject) must reach the server. Browsers without ev.submitter
    // (Safari before 15.4) cannot tell which button it was, so they submit natively; FormData's submitter argument is
    // ignored by Safari before 16.4, Chrome before 112 and Firefox before 111, so the button is added by hand.
    const submitter = ev.submitter;
    if (!submitter) return;
    ev.preventDefault();
    const data = new FormData(form);
    if (submitter.name) data.append(submitter.name, submitter.value);
    const get = (form.method || "get").toLowerCase() === "get";
    if (get) url.search = new URLSearchParams(data).toString();
    const init = get ? {} : { method: "POST", body: new URLSearchParams(data) };
    if (submitter) submitter.disabled = true;
    const ok = await go(url, init, true);
    if (!ok && document.contains(form)) {
      if (submitter) submitter.disabled = false;
      form.dataset.native = "1";
      form.requestSubmit(submitter || undefined);
    }
  });

  window.addEventListener("popstate", async () => {
    const url = new URL(location.href);
    if (!local(url) || !(await go(url, {}, false))) location.reload();
  });
})();
