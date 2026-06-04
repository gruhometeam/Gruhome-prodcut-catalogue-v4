import { useState, useEffect } from 'react';

const API_URL = 'https://script.google.com/macros/s/AKfycbzFR24yya4LU-HB3JyLe13PCEk95Kbz9CF5jKeNU4Evh3DPauRk8ybWC3GZ1bkLoVuP/exec';
const VERSION_URL = API_URL + '?mode=version';

// ── IndexedDB key-value cache ──────────────────────────────────
// localStorage tops out at ~5MB and stores stringified JSON, which the
// catalog now exceeds. IndexedDB holds hundreds of MB and stores the parsed
// object directly (structured clone) — so there's no JSON.parse cost either.
const DB_NAME = 'gruhome';
const STORE = 'kv';
const CACHE_KEY = 'product_catalog_cache';

function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbGet(key) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const req = db.transaction(STORE, 'readonly').objectStore(STORE).get(key);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbSet(key, val) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, 'readwrite');
    tx.objectStore(STORE).put(val, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

// ── Network helpers ────────────────────────────────────────────
// The Apps Script endpoint can take 5–30s and occasionally hangs, so every
// request is bounded by a timeout instead of waiting forever.
async function fetchWithTimeout(url, ms) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

// Cheap change-token: tiny response, no sheet read on the server.
async function fetchVersion() {
  const res = await fetchWithTimeout(VERSION_URL, 12000);
  if (!res.ok) throw new Error('version probe failed');
  const body = await res.json();
  return body?.version ?? null;
}

// Full catalog payload, normalised + sorted ready for the UI.
async function fetchFull() {
  const res = await fetchWithTimeout(API_URL, 20000);
  if (!res.ok) throw new Error('Failed to fetch data');
  const products = await res.json();
  if (!Array.isArray(products) || products.length === 0) throw new Error('Empty catalogue');
  const firstCol = Object.keys(products[0])[0];
  const sortedProducts = [...products].sort((a, b) =>
    (a[firstCol] || '').toString().localeCompare((b[firstCol] || '').toString())
  );
  return { products: sortedProducts, headers: Object.keys(products[0]) };
}

export const useProducts = () => {
  const [data, setData] = useState({ products: [], headers: [] });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);

  const fetchData = async () => {
    setLoading(true);
    setError(null);

    // 1) Cache-first: render the stored snapshot immediately. Read failures
    //    are non-fatal — we just fall through to the network.
    let cached = null;
    try {
      cached = await idbGet(CACHE_KEY);
      if (cached && cached.products?.length) setData(cached);
    } catch (_) {}

    const hasCache = !!(cached && cached.products?.length);

    try {
      if (!hasCache) {
        // 2) Cold device: no probe — fetch the full catalogue (one retry),
        //    grabbing the version in parallel so next time we can probe.
        let fresh;
        try { fresh = await fetchFull(); }
        catch (_) { fresh = await fetchFull(); }   // single retry
        let version = null;
        try { version = await fetchVersion(); } catch (_) {}
        const result = version != null ? { ...fresh, version } : fresh;
        setData(result);
        idbSet(CACHE_KEY, result).catch(() => {});
      } else {
        // 3) Warm device: cheap probe. Only refetch the heavy payload if the
        //    sheet actually changed since this snapshot was cached.
        let serverVersion = null;
        try { serverVersion = await fetchVersion(); }
        catch (_) { /* probe failed — keep cached data, surface no error */ }

        if (serverVersion != null && String(serverVersion) !== String(cached.version)) {
          const fresh = await fetchFull();
          const result = { ...fresh, version: serverVersion };
          setData(result);
          idbSet(CACHE_KEY, result).catch(() => {});
        }
      }
      // Drop the legacy localStorage cache so it doesn't sit stale at ~5MB.
      try { localStorage.removeItem(CACHE_KEY); } catch (_) {}
    } catch (err) {
      // Only surface an error if there's nothing cached to show.
      if (!hasCache) setError(err.message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchData();
  }, []);

  return { ...data, loading, error, retry: fetchData };
};
