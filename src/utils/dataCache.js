import { API_BASE_URL } from '../config';

// In-memory runtime cache
const memoryCache = {
  rawData: null,
  modelsList: null,
  subscriptionTiers: null,
  promises: {}
};

/**
 * Safe browser storage accessor that catches QuotaExceededError and quota overflows.
 */
function safeGetStorage(key) {
  if (typeof window === 'undefined' || !window.sessionStorage) return null;
  try {
    const item = window.sessionStorage.getItem(key);
    if (!item) return null;
    return JSON.parse(item);
  } catch {
    return null;
  }
}

function safeSetStorage(key, data) {
  if (typeof window === 'undefined' || !window.sessionStorage) return;
  try {
    const serialized = JSON.stringify(data);
    // Don't attempt to store payloads larger than 2.5MB in sessionStorage to avoid quota errors
    if (serialized.length > 2.5 * 1024 * 1024) return;
    window.sessionStorage.setItem(key, serialized);
  } catch {
    // Gracefully ignore storage quota limits
  }
}

let isRevalidatingRawData = false;
let lastRawDataRevalidationAt = 0;

/**
 * Quietly revalidate raw market data in the background (Stale-While-Revalidate).
 * If new models have arrived or scores updated, dispatches 'audex_raw_data_updated'.
 */
function scheduleRawDataRevalidation(currentData) {
  const now = Date.now();
  if (isRevalidatingRawData || (now - lastRawDataRevalidationAt < 45 * 1000)) {
    return;
  }

  setTimeout(async () => {
    if (isRevalidatingRawData) return;
    isRevalidatingRawData = true;
    lastRawDataRevalidationAt = Date.now();

    try {
      const url = `${API_BASE_URL}/audits/analysis/raw-data`;
      const res = await fetch(url);
      if (!res.ok) return;
      const freshData = await res.json();

      if (freshData && (freshData.llms || freshData.categories)) {
        const currentCount = currentData?.llms?.length || currentData?.sources?.llms?.data?.length || 0;
        const freshCount = freshData.llms?.length || freshData.sources?.llms?.data?.length || 0;
        const currentCatCount = currentData?.categories?.overall?.length || 0;
        const freshCatCount = freshData.categories?.overall?.length || 0;
        const hasTimeChanged = freshData.fetched_at && freshData.fetched_at !== currentData?.fetched_at;

        if (freshCount !== currentCount || freshCatCount !== currentCatCount || hasTimeChanged) {
          console.log(`✨ Live Model Intel Update: Detected newly arrived models (${currentCatCount} -> ${freshCatCount} overall, ${currentCount} -> ${freshCount} total). Updating page.`);
          memoryCache.rawData = freshData;
          safeSetStorage('audex_raw_data', { data: freshData, savedAt: Date.now() });
          if (typeof window !== 'undefined') {
            window.dispatchEvent(new CustomEvent('audex_raw_data_updated', { detail: freshData }));
          }
        }
      }
    } catch (_) {
      // Gracefully ignore background network hiccups
    } finally {
      isRevalidatingRawData = false;
    }
  }, 350);
}

/**
 * Re-fetch raw market data from the backend bypassing client cache,
 * WITHOUT passing ?refresh=true (so periodic polling doesn't force live scrapes on every open tab).
 */
export async function revalidateRawData() {
  try {
    const res = await fetch(`${API_BASE_URL}/audits/analysis/raw-data`);
    if (!res.ok) return memoryCache.rawData;
    const freshData = await res.json();
    if (freshData && (freshData.llms || freshData.categories)) {
      const current = memoryCache.rawData;
      const changed = !current ||
        freshData.fetched_at !== current.fetched_at ||
        (freshData.llms?.length || 0) !== (current.llms?.length || 0) ||
        (freshData.categories?.overall?.length || 0) !== (current.categories?.overall?.length || 0);
      memoryCache.rawData = freshData;
      safeSetStorage('audex_raw_data', { data: freshData, savedAt: Date.now() });
      if (changed && typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('audex_raw_data_updated', { detail: freshData }));
      }
    }
    return freshData;
  } catch {
    return memoryCache.rawData;
  }
}

/**
 * Get raw market data with request deduplication, Stale-While-Revalidate caching,
 * and automatic background live synchronization.
 */
export async function getCachedRawData(forceRefresh = false) {
  if (forceRefresh) {
    memoryCache.rawData = null;
    if (typeof window !== 'undefined' && window.sessionStorage) {
      try { window.sessionStorage.removeItem('audex_raw_data'); } catch (_) {}
    }
  }

  if (!forceRefresh && memoryCache.rawData) {
    scheduleRawDataRevalidation(memoryCache.rawData);
    return memoryCache.rawData;
  }

  // Check storage for fast warm starts across page navigation
  if (!forceRefresh) {
    const cached = safeGetStorage('audex_raw_data');
    if (cached) {
      const payload = cached.data || cached;
      if (payload && (payload.llms || payload.sources)) {
        memoryCache.rawData = payload;
        scheduleRawDataRevalidation(payload);
        return payload;
      }
    }
  }

  // De-duplicate in-flight requests
  if (memoryCache.promises.rawData) {
    return memoryCache.promises.rawData;
  }

  memoryCache.promises.rawData = (async () => {
    try {
      const url = forceRefresh 
        ? `${API_BASE_URL}/audits/analysis/raw-data?refresh=true` 
        : `${API_BASE_URL}/audits/analysis/raw-data`;
      const res = await fetch(url);
      if (!res.ok) throw new Error(`Failed to fetch raw market data: ${res.statusText}`);
      const data = await res.json();
      memoryCache.rawData = data;
      safeSetStorage('audex_raw_data', { data, savedAt: Date.now() });
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('audex_raw_data_updated', { detail: data }));
      }
      return data;
    } finally {
      delete memoryCache.promises.rawData;
    }
  })();

  return memoryCache.promises.rawData;
}

/**
 * Get models list with request deduplication and caching
 */
export async function getCachedModelsList(forceRefresh = false) {
  if (!forceRefresh && memoryCache.modelsList) {
    return memoryCache.modelsList;
  }

  if (!forceRefresh) {
    const cached = safeGetStorage('audex_models_list');
    if (Array.isArray(cached) && cached.length > 0) {
      memoryCache.modelsList = cached;
      return cached;
    }
  }

  if (memoryCache.promises.modelsList) {
    return memoryCache.promises.modelsList;
  }

  memoryCache.promises.modelsList = (async () => {
    try {
      const res = await fetch(`${API_BASE_URL}/audits/models/list`);
      if (!res.ok) throw new Error(`Failed to fetch models list: ${res.statusText}`);
      const data = await res.json();
      if (Array.isArray(data) && data.length > 0) {
        memoryCache.modelsList = data;
        safeSetStorage('audex_models_list', data);
      }
      return data;
    } finally {
      delete memoryCache.promises.modelsList;
    }
  })();

  return memoryCache.promises.modelsList;
}

/**
 * Get subscription tiers list with request deduplication, Stale-While-Revalidate caching,
 * and automatic background updates.
 */
export async function getCachedSubscriptionTiers(forceRefresh = false) {
  if (!forceRefresh && memoryCache.subscriptionTiers) {
    return memoryCache.subscriptionTiers;
  }

  if (!forceRefresh) {
    const cached = safeGetStorage('audex_sub_tiers');
    if (Array.isArray(cached) && cached.length > 0) {
      memoryCache.subscriptionTiers = cached;

      // Stale-While-Revalidate: fetch fresh subscription tiers quietly in background
      setTimeout(() => {
        fetch(`${API_BASE_URL}/audits/subscription-tiers/list?refresh=true`)
          .then(res => res.ok ? res.json() : null)
          .then(freshData => {
            if (Array.isArray(freshData) && freshData.length > 0) {
              const hasChanged = JSON.stringify(freshData) !== JSON.stringify(cached);
              if (hasChanged) {
                memoryCache.subscriptionTiers = freshData;
                safeSetStorage('audex_sub_tiers', freshData);
                if (typeof window !== 'undefined') {
                  window.dispatchEvent(new CustomEvent('audex_sub_tiers_updated', { detail: freshData }));
                }
              }
            }
          })
          .catch(() => {});
      }, 500);

      return cached;
    }
  }

  if (memoryCache.promises.subscriptionTiers) {
    return memoryCache.promises.subscriptionTiers;
  }

  memoryCache.promises.subscriptionTiers = (async () => {
    try {
      const res = await fetch(`${API_BASE_URL}/audits/subscription-tiers/list${forceRefresh ? '?refresh=true' : ''}`);
      if (!res.ok) throw new Error(`Failed to fetch subscription tiers: ${res.statusText}`);
      const data = await res.json();
      if (Array.isArray(data) && data.length > 0) {
        memoryCache.subscriptionTiers = data;
        safeSetStorage('audex_sub_tiers', data);
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('audex_sub_tiers_updated', { detail: data }));
        }
      }
      return data;
    } finally {
      delete memoryCache.promises.subscriptionTiers;
    }
  })();

  return memoryCache.promises.subscriptionTiers;
}

/**
 * Warm the cache in the background during idle time
 */
export function preloadCoreData() {
  if (typeof window === 'undefined') return;
  const runner = () => {
    getCachedSubscriptionTiers().catch(() => {});
    getCachedModelsList().catch(() => {});
    getCachedRawData().catch(() => {});
  };

  if ('requestIdleCallback' in window) {
    window.requestIdleCallback(runner, { timeout: 3000 });
  } else {
    setTimeout(runner, 1200);
  }
}
