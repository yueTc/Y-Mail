import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { api, describeError, type InboxMessage } from "./api";
import { t } from "./i18n";
import type { InboxRow } from "./InboxPanel";

type Modifiers = Pick<MouseEvent, "ctrlKey" | "metaKey" | "shiftKey">;
export type ActivateMail = (event: Modifiers) => void;
export type MailAction = "read" | "unread" | "star" | "unstar" | "delete";
type Selection = { ids: Set<number>; anchor?: number; multiple: boolean };
const empty: Selection = { ids: new Set(), multiple: false };

function selectRange(old: Selection, order: number[], id: number, keys: Modifiers): Selection {
  const add = keys.ctrlKey || keys.metaKey;
  const ids = new Set(add ? old.ids : []);
  const start = old.anchor === undefined ? -1 : order.indexOf(old.anchor);
  if (keys.shiftKey && start >= 0) {
    const end = order.indexOf(id);
    for (let i = Math.min(start, end); i <= Math.max(start, end); i++) ids.add(order[i]);
    return { ids, anchor: old.anchor, multiple: true };
  }
  if (!keys.shiftKey && ids.has(id)) ids.delete(id);
  else ids.add(id);
  return ids.size ? { ids, anchor: id, multiple: true } : empty;
}

type DeletePlan = Map<number, boolean>;

function ConfirmMailDelete({ plan, cancel, confirm }: {
  plan: DeletePlan;
  cancel: () => void;
  confirm: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const permanent = [...plan.values()].filter(Boolean).length;
  useEffect(() => {
    const element = dialog.current!;
    if (element.showModal) element.showModal();
    else element.open = true;
    return () => element.close?.();
  }, []);
  return createPortal(
    <dialog ref={dialog} className="ai-modal mail-delete-dialog" aria-label={t("删除所选邮件")}
      onCancel={cancel}>
      <h3>{t("确定删除选中的 {0} 封邮件吗？", [plan.size])}</h3>
      {plan.size > permanent && <p>{t("{0} 封将移到「已删除」。", [plan.size - permanent])}</p>}
      {permanent > 0 && (
        <p className="error">{t("{0} 封将在服务器上彻底删除，无法恢复。", [permanent])}</p>
      )}
      <div className="form-actions">
        <button type="button" autoFocus onClick={cancel}>{t("取消")}</button>
        <button type="button" className="danger" onClick={confirm}>
          {permanent ? t("确认删除（含彻底删除）") : t("确认删除")}
        </button>
      </div>
    </dialog>, document.body,
  );
}

export function useMailSelection(
  rows: InboxRow[],
  scope: string,
  open: (message: InboxMessage) => void,
  changed: (action: MailAction, ids: Set<number>) => void,
  report: (message: string) => void,
) {
  const [selection, setSelection] = useState(empty);
  const [progress, setProgress] = useState<number>();
  const busy = progress !== undefined;
  const [plan, setPlan] = useState<DeletePlan>();
  const [failure, setFailure] = useState("");
  const current = useRef({ changed, scope, selection });
  useEffect(() => { current.current = { changed, scope, selection }; }, [changed, scope, selection]);

  // 按整个已加载列表计算范围，不能只算屏幕上的几行。会话标题不代表其中任何一封。
  const order = useMemo(() => rows.flatMap((row) => {
    if (row.kind === "thread") return [];
    return [row.kind === "search" ? row.hit.message.id : row.message.id];
  }), [rows]);
  const clear = useCallback(() => {
    setSelection(empty);
    setFailure("");
    setPlan(undefined);
  }, []);
  useEffect(clear, [scope, clear]);
  useEffect(() => {
    if (!selection.ids.size) return;
    const visible = new Set(order);
    const ids = new Set([...selection.ids].filter((id) => visible.has(id)));
    if (ids.size !== selection.ids.size) {
      setPlan(undefined);
      setSelection(ids.size ? { ...selection, ids } : empty);
    }
  }, [order, selection]);

  const single = useCallback((id: number) => {
    clear();
    setSelection({ ids: new Set([id]), anchor: id, multiple: false });
  }, [clear]);

  function activate(message: InboxMessage, event: Modifiers) {
    if (busy || plan) return;
    if (!event.ctrlKey && !event.metaKey && !event.shiftKey) {
      single(message.id);
      open(message);
      return;
    }
    setFailure("");
    setSelection((old) => selectRange(old, order, message.id, event));
  }

  useEffect(() => {
    if (!selection.multiple || busy || plan) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (event.target instanceof Element &&
          event.target.closest("input, textarea, [contenteditable], [role=dialog], [role=menu]")) return;
      clear();
    };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [selection.multiple, busy, plan, clear]);

  async function run(action: MailAction, confirmed?: DeletePlan) {
    if (busy || !selection.multiple) return;
    setProgress(0);
    report("");
    setFailure("");
    setPlan(undefined);
    try {
      if (action === "delete" && !confirmed) {
        // 先逐封预览。任意一封预览失败，都不能进入删除阶段。
        const preview: DeletePlan = new Map();
        for (const id of selection.ids) {
          preview.set(id, (await api.previewDeleteMessage(id)).permanent);
          if (current.current.selection !== selection) return;
          setProgress(preview.size);
        }
        if (current.current.scope === scope) setPlan(preview);
        return;
      }

      if (action === "delete" && (!confirmed || confirmed.size !== selection.ids.size ||
          [...selection.ids].some((id) => !confirmed.has(id)))) {
        setFailure(t("选择已变化，请重新确认删除。"));
        return;
      }

      const done = new Set<number>();
      const failed = new Set<number>();
      let pending = 0;
      let reason = "";
      // 复用单封操作，按顺序执行，避免同时向同一邮箱发起大量连接。
      for (const id of selection.ids) {
        try {
          if (action === "delete") {
            await api.deleteMessage(id, confirmed?.get(id) === true);
          } else if (action === "read" || action === "unread") {
            await api.setMessageRead(id, action === "read");
          } else {
            const result = await api.setMessageFlagged(id, action === "star");
            if (!result.synced) pending++;
          }
          done.add(id);
        } catch (error) {
          failed.add(id);
          if (!reason) reason = describeError(error);
        }
        setProgress(done.size + failed.size);
      }
      if (done.size) current.current.changed(action, done);
      const sameScope = current.current.scope === scope;
      setSelection((old) => {
        if (!old.multiple || !sameScope) return old;
        const ids = new Set([...old.ids].filter((id) => failed.has(id)));
        return ids.size ? { ids, multiple: true, anchor: ids.values().next().value } : empty;
      });
      const note = failed.size
        ? t("已处理 {0} 封，{1} 封失败。{2}", [done.size, failed.size, reason])
        : t("已处理 {0} 封邮件", [done.size]);
      const pendingNote = pending ? t("{0} 封的星标已保存在本机，等待同步。", [pending]) : "";
      if (failed.size && sameScope && current.current.selection.multiple) {
        setFailure(note);
        report(pendingNote);
      } else {
        report([note, pendingNote].filter(Boolean).join(" "));
      }
    } catch (error) {
      if (current.current.selection === selection) setFailure(t("无法检查删除方式，未删除任何邮件。{0}", [describeError(error)]));
    } finally {
      setProgress(undefined);
    }
  }

  const actions: [MailAction, string][] = [
    ["read", t("标为已读")], ["unread", t("标为未读")], ["star", t("加星标")],
    ["unstar", t("取消星标")], ["delete", t("删除")],
  ];
  function menuItems(closeMenu: () => void) {
    return actions.map(([action, label]) => (
      <button key={action} type="button" role="menuitem"
        className={action === "delete" ? "context-menu-item danger" : "context-menu-item"}
        disabled={busy || !!plan}
        onClick={() => { closeMenu(); void run(action); }}>
        {label}
      </button>
    ));
  }
  const footer = selection.multiple && (
    <div className="mail-selection" role="group" aria-label={t("批量操作")}>
      <div className="mail-selection-summary">
        <strong aria-live="polite">
          {busy ? t("正在处理 {0} 封邮件…", [`${progress}/${selection.ids.size}`]) : t("已选 {0} 封", [selection.ids.size])}
        </strong>
        <button type="button" onClick={clear} disabled={busy}>{t("取消选择")}</button>
      </div>
      {failure && <div className="error" role="alert">{failure}</div>}
      {plan && <ConfirmMailDelete plan={plan} cancel={() => setPlan(undefined)} confirm={() => void run("delete", plan)} />}
    </div>
  );
  return { ...selection, activate, single, clear, footer, menuItems, busy };
}
