//! Additive v1.1 action fields (`url_select`, `url_template`, ...) used by the
//! Internet Archive declarative provider. Old v1 manifests without them must
//! keep parsing exactly as before.

use sc_plugins::parse_manifest;
use serde_json::Value;

const ARCHIVE_EXTENDED: &str = r#"{
  "schema_version": 1,
  "id": "org.kadr.archive-public-domain",
  "name": "Internet Archive — общественное достояние",
  "version": "1.0.0",
  "homepage": "https://archive.org/details/feature_films",
  "capabilities": ["catalog", "search", "stream"],
  "permissions": {"network": {"hosts": ["archive.org"], "local_network": false}},
  "config": [
    {"key": "base_url", "type": "url", "label": {"ru": "Базовый адрес API archive.org", "en": "archive.org API base URL"}, "required": true}
  ],
  "rows": [
    {
      "id": "feature_films",
      "title": {"ru": "Общественное достояние", "en": "Public domain"},
      "request": {"url": "{base}/advancedsearch.php?q=collection%3Afeature_films&rows=24&page={page}&output=json", "method": "get", "headers": {}, "timeout_ms": 8000},
      "items_pointer": "/response/docs",
      "map": {"title": "/title", "url": "/identifier", "year": "/year"}
    }
  ],
  "actions": [
    {
      "id": "resolve-mp4",
      "title": {"ru": "Смотреть", "en": "Play"},
      "request": {"url": "{base}/metadata/{item_id}", "method": "get", "headers": {}, "timeout_ms": 8000},
      "url_pointer": "/files",
      "url_select": {
        "where": {"format": ["MPEG4", "h.264", "h.264 MPEG4", "512Kb MPEG4", "HiRes MPEG4", "h.264 1080p MPEG4"]},
        "order_by": "height",
        "order": "desc",
        "take": 1
      },
      "url_template": "{base}/download/{item_id}/{file}",
      "file_name_pointer": "/name",
      "width_pointer": "/width",
      "height_pointer": "/height"
    }
  ]
}"#;

fn value() -> Value {
    serde_json::from_str(ARCHIVE_EXTENDED).unwrap()
}

fn action(root: &mut Value) -> &mut serde_json::Map<String, Value> {
    root["actions"][0].as_object_mut().unwrap()
}

#[test]
fn archive_manifest_with_url_select_and_template_is_valid() {
    let manifest = parse_manifest(ARCHIVE_EXTENDED).expect("расширенный манифест должен проходить");
    assert_eq!(manifest.id, "org.kadr.archive-public-domain");
    let action = &manifest.actions[0];
    assert_eq!(action.url_pointer.as_deref(), Some("/files"));
    assert_eq!(action.url_template.as_deref(), Some("{base}/download/{item_id}/{file}"));
    assert_eq!(action.file_name_pointer.as_deref(), Some("/name"));
    assert_eq!(action.width_pointer.as_deref(), Some("/width"));
    let select = action.url_select.as_ref().unwrap();
    assert_eq!(select.order_by, "height");
    assert_eq!(select.order, sc_plugins::SortOrder::Desc);
    assert_eq!(select.take, 1);
    assert_eq!(select.r#where["format"].len(), 6);
    // Round-trip keeps the JSON key `where` and the same semantics.
    let value = serde_json::to_value(&manifest).unwrap();
    assert_eq!(value["actions"][0]["url_select"]["where"]["format"][0], "MPEG4");
    let again: sc_plugins::Manifest = serde_json::from_value(value).unwrap();
    assert_eq!(manifest, again);
}

#[test]
fn plain_v1_action_without_extensions_still_parses() {
    let mut root = value();
    let act = action(&mut root);
    for key in ["url_select", "url_template", "file_name_pointer", "width_pointer"] {
        act.remove(key);
    }
    let manifest = parse_manifest(&root.to_string()).expect("чистый v1-манифест должен проходить");
    let action = &manifest.actions[0];
    assert_eq!(action.url_pointer.as_deref(), Some("/files"));
    assert!(action.url_select.is_none());
    assert!(action.url_template.is_none());
    assert!(action.file_name_pointer.is_none());
    assert!(action.width_pointer.is_none());
    // Omitted in JSON altogether is the same as null for the optional fields.
    let manifest2 = parse_manifest(&serde_json::to_string(&manifest).unwrap()).unwrap();
    assert_eq!(manifest, manifest2);
}

#[test]
fn bad_extensions_are_rejected() {
    type Mutation = fn(&mut serde_json::Map<String, Value>);
    let cases: Vec<(&str, Mutation)> = vec![
        ("нет ни url_pointer, ни url_template", |a| {
            a.remove("url_pointer");
            a.remove("url_template");
        }),
        ("неизвестный плейсхолдер", |a| {
            a.insert("url_template".into(), "{base}/download/{item_id}/{nope}".into());
        }),
        ("http вместо https", |a| {
            a.insert("url_template".into(), "http://archive.org/x/{file}".into());
        }),
        ("чужой статический хост в шаблоне", |a| {
            a.insert("url_template".into(), "https://evil.example/{file}".into());
        }),
        ("относительный путь без {base}", |a| {
            a.insert("url_template".into(), "/download/{item_id}/{file}".into());
        }),
        ("take = 0", |a| {
            a["url_select"]["take"] = serde_json::json!(0);
        }),
        ("неизвестный порядок сортировки", |a| {
            a["url_select"]["order"] = serde_json::json!("random");
        }),
        ("неизвестное поле url_select", |a| {
            a["url_select"]["whereX"] = serde_json::json!({});
        }),
        ("пустой список where", |a| {
            a["url_select"]["where"]["format"] = serde_json::json!([]);
        }),
        ("плохое имя поля order_by", |a| {
            a["url_select"]["order_by"] = serde_json::json!("height desc");
        }),
        ("url_template с неизвестным полем-ключом", |a| {
            a.insert("url_templateX".into(), "{base}/x/{file}".into());
        }),
    ];
    let baseline = value();
    for (label, mutate) in cases {
        let mut root = baseline.clone();
        mutate(action(&mut root));
        assert!(parse_manifest(&root.to_string()).is_err(), "должен быть отклонён вариант: {label}");
    }
    // url_pointer-only action (no url_template) is still valid.
    let mut root = baseline.clone();
    action(&mut root).remove("url_template");
    assert!(parse_manifest(&root.to_string()).is_ok());
    // url_template without url_pointer is valid too (pointer is optional then).
    let mut root = baseline.clone();
    action(&mut root).remove("url_pointer");
    assert!(parse_manifest(&root.to_string()).is_ok());
}
