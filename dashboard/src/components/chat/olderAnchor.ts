/** The row OlderItems keeps in place: its key (MessageList data-row-key), its run, and where it was on screen. */
export interface RowAnchor { key: string; run: string | null; top: number }

/** The anchor's row among `rows` after the load, else the "tools" fold that now holds its first call under a new key
 *  (older calls went in front of it), else the fold its run became (a run whole only now folds its work). */
export function anchorRow<T extends { dataset: DOMStringMap }>(rows: T[], a: RowAnchor): T | null {
  const find = (key: string) => rows.find((r) => r.dataset.rowKey === key) ?? null;
  const first = a.key.startsWith("tools:") ? a.key.slice("tools:".length) : null;
  const holder = first === null ? null : rows.find((r) => r.dataset.rowMembers?.split("\n").includes(first)) ?? null;
  return find(a.key) ?? holder ?? (a.run !== null ? find(`work:${a.run}`) : null);
}
