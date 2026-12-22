// ============================================================================
// GOSS VARDİYA MÜHENDİSLİĞİ ÇALIŞMA VE SINAV MOTORU v3
// Base DB (database.js) + Kişiye Özel Patch Katmanı + Firebase Bulut Eşleme
// ============================================================================

const FIREBASE_URL = "https://goss-sinav-bulut-default-rtdb.firebaseio.com";

const LEGACY_IDB_NAME = "GOSS_QuestionBank_DB_v2";
const LEGACY_IDB_STORE = "courses_store";
const CUSTOM_DB_KEY = "goss_custom_db_v3";
const MIGRATION_FLAG_KEY = "goss_legacy_migrated_v3";
const PREFS_KEY = "goss_ui_prefs_v3";
const LAST_VISITED_KEY = "goss_last_visited_v3";

const JSON_CONVERTER_PROMPT = `Aşağıdaki GASM / GOSS sınav sorularını eksiksiz şekilde analiz et ve SADECE geçerli bir JSON dizisi olarak çıktı ver (başına veya sonuna açıklama, markdown kodu dışında ek metin yazma).

Kurallar:
1. Her soruda 5 şık ("A) ...", "B) ...", "C) ...", "D) ...", "E) ...") bulunsun.
2. "dogru" alanı yalnızca tek büyük harf ("A", "B", "C", "D" veya "E") olsun.
3. "aciklama" alanına doğru cevabın kısa ve teknik gerekçesini yaz.
4. Format birebir şu yapıda olsun:

[
  {
    "id": 1,
    "soru": "Soru metni buraya...",
    "secenekler": [
      "A) Birinci şık",
      "B) İkinci şık",
      "C) Üçüncü şık",
      "D) Dördüncü şık",
      "E) Beşinci şık"
    ],
    "dogru": "A",
    "aciklama": "Kısa teknik açıklama..."
  }
]

Sorular:
`;

// Uygulama Durumu
let appData = null; // INITIAL_DATABASE + customDb birleşimi
let customDb = createEmptyCustomDb();
let currentMode = "dashboard"; // 'dashboard' | 'study' | 'exam' | 'errors' | 'stars'
let currentCourseId = "";
let currentTestId = "";
let searchQuery = "";
let searchMode = "smart"; // 'smart' | 'all' | 'exact'
let searchScope = "current"; // 'current' | 'course'
let searchDebounceTimer = null;
const searchIndexCache = new Map();
let pageSize = 50; // 10 | 50 | 100
let currentPage = 1;
let currentErrorOrderIds = []; // Hata havuzu sayfalama sırasında şık basınca sıra bozulmasın diye sabitlenir

// Modal Referansları
let editingTarget = null;
let addQuestionTab = "single";

// Deneme Sınavı Durumu
let activeExam = {
  questions: [],
  userChoices: {},
  timerInterval: null,
  remainingSeconds: 0,
  examType: "standard"
};

// ============================================================================
// 1. KİŞİYE ÖZEL VERİTABANI (PATCH) VE OTOMATİK ESKİ VERİ MİGRASYONU
// ============================================================================
function createEmptyCustomDb() {
  return {
    updatedAt: 0,
    addedCourses: [],    // [ { id, name, examQuestionCount, examDurationMinutes, passScore, tests: [] } ]
    addedTests: {},      // courseId -> [ { id, name, questions: [...] } ]
    deletedTestIds: {},  // courseId -> [ testId, ... ]
    addedQuestions: {},  // testId -> [ { id, soru, secenekler, dogru, aciklama } ]
    deletedQuestions: {},// testId -> [ questionId, ... ]
    editedQuestions: {}  // `${testId}_${questionId}` -> { soru, secenekler, dogru, aciklama }
  };
}

function toCleanArray(val) {
  if (Array.isArray(val)) return val.filter((x) => x !== null && x !== undefined);
  if (val && typeof val === "object") {
    return Object.keys(val)
      .sort((a, b) => Number(a) - Number(b))
      .map((k) => val[k])
      .filter((x) => x !== null && x !== undefined);
  }
  return [];
}

function normalizeMapOfArrays(obj, itemMapper = null) {
  const out = {};
  if (!obj || typeof obj !== "object") return out;
  Object.keys(obj).forEach((key) => {
    const arr = toCleanArray(obj[key]);
    out[key] = itemMapper ? arr.map(itemMapper).filter(Boolean) : arr;
  });
  return out;
}

function normalizeTestObject(t) {
  if (!t || typeof t !== "object") return null;
  const qs = toCleanArray(t.questions).map((q, idx) => ({
    id: q && q.id !== undefined && q.id !== null ? q.id : idx + 1,
    soru: String((q && q.soru) || "").trim(),
    secenekler: toCleanArray(q && q.secenekler).map(String),
    dogru: String((q && (q.dogru || q.dogru_cevap)) || "A").trim().charAt(0).toUpperCase(),
    aciklama: String((q && q.aciklama) || "").trim()
  }));
  return {
    id: String(t.id || `test_${Date.now()}`),
    name: String(t.name || "Özel Test"),
    questions: qs
  };
}

function normalizeCustomDb(raw) {
  const base = createEmptyCustomDb();
  if (!raw || typeof raw !== "object") return base;
  return {
    updatedAt: Number(raw.updatedAt || 0),
    addedCourses: toCleanArray(raw.addedCourses).map((c) => {
      if (!c || typeof c !== "object" || !c.id) return null;
      return { ...c, tests: toCleanArray(c.tests).map(normalizeTestObject).filter(Boolean) };
    }).filter(Boolean),
    addedTests: normalizeMapOfArrays(raw.addedTests, normalizeTestObject),
    deletedTestIds: normalizeMapOfArrays(raw.deletedTestIds, String),
    addedQuestions: normalizeMapOfArrays(raw.addedQuestions, (q) => q && typeof q === "object" ? {
      id: q.id,
      soru: String(q.soru || "").trim(),
      secenekler: toCleanArray(q.secenekler).map(String),
      dogru: String(q.dogru || q.dogru_cevap || "A").trim().charAt(0).toUpperCase(),
      aciklama: String(q.aciklama || "").trim()
    } : null),
    deletedQuestions: normalizeMapOfArrays(raw.deletedQuestions),
    editedQuestions: raw.editedQuestions && typeof raw.editedQuestions === "object" ? raw.editedQuestions : {}
  };
}

function countCustomTests(dbObj) {
  let count = 0;
  if (!dbObj || !dbObj.addedTests) return 0;
  Object.values(dbObj.addedTests).forEach((arr) => {
    count += toCleanArray(arr).length;
  });
  return count;
}

function loadLocalCustomDb() {
  try {
    const raw = localStorage.getItem(CUSTOM_DB_KEY);
    customDb = raw ? normalizeCustomDb(JSON.parse(raw)) : createEmptyCustomDb();
  } catch (e) {
    customDb = createEmptyCustomDb();
  }
}

async function saveLocalCustomDb(syncToCloud = true) {
  customDb.updatedAt = Date.now();
  try {
    localStorage.setItem(CUSTOM_DB_KEY, JSON.stringify(customDb));
  } catch (storageErr) {
    console.error("localStorage kotası aşıldı:", storageErr);
    showToast("Tarayıcı yerel depolama alanı doldu! Yalnızca buluta yazmayı deniyorum.", "warn");
  }
  buildEffectiveDatabase();
  if (syncToCloud) {
    return await pushCustomDbToCloud();
  }
  return { ok: true };
}

// Eski IndexedDB (v2) içinde yerel olarak eklenmiş Test 5 vb. testleri tek seferlik kurtarır
async function migrateLegacyIndexedDbIfNeeded() {
  if (localStorage.getItem(MIGRATION_FLAG_KEY) === "true") return false;

  try {
    const legacyData = await new Promise((resolve) => {
      if (!window.indexedDB) return resolve(null);
      const req = indexedDB.open(LEGACY_IDB_NAME, 1);
      req.onupgradeneeded = () => {
        // Yeni boş DB oluşturuyorsak eski veri yoktur
      };
      req.onsuccess = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains(LEGACY_IDB_STORE)) {
          db.close();
          return resolve(null);
        }
        const tx = db.transaction(LEGACY_IDB_STORE, "readonly");
        const store = tx.objectStore(LEGACY_IDB_STORE);
        const getReq = store.get("main_db");
        getReq.onsuccess = () => {
          const val = getReq.result && getReq.result.data ? getReq.result.data : null;
          db.close();
          resolve(val);
        };
        getReq.onerror = () => {
          db.close();
          resolve(null);
        };
      };
      req.onerror = () => resolve(null);
    });

    localStorage.setItem(MIGRATION_FLAG_KEY, "true");
    if (!legacyData || !Array.isArray(legacyData.courses)) return false;

    const baseDb = window.INITIAL_DATABASE || { courses: [] };
    let migratedCount = 0;

    legacyData.courses.forEach((legacyCourse) => {
      const baseCourse = baseDb.courses.find((c) => c.id === legacyCourse.id);
      if (!baseCourse) return;
      const baseTestMap = new Map(baseCourse.tests.map((t) => [t.id, t]));

      (legacyCourse.tests || []).forEach((legacyTest) => {
        const baseTest = baseTestMap.get(legacyTest.id);
        if (!baseTest) {
          // Kullanıcının PC'de eklediği ekstra test (Örn: Test 5)
          if (!customDb.addedTests[legacyCourse.id]) customDb.addedTests[legacyCourse.id] = [];
          if (!customDb.addedTests[legacyCourse.id].some((t) => t.id === legacyTest.id)) {
            customDb.addedTests[legacyCourse.id].push(legacyTest);
            migratedCount++;
          }
        } else {
          // Mevcut test içindeki soru düzenlemeleri veya eklenen sorular
          const baseQMap = new Map(baseTest.questions.map((q) => [String(q.id), q]));
          (legacyTest.questions || []).forEach((lq) => {
            const bq = baseQMap.get(String(lq.id));
            if (!bq) {
              if (!customDb.addedQuestions[legacyTest.id]) customDb.addedQuestions[legacyTest.id] = [];
              if (!customDb.addedQuestions[legacyTest.id].some((x) => String(x.id) === String(lq.id))) {
                customDb.addedQuestions[legacyTest.id].push(lq);
                migratedCount++;
              }
            } else if (
              lq.soru !== bq.soru ||
              lq.dogru !== bq.dogru ||
              lq.aciklama !== bq.aciklama ||
              JSON.stringify(lq.secenekler) !== JSON.stringify(bq.secenekler)
            ) {
              const uid = `${legacyTest.id}_${lq.id}`;
              customDb.editedQuestions[uid] = {
                soru: lq.soru,
                secenekler: lq.secenekler,
                dogru: lq.dogru,
                aciklama: lq.aciklama
              };
              migratedCount++;
            }
          });
        }
      });
    });

    if (migratedCount > 0) {
      await saveLocalCustomDb(true);
      showToast(`Önceki sürümde eklediğin ${migratedCount} test/düzenleme buluta aktarıldı!`, "success");
      return true;
    }
  } catch (err) {
    console.warn("Eski veri kontrolü atlandı:", err);
  }
  return false;
}

const DEFAULT_COURSES_FALLBACK = [
  { id: "hukuk", name: "Deniz Hukuku ve Uluslararası Sözleşmeler", examQuestionCount: 20, examDurationMinutes: 40, passScore: 70, tests: [] },
  { id: "ana_makine", name: "Ana Makine Bakım ve Operasyon", examQuestionCount: 20, examDurationMinutes: 50, passScore: 70, tests: [] },
  { id: "yardimci_makine", name: "Yardımcı Makine Bakım ve Operasyon", examQuestionCount: 20, examDurationMinutes: 40, passScore: 70, tests: [] },
  { id: "ingilizce", name: "Denizcilik İngilizcesi", examQuestionCount: 20, examDurationMinutes: 40, passScore: 70, tests: [] }
];

// INITIAL_DATABASE + customDb birleştirerek her zaman taze etkin veritabanı kurar
function buildEffectiveDatabase() {
  const hasBaseDb = Boolean(window.INITIAL_DATABASE && Array.isArray(window.INITIAL_DATABASE.courses) && window.INITIAL_DATABASE.courses.length > 0);
  const baseClone = hasBaseDb
    ? JSON.parse(JSON.stringify(window.INITIAL_DATABASE))
    : { courses: JSON.parse(JSON.stringify(DEFAULT_COURSES_FALLBACK)) };

  // Kişisel olarak yüklenen ekstra dersler varsa ekle
  (customDb.addedCourses || []).forEach((extraCourse) => {
    if (extraCourse && extraCourse.id && !baseClone.courses.some((c) => c.id === extraCourse.id)) {
      baseClone.courses.push(JSON.parse(JSON.stringify(extraCourse)));
    }
  });

  baseClone.courses.forEach((course) => {
    // Güncel GOSS sınav kuralı: Her ders 20 soru; Ana Makine 50 dk, diğerleri 40 dk
    course.examQuestionCount = 20;
    course.examDurationMinutes = course.id === "ana_makine" ? 50 : 40;
    course.passScore = 70;
    const deletedTests = new Set(customDb.deletedTestIds[course.id] || []);
    course.tests = (course.tests || []).filter((t) => !deletedTests.has(t.id));

    // Kişinin eklediği testleri ekle
    const extraTests = customDb.addedTests[course.id] || [];
    extraTests.forEach((et) => {
      if (!deletedTests.has(et.id) && !course.tests.some((t) => t.id === et.id)) {
        course.tests.push(JSON.parse(JSON.stringify(et)));
      }
    });

    // Her test için soru ekleme, silme ve düzenlemeleri uygula
    course.tests.forEach((testObj) => {
      const deletedQs = new Set((customDb.deletedQuestions[testObj.id] || []).map(String));
      testObj.questions = (testObj.questions || []).filter((q) => !deletedQs.has(String(q.id)));

      const addedQs = customDb.addedQuestions[testObj.id] || [];
      addedQs.forEach((aq) => {
        if (!deletedQs.has(String(aq.id)) && !testObj.questions.some((q) => String(q.id) === String(aq.id))) {
          testObj.questions.push(JSON.parse(JSON.stringify(aq)));
        }
      });

      testObj.questions.forEach((q) => {
        const uid = `${testObj.id}_${q.id}`;
        const edit = customDb.editedQuestions[uid];
        if (edit) {
          q.soru = edit.soru;
          q.secenekler = edit.secenekler;
          q.dogru = edit.dogru;
          q.aciklama = edit.aciklama;
        }
      });
    });
  });

  appData = baseClone;

  // Geçerli ders ve test seçimini koru / doğrula
  if (!appData.courses.some((c) => c.id === currentCourseId)) {
    currentCourseId = appData.courses.length > 0 ? appData.courses[0].id : "";
  }
}

// ============================================================================
// 2. KULLANICI İSTATİSTİKLERİ, TERCİHLER VE SON KALINAN SORU
// ============================================================================
function getCourseStateKey(courseId) {
  return `goss_state_v2_${courseId}`;
}

function loadCourseState(courseId) {
  const raw = localStorage.getItem(getCourseStateKey(courseId));
  if (!raw) {
    return { answers: {}, status: {}, errorCounts: {}, stars: [] };
  }
  try {
    const parsed = JSON.parse(raw);
    return {
      answers: parsed.answers && typeof parsed.answers === "object" ? parsed.answers : {},
      status: parsed.status && typeof parsed.status === "object" ? parsed.status : {},
      errorCounts: parsed.errorCounts && typeof parsed.errorCounts === "object" ? parsed.errorCounts : {},
      stars: Array.isArray(parsed.stars) ? parsed.stars : []
    };
  } catch (e) {
    return { answers: {}, status: {}, errorCounts: {}, stars: [] };
  }
}

function saveCourseState(courseId, stateObj) {
  localStorage.setItem(getCourseStateKey(courseId), JSON.stringify(stateObj));
  pushProgressToCloud();
}

function loadExamHistory() {
  try {
    const raw = localStorage.getItem("goss_exam_history_v2");
    return raw ? JSON.parse(raw) : [];
  } catch (e) {
    return [];
  }
}

function saveExamHistory(list) {
  localStorage.setItem("goss_exam_history_v2", JSON.stringify(list));
  pushProgressToCloud();
}

function loadLastVisitedMap() {
  try {
    const raw = localStorage.getItem(LAST_VISITED_KEY);
    return raw ? JSON.parse(raw) : {};
  } catch (e) {
    return {};
  }
}

function getLastVisitedScopeKey() {
  return `${currentCourseId}__${currentMode}__${currentTestId}`;
}

function recordLastVisited(uniqueId, questionNumber) {
  const map = loadLastVisitedMap();
  const pool = getFilteredQuestionPool();
  const idx = pool.findIndex((item) => item.uniqueId === uniqueId);
  const nextItem = idx >= 0 && idx + 1 < pool.length ? pool[idx + 1] : null;

  const payload = {
    uniqueId,
    questionNumber,
    poolIndex: idx >= 0 ? idx : 0,
    nextUniqueId: nextItem ? nextItem.uniqueId : null,
    nextQuestionNumber: nextItem ? nextItem.id : null,
    timestamp: Date.now()
  };
  map[getLastVisitedScopeKey()] = payload;
  // Ayrıca son genel çalışma bilgisini tut (Ana Menü "Devam Et" butonu için)
  map.__globalLast = {
    courseId: currentCourseId,
    testId: currentTestId,
    mode: currentMode === "dashboard" || currentMode === "exam" ? "study" : currentMode,
    uniqueId,
    questionNumber,
    timestamp: Date.now()
  };
  localStorage.setItem(LAST_VISITED_KEY, JSON.stringify(map));
  updateGoToLastButtonState();
}

function loadPrefs() {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    return raw ? JSON.parse(raw) : {};
  } catch (e) {
    return {};
  }
}

function savePref(key, value) {
  const prefs = loadPrefs();
  prefs[key] = value;
  localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
}

// ============================================================================
// 3. UYGULAMA BAŞLATICI
// ============================================================================
document.addEventListener("DOMContentLoaded", async () => {
  applyInitialThemeAndLayout();
  loadLocalCustomDb();
  buildEffectiveDatabase();

  bindUIEvents();
  populateCourseSelectors();
  switchMode("dashboard");

  if (!window.INITIAL_DATABASE || !Array.isArray(window.INITIAL_DATABASE.courses) || window.INITIAL_DATABASE.courses.length === 0) {
    showToast("Uyarı: database.js dosyası bu klasörde bulunamadı. Soruların görünmesi için database.js dosyasını index.html yanına koyun.", "warn");
  }

  // Önce buluttaki güncel veriyi çek, ardından varsa eksik kalan eski yerel testleri güvenle ekle
  await initCloudSync();
  const migrated = await migrateLegacyIndexedDbIfNeeded();
  if (migrated) {
    populateCourseSelectors();
    refreshActiveScreen();
  }
});

function applyInitialThemeAndLayout() {
  const prefs = loadPrefs();

  // Tema (Varsayılan Konsept 3: Açık okuma alanı + koyu sol çekmece)
  if (prefs.theme === "dark") {
    document.body.classList.add("dark-mode");
  }
  updateThemeIcons();

  // Sayfa başına soru sayısı
  if ([10, 50, 100].includes(Number(prefs.pageSize))) {
    pageSize = Number(prefs.pageSize);
  }
  updatePageSizeButtons();

  // Arama modu tercihi
  if (["smart", "all", "exact"].includes(prefs.searchMode)) {
    searchMode = prefs.searchMode;
  }
  updateSearchOptionButtons();

  // Sol çekmece: Mobilde (<1100px) daima kapalı başlar; masaüstünde tercihi hatırlar
  const isMobile = window.innerWidth < 1100;
  if (isMobile || prefs.sidebarCollapsed === true) {
    document.body.classList.add("sidebar-collapsed");
  }
}

function updateThemeIcons() {
  const isDark = document.body.classList.contains("dark-mode");
  document.getElementById("themeIconMoon").classList.toggle("hidden", isDark);
  document.getElementById("themeIconSun").classList.toggle("hidden", !isDark);
}

function updatePageSizeButtons() {
  document.querySelectorAll(".seg-btn").forEach((btn) => {
    btn.classList.toggle("active", Number(btn.getAttribute("data-pagesize")) === pageSize);
  });
}

function updateSearchOptionButtons() {
  document.querySelectorAll("[data-searchmode]").forEach((btn) => {
    btn.classList.toggle("active", btn.getAttribute("data-searchmode") === searchMode);
  });
  document.querySelectorAll("[data-searchscope]").forEach((btn) => {
    btn.classList.toggle("active", btn.getAttribute("data-searchscope") === searchScope);
  });
}

let lockedScrollY = 0;
let isBodyScrollLocked = false;

function isMobileViewport() {
  return window.innerWidth < 1100;
}

function syncBodyScrollLock(resetScrollToTop = false) {
  const leftOpenOnMobile = isMobileViewport() && !document.body.classList.contains("sidebar-collapsed");
  const rightDrawer = document.getElementById("rightResetDrawer");
  const rightOpen = Boolean(rightDrawer && rightDrawer.classList.contains("open"));
  const anyModalOpen = Boolean(document.querySelector(".modal-overlay:not(.hidden)"));
  const shouldLock = leftOpenOnMobile || rightOpen || anyModalOpen;

  if (shouldLock && !isBodyScrollLocked) {
    lockedScrollY = window.scrollY || window.pageYOffset || 0;
    isBodyScrollLocked = true;
    document.documentElement.classList.add("scroll-locked");
    document.body.classList.add("scroll-locked");
    document.body.style.top = `-${lockedScrollY}px`;
  } else if (!shouldLock && isBodyScrollLocked) {
    isBodyScrollLocked = false;
    document.documentElement.classList.remove("scroll-locked");
    document.body.classList.remove("scroll-locked");
    document.body.style.top = "";
    window.scrollTo({ top: resetScrollToTop ? 0 : lockedScrollY, behavior: "instant" });
  }
}

function openLeftSidebar() {
  document.body.classList.remove("sidebar-collapsed");
  if (isMobileViewport()) {
    document.getElementById("drawerBackdrop").classList.remove("hidden");
  } else {
    savePref("sidebarCollapsed", false);
  }
  syncBodyScrollLock(false);
}

function closeLeftSidebar(resetScrollToTop = false) {
  document.body.classList.add("sidebar-collapsed");
  if (!document.getElementById("rightResetDrawer").classList.contains("open")) {
    document.getElementById("drawerBackdrop").classList.add("hidden");
  }
  if (!isMobileViewport()) {
    savePref("sidebarCollapsed", true);
  }
  syncBodyScrollLock(resetScrollToTop);
}

function toggleLeftSidebar() {
  if (document.body.classList.contains("sidebar-collapsed")) {
    openLeftSidebar();
  } else {
    closeLeftSidebar();
  }
}

function openRightResetDrawer() {
  updateResetDrawerCounts();
  document.getElementById("rightResetDrawer").classList.add("open");
  document.getElementById("drawerBackdrop").classList.remove("hidden");
  syncBodyScrollLock(false);
}

function closeRightResetDrawer() {
  document.getElementById("rightResetDrawer").classList.remove("open");
  const leftOpenOnMobile = isMobileViewport() && !document.body.classList.contains("sidebar-collapsed");
  if (!leftOpenOnMobile) {
    document.getElementById("drawerBackdrop").classList.add("hidden");
  }
  syncBodyScrollLock(false);
}

function bindUIEvents() {
  // Tema Değiştir (Tek, temiz buton)
  document.getElementById("themeToggleBtn").addEventListener("click", () => {
    const isDark = document.body.classList.toggle("dark-mode");
    savePref("theme", isDark ? "dark" : "light");
    updateThemeIcons();
  });

  // Sol Çekmece Kontrolleri
  document.getElementById("topbarMenuBtn").addEventListener("click", toggleLeftSidebar);
  document.getElementById("leftEdgeHandle").addEventListener("click", openLeftSidebar);
  document.getElementById("closeLeftSidebarBtn").addEventListener("click", () => closeLeftSidebar(false));
  document.getElementById("brandHomeBtn").addEventListener("click", () => {
    if (isMobileViewport()) closeLeftSidebar(true);
    switchMode("dashboard");
  });

  // Sağ Sıfırlama Çekmecesi Kontrolleri
  document.getElementById("rightEdgeHandle").addEventListener("click", openRightResetDrawer);
  document.getElementById("openRightDrawerTopBtn").addEventListener("click", openRightResetDrawer);
  document.getElementById("closeRightDrawerBtn").addEventListener("click", closeRightResetDrawer);

  // Backdrop Tıklama
  document.getElementById("drawerBackdrop").addEventListener("click", () => {
    closeRightResetDrawer();
    if (isMobileViewport()) closeLeftSidebar();
  });

  // ESC ile çekmece / modal / custom dropdown kapatma
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      closeAllCustomSelects();
      closeRightResetDrawer();
      closeUploadModal();
      closeAddQuestionModal();
      closeEditModal();
      closeSyncModal();
      closePromptModal();
      closeImportDbModal();
    }
  });

  // Dışarı tıklayınca özel açılır listeleri kapat
  document.addEventListener("click", (e) => {
    if (!e.target.closest(".custom-select")) {
      closeAllCustomSelects();
    }
  });

  initCustomSelectTriggers();

  // Akordeon Menü Daralt / Genişlet
  document.querySelectorAll(".accordion-trigger").forEach((trigger) => {
    trigger.addEventListener("click", () => {
      trigger.closest(".nav-accordion").classList.toggle("open");
    });
  });

  // Navigasyon Modları
  document.querySelectorAll("[data-mode]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const targetMode = btn.getAttribute("data-mode");
      if (isMobileViewport()) closeLeftSidebar(true);
      switchMode(targetMode);
    });
  });

  // Ekran boyutu değiştiğinde (mobil <-> masaüstü) scroll kilidini ve backdrop'ı eşitle
  window.addEventListener("resize", () => {
    const rightOpen = document.getElementById("rightResetDrawer").classList.contains("open");
    if (!isMobileViewport() && !rightOpen) {
      document.getElementById("drawerBackdrop").classList.add("hidden");
    }
    syncBodyScrollLock(false);
  });

  // Ana Menü Hızlı Devam Et
  document.getElementById("quickResumeStudyBtn").addEventListener("click", () => {
    const map = loadLastVisitedMap();
    if (map.__globalLast && getCourseById(map.__globalLast.courseId)) {
      currentCourseId = map.__globalLast.courseId;
      document.getElementById("courseSelect").value = currentCourseId;
      syncCustomSelect("courseSelect");
      switchMode(map.__globalLast.mode || "study");
      if (map.__globalLast.testId && currentMode === "study") {
        const course = getCourseById(currentCourseId);
        if (course && course.tests.some((t) => t.id === map.__globalLast.testId)) {
          currentTestId = map.__globalLast.testId;
          document.getElementById("testSelect").value = currentTestId;
          syncCustomSelect("testSelect");
          refreshActiveScreen();
        }
      }
      setTimeout(() => jumpToLastQuestion(true), 60);
    } else {
      switchMode("study");
    }
  });

  // Ders & Test Değişimi
  document.getElementById("courseSelect").addEventListener("change", (e) => {
    currentCourseId = e.target.value;
    currentPage = 1;
    lockedScrollY = 0;
    currentErrorOrderIds = [];
    populateTestSelector();
    refreshActiveScreen();
  });

  document.getElementById("testSelect").addEventListener("change", (e) => {
    currentTestId = e.target.value;
    currentPage = 1;
    lockedScrollY = 0;
    currentErrorOrderIds = [];
    refreshActiveScreen();
  });

  // Arama Çubuğu (120ms debounce ile 1800+ soruda sıfır kasma)
  const searchInput = document.getElementById("searchInput");
  const clearSearchBtn = document.getElementById("clearSearchBtn");
  searchInput.addEventListener("input", (e) => {
    searchQuery = e.target.value.trim();
    currentPage = 1;
    clearSearchBtn.classList.toggle("hidden", searchQuery.length === 0);
    clearTimeout(searchDebounceTimer);
    searchDebounceTimer = setTimeout(() => {
      renderQuestionListScreen();
    }, 120);
  });
  clearSearchBtn.addEventListener("click", () => {
    clearTimeout(searchDebounceTimer);
    searchInput.value = "";
    searchQuery = "";
    currentPage = 1;
    clearSearchBtn.classList.add("hidden");
    renderQuestionListScreen();
  });

  // Arama Modu (Akıllı / Tüm Kelimeler / Birebir)
  document.querySelectorAll("[data-searchmode]").forEach((btn) => {
    btn.addEventListener("click", () => {
      searchMode = btn.getAttribute("data-searchmode");
      currentPage = 1;
      savePref("searchMode", searchMode);
      updateSearchOptionButtons();
      if (searchQuery.length > 0) renderQuestionListScreen();
    });
  });

  // Arama Kapsamı (Bu Test / Tüm Ders)
  document.querySelectorAll("[data-searchscope]").forEach((btn) => {
    btn.addEventListener("click", () => {
      searchScope = btn.getAttribute("data-searchscope");
      currentPage = 1;
      updateSearchOptionButtons();
      if (searchQuery.length > 0) renderQuestionListScreen();
    });
  });

  // Sayfa Boyutu (1-10 / 1-50 / 1-100)
  document.querySelectorAll(".seg-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      pageSize = Number(btn.getAttribute("data-pagesize"));
      currentPage = 1;
      savePref("pageSize", pageSize);
      updatePageSizeButtons();
      renderQuestionListScreen();
    });
  });

  // Son Kaldığın Soruya Git
  document.getElementById("goToLastQuestionBtn").addEventListener("click", () => jumpToLastQuestion(false));

  // Yıldızlı Sorular Tepesindeki İşaretleri Sıfırla & Yıldızları Kaldır Butonları
  document.getElementById("resetStarredTopBtn").addEventListener("click", resetStarredMarksOnly);
  document.getElementById("clearStarredTopBtn").addEventListener("click", clearScopedStarsOnly);
  document.getElementById("resetErrorScopeBtn").addEventListener("click", resetActiveErrorScope);
  document.getElementById("resetCourseToggleBtn").addEventListener("click", () => {
    document.getElementById("resetCourseAccordion").classList.toggle("open");
  });

  // Yukarı Çık Butonu
  const scrollTopBtn = document.getElementById("scrollTopBtn");
  window.addEventListener("scroll", () => {
    scrollTopBtn.classList.toggle("hidden", window.scrollY < 280);
  }, { passive: true });
  scrollTopBtn.addEventListener("click", () => {
    window.scrollTo({ top: 0, behavior: "smooth" });
  });

  // Sağ Çekmece Sıfırlama Butonları (Net ve Hata-Siz)
  document.getElementById("resetTestWrongsBtn").addEventListener("click", () => resetTestByStatus("wrong"));
  document.getElementById("resetTestCorrectsBtn").addEventListener("click", () => resetTestByStatus("correct"));
  document.getElementById("resetTestRevealedBtn").addEventListener("click", () => resetTestByStatus("revealed"));
  document.getElementById("resetActiveTestBtn").addEventListener("click", resetActiveTestMarksOnly);
  document.getElementById("resetStarredMarksBtn").addEventListener("click", resetStarredMarksOnly);
  document.getElementById("clearCourseStarsBtn").addEventListener("click", clearScopedStarsOnly);
  document.getElementById("resetCourseWrongsBtn").addEventListener("click", resetCourseWrongsOnly);
  document.getElementById("resetCourseMarksBtn").addEventListener("click", resetCourseMarksKeepStars);
  document.getElementById("resetCourseAllBtn").addEventListener("click", resetEntireCourseComplete);

  // JSON Prompt Butonları
  document.getElementById("jsonPromptBtn").addEventListener("click", openAndCopyJsonPrompt);
  document.getElementById("sidebarJsonPromptBtn").addEventListener("click", () => {
    if (isMobileViewport()) closeLeftSidebar();
    openAndCopyJsonPrompt();
  });
  document.getElementById("closePromptModalBtn").addEventListener("click", closePromptModal);
  document.getElementById("closePromptFooterBtn").addEventListener("click", closePromptModal);
  document.getElementById("copyPromptAgainBtn").addEventListener("click", () => copyTextToClipboard(JSON_CONVERTER_PROMPT, "JSON Prompt panoya kopyalandı!"));

  // Yeni Test Ekleme Modalı
  document.getElementById("openUploadModalBtn").addEventListener("click", openUploadModal);
  document.getElementById("closeUploadModalBtn").addEventListener("click", closeUploadModal);
  document.getElementById("cancelUploadBtn").addEventListener("click", closeUploadModal);
  document.getElementById("confirmUploadBtn").addEventListener("click", handleAddNewTest);

  // Mevcut Teste Soru Ekleme Modalı
  document.getElementById("openAddQuestionModalBtn").addEventListener("click", openAddQuestionModal);
  document.getElementById("toolbarAddQuestionBtn").addEventListener("click", openAddQuestionModal);
  document.getElementById("closeAddQuestionModalBtn").addEventListener("click", closeAddQuestionModal);
  document.getElementById("cancelAddQuestionBtn").addEventListener("click", closeAddQuestionModal);
  document.getElementById("confirmAddQuestionBtn").addEventListener("click", handleConfirmAddQuestion);
  document.querySelectorAll(".modal-tab").forEach((tab) => {
    tab.addEventListener("click", () => {
      addQuestionTab = tab.getAttribute("data-tab");
      document.querySelectorAll(".modal-tab").forEach((t) => t.classList.toggle("active", t === tab));
      document.getElementById("addQSinglePane").classList.toggle("hidden", addQuestionTab !== "single");
      document.getElementById("addQBulkPane").classList.toggle("hidden", addQuestionTab !== "bulk");
    });
  });

  // Seçili Testi Silme
  document.getElementById("deleteTestBtn").addEventListener("click", handleDeleteCurrentTest);

  // Canlı Soru Düzenleme Modalı
  document.getElementById("closeEditModalBtn").addEventListener("click", closeEditModal);
  document.getElementById("cancelEditBtn").addEventListener("click", closeEditModal);
  document.getElementById("saveEditQuestionBtn").addEventListener("click", handleSaveEditedQuestion);
  document.getElementById("deleteEditedQuestionBtn").addEventListener("click", () => {
    if (editingTarget) {
      const target = { ...editingTarget };
      closeEditModal();
      handleDeleteSingleQuestion(target.courseId, target.testId, target.questionId);
    }
  });

  // Dışa Aktarma & Veritabanı Yükleme
  document.getElementById("exportDatabaseBtn").addEventListener("click", exportDatabaseJS);
  document.getElementById("exportCurrentTestBtn").addEventListener("click", exportSelectedTestJSON);
  document.getElementById("openImportDbModalBtn").addEventListener("click", () => {
    if (isMobileViewport()) closeLeftSidebar();
    openImportDbModal();
  });
  document.getElementById("closeImportDbModalBtn").addEventListener("click", closeImportDbModal);
  document.getElementById("cancelImportDbBtn").addEventListener("click", closeImportDbModal);
  document.getElementById("importDbFile").addEventListener("change", handleImportDbFileSelected);
  document.getElementById("confirmImportDbBtn").addEventListener("click", handleConfirmImportDb);

  // Cihaz Eşleme Modalı
  document.getElementById("cloudSyncBtn").addEventListener("click", openSyncModal);
  document.getElementById("sidebarSyncBtn").addEventListener("click", () => {
    if (isMobileViewport()) closeLeftSidebar();
    openSyncModal();
  });
  document.getElementById("closeSyncModalBtn").addEventListener("click", closeSyncModal);
  document.getElementById("copySyncCodeBtn").addEventListener("click", () => {
    copyTextToClipboard(getOrCreateSyncCode(), "Eşleme kodu kopyalandı!");
  });
  document.getElementById("applySyncCodeBtn").addEventListener("click", handleApplyNewSyncCode);
  document.getElementById("forcePullSyncBtn").addEventListener("click", async () => {
    await pullAllFromCloud(getOrCreateSyncCode(), true);
    closeSyncModal();
  });
  document.getElementById("forcePushSyncBtn").addEventListener("click", async () => {
    const r1 = await pushProgressToCloud();
    const r2 = await pushCustomDbToCloud();
    if (r1.ok && r2.ok) {
      showToast(`Bu cihazdaki veriler ve ${countCustomTests(customDb)} özel test buluta yazıldı.`, "success");
      closeSyncModal();
    } else {
      const msg = !r2.ok ? r2.message : r1.message;
      showToast(`Buluta yazılamadı: ${msg}`, "error");
    }
  });

  // Deneme Sınavı
  document.getElementById("startExamNowBtn").addEventListener("click", startTimedExam);
  document.getElementById("finishExamBtn").addEventListener("click", () => finishTimedExam(false));
  document.getElementById("clearExamHistoryBtn").addEventListener("click", () => {
    if (confirm("Tüm deneme sınavı geçmişi silinsin mi?")) {
      saveExamHistory([]);
      renderDashboard();
      showToast("Deneme sınavı geçmişi temizlendi.", "success");
    }
  });
}

// ============================================================================
// 4. DERS, TEST SEÇİCİLERİ VE MOD GEÇİŞİ
// ============================================================================
function getCourseById(courseId) {
  return (appData && appData.courses || []).find((c) => c.id === courseId);
}

function getTestById(courseId, testId) {
  const c = getCourseById(courseId);
  if (!c) return null;
  return (c.tests || []).find((t) => t.id === testId) || null;
}

function populateCourseSelectors() {
  const select = document.getElementById("courseSelect");
  const uploadSelect = document.getElementById("uploadCourseSelect");
  select.innerHTML = "";
  uploadSelect.innerHTML = "";

  (appData.courses || []).forEach((c) => {
    const o1 = document.createElement("option");
    o1.value = c.id;
    o1.textContent = c.name;
    select.appendChild(o1);

    const o2 = document.createElement("option");
    o2.value = c.id;
    o2.textContent = c.name;
    uploadSelect.appendChild(o2);
  });

  if (currentCourseId) select.value = currentCourseId;
  syncCustomSelect("courseSelect");
  syncCustomSelect("uploadCourseSelect");
  populateTestSelector();
}

function populateTestSelector() {
  const testSelect = document.getElementById("testSelect");
  testSelect.innerHTML = "";
  const course = getCourseById(currentCourseId);
  if (!course) return;

  if (currentMode === "errors" || currentMode === "stars") {
    const optAll = document.createElement("option");
    optAll.value = "ALL_COMBINED";
    optAll.textContent = "Tüm Testler (Birleşik Havuz)";
    testSelect.appendChild(optAll);
  }

  course.tests.forEach((t) => {
    const opt = document.createElement("option");
    opt.value = t.id;
    opt.textContent = `${t.name} (${t.questions.length} Soru)`;
    testSelect.appendChild(opt);
  });

  const validValues = Array.from(testSelect.options).map((o) => o.value);
  if (currentMode === "errors" || currentMode === "stars") {
    if (!validValues.includes(currentTestId)) currentTestId = "ALL_COMBINED";
  } else {
    if (!validValues.includes(currentTestId)) {
      currentTestId = course.tests.length > 0 ? course.tests[0].id : "";
    }
  }
  testSelect.value = currentTestId;
  syncCustomSelect("testSelect");
}

function switchMode(mode) {
  if (activeExam.timerInterval && mode !== "exam") {
    if (!confirm("Aktif deneme sınavından çıkarsanız sınav iptal olur. Çıkmak istiyor musunuz?")) {
      return;
    }
    clearInterval(activeExam.timerInterval);
    activeExam.timerInterval = null;
  }

  currentMode = mode;
  currentPage = 1;
  currentErrorOrderIds = [];

  document.querySelectorAll("[data-mode]").forEach((el) => {
    el.classList.toggle("active", el.getAttribute("data-mode") === mode);
  });

  // Soru çöz alt modlarından biri seçildiyse akordeonu açık tut
  if (["study", "exam", "errors", "stars"].includes(mode)) {
    const solveAcc = document.querySelector('.nav-accordion[data-accordion="solve"]');
    if (solveAcc) solveAcc.classList.add("open");
  }

  populateTestSelector();
  refreshActiveScreen();
  window.scrollTo({ top: 0, behavior: "auto" });
}

function refreshActiveScreen() {
  const dashView = document.getElementById("dashboardView");
  const qView = document.getElementById("questionsView");
  const examView = document.getElementById("examView");
  const testSelectWrap = document.getElementById("testSelectWrap");

  dashView.classList.add("hidden");
  qView.classList.add("hidden");
  examView.classList.add("hidden");

  updateSidebarStatsAndHeader();
  updateResetDrawerCounts();

  const isExam = currentMode === "exam";
  document.getElementById("rightEdgeHandle").classList.toggle("hidden", isExam);
  document.getElementById("openRightDrawerTopBtn").classList.toggle("hidden", isExam);
  if (isExam) closeRightResetDrawer();

  if (currentMode === "dashboard") {
    testSelectWrap.classList.remove("hidden");
    dashView.classList.remove("hidden");
    renderDashboard();
  } else if (isExam) {
    testSelectWrap.classList.add("hidden");
    examView.classList.remove("hidden");
    renderExamSetup();
  } else {
    testSelectWrap.classList.remove("hidden");
    qView.classList.remove("hidden");
    renderQuestionListScreen();
  }
}

// ============================================================================
// 5. SOL ÇEKMECE İSTATİSTİK VE ÜST BAR BREADCRUMB GÜNCELLEME
// ============================================================================
function getQuestionsForScope(courseId, testId) {
  const course = getCourseById(courseId);
  if (!course) return [];

  const list = [];
  if (testId === "ALL_COMBINED" || !testId) {
    course.tests.forEach((t) => {
      t.questions.forEach((q) => {
        list.push({
          ...q,
          courseId: course.id,
          courseName: course.name,
          testId: t.id,
          testName: t.name,
          uniqueId: `${t.id}_${q.id}`
        });
      });
    });
  } else {
    const testObj = course.tests.find((t) => t.id === testId);
    if (testObj) {
      testObj.questions.forEach((q) => {
        list.push({
          ...q,
          courseId: course.id,
          courseName: course.name,
          testId: testObj.id,
          testName: testObj.name,
          uniqueId: `${testObj.id}_${q.id}`
        });
      });
    }
  }
  return list;
}

function updateSidebarStatsAndHeader() {
  const course = getCourseById(currentCourseId);
  if (!course) return;
  const state = loadCourseState(currentCourseId);

  // Seçili havuz istatistikleri
  const pool = getQuestionsForScope(currentCourseId, currentMode === "dashboard" ? "ALL_COMBINED" : currentTestId);
  let c = 0, w = 0, r = 0, s = 0;
  pool.forEach((q) => {
    const st = state.status[q.uniqueId];
    if (st === "correct") c++;
    else if (st === "wrong") w++;
    else if (st === "revealed") r++;
    if (state.stars.includes(q.uniqueId)) s++;
  });

  const total = pool.length;
  const pct = total > 0 ? Math.round(((c + w) / total) * 100) : 0;

  document.getElementById("sidebarActiveCourse").textContent = course.name;
  const testObj = getTestById(currentCourseId, currentTestId);
  document.getElementById("sidebarActiveTest").textContent =
    currentMode === "dashboard"
      ? `Tüm Ders (${course.tests.length} Test)`
      : (currentTestId === "ALL_COMBINED" ? "Tüm Testler (Birleşik)" : (testObj ? testObj.name : "Test Seçilmedi"));

  document.getElementById("sidebarProgressPct").textContent = `%${pct}`;
  document.getElementById("sidebarProgressBar").style.width = `${pct}%`;

  document.getElementById("statCorrect").textContent = c;
  document.getElementById("statWrong").textContent = w;
  document.getElementById("statRevealed").textContent = r;
  document.getElementById("statStar").textContent = s;

  // Ders genelinde hata & yıldız sayıları (sol menü rozetleri)
  const fullCoursePool = getQuestionsForScope(currentCourseId, "ALL_COMBINED");
  let courseWrongs = 0, courseStars = 0;
  fullCoursePool.forEach((q) => {
    if (state.status[q.uniqueId] === "wrong") courseWrongs++;
    if (state.stars.includes(q.uniqueId)) courseStars++;
  });
  document.getElementById("navErrorCount").textContent = courseWrongs;
  document.getElementById("navStarCount").textContent = courseStars;

  // Üst bar breadcrumb
  const modeNames = {
    dashboard: "Ana Menü",
    study: "Serbest Çözüm",
    exam: "Deneme Sınavı",
    errors: "Yanlış Sorular",
    stars: "Yıldızlı Sorular"
  };

  if (currentMode === "dashboard") {
    document.getElementById("crumbCourse").textContent = "GOSS";
    document.getElementById("crumbContext").textContent = "Ana Menü";
  } else {
    document.getElementById("crumbCourse").textContent = course.name;
    const testSuffix = testObj && currentTestId !== "ALL_COMBINED" && currentMode !== "exam" ? ` • ${testObj.name}` : "";
    document.getElementById("crumbContext").textContent = `${modeNames[currentMode] || ""}${testSuffix}`;
  }
}

// ============================================================================
// 6. ANA MENÜ (DASHBOARD) — SADE KPI + DÜZENLİ TABLOLAR
// ============================================================================
function renderDashboard() {
  const kpiContainer = document.getElementById("dashboardKpis");
  const tbody = document.getElementById("dashboardCourseTableBody");
  tbody.innerHTML = "";

  let grandTotal = 0;
  let grandCorrect = 0;
  let grandWrong = 0;

  (appData.courses || []).forEach((course) => {
    const state = loadCourseState(course.id);
    let totalQ = 0, correct = 0, wrong = 0, starCount = 0;

    course.tests.forEach((t) => {
      t.questions.forEach((q) => {
        totalQ++;
        const uid = `${t.id}_${q.id}`;
        const st = state.status[uid];
        if (st === "correct") correct++;
        else if (st === "wrong") wrong++;
        if (state.stars.includes(uid)) starCount++;
      });
    });

    grandTotal += totalQ;
    grandCorrect += correct;
    grandWrong += wrong;

    const solved = correct + wrong;
    const accuracy = solved > 0 ? Math.round((correct / solved) * 100) : 0;

    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td class="course-name-cell">${escapeHTML(course.name)}</td>
      <td class="num-cell">${course.tests.length}</td>
      <td class="num-cell">${totalQ}</td>
      <td class="num-cell">${solved} / ${totalQ}</td>
      <td class="num-cell" style="color:var(--col-correct); font-weight:600;">${correct}</td>
      <td class="num-cell" style="color:var(--col-wrong); font-weight:600;">${wrong}</td>
      <td class="num-cell" style="color:var(--col-star); font-weight:600;">${starCount}</td>
      <td>
        <div class="rate-bar-inline">
          <div class="rate-track"><div class="rate-fill" style="width:${accuracy}%"></div></div>
          <span class="num-cell">%${accuracy}</span>
        </div>
      </td>
      <td>
        <div class="table-action-group">
          <button class="tbl-btn primary" data-quick-study="${course.id}">Çalış</button>
          <button class="tbl-btn" data-quick-errors="${course.id}">Hatalar</button>
        </div>
      </td>
    `;
    tbody.appendChild(tr);
  });

  // Tablo içi hızlı geçiş butonları
  tbody.querySelectorAll("[data-quick-study]").forEach((btn) => {
    btn.addEventListener("click", () => {
      currentCourseId = btn.getAttribute("data-quick-study");
      document.getElementById("courseSelect").value = currentCourseId;
      syncCustomSelect("courseSelect");
      switchMode("study");
    });
  });

  tbody.querySelectorAll("[data-quick-errors]").forEach((btn) => {
    btn.addEventListener("click", () => {
      currentCourseId = btn.getAttribute("data-quick-errors");
      document.getElementById("courseSelect").value = currentCourseId;
      syncCustomSelect("courseSelect");
      switchMode("errors");
    });
  });

  // Üst KPI Şeridi
  const grandSolved = grandCorrect + grandWrong;
  const grandAccuracy = grandSolved > 0 ? Math.round((grandCorrect / grandSolved) * 100) : 0;
  kpiContainer.innerHTML = `
    <div class="kpi-tile">
      <div class="kpi-label">Toplam Soru Havuzu</div>
      <div class="kpi-value">${grandTotal}</div>
    </div>
    <div class="kpi-tile">
      <div class="kpi-label">Çözülen Soru</div>
      <div class="kpi-value accent">${grandSolved}</div>
    </div>
    <div class="kpi-tile">
      <div class="kpi-label">Genel Doğruluk</div>
      <div class="kpi-value correct">%${grandAccuracy}</div>
    </div>
    <div class="kpi-tile">
      <div class="kpi-label">Aktif Hata Havuzu</div>
      <div class="kpi-value wrong">${grandWrong}</div>
    </div>
  `;

  // Sınav Geçmişi Tablosu
  const examBody = document.getElementById("examHistoryBody");
  const history = loadExamHistory();
  examBody.innerHTML = "";

  if (history.length === 0) {
    examBody.innerHTML = `<tr><td colspan="6" class="muted-text" style="text-align:center; padding:20px;">Henüz tamamlanmış deneme sınavı yok.</td></tr>`;
    return;
  }

  history.slice().reverse().forEach((item) => {
    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td class="num-cell">${escapeHTML(item.date)}</td>
      <td class="course-name-cell">${escapeHTML(item.courseName)}</td>
      <td>${item.examType === "smart" ? "Akıllı (%35 Hata)" : "Standart Karma"}</td>
      <td class="num-cell">${item.correct} / ${item.wrong} / ${item.empty}</td>
      <td class="num-cell"><strong>${item.score}</strong></td>
      <td><span class="status-badge ${item.passed ? "pass" : "fail"}">${item.passed ? "GEÇTİ" : "KALDI"}</span></td>
    `;
    examBody.appendChild(tr);
  });
}

// ============================================================================
// 7. SORU LİSTELEME, SAYFALAMA (1-10 / 1-50 / 1-100) VE SON KALINAN SORU
// ============================================================================
const SEARCH_STOPWORDS = new Set([
  "ve", "ile", "bir", "bu", "su", "da", "de", "ki", "mi", "mu", "ne", "ya", "en", "icin", "gibi", "daha", "cok",
  "the", "of", "in", "to", "a", "an", "is", "are", "was", "were", "for", "on", "at", "by", "as", "or", "be", "it", "that", "this", "which", "what"
]);

function normalizeSearchText(str) {
  return String(str || "")
    .replace(/İ/g, "i")
    .replace(/I/g, "ı")
    .toLocaleLowerCase("tr-TR")
    .replace(/ç/g, "c")
    .replace(/ğ/g, "g")
    .replace(/ı/g, "i")
    .replace(/ö/g, "o")
    .replace(/ş/g, "s")
    .replace(/ü/g, "u")
    .replace(/[âàá]/g, "a")
    .replace(/[îìí]/g, "i")
    .replace(/[ûùú]/g, "u")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function getQuestionSearchIndex(q) {
  const sig = `${q.soru.length}|${(q.secenekler || []).length}|${(q.aciklama || "").length}|${q.soru.slice(0, 20)}`;
  const cached = searchIndexCache.get(q.uniqueId);
  if (cached && cached.sig === sig) return cached;

  const normSoru = normalizeSearchText(q.soru);
  const normOpts = normalizeSearchText((q.secenekler || []).join(" "));
  const normExp = normalizeSearchText(q.aciklama || "");
  const normAll = `${normSoru} ${normOpts} ${normExp}`.trim();

  const soruWords = normSoru ? Array.from(new Set(normSoru.split(" "))) : [];
  const optsWords = normOpts ? Array.from(new Set(normOpts.split(" "))) : [];
  const expWords = normExp ? Array.from(new Set(normExp.split(" "))) : [];

  const entry = { sig, normSoru, normOpts, normExp, normAll, soruWords, optsWords, expWords };
  searchIndexCache.set(q.uniqueId, entry);
  return entry;
}

// Damerau-Levenshtein (eksik harf, fazla harf, yanlış harf ve bitişik harf yer değiştirmesi = 1 hata)
function boundedEditDistance(a, b, maxDist) {
  const lenA = a.length;
  const lenB = b.length;
  if (Math.abs(lenA - lenB) > maxDist) return maxDist + 1;
  if (a === b) return 0;

  let prevPrev = new Int16Array(lenB + 1);
  let prev = new Int16Array(lenB + 1);
  let curr = new Int16Array(lenB + 1);

  for (let j = 0; j <= lenB; j++) prev[j] = j;

  for (let i = 1; i <= lenA; i++) {
    curr[0] = i;
    let rowMin = curr[0];
    const chA = a.charCodeAt(i - 1);

    for (let j = 1; j <= lenB; j++) {
      const cost = chA === b.charCodeAt(j - 1) ? 0 : 1;
      let val = prev[j] + 1; // silme
      const ins = curr[j - 1] + 1; // ekleme
      const sub = prev[j - 1] + cost; // değiştirme
      if (ins < val) val = ins;
      if (sub < val) val = sub;

      if (i > 1 && j > 1 && chA === b.charCodeAt(j - 2) && a.charCodeAt(i - 2) === b.charCodeAt(j - 1)) {
        const trans = prevPrev[j - 2] + 1;
        if (trans < val) val = trans;
      }

      curr[j] = val;
      if (val < rowMin) rowMin = val;
    }

    if (rowMin > maxDist) return maxDist + 1;

    const tmp = prevPrev;
    prevPrev = prev;
    prev = curr;
    curr = tmp;
  }

  return prev[lenB];
}

function scoreTokenInField(token, words, fullText, allowFuzzy) {
  if (!fullText) return 0;

  // 1. Tam kelime veya kelime başı eşleşmesi (en yüksek kalite)
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (w === token) return 1.0;
    if (w.startsWith(token)) return 0.9;
  }

  // 2. Kelime içi parça eşleşmesi (örn. "valf" -> "egzozvalfi" veya "seperat" -> "seperator")
  if (token.length >= 3 && fullText.includes(token)) return 0.78;

  // 3. Kullanıcı kelimenin sonuna fazladan ek/harf yazdıysa (örn. "seperatorler" vs "seperator")
  if (token.length >= 5) {
    for (let i = 0; i < words.length; i++) {
      const w = words[i];
      if (w.length >= 4 && token.startsWith(w)) return 0.76;
    }
  }

  if (!allowFuzzy || token.length < 4) return 0;

  // 4. Yazım hatası toleransı (4-6 harf: 1 hata, 7+ harf: 2 hata; Türkçe ekler için kök öneki kontrolü dahil)
  const maxDist = token.length >= 7 ? 2 : 1;
  let best = 0;
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (w.length < 3) continue;

    if (Math.abs(w.length - token.length) <= maxDist) {
      const d = boundedEditDistance(token, w, maxDist);
      if (d <= maxDist) {
        const s = d === 1 ? 0.66 : 0.56;
        if (s > best) best = s;
        if (best >= 0.66) return best;
      }
    }

    // Türkçe ek almış uzun kelimede yazım hatası (örn. "yaglma" vs "yaglama", "seperatru" vs "seperatoru")
    if (token.length >= 5 && w.length > token.length && w.charCodeAt(0) === token.charCodeAt(0)) {
      const prefixA = w.slice(0, token.length);
      const d1 = boundedEditDistance(token, prefixA, 1);
      if (d1 <= 1) return 0.64;
      if (w.length >= token.length + 1) {
        const prefixB = w.slice(0, token.length + 1);
        const d2 = boundedEditDistance(token, prefixB, 1);
        if (d2 <= 1) return 0.62;
      }
    }
  }

  return best;
}

function scoreTokenOnQuestion(token, idx, allowFuzzy) {
  const s1 = scoreTokenInField(token, idx.soruWords, idx.normSoru, allowFuzzy);
  if (s1 >= 0.9) return s1 * 1.4;
  const s2 = scoreTokenInField(token, idx.optsWords, idx.normOpts, allowFuzzy);
  const s3 = scoreTokenInField(token, idx.expWords, idx.normExp, allowFuzzy);
  return Math.max(s1 * 1.4, s2 * 1.0, s3 * 0.65);
}

function filterAndRankBySearch(pool, rawQuery) {
  const normQuery = normalizeSearchText(rawQuery);
  if (!normQuery) return pool;

  const idMatch = normQuery.match(/^(?:soru\s+)?(\d+)$/);
  const exactIdStr = idMatch ? idMatch[1] : null;

  // MOD 3: BİREBİR ARAMA
  if (searchMode === "exact") {
    const exactMatches = [];
    pool.forEach((q, origIdx) => {
      const idx = getQuestionSearchIndex(q);
      const isId = exactIdStr && String(q.id) === exactIdStr;
      const inSoru = idx.normSoru.includes(normQuery);
      const inOpts = idx.normOpts.includes(normQuery);
      const inExp = idx.normExp.includes(normQuery);
      if (isId || inSoru || inOpts || inExp) {
        const score = (isId ? 1000 : 0) + (inSoru ? 100 : 0) + (inOpts ? 50 : 0) + (inExp ? 20 : 0);
        exactMatches.push({ q, score, origIdx });
      }
    });
    exactMatches.sort((a, b) => b.score - a.score || a.origIdx - b.origIdx);
    return exactMatches.map((x) => x.q);
  }

  // Kelimelere ayır (tekrarları temizle)
  const rawTokens = Array.from(new Set(normQuery.split(" ").filter(Boolean)));
  if (rawTokens.length === 0) return pool;

  // MOD 2: TÜM KELİMELER (Sıradan bağımsız, yazılan tüm kelimelerin bir arada geçtiği sorular)
  if (searchMode === "all") {
    const allMatches = [];
    pool.forEach((q, origIdx) => {
      const idx = getQuestionSearchIndex(q);
      if (exactIdStr && String(q.id) === exactIdStr) {
        allMatches.push({ q, score: 1000, origIdx });
        return;
      }
      let totalScore = 0;
      for (let i = 0; i < rawTokens.length; i++) {
        const tScore = scoreTokenOnQuestion(rawTokens[i], idx, true);
        if (tScore <= 0) return; // Her kelime mutlaka eşleşmeli
        totalScore += tScore;
      }
      if (idx.normSoru.includes(normQuery)) totalScore += 60;
      else if (idx.normOpts.includes(normQuery)) totalScore += 30;
      allMatches.push({ q, score: totalScore, origIdx });
    });
    allMatches.sort((a, b) => b.score - a.score || a.origIdx - b.origIdx);
    return allMatches.map((x) => x.q);
  }

  // MOD 1: AKILLI ARAMA (Varsayılan — Yazım hatası + fazla/eksik kelime toleransı + skora göre sıralama)
  let tokens = rawTokens;
  if (rawTokens.length >= 3) {
    const meaningful = rawTokens.filter((t) => t.length >= 2 && !SEARCH_STOPWORDS.has(t));
    if (meaningful.length >= 2) tokens = meaningful;
  }

  // Kaç kelimenin eşleşmesi gerekiyor?
  // 1 kelime -> 1/1 | 2 kelime -> 2/2 | 3 kelime -> en az 2/3 | 4+ kelime (cümle) -> en az %55
  let minRequired = tokens.length;
  if (tokens.length === 3) minRequired = 2;
  else if (tokens.length >= 4) minRequired = Math.max(2, Math.ceil(tokens.length * 0.55));

  const ranked = [];
  pool.forEach((q, origIdx) => {
    const idx = getQuestionSearchIndex(q);
    let score = 0;

    if (exactIdStr && String(q.id) === exactIdStr) {
      score += 1000;
    }

    let matchedCount = 0;
    let tokenQualitySum = 0;
    for (let i = 0; i < tokens.length; i++) {
      const ts = scoreTokenOnQuestion(tokens[i], idx, true);
      if (ts > 0) {
        matchedCount++;
        tokenQualitySum += ts;
      }
    }

    if (score === 0 && matchedCount < minRequired) return;

    // Tam ifade bonusu
    if (tokens.length >= 2) {
      if (idx.normSoru.includes(normQuery)) score += 220;
      else if (idx.normOpts.includes(normQuery)) score += 130;
      else if (idx.normExp.includes(normQuery)) score += 60;
    }

    // Kapsama oranı (tüm kelimeleri eşleşenler kısmi eşleşenlerin her zaman üstünde çıkar)
    const coverage = matchedCount / tokens.length;
    score += coverage * 150 + tokenQualitySum * 25;

    ranked.push({ q, score, origIdx });
  });

  ranked.sort((a, b) => b.score - a.score || a.origIdx - b.origIdx);
  return ranked.map((x) => x.q);
}

function getFilteredQuestionPool() {
  const state = loadCourseState(currentCourseId);
  const effectiveTestId = (searchQuery.length > 0 && searchScope === "course") ? "ALL_COMBINED" : currentTestId;
  let pool = getQuestionsForScope(currentCourseId, effectiveTestId);

  if (currentMode === "errors") {
    pool = pool.filter((q) => state.status[q.uniqueId] === "wrong");
    // Sayfalamada tutarlı karışık sıra koru
    const poolMap = new Map(pool.map((q) => [q.uniqueId, q]));
    if (currentErrorOrderIds.length === 0) {
      const shuffled = [...pool];
      shuffleArray(shuffled);
      currentErrorOrderIds = shuffled.map((q) => q.uniqueId);
    } else {
      // Yeni eklenen hatalar varsa ekle, düşenleri çıkar
      const existingSet = new Set(currentErrorOrderIds);
      pool.forEach((q) => {
        if (!existingSet.has(q.uniqueId)) currentErrorOrderIds.push(q.uniqueId);
      });
      currentErrorOrderIds = currentErrorOrderIds.filter((uid) => poolMap.has(uid));
    }
    pool = currentErrorOrderIds.map((uid) => poolMap.get(uid)).filter(Boolean);
  } else if (currentMode === "stars") {
    pool = pool.filter((q) => state.stars.includes(q.uniqueId));
  }

  if (searchQuery.length > 0) {
    pool = filterAndRankBySearch(pool, searchQuery);
  }

  return pool;
}

function updateGoToLastButtonState() {
  const btn = document.getElementById("goToLastQuestionBtn");
  const label = document.getElementById("goToLastBtnLabel");
  if (!btn || !label) return;

  const map = loadLastVisitedMap();
  const entry = map[getLastVisitedScopeKey()];
  if (!entry) {
    label.textContent = "Son Kaldığın Soruya Git";
    return;
  }

  const pool = getFilteredQuestionPool();
  if (entry.uniqueId && pool.some((q) => q.uniqueId === entry.uniqueId)) {
    label.textContent = `Son Kaldığın Soruya Git (Soru ${entry.questionNumber})`;
  } else if (entry.nextUniqueId && pool.some((q) => q.uniqueId === entry.nextUniqueId)) {
    label.textContent = `Kaldığın Yerden Devam Et (Soru ${entry.nextQuestionNumber})`;
  } else if (typeof entry.poolIndex === "number" && pool.length > 0) {
    const fallbackQ = pool[Math.min(entry.poolIndex, pool.length - 1)];
    label.textContent = fallbackQ ? `Kaldığın Yerden Devam Et (Soru ${fallbackQ.id})` : "Son Kaldığın Soruya Git";
  } else {
    label.textContent = "Son Kaldığın Soruya Git";
  }
}

function renderQuestionListScreen() {
  const course = getCourseById(currentCourseId);
  if (!course) return;
  const state = loadCourseState(currentCourseId);
  const pool = getFilteredQuestionPool();

  const heading = document.getElementById("viewHeading");
  const subheading = document.getElementById("viewSubheading");
  const resetStarredTopBtn = document.getElementById("resetStarredTopBtn");
  const clearStarredTopBtn = document.getElementById("clearStarredTopBtn");
  const toolbarAddQBtn = document.getElementById("toolbarAddQuestionBtn");

  if (currentMode === "study") {
    const testObj = getTestById(currentCourseId, currentTestId);
    heading.textContent = testObj ? `${testObj.name} — Serbest Çözüm` : "Serbest Çözüm";
    subheading.textContent = `${course.name} • Sabit sıralı çalışma. Yanlış tıkladığın soruyu altındaki 'İşareti Sıfırla' ile tekil temizleyebilirsin.`;
    resetStarredTopBtn.classList.add("hidden");
    clearStarredTopBtn.classList.add("hidden");
  } else if (currentMode === "errors") {
    heading.textContent = "Yanlış Sorular (Hata Havuzu)";
    subheading.textContent = `${course.name} • Hata yapılan sorular tekrar borcu sıfırlanana kadar burada listelenir.`;
    resetStarredTopBtn.classList.add("hidden");
    clearStarredTopBtn.classList.add("hidden");
  } else if (currentMode === "stars") {
    heading.textContent = "Yıldızlı Sorular";
    subheading.textContent = `${course.name} • Yıldızladığın sorular. İşaretleri sıfırlayıp tekrar çözebilir veya yıldızları kaldırabilirsin.`;
    resetStarredTopBtn.classList.remove("hidden");
    clearStarredTopBtn.classList.remove("hidden");
  }

  // Teste soru ekle butonu sadece tekil bir test seçiliyken gösterilir
  const canAddQuestion = currentTestId && currentTestId !== "ALL_COMBINED" && Boolean(getTestById(currentCourseId, currentTestId));
  toolbarAddQBtn.classList.toggle("hidden", !canAddQuestion);

  const scopeGroupEl = document.getElementById("searchScopeGroup");
  if (scopeGroupEl) {
    scopeGroupEl.classList.toggle("hidden", currentTestId === "ALL_COMBINED" || !currentTestId);
  }
  updateSearchOptionButtons();

  updateGoToLastButtonState();
  const isCourseSearchActive = searchQuery.length > 0 && searchScope === "course" && currentTestId !== "ALL_COMBINED";
  document.getElementById("questionCountBadge").textContent = searchQuery.length > 0
    ? `${pool.length} Eşleşme${isCourseSearchActive ? " (Tüm Ders)" : ""}`
    : `${pool.length} Soru`;

  // Sayfalama Hesabı
  const totalPages = Math.max(1, Math.ceil(pool.length / pageSize));
  if (currentPage > totalPages) currentPage = totalPages;
  if (currentPage < 1) currentPage = 1;

  const startIdx = (currentPage - 1) * pageSize;
  const endIdx = Math.min(pool.length, startIdx + pageSize);
  const visibleSlice = pool.slice(startIdx, endIdx);

  renderPaginationBar(document.getElementById("paginationTop"), pool.length, startIdx, endIdx, totalPages, false);
  renderPaginationBar(document.getElementById("paginationBottom"), pool.length, startIdx, endIdx, totalPages, true);

  const container = document.getElementById("questionsContainer");
  container.innerHTML = "";

  if (visibleSlice.length === 0) {
    container.innerHTML = `
      <div class="empty-state-card">
        <strong>Bu görünümde gösterilecek soru bulunamadı.</strong>
        <p class="muted-text" style="margin-top:6px;">Arama filtresini temizleyebilir veya sol menüden farklı bir test seçebilirsin.</p>
      </div>
    `;
    return;
  }

  visibleSlice.forEach((q) => {
    container.appendChild(buildQuestionCard(q, state));
  });
}

function renderPaginationBar(targetEl, totalItems, startIdx, endIdx, totalPages, scrollToTopOnClick) {
  if (totalItems === 0) {
    targetEl.classList.add("hidden");
    return;
  }
  targetEl.classList.remove("hidden");

  const rangeText = `${startIdx + 1}–${endIdx} / ${totalItems} Soru • Sayfa ${currentPage}/${totalPages}`;

  // Sayfa numaralarını akıllı kısaltma ile üret
  const pages = [];
  if (totalPages <= 7) {
    for (let i = 1; i <= totalPages; i++) pages.push(i);
  } else {
    pages.push(1);
    if (currentPage > 3) pages.push("...");
    const startP = Math.max(2, currentPage - 1);
    const endP = Math.min(totalPages - 1, currentPage + 1);
    for (let i = startP; i <= endP; i++) pages.push(i);
    if (currentPage < totalPages - 2) pages.push("...");
    pages.push(totalPages);
  }

  targetEl.innerHTML = `
    <span class="page-info-text">${rangeText}</span>
    <div class="page-buttons">
      <button class="pg-btn" data-pg="${currentPage - 1}" ${currentPage === 1 ? "disabled" : ""}>‹ Önceki</button>
      ${pages.map((p) => {
        if (p === "...") return `<span class="pg-ellipsis">…</span>`;
        return `<button class="pg-btn ${p === currentPage ? "active" : ""}" data-pg="${p}">${p}</button>`;
      }).join("")}
      <button class="pg-btn" data-pg="${currentPage + 1}" ${currentPage === totalPages ? "disabled" : ""}>Sonraki ›</button>
    </div>
  `;

  targetEl.querySelectorAll(".pg-btn[data-pg]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const nextP = Number(btn.getAttribute("data-pg"));
      if (nextP >= 1 && nextP <= totalPages && nextP !== currentPage) {
        currentPage = nextP;
        renderQuestionListScreen();
        if (scrollToTopOnClick) {
          const anchor = document.getElementById("questionsView");
          const topY = anchor ? Math.max(0, anchor.offsetTop - 68) : 0;
          window.scrollTo({ top: topY, behavior: "smooth" });
        }
      }
    });
  });
}

// ANINDA IŞINLANMA + YUMUŞAK DURUŞ VE VURGU ANİMASYONU
function jumpToLastQuestion(silentIfMissing) {
  const pool = getFilteredQuestionPool();
  if (pool.length === 0) {
    if (!silentIfMissing) showToast("Bu görünümde soru bulunmuyor.", "warn");
    return;
  }

  const state = loadCourseState(currentCourseId);
  const map = loadLastVisitedMap();
  const saved = map[getLastVisitedScopeKey()];

  let targetIdx = -1;

  // 1. Öncelik: Bu görünümde kaydedilmiş son etkileşime girilen soru hâlâ havuzdaysa doğrudan ona git
  if (saved && saved.uniqueId) {
    targetIdx = pool.findIndex((q) => q.uniqueId === saved.uniqueId);
  }

  // 2. Öncelik (Özellikle Hata Havuzunda): Son çözülen soru doğru bilinip havuzdan çıktıysa, hemen arkasındaki soruya git
  if (targetIdx === -1 && saved && saved.nextUniqueId) {
    targetIdx = pool.findIndex((q) => q.uniqueId === saved.nextUniqueId);
  }

  // 3. Öncelik: Hata havuzunda sıradaki soru da silindiyse kaldığın sıra pozisyonuna odaklan
  if (targetIdx === -1 && saved && typeof saved.poolIndex === "number" && pool.length > 0) {
    targetIdx = Math.min(saved.poolIndex, pool.length - 1);
  }

  // 4. Yedek (Yalnızca Serbest ve Yıldızlı modda): Kayıt yoksa bu havuzda işaretlenmiş en son soruyu bul
  if (targetIdx === -1 && currentMode !== "errors") {
    for (let i = pool.length - 1; i >= 0; i--) {
      const uid = pool[i].uniqueId;
      if (state.answers[uid] || state.status[uid]) {
        targetIdx = i;
        break;
      }
    }
  }

  if (targetIdx === -1) {
    if (!silentIfMissing) {
      showToast(
        currentMode === "errors"
          ? "Hata havuzunda henüz bu oturumda çözülen bir soru yok."
          : "Bu testte henüz işaretlenmiş bir soru bulunmuyor.",
        "warn"
      );
    }
    return;
  }

  const targetQ = pool[targetIdx];
  const targetPage = Math.floor(targetIdx / pageSize) + 1;

  if (currentPage !== targetPage) {
    currentPage = targetPage;
    renderQuestionListScreen();
  }

  const card = document.querySelector(`.question-card[data-uid="${CSS.escape(targetQ.uniqueId)}"]`);
  if (!card) return;

  // Önce hedef kartın 140px yakınına ANINDA ışınlan (uzun bekleyiş yok)
  const rect = card.getBoundingClientRect();
  const absoluteY = window.scrollY + rect.top - 96;
  const instantStartY = Math.max(0, absoluteY - 110);

  window.scrollTo({ top: instantStartY, behavior: "instant" });

  // Ardından kısa ve yumuşak duruş + vurgu animasyonu
  requestAnimationFrame(() => {
    window.scrollTo({ top: Math.max(0, absoluteY), behavior: "smooth" });
    card.classList.remove("jump-highlight");
    void card.offsetWidth; // reflow tetikle
    card.classList.add("jump-highlight");
  });
}

function buildQuestionCard(q, state) {
  const card = document.createElement("div");
  card.className = "question-card";
  card.setAttribute("data-uid", q.uniqueId);

  const isStarred = state.stars.includes(q.uniqueId);
  const chosenAns = state.answers[q.uniqueId];
  const status = state.status[q.uniqueId];
  const debtCount = state.errorCounts[q.uniqueId] || 0;
  const allowClickInErrorMode = currentMode === "errors";
  // Hata havuzunda soru bu oturumda henüz çözülmediği için "İşareti Sıfırla" başta pasif olur;
  // ancak kullanıcı bir şık işaretlerse sadece o oturumdaki seçimi geri almak için aktifleşir.
  const hasAnyMark = allowClickInErrorMode ? false : Boolean(chosenAns || status || debtCount > 0);

  card.innerHTML = `
    <div class="q-meta-bar">
      <div class="q-badges">
        <span class="q-number-tag">Soru ${q.id}</span>
        <span class="source-badge">${escapeHTML(q.testName)}</span>
        ${debtCount > 0 ? `<span class="debt-badge">Kalan Tekrar: ${debtCount}</span>` : ""}
      </div>
      <div class="q-actions">
        <button class="q-icon-btn edit-q-btn" title="Soruyu Düzenle">Düzenle</button>
        <button class="q-icon-btn del delete-q-btn" title="Soruyu Testten Sil">Sil</button>
        <button class="star-btn ${isStarred ? "starred" : ""}" title="Yıldızla / Kaldır">★</button>
      </div>
    </div>

    <div class="q-body-text">${escapeHTML(q.soru)}</div>

    <div class="options-group">
      ${(q.secenekler || []).map((optStr) => {
        const letter = optStr.trim().charAt(0).toUpperCase();
        let btnClass = "option-btn";
        let disabledAttr = "";

        if (!allowClickInErrorMode && chosenAns) {
          disabledAttr = "disabled";
          if (letter === q.dogru) btnClass += " correct-ans";
          else if (letter === chosenAns) btnClass += " wrong-ans";
        }
        return `<button class="${btnClass}" data-letter="${letter}" ${disabledAttr}>${escapeHTML(optStr)}</button>`;
      }).join("")}
    </div>

    <div class="q-footer-bar">
      <div class="q-footer-actions">
        <div class="q-footer-left">
          <button class="reveal-btn">${status === "revealed" ? "Cevabı Gizle" : "Cevabı Göster"}</button>
        </div>
        <button class="reset-single-btn" ${hasAnyMark ? "" : "disabled"} title="${allowClickInErrorMode ? "Bu oturumda yaptığın seçimi geri al (soru hata havuzunda kalır)" : "Yalnızca bu sorunun işaretini sıfırla"}">
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/></svg>
          <span>${allowClickInErrorMode ? "Seçimi Geri Al" : "İşareti Sıfırla"}</span>
        </button>
      </div>
      <div class="explanation-box ${status === "revealed" ? "open" : ""}">
        <strong>Doğru Cevap: ${escapeHTML(q.dogru)}</strong><br>
        <span>${escapeHTML(q.aciklama || "Bu soru için açıklama girilmemiş.")}</span>
      </div>
    </div>
  `;

  const optButtons = card.querySelectorAll(".option-btn");
  const resetSingleBtn = card.querySelector(".reset-single-btn");
  const revealBtn = card.querySelector(".reveal-btn");
  const expBox = card.querySelector(".explanation-box");

  // Şık Tıklama
  optButtons.forEach((btn) => {
    btn.addEventListener("click", () => {
      const selectedLetter = btn.getAttribute("data-letter");
      handleQuestionAnswer(q, selectedLetter, card, optButtons, resetSingleBtn);
    });
  });

  // Cevabı Göster (Hata havuzuna düşürmez)
  revealBtn.addEventListener("click", () => {
    const isNowOpen = expBox.classList.toggle("open");
    revealBtn.textContent = isNowOpen ? "Cevabı Gizle" : "Cevabı Göster";
    recordLastVisited(q.uniqueId, q.id);
    const freshState = loadCourseState(currentCourseId);
    if (!freshState.status[q.uniqueId]) {
      freshState.status[q.uniqueId] = "revealed";
      saveCourseState(currentCourseId, freshState);
      resetSingleBtn.disabled = false;
      updateSidebarStatsAndHeader();
      updateResetDrawerCounts();
    }
  });

  // TEK SORU İŞARETİ SIFIRLA (Sadece bu soruyu temizler, hata panosundan da kaldırır)
  resetSingleBtn.addEventListener("click", () => {
    resetSingleQuestionMark(q, card, optButtons, expBox, revealBtn, resetSingleBtn);
  });

  // Yıldızla
  card.querySelector(".star-btn").addEventListener("click", (e) => {
    toggleQuestionStar(q.courseId, q.uniqueId, e.currentTarget);
  });

  // Düzenle
  card.querySelector(".edit-q-btn").addEventListener("click", () => openEditQuestionModal(q));

  // Tekil Soru Sil
  card.querySelector(".delete-q-btn").addEventListener("click", () => {
    handleDeleteSingleQuestion(q.courseId, q.testId, q.id);
  });

  return card;
}

function handleQuestionAnswer(q, selectedLetter, cardElement, optButtons, resetSingleBtn) {
  const state = loadCourseState(currentCourseId);
  const isCorrect = selectedLetter === q.dogru;

  // Hata havuzunda şıkka basmadan önceki durumu sakla (Geri Al basılırsa soru havuzdan düşmesin, eski borcuna dönsün)
  if (currentMode === "errors" && !cardElement._errorPrevSnapshot) {
    cardElement._errorPrevSnapshot = {
      answer: state.answers[q.uniqueId],
      status: state.status[q.uniqueId] || "wrong",
      errorCount: state.errorCounts[q.uniqueId] || 1
    };
  }

  optButtons.forEach((b) => {
    b.disabled = true;
    const l = b.getAttribute("data-letter");
    if (l === q.dogru) b.classList.add("correct-ans");
    else if (l === selectedLetter) b.classList.add("wrong-ans");
  });

  state.answers[q.uniqueId] = selectedLetter;
  let currentDebt = state.errorCounts[q.uniqueId] || 0;

  if (isCorrect) {
    if (currentMode === "errors") {
      currentDebt = Math.max(0, currentDebt - 1);
      state.errorCounts[q.uniqueId] = currentDebt;
      if (currentDebt === 0) {
        state.status[q.uniqueId] = "correct";
      }
      const debtBadge = cardElement.querySelector(".debt-badge");
      if (debtBadge) {
        debtBadge.textContent = currentDebt > 0
          ? `Kalan Tekrar: ${currentDebt}`
          : "Pekiştirme Tamamlandı";
      }
    } else {
      state.status[q.uniqueId] = "correct";
      state.errorCounts[q.uniqueId] = 0;
    }
  } else {
    currentDebt = Math.min(5, currentDebt + 1);
    state.errorCounts[q.uniqueId] = currentDebt;
    state.status[q.uniqueId] = "wrong";

    const badgesContainer = cardElement.querySelector(".q-badges");
    let debtBadge = cardElement.querySelector(".debt-badge");
    if (!debtBadge) {
      debtBadge = document.createElement("span");
      debtBadge.className = "debt-badge";
      badgesContainer.appendChild(debtBadge);
    }
    debtBadge.textContent = `Kalan Tekrar: ${currentDebt}`;
  }

  recordLastVisited(q.uniqueId, q.id);
  saveCourseState(currentCourseId, state);
  if (resetSingleBtn) resetSingleBtn.disabled = false;
  updateSidebarStatsAndHeader();
  updateResetDrawerCounts();
}

function resetSingleQuestionMark(q, cardEl, optButtons, expBox, revealBtn, resetSingleBtn) {
  const state = loadCourseState(currentCourseId);

  // Hata Havuzunda: Soruyu havuzdan SİLMEZ, yalnızca bu oturumda yapılan şık seçimini geri alır
  if (currentMode === "errors") {
    const snap = cardEl._errorPrevSnapshot;
    if (!snap) return; // Bu oturumda henüz çözülmemişse işlem yapma

    if (snap.answer !== undefined) state.answers[q.uniqueId] = snap.answer;
    else delete state.answers[q.uniqueId];
    state.status[q.uniqueId] = snap.status || "wrong";
    state.errorCounts[q.uniqueId] = snap.errorCount || 1;
    delete cardEl._errorPrevSnapshot;

    saveCourseState(currentCourseId, state);
    updateSidebarStatsAndHeader();
    updateResetDrawerCounts();

    optButtons.forEach((b) => {
      b.disabled = false;
      b.classList.remove("correct-ans", "wrong-ans", "selected-exam");
    });

    const badgesContainer = cardEl.querySelector(".q-badges");
    let debtBadge = cardEl.querySelector(".debt-badge");
    if (!debtBadge) {
      debtBadge = document.createElement("span");
      debtBadge.className = "debt-badge";
      badgesContainer.appendChild(debtBadge);
    }
    debtBadge.textContent = `Kalan Tekrar: ${state.errorCounts[q.uniqueId]}`;

    expBox.classList.remove("open");
    revealBtn.textContent = "Cevabı Göster";
    resetSingleBtn.disabled = true;
    showToast(`Soru ${q.id} seçimi geri alındı (hata havuzunda korundu).`, "success");
    return;
  }

  // Serbest veya Yıldızlı ekranda: Çözülmemişse işlem yapma
  if (!state.answers[q.uniqueId] && !state.status[q.uniqueId] && !(state.errorCounts[q.uniqueId] > 0)) {
    return;
  }

  delete state.answers[q.uniqueId];
  delete state.status[q.uniqueId];
  delete state.errorCounts[q.uniqueId];

  saveCourseState(currentCourseId, state);
  updateSidebarStatsAndHeader();
  updateResetDrawerCounts();

  optButtons.forEach((b) => {
    b.disabled = false;
    b.classList.remove("correct-ans", "wrong-ans", "selected-exam");
  });
  const debtBadge = cardEl.querySelector(".debt-badge");
  if (debtBadge) debtBadge.remove();
  expBox.classList.remove("open");
  revealBtn.textContent = "Cevabı Göster";
  resetSingleBtn.disabled = true;

  showToast(`Soru ${q.id} işareti sıfırlandı.`, "success");
}

function toggleQuestionStar(courseId, uniqueId, btnEl) {
  const state = loadCourseState(courseId);
  if (state.stars.includes(uniqueId)) {
    state.stars = state.stars.filter((id) => id !== uniqueId);
    btnEl.classList.remove("starred");
  } else {
    state.stars.push(uniqueId);
    btnEl.classList.add("starred");
  }
  saveCourseState(courseId, state);
  updateSidebarStatsAndHeader();
  updateResetDrawerCounts();

  if (currentMode === "stars") {
    renderQuestionListScreen();
  }
}

// ============================================================================
// 8. SÜRELİ GOSS DENEME SINAVI MOTORU
// ============================================================================
function renderExamSetup() {
  const course = getCourseById(currentCourseId);
  if (!course) return;
  document.getElementById("examSetupBox").classList.remove("hidden");
  document.getElementById("examActiveBox").classList.add("hidden");
  document.getElementById("examResultBox").classList.add("hidden");

  document.getElementById("examCourseRulesText").textContent =
    `${course.name} • ${course.examQuestionCount} Soru • ${course.examDurationMinutes} Dakika • Geçme Barajı: ${course.passScore} Puan`;
}

function startTimedExam() {
  const course = getCourseById(currentCourseId);
  if (!course) return;
  const state = loadCourseState(currentCourseId);
  const selectedType = document.querySelector('input[name="examType"]:checked').value;

  const allCourseQuestions = getQuestionsForScope(currentCourseId, "ALL_COMBINED");
  if (allCourseQuestions.length === 0) {
    showToast("Bu derste henüz soru bulunmuyor.", "warn");
    return;
  }

  const targetCount = Math.min(course.examQuestionCount, allCourseQuestions.length);
  let chosenQuestions = [];

  if (selectedType === "smart") {
    const errorPool = allCourseQuestions.filter((q) => state.status[q.uniqueId] === "wrong");
    shuffleArray(errorPool);
    const pickedErrors = errorPool.slice(0, Math.round(targetCount * 0.35));
    const pickedIds = new Set(pickedErrors.map((q) => q.uniqueId));

    const remainingPool = allCourseQuestions.filter((q) => !pickedIds.has(q.uniqueId));
    shuffleArray(remainingPool);
    chosenQuestions = pickedErrors.concat(remainingPool.slice(0, targetCount - pickedErrors.length));
    shuffleArray(chosenQuestions);
  } else {
    const copyPool = [...allCourseQuestions];
    shuffleArray(copyPool);
    chosenQuestions = copyPool.slice(0, targetCount);
  }

  activeExam = {
    questions: chosenQuestions,
    userChoices: {},
    timerInterval: null,
    remainingSeconds: course.examDurationMinutes * 60,
    examType: selectedType
  };

  document.getElementById("examSetupBox").classList.add("hidden");
  document.getElementById("examResultBox").classList.add("hidden");
  document.getElementById("examActiveBox").classList.remove("hidden");
  document.getElementById("examRunningTitle").textContent = `${course.name} Sınavı`;

  updateExamProgressBadge();
  renderExamQuestions(state);
  startExamCountdown();
}

function renderExamQuestions(state) {
  const container = document.getElementById("examQuestionsContainer");
  container.innerHTML = "";

  activeExam.questions.forEach((q, idx) => {
    const card = document.createElement("div");
    card.className = "question-card";
    const isStarred = state.stars.includes(q.uniqueId);
    const chosen = activeExam.userChoices[q.uniqueId];

    card.innerHTML = `
      <div class="q-meta-bar">
        <div class="q-badges">
          <span class="q-number-tag">Sınav ${idx + 1}</span>
          <span class="source-badge">${escapeHTML(q.testName)} • Soru ${q.id}</span>
        </div>
        <div class="q-actions">
          <button class="q-icon-btn edit-q-btn">Düzenle</button>
          <button class="star-btn ${isStarred ? "starred" : ""}">★</button>
        </div>
      </div>
      <div class="q-body-text">${escapeHTML(q.soru)}</div>
      <div class="options-group">
        ${(q.secenekler || []).map((optStr) => {
          const letter = optStr.trim().charAt(0).toUpperCase();
          return `<button class="option-btn ${chosen === letter ? "selected-exam" : ""}" data-letter="${letter}">${escapeHTML(optStr)}</button>`;
        }).join("")}
      </div>
    `;

    const optBtns = card.querySelectorAll(".option-btn");
    optBtns.forEach((btn) => {
      btn.addEventListener("click", () => {
        optBtns.forEach((b) => b.classList.remove("selected-exam"));
        btn.classList.add("selected-exam");
        activeExam.userChoices[q.uniqueId] = btn.getAttribute("data-letter");
        updateExamProgressBadge();
      });
    });

    card.querySelector(".star-btn").addEventListener("click", (e) => {
      toggleQuestionStar(q.courseId, q.uniqueId, e.currentTarget);
    });

    card.querySelector(".edit-q-btn").addEventListener("click", () => openEditQuestionModal(q));
    container.appendChild(card);
  });
}

function updateExamProgressBadge() {
  const answered = Object.keys(activeExam.userChoices).length;
  document.getElementById("examAnsweredCounter").textContent = `${answered} / ${activeExam.questions.length}`;
}

function startExamCountdown() {
  updateTimerDisplay();
  activeExam.timerInterval = setInterval(() => {
    activeExam.remainingSeconds--;
    updateTimerDisplay();
    if (activeExam.remainingSeconds <= 0) {
      clearInterval(activeExam.timerInterval);
      activeExam.timerInterval = null;
      showToast("Sınav süresi doldu, sonuçlar hesaplanıyor.", "warn");
      finishTimedExam(true);
    }
  }, 1000);
}

function updateTimerDisplay() {
  const mins = Math.floor(activeExam.remainingSeconds / 60);
  const secs = activeExam.remainingSeconds % 60;
  document.getElementById("examTimerDisplay").textContent =
    `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

function finishTimedExam(autoFinish) {
  if (!autoFinish && !confirm("Sınavı bitirip sonuçları görmek istiyor musunuz?")) return;

  if (activeExam.timerInterval) {
    clearInterval(activeExam.timerInterval);
    activeExam.timerInterval = null;
  }

  const course = getCourseById(currentCourseId);
  const state = loadCourseState(currentCourseId);
  let correct = 0, wrong = 0, empty = 0;

  activeExam.questions.forEach((q) => {
    const userChoice = activeExam.userChoices[q.uniqueId];
    if (!userChoice) {
      empty++;
    } else if (userChoice === q.dogru) {
      correct++;
      state.answers[q.uniqueId] = userChoice;
      if (state.status[q.uniqueId] !== "wrong") {
        state.status[q.uniqueId] = "correct";
      }
    } else {
      wrong++;
      state.answers[q.uniqueId] = userChoice;
      state.status[q.uniqueId] = "wrong";
      state.errorCounts[q.uniqueId] = Math.min(5, (state.errorCounts[q.uniqueId] || 0) + 1);
    }
  });

  saveCourseState(currentCourseId, state);
  updateSidebarStatsAndHeader();
  updateResetDrawerCounts();

  const totalQ = activeExam.questions.length;
  const score = Math.round((correct / totalQ) * 100);
  const passed = score >= course.passScore;

  const history = loadExamHistory();
  history.push({
    date: new Date().toLocaleString("tr-TR"),
    courseName: course.name,
    examType: activeExam.examType,
    correct, wrong, empty, score, passed
  });
  saveExamHistory(history);

  document.getElementById("examActiveBox").classList.add("hidden");
  const resBox = document.getElementById("examResultBox");
  resBox.classList.remove("hidden");

  resBox.innerHTML = `
    <h2>Sınav Sonucu: <span class="status-badge ${passed ? "pass" : "fail"}" style="font-size:15px;">${score} PUAN — ${passed ? "GEÇTİ" : "KALDI"}</span></h2>
    <p class="muted-text" style="margin:10px 0 18px;">
      Doğru: <strong>${correct}</strong> • Yanlış: <strong>${wrong}</strong> • Boş: <strong>${empty}</strong> (Baraj: ${course.passScore})
      <br>Yanlış yaptığın ${wrong} soru otomatik olarak <strong>${escapeHTML(course.name)}</strong> Hata Havuzuna eklendi.
    </p>
    <button id="newExamBtn" class="btn-primary">Yeni Sınav Kurulumuna Dön</button>
  `;
  document.getElementById("newExamBtn").addEventListener("click", renderExamSetup);
  window.scrollTo({ top: 0, behavior: "smooth" });
}

// ============================================================================
// 9. HATASIZ MODÜLER SIFIRLAMA MOTORU (SAĞ KAYAR PANEL)
// ============================================================================
function getActiveTestUniqueIds() {
  const testObj = getTestById(currentCourseId, currentTestId);
  if (!testObj) return [];
  return testObj.questions.map((q) => `${testObj.id}_${q.id}`);
}

function updateResetDrawerCounts() {
  const course = getCourseById(currentCourseId);
  const testObj = course ? getTestById(currentCourseId, currentTestId) : null;
  const hasSingleTest = Boolean(testObj && currentTestId !== "ALL_COMBINED");

  const testSec = document.getElementById("resetTestSection");
  const starsSec = document.getElementById("resetStarsSection");
  const errorsSec = document.getElementById("resetErrorsSection");
  const courseAcc = document.getElementById("resetCourseAccordion");

  // Mod bazlı sade görünürlük (her ekranda sadece o ekranın ilgili seçenekleri çıkar)
  const showTestSec = currentMode === "study" && hasSingleTest;
  const showStarsSec = currentMode === "stars";
  const showErrorsSec = currentMode === "errors";

  testSec.classList.toggle("hidden", !showTestSec);
  starsSec.classList.toggle("hidden", !showStarsSec);
  errorsSec.classList.toggle("hidden", !showErrorsSec);

  // Ana Menüde "Tüm Ders" bölümü açık; soru çözüm modlarında kapalı durur (göz yormaz)
  courseAcc.classList.toggle("hidden", showStarsSec || showErrorsSec);
  if (currentMode === "dashboard") {
    courseAcc.classList.add("open");
  } else {
    courseAcc.classList.remove("open");
  }

  if (!course) return;
  const state = loadCourseState(currentCourseId);

  // Üst kapsam başlığı
  if (showStarsSec) {
    document.getElementById("resetDrawerScope").textContent = hasSingleTest
      ? `${course.name} • ${testObj.name} (Yıldızlılar)`
      : `${course.name} • Yıldızlı Sorular`;
  } else if (showErrorsSec) {
    document.getElementById("resetDrawerScope").textContent = hasSingleTest
      ? `${course.name} • ${testObj.name} (Hatalar)`
      : `${course.name} • Hata Havuzu`;
  } else if (showTestSec) {
    document.getElementById("resetDrawerScope").textContent = `${course.name} • ${testObj.name}`;
  } else {
    document.getElementById("resetDrawerScope").textContent = `${course.name} • Tüm Ders`;
  }

  document.getElementById("resetScopeCourseName").textContent = course.name;

  // Aktif test sayıları
  if (hasSingleTest) {
    document.getElementById("resetScopeTestName").textContent = testObj.name;
    const testUids = getActiveTestUniqueIds();
    let tw = 0, tc = 0, tr = 0;
    testUids.forEach((uid) => {
      if (state.status[uid] === "wrong") tw++;
      else if (state.status[uid] === "correct") tc++;
      else if (state.status[uid] === "revealed") tr++;
    });
    document.getElementById("cntTestWrong").textContent = tw;
    document.getElementById("cntTestCorrect").textContent = tc;
    document.getElementById("cntTestRevealed").textContent = tr;
    document.getElementById("cntTestTotal").textContent = tw + tc + tr;
  }

  // Yıldızlı kapsam sayısı
  const starScopePool = getQuestionsForScope(currentCourseId, currentMode === "stars" ? currentTestId : "ALL_COMBINED");
  const scopedStarsCount = starScopePool.filter((q) => state.stars.includes(q.uniqueId)).length;
  document.getElementById("cntCourseStars").textContent = scopedStarsCount;

  // Hata havuzu kapsam sayısı
  const errorScopePool = getQuestionsForScope(currentCourseId, currentMode === "errors" ? currentTestId : "ALL_COMBINED");
  const scopedErrCount = errorScopePool.filter((q) => state.status[q.uniqueId] === "wrong").length;
  document.getElementById("cntErrorScope").textContent = scopedErrCount;
  document.getElementById("resetErrorScopeTitle").textContent = hasSingleTest && currentMode === "errors"
    ? `${testObj.name} Hatalarını Sıfırla`
    : "Hata Havuzunu Sıfırla";
  document.getElementById("resetErrorScopeDesc").textContent = hasSingleTest && currentMode === "errors"
    ? "Sadece bu testteki yanlışları ve borçları temizler"
    : "Bu dersteki tüm yanlışları ve tekrar borçlarını temizler";

  // Tüm ders sayıları
  const allUids = getQuestionsForScope(currentCourseId, "ALL_COMBINED").map((q) => q.uniqueId);
  let cw = 0, cTotal = 0;
  allUids.forEach((uid) => {
    if (state.status[uid] === "wrong") cw++;
    if (state.status[uid] || state.answers[uid]) cTotal++;
  });
  document.getElementById("cntCourseWrong").textContent = cw;
  document.getElementById("cntCourseTotal").textContent = cTotal;
}

function clearScopedStarsOnly() {
  const course = getCourseById(currentCourseId);
  if (!course) return;
  const state = loadCourseState(currentCourseId);
  const scopePool = getQuestionsForScope(currentCourseId, currentMode === "stars" ? currentTestId : "ALL_COMBINED");
  const targetSet = new Set(scopePool.map((q) => q.uniqueId).filter((uid) => state.stars.includes(uid)));

  if (targetSet.size === 0) {
    showToast("Kaldırılacak yıldızlı soru bulunmuyor.", "warn");
    return;
  }
  if (!confirm(`${targetSet.size} sorunun yıldız işareti kaldırılsın mı?
(Çözdüğün cevaplar korunur.)`)) return;

  state.stars = state.stars.filter((uid) => !targetSet.has(uid));
  saveCourseState(currentCourseId, state);
  refreshActiveScreen();
  closeRightResetDrawer();
  showToast(`${targetSet.size} yıldız kaldırıldı.`, "success");
}

function resetActiveErrorScope() {
  const course = getCourseById(currentCourseId);
  if (!course) return;
  const state = loadCourseState(currentCourseId);
  const scopePool = getQuestionsForScope(currentCourseId, currentTestId);
  const wrongUids = scopePool.map((q) => q.uniqueId).filter((uid) => state.status[uid] === "wrong");

  if (wrongUids.length === 0) {
    showToast("Bu görünümde sıfırlanacak hatalı soru yok.", "warn");
    return;
  }
  const testObj = getTestById(currentCourseId, currentTestId);
  const scopeLabel = testObj && currentTestId !== "ALL_COMBINED" ? testObj.name : course.name;
  if (!confirm(`${scopeLabel} hata havuzundaki ${wrongUids.length} hatalı soru sıfırlansın mı?
(Doğrular ve yıldızlar korunur.)`)) return;

  wrongUids.forEach((uid) => {
    delete state.status[uid];
    delete state.answers[uid];
    delete state.errorCounts[uid];
  });

  saveCourseState(currentCourseId, state);
  currentErrorOrderIds = [];
  refreshActiveScreen();
  closeRightResetDrawer();
  showToast(`${scopeLabel}: ${wrongUids.length} hatalı soru sıfırlandı.`, "success");
}

function resetTestByStatus(targetStatus) {
  const testObj = getTestById(currentCourseId, currentTestId);
  if (!testObj) {
    showToast("Önce sol menüden tekil bir test seçmelisin.", "warn");
    return;
  }
  const labels = {
    wrong: "hatalı sorular",
    correct: "doğru çözülen sorular",
    revealed: "cevabı gösterilen sorular"
  };

  const state = loadCourseState(currentCourseId);
  const testUids = getActiveTestUniqueIds();
  const matching = testUids.filter((uid) => state.status[uid] === targetStatus);

  if (matching.length === 0) {
    showToast(`${testObj.name} içinde sıfırlanacak ${labels[targetStatus]} yok.`, "warn");
    return;
  }

  if (!confirm(`${testObj.name} testindeki ${matching.length} adet ${labels[targetStatus]} sıfırlansın mı?\n(Diğer testler ve yıldızlar etkilenmez.)`)) return;

  matching.forEach((uid) => {
    delete state.status[uid];
    delete state.answers[uid];
    if (targetStatus === "wrong") delete state.errorCounts[uid];
  });

  saveCourseState(currentCourseId, state);
  currentErrorOrderIds = [];
  refreshActiveScreen();
  showToast(`${testObj.name}: ${matching.length} soru sıfırlandı.`, "success");
}

function resetActiveTestMarksOnly() {
  const testObj = getTestById(currentCourseId, currentTestId);
  if (!testObj) {
    showToast("Önce tekil bir test seçmelisin.", "warn");
    return;
  }

  if (!confirm(`${testObj.name} testindeki TÜM şık işaretleri sıfırlansın mı?\n(Yıldızlı soruların ve diğer testlerin korunur.)`)) return;

  const state = loadCourseState(currentCourseId);
  getActiveTestUniqueIds().forEach((uid) => {
    delete state.status[uid];
    delete state.answers[uid];
    delete state.errorCounts[uid];
  });

  saveCourseState(currentCourseId, state);
  currentErrorOrderIds = [];
  refreshActiveScreen();
  showToast(`${testObj.name} işaretleri temizlendi.`, "success");
}

function resetStarredMarksOnly() {
  const course = getCourseById(currentCourseId);
  if (!course) return;
  const state = loadCourseState(currentCourseId);

  const scopePool = getQuestionsForScope(currentCourseId, currentMode === "stars" ? currentTestId : "ALL_COMBINED");
  const starredUids = scopePool
    .map((q) => q.uniqueId)
    .filter((uid) => state.stars.includes(uid) && (state.answers[uid] || state.status[uid] || state.errorCounts[uid]));

  if (starredUids.length === 0) {
    showToast("Bu görünümde sıfırlanacak işaretli yıldızlı soru bulunamadı.", "warn");
    return;
  }

  if (!confirm(`${starredUids.length} işaretli yıldızlı sorunun şık işareti sıfırlansın mı?\n(Yıldızların tamamı korunur, soruları yeniden çözebilirsin.)`)) return;

  starredUids.forEach((uid) => {
    delete state.answers[uid];
    delete state.status[uid];
    delete state.errorCounts[uid];
  });

  saveCourseState(currentCourseId, state);
  currentErrorOrderIds = [];
  refreshActiveScreen();
  closeRightResetDrawer();
  showToast(`${starredUids.length} yıldızlı sorunun işareti sıfırlandı (yıldızlar korundu).`, "success");
}

function clearCourseStarsOnly() {
  const course = getCourseById(currentCourseId);
  if (!course) return;
  const state = loadCourseState(currentCourseId);
  if (state.stars.length === 0) {
    showToast("Bu derste yıldızlı soru bulunmuyor.", "warn");
    return;
  }
  if (!confirm(`"${course.name}" dersindeki ${state.stars.length} yıldız işareti kaldırılsın mı?\n(Çözdüğün cevaplar korunur.)`)) return;

  state.stars = [];
  saveCourseState(currentCourseId, state);
  refreshActiveScreen();
  showToast("Dersteki yıldızlar kaldırıldı.", "success");
}

function resetCourseWrongsOnly() {
  const course = getCourseById(currentCourseId);
  if (!course) return;
  const state = loadCourseState(currentCourseId);
  const wrongUids = Object.keys(state.status).filter((uid) => state.status[uid] === "wrong");

  if (wrongUids.length === 0) {
    showToast("Bu derste hata havuzunda soru yok.", "warn");
    return;
  }
  if (!confirm(`"${course.name}" dersindeki TÜM testlerin hata havuzu (${wrongUids.length} soru) sıfırlansın mı?\n(Doğrular ve yıldızlar korunur.)`)) return;

  wrongUids.forEach((uid) => {
    delete state.status[uid];
    delete state.answers[uid];
    delete state.errorCounts[uid];
  });

  saveCourseState(currentCourseId, state);
  currentErrorOrderIds = [];
  refreshActiveScreen();
  showToast(`${course.name} hata havuzu temizlendi.`, "success");
}

function resetCourseMarksKeepStars() {
  const course = getCourseById(currentCourseId);
  if (!course) return;
  if (!confirm(`"${course.name}" dersindeki TÜM testlerin doğru, yanlış ve gösterilen işaretleri sıfırlansın mı?\n(Yıldızlı soruların korunacaktır.)`)) return;

  const state = loadCourseState(currentCourseId);
  state.answers = {};
  state.status = {};
  state.errorCounts = {};

  saveCourseState(currentCourseId, state);
  currentErrorOrderIds = [];
  refreshActiveScreen();
  showToast(`${course.name} tüm işaretleri sıfırlandı.`, "success");
}

function resetEntireCourseComplete() {
  const course = getCourseById(currentCourseId);
  if (!course) return;
  if (!confirm(`DİKKAT: "${course.name}" dersindeki tüm doğrular, yanlışlar, gösterilenler VE YILDIZLAR kalıcı olarak sıfırlanacak. Emin misiniz?`)) return;

  const emptyState = { answers: {}, status: {}, errorCounts: {}, stars: [] };
  saveCourseState(currentCourseId, emptyState);
  currentErrorOrderIds = [];
  refreshActiveScreen();
  closeRightResetDrawer();
  showToast(`${course.name} tamamen sıfırlandı.`, "success");
}

// ============================================================================
// 10. TEST EKLEME / SİLME VE TEST İÇİNE SORU EKLEME / ÇIKARMA (BULUTLU)
// ============================================================================
function normalizeImportedQuestions(parsedArr, startingId = 1) {
  return parsedArr.map((item, idx) => ({
    id: item.id !== undefined && item.id !== null && item.id !== "" ? item.id : startingId + idx,
    soru: String(item.soru || "").trim(),
    secenekler: Array.isArray(item.secenekler) ? item.secenekler.map(String) : [],
    dogru: String(item.dogru || item.dogru_cevap || "A").trim().charAt(0).toUpperCase(),
    aciklama: String(item.aciklama || "").trim()
  }));
}

function openUploadModal() {
  document.getElementById("uploadCourseSelect").value = currentCourseId;
  syncCustomSelect("uploadCourseSelect");
  document.getElementById("uploadTestName").value = "";
  document.getElementById("uploadJsonFile").value = "";
  document.getElementById("uploadJsonTextarea").value = "";
  document.getElementById("uploadModal").classList.remove("hidden");
  syncBodyScrollLock(false);
}

function closeUploadModal() {
  document.getElementById("uploadModal").classList.add("hidden");
  syncBodyScrollLock(false);
}

async function handleAddNewTest() {
  const targetCourseId = document.getElementById("uploadCourseSelect").value;
  const testNameInput = document.getElementById("uploadTestName").value.trim();
  const fileInput = document.getElementById("uploadJsonFile");
  const rawTextarea = document.getElementById("uploadJsonTextarea").value.trim();

  if (!testNameInput) {
    showToast("Lütfen teste bir isim verin.", "warn");
    return;
  }

  let jsonText = rawTextarea;
  if (fileInput.files && fileInput.files.length > 0) {
    jsonText = await fileInput.files[0].text();
  }
  if (!jsonText) {
    showToast("Lütfen bir JSON dosyası seçin veya metni yapıştırın.", "warn");
    return;
  }

  try {
    const cleaned = stripMarkdownCodeFences(jsonText);
    const parsedQuestions = JSON.parse(cleaned);
    if (!Array.isArray(parsedQuestions) || parsedQuestions.length === 0) {
      showToast("JSON geçerli bir soru dizisi ([ ... ]) içermiyor.", "error");
      return;
    }

    const normalizedQuestions = normalizeImportedQuestions(parsedQuestions, 1);
    const newTestId = `test_${Date.now()}`;

    if (!customDb.addedTests[targetCourseId]) customDb.addedTests[targetCourseId] = [];
    customDb.addedTests[targetCourseId].push({
      id: newTestId,
      name: testNameInput,
      questions: normalizedQuestions
    });

    const syncRes = await saveLocalCustomDb(true);

    currentCourseId = targetCourseId;
    document.getElementById("courseSelect").value = currentCourseId;
    syncCustomSelect("courseSelect");
    if (currentMode === "dashboard" || currentMode === "exam") currentMode = "study";
    populateTestSelector();
    currentTestId = newTestId;
    document.getElementById("testSelect").value = newTestId;
    syncCustomSelect("testSelect");
    currentPage = 1;

    closeUploadModal();
    refreshActiveScreen();
    if (syncRes && syncRes.ok) {
      showToast(`"${testNameInput}" (${normalizedQuestions.length} soru) eklendi ve buluta eşitlendi!`, "success");
    } else {
      showToast(`"${testNameInput}" bu cihaza eklendi fakat BULUTA GİTMEDİ (${syncRes ? syncRes.message : "Ağ hatası"})!`, "error");
    }
  } catch (err) {
    alert("JSON formatı hatalı!\nDetay: " + err.message);
  }
}

function openAddQuestionModal() {
  const testObj = getTestById(currentCourseId, currentTestId);
  if (!testObj || currentTestId === "ALL_COMBINED") {
    showToast("Soru eklemek için önce sol menüden tekil bir test seçin.", "warn");
    return;
  }

  document.getElementById("addQuestionModalTitle").textContent = `${testObj.name} — Soru Ekle`;
  ["addQText", "addOptA", "addOptB", "addOptC", "addOptD", "addOptE", "addExplanation", "addBulkTextarea"].forEach((id) => {
    document.getElementById(id).value = "";
  });
  document.getElementById("addBulkFile").value = "";
  document.getElementById("addCorrectOpt").value = "A";
  document.getElementById("addQuestionModal").classList.remove("hidden");
  syncBodyScrollLock(false);
}

function closeAddQuestionModal() {
  document.getElementById("addQuestionModal").classList.add("hidden");
  syncBodyScrollLock(false);
}

function getNextQuestionIdForTest(testObj) {
  let maxId = 0;
  (testObj.questions || []).forEach((q) => {
    const n = Number(q.id);
    if (!Number.isNaN(n) && n > maxId) maxId = n;
  });
  return maxId + 1;
}

async function handleConfirmAddQuestion() {
  const testObj = getTestById(currentCourseId, currentTestId);
  if (!testObj) return;

  const isCustomTest = (customDb.addedTests[currentCourseId] || []).some((t) => t.id === testObj.id);
  const nextId = getNextQuestionIdForTest(testObj);

  if (addQuestionTab === "single") {
    const soru = document.getElementById("addQText").value.trim();
    const optA = document.getElementById("addOptA").value.trim();
    const optB = document.getElementById("addOptB").value.trim();
    const optC = document.getElementById("addOptC").value.trim();
    const optD = document.getElementById("addOptD").value.trim();
    const optE = document.getElementById("addOptE").value.trim();
    const dogru = document.getElementById("addCorrectOpt").value;
    const aciklama = document.getElementById("addExplanation").value.trim();

    if (!soru || !optA || !optB) {
      showToast("Soru metni ve en az A, B şıkları dolu olmalıdır.", "warn");
      return;
    }

    const secenekler = [`A) ${optA}`, `B) ${optB}`];
    if (optC) secenekler.push(`C) ${optC}`);
    if (optD) secenekler.push(`D) ${optD}`);
    if (optE) secenekler.push(`E) ${optE}`);

    const newQ = { id: nextId, soru, secenekler, dogru, aciklama };
    const syncRes = await appendQuestionsToCustomDb(currentCourseId, testObj.id, [newQ], isCustomTest);
    closeAddQuestionModal();
    populateTestSelector();
    refreshActiveScreen();
    if (syncRes && syncRes.ok) {
      showToast(`Soru ${nextId}, ${testObj.name} içine eklendi ve buluta eşitlendi.`, "success");
    } else {
      showToast(`Soru bu cihaza eklendi ama buluta yazılamadı (${syncRes ? syncRes.message : "Hata"}).`, "error");
    }
  } else {
    const fileInput = document.getElementById("addBulkFile");
    let raw = document.getElementById("addBulkTextarea").value.trim();
    if (fileInput.files && fileInput.files.length > 0) {
      raw = await fileInput.files[0].text();
    }
    if (!raw) {
      showToast("Lütfen JSON yapıştırın veya dosya seçin.", "warn");
      return;
    }
    try {
      const parsed = JSON.parse(stripMarkdownCodeFences(raw));
      if (!Array.isArray(parsed) || parsed.length === 0) {
        showToast("JSON geçerli bir soru listesi içermiyor.", "error");
        return;
      }
      const newQuestions = parsed.map((item, idx) => ({
        id: nextId + idx,
        soru: String(item.soru || "").trim(),
        secenekler: Array.isArray(item.secenekler) ? item.secenekler.map(String) : [],
        dogru: String(item.dogru || item.dogru_cevap || "A").trim().charAt(0).toUpperCase(),
        aciklama: String(item.aciklama || "").trim()
      }));
      const syncRes = await appendQuestionsToCustomDb(currentCourseId, testObj.id, newQuestions, isCustomTest);
      closeAddQuestionModal();
      populateTestSelector();
      refreshActiveScreen();
      if (syncRes && syncRes.ok) {
        showToast(`${newQuestions.length} yeni soru ${testObj.name} içine eklendi ve buluta eşitlendi!`, "success");
      } else {
        showToast(`Sorular bu cihaza eklendi ama buluta yazılamadı (${syncRes ? syncRes.message : "Hata"}).`, "error");
      }
    } catch (err) {
      alert("JSON formatı hatalı!\nDetay: " + err.message);
    }
  }
}

async function appendQuestionsToCustomDb(courseId, testId, questionsArr, isCustomTest) {
  if (isCustomTest) {
    const targetTest = (customDb.addedTests[courseId] || []).find((t) => t.id === testId);
    if (targetTest) {
      targetTest.questions.push(...questionsArr);
    }
  } else {
    if (!customDb.addedQuestions[testId]) customDb.addedQuestions[testId] = [];
    customDb.addedQuestions[testId].push(...questionsArr);
  }
  return await saveLocalCustomDb(true);
}

function handleDeleteSingleQuestion(courseId, testId, questionId) {
  const testObj = getTestById(courseId, testId);
  if (!testObj) return;

  if (!confirm(`${testObj.name} içindeki Soru ${questionId} kalıcı olarak silinsin mi?`)) return;

  const customTest = (customDb.addedTests[courseId] || []).find((t) => t.id === testId);
  if (customTest) {
    customTest.questions = customTest.questions.filter((q) => String(q.id) !== String(questionId));
  } else {
    // Eğer sonradan eklenmiş bir soruysa addedQuestions'tan çıkar, değilse deletedQuestions'a ekle
    const addedList = customDb.addedQuestions[testId] || [];
    const wasAdded = addedList.some((q) => String(q.id) === String(questionId));
    if (wasAdded) {
      customDb.addedQuestions[testId] = addedList.filter((q) => String(q.id) !== String(questionId));
    } else {
      if (!customDb.deletedQuestions[testId]) customDb.deletedQuestions[testId] = [];
      if (!customDb.deletedQuestions[testId].map(String).includes(String(questionId))) {
        customDb.deletedQuestions[testId].push(questionId);
      }
    }
  }

  // O soruya ait eski düzenleme ve çözüm işaretlerini de temizle
  const uid = `${testId}_${questionId}`;
  delete customDb.editedQuestions[uid];

  const state = loadCourseState(courseId);
  delete state.answers[uid];
  delete state.status[uid];
  delete state.errorCounts[uid];
  state.stars = state.stars.filter((s) => s !== uid);
  saveCourseState(courseId, state);

  saveLocalCustomDb(true);
  populateTestSelector();
  refreshActiveScreen();
  showToast(`Soru ${questionId} testten silindi.`, "success");
}

function handleDeleteCurrentTest() {
  if (!currentTestId || currentTestId === "ALL_COMBINED") {
    showToast("Silmek için sol menüden tekil bir test seçin.", "warn");
    return;
  }

  const testObj = getTestById(currentCourseId, currentTestId);
  if (!testObj) return;

  if (!confirm(`"${testObj.name}" testini (${testObj.questions.length} soru) silmek istediğinize emin misiniz?`)) return;

  const addedList = customDb.addedTests[currentCourseId] || [];
  if (addedList.some((t) => t.id === currentTestId)) {
    customDb.addedTests[currentCourseId] = addedList.filter((t) => t.id !== currentTestId);
  } else {
    if (!customDb.deletedTestIds[currentCourseId]) customDb.deletedTestIds[currentCourseId] = [];
    if (!customDb.deletedTestIds[currentCourseId].includes(currentTestId)) {
      customDb.deletedTestIds[currentCourseId].push(currentTestId);
    }
  }

  saveLocalCustomDb(true);
  populateTestSelector();
  refreshActiveScreen();
  showToast(`"${testObj.name}" silindi.`, "success");
}

// ============================================================================
// 11. CANLI SORU DÜZENLEME
// ============================================================================
function openEditQuestionModal(q) {
  editingTarget = {
    courseId: q.courseId,
    testId: q.testId,
    questionId: q.id,
    uniqueId: q.uniqueId
  };

  document.getElementById("editModalTitle").textContent = `Düzenle: ${q.testName} • Soru ${q.id}`;
  document.getElementById("editQText").value = q.soru;

  const optInputs = ["editOptA", "editOptB", "editOptC", "editOptD", "editOptE"];
  optInputs.forEach((id) => (document.getElementById(id).value = ""));

  (q.secenekler || []).forEach((optStr, i) => {
    if (i < 5) {
      document.getElementById(optInputs[i]).value = optStr.replace(/^[A-Ea-e]\)\s*/, "").trim();
    }
  });

  document.getElementById("editCorrectOpt").value = q.dogru;
  document.getElementById("editExplanation").value = q.aciklama || "";
  document.getElementById("deleteEditedQuestionBtn").classList.toggle("hidden", currentMode === "exam");
  document.getElementById("editQuestionModal").classList.remove("hidden");
  syncBodyScrollLock(false);
}

function closeEditModal() {
  document.getElementById("editQuestionModal").classList.add("hidden");
  syncBodyScrollLock(false);
  editingTarget = null;
}

function handleSaveEditedQuestion() {
  if (!editingTarget) return;

  const newQText = document.getElementById("editQText").value.trim();
  const optA = document.getElementById("editOptA").value.trim();
  const optB = document.getElementById("editOptB").value.trim();
  const optC = document.getElementById("editOptC").value.trim();
  const optD = document.getElementById("editOptD").value.trim();
  const optE = document.getElementById("editOptE").value.trim();
  const newCorrect = document.getElementById("editCorrectOpt").value;
  const newExp = document.getElementById("editExplanation").value.trim();

  if (!newQText || !optA || !optB) {
    showToast("Soru metni ve en az A, B şıkları dolu olmalıdır.", "warn");
    return;
  }

  const updatedOptions = [`A) ${optA}`, `B) ${optB}`];
  if (optC) updatedOptions.push(`C) ${optC}`);
  if (optD) updatedOptions.push(`D) ${optD}`);
  if (optE) updatedOptions.push(`E) ${optE}`);

  const editedObj = {
    soru: newQText,
    secenekler: updatedOptions,
    dogru: newCorrect,
    aciklama: newExp
  };

  // Özel testin içindeyse doğrudan güncelle, ayrıca editedQuestions'a yaz
  const customTest = (customDb.addedTests[editingTarget.courseId] || []).find((t) => t.id === editingTarget.testId);
  if (customTest) {
    const qItem = customTest.questions.find((x) => String(x.id) === String(editingTarget.questionId));
    if (qItem) Object.assign(qItem, editedObj);
  } else {
    customDb.editedQuestions[editingTarget.uniqueId] = editedObj;
  }

  saveLocalCustomDb(true);

  if (currentMode === "exam" && activeExam.questions.length > 0) {
    const examQ = activeExam.questions.find((eq) => eq.uniqueId === editingTarget.uniqueId);
    if (examQ) Object.assign(examQ, editedObj);
    renderExamQuestions(loadCourseState(currentCourseId));
  } else {
    refreshActiveScreen();
  }

  closeEditModal();
  showToast("Soru güncellendi ve buluta eşitlendi.", "success");
}

// ============================================================================
// 12. JSON PROMPT & DIŞA AKTARMA ARAÇLARI
// ============================================================================
function openAndCopyJsonPrompt() {
  document.getElementById("jsonPromptPreview").value = JSON_CONVERTER_PROMPT;
  document.getElementById("promptModal").classList.remove("hidden");
  syncBodyScrollLock(false);
  copyTextToClipboard(JSON_CONVERTER_PROMPT, "JSON Prompt panoya kopyalandı!");
}

function closePromptModal() {
  document.getElementById("promptModal").classList.add("hidden");
  syncBodyScrollLock(false);
}

function exportDatabaseJS() {
  const content = "window.INITIAL_DATABASE = " + JSON.stringify(appData, null, 2) + ";\n";
  downloadTextFile(content, "database.js", "application/javascript;charset=utf-8");
  showToast("Güncel database.js indirildi.", "success");
}

function exportSelectedTestJSON() {
  const testObj = getTestById(currentCourseId, currentTestId);
  if (!testObj || currentTestId === "ALL_COMBINED") {
    showToast("İndirmek için sol menüden tekil bir test seçin.", "warn");
    return;
  }
  const content = JSON.stringify(testObj.questions, null, 2);
  downloadTextFile(content, `${currentCourseId}_${testObj.id}.json`, "application/json;charset=utf-8");
  showToast(`${testObj.name} JSON olarak indirildi.`, "success");
}

function downloadTextFile(content, filename, mimeType) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

// ============================================================================
// 13. BULUT SENKRONİZASYON MOTORU (İLERLEME + KİŞİSEL VERİTABANI AYRI NODE)
// ============================================================================
function getOrCreateSyncCode() {
  let code = localStorage.getItem("goss_sync_code");
  if (!code) {
    const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    let randomPart = "";
    for (let i = 0; i < 4; i++) {
      randomPart += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    code = `GOSS-${randomPart}`;
    localStorage.setItem("goss_sync_code", code);
  }
  return code;
}

function setSyncStatus(status) {
  ["syncDot", "topSyncDot"].forEach((id) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.classList.remove("synced", "syncing", "error");
    el.classList.add(status);
  });
}

function updateSyncCodeLabels() {
  const code = getOrCreateSyncCode();
  const topEl = document.getElementById("syncCodeDisplay");
  const sbEl = document.getElementById("sidebarSyncCode");
  const modalEl = document.getElementById("modalCurrentSyncCode");
  if (topEl) topEl.textContent = code;
  if (sbEl) sbEl.textContent = code;
  if (modalEl) modalEl.textContent = code;
}

let lastSyncMessage = "Hazır";

function formatFirebaseHttpError(status) {
  if (status === 401 || status === 403) return `HTTP ${status} — Firebase yazma/okuma izni reddedildi (Rules kontrol edin)`;
  if (status === 413) return `HTTP 413 — Veri boyutu çok büyük`;
  return `HTTP ${status}`;
}

function updateSyncDiagText() {
  const el = document.getElementById("syncDiagText");
  if (!el) return;
  const customCount = countCustomTests(customDb);
  el.textContent = `Bu cihazdaki özel test: ${customCount} • Durum: ${lastSyncMessage}`;
}

function openSyncModal() {
  updateSyncCodeLabels();
  updateSyncDiagText();
  document.getElementById("syncCodeInput").value = "";
  document.getElementById("syncModal").classList.remove("hidden");
  syncBodyScrollLock(false);
}

function closeSyncModal() {
  document.getElementById("syncModal").classList.add("hidden");
  syncBodyScrollLock(false);
}

async function handleApplyNewSyncCode() {
  const raw = document.getElementById("syncCodeInput").value.trim().toUpperCase();
  if (!raw || raw.length < 4) {
    showToast("Geçerli bir eşleme kodu girin (Örn: GOSS-4K9A).", "warn");
    return;
  }
  localStorage.setItem("goss_sync_code", raw);
  updateSyncCodeLabels();
  await pullAllFromCloud(raw, true);
  closeSyncModal();
}

async function initCloudSync() {
  updateSyncCodeLabels();
  await pullAllFromCloud(getOrCreateSyncCode(), false);
}

// Yalnızca ilerleme verisini PATCH ile yazar (customDb'yi ezmez ve her tıklamada büyük test verisi yollamaz)
async function pushProgressToCloud() {
  if (!FIREBASE_URL || FIREBASE_URL.includes("SENIN-PROJEN")) return { ok: false, message: "Firebase URL tanımlı değil" };
  const code = getOrCreateSyncCode();
  setSyncStatus("syncing");

  const payload = {
    updatedAt: Date.now(),
    examHistory: loadExamHistory(),
    lastVisited: loadLastVisitedMap(),
    coursesState: {}
  };

  if (appData && appData.courses) {
    appData.courses.forEach((c) => {
      const state = loadCourseState(c.id);
      payload.coursesState[c.id] = {
        answers: state.answers,
        status: state.status,
        errorCounts: state.errorCounts,
        stars: state.stars,
        _syncedAt: Date.now()
      };
    });
  }

  try {
    const cleanUrl = FIREBASE_URL.replace(/\/+$/, "");
    const res = await fetch(`${cleanUrl}/users/${code}.json`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
    if (!res.ok) {
      const msg = formatFirebaseHttpError(res.status);
      lastSyncMessage = msg;
      setSyncStatus("error");
      updateSyncDiagText();
      return { ok: false, status: res.status, message: msg };
    }
    lastSyncMessage = `Eşitlendi (${new Date().toLocaleTimeString("tr-TR")})`;
    setSyncStatus("synced");
    updateSyncDiagText();
    return { ok: true };
  } catch (err) {
    lastSyncMessage = "Bağlantı hatası";
    setSyncStatus("error");
    updateSyncDiagText();
    console.warn("İlerleme buluta gönderilemedi:", err);
    return { ok: false, message: "İnternet bağlantısı kurulamadı" };
  }
}

// Kişiye özel eklenen/silinen/düzenlenen test ve soruları ayrı düğüme yazar
async function pushCustomDbToCloud() {
  if (!FIREBASE_URL || FIREBASE_URL.includes("SENIN-PROJEN")) return { ok: false, message: "Firebase URL tanımlı değil" };
  const code = getOrCreateSyncCode();
  setSyncStatus("syncing");

  try {
    const cleanUrl = FIREBASE_URL.replace(/\/+$/, "");
    const res = await fetch(`${cleanUrl}/users/${code}/customDb.json`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(customDb)
    });
    if (!res.ok) {
      const msg = formatFirebaseHttpError(res.status);
      lastSyncMessage = msg;
      setSyncStatus("error");
      updateSyncDiagText();
      return { ok: false, status: res.status, message: msg };
    }
    lastSyncMessage = `Eşitlendi (${new Date().toLocaleTimeString("tr-TR")})`;
    setSyncStatus("synced");
    updateSyncDiagText();
    return { ok: true };
  } catch (err) {
    lastSyncMessage = "Bağlantı hatası";
    setSyncStatus("error");
    updateSyncDiagText();
    console.warn("Özel testler buluta gönderilemedi:", err);
    return { ok: false, message: "İnternet bağlantısı kurulamadı" };
  }
}

async function pullAllFromCloud(code, showNotification = false) {
  if (!FIREBASE_URL || FIREBASE_URL.includes("SENIN-PROJEN")) return;
  setSyncStatus("syncing");

  try {
    const cleanUrl = FIREBASE_URL.replace(/\/+$/, "");
    const res = await fetch(`${cleanUrl}/users/${code}.json`, { cache: "no-store" });
    if (!res.ok) {
      const msg = formatFirebaseHttpError(res.status);
      lastSyncMessage = msg;
      setSyncStatus("error");
      updateSyncDiagText();
      if (showNotification) showToast(`Buluttan çekilemedi: ${msg}`, "error");
      return;
    }
    const cloudData = await res.json();

    if (cloudData) {
      // 1. Önce kişisel veritabanı değişikliklerini (eklenen testler/sorular) çek
      if (cloudData.customDb) {
        const remoteCustom = normalizeCustomDb(cloudData.customDb);
        // Bulut daha güncelse, manuel eşitleme istendiyse veya yerelde hiç özel veri yoksa bulutu al
        if (showNotification || customDb.updatedAt === 0 || remoteCustom.updatedAt >= customDb.updatedAt) {
          customDb = remoteCustom;
          try { localStorage.setItem(CUSTOM_DB_KEY, JSON.stringify(customDb)); } catch (_) {}
          buildEffectiveDatabase();
        } else if (customDb.updatedAt > remoteCustom.updatedAt) {
          // Yerel customDb daha güncelse: buluttaki ek testleri kaybetmeden birleştirip gönder
          Object.keys(remoteCustom.addedTests || {}).forEach((cid) => {
            const deletedSet = new Set(customDb.deletedTestIds[cid] || []);
            if (!customDb.addedTests[cid]) customDb.addedTests[cid] = [];
            (remoteCustom.addedTests[cid] || []).forEach((rt) => {
              if (!deletedSet.has(rt.id) && !customDb.addedTests[cid].some((lt) => lt.id === rt.id)) {
                customDb.addedTests[cid].push(rt);
              }
            });
          });
          try { localStorage.setItem(CUSTOM_DB_KEY, JSON.stringify(customDb)); } catch (_) {}
          buildEffectiveDatabase();
          await pushCustomDbToCloud();
        }
      } else if (customDb.updatedAt > 0) {
        // Bulutta henüz customDb yoksa yereldeki özel testleri buluta yolla
        await pushCustomDbToCloud();
      }

      // 2. Ders istatistiklerini çek (Yıldızları silen eski bug tamamen giderildi!)
      if (appData && appData.courses) {
        appData.courses.forEach((c) => {
          const courseKey = getCourseStateKey(c.id);
          const remoteCourse = cloudData.coursesState ? cloudData.coursesState[c.id] : null;

          if (remoteCourse) {
            const cleanState = {
              answers: remoteCourse.answers && typeof remoteCourse.answers === "object" ? remoteCourse.answers : {},
              status: remoteCourse.status && typeof remoteCourse.status === "object" ? remoteCourse.status : {},
              errorCounts: remoteCourse.errorCounts && typeof remoteCourse.errorCounts === "object" ? remoteCourse.errorCounts : {},
              stars: toCleanArray(remoteCourse.stars)
            };
            localStorage.setItem(courseKey, JSON.stringify(cleanState));
          } else {
            localStorage.removeItem(courseKey);
          }
        });
      }

      // 3. Sınav geçmişini ve son kalınan soruyu çek
      const remoteHistory = toCleanArray(cloudData.examHistory);
      if (remoteHistory.length > 0) {
        localStorage.setItem("goss_exam_history_v2", JSON.stringify(remoteHistory));
      } else {
        localStorage.removeItem("goss_exam_history_v2");
      }

      if (cloudData.lastVisited && typeof cloudData.lastVisited === "object") {
        localStorage.setItem(LAST_VISITED_KEY, JSON.stringify(cloudData.lastVisited));
      }

      populateCourseSelectors();
      refreshActiveScreen();

      const syncedTestCount = countCustomTests(customDb);
      lastSyncMessage = `Eşitlendi (${new Date().toLocaleTimeString("tr-TR")})`;
      updateSyncDiagText();

      if (showNotification) {
        showToast(`"${code}" profili eşitlendi (${syncedTestCount} özel test)!`, "success");
      }
    } else if (showNotification) {
      const r1 = await pushProgressToCloud();
      const r2 = await pushCustomDbToCloud();
      if (r1.ok && r2.ok) {
        showToast(`"${code}" kodu buluta tanımlandı.`, "success");
      } else {
        showToast(`Buluta yazılamadı: ${!r2.ok ? r2.message : r1.message}`, "error");
      }
    }
    setSyncStatus("synced");
  } catch (err) {
    lastSyncMessage = "Bağlantı/işleme hatası";
    setSyncStatus("error");
    updateSyncDiagText();
    console.error("Buluttan çekme hatası:", err);
    if (showNotification) showToast("Eşitleme sırasında hata oluştu: " + err.message, "error");
  }
}

// ============================================================================
// 14. YARDIMCI FONKSİYONLAR
// ============================================================================
function shuffleArray(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
}

function escapeHTML(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function stripMarkdownCodeFences(str) {
  return str.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
}

async function copyTextToClipboard(text, successMsg) {
  try {
    await navigator.clipboard.writeText(text);
    showToast(successMsg, "success");
  } catch (e) {
    const ta = document.createElement("textarea");
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    document.body.removeChild(ta);
    showToast(successMsg, "success");
  }
}

function showToast(message, type = "success") {
  const container = document.getElementById("toastContainer");
  if (!container) return;
  const el = document.createElement("div");
  el.className = `toast ${type}`;
  el.textContent = message;
  container.appendChild(el);
  setTimeout(() => {
    el.style.opacity = "0";
    el.style.transition = "opacity 0.25s ease";
    setTimeout(() => el.remove(), 260);
  }, 2800);
}


// ============================================================================
// 15. ÖZEL TASARIM DROPDOWN MOTORU (DERS & TEST SEÇİCİLER)
// ============================================================================
function closeAllCustomSelects(exceptWrap = null) {
  document.querySelectorAll(".custom-select.open").forEach((wrap) => {
    if (wrap === exceptWrap) return;
    wrap.classList.remove("open");
    const menu = wrap.querySelector(".custom-select-menu");
    const trigger = wrap.querySelector(".custom-select-trigger");
    if (menu) menu.classList.add("hidden");
    if (trigger) trigger.setAttribute("aria-expanded", "false");
  });
}

function initCustomSelectTriggers() {
  document.querySelectorAll(".custom-select").forEach((wrap) => {
    const trigger = wrap.querySelector(".custom-select-trigger");
    const menu = wrap.querySelector(".custom-select-menu");
    if (!trigger || !menu) return;

    trigger.addEventListener("click", (e) => {
      e.stopPropagation();
      const willOpen = !wrap.classList.contains("open");
      closeAllCustomSelects(wrap);
      wrap.classList.toggle("open", willOpen);
      menu.classList.toggle("hidden", !willOpen);
      trigger.setAttribute("aria-expanded", String(willOpen));
    });
  });
}

function syncCustomSelect(selectId) {
  const selectEl = document.getElementById(selectId);
  const wrap = document.querySelector(`.custom-select[data-for="${selectId}"]`);
  if (!selectEl || !wrap) return;

  const labelEl = wrap.querySelector(".custom-select-label");
  const menuEl = wrap.querySelector(".custom-select-menu");
  const options = Array.from(selectEl.options);
  const selectedOpt = options.find((o) => o.value === selectEl.value) || options[0];

  labelEl.textContent = selectedOpt ? selectedOpt.textContent : "Seçenek yok";
  menuEl.innerHTML = "";

  options.forEach((opt) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `custom-select-option ${opt.value === selectEl.value ? "selected" : ""}`;
    btn.setAttribute("role", "option");
    btn.setAttribute("aria-selected", String(opt.value === selectEl.value));

    // "TEST 1 (157 Soru)" biçimini temiz isim + sağda küçük sayaç rozeti olarak ayır
    const match = opt.textContent.match(/^(.*)\s+\((\d+\s+Soru)\)$/);
    const mainText = match ? match[1] : opt.textContent;
    const metaText = match ? match[2] : "";

    btn.innerHTML = `
      <span class="custom-select-opt-main">
        <svg class="custom-select-check" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>
        <span class="custom-select-opt-text" title="${escapeHTML(opt.textContent)}">${escapeHTML(mainText)}</span>
      </span>
      ${metaText ? `<span class="custom-select-opt-meta">${escapeHTML(metaText)}</span>` : ""}
    `;

    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const changed = selectEl.value !== opt.value;
      selectEl.value = opt.value;
      syncCustomSelect(selectId);
      closeAllCustomSelects();
      if (changed) {
        selectEl.dispatchEvent(new Event("change", { bubbles: true }));
      }
    });

    menuEl.appendChild(btn);
  });
}

// ============================================================================
// 16. KİŞİSEL VERİTABANI YÜKLEME (database.js / .json — İLERLEME KORUNUR)
// ============================================================================
let pendingImportedDb = null;

function openImportDbModal() {
  pendingImportedDb = null;
  document.getElementById("importDbFile").value = "";
  const preview = document.getElementById("importDbPreviewBox");
  preview.classList.add("hidden");
  preview.classList.remove("error");
  preview.innerHTML = "";
  document.getElementById("confirmImportDbBtn").disabled = true;
  document.getElementById("importDbModal").classList.remove("hidden");
  syncBodyScrollLock(false);
}

function closeImportDbModal() {
  document.getElementById("importDbModal").classList.add("hidden");
  syncBodyScrollLock(false);
  pendingImportedDb = null;
}

function parseDatabaseFileText(rawText) {
  let cleaned = stripMarkdownCodeFences(rawText).trim();
  // "window.INITIAL_DATABASE = { ... };" yapısını saf JSON'a çevir
  cleaned = cleaned.replace(/^(?:window\.)?INITIAL_DATABASE\s*=\s*/i, "");
  cleaned = cleaned.replace(/;\s*$/, "").trim();
  const parsed = JSON.parse(cleaned);
  if (!parsed || !Array.isArray(parsed.courses)) {
    throw new Error("Geçerli bir GOSS veritabanı değil ('courses' dizisi bulunamadı).");
  }
  return parsed;
}

function computeImportDiffSummary(importedDb) {
  const baseCourses = (window.INITIAL_DATABASE && Array.isArray(window.INITIAL_DATABASE.courses))
    ? window.INITIAL_DATABASE.courses
    : DEFAULT_COURSES_FALLBACK;
  const baseCourseMap = new Map(baseCourses.map((c) => [c.id, c]));

  let newCourses = 0;
  let newTests = 0;
  let newQuestions = 0;
  let editedQuestions = 0;

  importedDb.courses.forEach((impCourse) => {
    if (!impCourse || !impCourse.id) return;
    const baseCourse = baseCourseMap.get(impCourse.id);
    if (!baseCourse) {
      newCourses++;
      newTests += (impCourse.tests || []).length;
      return;
    }

    const baseTestMap = new Map((baseCourse.tests || []).map((t) => [t.id, t]));
    (impCourse.tests || []).forEach((impTest) => {
      const baseTest = baseTestMap.get(impTest.id);
      if (!baseTest) {
        newTests++;
      } else {
        const baseQMap = new Map((baseTest.questions || []).map((q) => [String(q.id), q]));
        (impTest.questions || []).forEach((iq) => {
          const bq = baseQMap.get(String(iq.id));
          if (!bq) {
            newQuestions++;
          } else if (
            iq.soru !== bq.soru ||
            iq.dogru !== bq.dogru ||
            (iq.aciklama || "") !== (bq.aciklama || "") ||
            JSON.stringify(iq.secenekler || []) !== JSON.stringify(bq.secenekler || [])
          ) {
            editedQuestions++;
          }
        });
      }
    });
  });

  return { newCourses, newTests, newQuestions, editedQuestions };
}

async function handleImportDbFileSelected(e) {
  const file = e.target.files && e.target.files[0];
  const preview = document.getElementById("importDbPreviewBox");
  const confirmBtn = document.getElementById("confirmImportDbBtn");

  pendingImportedDb = null;
  confirmBtn.disabled = true;

  if (!file) {
    preview.classList.add("hidden");
    return;
  }

  try {
    const text = await file.text();
    const parsed = parseDatabaseFileText(text);
    const diff = computeImportDiffSummary(parsed);
    const totalCourses = parsed.courses.length;
    const totalTests = parsed.courses.reduce((acc, c) => acc + (c.tests ? c.tests.length : 0), 0);
    const totalQs = parsed.courses.reduce(
      (acc, c) => acc + (c.tests || []).reduce((a, t) => a + (t.questions ? t.questions.length : 0), 0),
      0
    );

    pendingImportedDb = parsed;
    preview.classList.remove("hidden", "error");
    preview.innerHTML = `
      <strong>Dosya doğrulandı:</strong> ${totalCourses} ders • ${totalTests} test • ${totalQs} toplam soru.<br>
      Profiline eklenecek fark: <strong>${diff.newTests} yeni test</strong>, <strong>${diff.newQuestions} ek soru</strong>, <strong>${diff.editedQuestions} soru düzenlemesi</strong>${diff.newCourses > 0 ? `, <strong>${diff.newCourses} yeni ders</strong>` : ""}.
    `;
    confirmBtn.disabled = false;
  } catch (err) {
    preview.classList.remove("hidden");
    preview.classList.add("error");
    preview.textContent = "Dosya okunamadı: " + err.message;
  }
}

async function handleConfirmImportDb() {
  if (!pendingImportedDb) return;

  const baseCourses = (window.INITIAL_DATABASE && Array.isArray(window.INITIAL_DATABASE.courses))
    ? window.INITIAL_DATABASE.courses
    : DEFAULT_COURSES_FALLBACK;
  const baseCourseMap = new Map(baseCourses.map((c) => [c.id, c]));

  pendingImportedDb.courses.forEach((impCourse) => {
    if (!impCourse || !impCourse.id) return;
    const baseCourse = baseCourseMap.get(impCourse.id);

    if (!baseCourse) {
      if (!Array.isArray(customDb.addedCourses)) customDb.addedCourses = [];
      const idx = customDb.addedCourses.findIndex((c) => c.id === impCourse.id);
      const copyCourse = JSON.parse(JSON.stringify(impCourse));
      if (idx >= 0) customDb.addedCourses[idx] = copyCourse;
      else customDb.addedCourses.push(copyCourse);
      return;
    }

    const baseTestMap = new Map((baseCourse.tests || []).map((t) => [t.id, t]));
    (impCourse.tests || []).forEach((impTest) => {
      if (!impTest || !impTest.id) return;

      // Eğer daha önce silinmiş bir testse geri getir
      if (Array.isArray(customDb.deletedTestIds[impCourse.id])) {
        customDb.deletedTestIds[impCourse.id] = customDb.deletedTestIds[impCourse.id].filter((id) => id !== impTest.id);
      }

      const baseTest = baseTestMap.get(impTest.id);
      if (!baseTest) {
        if (!customDb.addedTests[impCourse.id]) customDb.addedTests[impCourse.id] = [];
        const existingIdx = customDb.addedTests[impCourse.id].findIndex((t) => t.id === impTest.id);
        const normalizedTest = {
          id: impTest.id,
          name: impTest.name || "Yüklenen Test",
          questions: normalizeImportedQuestions(impTest.questions || [], 1)
        };
        if (existingIdx >= 0) customDb.addedTests[impCourse.id][existingIdx] = normalizedTest;
        else customDb.addedTests[impCourse.id].push(normalizedTest);
      } else {
        const baseQMap = new Map((baseTest.questions || []).map((q) => [String(q.id), q]));
        (impTest.questions || []).forEach((iq) => {
          const qKey = String(iq.id);
          if (Array.isArray(customDb.deletedQuestions[impTest.id])) {
            customDb.deletedQuestions[impTest.id] = customDb.deletedQuestions[impTest.id].filter((id) => String(id) !== qKey);
          }
          const bq = baseQMap.get(qKey);
          if (!bq) {
            if (!customDb.addedQuestions[impTest.id]) customDb.addedQuestions[impTest.id] = [];
            const exIdx = customDb.addedQuestions[impTest.id].findIndex((x) => String(x.id) === qKey);
            const normQ = normalizeImportedQuestions([iq], Number(iq.id) || 1)[0];
            if (exIdx >= 0) customDb.addedQuestions[impTest.id][exIdx] = normQ;
            else customDb.addedQuestions[impTest.id].push(normQ);
          } else if (
            iq.soru !== bq.soru ||
            iq.dogru !== bq.dogru ||
            (iq.aciklama || "") !== (bq.aciklama || "") ||
            JSON.stringify(iq.secenekler || []) !== JSON.stringify(bq.secenekler || [])
          ) {
            customDb.editedQuestions[`${impTest.id}_${iq.id}`] = {
              soru: String(iq.soru || "").trim(),
              secenekler: Array.isArray(iq.secenekler) ? iq.secenekler.map(String) : [],
              dogru: String(iq.dogru || "A").trim().charAt(0).toUpperCase(),
              aciklama: String(iq.aciklama || "").trim()
            };
          }
        });
      }
    });
  });

  const syncRes = await saveLocalCustomDb(true);
  populateCourseSelectors();
  refreshActiveScreen();
  closeImportDbModal();
  if (syncRes && syncRes.ok) {
    showToast("Veritabanı mevcut ilerlemen korunarak yüklendi ve buluta eşitlendi!", "success");
  } else {
    showToast(`Veritabanı yerelde yüklendi ama buluta yazılamadı (${syncRes ? syncRes.message : "Hata"}).`, "error");
  }
}
