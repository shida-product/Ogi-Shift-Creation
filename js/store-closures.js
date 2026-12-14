/**
 * 店舗休業日（年末年始など）
 * - 恵比寿の日曜定休はここではなく生成ロジック側で扱う
 * - 休業日はその店舗に配置せず、充足警告も出さない
 * - 社員の公休数には日曜定休と同じく算入する（公休数の扱いは未決定。2026-12-14 時点）
 * 期間は開始日・終了日とも含む（YYYY-MM-DD）。
 */

export const STORE_CLOSURES = {
  ebisu: [
    { from: '2026-12-30', to: '2027-01-03', label: '年末年始休業' },
  ],
  shibuya: [
    { from: '2026-12-31', to: '2027-01-04', label: '年末年始休業' },
  ],
};

export function getStoreClosure(store, dateStr, closures = STORE_CLOSURES) {
  return (closures[store] || []).find(c => c.from <= dateStr && dateStr <= c.to) || null;
}

export function isStoreClosed(store, dateStr, closures = STORE_CLOSURES) {
  return getStoreClosure(store, dateStr, closures) !== null;
}
