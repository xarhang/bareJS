// Minimal offline stand-in for @scalar/api-reference used by tests/playwright.test.ts.
// Fetches the local OpenAPI JSON declared in #api-reference[data-url] and records its title.
(() => {
  const el = document.getElementById('api-reference');
  if (!el) return;
  const specUrl = el.getAttribute('data-url');
  if (!specUrl) {
    throw new Error('Missing data-url attribute on #api-reference');
  }
  fetch(specUrl)
    .then((res) => {
      if (!res.ok) throw new Error(`OpenAPI spec fetch failed: ${res.status}`);
      return res.json();
    })
    .then((spec) => {
      document.documentElement.dataset.scalarLoaded = spec?.info?.title || 'ok';
    })
    .catch((err) => {
      document.documentElement.dataset.scalarError = String(err);
      setTimeout(() => {
        throw err;
      }, 0);
    });
})();
