// One-shot patcher v2: wires the v9 shell (sidebar, settings section, remote tab) into App.tsx.
// Run from ui/ : node src/v9/v9-start-patch.mjs
import fs from "node:fs";
const file = new URL("../App.tsx", import.meta.url);
let src = fs.readFileSync(file, "utf8");
const before = src;
const must = (cond, name) => { if (!cond) { console.error("MISS:", name); process.exitCode = 1; } };

/* 1. imports */
const impAnchor = `import { RemotePairing } from "./components/RemotePairing";`;
must(src.includes(impAnchor), "import anchor");
if (!src.includes(`"./components/V9Settings"`)) {
  src = src.replace(impAnchor, impAnchor + `\nimport { V9Settings } from "./components/V9Settings";`);
}
if (!src.includes(`"./v9/v9-search"`)) {
  const s2 = `import { useLanRemoteBridge, useRemoteEnabled } from "./remote";`;
  must(src.includes(s2), "search import anchor");
  src = src.replace(s2, `import { useV9Search, type V9SearchHit, type V9LocalHit } from "./v9/v9-search";\n` + s2);
}

/* 2. state */
const stateAnchor = `    [remoteOpen, setRemoteOpen] = useState(false),`;
must(src.includes(stateAnchor), "state anchor");
if (!src.includes("const [v9Settings, setV9Settings]")) {
  src = src.replace(stateAnchor, stateAnchor + `
  const [v9Settings, setV9Settings] = useState(false),
  const [v9RemoteTab, setV9RemoteTab] = useState<"general" | "remote" | undefined>(undefined),
  const [v9Query, setV9Query] = useState(""),`);
}

/* 3. open from sidebar */
const helperAnchor = `  const helpOriginRef = useRef<HTMLElement | null>(null);`;
must(src.includes(helperAnchor), "helper anchor");
if (!src.includes("const openV9Settings =")) {
  src = src.replace(helperAnchor, `  /** v9: «Настройки» — полноценный раздел с категориями; опционально сразу вкладка «Пульт». */
  const openV9Settings = (tab?: "remote") => {
    setV9RemoteTab(tab);
    setV9Settings(true);
    setMenuOpen(false);
    requestAnimationFrame(() => {
      const el = document.getElementById(tab === "remote" ? "v9nav-remote" : "v9nav-general");
      el?.focus?.({ preventScroll: true });
    });
  };
  const closeV9Settings = () => {
    setV9Settings(false);
    requestAnimationFrame(() => document.getElementById("v9nav-settings")?.focus?.({ preventScroll: true }));
  };
` + helperAnchor);
}

/* 4. topbar hidden when settings open */
const topMatch = src.match(/\n\s*\{!playing && \(\n\s*<NxTopbar/);
must(Boolean(topMatch), "NxTopbar render");
if (topMatch && !src.includes("{!playing && !v9Settings && (\n")) {
  src = src.replace(topMatch[0], topMatch[0].replace("{!playing && (", "{!playing && !v9Settings && ("));
}

/* 5. old drawer marker */
const asideAnchor = `className="kadr-drawer"`;
must(src.includes(asideAnchor), "aside class");
if (!src.includes(`kadr-drawer v9-old-drawer`)) {
  src = src.replace(asideAnchor, `className="kadr-drawer v9-old-drawer"`);
}

/* 6. main-pane: when settings open render V9Settings instead */
const mainAnchor = `              {/* KADR «Афиша и Зал»: шапка-программа поверх всех основных экранов (кроме плеера). */}`;
must(src.includes(mainAnchor), "main anchor");
if (!src.includes("<V9Settings\n")) {
  src = src.replace(mainAnchor, `              {v9Settings ? (
                <V9Settings
                  t={t}
                  ru={ru}
                  initialTab={v9RemoteTab}
                  onClose={closeV9Settings}
                  onEnabled={setLanRemote}
                  onLanguage={toggleLanguage}
                  onMotion={() => updatePrefs({ reducedMotion: !prefs.reducedMotion })}
                  onResume={toggleAuto}
                  onAutoplay={() => updatePrefs({ autoplayNext: !prefs.autoplayNext })}
                  onSkipIntro={() => updatePrefs({ skipIntro: !prefs.skipIntro })}
                  onSpeed={(s) => updatePrefs({ playbackSpeed: s })}
                  onSubs={() => { void patchSettings({ subtitles_enabled: !subsEnabled }); }}
                  onSubSize={(s) => updatePrefs({ subtitleSize: s })}
                  onSubBg={(b) => updatePrefs({ subtitleBackground: b })}
                  onSubOffset={(d) => updatePrefs({ subtitleOffsetMs: normalizeSubtitleOffsetMs(prefs.subtitleOffsetMs + d) })}
                  onReminders={() => toggleCalendarReminders(!prefs.calendarReminders)}
                  prefs={{
                    reducedMotion: prefs.reducedMotion,
                    resume: auto,
                    autoplayNext: prefs.autoplayNext,
                    skipIntro: prefs.skipIntro,
                    playbackSpeed: prefs.playbackSpeed,
                    subsEnabled,
                    subtitleSize: prefs.subtitleSize,
                    subtitleBackground: prefs.subtitleBackground,
                    subtitleOffsetMs: prefs.subtitleOffsetMs,
                    calendarReminders: prefs.calendarReminders,
                  }}
                  titleCount={titleCount}
                  libraryFiles={libraryFiles}
                  demo={demo}
                  folder={folder}
                  scanBusy={scanBusy}
                  scanError={scanError}
                  scanMessage={scanMessage}
                  onFolder={(v) => { setFolder(v); setScanError(""); setDataMessage(""); }}
                  onScan={() => { if (!scanBusy) void scanFolder(); }}
                  dataBusy={dataBusy}
                  dataMessage={dataMessage}
                  dataError={dataError}
                  onExport={() => void exportData()}
                  onImport={() => importRef.current?.click()}
                  onReset={() => {
                    setDataError("");
                    setDataMessage("");
                    setConfirmReset("progress");
                    window.setTimeout(() => boardRef.current?.querySelector<HTMLElement>(".kadr-btn-danger-solid")?.focus({ preventScroll: true }), 0);
                  }}
                  kids={
                    <KidsSettingsSection
                      t={t}
                      kidsOn={kidsActive}
                      hasPin={Boolean(kidsState.pinHash)}
                      onToggle={toggleKids}
                      onChangePin={changeKidsPin}
                    />
                  }
                  credit={<>{tmdbCredit}</>}
                />
              ) : (
              <>
              {/* KADR «Афиша и Зал»: шапка-программа поверх всех основных экранов (кроме плеера). */}`);
}

/* 7. close the conditional right after the main-pane </div> (before the detail overlay) */
const closeAnchor = `            </div>
          </div>

          {detail && f && !kidsBlockedTitle ? (`;
must(src.includes(closeAnchor), "main close anchor");
if (src.includes(closeAnchor) && !src.includes("            </div>\n              </>\n              )}\n            </div>\n          </div>\n\n          {detail")) {
  src = src.replace(closeAnchor, `            </div>
              </>
              )}
            </div>
          </div>

          {detail && f && !kidsBlockedTitle ? (`);
}

fs.writeFileSync(file, src);
console.log(src === before ? "no change" : "patched App.tsx");
