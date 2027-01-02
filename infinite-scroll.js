// Loads a list bit by bit as the person scrolls: one entry first, so that
// something shows quickly, then three at a time whenever less than one screen
// is left below. That is checked on every scroll and after every batch.
//
// list, status: the element holding the entries, and one below it for messages
// loadBatch(after, limit): reads the next entries, adds them to the list and
//   returns their Firestore documents
// t(key): translates a text
function infiniteScroll({ list, status, loadBatch, t, emptyKey, endKey, failureKey }) {
  let last = null;      // last document already shown
  let finished = false;
  let loading = false;
  let failures = 0;     // in a row
  let retryTimer = null;

  const needsMore = () => !finished && list.getBoundingClientRect().bottom < window.innerHeight * 2;

  const finish = () => {
    finished = true;
    const key = last ? endKey : emptyKey;
    const message = document.createElement('p');
    message.dataset.i18n = key; // follows a change of language
    message.textContent = t(key);
    message.style.textAlign = 'center';
    list.append(message);
  };

  const check = async () => {
    if (loading || retryTimer || !needsMore()) return;
    loading = true;
    try {
      while (needsMore()) {
        if (!failures) status.innerHTML = '<div class="spinner" style="margin: 0 auto;"></div>';
        const limit = last ? 3 : 1;
        const docs = await loadBatch(last, limit);
        // Only move on once the batch is on the page
        if (docs.length) last = docs[docs.length - 1];
        if (docs.length < limit) finish();
        failures = 0;
      }
      status.textContent = '';
    } catch (error) {
      console.error('Could not load more:', error);
      failures++;
      status.textContent = `${t(failureKey)} (${error.code || error.message})`;
      // Try again by itself: after 2s, 4s, 8s... up to 30s
      retryTimer = setTimeout(retryNow, Math.min(1000 * 2 ** failures, 30000));
    } finally {
      loading = false;
    }
  };

  const retryNow = () => {
    clearTimeout(retryTimer);
    retryTimer = null;
    check();
  };

  // "capture" also catches scrolling inside an element, not only of the page
  document.addEventListener('scroll', check, { capture: true, passive: true });
  window.addEventListener('resize', check);
  window.addEventListener('online', retryNow);
  status.addEventListener('click', retryNow);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) retryNow();
  });
  check();
}
