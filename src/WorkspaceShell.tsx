import type { ReactNode } from "react";

export type WorkspaceMode = "inbox" | "contacts";

type WorkspaceShellProps = {
  mode: WorkspaceMode;
  inbox: ReactNode;
  contacts: ReactNode;
};

/**
 * 工作区外壳只负责保留收件箱和通讯录的挂载状态。
 * 设置不是独立页面，由收件箱内部替换右侧两栏显示。
 */
export default function WorkspaceShell({ mode, inbox, contacts }: WorkspaceShellProps) {
  return (
    <div className="workspace">
      <div className="workspace-body">
        <div className="workspace-pane" hidden={mode !== "inbox"}>
          {inbox}
        </div>
        <div className="workspace-pane" hidden={mode !== "contacts"}>
          {contacts}
        </div>
      </div>
    </div>
  );
}
