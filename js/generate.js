/**
 * シフト生成 メインロジック
 * - シフト自動生成アルゴリズム（ルールベース貪欲法）
 * - ガントチャート描画
 * - セルクリック→ドロップダウン手動編集
 * - CSV出力（Shift-JIS）
 */

import { supabase } from './supabase-config.js';
import {
  getDefaultGenerateMonth,
  getCalendarMonthClamped,
  getMonthWindow,
  isMonthInWindow,
  compareYearMonth,
} from './month-window.js';
import { isStoreClosed, getStoreClosure } from './store-closures.js';

// ============================================================
// 定数
// ============================================================

// 曜日ラベル（共通）
const DAY_NAMES = ['日', '月', '火', '水', '木', '金', '土'];

// リクエスト種別 → 表示ラベル
const REQUEST_TYPE_LABEL = {
  off: '休み希望',
  am: 'AM可（午前のみ出勤可）',
  pm: 'PM可（午後のみ出勤可）',
  dispense: '調剤（他薬局での調剤業務）',
  ringo: 'りんご',
  work_ebisu: '勤務（恵比寿）',
  work_shibuya: '勤務（渋谷）',
  other: 'その他の希望',
};

// 勤務確定リクエスト → 店舗
const WORK_REQUEST_STORE = { work_ebisu: 'ebisu', work_shibuya: 'shibuya' };

// リクエスト種別 → ストライプCSSクラス
const REQUEST_TYPE_CSS = {
  off: 'bg-stripe-off',
  am: 'bg-stripe-am',
  pm: 'bg-stripe-pm',
  dispense: 'bg-stripe-dispense',
  ringo: 'bg-stripe-ringo',
  work_ebisu: 'mark-fixed-ebisu',
  work_shibuya: 'mark-fixed-shibuya',
  other: 'bg-stripe-other',
};

// リクエスト種別 → 絵文字アイコン
const REQUEST_TYPE_ICON = { off: '🔴', am: '🟢', pm: '🔵', dispense: '🟠', ringo: '', work_ebisu: '🔷', work_shibuya: '🌸', other: '🟡' };

// CSV出力時に「平日」として扱うリクエスト種別（それ以外は「所定休日」）
const CSV_WEEKDAY_REQUEST_TYPES = ['am', 'pm', 'ringo', 'work_ebisu', 'work_shibuya'];
const STORES = { EBISU: 'ebisu', SHIBUYA: 'shibuya' };

// 勤務パターン定義
const PATTERNS = {
  EMPLOYEE_EBISU: '○恵比寿',
  EMPLOYEE_SHIBUYA: '○渋谷',
  DEV: '◯開発',
  PART_EBISU: '☆恵比寿',
  PART_SHIBUYA: '☆渋谷',
  PM_PART_SHIBUYA: '午後☆渋谷',
  // 半日出勤パターン（AM可/PM可でフルタイム代替不在時に自動投入）
  AM_PART_EBISU:   '午前☆恵比寿',
  PM_PART_EBISU:   '午後☆恵比寿',
  AM_PART_SHIBUYA: '午前☆渋谷',
  // PM_PART_SHIBUYAの '午後☆渋谷' をPM渋谷半日にそのまま流用
};

// パターン→CSSクラスのマッピング
const PATTERN_CSS = {
  '○恵比寿': 'pattern-marker--employee-ebisu',
  '○渋谷': 'pattern-marker--employee-shibuya',
  '◯開発': 'pattern-marker--dev',
  '☆恵比寿': 'pattern-marker--part-ebisu',
  '☆渋谷': 'pattern-marker--part-shibuya',
  '午後☆渋谷': 'pattern-marker--pm-part-shibuya',
  'りんご': 'pattern-marker--ringo',
  // 半日パターン
  '午前☆恵比寿': 'pattern-marker--am-part-ebisu',
  '午後☆恵比寿': 'pattern-marker--pm-part-ebisu',
  '午前☆渋谷':   'pattern-marker--am-part-shibuya',
};

// パターン→短縮ラベル
const PATTERN_LABEL = {
  '○恵比寿': '恵',
  '○渋谷': '渋',
  '◯開発': '開発',
  '☆恵比寿': '恵',
  '☆渋谷': '渋',
  '午後☆渋谷': 'PM',
  'りんご': 'り',
  // 半日パターン（AM可/PM可→ガント表示は「AM」「PM」, 色は店舗のフルカラー）
  '午前☆恵比寿': 'AM',
  '午後☆恵比寿': 'PM',
  '午前☆渋谷':   'AM',
};

// スタッフ別の使用可能パターン（staff_type + role で決定）
function getAvailablePatterns(staff) {
  if (staff.staff_type === 'external') return [''];
  if (staff.staff_type === 'special') {
    // 村上：社員パターン + 特殊
    return ['', '○恵比寿', '○渋谷', 'りんご', '出張', '応援'];
  }
  if (staff.staff_type === 'employee' && staff.role === 'pharmacist') {
    if (staff.assigned_store === 'ebisu') return ['', '○恵比寿'];
    if (staff.assigned_store === 'shibuya') return ['', '○渋谷', '◯開発'];
  }
  if (staff.staff_type === 'part_time' && staff.role === 'pharmacist') {
    return ['', '☆恵比寿', '☆渋谷'];
  }
  if (staff.staff_type === 'part_time' && staff.role === 'office') {
    return ['', '☆恵比寿', '午前☆恵比寿', '午後☆恵比寿', '☆渋谷', '午前☆渋谷', '午後☆渋谷'];
  }
  return [''];
}

// ============================================================
// 祝日データ
// ============================================================
function getHolidays(year) {
  const fixed = [
    [1, 1, '元日'], [2, 11, '建国記念の日'], [2, 23, '天皇誕生日'],
    [4, 29, '昭和の日'], [5, 3, '憲法記念日'], [5, 4, 'みどりの日'],
    [5, 5, 'こどもの日'], [8, 11, '山の日'], [11, 3, '文化の日'],
    [11, 23, '勤労感謝の日'],
  ];
  const holidays = {};
  fixed.forEach(([m, d, name]) => {
    holidays[`${year}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`] = name;
  });
  const shunbun = Math.floor(20.8431 + 0.242194 * (year - 1980) - Math.floor((year - 1980) / 4));
  holidays[`${year}-03-${String(shunbun).padStart(2, '0')}`] = '春分の日';
  const shubun = Math.floor(23.2488 + 0.242194 * (year - 1980) - Math.floor((year - 1980) / 4));
  holidays[`${year}-09-${String(shubun).padStart(2, '0')}`] = '秋分の日';
  const happyMonday = (m, week) => {
    let d = new Date(year, m - 1, 1);
    let count = 0;
    while (count < week) {
      if (d.getDay() === 1) count++;
      if (count < week) d.setDate(d.getDate() + 1);
    }
    return d;
  };
  [[1, 2, '成人の日'], [7, 3, '海の日'], [9, 3, '敬老の日'], [10, 2, 'スポーツの日']].forEach(([m, week, name]) => {
    const d = happyMonday(m, week);
    holidays[formatDate(d)] = name;
  });
  Object.keys({ ...holidays }).forEach(key => {
    const d = new Date(key + 'T00:00:00');
    if (d.getDay() === 0) {
      let next = new Date(d);
      next.setDate(next.getDate() + 1);
      while (holidays[formatDate(next)]) next.setDate(next.getDate() + 1);
      holidays[formatDate(next)] = '振替休日';
    }
  });
  return holidays;
}

// ============================================================
// 状態管理
// ============================================================
const _initView = getDefaultGenerateMonth();

const state = {
  staffList: [],
  requests: [],       // shift_requests（希望休）
  assignments: [],     // shift_assignments（現行＝手直し後）
  generatedAssignments: [], // 最後の生成直後（DBスナップショット）
  prevAssignments: [], // 前月の shift_assignments（月跨ぎ連勤チェック用）
  prevRequests: [],    // 前月の shift_requests（月跨ぎ連勤チェック用：調剤など）
  monthlySettings: {},
  currentYear: _initView.year,
  currentMonth: _initView.month,
  holidays: {},
  warnings: [],
  hasGenerated: false,
  // Undo/Redo/Reset用
  baselineAssignments: null,  // 生成直後のスナップショット（リセット先）
  history: [],                // [snapshot, snapshot, ...]
  historyIndex: -1,           // 現在のhistory位置
};

const HISTORY_MAX = 50; // 履歴の最大件数

function saveHistoryToLocal() {
  const yearMonth = getCurrentYearMonth();
  try {
    const data = {
      baseline: state.baselineAssignments,
      history: state.history,
      historyIndex: state.historyIndex
    };
    localStorage.setItem(`shift_history_${yearMonth}`, JSON.stringify(data));
  } catch (e) { console.error('ローカル履歴保存エラー', e); }
}

function loadHistoryFromLocal(yearMonth) {
  try {
    const raw = localStorage.getItem(`shift_history_${yearMonth}`);
    if (raw) return JSON.parse(raw);
  } catch (e) { console.error('ローカル履歴読込エラー', e); }
  return null;
}

// ディープコピー（assignments配列用）
function cloneAssignments(assignments) {
  return assignments.map(a => ({ ...a }));
}

/** 表示・共有の正は DB。比較用に勤怠内容だけ指紋化する（id 等は無視） */
function fingerprintAssignments(assignments) {
  return (assignments || [])
    .map(a => `${a.staff_id}|${a.date}|${a.attendance_type || ''}|${a.work_pattern || ''}|${a.is_manual_override ? 1 : 0}`)
    .sort()
    .join('\n');
}

function assignmentsContentEqual(a, b) {
  return fingerprintAssignments(a) === fingerprintAssignments(b);
}

/** 希望休も他端末で変わりうるため、比較用に内容だけ指紋化する */
function fingerprintRequests(requests) {
  return (requests || [])
    .map(r => `${r.staff_id}|${r.date}|${r.request_type}|${r.note || ''}`)
    .sort()
    .join('\n');
}

function requestsContentEqual(a, b) {
  return fingerprintRequests(a) === fingerprintRequests(b);
}

/** Undo 用履歴を DB の現行に合わせて初期化（生成直後があれば Reset 先にする） */
function initHistoryFromDb(assignments) {
  const current = cloneAssignments(assignments);
  if (state.generatedAssignments.length > 0) {
    state.baselineAssignments = cloneAssignments(state.generatedAssignments).map(a => ({
      year_month: a.year_month,
      staff_id: a.staff_id,
      date: a.date,
      attendance_type: a.attendance_type,
      work_pattern: a.work_pattern || '',
      is_manual_override: false,
    }));
  } else {
    state.baselineAssignments = cloneAssignments(current);
  }
  state.history = [current];
  state.historyIndex = 0;
  saveHistoryToLocal();
  updateUndoRedoButtons();
}

// 履歴にpush（手動変更時に呼ぶ）
function pushHistory() {
  // 現在位置より先の履歴を切り捨て（redoスタックをクリア）
  state.history = state.history.slice(0, state.historyIndex + 1);
  state.history.push(cloneAssignments(state.assignments));
  if (state.history.length > HISTORY_MAX) state.history.shift();
  state.historyIndex = state.history.length - 1;
  updateUndoRedoButtons();
  saveHistoryToLocal();
}

// ============================================================
// ユーティリティ関数（上部に集約）
// ============================================================

// state の現在年月を "YYYY-MM" 形式で返す
function getCurrentYearMonth() {
  return `${state.currentYear}-${String(state.currentMonth + 1).padStart(2, '0')}`;
}

// Date オブジェクトを "M/D（曜）" 形式のラベルに変換
function formatDateLabel(dt) {
  return `${dt.getMonth() + 1}/${dt.getDate()}（${DAY_NAMES[dt.getDay()]}）`;
}

// 履歴からassignmentsを復元してUI更新
async function restoreFromHistory(index) {
  state.historyIndex = index;
  state.assignments = cloneAssignments(state.history[index]);
  const yearMonth = getCurrentYearMonth();
  await saveAssignments(yearMonth, state.assignments);
  renderGantt();
  renderConditionsCheck();
  renderDiffPanel();
  updateUndoRedoButtons();
  saveHistoryToLocal();
}

function handleUndo() {
  if (state.historyIndex > 0) restoreFromHistory(state.historyIndex - 1);
}

function handleRedo() {
  if (state.historyIndex < state.history.length - 1) restoreFromHistory(state.historyIndex + 1);
}

async function handleReset() {
  if (!state.baselineAssignments) return;
  // 生成直後相当へ戻し、手動フラグも必ず落とす
  state.assignments = cloneAssignments(state.baselineAssignments).map(a => ({
    ...a,
    is_manual_override: false,
  }));
  state.history = [cloneAssignments(state.assignments)];
  state.historyIndex = 0;
  await saveAssignments(getCurrentYearMonth(), state.assignments);
  renderGantt();
  renderConditionsCheck();
  renderDiffPanel();
  updateUndoRedoButtons();
  saveHistoryToLocal();
}

function updateUndoRedoButtons() {
  const undoBtn = document.getElementById('btn-undo');
  const redoBtn = document.getElementById('btn-redo');
  const resetBtn = document.getElementById('btn-reset');
  if (undoBtn) undoBtn.disabled = state.historyIndex <= 0;
  if (redoBtn) redoBtn.disabled = state.historyIndex >= state.history.length - 1;
  if (resetBtn) resetBtn.disabled = !state.baselineAssignments || state.historyIndex <= 0;
}

// ============================================================
// 初期化
// ============================================================
document.addEventListener('DOMContentLoaded', async () => {
  bindEvents();
  state.holidays = { ...getHolidays(state.currentYear), ...getHolidays(state.currentYear + 1) };
  renderMonth();
  await loadData();
  // 既存の生成結果があれば読み込み
  await loadExistingAssignments();
});

function bindEvents() {
  document.getElementById('prev-month').addEventListener('click', () => changeMonth(-1));
  document.getElementById('next-month').addEventListener('click', () => changeMonth(1));
  document.getElementById('today-month-btn').addEventListener('click', () => {
    const cal = getCalendarMonthClamped();
    state.currentYear = cal.year;
    state.currentMonth = cal.month;
    state.holidays = { ...getHolidays(state.currentYear), ...getHolidays(state.currentYear + 1) };
    renderMonth();
    loadExistingAssignments();
  });
  document.getElementById('month-label').addEventListener('click', openMonthPicker);
  document.getElementById('picker-cancel').addEventListener('click', closeMonthPicker);
  document.getElementById('month-picker-overlay').addEventListener('click', (e) => {
    if (e.target === e.currentTarget) closeMonthPicker();
  });
  document.getElementById('picker-prev-year').addEventListener('click', () => { pickerYear--; renderMonthPickerGrid(); });
  document.getElementById('picker-next-year').addEventListener('click', () => { pickerYear++; renderMonthPickerGrid(); });
  document.getElementById('btn-generate').addEventListener('click', handleGenerate);
  document.getElementById('btn-csv').addEventListener('click', handleCSVExport);
  const diffCsvBtn = document.getElementById('btn-diff-csv');
  if (diffCsvBtn) diffCsvBtn.addEventListener('click', handleDiffCsvExport);
  document.getElementById('btn-undo').addEventListener('click', handleUndo);
  document.getElementById('btn-redo').addEventListener('click', handleRedo);
  document.getElementById('btn-reset').addEventListener('click', handleReset);
  // セルエディタの外クリックで閉じる
  document.addEventListener('click', (e) => {
    const editor = document.getElementById('cell-editor');
    if (editor.style.display !== 'none' && !editor.contains(e.target) && !e.target.closest('.day-cell')) {
      editor.style.display = 'none';
    }
  });
  setupGanttHover();

  // 他 PC での保存を取り込む（タブが前面に戻ったとき）
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') syncAssignmentsFromDbIfChanged();
  });
  window.addEventListener('focus', () => syncAssignmentsFromDbIfChanged());
}

let _syncAssignmentsInFlight = false;
let _generatingInFlight = false;

/** リモートの生成スナップショットがローカルより新しいか */
function isGeneratedSnapshotNewer(remoteGen, localGen) {
  const remoteAt = remoteGen?.[0]?.generated_at || '';
  const localAt = localGen?.[0]?.generated_at || '';
  if (!remoteAt) return false;
  if (!localAt) return true;
  return remoteAt > localAt;
}

async function syncAssignmentsFromDbIfChanged() {
  if (_syncAssignmentsInFlight || _generatingInFlight) return;
  const editor = document.getElementById('cell-editor');
  if (editor && editor.style.display !== 'none') return; // 編集中は上書きしない

  _syncAssignmentsInFlight = true;
  try {
    const yearMonth = getCurrentYearMonth();

    // 希望休は他端末（希望休ページ）で追加・変更されうる。
    // 生成そのものは handleGenerate で再取得するが、ガントのストライプ・希望一覧・
    // 条件チェック・CSV の勤怠区分は state.requests を見るため、ここでも取り込む。
    const remoteRequests = await loadRequests(yearMonth);
    // 取得失敗（null）のときは古くても既存データを保持する（消えたように見せない）
    const requestsChanged = remoteRequests !== null
      && !requestsContentEqual(remoteRequests, state.requests);
    if (requestsChanged) state.requests = remoteRequests;

    if (!state.hasGenerated) {
      if (requestsChanged) {
        renderOtherList();
        showToast('希望休の変更を反映しました', 'success');
      }
      return;
    }

    const [assignRes, generatedRes] = await Promise.all([
      supabase.from('ogi_shift_assignments').select('*').eq('year_month', yearMonth),
      supabase.from('ogi_shift_generated_assignments').select('*').eq('year_month', yearMonth),
    ]);
    if (assignRes.error) return;
    const remote = assignRes.data || [];
    const remoteGenerated = generatedRes.error ? null : (generatedRes.data || []);

    if (remote.length === 0) {
      if (state.assignments.length > 0) await loadExistingAssignments();
      return;
    }

    const assignmentsChanged = !assignmentsContentEqual(remote, state.assignments);

    // 生成スナップショットは新しいときだけ取り込む（古い上書きで差分マークが残るのを防ぐ）
    let generatedChanged = false;
    if (remoteGenerated) {
      if (assignmentsChanged) {
        if (!isGeneratedSnapshotNewer(state.generatedAssignments, remoteGenerated)) {
          state.generatedAssignments = remoteGenerated;
          generatedChanged = true;
        }
      } else if (isGeneratedSnapshotNewer(remoteGenerated, state.generatedAssignments)) {
        state.generatedAssignments = remoteGenerated;
        generatedChanged = true;
      }
    }

    if (!assignmentsChanged && !requestsChanged && !generatedChanged) return;

    if (assignmentsChanged) {
      state.assignments = remote;
      initHistoryFromDb(state.assignments);
    }
    renderGantt();
    renderConditionsCheck();
    renderOtherList();
    renderDiffPanel();
    if (assignmentsChanged || requestsChanged) {
      showToast(
        assignmentsChanged ? '他の端末の変更を反映しました' : '希望休の変更を反映しました',
        'success',
      );
    }
  } catch (e) {
    console.error(e);
  } finally {
    _syncAssignmentsInFlight = false;
  }
}

// ============================================================
// 月選択モーダル（カスタム実装）
// ============================================================
let pickerYear = new Date().getFullYear();
const MONTH_LABELS = ['1月','2月','3月','4月','5月','6月','7月','8月','9月','10月','11月','12月'];

function openMonthPicker() {
  pickerYear = state.currentYear;
  renderMonthPickerGrid();
  document.getElementById('month-picker-overlay').style.display = 'flex';
}
function closeMonthPicker() {
  document.getElementById('month-picker-overlay').style.display = 'none';
}
function renderMonthPickerGrid() {
  const { min, max } = getMonthWindow();
  document.getElementById('picker-year-label').textContent = `${pickerYear}年`;
  const grid = document.getElementById('picker-month-grid');
  grid.innerHTML = MONTH_LABELS.map((label, i) => {
    const isCurrent = (pickerYear === state.currentYear && i === state.currentMonth);
    const isDisabled = !isMonthInWindow(pickerYear, i);
    return `<button class="month-picker__month-btn${isCurrent ? ' is-current' : ''}" data-month="${i}" ${isDisabled ? 'disabled style="opacity:0.3;cursor:not-allowed;"' : ''}>${label}</button>`;
  }).join('');
  grid.querySelectorAll('.month-picker__month-btn:not([disabled])').forEach(btn => {
    btn.addEventListener('click', () => {
      state.currentYear = pickerYear;
      state.currentMonth = parseInt(btn.dataset.month, 10);
      state.holidays = { ...getHolidays(state.currentYear), ...getHolidays(state.currentYear + 1) };
      renderMonth();
      loadExistingAssignments();
      closeMonthPicker();
    });
  });

  const pPrev = document.getElementById('picker-prev-year');
  const pNext = document.getElementById('picker-next-year');
  if (pPrev) { pPrev.disabled = pickerYear <= min.year; pPrev.style.opacity = pPrev.disabled ? '0.3' : '1'; }
  if (pNext) { pNext.disabled = pickerYear >= max.year; pNext.style.opacity = pNext.disabled ? '0.3' : '1'; }
}

// ============================================================
// ガントチャート ホバー（クロスハイライト）
// ============================================================
function setupGanttHover() {
  const ganttTable = document.getElementById('gantt-table');
  if (!ganttTable) return;

  function clearCrossHighlight() {
    ganttTable.querySelectorAll('.cross-highlight').forEach(c => c.classList.remove('cross-highlight'));
  }

  function clearOtherListHighlight() {
    document.querySelectorAll('.other-list__item.is-gantt-hover').forEach(el => el.classList.remove('is-gantt-hover'));
  }

  function highlightMatchingOtherItems(staffId, dateStr) {
    clearOtherListHighlight();
    if (!staffId || !dateStr) return;
    document.querySelectorAll('.other-list__item--clickable').forEach(item => {
      if (item.dataset.staffId !== staffId) return;
      const start = item.dataset.date;
      const end = item.dataset.endDate || item.dataset.date;
      if (dateStr >= start && dateStr <= end) item.classList.add('is-gantt-hover');
    });
  }

  ganttTable.addEventListener('mouseover', (e) => {
    clearCrossHighlight();
    const cell = e.target.closest('td.day-cell');
    if (!cell) {
      clearOtherListHighlight();
      return;
    }

    // 行のハイライト
    const tr = cell.closest('tr');
    if (tr) {
      tr.querySelectorAll('td').forEach(td => td.classList.add('cross-highlight'));
    }

    // 列のハイライト
    const dateStr = cell.dataset.date;
    if (dateStr) {
      ganttTable.querySelectorAll(`td.day-cell[data-date="${dateStr}"]`).forEach(td => td.classList.add('cross-highlight'));
      const th = ganttTable.querySelector(`th[data-date="${dateStr}"]`);
      if (th) th.classList.add('cross-highlight');
    }

    highlightMatchingOtherItems(cell.dataset.staff, cell.dataset.date);
  });

  ganttTable.addEventListener('mouseleave', () => {
    clearCrossHighlight();
    clearOtherListHighlight();
  });
}

function changeMonth(delta) {
  let nextY = state.currentYear;
  let nextM = state.currentMonth + delta;
  if (nextM > 11) { nextM = 0; nextY++; }
  else if (nextM < 0) { nextM = 11; nextY--; }

  if (!isMonthInWindow(nextY, nextM)) return;

  state.currentMonth = nextM;
  state.currentYear = nextY;
  state.holidays = { ...getHolidays(state.currentYear), ...getHolidays(state.currentYear + 1) };
  renderMonth();
  loadExistingAssignments();
}

function renderMonth() {
  document.getElementById('month-label').textContent = `${state.currentYear}年 ${state.currentMonth + 1}月`;
  const cal = getCalendarMonthClamped();
  const isCalMonth = (state.currentYear === cal.year && state.currentMonth === cal.month);
  document.getElementById('today-month-btn').style.display = isCalMonth ? 'none' : 'inline-block';

  const { min, max } = getMonthWindow();
  const cur = { year: state.currentYear, month: state.currentMonth };
  const prevBtn = document.getElementById('prev-month');
  const nextBtn = document.getElementById('next-month');
  if (prevBtn) prevBtn.disabled = compareYearMonth(cur, min) <= 0;
  if (nextBtn) nextBtn.disabled = compareYearMonth(cur, max) >= 0;
}

// ============================================================
// 条件付き・その他希望リスト描画（希望休ページと同じカード）
// ============================================================
function renderOtherList() {
  const container = document.getElementById('other-list');
  if (!container) return;

  const filtered = state.requests
    .filter(r => r.request_type !== 'off' || (r.request_type === 'off' && r.note))
    .sort((a, b) => {
      if (a.staff_id !== b.staff_id) return a.staff_id.localeCompare(b.staff_id);
      return a.date.localeCompare(b.date);
    });

  const grouped = [];
  filtered.forEach(r => {
    const last = grouped.length > 0 ? grouped[grouped.length - 1] : null;
    if (last && last.staff_id === r.staff_id && last.request_type === r.request_type && last.note === r.note) {
      const nextDate = new Date(new Date(last.end_date + 'T00:00:00').getTime() + 86400000);
      if (r.date === formatDate(nextDate)) { last.end_date = r.date; return; }
    }
    grouped.push({ ...r, start_date: r.date, end_date: r.date });
  });
  grouped.sort((a, b) => a.start_date.localeCompare(b.start_date));

  if (grouped.length === 0) {
    container.innerHTML = `<div class="other-list__title">条件付き・その他の希望 <span class="other-list__count">0件</span></div>`;
    return;
  }

  let html = `<div class="other-list__title">条件付き・その他の希望 <span class="other-list__count">${grouped.length}件</span></div>`;
  html += '<div class="other-list__items">';
  grouped.forEach(g => {
    const staff = state.staffList.find(s => s.id === g.staff_id);
    const lastName = (staff?.name || '不明').split(/[\s　]+/)[0];
    const startDt = new Date(g.start_date + 'T00:00:00');
    const endDt = new Date(g.end_date + 'T00:00:00');
    let dateLabel = `${startDt.getMonth() + 1}/${startDt.getDate()}（${DAY_NAMES[startDt.getDay()]}）`;
    if (g.start_date !== g.end_date) {
      dateLabel += `〜${endDt.getMonth() + 1}/${endDt.getDate()}（${DAY_NAMES[endDt.getDay()]}）`;
    }

    let typeLabel, itemCls;
    if (g.request_type === 'am') { typeLabel = 'AM可'; itemCls = 'other-list__item--am'; }
    else if (g.request_type === 'pm') { typeLabel = 'PM可'; itemCls = 'other-list__item--pm'; }
    else if (g.request_type === 'dispense') { typeLabel = '調剤'; itemCls = 'other-list__item--dispense'; }
    else if (g.request_type === 'ringo') { typeLabel = 'りんご'; itemCls = 'other-list__item--ringo'; }
    else if (g.request_type === 'work_ebisu') { typeLabel = '勤務（恵比寿）'; itemCls = 'other-list__item--work-ebisu'; }
    else if (g.request_type === 'work_shibuya') { typeLabel = '勤務（渋谷）'; itemCls = 'other-list__item--work-shibuya'; }
    else if (g.request_type === 'off') { typeLabel = '休み'; itemCls = 'other-list__item--off'; }
    else { typeLabel = 'その他'; itemCls = 'other-list__item--other'; }

    const noteHtml = g.note ? `<span class="other-list__note">${escapeHtml(g.note)}</span>` : '';
    html += `<div class="other-list__item other-list__item--clickable ${itemCls}" data-staff-id="${g.staff_id}" data-date="${g.start_date}" data-end-date="${g.end_date}" data-type="${g.request_type}">
      <span class="other-list__date">${dateLabel}</span>
      <span class="other-list__staff">${escapeHtml(lastName)} ${typeLabel}</span>
      ${noteHtml}
    </div>`;
  });
  html += '</div>';
  container.innerHTML = html;

  container.querySelectorAll('.other-list__item--clickable').forEach(item => {
    item.addEventListener('mouseenter', () => {
      const startDate = new Date(item.dataset.date + 'T00:00:00');
      const endDate = new Date((item.dataset.endDate || item.dataset.date) + 'T00:00:00');
      const reqType = item.dataset.type;
      const d = new Date(startDate);
      while (d <= endDate) {
        const cell = document.querySelector(`.day-cell[data-staff="${item.dataset.staffId}"][data-date="${formatDate(d)}"]`);
        if (cell) cell.classList.add(`is-hover-${reqType}`);
        d.setDate(d.getDate() + 1);
      }
    });
    item.addEventListener('mouseleave', () => {
      const startDate = new Date(item.dataset.date + 'T00:00:00');
      const endDate = new Date((item.dataset.endDate || item.dataset.date) + 'T00:00:00');
      const reqType = item.dataset.type;
      const d = new Date(startDate);
      while (d <= endDate) {
        const cell = document.querySelector(`.day-cell[data-staff="${item.dataset.staffId}"][data-date="${formatDate(d)}"]`);
        if (cell) cell.classList.remove(`is-hover-${reqType}`);
        d.setDate(d.getDate() + 1);
      }
    });
  });
}

// ============================================================
// データ取得
// ============================================================
async function loadData() {
  const [staffRes, settingsRes] = await Promise.all([
    // 希望休ページ（main.js の loadStaffList）と同じ条件にそろえる
    supabase.from('ogi_staff').select('*').eq('is_active', true).order('display_order'),
    supabase.from('ogi_monthly_settings').select('*'),
  ]);
  if (staffRes.error) { console.error(staffRes.error); return; }
  if (settingsRes.error) { console.error(settingsRes.error); return; }
  state.staffList = staffRes.data || [];
  // monthly_settings を year_month → employee_days_off の map に変換
  state.monthlySettings = {};
  (settingsRes.data || []).forEach(s => { state.monthlySettings[s.year_month] = s.employee_days_off; });
}

async function loadRequests(yearMonth) {
  const [year, month] = yearMonth.split('-').map(Number);
  const startDate = `${year}-${String(month).padStart(2, '0')}-01`;
  const lastDay = new Date(year, month, 0).getDate();
  const endDate = `${year}-${String(month).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;

  const { data, error } = await supabase
    .from('ogi_shift_requests')
    .select('*')
    .gte('date', startDate)
    .lte('date', endDate);
  // 取得失敗を「0件」と取り違えると希望休が消えたように見えるため、null を返して区別する
  if (error) { console.error(error); return null; }
  const rows = data || [];
  // 退職者の希望はガントに行がなく一覧でも「不明」になるため、在籍スタッフ分だけ扱う
  if (state.staffList.length === 0) return rows;
  const activeIds = new Set(state.staffList.map(s => s.id));
  return rows.filter(r => activeIds.has(r.staff_id));
}

// "YYYY-MM" の前月を "YYYY-MM" で返す
function getPrevYearMonth(yearMonth) {
  const [year, month] = yearMonth.split('-').map(Number);
  let py = year, pm = month - 1;
  if (pm < 1) { pm = 12; py--; }
  return `${py}-${String(pm).padStart(2, '0')}`;
}

// 前月のシフト確定結果・希望休を読み込む（月跨ぎ連勤チェック用）
async function loadPrevMonthContext(yearMonth) {
  const prevYM = getPrevYearMonth(yearMonth);
  const [assignRes, prevReqs] = await Promise.all([
    supabase.from('ogi_shift_assignments').select('*').eq('year_month', prevYM),
    loadRequests(prevYM),
  ]);
  if (assignRes.error) { console.error(assignRes.error); state.prevAssignments = []; }
  else { state.prevAssignments = assignRes.data || []; }
  state.prevRequests = prevReqs || [];
  // 前月の希望休が取れないと月跨ぎ連勤チェックが甘くなるため、成否を返す
  return !assignRes.error && prevReqs !== null;
}

async function loadExistingAssignments() {
  const yearMonth = getCurrentYearMonth();

  // 描画のための希望休データ・前月コンテキストを先にロード
  const requests = await loadRequests(yearMonth);
  if (requests === null) showToast('希望休の取得に失敗しました', 'error');
  state.requests = requests || [];
  await loadPrevMonthContext(yearMonth);

  const [assignRes, generatedRes] = await Promise.all([
    supabase.from('ogi_shift_assignments').select('*').eq('year_month', yearMonth),
    supabase.from('ogi_shift_generated_assignments').select('*').eq('year_month', yearMonth),
  ]);
  if (assignRes.error) { console.error(assignRes.error); return; }
  if (generatedRes.error) {
    console.error(generatedRes.error);
    state.generatedAssignments = [];
  } else {
    state.generatedAssignments = generatedRes.data || [];
  }

  // 表示の正は常に DB（手動修正も upsert / save 済み）。localStorage は Undo 用のみ。
  state.assignments = assignRes.data || [];
  if (state.assignments.length > 0) {
    state.hasGenerated = true;
    document.getElementById('btn-csv').disabled = false;

    const localData = loadHistoryFromLocal(yearMonth);
    const tip = localData?.history?.[localData.historyIndex ?? (localData.history?.length - 1)];
    // 同じ PC で Undo を続けられるのは、ローカル先端が DB と一致するときだけ
    if (localData?.history?.length > 0 && tip && assignmentsContentEqual(tip, state.assignments)) {
      state.baselineAssignments = localData.baseline || cloneAssignments(state.assignments);
      state.history = localData.history;
      state.historyIndex = localData.historyIndex ?? (localData.history.length - 1);
      updateUndoRedoButtons();
    } else {
      initHistoryFromDb(state.assignments);
    }
    renderGantt();
    renderConditionsCheck();
    renderOtherList();
    renderDiffPanel();
  } else {
    state.hasGenerated = false;
    state.generatedAssignments = [];
    document.getElementById('btn-csv').disabled = true;
    document.getElementById('gantt-table').style.display = 'none';
    document.getElementById('gantt-placeholder').style.display = 'flex';
    const condPanel = document.getElementById('conditions-panel');
    if (condPanel) condPanel.style.display = 'none';
    renderOtherList(); // 月変更時にも条件付き一覧を更新
    renderDiffPanel();

    state.baselineAssignments = null;
    state.history = [];
    state.historyIndex = -1;
    updateUndoRedoButtons();
  }
}

// ============================================================
// シフト生成アルゴリズム
// ============================================================
async function handleGenerate() {
  if (state.hasGenerated) {
    const diffCount = collectGeneratedDiffs().length;
    const extra = diffCount > 0
      ? `\n手動で変えたマスが ${diffCount} 件あります。`
      : '';
    if (!confirm(`この月のシフトを再生成します。${extra}\n生成直後の記録も新しい結果で上書きされます。`)) return;
  }

  const btn = document.getElementById('btn-generate');
  btn.disabled = true;
  btn.innerHTML = '<span class="loader"></span> 生成中...';
  _generatingInFlight = true;

  try {
    const yearMonth = getCurrentYearMonth();
    // 希望休が取得できないまま生成すると、希望休を無視したシフトができてしまう
    const requests = await loadRequests(yearMonth);
    if (requests === null) throw new Error('希望休を取得できませんでした。通信状況を確認して再度お試しください');
    state.requests = requests;
    const prevOk = await loadPrevMonthContext(yearMonth);
    if (!prevOk) throw new Error('前月のシフト・希望休を取得できませんでした。通信状況を確認して再度お試しください');

    // スコアリング生成：複数回試行して最高スコアを採用
    const TRIAL_COUNT = 30;
    let bestAssignments = null;
    let bestScore = -Infinity;
    let bestBreakdown = [];
    let bestWarnings = [];

    // 1回目はランダムなし（ベースライン）
    for (let trial = 0; trial < TRIAL_COUNT; trial++) {
      const randomize = trial > 0;
      const result = generateShifts(yearMonth, [], new Set(), randomize);
      const { score, breakdown } = scoreShifts(result, yearMonth);
      if (score > bestScore) {
        bestScore = score;
        bestBreakdown = breakdown;
        bestAssignments = result;
        bestWarnings = [...state.warnings];
      }
    }

    // 生成直後＝リセット相当：手動フラグなし・差分なしのクリーン状態で保存
    const generatedAt = new Date().toISOString();
    const clean = bestAssignments.map(a => ({
      year_month: a.year_month,
      staff_id: a.staff_id,
      date: a.date,
      attendance_type: a.attendance_type,
      work_pattern: a.work_pattern || '',
      is_manual_override: false,
    }));

    await saveAssignments(yearMonth, clean);
    await saveGeneratedAssignments(yearMonth, clean, generatedAt);

    state.assignments = clean;
    state.generatedAssignments = clean.map(a => ({
      year_month: a.year_month,
      staff_id: a.staff_id,
      date: a.date,
      attendance_type: a.attendance_type,
      work_pattern: a.work_pattern || '',
      generated_at: generatedAt,
    }));
    state.warnings = bestWarnings;
    state.lastScore = bestScore;
    state.lastBreakdown = bestBreakdown;
    state.hasGenerated = true;
    state.baselineAssignments = cloneAssignments(clean);
    state.history = [cloneAssignments(clean)];
    state.historyIndex = 0;
    updateUndoRedoButtons();
    saveHistoryToLocal();

    console.log(`シフト生成完了 スコア: ${bestScore}`, bestBreakdown);

    document.getElementById('btn-csv').disabled = false;
    renderGantt();
    renderConditionsCheck();
    renderDiffPanel();
  } catch (err) {
    console.error(err);
    showToast('生成エラー: ' + err.message, 'error');
  } finally {
    _generatingInFlight = false;
    btn.disabled = false;
    btn.innerHTML = '<i data-lucide="sparkles" style="width:16px;height:16px;"></i> シフト生成';
    lucide.createIcons();
  }
}

// ============================================================
// チェック用ヘルパー関数（scoreShifts / renderConditionsCheck 共通）
// ============================================================
function _staffAssignments(assignments, staffId) {
  return assignments.filter(a => a.staff_id === staffId);
}
function _workDays(assignments, staffId) {
  return _staffAssignments(assignments, staffId).filter(a => a.work_pattern && a.work_pattern !== '');
}
function _restDays(assignments, staffId) {
  return _staffAssignments(assignments, staffId).filter(a => !a.work_pattern || a.work_pattern === '');
}
function _countPattern(assignments, staffId, pattern) {
  return _staffAssignments(assignments, staffId).filter(a => a.work_pattern === pattern).length;
}

const _EBISU_FULL = new Set([PATTERNS.EMPLOYEE_EBISU, PATTERNS.PART_EBISU]);
const _EBISU_HALF = new Set([PATTERNS.AM_PART_EBISU, PATTERNS.PM_PART_EBISU]);
const _SHIBUYA_FULL = new Set([PATTERNS.EMPLOYEE_SHIBUYA, PATTERNS.PART_SHIBUYA, PATTERNS.DEV]);
const _SHIBUYA_HALF = new Set([PATTERNS.AM_PART_SHIBUYA, PATTERNS.PM_PART_SHIBUYA]);

// 1日の店舗別 薬剤師/事務人数（半日は 0.5）
function _dayRoleCounts(assignments, staffList, dateStr) {
  const counts = { ebisuPharm: 0, ebisuOffice: 0, shibuyaPharm: 0, shibuyaOffice: 0 };
  for (const a of assignments) {
    if (a.date !== dateStr || !a.work_pattern) continue;
    const staff = staffList.find(s => s.id === a.staff_id);
    const bucket = staff?.role === 'pharmacist' ? 'Pharm' : staff?.role === 'office' ? 'Office' : null;
    if (!bucket) continue;
    let store = null;
    let weight = 1;
    if (_EBISU_FULL.has(a.work_pattern)) store = 'ebisu';
    else if (_EBISU_HALF.has(a.work_pattern)) { store = 'ebisu'; weight = 0.5; }
    else if (_SHIBUYA_FULL.has(a.work_pattern)) store = 'shibuya';
    else if (_SHIBUYA_HALF.has(a.work_pattern)) { store = 'shibuya'; weight = 0.5; }
    if (!store) continue;
    counts[`${store}${bucket}`] += weight;
  }
  return counts;
}
// 前月末から継続している連勤日数を集計（月跨ぎ連勤対策）
//   streakWork       : 前月末からの連続「実働」日数（調剤は含めない＝_maxConsecutiveWork相当）
//   streakAll        : 前月末からの連続「実働＋調剤」日数（_maxConsecutiveWorkIncludingDispense相当）
//   includesDispense : streakAll に調剤日が含まれるか
//   prevLastDate     : 前月末日（"YYYY-MM-DD"）
// 前月末日が休みなら連勤は途切れているため streak は 0 になる。
function _getPrevCarryover(staffId, yearMonth) {
  const prevYM = getPrevYearMonth(yearMonth);
  const [py, pm] = prevYM.split('-').map(Number);
  const prevDays = new Date(py, pm, 0).getDate();
  const prevLastDate = `${prevYM}-${String(prevDays).padStart(2, '0')}`;

  const workSet = new Set();
  state.prevAssignments.forEach(a => {
    if (a.staff_id === staffId && a.work_pattern && a.work_pattern !== '') workSet.add(a.date);
  });
  const dispenseSet = new Set();
  state.prevRequests.forEach(r => {
    if (r.staff_id === staffId && r.request_type === 'dispense') dispenseSet.add(r.date);
  });

  let streakWork = 0, streakAll = 0, includesDispense = false, workBroken = false;
  const d = new Date(prevLastDate + 'T00:00:00');
  while (true) {
    const ds = formatDate(d);
    const isWork = workSet.has(ds);
    const isDispense = dispenseSet.has(ds);
    if (!isWork && !isDispense) break; // 休み→連勤途切れ
    streakAll++;
    if (isDispense) includesDispense = true;
    // 実働のみの連勤は、調剤日（＝実働なし）が挟まると途切れる
    if (!workBroken) {
      if (isWork) streakWork++;
      else workBroken = true;
    }
    d.setDate(d.getDate() - 1);
  }
  return { streakWork, streakAll, includesDispense, prevLastDate };
}
// opts.withCarry=true のとき { max, carry, carriedIntoMax } を返す（既定は max のみ返す＝後方互換）
//   carry          : 前月末からの繰り越し連勤日数
//   carriedIntoMax : 最大連勤区間が前月繰り越しを含むか（注記の要否判定に使う）
function _maxConsecutiveWork(assignments, staffId, yearMonth, opts = {}) {
  const sorted = _staffAssignments(assignments, staffId).sort((a, b) => a.date.localeCompare(b.date));
  const carry = yearMonth ? _getPrevCarryover(staffId, yearMonth).streakWork : 0;
  let max = 0, count = carry;          // 前月末からの連勤を引き継ぐ（当月初日が休みなら最初のループで count=0 にリセットされる）
  let runHasCarry = carry > 0;         // 現在の連勤区間が前月繰り越しを含むか
  let carriedIntoMax = false;          // max を記録した区間が前月繰り越しを含むか
  for (const a of sorted) {
    if (a.work_pattern && a.work_pattern !== '') {
      count++;
      if (count > max) { max = count; carriedIntoMax = runHasCarry; }
    } else { count = 0; runHasCarry = false; }
  }
  return opts.withCarry ? { max, carry, carriedIntoMax } : max;
}
function _maxConsecutiveWorkIncludingDispense(assignments, staffId, yearMonth, daysInMonth, opts = {}) {
  const works = _workDays(assignments, staffId).map(a => a.date);
  const dispenses = state.requests.filter(r => r.staff_id === staffId && r.request_type === 'dispense').map(r => r.date);
  const allWorkDates = new Set([...works, ...dispenses]);
  const carry = _getPrevCarryover(staffId, yearMonth).streakAll; // 前月末からの連勤（調剤含む）を引き継ぐ
  let max = 0, currentConsec = carry;
  let runHasCarry = carry > 0;
  let carriedIntoMax = false;
  for (let d = 1; d <= daysInMonth; d++) {
    const dateStr = `${yearMonth}-${String(d).padStart(2, '0')}`;
    if (allWorkDates.has(dateStr)) {
      currentConsec++;
      if (currentConsec > max) { max = currentConsec; carriedIntoMax = runHasCarry; }
    } else { currentConsec = 0; runHasCarry = false; }
  }
  return opts.withCarry ? { max, carry, carriedIntoMax } : max;
}
// 連勤チェック項目の表示テキスト。最大連勤区間が前月末からの連勤を含む場合だけ「（前月末から+N）」を付す。
function _consecValueText(detail) {
  return detail.carriedIntoMax && detail.carry > 0
    ? `${detail.max}日（前月末から+${detail.carry}）`
    : `${detail.max}日`;
}
function _countSundays(assignments, staffId) {
  return _workDays(assignments, staffId).filter(a => new Date(a.date + 'T00:00:00').getDay() === 0).length;
}
function _checkConsecutiveRestPairs(assignments, staffId) {
  const rests = _restDays(assignments, staffId).map(a => a.date).sort();
  let pairs = 0;
  for (let i = 0; i < rests.length - 1; i++) {
    const d1 = new Date(rests[i] + 'T00:00:00');
    const d2 = new Date(rests[i + 1] + 'T00:00:00');
    if ((d2 - d1) / 86400000 === 1) { pairs++; i++; }
  }
  return pairs;
}
function _restOverlap(assignments, id1, id2) {
  const r1 = new Set(_restDays(assignments, id1).map(a => a.date));
  const r2 = new Set(_restDays(assignments, id2).map(a => a.date));
  let overlap = 0;
  for (const d of r1) {
    if (r2.has(d) && new Date(d + 'T00:00:00').getDay() !== 0) overlap++;
  }
  return overlap;
}
function _countCrossStore(assignments, staffId, mainStore) {
  const mainPattern = mainStore === 'ebisu' ? PATTERNS.PART_EBISU : PATTERNS.PART_SHIBUYA;
  return _workDays(assignments, staffId).filter(a => a.work_pattern !== mainPattern).length;
}
function _getWeeklyBreakdown(assignments, staffId) {
  const weeks = {};
  for (const a of _workDays(assignments, staffId)) {
    const dt = new Date(a.date + 'T00:00:00');
    const wk = Math.floor((dt.getDate() - 1) / 7);
    weeks[wk] = (weeks[wk] || 0) + 1;
  }
  return weeks;
}
function _dispenseCount(staffId) {
  return state.requests.filter(r => r.staff_id === staffId && r.request_type === 'dispense').length;
}

// ============================================================
// 全チェック実行（共通エンジン）
// scoreShifts と renderConditionsCheck の両方がこれを使う
// ============================================================
function runAllChecks(assignments, yearMonth) {
  const staffList = state.staffList.filter(s => s.is_active);
  const [year, month] = yearMonth.split('-').map(Number);
  const daysInMonth = new Date(year, month, 0).getDate();
  const daysOff = state.monthlySettings[yearMonth] || 10;

  // スタッフ分類
  const murakami = staffList.find(s => s.staff_type === 'special');
  const shinoda = staffList.find(s => s.staff_type === 'employee' && s.assigned_store === 'shibuya');
  const ono = staffList.find(s => s.staff_type === 'employee' && s.assigned_store === 'ebisu');
  const tokunaga = staffList.find(s => s.staff_type === 'part_time' && s.role === 'pharmacist');
  const officeStaff = staffList.filter(s => s.staff_type === 'part_time' && s.role === 'office');

  // ショートカット
  const work = (id) => _workDays(assignments, id);
  const rest = (id) => _restDays(assignments, id);

  // ===== 全体チェック =====
  const globalItems = [];

  // G1. 店舗充足
  let ebisuShort = 0, shibuyaShort = 0;
  for (let d = 1; d <= daysInMonth; d++) {
    const dateStr = `${yearMonth}-${String(d).padStart(2, '0')}`;
    const dow = new Date(dateStr + 'T00:00:00').getDay();
    const dayWork = assignments.filter(a => a.date === dateStr && a.work_pattern && a.work_pattern !== '');
    if (dow !== 0) {
      const ep = dayWork.filter(a => [PATTERNS.EMPLOYEE_EBISU, PATTERNS.PART_EBISU].includes(a.work_pattern))
        .filter(a => staffList.find(s => s.id === a.staff_id)?.role === 'pharmacist').length;
      const eo = dayWork.filter(a => [PATTERNS.EMPLOYEE_EBISU, PATTERNS.PART_EBISU].includes(a.work_pattern))
        .filter(a => staffList.find(s => s.id === a.staff_id)?.role === 'office').length;
      if (ep < 1) ebisuShort++;
      if (eo < 1) ebisuShort++;
    }
    const sp = dayWork.filter(a => [PATTERNS.EMPLOYEE_SHIBUYA, PATTERNS.PART_SHIBUYA].includes(a.work_pattern))
      .filter(a => staffList.find(s => s.id === a.staff_id)?.role === 'pharmacist').length;
    const so = dayWork.filter(a => [PATTERNS.EMPLOYEE_SHIBUYA, PATTERNS.PART_SHIBUYA].includes(a.work_pattern))
      .filter(a => staffList.find(s => s.id === a.staff_id)?.role === 'office').length;
    if (sp < 1) shibuyaShort++;
    if (so < 1) shibuyaShort++;
  }
  globalItems.push(
    { id: 'G1-ebisu', tag: '絶対', status: ebisuShort === 0 ? 'pass' : 'fail', text: '恵比寿（薬1+事1）', value: ebisuShort === 0 ? '充足' : `${ebisuShort}日不足`, scoreDelta: ebisuShort > 0 ? -100 * ebisuShort : 0 },
    { id: 'G1-shibuya', tag: '絶対', status: shibuyaShort === 0 ? 'pass' : 'fail', text: '渋谷（薬1+事1）', value: shibuyaShort === 0 ? '充足' : `${shibuyaShort}日不足`, scoreDelta: shibuyaShort > 0 ? -100 * shibuyaShort : 0 },
  );

  // G2. 希望休・調剤反映（出勤禁止日）
  let violations = 0;
  const blockedRequests = state.requests.filter(r => r.request_type === 'off' || r.request_type === 'dispense');
  for (const req of blockedRequests) {
    const assign = assignments.find(a => a.staff_id === req.staff_id && a.date === req.date);
    if (assign && assign.work_pattern && assign.work_pattern !== '') violations++;
  }
  globalItems.push(
    { id: 'G2', tag: '絶対', status: violations === 0 ? 'pass' : 'fail', text: '希望休・調剤が全て反映されている', value: violations === 0 ? '○' : `${violations}件違反`, scoreDelta: 0 },
  );

  // G3. 勤務確定反映（希望休と同列のハード制約。店舗まで一致しているか）
  const fixedRequests = state.requests.filter(r => WORK_REQUEST_STORE[r.request_type] && r.date.startsWith(yearMonth));
  const EBISU_PATTERNS = [PATTERNS.EMPLOYEE_EBISU, PATTERNS.PART_EBISU, PATTERNS.AM_PART_EBISU, PATTERNS.PM_PART_EBISU];
  const SHIBUYA_PATTERNS = [PATTERNS.EMPLOYEE_SHIBUYA, PATTERNS.PART_SHIBUYA, PATTERNS.AM_PART_SHIBUYA, PATTERNS.PM_PART_SHIBUYA];
  let fixedViolations = 0;
  for (const req of fixedRequests) {
    const assign = assignments.find(a => a.staff_id === req.staff_id && a.date === req.date);
    const expected = WORK_REQUEST_STORE[req.request_type] === STORES.EBISU ? EBISU_PATTERNS : SHIBUYA_PATTERNS;
    if (!assign || !expected.includes(assign.work_pattern)) fixedViolations++;
  }
  if (fixedRequests.length > 0) {
    globalItems.push(
      { id: 'G3', tag: '絶対', status: fixedViolations === 0 ? 'pass' : 'fail', text: `勤務確定が全て反映されている（${fixedRequests.length}件）`, value: fixedViolations === 0 ? '○' : `${fixedViolations}件違反`, scoreDelta: 0 },
    );
  }

  // ===== スタッフ別チェック =====
  const staffChecks = {}; // staffId → { name, section, items[] }

  // --- 小野（恵比寿固定） ---
  if (ono) {
    const restCount = rest(ono.id).length;
    const allEbisu = work(ono.id).every(a => a.work_pattern === PATTERNS.EMPLOYEE_EBISU);
    const consecD = _maxConsecutiveWork(assignments, ono.id, yearMonth, { withCarry: true });
    const consec = consecD.max;
    const restDateList = rest(ono.id).map(a => a.date).sort();
    let nonSundayPairs = 0;
    for (let i = 0; i < restDateList.length - 1; i++) {
      const d1 = new Date(restDateList[i] + 'T00:00:00');
      const d2 = new Date(restDateList[i + 1] + 'T00:00:00');
      if ((d2 - d1) / 86400000 === 1) {
        const isEbisuOffDay = (dt, ds) => dt.getDay() === 0 || isStoreClosed(STORES.EBISU, ds);
        if (!isEbisuOffDay(d1, restDateList[i]) && !isEbisuOffDay(d2, restDateList[i + 1])) nonSundayPairs++;
        i++;
      }
    }
    const sundayPairs = _checkConsecutiveRestPairs(assignments, ono.id) - nonSundayPairs;

    staffChecks[ono.id] = {
      name: ono.name, section: '薬剤師', items: [
        { id: 'ono-store', tag: '絶対', status: allEbisu ? 'pass' : 'fail', text: '恵比寿固定', value: allEbisu ? '○' : '他店あり', scoreDelta: 0 },
        { id: 'ono-rest', tag: '絶対', status: restCount === daysOff ? 'pass' : 'warn', text: `公休数 (${daysOff}日)`, value: `${restCount}日`, scoreDelta: 0 },
        { id: 'ono-consec', tag: '絶対', status: consec <= 5 ? 'pass' : 'fail', text: '連勤：5連勤まで', value: _consecValueText(consecD), scoreDelta: consec > 5 ? -50 * (consec - 5) : 0 },
        { id: 'ono-sundaypair', tag: '高', status: sundayPairs >= 1 ? 'pass' : 'warn', text: '日曜隣接2連休', value: `${sundayPairs}回`, scoreDelta: 0 },
        { id: 'ono-nonsunpair', tag: '高', status: nonSundayPairs === 0 ? 'pass' : 'warn', text: '日曜日を含まない連休', value: nonSundayPairs === 0 ? 'なし○' : `${nonSundayPairs}回`, scoreDelta: nonSundayPairs > 0 ? -nonSundayPairs * 20 : 0 },
      ]
    };
  }

  // --- 信太（渋谷固定） ---
  if (shinoda) {
    const restCount = rest(shinoda.id).length;
    const allShibuya = work(shinoda.id).every(a =>
      a.work_pattern === PATTERNS.EMPLOYEE_SHIBUYA || a.work_pattern === PATTERNS.DEV
    );
    const consecD = _maxConsecutiveWork(assignments, shinoda.id, yearMonth, { withCarry: true });
    const consec = consecD.max;
    const pairs = _checkConsecutiveRestPairs(assignments, shinoda.id);
    const restDateList = rest(shinoda.id).map(a => a.date).sort();
    let adjacentPairs = 0;
    for (let i = 0; i < restDateList.length - 2; i++) {
      const d1 = new Date(restDateList[i] + 'T00:00:00');
      const d2 = new Date(restDateList[i + 1] + 'T00:00:00');
      const d3 = new Date(restDateList[i + 2] + 'T00:00:00');
      if ((d2 - d1) / 86400000 === 1 && (d3 - d2) / 86400000 === 1) adjacentPairs++;
    }
    const items = [
      { id: 'shinoda-store', tag: '絶対', status: allShibuya ? 'pass' : 'fail', text: '渋谷固定', value: allShibuya ? '○' : '他店あり', scoreDelta: 0 },
      { id: 'shinoda-rest', tag: '絶対', status: restCount === daysOff ? 'pass' : 'warn', text: `公休数 (${daysOff}日)`, value: `${restCount}日`, scoreDelta: 0 },
      { id: 'shinoda-consec', tag: '絶対', status: consec <= 5 ? 'pass' : 'fail', text: '連勤：5連勤まで', value: _consecValueText(consecD), scoreDelta: consec > 5 ? -50 * (consec - 5) : 0 },
      { id: 'shinoda-pairs', tag: '低', status: pairs >= 2 ? 'pass' : 'warn', text: '2連休取得回数（シフトに余裕がある場合）', value: `${pairs}回`, scoreDelta: pairs > 0 ? pairs * 5 : 0 },
      { id: 'shinoda-adjpair', tag: '高', status: adjacentPairs === 0 ? 'pass' : 'warn', text: '連休同士の過度な近接回避', value: adjacentPairs === 0 ? '○' : `${adjacentPairs}箇所`, scoreDelta: adjacentPairs > 0 ? -adjacentPairs * 20 : 0 },
    ];
    if (ono) {
      const overlap = _restOverlap(assignments, shinoda.id, ono.id);
      items.push({ id: 'shinoda-overlap', tag: '高', status: overlap === 0 ? 'pass' : 'fail', text: '小野との公休被り', value: `${overlap}日`, scoreDelta: overlap > 0 ? -overlap * 30 : 0 });
    }
    staffChecks[shinoda.id] = { name: shinoda.name, section: '薬剤師', items };
  }

  // --- 徳永（パート薬剤師） ---
  if (tokunaga) {
    const workCount = work(tokunaga.id).length;
    const consecD = _maxConsecutiveWork(assignments, tokunaga.id, yearMonth, { withCarry: true });
    const consec = consecD.max;
    const consecDispD = _maxConsecutiveWorkIncludingDispense(assignments, tokunaga.id, yearMonth, daysInMonth, { withCarry: true });
    const consecDispense = consecDispD.max;
    const sundays = _countSundays(assignments, tokunaga.id);
    let storeViolations = 0;
    for (const a of work(tokunaga.id)) {
      const dow = new Date(a.date + 'T00:00:00').getDay();
      const onoRest = ono && _restDays(assignments, ono.id).some(r => r.date === a.date);
      const shinodaRest = shinoda && _restDays(assignments, shinoda.id).some(r => r.date === a.date);
      const counts = _dayRoleCounts(assignments, staffList, a.date);
      const atEbisu = a.work_pattern === PATTERNS.PART_EBISU;
      const atShibuya = a.work_pattern === PATTERNS.PART_SHIBUYA;
      if (dow === 0) {
        if (!atShibuya) storeViolations++;
        else if (!shinodaRest && counts.shibuyaOffice > 0) storeViolations++;
      } else if (onoRest) {
        if (!atEbisu) storeViolations++;
      } else if (shinodaRest) {
        if (!atShibuya) storeViolations++;
      } else if (!(atEbisu && counts.ebisuOffice === 0) && !(atShibuya && counts.shibuyaOffice === 0)) {
        storeViolations++;
      }
    }
    const daysOk = workCount <= 22;
    const daysWarn = workCount > 17;
    staffChecks[tokunaga.id] = {
      name: tokunaga.name, section: '薬剤師', items: [
        { id: 'tok-days', tag: '絶対', status: !daysOk ? 'fail' : daysWarn ? 'warn' : 'pass', text: '勤務日数（穴埋め優先 / MAX22日・17日未達OK）', value: `${workCount}日`, scoreDelta: workCount > 22 ? -(workCount - 22) * 5 : 0 },
        { id: 'tok-sun', tag: '絶対', status: sundays <= 2 ? 'pass' : 'fail', text: '日曜出勤：2回まで', value: `${sundays}回`, scoreDelta: 0 },
        { id: 'tok-consec', tag: '絶対', status: consec <= 5 ? 'pass' : 'fail', text: '連勤：5連勤まで', value: _consecValueText(consecD), scoreDelta: consec > 5 ? -50 * (consec - 5) : 0 },
        { id: 'tok-disp', tag: '絶対', status: consecDispense <= 5 ? 'pass' : 'fail', text: '「調剤」の希望休を含めた連続勤務日数：5連勤まで', value: _consecValueText(consecDispD), scoreDelta: consecDispense > 5 ? -50 * (consecDispense - 5) : 0 },
        { id: 'tok-store', tag: '絶対', status: storeViolations === 0 ? 'pass' : 'warn', text: '不足日は穴の店舗、平常日の薬2は事務0の日のみ', value: storeViolations === 0 ? '○' : `${storeViolations}日逸脱`, scoreDelta: 0 },
      ]
    };
  }

  // --- 村上（自動配置なし・手動のみ） ---
  if (murakami) {
    const mWork = work(murakami.id).length;
    staffChecks[murakami.id] = {
      name: murakami.name, section: '薬剤師', items: [
        { id: 'mura-days', tag: '中', status: mWork === 0 ? 'pass' : 'warn', text: '出勤日数（自動除外・手動のみ／希望休は反映）', value: `${mWork}日`, scoreDelta: mWork > 0 ? -mWork * 10 : 0 },
      ]
    };
  }

  // --- 事務パート ---
  for (const staff of officeStaff) {
    const workCount = work(staff.id).length;
    const consecD = _maxConsecutiveWork(assignments, staff.id, yearMonth, { withCarry: true });
    const consec = consecD.max;
    const cond = staff.work_conditions || {};
    const mainStore = (staff.store_priority?.ebisu ?? 99) <= 2 ? 'ebisu' : 'shibuya';
    const crossCount = _countCrossStore(assignments, staff.id, mainStore);
    const storeName = mainStore === 'ebisu' ? '恵比寿' : '渋谷';
    const pri = staff.store_priority || {};
    const items = [];

    // 勤務日数（調剤含む）
    const dispCount = _dispenseCount(staff.id);
    const totalWork = workCount + dispCount;
    if (cond.target_days_per_month) {
      const maxDays = cond.max_days_per_month || cond.target_days_per_month;
      const isBelowTarget = totalWork < cond.target_days_per_month;
      const baseStatus = isBelowTarget ? 'fail' : totalWork <= cond.target_days_per_month ? 'pass' : totalWork <= maxDays ? 'warn' : 'fail';
      const delta = isBelowTarget ? -(cond.target_days_per_month - totalWork) * 100 : (totalWork > maxDays ? -(totalWork - maxDays) * 5 : 0);
      items.push({ id: `${staff.id}-days`, tag: '絶対', status: baseStatus, text: `勤務日数（基本${cond.target_days_per_month}日/MAX${maxDays}日）`, value: `${totalWork}日`, scoreDelta: delta });
    } else {
      items.push({ id: `${staff.id}-days`, status: 'pass', text: '勤務日数', value: `${totalWork}日`, scoreDelta: 0 });
    }

    // 週2/3交互チェック
    if (cond.alternating_weeks) {
      const weeks = _getWeeklyBreakdown(assignments, staff.id);
      const totalWeeks = Math.ceil(daysInMonth / 7);
      let altOk = true;
      const ngWeeks = [];
      for (let w = 0; w < totalWeeks; w++) {
        const expected = cond.alternating_weeks[w % cond.alternating_weeks.length];
        const actual = weeks[w] || 0;
        if (actual > expected) { altOk = false; ngWeeks.push(`W${w + 1}`); }
      }
      const dispValue = altOk ? '○' : `NG: ${ngWeeks.join(',')}`;
      items.push({ id: `${staff.id}-alt`, tag: '高', status: altOk ? 'pass' : 'warn', text: `週${cond.alternating_weeks.join('/')}交互`, value: dispValue, scoreDelta: 0 });
    }

    const maxConsec = cond.max_consecutive_days || 5;
    items.push({ id: `${staff.id}-consec`, tag: '絶対', status: consec <= maxConsec ? 'pass' : 'fail', text: `連勤：${maxConsec}連勤まで`, value: _consecValueText(consecD), scoreDelta: consec > maxConsec ? -50 * (consec - maxConsec) : 0 });
    items.push({ id: `${staff.id}-cross`, tag: '中', status: crossCount === 0 ? 'pass' : 'warn', text: `他店舗勤務（${storeName}メイン）`, value: `${crossCount}日`, scoreDelta: crossCount > 0 ? -crossCount * 15 : 0 });
    const priText = `恵:${pri.ebisu ?? '-'} 渋:${pri.shibuya ?? '-'}`;
    items.push({ id: `${staff.id}-pri`, status: 'pass', text: '配置優先順位', value: priText, scoreDelta: 0 });

    staffChecks[staff.id] = { name: staff.name, section: '事務パート', items };
  }

  // --- 追加のスコア用チェック（UIには直接表示しないがスコアに影響） ---
  const bonusItems = [];

  // 勤務偏り（事務パート）
  for (const s of officeStaff) {
    const days = work(s.id).map(a => new Date(a.date + 'T00:00:00').getDate());
    if (days.length >= 2) {
      const mean = days.reduce((a, b) => a + b, 0) / days.length;
      const variance = days.reduce((a, d) => a + (d - mean) ** 2, 0) / days.length;
      const evenness = Math.sqrt(variance);
      const idealSpread = daysInMonth / 3;
      if (evenness < idealSpread * 0.5) {
        bonusItems.push({ id: `${s.id}-spread`, scoreDelta: -10, label: `${s.name}勤務偏り（前半/後半集中）` });
      }
    }
  }

  // 2連休ボーナス（小野）
  if (ono) {
    const rests = rest(ono.id).map(a => a.date).sort();
    let pairs = 0;
    for (let i = 0; i < rests.length - 1; i++) {
      if ((new Date(rests[i + 1] + 'T00:00:00') - new Date(rests[i] + 'T00:00:00')) / 86400000 === 1) { pairs++; i++; }
    }
    if (pairs > 0) bonusItems.push({ id: 'ono-pair-bonus', scoreDelta: pairs * 5, label: `${ono.name}連休ペア +${pairs}個` });
  }

  return { globalItems, staffChecks, bonusItems };
}

// ============================================================
// スコアリング関数（runAllChecksの結果からスコアを算出）
// ============================================================
function scoreShifts(assignments, yearMonth) {
  const { globalItems, staffChecks, bonusItems } = runAllChecks(assignments, yearMonth);

  let score = 100;
  const breakdown = [];
  const addDelta = (category, label, delta) => {
    if (delta === 0) return;
    score += delta;
    breakdown.push({ category, label, delta });
  };

  // 全体チェックのスコア反映
  for (const item of globalItems) {
    addDelta(item.id, item.text, item.scoreDelta);
  }

  // スタッフ別チェックのスコア反映
  for (const [, check] of Object.entries(staffChecks)) {
    for (const item of check.items) {
      addDelta(item.id, `${check.name}: ${item.text}`, item.scoreDelta);
    }
  }

  // ボーナス/ペナルティ
  for (const item of bonusItems) {
    addDelta(item.id, item.label, item.scoreDelta);
  }

  return { score: Math.round(score), breakdown };
}

function generateShifts(yearMonth, manualOverrides, manualSet, randomize = false) {
  const [year, month] = yearMonth.split('-').map(Number);
  const daysInMonth = new Date(year, month, 0).getDate();
  const daysOff = state.monthlySettings[yearMonth] || 10;

  // スタッフ分類
  const activeStaff = state.staffList.filter(s => s.is_active);
  const murakami = activeStaff.find(s => s.staff_type === 'special');
  const employees = activeStaff.filter(s => s.staff_type === 'employee');
  const shinoda = employees.find(s => s.assigned_store === 'shibuya');
  const ono = employees.find(s => s.assigned_store === 'ebisu');
  const tokunaga = activeStaff.find(s => s.staff_type === 'part_time' && s.role === 'pharmacist');
  const officeStaff = activeStaff.filter(s => s.staff_type === 'part_time' && s.role === 'office');
  const externalStaff = activeStaff.filter(s => s.staff_type === 'external');

  // 日付リスト
  const dates = [];
  for (let d = 1; d <= daysInMonth; d++) {
    const dateStr = `${year}-${String(month).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    const dt = new Date(year, month - 1, d);
    dates.push({ dateStr, dow: dt.getDay(), day: d });
  }

  // 希望休をスタッフID×日付でルックアップ
  const requestMap = {};
  state.requests.forEach(r => { requestMap[`${r.staff_id}_${r.date}`] = r; });

  // 勤務確定（work_ebisu / work_shibuya）
  // 希望休と同列のハード制約。生成の最初に配置し、以降のロジックは一切上書きしない。
  const fixedWorkMap = {}; // `staffId_date` → 'ebisu' | 'shibuya'
  state.requests.forEach(r => {
    const store = WORK_REQUEST_STORE[r.request_type];
    if (store) fixedWorkMap[`${r.staff_id}_${r.date}`] = store;
  });

  const isFixedWork = (staffId, dateStr) => !!fixedWorkMap[`${staffId}_${dateStr}`];
  // 手動調整または勤務確定で埋まっている枠（後続の自動配置ロジックは触らない）
  const isLocked = (staffId, dateStr) => manualSet.has(`${staffId}_${dateStr}`) || isFixedWork(staffId, dateStr);

  // 勤務確定日の勤務パターン（社員・特別枠は○、パートは☆）
  function fixedWorkPattern(staff, store) {
    const isEmployeeStyle = staff.staff_type === 'employee' || staff.staff_type === 'special';
    if (store === STORES.EBISU) return isEmployeeStyle ? PATTERNS.EMPLOYEE_EBISU : PATTERNS.PART_EBISU;
    return isEmployeeStyle ? PATTERNS.EMPLOYEE_SHIBUYA : PATTERNS.PART_SHIBUYA;
  }

  // 前月の出勤情報（月跨ぎ連勤チェック用）
  // prevWorkByStaff   : staffId → Set(前月の実働日 "YYYY-MM-DD")
  // prevDispenseByStaff: `staffId_date` → true（前月の調剤希望日）
  const prevWorkByStaff = {};
  const prevDispenseByStaff = {};
  state.prevAssignments.forEach(a => {
    if (a.work_pattern && a.work_pattern !== '') {
      if (!prevWorkByStaff[a.staff_id]) prevWorkByStaff[a.staff_id] = new Set();
      prevWorkByStaff[a.staff_id].add(a.date);
    }
  });
  state.prevRequests.forEach(r => {
    if (r.request_type === 'dispense') prevDispenseByStaff[`${r.staff_id}_${r.date}`] = true;
  });

  // 結果格納
  const result = [];
  const warnings = [];

  // 各スタッフの勤務カウント追跡
  const workCounts = {}; // staff_id → { total, sundays, weekly: { weekNum: count }, consecutive }
  activeStaff.forEach(s => {
    const dispenseCount = state.requests.filter(r => r.staff_id === s.id && r.request_type === 'dispense').length;
    workCounts[s.id] = { total: dispenseCount, sundays: 0, weekly: {}, consecutiveDays: 0, lastWorkedDate: null };
    // 前月末から連勤が続いている場合は、その連勤数を初期値として引き継ぐ
    // （当月初日も勤務になると連勤が継続加算され、上限超過を防げる）
    const carry = _getPrevCarryover(s.id, yearMonth);
    if (carry.streakWork > 0) {
      workCounts[s.id].consecutiveDays = carry.streakWork;
      workCounts[s.id].lastWorkedDate = carry.prevLastDate; // 前月末日
    }
  });

  // 社員の公休日を事前計算
  // ①小野を先に計算（日曜定休の制約が強い）
  // ②信太は小野の公休日を避けて配置（希望休重複は許容）
  const employeeRestDays = {};
  if (ono) employeeRestDays[ono.id] = computeRestDays(ono, dates, daysOff, requestMap, new Set(), randomize, yearMonth);
  if (shinoda) {
    const onoRestDays = ono ? employeeRestDays[ono.id] : new Set();
    employeeRestDays[shinoda.id] = computeRestDays(shinoda, dates, daysOff, requestMap, onoRestDays, randomize, yearMonth);
  }

  // パートの勤務追跡（週単位）
  function getWeekNum(dateStr) {
    const dt = new Date(dateStr + 'T00:00:00');
    const dayOfMonth = dt.getDate();
    return Math.floor((dayOfMonth - 1) / 7);
  }

  function canWork(staffId, dateStr) {
    // 手動オーバーライド・勤務確定は配置済みなのでスキップ
    if (isLocked(staffId, dateStr)) return false;

    // 希望休/調剤/AM可/PM可チェック
    // AM可・PM可は「出勤拒否ではないが丸1日出勤はできない」扱いのため、シフトには入れない
    // 「その他」（other）は備考を人が読んで手動調整する運用のため、ここでは出勤禁止にしない
    const req = requestMap[`${staffId}_${dateStr}`];
    if (req && (req.request_type === 'off' || req.request_type === 'dispense' || req.request_type === 'am' || req.request_type === 'pm')) return false;

    // 連勤チェック（基本は最大5連勤、DB設定があれば上書き）
    const staff = state.staffList.find(s => s.id === staffId);
    let maxConsecutive = staff?.work_conditions?.max_consecutive_days || 5;

    // 週の勤務日数が固定されているパート（中村）は、連勤上限を週の最大日数に合わせることで週またぎの連勤を防止
    if (staff?.work_conditions?.alternating_weeks) {
      maxConsecutive = Math.min(maxConsecutive, Math.max(...staff.work_conditions.alternating_weeks));
    }

    // ==== 調剤を含んだ連勤の特別チェック ====
    // 過去方向の連続勤務（Oogi実働 + 調剤）カウント
    let pastStreak = 0;
    let futureStreak = 0;
    let includesDispense = false;

    let pd = new Date(dateStr + 'T00:00:00');
    pd.setDate(pd.getDate() - 1);
    while (true) {
      const pdStr = formatDate(pd);
      // 当月の生成結果に加え、前月確定分（実働・調剤）も遡って参照（月跨ぎ連勤対策）
      const pWork = result.find(a => a.staff_id === staffId && a.date === pdStr && a.work_pattern !== '')
        || (prevWorkByStaff[staffId] && prevWorkByStaff[staffId].has(pdStr));
      const pReq = requestMap[`${staffId}_${pdStr}`];
      const pDispense = (pReq && pReq.request_type === 'dispense') || !!prevDispenseByStaff[`${staffId}_${pdStr}`];

      if (pWork || pDispense) {
        pastStreak++;
        if (pDispense) includesDispense = true;
        pd.setDate(pd.getDate() - 1);
      } else {
        break;
      }
    }

    // 未来方向の連続「調剤」カウント（未来のOogiシフトは未確定なので調剤希望のみ）
    let fd = new Date(dateStr + 'T00:00:00');
    fd.setDate(fd.getDate() + 1);
    while (true) {
      const fdStr = formatDate(fd);
      const fReq = requestMap[`${staffId}_${fdStr}`];
      if (fReq && fReq.request_type === 'dispense') {
        futureStreak++;
        includesDispense = true;
        fd.setDate(fd.getDate() + 1);
      } else {
        break;
      }
    }

    if (includesDispense) {
      // 調剤を含む場合は、調剤日＋Oogi出勤日で最大5連勤（6連勤以上を作らない）に制限
      maxConsecutive = 5;
      if (pastStreak + 1 + futureStreak > maxConsecutive) {
        return false;
      }
    } else {
      // 通常の連勤チェック
      const wc = workCounts[staffId];
      if (wc.lastWorkedDate) {
        const last = new Date(wc.lastWorkedDate + 'T00:00:00');
        const curr = new Date(dateStr + 'T00:00:00');
        const diff = (curr - last) / (1000 * 60 * 60 * 24);
        // 前日が勤務日で連勤MAXに達している場合のみブロック
        if (diff === 1 && wc.consecutiveDays >= maxConsecutive) return false;
      }
    }

    return true;
  }

  // AM可・PM可スタッフ専用の出勤可否チェック（off/dispense のみブロック、am/pm は通過させる）
  function canWorkHalfDay(staffId, dateStr) {
    if (isLocked(staffId, dateStr)) return false;
    const req = requestMap[`${staffId}_${dateStr}`];
    // off・dispense のみブロック（am/pm はここではブロックしない）
    if (req && (req.request_type === 'off' || req.request_type === 'dispense')) return false;
    // 連勤チェック（通常の canWork と同じロジック）
    const staff = state.staffList.find(s => s.id === staffId);
    let maxConsecutive = staff?.work_conditions?.max_consecutive_days || 5;
    if (staff?.work_conditions?.alternating_weeks) {
      maxConsecutive = Math.min(maxConsecutive, Math.max(...staff.work_conditions.alternating_weeks));
    }
    const wc = workCounts[staffId];
    if (wc.lastWorkedDate) {
      const last = new Date(wc.lastWorkedDate + 'T00:00:00');
      const curr = new Date(dateStr + 'T00:00:00');
      const diff = (curr - last) / (1000 * 60 * 60 * 24);
      if (diff === 1 && wc.consecutiveDays >= maxConsecutive) return false;
    }
    return true;
  }

  function recordWork(staffId, dateStr) {
    const wc = workCounts[staffId];
    const weekNum = getWeekNum(dateStr);
    wc.total++;
    if (new Date(dateStr + 'T00:00:00').getDay() === 0) wc.sundays++;
    wc.weekly[weekNum] = (wc.weekly[weekNum] || 0) + 1;

    // 連勤計算
    if (wc.lastWorkedDate) {
      const last = new Date(wc.lastWorkedDate + 'T00:00:00');
      const curr = new Date(dateStr + 'T00:00:00');
      const diff = (curr - last) / (1000 * 60 * 60 * 24);
      if (diff === 1) {
        wc.consecutiveDays++;
      } else {
        wc.consecutiveDays = 1;
      }
    } else {
      wc.consecutiveDays = 1;
    }
    wc.lastWorkedDate = dateStr;
  }

  function addAssignment(staffId, dateStr, attendanceType, workPattern, isManual = false) {
    result.push({
      year_month: yearMonth,
      staff_id: staffId,
      date: dateStr,
      attendance_type: attendanceType,
      work_pattern: workPattern,
      is_manual_override: isManual,
    });
    if (workPattern && workPattern !== '' && attendanceType === '平日') {
      recordWork(staffId, dateStr);
    }
  }

  // パートの勤務条件チェック
  // isOverflow=true のとき: target超過してもmax_days_per_monthまで許容（不足時フォールバック用）
  function checkPartConditions(staff, dateStr, isOverflow = false) {
    const wc = workCounts[staff.id];
    const cond = staff.work_conditions || {};

    // 月のハード上限チェック（max_days_per_month）
    if (cond.max_days_per_month && wc.total >= cond.max_days_per_month) return false;

    // 月の基本上限チェック（target_days_per_month）
    // isOverflow=false のときはtargetで止める
    if (!isOverflow && cond.target_days_per_month && wc.total >= cond.target_days_per_month) return false;

    // 週2/3交互チェック（中村用）
    if (cond.alternating_weeks) {
      const weekNum = getWeekNum(dateStr);
      const weeklyCount = wc.weekly[weekNum] || 0;
      const weeklyMax = cond.alternating_weeks[weekNum % cond.alternating_weeks.length];
      if (weeklyCount >= weeklyMax) return false;
    }

    // 日曜制限（徳永用）
    if (cond.max_sunday_per_month) {
      const dow = new Date(dateStr + 'T00:00:00').getDay();
      if (dow === 0 && wc.sundays >= cond.max_sunday_per_month) return false;
    }

    return true;
  }

  // ---- 渋谷の事務枠だけ連続ブロック維持（数日ブロックで交代させる） ----
  // 渋谷は本庄（穴埋め＝target無し）が混じるため、放置すると諫早＝前半集中／本庄＝後半集中に偏る。
  // 前日に渋谷枠を担当した人へブロック上限までボーナスを与え、数日ブロックで諫早⇄本庄を交代させる。
  // 恵比寿（木庭・中村）は全員レギュラーで偏らないため、従来方式を維持しブロック化しない（getScore参照）。
  const OFFICE_BLOCK_MARGIN = 1;          // 連勤MAXより何日手前で交代させるか（MAX到達による偏り回避）
  const OFFICE_CONTINUITY_BONUS = 6000;   // 継続中に上乗せするスコア（debt±1.5日相当で交代）
  const shibuyaSlot = { staffId: null, run: 0 }; // 前日の渋谷事務枠担当
  const SHIBUYA_OFFICE_PATTERNS = new Set([PATTERNS.PART_SHIBUYA, PATTERNS.AM_PART_SHIBUYA, PATTERNS.PM_PART_SHIBUYA]);

  // ============ メインループ ============
  for (const { dateStr, dow } of dates) {
    const isSunday = dow === 0;
    // 恵比寿は日曜定休＋店舗休業日（年末年始など）。渋谷は店舗休業日のみ。
    const isEbisuClosed = isSunday || isStoreClosed(STORES.EBISU, dateStr);
    const isShibuyaClosed = isStoreClosed(STORES.SHIBUYA, dateStr);

    // 手動オーバーライドがある場合はそれを使う
    for (const manual of manualOverrides) {
      if (manual.date === dateStr) {
        addAssignment(manual.staff_id, dateStr, manual.attendance_type, manual.work_pattern, true);
      }
    }

    // ---- 勤務確定の事前配置（ハード制約・最優先） ----
    // 希望休と同列で最優先。ここで先に確定させ、勤務日数・連勤カウントにも算入する。
    // 事務が確定で埋めた店舗は fixedOfficeStores に記録し、後段の事務配置で二重配置を防ぐ。
    const fixedOfficeStores = new Set();
    for (const staff of activeStaff) {
      const store = fixedWorkMap[`${staff.id}_${dateStr}`];
      if (!store) continue;
      if (manualSet.has(`${staff.id}_${dateStr}`)) continue; // 手動調整が最終決定
      addAssignment(staff.id, dateStr, '平日', fixedWorkPattern(staff, store));
      if (staff.role === 'office') fixedOfficeStores.add(store);
      if (store === STORES.EBISU && isEbisuClosed) {
        warnings.push(`${dateStr}: 恵比寿は${isSunday ? '日曜定休' : '休業日'}だが ${staff.name} に勤務確定あり`);
      }
      if (store === STORES.SHIBUYA && isShibuyaClosed) {
        warnings.push(`${dateStr}: 渋谷は休業日だが ${staff.name} に勤務確定あり`);
      }
    }

    // 外部スタッフ：常に平日・空欄
    for (const ext of externalStaff) {
      if (isLocked(ext.id, dateStr)) continue;
      addAssignment(ext.id, dateStr, '平日', '');
    }

    // ---- 社員配置 ----
    // 小野（恵比寿専属）
    if (ono && !isLocked(ono.id, dateStr)) {
      const isRest = employeeRestDays[ono.id]?.has(dateStr);
      if (isRest || isEbisuClosed) {
        addAssignment(ono.id, dateStr, '所定休日', '');
      } else {
        addAssignment(ono.id, dateStr, '平日', PATTERNS.EMPLOYEE_EBISU);
      }
    }

    // 信太（渋谷専属）- ○渋谷で配置
    // ※◯開発の自動切替は運用都合で停止中。手動編集での◯開発は可。
    if (shinoda && !isLocked(shinoda.id, dateStr)) {
      const isRest = employeeRestDays[shinoda.id]?.has(dateStr);
      if (isRest || isShibuyaClosed) {
        addAssignment(shinoda.id, dateStr, '所定休日', '');
      } else {
        addAssignment(shinoda.id, dateStr, '平日', PATTERNS.EMPLOYEE_SHIBUYA);
      }
    }

    // ---- ◯開発 判定（自動OFF） ----
    // 運用: 初期生成では開発を入れない。手動で◯開発を入れた場合のみ残る。
    // （旧仕様: 徳永が渋谷の日に信太を◯開発へ切替・月最大2回）

    // ---- 事務パート配置（徳永より先：事1を確定してから薬を決める） ----
    // 恵比寿チーム: 木庭・中村（基本この2人で回す）
    // 渋谷チーム:   諫早・本庄（基本この2人で回す）
    // チーム内で誰も入れない場合のみ他チームからフォールバック
    const ebisuTeam = officeStaff.filter(s => (s.store_priority?.ebisu ?? 99) <= 2);
    const shibuyaTeam = officeStaff.filter(s => (s.store_priority?.shibuya ?? 99) <= 2);

    const assignedOfficeToday = new Set();

    function tryAssignOffice(candidates, dateStr, pattern, isOverflow = false, passType = 'full') {
      const store = pattern === PATTERNS.PART_EBISU ? 'ebisu' : 'shibuya';
      const currentDay = new Date(dateStr + 'T00:00:00').getDate();
      const progress = currentDay / daysInMonth; // 月の進捗率 (0〜1)

      // 優先度 + ペース配分 + 連続ブロック維持でソート
      const sorted = [...candidates].sort((a, b) => {
        const getScore = (staff) => {
          const cond = staff.work_conditions || {};
          const target = cond.target_days_per_month || 0;
          const priority = staff.store_priority?.[store] ?? 99;
          const actual = workCounts[staff.id].total;

          // === 恵比寿チーム：従来のグラデーション方式（ブロック化しない） ===
          // 木庭・中村は全員が目標持ちレギュラー（穴埋め枠なし）で偏りが構造的に出ないため、
          // 従来どおり達成率ベースのグラデーションで評価する。
          if (store === 'ebisu') {
            if (target === 0) return 10000 - priority;       // 目標なし（応援の本庄等）は穴埋め
            if (actual >= target) return 0 - priority;       // 目標達成済み → 下げる
            const completionRate = Math.min(actual / target, 1.0);
            const base = 20000 - (completionRate * 10000);
            const expected = target * progress;
            const debt = expected - actual;
            return base + (debt * 100) + (10 - priority);
          }

          // === 渋谷チーム：ペース配分＋連続ブロック ===
          // 穴埋め（本庄＝約10000）を基準線に、「月初からの遅れ(debt)」だけでスコアを上下させる。
          //   ・ペースより遅れている → 本庄より上 ＝ レギュラー（諫早）が出る
          //   ・ペース通り/前倒し     → 本庄より下 ＝ 本庄に譲る
          // これにより本庄を穴埋め（target無し）のまま残しつつ、両者の出勤が月全体に分散する。
          let score;
          if (target === 0) {
            score = 10000 - priority;          // 目標なし（本庄）は穴埋め要員：一定スコア
          } else if (actual >= target) {
            score = 0 - priority;              // 目標達成済み → 穴埋めより下げる
          } else {
            const expected = target * progress; // 今日時点であるべき消化数
            const debt = expected - actual;     // ＋なら遅れ、－なら前倒し
            score = 10000 + (debt * 4000) + (10 - priority);
          }

          // === 連続ブロック維持（ヒステリシス） ===
          // 前日この枠を担当した人へ、ブロック上限までボーナスを与え日替わり交代を防ぐ。
          // 上限は「連勤MAXより OFFICE_BLOCK_MARGIN 日手前」。連勤MAXに達してからの強制休
          // （＝1日だけ相手が入る歯抜け）を避け、MAX到達前に自発交代させて偏りを防ぐ。
          // 交代相手にも継続ボーナスが効くので、休む側はまとまった連休になる。
          const consecMax = cond.max_consecutive_days || 5;
          const blockCap = Math.max(2, consecMax - OFFICE_BLOCK_MARGIN);
          if (shibuyaSlot.staffId === staff.id && shibuyaSlot.run < blockCap) {
            score += OFFICE_CONTINUITY_BONUS;
          }
          return score;
        };
        return getScore(b) - getScore(a);
      });

      if (passType === 'full') {
        for (const staff of sorted) {
          if (isLocked(staff.id, dateStr)) continue;
          if (assignedOfficeToday.has(staff.id)) continue;
          if (!canWork(staff.id, dateStr)) continue;
          if (!checkPartConditions(staff, dateStr, isOverflow)) continue;
          addAssignment(staff.id, dateStr, '平日', pattern);
          assignedOfficeToday.add(staff.id);
          return true;
        }
      } else if (passType === 'half') {
        for (const staff of sorted) {
          if (isLocked(staff.id, dateStr)) continue;
          if (assignedOfficeToday.has(staff.id)) continue;
          const req = requestMap[`${staff.id}_${dateStr}`];
          if (!req || (req.request_type !== 'am' && req.request_type !== 'pm')) continue;
          if (!canWorkHalfDay(staff.id, dateStr)) continue;
          if (!checkPartConditions(staff, dateStr, isOverflow)) continue;

          let halfPattern;
          if (store === 'ebisu') {
            halfPattern = req.request_type === 'am' ? PATTERNS.AM_PART_EBISU : PATTERNS.PM_PART_EBISU;
          } else {
            halfPattern = req.request_type === 'am' ? PATTERNS.AM_PART_SHIBUYA : PATTERNS.PM_PART_SHIBUYA;
          }
          addAssignment(staff.id, dateStr, '平日', halfPattern);
          assignedOfficeToday.add(staff.id);
          return true;
        }
      }
      return false;
    }

    // 恵比寿に事務1名配置（日曜除く）
    // 優先順位:
    //   1. 自店舗フルタイム（通常）
    //   2. 自店舗フルタイム（上限オーバー許容）
    //   3. 自店舗半日（AM/PM） ← 他店舗から引っ張るより、ホームの半日を優先
    //   4. 他店舗フルタイム応援（自店舗が完全に無理な場合のみ）
    //   5. 他店舗半日応援（最終手段）
    if (!isEbisuClosed && !fixedOfficeStores.has(STORES.EBISU)) {
      if (!tryAssignOffice(ebisuTeam, dateStr, PATTERNS.PART_EBISU, false, 'full')) {
        if (!tryAssignOffice(ebisuTeam, dateStr, PATTERNS.PART_EBISU, true, 'full')) {
          if (!tryAssignOffice(ebisuTeam, dateStr, PATTERNS.PART_EBISU, true, 'half')) {
            // 自店舗チームが完全に無理 → 他店舗から応援
            if (!tryAssignOffice(shibuyaTeam, dateStr, PATTERNS.PART_EBISU, true, 'full')) {
              tryAssignOffice(shibuyaTeam, dateStr, PATTERNS.PART_EBISU, true, 'half');
            }
          }
        }
      }
    }

    // 渋谷に事務1名配置（同じ優先順位ロジック）
    if (!isShibuyaClosed && !fixedOfficeStores.has(STORES.SHIBUYA)) {
      if (!tryAssignOffice(shibuyaTeam, dateStr, PATTERNS.PART_SHIBUYA, false, 'full')) {
        if (!tryAssignOffice(shibuyaTeam, dateStr, PATTERNS.PART_SHIBUYA, true, 'full')) {
          if (!tryAssignOffice(shibuyaTeam, dateStr, PATTERNS.PART_SHIBUYA, true, 'half')) {
            // 自店舗チームが完全に無理 → 他店舗から応援
            if (!tryAssignOffice(ebisuTeam, dateStr, PATTERNS.PART_SHIBUYA, true, 'full')) {
              tryAssignOffice(ebisuTeam, dateStr, PATTERNS.PART_SHIBUYA, true, 'half');
            }
          }
        }
      }
    }

    // 渋谷の連続ブロック維持：今日の渋谷事務枠担当を記録（翌日の継続ボーナス判定用）
    const shibuyaOfficeAssign = result.find(a => a.date === dateStr
      && SHIBUYA_OFFICE_PATTERNS.has(a.work_pattern)
      && officeStaff.some(s => s.id === a.staff_id));
    const shibuyaSid = shibuyaOfficeAssign ? shibuyaOfficeAssign.staff_id : null;
    if (shibuyaSid && shibuyaSlot.staffId === shibuyaSid) shibuyaSlot.run++;
    else if (shibuyaSid) { shibuyaSlot.staffId = shibuyaSid; shibuyaSlot.run = 1; }
    else { shibuyaSlot.staffId = null; shibuyaSlot.run = 0; }

    // 未配置の事務パートは休日
    // ただし 平日扱いの希望日（AM可・PM可・りんご等）で外れた日は「平日（勤務なし）」として記録（所定休日にしない）
    for (const staff of officeStaff) {
      if (isLocked(staff.id, dateStr)) continue;
      if (assignedOfficeToday.has(staff.id)) continue;
      if (!result.find(a => a.staff_id === staff.id && a.date === dateStr)) {
        const officeReq = requestMap[`${staff.id}_${dateStr}`];
        const isWeekdayReq = officeReq && CSV_WEEKDAY_REQUEST_TYPES.includes(officeReq.request_type);
        addAssignment(staff.id, dateStr, isWeekdayReq ? '平日' : '所定休日', '');
      }
    }

    // ---- パート薬剤師（徳永）配置（事務確定後に1回だけ） ----
    // 薬1+事1を優先。17日到達は必須ではない。
    // 1. 薬剤師不足の店 → 薬1（両店なら恵比寿優先、日曜は渋谷のみ）
    // 2. 薬は足りて事務0の店 → 薬2（両店なら恵比寿優先）
    // 3. それ以外 → 休
    if (tokunaga && !isLocked(tokunaga.id, dateStr)) {
      const counts = _dayRoleCounts(result, state.staffList, dateStr);
      let tokunagaPattern = '';
      const ebisuNeedsPharm = !isEbisuClosed && counts.ebisuPharm < 1;
      const shibuyaNeedsPharm = !isShibuyaClosed && counts.shibuyaPharm < 1;
      const ebisuNeedsPharm2 = !isEbisuClosed && counts.ebisuPharm >= 1 && counts.ebisuOffice === 0;
      const shibuyaNeedsPharm2 = !isShibuyaClosed && counts.shibuyaPharm >= 1 && counts.shibuyaOffice === 0;

      if (ebisuNeedsPharm) tokunagaPattern = PATTERNS.PART_EBISU;
      else if (shibuyaNeedsPharm) tokunagaPattern = PATTERNS.PART_SHIBUYA;
      else if (ebisuNeedsPharm2) tokunagaPattern = PATTERNS.PART_EBISU;
      else if (shibuyaNeedsPharm2) tokunagaPattern = PATTERNS.PART_SHIBUYA;

      const canTok = canWork(tokunaga.id, dateStr) && checkPartConditions(tokunaga, dateStr, true);
      if (tokunagaPattern && canTok) {
        addAssignment(tokunaga.id, dateStr, '平日', tokunagaPattern);
      } else {
        const tokReq = requestMap[`${tokunaga.id}_${dateStr}`];
        const isWeekdayReq = tokReq && CSV_WEEKDAY_REQUEST_TYPES.includes(tokReq.request_type);
        addAssignment(tokunaga.id, dateStr, isWeekdayReq ? '平日' : '所定休日', '');
      }
    }

    // ---- 村上（自動配置なし）＋充足警告 ----
    // 村上は店舗配置のカウント対象外・手動のみ。希望休（off）だけ生成に反映する。
    // 勤務確定は上段の固定配置で反映済み。りんご等の出勤系は手動。
    if (murakami && !manualSet.has(`${murakami.id}_${dateStr}`) && !isFixedWork(murakami.id, dateStr)) {
      const req = requestMap[`${murakami.id}_${dateStr}`];
      const isOff = req && req.request_type === 'off';
      addAssignment(murakami.id, dateStr, isOff ? '所定休日' : '平日', '');
    }

    {
      const todayAssignments = result.filter(a => a.date === dateStr && a.work_pattern !== '');
      let ebisuPharm = 0, ebisuOffice = 0;
      let shibuyaPharm = 0, shibuyaOffice = 0;
      todayAssignments.forEach(a => {
        if (a.work_pattern === PATTERNS.EMPLOYEE_EBISU || a.work_pattern === PATTERNS.PART_EBISU) {
          const staff = state.staffList.find(s => s.id === a.staff_id);
          if (staff?.role === 'pharmacist') ebisuPharm++;
          else ebisuOffice++;
        }
        if ([PATTERNS.EMPLOYEE_SHIBUYA, PATTERNS.PART_SHIBUYA, PATTERNS.PM_PART_SHIBUYA].includes(a.work_pattern)) {
          const staff = state.staffList.find(s => s.id === a.staff_id);
          if (staff?.role === 'pharmacist') shibuyaPharm++;
          else shibuyaOffice++;
        }
      });
      if (!isEbisuClosed) {
        if (ebisuPharm < 1) warnings.push(`${dateStr}: 恵比寿 薬剤師不足`);
        if (ebisuOffice < 1) warnings.push(`${dateStr}: 恵比寿 事務不足`);
      }
      if (!isShibuyaClosed) {
        if (shibuyaPharm < 1) warnings.push(`${dateStr}: 渋谷 薬剤師不足`);
        if (shibuyaOffice < 1) warnings.push(`${dateStr}: 渋谷 事務不足`);
      }
    }
  }

  state.warnings = warnings;
  return result;
}

// 社員の公休日を計算
function computeRestDays(employee, dates, daysOff, requestMap, avoidDates = new Set(), randomize = false, yearMonth = null) {
  const restDays = new Set();
  const isEbisuEmployee = employee.assigned_store === 'ebisu';
  const isShibuyaEmployee = employee.assigned_store === 'shibuya';
  // 前月末からの連勤（月跨ぎ連勤対策）。当月先頭の連勤判定の初期値に使う。
  const prevStreak = yearMonth ? _getPrevCarryover(employee.id, yearMonth).streakWork : 0;

  // 0. 勤務確定日（ハード制約）は公休にできない
  const fixedWorkDates = new Set();
  for (const { dateStr } of dates) {
    const req = requestMap[`${employee.id}_${dateStr}`];
    if (req && WORK_REQUEST_STORE[req.request_type]) fixedWorkDates.add(dateStr);
  }

  // 1. 希望休（off）を先に公休としてカウント
  for (const { dateStr } of dates) {
    const req = requestMap[`${employee.id}_${dateStr}`];
    if (req && req.request_type === 'off') {
      restDays.add(dateStr);
    }
  }

  // 2. 恵比寿社員は日曜を自動的に公休（勤務確定がある日曜は除く）
  if (isEbisuEmployee) {
    for (const { dateStr, dow } of dates) {
      if (dow === 0 && !restDays.has(dateStr) && !fixedWorkDates.has(dateStr)) {
        restDays.add(dateStr);
      }
    }
  }

  // 2b. 所属店舗の休業日（年末年始など）も公休にする（日曜定休と同じく公休数に算入）
  const homeStore = isEbisuEmployee ? STORES.EBISU : (isShibuyaEmployee ? STORES.SHIBUYA : null);
  if (homeStore) {
    for (const { dateStr } of dates) {
      if (isStoreClosed(homeStore, dateStr) && !restDays.has(dateStr) && !fixedWorkDates.has(dateStr)) {
        restDays.add(dateStr);
      }
    }
  }

  // 3. 残りの公休を配置
  const remaining = daysOff - restDays.size;
  if (remaining <= 0) return restDays;

  // 他の社員の公休日を避ける候補
  const allCandidates = dates
    .filter(d => !restDays.has(d.dateStr) && !fixedWorkDates.has(d.dateStr) && d.dow !== 0)
    .map(d => d.dateStr);
  const preferredCandidates = allCandidates.filter(d => !avoidDates.has(d));
  const candidates = [...(preferredCandidates.length >= remaining ? preferredCandidates : allCandidates)];

  // ランダム化：候補をシャッフルして多様なパターンを生成
  if (randomize) {
    for (let i = candidates.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [candidates[i], candidates[j]] = [candidates[j], candidates[i]];
    }
  }

  if (isEbisuEmployee) {
    // === 小野専用ロジック ===
    // 日曜に隣接する形の2連休のみ許可（土日 or 日月）
    // その他は孤立配置（1日ずつバラす）
    let placed = 0;

    // 日曜隣接ペアを配置（土曜か月曜を追加）
    const sundays = dates.filter(d => d.dow === 0);
    for (const sun of sundays) {
      if (placed >= remaining) break;
      // 土曜（日曜の前日）
      const satDate = new Date(sun.dateStr + 'T00:00:00');
      satDate.setDate(satDate.getDate() - 1);
      const satStr = formatDate(satDate);
      // 月曜（日曜の翌日）
      const monDate = new Date(sun.dateStr + 'T00:00:00');
      monDate.setDate(monDate.getDate() + 1);
      const monStr = formatDate(monDate);

      // 土曜を優先、なければ月曜
      if (candidates.includes(satStr) && !restDays.has(satStr)) {
        restDays.add(satStr);
        placed++;
      } else if (candidates.includes(monStr) && !restDays.has(monStr)) {
        restDays.add(monStr);
        placed++;
      }
    }

    // 残りは孤立配置（連続にならないようにバラす）
    if (placed < remaining) {
      // 安全策：6連勤以上が発生しないように、公休の間隔を補正する
      const enforceGaps = () => {
        let maxWorkStreak = 0;
        // 前月末からの連勤を初期値に引き継ぐ（月跨ぎで6連勤以上にならないよう先頭から補正）
        let p = prevStreak > 0 ? prevStreak : null;
        for (const d of dates) {
          if (restDays.has(d.dateStr)) { p = null; continue; }
          if (d.dow === 0 && isEbisuEmployee) continue;
          p = p ? p + 1 : 1;
          if (p >= 6 && placed < remaining) {
            // 6連勤目があれば休みにする（勤務確定日は潰せないので次の日にずれる）
            if (!restDays.has(d.dateStr) && !fixedWorkDates.has(d.dateStr)) {
              restDays.add(d.dateStr);
              placed++;
              p = null;
            }
          }
        }
      };

      const singleCandidates = candidates.filter(d => {
        if (restDays.has(d)) return false;
        // 前後の日が既に公休でないか確認（孤立配置）
        const dt = new Date(d + 'T00:00:00');
        const prev = new Date(dt); prev.setDate(prev.getDate() - 1);
        const next = new Date(dt); next.setDate(next.getDate() + 1);
        return !restDays.has(formatDate(prev)) && !restDays.has(formatDate(next));
      });
      const pool = singleCandidates.length >= (remaining - placed) ? singleCandidates
        : candidates.filter(d => !restDays.has(d));
      const interval = Math.max(1, Math.floor(pool.length / (remaining - placed)));
      for (let i = Math.floor(interval / 2); i < pool.length && placed < remaining; i += interval) {
        restDays.add(pool[i]);
        placed++;
      }
      // 最後に6連勤潰しの補正をかける
      enforceGaps();
    }
  } else if (isShibuyaEmployee) {
    // === 信太専用ロジック ===
    // 「あると嬉しいが優先度は低い」という要望に応え、ペア目標数を試行ごとにランダム化。
    // スコアリングのペアボーナス(+5点)により、無理のない範囲でペアが多い試行が自然と選ばれる。
    const maxPairs = Math.min(2, Math.floor(remaining / 2));
    const pairsNeeded = randomize ? Math.floor(Math.random() * (maxPairs + 1)) : maxPairs;
    let placed = 0;

    // ペア候補を作成
    const pairCandidates = [];
    for (let i = 0; i < candidates.length - 1; i++) {
      const d1 = new Date(candidates[i] + 'T00:00:00');
      const d2 = new Date(candidates[i + 1] + 'T00:00:00');
      if ((d2 - d1) / (1000 * 60 * 60 * 24) === 1) {
        pairCandidates.push([candidates[i], candidates[i + 1]]);
      }
    }

    // ペアを均等分散で配置（ペア間に間隔を確保）
    const selectedPairs = [];
    const pairInterval = Math.max(1, Math.floor(pairCandidates.length / pairsNeeded));
    const usedDates = new Set();

    for (let i = Math.floor(pairInterval / 2); i < pairCandidates.length && placed < pairsNeeded; i += pairInterval) {
      const [d1, d2] = pairCandidates[i];
      if (usedDates.has(d1) || usedDates.has(d2)) continue;

      // 既存ペアとの隣接チェック
      const d1Date = new Date(d1 + 'T00:00:00');
      const d2Date = new Date(d2 + 'T00:00:00');
      const prevDay = new Date(d1Date); prevDay.setDate(prevDay.getDate() - 1);
      const nextDay = new Date(d2Date); nextDay.setDate(nextDay.getDate() + 1);
      if (restDays.has(formatDate(prevDay)) || restDays.has(formatDate(nextDay))) continue;

      restDays.add(d1);
      restDays.add(d2);
      usedDates.add(d1);
      usedDates.add(d2);
      selectedPairs.push([d1, d2]);
      placed++;
    }

    // ペアで足りない分は単日で補充（ペアに隣接しない場所）
    const singleRemaining = daysOff - restDays.size;
    if (singleRemaining > 0) {
      const singleCandidates = candidates.filter(d => {
        if (restDays.has(d)) return false;
        const dt = new Date(d + 'T00:00:00');
        const prev = new Date(dt); prev.setDate(prev.getDate() - 1);
        const next = new Date(dt); next.setDate(next.getDate() + 1);
        return !restDays.has(formatDate(prev)) && !restDays.has(formatDate(next));
      });
      const pool = singleCandidates.length >= singleRemaining ? singleCandidates
        : candidates.filter(d => !restDays.has(d));
      const interval = Math.max(1, Math.floor(pool.length / singleRemaining));
      let sp = 0;
      for (let i = Math.floor(interval / 2); i < pool.length && sp < singleRemaining; i += interval) {
        restDays.add(pool[i]);
        sp++;
      }
    }
  }

  return restDays;
}

function formatAssignmentCell(a) {
  if (!a) return '（なし）';
  const pattern = a.work_pattern || '';
  if (pattern) return pattern;
  return a.attendance_type || '平日';
}

function assignmentCellsEqual(a, b) {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return (a.attendance_type || '平日') === (b.attendance_type || '平日')
    && (a.work_pattern || '') === (b.work_pattern || '');
}

function getGeneratedCell(staffId, dateStr) {
  return state.generatedAssignments.find(a => a.staff_id === staffId && a.date === dateStr) || null;
}

function collectGeneratedDiffs() {
  if (!state.generatedAssignments.length) return [];
  const staffById = new Map(state.staffList.map(s => [s.id, s]));
  const diffs = [];
  const currentByKey = new Map();
  for (const cur of state.assignments) {
    currentByKey.set(`${cur.staff_id}|${cur.date}`, cur);
  }
  for (const gen of state.generatedAssignments) {
    const cur = currentByKey.get(`${gen.staff_id}|${gen.date}`);
    if (assignmentCellsEqual(cur, gen)) continue;
    const staff = staffById.get(gen.staff_id);
    diffs.push({
      staff_id: gen.staff_id,
      staff_name: staff?.name || '',
      date: gen.date,
      from_label: formatAssignmentCell(gen),
      to_label: formatAssignmentCell(cur),
      from_attendance: gen.attendance_type || '平日',
      from_pattern: gen.work_pattern || '',
      to_attendance: cur?.attendance_type || '平日',
      to_pattern: cur?.work_pattern || '',
    });
  }
  diffs.sort((a, b) => a.staff_name.localeCompare(b.staff_name, 'ja') || a.date.localeCompare(b.date));
  return diffs;
}

async function replaceYearMonthRows(table, yearMonth, rows) {
  const { error: delError } = await supabase
    .from(table)
    .delete()
    .eq('year_month', yearMonth);
  if (delError) throw delError;

  const chunkSize = 100;
  for (let i = 0; i < rows.length; i += chunkSize) {
    const chunk = rows.slice(i, i + chunkSize);
    const { error } = await supabase.from(table).insert(chunk);
    if (error) throw error;
  }
}

async function saveGeneratedAssignments(yearMonth, assignments, generatedAt) {
  const rows = assignments.map(a => ({
    year_month: a.year_month,
    staff_id: a.staff_id,
    date: a.date,
    attendance_type: a.attendance_type,
    work_pattern: a.work_pattern || '',
    generated_at: generatedAt,
  }));
  await replaceYearMonthRows('ogi_shift_generated_assignments', yearMonth, rows);
}

// ============================================================
// DB保存
// ============================================================
async function saveAssignments(yearMonth, assignments) {
  await replaceYearMonthRows('ogi_shift_assignments', yearMonth, assignments);
}

// ============================================================
// ガントチャート描画
// ============================================================
function buildPrevCarryCellHtml(staff, yearMonth) {
  const dayNames = ['日', '月', '火', '水', '木', '金', '土'];
  const carry = _getPrevCarryover(staff.id, yearMonth);
  const prevLast = carry.prevLastDate;
  const [py, pm, pd] = prevLast.split('-').map(Number);
  const prevDt = new Date(py, pm - 1, pd);
  const dowLabel = dayNames[prevDt.getDay()];
  const maxConsec = staff.work_conditions?.max_consecutive_days || 5;
  const prevAssign = state.prevAssignments.find(a => a.staff_id === staff.id && a.date === prevLast);
  const prevYM = getPrevYearMonth(yearMonth);
  const hasPrevMonth = state.prevAssignments.some(a =>
    a.year_month === prevYM || (typeof a.date === 'string' && a.date.startsWith(prevYM + '-'))
  );
  const pattern = prevAssign?.work_pattern || '';
  const worked = !!(pattern && pattern !== '');

  if (staff.staff_type === 'external') {
    return { html: `<td class="gantt-prev-carry"><span class="prev-carry-empty">—</span></td>` };
  }

  if (!hasPrevMonth) {
    return {
      html: `<td class="gantt-prev-carry" title="前月データなし"><span class="prev-carry-empty">—</span></td>`,
    };
  }

  const dateLabel = `${pm}/${pd}（${dowLabel}）`;
  if (!worked) {
    return {
      html: `<td class="gantt-prev-carry is-off" title="${dateLabel}：休み（連勤キャリーなし）"><span class="prev-carry-off">休</span></td>`,
    };
  }

  const streak = carry.streakWork;
  const atMax = streak >= maxConsec;
  const short = PATTERN_LABEL[pattern] || pattern.replace(/^[○◯☆]/, '').slice(0, 2);
  const markerCls = PATTERN_CSS[pattern] || 'pattern-marker--special';
  const isConsecutive = streak >= 2;
  const title = isConsecutive
    ? `${dateLabel}：${pattern}・${streak}勤目（${streak}連勤・上限${maxConsec}${atMax ? '・翌日起勤不可' : ''}）`
    : `${dateLabel}：${pattern}（単日・連勤なし）`;
  const streakHtml = isConsecutive
    ? `<span class="prev-carry-streak">${streak}勤目</span>`
    : '';
  return {
    html: `<td class="gantt-prev-carry${atMax ? ' is-at-max' : ''}" title="${escapeHtml(title)}">
      <div class="prev-carry-inner">
        <div class="pattern-marker ${markerCls}" data-role="${staff.role || ''}">${escapeHtml(short)}</div>
        ${streakHtml}
      </div>
    </td>`,
  };
}

function renderGantt() {
  const daysInMonth = new Date(state.currentYear, state.currentMonth + 1, 0).getDate();
  const today = new Date();
  const todayStr = formatDate(today);
  const dayNames = ['日', '月', '火', '水', '木', '金', '土'];
  const yearMonth = getCurrentYearMonth();
  const prevYM = getPrevYearMonth(yearMonth);
  const [prevY, prevM] = prevYM.split('-').map(Number);
  const prevLastDayNum = new Date(prevY, prevM, 0).getDate();
  const prevLastDt = new Date(prevY, prevM - 1, prevLastDayNum);

  document.getElementById('gantt-placeholder').style.display = 'none';
  document.getElementById('gantt-table').style.display = 'table';

  // ヘッダー
  const thead = document.getElementById('gantt-head');
  let headHtml = `<tr><th class="staff-name">スタッフ</th><th class="gantt-summary-col">集計</th>`
    + `<th class="gantt-prev-carry" title="前月末日の勤務と連勤キャリー">前月末<br><span style="font-size:0.55rem">${prevM}/${prevLastDayNum}（${dayNames[prevLastDt.getDay()]}）</span></th>`;
  for (let d = 1; d <= daysInMonth; d++) {
    const dt = new Date(state.currentYear, state.currentMonth, d);
    const dow = dt.getDay();
    const dateStr = formatDate(dt);
    const isHoliday = state.holidays[dateStr];
    const isSunday = dow === 0;
    const cls = [
      dateStr === todayStr && 'is-today',
      isSunday && 'is-sunday',
      dow === 6 && 'is-saturday',
      isHoliday && 'is-holiday',
    ].filter(Boolean).join(' ');
    const title = isHoliday ? ` title="${isHoliday}"` : '';
    headHtml += `<th class="${cls}"${title}>${d}<br><span style="font-size:0.55rem">${dayNames[dow]}</span></th>`;
  }
  thead.innerHTML = headHtml + '</tr>';

  // ボディ
  const tbody = document.getElementById('gantt-body');
  let bodyHtml = '';
  // display_order 順で表示
  const sortedStaff = [...state.staffList].filter(s => s.is_active).sort((a, b) => a.display_order - b.display_order);

  // 集計欄の色分け用定数
  const ym = getCurrentYearMonth();
  const daysOff = state.monthlySettings[ym] || 10;


  // 薬剤師グループの最終インデックスを検出（roleがpharmacistの最後の行）
  let lastPharmacistIdx = -1;
  sortedStaff.forEach((s, i) => {
    if (s.role === 'pharmacist') lastPharmacistIdx = i;
  });

  for (let idx = 0; idx < sortedStaff.length; idx++) {
    const staff = sortedStaff[idx];
    // 薬剤師グループの最終行に境界線クラスを付与
    const trClass = (idx === lastPharmacistIdx) ? ' class="is-group-divider"' : '';
    bodyHtml += `<tr${trClass} data-staff-name="${escapeHtml(staff.name)}"><td class="staff-name">${escapeHtml(staff.name)}</td>`;
    // スタッフ名の右横に集計列
    const staffAssigns = state.assignments.filter(a => a.staff_id === staff.id);
    const workCount = staffAssigns.filter(a => a.work_pattern && a.work_pattern !== '').length;
    const restCount = staffAssigns.filter(a => !a.work_pattern || a.work_pattern === '').length;
    const sn = staff.name;

    // 表示値：信太・小野は公休数、その他は出勤数
    let summaryLabel;
    if (sn.includes('信太') || sn.includes('小野')) {
      summaryLabel = `休${restCount}`;
    } else if (staff.staff_type === 'external') {
      summaryLabel = '-';
    } else {
      summaryLabel = `${workCount}日`;
    }

    // 色分け：スタッフ別の集計値閾値で判定
    let cellColor = ''; // '' = 変更なし, 'warn' = 黄色, 'ng' = 赤

    if (sn.includes('村上') || sn.includes('本庄')) {
      // 村上・本庄：常に変更なし
      cellColor = '';
    } else if (sn.includes('小野') || sn.includes('信太')) {
      // 小野・信太：公休数が設定値と一致しなければ赤
      if (restCount !== daysOff) cellColor = 'ng';
    } else if (sn.includes('徳永') || sn.includes('木庭')) {
      // 徳永・木庭：≤17白, 18-22黄, ≥23赤
      if (workCount >= 23) cellColor = 'ng';
      else if (workCount >= 18) cellColor = 'warn';
    } else if (sn.includes('中村')) {
      // 中村：≤10白, ≥11赤
      if (workCount >= 11) cellColor = 'ng';
    } else if (sn.includes('諫早')) {
      // 諫早：≤13白, 14-17黄, ≥18赤
      if (workCount >= 18) cellColor = 'ng';
      else if (workCount >= 14) cellColor = 'warn';
    }

    let ngStyle = '';
    if (cellColor === 'ng') ngStyle = 'background:#fee2e2;color:#dc2626;';
    else if (cellColor === 'warn') ngStyle = 'background:#fef9c3;color:#a16207;';
    bodyHtml += `<td class="gantt-summary-col" style="text-align:center;font-weight:700;font-size:0.75rem;${ngStyle}">${summaryLabel}</td>`;
    bodyHtml += buildPrevCarryCellHtml(staff, ym).html;
    for (let d = 1; d <= daysInMonth; d++) {
      const dateStr = `${state.currentYear}-${String(state.currentMonth + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
      const dt = new Date(state.currentYear, state.currentMonth, d);
      const isSunday = dt.getDay() === 0;
      const isEbisuClosed = isSunday;

      const assign = state.assignments.find(a => a.staff_id === staff.id && a.date === dateStr);
      const pattern = assign?.work_pattern || '';
      const attendance = assign?.attendance_type || '平日';
      const isManual = assign?.is_manual_override || false;

      // 希望休チェック → 種類別ストライプクラス付与
      const request = state.requests.find(r => r.staff_id === staff.id && r.date === dateStr);

      let cellContent = '';
      let cellClass = 'day-cell';

      // 希望があればストライプクラス付与
      if (request && REQUEST_TYPE_CSS[request.request_type]) {
        cellClass += ` ${REQUEST_TYPE_CSS[request.request_type]}`;
      }

      if (staff.staff_type === 'external') {
        // 外部スタッフ：クリック不可、空セル
        cellClass += ' is-external';
      }

      if (isManual) cellClass += ' is-manual';
      const generated = getGeneratedCell(staff.id, dateStr);
      const differsFromGenerated = generated && !assignmentCellsEqual(assign, generated);
      if (differsFromGenerated) cellClass += ' is-from-generated';

      if (pattern && PATTERN_CSS[pattern]) {
        const cssClass = PATTERN_CSS[pattern];
        const label = PATTERN_LABEL[pattern] || pattern;
        const role = staff.role || '';
        cellContent = `<div class="pattern-marker ${cssClass}" data-role="${role}">${label}</div>`;
      } else if (pattern) {
        // 特殊パターン（りんご、出張等）
        cellContent = `<div class="pattern-marker pattern-marker--special">${escapeHtml(pattern.substring(0, 2))}</div>`;
      } else if (attendance === '所定休日' || attendance === '法定休日') {
        const isExplicitOff = isManual || (request && !CSV_WEEKDAY_REQUEST_TYPES.includes(request.request_type));
        if (isExplicitOff) {
          cellContent = `<div class="pattern-marker pattern-marker--off">休</div>`;
        }
      }

      // ストライプがあればdata属性にリクエスト情報を埋め込む
      let requestAttrs = '';
      if (request && REQUEST_TYPE_CSS[request.request_type]) {
        requestAttrs = ` data-request-type="${request.request_type}" data-request-note="${escapeHtml(request.note || '')}"`;
      }
      if (differsFromGenerated) {
        requestAttrs += ` data-gen-from="${escapeHtml(formatAssignmentCell(generated))}" data-gen-to="${escapeHtml(formatAssignmentCell(assign))}"`;
      }

      bodyHtml += `<td class="${cellClass}" data-staff="${staff.id}" data-date="${dateStr}"${requestAttrs}>${cellContent}</td>`;
    }
    bodyHtml += '</tr>';
  }
  tbody.innerHTML = bodyHtml;

  // フッター（充足集計）
  renderGanttFooter(daysInMonth, sortedStaff);

  // セルクリックイベント
  tbody.querySelectorAll('.day-cell').forEach(cell => {
    cell.addEventListener('click', (e) => {
      const staffId = cell.dataset.staff;
      const staff = state.staffList.find(s => s.id === staffId);
      if (staff?.staff_type === 'external') return;
      openCellEditor(cell, staff, cell.dataset.date);
    });
  });

  // ストライプセル：ホバーツールチップ（REQUEST_TYPE_LABEL / REQUEST_TYPE_ICON を使用）
  const tooltip = document.getElementById('stripe-tooltip');
  const tooltipType = document.getElementById('stripe-tooltip-type');
  const tooltipNote = document.getElementById('stripe-tooltip-note');
  const tooltipDiff = document.getElementById('stripe-tooltip-diff');

  tbody.querySelectorAll('.day-cell[data-request-type], .day-cell[data-gen-from]').forEach(cell => {
    cell.addEventListener('mouseenter', () => {
      const type = cell.dataset.requestType;
      const note = cell.dataset.requestNote || '';
      const genFrom = cell.dataset.genFrom;
      if (type) {
        tooltipType.textContent = `${REQUEST_TYPE_ICON[type] || ''} ${REQUEST_TYPE_LABEL[type] || type}`;
        tooltipNote.textContent = note;
        tooltipNote.style.display = note ? '' : 'none';
      } else {
        tooltipType.textContent = '生成からの変更';
        tooltipNote.textContent = '';
        tooltipNote.style.display = 'none';
      }
      if (tooltipDiff) {
        if (genFrom) {
          tooltipDiff.textContent = `生成: ${genFrom} → いま: ${cell.dataset.genTo}`;
          tooltipDiff.style.display = '';
        } else {
          tooltipDiff.textContent = '';
          tooltipDiff.style.display = 'none';
        }
      }
      tooltip.style.display = 'block';
    });
    cell.addEventListener('mousemove', (e) => {
      const x = e.clientX + 14;
      const y = e.clientY - 10;
      // 画面端に出ないよう調整
      const tw = tooltip.offsetWidth;
      const th = tooltip.offsetHeight;
      tooltip.style.left = (x + tw > window.innerWidth ? e.clientX - tw - 10 : x) + 'px';
      tooltip.style.top = (y + th > window.innerHeight ? e.clientY - th - 10 : y) + 'px';
    });
    cell.addEventListener('mouseleave', () => {
      tooltip.style.display = 'none';
    });
  });
}

function renderGanttFooter(daysInMonth, sortedStaff) {
  const tfoot = document.getElementById('gantt-foot');
  let ebisuRow = '<td class="staff-name" style="font-size:0.75rem;">恵比寿</td>';
  let shibuyaRow = '<td class="staff-name" style="font-size:0.75rem;">渋谷</td>';
  const prevCarryEmpty = '<td class="gantt-prev-carry"></td>';

  // 充足セルのクラス・表示（p=薬剤師数, o=事務数）
  function getStatusClass(p, o) {
    if (p === 1 && o === 1) return '';
    // 薬か事務のどちらかが0.5で、かつ0や2以上（NG）がない場合は「警告（黄色）」にする
    const hasHalf = p === 0.5 || o === 0.5;
    const hasZeroOrExceed = p === 0 || o === 0 || p > 1 || o > 1;
    if (hasHalf && !hasZeroOrExceed) return ' cell-warn';
    return ' cell-ng'; // 全く足りない、または多すぎる場合は赤
  }
  function getSpan(val, role) {
    if (val === 1) return `${role}${val}`;
    if (val === 0.5) return `<span class="count-warn">${role}0.5</span>`;
    return `<span class="count-ng">${role}${val}</span>`;
  }

  for (let d = 1; d <= daysInMonth; d++) {
    const dateStr = `${state.currentYear}-${String(state.currentMonth + 1).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    const dt = new Date(state.currentYear, state.currentMonth, d);
    const isSunday = dt.getDay() === 0;

    const todayAssigns = state.assignments.filter(a => a.date === dateStr && a.work_pattern);
    let ep = 0, eo = 0, sp = 0, so = 0;

    todayAssigns.forEach(a => {
      const staff = state.staffList.find(s => s.id === a.staff_id);
      if (!staff) return;
      const isPharm = staff.role === 'pharmacist';

      const isFullEbisu = [PATTERNS.EMPLOYEE_EBISU, PATTERNS.PART_EBISU].includes(a.work_pattern);
      const isHalfEbisu = [PATTERNS.AM_PART_EBISU, PATTERNS.PM_PART_EBISU].includes(a.work_pattern);
      if (isFullEbisu) { if (isPharm) ep += 1; else eo += 1; }
      else if (isHalfEbisu) { if (isPharm) ep += 0.5; else eo += 0.5; }

      const isFullShibuya = [PATTERNS.EMPLOYEE_SHIBUYA, PATTERNS.PART_SHIBUYA, PATTERNS.DEV].includes(a.work_pattern);
      const isHalfShibuya = [PATTERNS.AM_PART_SHIBUYA, PATTERNS.PM_PART_SHIBUYA].includes(a.work_pattern);
      if (isFullShibuya) { if (isPharm) sp += 1; else so += 1; }
      else if (isHalfShibuya) { if (isPharm) sp += 0.5; else so += 0.5; }
    });

    // 恵比寿は日曜定休・休業日 → 休表記。渋谷は休業日のみ休表記（日曜は営業）。
    const closedCell = (title) => `<td style="background:var(--color-surface-2);font-size:0.75rem;color:var(--color-text-muted);"${title ? ` title="${escapeHtml(title)}"` : ''}>休</td>`;
    const ebisuClosure = getStoreClosure(STORES.EBISU, dateStr);
    const shibuyaClosure = getStoreClosure(STORES.SHIBUYA, dateStr);
    if (isSunday || ebisuClosure) {
      ebisuRow += closedCell(ebisuClosure?.label);
    } else {
      const eCellClass = getStatusClass(ep, eo);
      ebisuRow += `<td class="${eCellClass.trim()}">${getSpan(ep, '薬')}<br>${getSpan(eo, '事')}</td>`;
    }

    if (shibuyaClosure) {
      shibuyaRow += closedCell(shibuyaClosure.label);
    } else {
      const sCellClass = getStatusClass(sp, so);
      shibuyaRow += `<td class="${sCellClass.trim()}">${getSpan(sp, '薬')}<br>${getSpan(so, '事')}</td>`;
    }
  }

  const eSummary = '<td class="gantt-summary-col"></td>';
  const sSummary = '<td class="gantt-summary-col"></td>';
  // staff-nameの直後に集計列・前月末列の空セルを挿入
  ebisuRow = ebisuRow.replace(/(<td class="staff-name"[^>]*>[^<]*<\/td>)/, '$1' + eSummary + prevCarryEmpty);
  shibuyaRow = shibuyaRow.replace(/(<td class="staff-name"[^>]*>[^<]*<\/td>)/, '$1' + sSummary + prevCarryEmpty);
  tfoot.innerHTML = `<tr>${ebisuRow}</tr><tr>${shibuyaRow}</tr>`;
}

// ============================================================
// 警告表示
// ============================================================
function renderWarnings() {
  const panel = document.getElementById('warnings-panel');
  if (state.warnings.length === 0) {
    panel.style.display = 'none';
    return;
  }
  panel.style.display = 'block';
  document.getElementById('warnings-count').textContent = `${state.warnings.length}件の警告`;
  document.getElementById('warnings-list').innerHTML = state.warnings.map(w => `<li>${escapeHtml(w)}</li>`).join('');
}

// ============================================================
// セル編集ドロップダウン
// ============================================================
function openCellEditor(cell, staff, dateStr) {
  const editor = document.getElementById('cell-editor');
  const patterns = getAvailablePatterns(staff);
  const currentAssign = state.assignments.find(a => a.staff_id === staff.id && a.date === dateStr);
  const currentPattern = currentAssign?.work_pattern || '';
  const currentAttendance = currentAssign?.attendance_type || '平日';

  const dt = new Date(dateStr + 'T00:00:00');
  document.getElementById('cell-editor-title').textContent =
    `${staff.name} - ${formatDateLabel(dt)}`;

  const optionsHtml = [];
  // 所定休日オプション
  optionsHtml.push(buildEditorOption('所定休日', '', currentAttendance === '所定休日' && currentPattern === ''));

  // 平日+空欄（勤務なし）
  optionsHtml.push(buildEditorOption('平日（勤務なし）', '__empty__', currentAttendance === '平日' && currentPattern === ''));

  // 各パターン
  for (const p of patterns) {
    if (p === '') continue;
    const isActive = currentPattern === p;
    optionsHtml.push(buildEditorOption(p, p, isActive));
  }

  document.getElementById('cell-editor-options').innerHTML = optionsHtml.join('');

  // 位置決め
  const rect = cell.getBoundingClientRect();
  editor.style.left = `${rect.left}px`;
  editor.style.top = `${rect.bottom + 4}px`;
  // 画面外にはみ出す場合の補正
  editor.style.display = 'block';
  const editorRect = editor.getBoundingClientRect();
  if (editorRect.right > window.innerWidth) {
    editor.style.left = `${window.innerWidth - editorRect.width - 8}px`;
  }
  if (editorRect.bottom > window.innerHeight) {
    editor.style.top = `${rect.top - editorRect.height - 4}px`;
  }

  // オプションクリック
  editor.querySelectorAll('.cell-editor__option').forEach(opt => {
    opt.addEventListener('click', async () => {
      const value = opt.dataset.value;
      let newAttendance, newPattern;
      if (value === '所定休日') {
        newAttendance = '所定休日';
        newPattern = '';
      } else if (value === '__empty__') {
        newAttendance = '平日';
        newPattern = '';
      } else {
        newAttendance = '平日';
        newPattern = value;
      }

      // ローカル更新
      const idx = state.assignments.findIndex(a => a.staff_id === staff.id && a.date === dateStr);
      if (idx >= 0) {
        state.assignments[idx].attendance_type = newAttendance;
        state.assignments[idx].work_pattern = newPattern;
        state.assignments[idx].is_manual_override = true;
      } else {
        state.assignments.push({
          year_month: getCurrentYearMonth(),
          staff_id: staff.id,
          date: dateStr,
          attendance_type: newAttendance,
          work_pattern: newPattern,
          is_manual_override: true,
        });
      }

      // DB更新
      // supabase-js はDBエラーで throw せず { error } を返すため、必ず error を見る
      try {
        const { error } = await supabase.from('ogi_shift_assignments')
          .upsert({
            year_month: getCurrentYearMonth(),
            staff_id: staff.id,
            date: dateStr,
            attendance_type: newAttendance,
            work_pattern: newPattern,
            is_manual_override: true,
          }, { onConflict: 'staff_id,date' });
        if (error) throw error;
        showToast('更新しました', 'success');
      } catch (err) {
        console.error(err);
        showToast('更新に失敗: ' + (err?.message || ''), 'error');
      }

      editor.style.display = 'none';
      // 手動変更後にスコアを再計算して内訳も更新
      const yearMonthNow = getCurrentYearMonth();
      const { score: newScore, breakdown: newBreakdown } = scoreShifts(state.assignments, yearMonthNow);
      state.lastScore = newScore;
      state.lastBreakdown = newBreakdown;
      renderGantt();
      renderConditionsCheck();
      renderDiffPanel();
      pushHistory();
    });
  });
}

function buildEditorOption(label, value, isActive) {
  const dotColor = PATTERN_CSS[label]
    ? `background:${getComputedPatternColor(label)}`
    : (value === '所定休日' ? 'background:#dfe6e9' : 'background:transparent;border:1px solid #ccc');
  const displayLabel = label.replace(/^[○◯☆]/, '');
  return `<div class="cell-editor__option ${isActive ? 'is-active' : ''}" data-value="${escapeHtml(value || label)}">
    <span class="cell-editor__option-dot" style="${dotColor}"></span>
    ${escapeHtml(displayLabel)}
  </div>`;
}

function getComputedPatternColor(pattern) {
  const colors = {
    '○恵比寿': '#2D4FBF',
    '○渋谷': '#E879A8',
    '◯開発': '#ffeaa7',
    '☆恵比寿': '#2D4FBF',
    '☆渋谷': '#E879A8',
    // 半日パターン（店舗のフルカラーを使用）
    '午後☆渋谷': '#E879A8',
    '午前☆恵比寿': '#2D4FBF',
    '午後☆恵比寿': '#2D4FBF',
    '午前☆渋谷':   '#E879A8',
  };
  return colors[pattern] || '#ccc';
}

// ============================================================
// CSV出力（Shift-JIS）
// ============================================================
function handleCSVExport() {
  const yearMonth = getCurrentYearMonth();
  const [year, month] = yearMonth.split('-').map(Number);
  const daysInMonth = new Date(year, month, 0).getDate();

  // スタッフを employee_no 順にソート
  const sortedStaff = [...state.staffList]
    .filter(s => s.is_active)
    .sort((a, b) => (a.employee_no || '99').localeCompare(b.employee_no || '99'));

  // ヘッダー行
  const headers = ['従業員番号', '苗字', '名前', '日付', '勤怠区分', '勤務パターン',
    '開始時刻', '終了時刻', '休憩開始時刻1', '休憩終了時刻1',
    '休憩開始時刻2', '休憩終了時刻2', '休憩開始時刻3', '休憩終了時刻3'];

  const rows = [headers.join(',')];

  for (const staff of sortedStaff) {
    // 名前を姓名に分割
    const nameParts = staff.name.replace(/\s+/g, '　').split('　');
    const lastName = nameParts[0] || staff.name;
    const firstName = nameParts.slice(1).join('') || '';

    for (let d = 1; d <= daysInMonth; d++) {
      const dateStr = `${year}-${String(month).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
      const assign = state.assignments.find(a => a.staff_id === staff.id && a.date === dateStr);
      let attendance = assign?.attendance_type || '平日';
      const pattern = assign?.work_pattern || '';

      // CSV出力時のみ、CSV_WEEKDAY_REQUEST_TYPES以外の希望が出ている日は「所定休日」として出力
      if (attendance === '所定休日') {
        const isHolidayRequest = state.requests.some(r => r.staff_id === staff.id && r.date === dateStr && !CSV_WEEKDAY_REQUEST_TYPES.includes(r.request_type));
        if (!isHolidayRequest) {
          attendance = '平日';
        }
      }

      // 日付フォーマット: YYYY/M/D
      const csvDate = `${year}/${month}/${d}`;
      const row = [
        staff.employee_no || '',
        lastName,
        firstName,
        csvDate,
        attendance,
        pattern,
        '', '', '', '', '', '', '', ''  // 時刻系は空欄
      ];
      rows.push(row.join(','));
    }
  }

  const csvContent = rows.join('\n');

  // Shift-JIS エンコード（TextEncoderを使えないのでUint8Arrayで手動変換）
  // ブラウザ側ではencoding.jsライブラリを使うか、UTF-8のままにするか
  // ここではシンプルにBlobでUTF-8出力し、ユーザーがExcelで開く際にShift-JISを選べるようにする
  // → 既存CSVがShift-JISなので、encoding-japanese ライブラリを使用
  downloadAsShiftJIS(csvContent, `シフト_${year}年${month}月.csv`);
}

async function downloadAsShiftJIS(text, filename) {
  // encoding-japanese CDN を動的ロード
  if (!window.Encoding) {
    await loadScript('https://cdn.jsdelivr.net/npm/encoding-japanese@2.2.0/encoding.min.js');
  }

  const unicodeArray = [];
  for (let i = 0; i < text.length; i++) {
    unicodeArray.push(text.charCodeAt(i));
  }
  const sjisArray = window.Encoding.convert(unicodeArray, {
    to: 'SJIS',
    from: 'UNICODE',
  });
  const uint8Array = new Uint8Array(sjisArray);
  const blob = new Blob([uint8Array], { type: 'application/octet-stream' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
  showToast('CSVを出力しました', 'success');
}

function formatGeneratedAt(iso) {
  if (!iso) return '';
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return '';
  const p = n => String(n).padStart(2, '0');
  return `${dt.getFullYear()}/${dt.getMonth() + 1}/${dt.getDate()} ${p(dt.getHours())}:${p(dt.getMinutes())}`;
}

function renderDiffPanel() {
  const panel = document.getElementById('diff-panel');
  if (!panel) return;
  const badge = document.getElementById('diff-header-badge');
  const meta = document.getElementById('diff-meta');
  const body = document.getElementById('diff-body');
  const csvBtn = document.getElementById('btn-diff-csv');

  if (!state.hasGenerated) {
    panel.style.display = 'none';
    return;
  }
  panel.style.display = 'block';

  if (!state.generatedAssignments.length) {
    if (badge) {
      badge.textContent = '記録なし';
      badge.className = 'conditions-header-badge';
    }
    if (meta) meta.textContent = 'この月は生成直後の記録がありません。次回「シフト生成」から残せます。';
    if (body) body.innerHTML = '';
    if (csvBtn) csvBtn.disabled = true;
    return;
  }

  const diffs = collectGeneratedDiffs();
  const generatedAt = state.generatedAssignments[0]?.generated_at;
  if (badge) {
    badge.textContent = diffs.length === 0 ? '差分なし' : `${diffs.length}件`;
    badge.className = 'conditions-header-badge ' + (diffs.length === 0 ? 'conditions-header-badge--ok' : 'conditions-header-badge--ng');
  }
  if (meta) meta.textContent = generatedAt ? `生成: ${formatGeneratedAt(generatedAt)}` : '';
  if (csvBtn) csvBtn.disabled = diffs.length === 0;

  if (!body) return;
  if (diffs.length === 0) {
    body.innerHTML = '<p class="diff-panel__empty">生成結果から手動で変えたマスはありません。</p>';
    return;
  }

  let html = '<table class="diff-table"><thead><tr><th>スタッフ</th><th>日付</th><th>生成</th><th>いま</th></tr></thead><tbody>';
  for (const d of diffs) {
    const dt = new Date(d.date + 'T00:00:00');
    html += `<tr><td>${escapeHtml(d.staff_name)}</td><td>${escapeHtml(formatDateLabel(dt))}</td><td>${escapeHtml(d.from_label)}</td><td>${escapeHtml(d.to_label)}</td></tr>`;
  }
  html += '</tbody></table>';
  body.innerHTML = html;
}

function handleDiffCsvExport() {
  const diffs = collectGeneratedDiffs();
  if (!diffs.length) return;
  const yearMonth = getCurrentYearMonth();
  const header = ['年月', 'スタッフ', '日付', '生成_勤怠', '生成_パターン', 'いま_勤怠', 'いま_パターン'];
  const lines = [header.join(',')];
  for (const d of diffs) {
    const cells = [yearMonth, d.staff_name, d.date, d.from_attendance, d.from_pattern, d.to_attendance, d.to_pattern];
    lines.push(cells.map(c => `"${String(c).replace(/"/g, '""')}"`).join(','));
  }
  const blob = new Blob(['\uFEFF' + lines.join('\n')], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `シフト差分_${yearMonth}.csv`;
  a.click();
  URL.revokeObjectURL(url);
  showToast('差分CSVを出力しました', 'success');
}

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = src;
    script.onload = resolve;
    script.onerror = reject;
    document.head.appendChild(script);
  });
}

// ============================================================
// ユーティリティ
// ============================================================
function formatDate(dt) {
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
}

function escapeHtml(str) {
  const div = document.createElement('div');
  div.textContent = str;
  return div.innerHTML;
}

function showToast(message, type = 'success') {
  const container = document.getElementById('toast-container');
  const toast = document.createElement('div');
  toast.className = `toast toast--${type}`;
  toast.textContent = message;
  container.appendChild(toast);
  setTimeout(() => toast.remove(), 3000);
}

// ============================================================
// 過去勤務実績パネル
// ============================================================
async function loadHistoryData() {
  // 直近6ヶ月分の year_month リストを生成（今月含む）
  const months = [];
  for (let i = 5; i >= 0; i--) {
    let y = state.currentYear;
    let m = state.currentMonth - i;
    while (m < 0) { m += 12; y--; }
    while (m > 11) { m -= 12; y++; }
    months.push(`${y}-${String(m + 1).padStart(2, '0')}`);
  }

  const { data, error } = await supabase
    .from('ogi_shift_assignments')
    .select('year_month, staff_id, attendance_type, work_pattern')
    .in('year_month', months);
  if (error) { console.error(error); return { months, byStaffMonth: {} }; }

  // [staffId][yearMonth] = 出勤日数
  const byStaffMonth = {};
  (data || []).forEach(a => {
    if (!a.work_pattern || a.work_pattern === '') return; // 休日は除外
    if (!byStaffMonth[a.staff_id]) byStaffMonth[a.staff_id] = {};
    byStaffMonth[a.staff_id][a.year_month] = (byStaffMonth[a.staff_id][a.year_month] || 0) + 1;
  });

  return { months, byStaffMonth };
}

async function renderHistoryPanel() {
  const panel = document.getElementById('history-panel');
  const thead = document.getElementById('history-thead');
  const tbody = document.getElementById('history-tbody');
  const subtitle = document.getElementById('history-subtitle');
  const note = document.getElementById('history-note');
  if (!panel || !thead || !tbody) return;

  const { months, byStaffMonth } = await loadHistoryData();
  const currentYM = getCurrentYearMonth();
  const activeStaff = state.staffList.filter(s => s.is_active);

  // どの月にもデータがなければパネルを隠す
  const hasAnyData = Object.keys(byStaffMonth).length > 0;
  if (!hasAnyData) {
    panel.style.display = 'none';
    return;
  }
  panel.style.display = 'block';

  subtitle.textContent = `直近 ${months.length} ヶ月`;

  // ヘッダー行
  let headHtml = '<tr><th class="history-name">スタッフ</th>';
  months.forEach(ym => {
    const [y, m] = ym.split('-').map(Number);
    const isCurrent = ym === currentYM;
    const cls = isCurrent ? ' is-current-month' : '';
    headHtml += `<th class="${cls}">${m}月${isCurrent ? '（今月）' : ''}</th>`;
  });
  headHtml += '<th class="is-avg">過去平均</th></tr>';
  thead.innerHTML = headHtml;

  // 各スタッフ行
  let bodyHtml = '';
  activeStaff.forEach(staff => {
    const staffData = byStaffMonth[staff.id] || {};

    // 今月以外の過去月の平均を計算
    const pastMonths = months.filter(ym => ym !== currentYM);
    const pastValues = pastMonths.map(ym => staffData[ym]).filter(v => v !== undefined);
    const avg = pastValues.length > 0
      ? Math.round(pastValues.reduce((s, v) => s + v, 0) / pastValues.length * 10) / 10
      : null;

    bodyHtml += `<tr><td class="history-name">${escapeHtml(staff.name)}</td>`;
    months.forEach(ym => {
      const isCurrent = ym === currentYM;
      const tdCls = isCurrent ? ' is-current-month' : '';
      const val = staffData[ym];

      if (val === undefined) {
        bodyHtml += `<td class="${tdCls}"><span class="history-cell history-cell--none">-</span></td>`;
        return;
      }

      // ヒートマップ判定（平均との差）
      let heatCls = 'history-cell--normal';
      if (avg !== null && !isCurrent) {
        const diff = val - avg;
        if (diff >= 2) heatCls = 'history-cell--high';
        else if (diff >= 1) heatCls = 'history-cell--above';
        else if (diff <= -2) heatCls = 'history-cell--low';
        else if (diff <= -1) heatCls = 'history-cell--below';
      }

      bodyHtml += `<td class="${tdCls}"><span class="history-cell ${heatCls}">${val}日</span></td>`;
    });

    // 平均列
    const avgText = avg !== null ? `${avg}日` : '-';
    bodyHtml += `<td class="is-avg"><span class="history-cell history-cell--normal">${avgText}</span></td>`;
    bodyHtml += '</tr>';
  });
  tbody.innerHTML = bodyHtml;

  note.textContent = '色：紫 = 平均より多い / 赤 = 平均より少ない (今月列は比較除外)';
}

// ============================================================
// 条件チェックパネル（runAllChecksの結果を描画するだけ）
// ============================================================
function renderConditionsCheck() {
  const panel = document.getElementById('conditions-panel');
  const grid = document.getElementById('conditions-grid');
  if (!panel || !grid) return;
  if (!state.assignments || state.assignments.length === 0) {
    panel.style.display = 'none';
    grid.innerHTML = '';
    return;
  }
  panel.style.display = 'block';
  grid.innerHTML = '';

  const yearMonth = getCurrentYearMonth();
  const { globalItems, staffChecks } = runAllChecks(state.assignments, yearMonth);

  // 未達成サマリー収集用
  const summaryProblems = [];

  let currentSection = null;
  function createSection(icon, title) {
    const section = document.createElement('div');
    section.className = 'conditions-section';
    const titleEl = document.createElement('div');
    titleEl.className = 'conditions-section__title';
    titleEl.innerHTML = `<span class="conditions-section__title-icon">${icon}</span>${title}`;
    const sectionGrid = document.createElement('div');
    sectionGrid.className = 'conditions-section__grid';
    section.appendChild(titleEl);
    section.appendChild(sectionGrid);
    grid.appendChild(section);
    currentSection = sectionGrid;
  }

  // カード描画
  function appendCard(title, items) {
    const icons = { pass: '✅', fail: '❌', warn: '⚠️' };
    // 優先順位ソート（絶対 > 高 > 中 > 低 > なし）
    const rank = { '絶対': 1, '高': 2, '中': 3, '低': 4 };
    items.sort((a, b) => (rank[a.tag] || 99) - (rank[b.tag] || 99));

    const card = document.createElement('div');
    card.className = 'staff-conditions-card';
    card.setAttribute('data-target-staff', title);
    const titleEl = document.createElement('div');
    titleEl.className = 'staff-conditions-card__title';
    titleEl.textContent = title;
    const ul = document.createElement('ul');
    ul.className = 'staff-conditions-card__list';
    for (const { status, text, value, tag } of items) {
      const li = document.createElement('li');
      li.className = `condition-item condition-item--${status}`;
      const tagMap = { '絶対': 'absolute', '高': 'high', '中': 'mid', '低': 'low' };
      const tagClass = tag ? (tagMap[tag] || tag.toLowerCase()) : '';
      const tagHtml = tag ? `<span class="condition-item__tag condition-item__tag--${tagClass}">${tag}</span>` : '';
      li.innerHTML = `
        <span class="condition-item__icon">${icons[status]}</span>
        ${tagHtml}
        <span class="condition-item__text">${text}</span>
        <span class="condition-item__value">${value}</span>
      `;
      ul.appendChild(li);
      if (status === 'fail' || status === 'warn') {
        summaryProblems.push({ staff: title, status, tag, text, value });
      }
    }
    card.appendChild(titleEl);
    card.appendChild(ul);
    (currentSection || grid).appendChild(card);
  }

  // ===== 全体チェック（店舗充足・希望休） =====
  appendCard('店舗充足', globalItems.filter(i => i.id.startsWith('G1')));
  appendCard('希望休', globalItems.filter(i => i.id === 'G2'));

  // ===== 薬剤師セクション =====
  const pharmStaff = Object.entries(staffChecks).filter(([, v]) => v.section === '薬剤師');
  if (pharmStaff.length > 0) {
    createSection('💊', '薬剤師');
    for (const [, check] of pharmStaff) {
      appendCard(check.name, check.items);
    }
  }

  // ===== 事務パートセクション =====
  const officeStaffChecks = Object.entries(staffChecks).filter(([, v]) => v.section === '事務パート');
  if (officeStaffChecks.length > 0) {
    createSection('📝', '事務パート');
    for (const [, check] of officeStaffChecks) {
      appendCard(check.name, check.items);
    }
  }

  lucide.createIcons();

  // ヘッダーバッジ更新
  const badge = document.getElementById('conditions-header-badge');
  if (badge) {
    const failCount = summaryProblems.filter(p => p.status === 'fail').length;
    const warnCount = summaryProblems.filter(p => p.status === 'warn').length;
    if (failCount === 0 && warnCount === 0) {
      badge.textContent = '✅ 全クリア';
      badge.className = 'conditions-header-badge conditions-header-badge--ok';
    } else {
      const parts = [];
      if (failCount > 0) parts.push(`❌ ${failCount}件`);
      if (warnCount > 0) parts.push(`⚠️ ${warnCount}件`);
      badge.textContent = parts.join('　');
      badge.className = 'conditions-header-badge conditions-header-badge--ng';
    }
  }

  // ===== ホバー時のハイライト処理 =====
  grid.addEventListener('mouseover', (e) => {
    const item = e.target.closest('.condition-item');
    if (!item) return;
    const card = e.target.closest('.staff-conditions-card');
    if (!card) return;
    
    const isNg = item.classList.contains('condition-item--fail') || item.classList.contains('condition-item--warn');
    if (!isNg) return;

    const staffName = card.getAttribute('data-target-staff');

    // 全体カードの「希望休」エラー時にピンポイントでハイライト
    if (staffName === '希望休') {
      const offRequests = state.requests.filter(r => r.request_type === 'off');
      for (const req of offRequests) {
        const assign = state.assignments.find(a => a.staff_id === req.staff_id && a.date === req.date);
        if (assign && assign.work_pattern && assign.work_pattern !== '') {
          // 該当スタッフ×該当日のセルを検索してハイライト
          const cell = document.querySelector(`#gantt-body td[data-staff="${req.staff_id}"][data-date="${req.date}"]`);
          if (cell) cell.classList.add('is-hover-highlight-cell');
        }
      }
    }
  });

  grid.addEventListener('mouseout', (e) => {
    // どの要素から外れたかに関わらず、セルハイライトを全削除
    document.querySelectorAll('.is-hover-highlight-cell').forEach(c => c.classList.remove('is-hover-highlight-cell'));
  });
}

