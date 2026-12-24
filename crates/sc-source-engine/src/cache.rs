//! Small TTL cache with bounded size, used by the proxy (HLS playlists, VTT/SRT
//! subtitles) and the prober (probe results, §8, §5.2). Pure in-memory; no
//! persistence and no telemetry.

use std::collections::HashMap;
use std::hash::Hash;
use std::sync::Mutex;
use std::time::{Duration, Instant};

struct Entry<V> {
    inserted: Instant,
    ttl: Duration,
    value: V,
}

pub struct TtlCache<K, V> {
    inner: Mutex<Inner<K, V>>,
    max_entries: usize,
}

struct Inner<K, V> {
    map: HashMap<K, Entry<V>>,
}

impl<K: Eq + Hash + Clone, V: Clone> TtlCache<K, V> {
    pub fn new(max_entries: usize) -> Self {
        TtlCache {
            inner: Mutex::new(Inner { map: HashMap::new() }),
            max_entries: max_entries.max(1),
        }
    }

    pub fn get(&self, key: &K) -> Option<V> {
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(e) = g.map.get(key) {
            if e.inserted.elapsed() < e.ttl {
                return Some(e.value.clone());
            }
            g.map.remove(key);
        }
        None
    }

    pub fn insert(&self, key: K, value: V, ttl: Duration) {
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let now = Instant::now();
        g.map.retain(|_, e| now.duration_since(e.inserted) < e.ttl);
        if g.map.len() >= self.max_entries && !g.map.contains_key(&key) {
            // Evict the oldest entry (small caches; linear scan is fine).
            if let Some(oldest) = g.map.iter().min_by_key(|(_, e)| e.inserted).map(|(k, _)| k.clone()) {
                g.map.remove(&oldest);
            }
        }
        g.map.insert(
            key,
            Entry {
                inserted: now,
                ttl,
                value,
            },
        );
    }

    pub fn remove(&self, key: &K) {
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        g.map.remove(key);
    }

    pub fn len(&self) -> usize {
        let mut g = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let now = Instant::now();
        g.map.retain(|_, e| now.duration_since(e.inserted) < e.ttl);
        g.map.len()
    }

    pub fn clear(&self) {
        self.inner.lock().unwrap_or_else(|e| e.into_inner()).map.clear();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ttl_expiry_works() {
        let c: TtlCache<String, u32> = TtlCache::new(8);
        c.insert("a".into(), 1, Duration::from_millis(30));
        assert_eq!(c.get(&"a".to_string()), Some(1));
        std::thread::sleep(Duration::from_millis(45));
        assert_eq!(c.get(&"a".to_string()), None);
    }

    #[test]
    fn bounded_size_evicts_oldest() {
        let c: TtlCache<u32, u32> = TtlCache::new(3);
        for i in 0..5 {
            c.insert(i, i, Duration::from_secs(10));
            std::thread::sleep(Duration::from_millis(2));
        }
        assert!(c.len() <= 3);
        assert_eq!(c.get(&0), None);
        assert_eq!(c.get(&4), Some(4));
    }
}
