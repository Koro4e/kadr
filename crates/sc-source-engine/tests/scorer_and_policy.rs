//! Unit-style integration tests for scorer/selector/encoding without network.

use sc_source_engine::declarative::{encode_path_segments, encode_segment, parse_dimension, select_objects, UrlSelect};
use sc_source_engine::*;
use serde_json::json;
use std::collections::BTreeMap;

fn load(name: &str) -> serde_json::Value {
    let txt = std::fs::read_to_string(format!("{}/tests/fixtures/{name}", env!("CARGO_MANIFEST_DIR"))).unwrap();
    serde_json::from_str(&txt).unwrap()
}

#[test]
fn fixture_cuckoo_has_single_mpeg4() {
    let doc = load("metadata_cuckoo.json");
    let files = doc["files"].as_array().unwrap();
    let sel: UrlSelect = serde_json::from_value(json!({
        "where": {"format": "MPEG4"}, "order_by": "height", "order": "desc", "take": 1
    }))
    .unwrap();
    let picked = select_objects(files, &sel);
    assert_eq!(picked.len(), 1);
    assert_eq!(picked[0]["name"], "The Cuckoo Bird (1939).mp4");
    assert_eq!(parse_dimension(&picked[0]["height"]), Some(480));
}

#[test]
fn url_select_no_mpeg4_gives_empty() {
    let files = vec![
        json!({"name": "a.ogv", "format": "Ogg Video", "height": "480"}),
        json!({"name": "b.webm", "format": "WebM", "height": "720"}),
        json!({"name": "shortcut", "format": "Item Tile"}),
    ];
    let sel: UrlSelect = serde_json::from_value(json!({"where": {"format": "MPEG4"}, "order_by": "height", "order": "desc", "take": 1})).unwrap();
    assert!(select_objects(&files, &sel).is_empty());
}

#[test]
fn url_select_multiple_picks_max_height_desc() {
    let files = vec![
        json!({"name": "low.mp4", "format": "MPEG4", "height": "240"}),
        json!({"name": "hd.mp4", "format": "MPEG4", "height": 1080}),
        json!({"name": "mid.mp4", "format": "MPEG4", "height": "480"}),
        json!({"name": "other.ogv", "format": "Ogg Video", "height": "2160"}),
        json!({"name": "noheight.mp4", "format": "MPEG4"}),
    ];
    let sel: UrlSelect = serde_json::from_value(json!({"where": {"format": "MPEG4"}, "order_by": "height", "order": "desc", "take": 1})).unwrap();
    let picked = select_objects(&files, &sel);
    assert_eq!(picked.len(), 1);
    assert_eq!(picked[0]["name"], "hd.mp4");
    // asc + take 2
    let sel: UrlSelect = serde_json::from_value(json!({"where": {"format": "MPEG4"}, "order_by": "height", "order": "asc", "take": 2})).unwrap();
    let names: Vec<_> = select_objects(&files, &sel).iter().map(|v| v["name"].as_str().unwrap()).collect();
    assert_eq!(names, vec!["low.mp4", "mid.mp4"]);
    // numeric comparison: "1080" > "480" > "240" (not lexicographic)
    let sel: UrlSelect = serde_json::from_value(json!({"where": {"format": "MPEG4"}, "order_by": "height", "order": "desc", "take": 3})).unwrap();
    let names: Vec<_> = select_objects(&files, &sel).iter().map(|v| v["name"].as_str().unwrap()).collect();
    assert_eq!(names[0], "hd.mp4");
    assert_eq!(names[1], "mid.mp4");
    assert_eq!(names[2], "low.mp4");
}

#[test]
fn url_select_where_array_allows_alternate_formats() {
    let files = vec![
        json!({"name": "raw.mp4", "format": "MPEG4", "height": "480"}),
        json!({"name": "remaster.mp4", "format": "h.264", "height": "768"}),
        json!({"name": "ogv.ogv", "format": "Ogg Video", "height": "400"}),
    ];
    let sel: UrlSelect = serde_json::from_value(json!({"where": {"format": ["MPEG4", "h.264"]}, "order_by": "height", "order": "desc", "take": 1})).unwrap();
    let picked = select_objects(&files, &sel);
    assert_eq!(picked[0]["name"], "remaster.mp4");
}

#[test]
fn url_select_equal_height_keeps_array_order_h264_ia_preferred() {
    // Real Archive case (DuckandC1951): two 480-high derivatives. Per
    // plugins-ia-dev the H.264 IA derivative (368x480, later in files) is
    // added as "h.264 IA"; sorting must be stable so the first matching entry
    // with equal height (index 5, DuckandC1951.ia.mp4) wins over index 7.
    let files = vec![
        json!({"name": "DuckandC1951_512kb.mp4", "format": "512Kb MPEG4", "height": "480", "width": "640"}),
        json!({"name": "DuckandC1951.ogv", "format": "Ogg Video", "height": "480", "width": "640"}),
        json!({"name": "DuckandC1951_256kb.mp4", "format": "MPEG4", "height": "240", "width": "320"}),
        json!({"name": "DuckandC1951.ia.mp4", "format": "h.264 IA", "height": "480", "width": "368"}),
        json!({"name": "DuckandC1951.mp4", "format": "MPEG4", "height": "480", "width": "640"}),
    ];
    let sel: UrlSelect = serde_json::from_value(json!({
        "where": {"format": ["MPEG4", "h.264", "h.264 MPEG4", "h.264 IA"]},
        "order_by": "height", "order": "desc", "take": 1
    }))
    .unwrap();
    let picked = select_objects(&files, &sel);
    assert_eq!(picked.len(), 1);
    assert_eq!(picked[0]["name"], "DuckandC1951.ia.mp4");
    // take: 2 → both 480-height files in original array order (ia first, plain MPEG4 second)
    let sel2: UrlSelect = serde_json::from_value(json!({
        "where": {"format": ["MPEG4", "h.264", "h.264 MPEG4", "h.264 IA"]},
        "order_by": "height", "order": "desc", "take": 2
    }))
    .unwrap();
    let names: Vec<_> = select_objects(&files, &sel2).iter().map(|v| v["name"].as_str().unwrap()).collect();
    assert_eq!(names, vec!["DuckandC1951.ia.mp4", "DuckandC1951.mp4"]);
    // 512Kb/256Kb MPEG4 and Ogg are excluded by the format filter.
    assert!(names.iter().all(|n| !n.contains("512kb") && !n.contains("256kb")));
}

#[test]
fn percent_encoding_rules() {
    assert_eq!(encode_segment("The Cuckoo Bird (1939).mp4"), "The%20Cuckoo%20Bird%20%281939%29.mp4");
    assert_eq!(encode_segment("a/b.mp4"), "a%2Fb.mp4");
    assert_eq!(encode_path_segments("folder one/The Film (1939).mp4"), "folder%20one/The%20Film%20%281939%29.mp4");
    assert!(!encode_path_segments("folder one/The Film (1939).mp4").contains("%2F"));
    // Path is NOT double-encoded when substituted into an https URL.
    let u = url::Url::parse(&format!("https://archive.org/download/the-cuckoo-bird-1939/{}", encode_path_segments("The Cuckoo Bird (1939).mp4"))).unwrap();
    assert_eq!(u.path(), "/download/the-cuckoo-bird-1939/The%20Cuckoo%20Bird%20%281939%29.mp4");
    assert_eq!(u.to_string(), "https://archive.org/download/the-cuckoo-bird-1939/The%20Cuckoo%20Bird%20%281939%29.mp4");
}

#[test]
fn parse_dimension_variants() {
    assert_eq!(parse_dimension(&json!("480")), Some(480));
    assert_eq!(parse_dimension(&json!(720)), Some(720));
    assert_eq!(parse_dimension(&json!("1080p")), Some(1080));
    assert_eq!(parse_dimension(&json!(null)), None);
    assert_eq!(parse_dimension(&json!("unknown")), None);
    assert_eq!(parse_dimension(&json!("0")), None);
}

#[test]
fn scorer_public_api_works_with_stub_probe() {
    let mut c = StreamCandidate {
        id: "x".into(),
        provider: "p".into(),
        item_id: "i".into(),
        title: "t".into(),
        protocol: Protocol::Mp4,
        url: "https://archive.org/download/i/t.mp4".into(),
        headers: BTreeMap::new(),
        quality: Quality {
            height: Some(480),
            width: Some(640),
            bitrate_kbps: Some(784),
            ..Quality::default()
        },
        score: 0.0,
        playable: false,
        expires_at: None,
        providers: vec![],
        probe: None,
        drm: None,
        attestation: None,
        legal: None,
        year: None,
        subtitle: None,
        poster: None,
    };
    scorer::apply(&mut c, &UserPrefs::default());
    assert!(c.playable);
    assert!(c.probe.is_some());
    // balanced, stub probe: speed 1.0, quality(480)=0.3, health 1.0, pref 1.0, ttfb_pen 1.0
    let expect = 0.40 * 1.0 + 0.35 * 0.3 + 0.10 * 1.0 + 0.10 * 1.0 + 0.05 * 1.0;
    assert!((c.score as f64 - expect).abs() < 1e-5, "{} vs {}", c.score, expect);
}

#[test]
fn policy_rejects_unlisted_host_and_drm() {
    let p = Policy::for_plugin(&["archive.org".to_string()], true, false);
    assert_eq!(p.validate("https://cdn.evil.example/a.mp4").unwrap_err().code, "host_not_allowed");
    assert_eq!(p.validate("https://archive.org/a?licenseUrl=x").unwrap_err().code, "policy_violation");
    assert!(p.validate("https://archive.org/download/x/y.mp4").is_ok());
    // global allowlist host allowed even if plugin did not list it
    assert!(p.validate("https://download.blender.org/peach/bigbuckbunny_movies/BigBuckBunny_320x180.mp4").is_ok());
}
