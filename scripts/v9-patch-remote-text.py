# -*- coding: utf-8 -*-
import io, sys
sys.stdout.reconfigure(encoding="utf-8", errors="replace")
p = r"D:\superpupercinema\crates\sc-cli\src\remote.rs"
s = io.open(p, encoding="utf-8").read().replace("\r\n", "\n")
if '"nav_home"' in s and '"text"' not in s.split("pub struct CommandRecord")[0].split("pub const ACTIONS")[1]:
    s = s.replace('''pub const ACTIONS: [&str; 15] = [
    "play", "pause", "toggle", "seek", "seek_by", "next", "prev", "stop",
    // D-pad navigation of the TV UI (argument-less, like play/pause).
    "nav_up", "nav_down", "nav_left", "nav_right", "nav_ok", "nav_back", "nav_home",
];''', '''pub const ACTIONS: [&str; 22] = [
    "play", "pause", "toggle", "seek", "seek_by", "next", "prev", "stop",
    // D-pad navigation of the TV UI (argument-less, like play/pause).
    "nav_up", "nav_down", "nav_left", "nav_right", "nav_ok", "nav_back", "nav_home",
    "nav_menu", "vol_up", "vol_down", "mute", "subtitles", "fullscreen",
    // Text typed on the phone into the active TV field: `text` carries the value.
    "text",
];''')
    # CommandRecord: add `text`
    old_rec = '''    #[serde(skip_serializing_if = "Option::is_none")]
    pub delta: Option<f64>,
    pub received_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct PlayerState {'''
    new_rec = '''    #[serde(skip_serializing_if = "Option::is_none")]
    pub delta: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    pub received_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct PlayerState {'''
    if old_rec in s:
        s = s.replace(old_rec, new_rec); print("record extended")
    else:
        print("record pattern missing")
    # build_command signature: keep compatible by adding a text arg? simpler: new fn build_command_text
    old_sig = '''    pub fn build_command(
        &self,
        device: &DeviceInfo,
        action: &str,
        position: Option<f64>,
        delta: Option<f64>,
        now: DateTime<Utc>,
    ) -> Result<CommandRecord, String> {'''
    new_sig = '''    pub fn build_command(
        &self,
        device: &DeviceInfo,
        action: &str,
        position: Option<f64>,
        delta: Option<f64>,
        now: DateTime<Utc>,
    ) -> Result<CommandRecord, String> {
        self.build_command_with_text(device, action, position, delta, None, now)
    }

    /// v9: как `build_command`, но с необязательным текстом (для команды `text`).
    pub fn build_command_with_text(
        &self,
        device: &DeviceInfo,
        action: &str,
        position: Option<f64>,
        delta: Option<f64>,
        text: Option<String>,
        now: DateTime<Utc>,
    ) -> Result<CommandRecord, String> {'''
    if old_sig in s:
        s = s.replace(old_sig, new_sig); print("signature extended")
    else:
        print("sig pattern missing")
    # record init: add text None
    old_init = '''            position: None,
            delta: None,
            received_at: now.to_rfc3339(),
        };'''
    new_init = '''            position: None,
            delta: None,
            text: None,
            received_at: now.to_rfc3339(),
        };'''
    if old_init in s:
        s = s.replace(old_init, new_init, 1); print("init extended")
    else:
        print("init pattern missing")
    # match arms: before `_ => {` in match action add text arm
    old_match = '''            _ => {
                if position.is_some() || delta.is_some() {
                    return Err(format!("'{action}' does not take position or delta"));
                }
            }'''
    new_match = '''            "text" => {
                if position.is_some() || delta.is_some() {
                    return Err("'text' does not take position or delta".into());
                }
                let value = text.unwrap_or_default();
                if value.chars().count() > MAX_TITLE_CHARS {
                    return Err(format!("text too long (max {MAX_TITLE_CHARS} chars)"));
                }
                record.text = Some(value);
            }
            _ => {
                if position.is_some() || delta.is_some() {
                    return Err(format!("'{action}' does not take position or delta"));
                }
            }'''
    if old_match in s:
        s = s.replace(old_match, new_match, 1); print("match extended")
    else:
        print("match pattern missing")
    # WS parse: read `text` and call with text
    old_call = '''                            let ack = match hub.build_command(&device, action, position, delta, Utc::now()) {'''
    new_call = '''                            let text = parsed.get("text").and_then(Value::as_str).map(str::to_owned);
                            if parsed.get("text").is_some_and(|v| !v.is_null() && v.as_str().is_none()) {
                                let _ = ws_send_text(&mut stream, &json!({"type": "ack", "seq": seq, "ok": false, "error": "text must be a string"})).await;
                                continue;
                            }
                            let ack = match hub.build_command_with_text(&device, action, position, delta, text, Utc::now()) {'''
    if old_call in s:
        s = s.replace(old_call, new_call, 1); print("call extended")
    else:
        print("call pattern missing")
    io.open(p, "w", encoding="utf-8", newline="\n").write(s)
else:
    print("already patched or pattern missing")
