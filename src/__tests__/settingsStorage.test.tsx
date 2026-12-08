//! 设置页存储目录与通知开关回归：单目录输入、迁移确认、打开目录。

import type { ReactNode } from "react";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import SettingsWorkspace from "../SettingsWorkspace";
import App from "../App";
import { api, type AppSettings, type GitHubLoginView, type GroupResult, type InboxMessage } from "../api";
import { open } from "@tauri-apps/plugin-dialog";

vi.mock("../api", () => ({
  describeError: (error: unknown) => (error instanceof Error ? error.message : String(error)),
  api: {
    getAppSettings: vi.fn(),
    githubLoginProfile: vi.fn(),
    githubLoginStart: vi.fn(),
    githubLoginPoll: vi.fn(),
    githubLoginSignOut: vi.fn(),
    settingsSyncStatus: vi.fn(),
    saveAppSettings: vi.fn(),
    changeDataDir: vi.fn(),
    restartApp: vi.fn(),
    openDataDir: vi.fn(),
    clearAutoContacts: vi.fn(),
    autostartStatus: vi.fn(),
    getComputerName: vi.fn(),
    setAutostart: vi.fn(),
    setTraySettings: vi.fn(),
    setUpdateSettings: vi.fn(),
    setSyncPollSettings: vi.fn(),
    appVersion: vi.fn().mockResolvedValue("0.1.2"),
    checkForUpdate: vi.fn(),
    installPendingUpdate: vi.fn(),
    relaunchApp: vi.fn(),
    openExternalUrl: vi.fn(),
  },
}));

// 设置页复用了其它面板；这里只测存储分组，把它们替换成空壳。
vi.mock("../InboxPanel", () => ({
  default: ({
    githubProfile,
    onOpenSettings,
    onOpenSyncSettings,
    settingsContent,
  }: {
    githubProfile?: GitHubLoginView | null;
    onOpenSettings?: () => void;
    onOpenSyncSettings?: () => void;
    settingsContent?: ReactNode;
  }) => (
    <div>
      {settingsContent}
      <button type="button" aria-label="GitHub 账号" onClick={onOpenSyncSettings}>
        {githubProfile?.avatarDataUrl ? (
          <img src={githubProfile.avatarDataUrl} alt="GitHub 头像" />
        ) : null}
      </button>
      <button type="button" aria-label="设置" onClick={onOpenSettings} />
    </div>
  ),
}));
vi.mock("../ContactsWorkspace", () => ({ default: () => null }));
vi.mock("../FirstRunWizard", () => ({ default: () => null }));
vi.mock("../SyncPanel", () => ({ default: () => null }));
vi.mock("../AccountPanel", () => ({ default: () => null }));
vi.mock("../ProxyPanel", () => ({ default: () => null }));
vi.mock("../ReaderSettingsPanel", () => ({ default: () => null }));
vi.mock("../AppearanceSettingsPanel", () => ({ default: () => null }));
vi.mock("../AiPanel", () => ({ default: () => null }));
vi.mock("../McpPanel", () => ({ default: () => null }));

vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: vi.fn(),
}));

const SETTINGS: AppSettings = {
  dataDir: "",
  attachmentDir: "",
  notifyNewMail: true,
  notifyNewMailWhen: "unfocused",
  notifyAiEnabled: false,
  blockRemoteImagesByDefault: true,
  minimizeToTrayOnClose: true,
  startMinimizedToTray: false,
  autoCheckUpdate: false,
  updateCheckIntervalHours: 24,
  syncPollIntervalSeconds: 60,
  defaultDataDir: "C:/Users/me/AppData/Roaming/com.ymail.desktop",
  defaultAttachmentDir: "C:/Users/me/AppData/Roaming/com.ymail.desktop/downloads",
  activeDataDir: "C:/Users/me/AppData/Roaming/com.ymail.desktop",
  activeAttachmentDir: "C:/Users/me/AppData/Roaming/com.ymail.desktop/downloads",
  activeAttachmentBytes: 1_572_864,
  firstRun: false,
  classifyEnabled: false,
  classifyConfidencePercent: 75,
  classifySkipManualConfirm: false,
};

const NEW_SETTINGS: AppSettings = {
  ...SETTINGS,
  dataDir: "D:/Mail",
  defaultAttachmentDir: "D:/Mail/downloads",
};

function renderSettings() {
  return render(
    <SettingsWorkspace
      proxiesVersion={1}
      onProxiesChanged={() => {}}
    />,
  );
}

/** 点左栏分类，切到对应分组。 */
async function openCategory(name: string) {
  fireEvent.click(await screen.findByRole("button", { name }));
}

beforeEach(() => {
  window.localStorage.clear();
  vi.mocked(api.githubLoginProfile).mockResolvedValue(null);
  vi.mocked(api.settingsSyncStatus).mockResolvedValue({
    enabled: false, deviceId: null, deviceLabel: null, gistId: null, gistUrl: null,
    revision: 0, remoteRevision: 0, lastSyncAt: null, lastError: null, conflict: null,
  });
  vi.mocked(api.getAppSettings).mockResolvedValue(SETTINGS);
  vi.mocked(api.saveAppSettings).mockResolvedValue(SETTINGS);
  vi.mocked(api.changeDataDir).mockResolvedValue({
    needsConfirmation: false,
    message: "目录已切换，请选择是否清理旧文件并重启",
  });
  vi.mocked(api.restartApp).mockResolvedValue(undefined);
  vi.mocked(api.openDataDir).mockResolvedValue(undefined);
  vi.mocked(api.autostartStatus).mockResolvedValue(false);
  vi.mocked(api.getComputerName).mockResolvedValue("测试电脑");
  vi.mocked(api.setAutostart).mockResolvedValue(false);
  vi.mocked(open).mockResolvedValue("D:/Mail");
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe("设置页分类栏", () => {
  it("十个分类按拍板顺序排列，默认选中通用", async () => {
    renderSettings();

    const nav = await screen.findByRole("navigation", { name: "设置分类" });
    const labels = Array.from(nav.querySelectorAll("button")).map((button) => button.textContent);
    expect(labels).toEqual([
      "通用",
      "外观",
      "账户",
      "同步",
      "代理",
      "AI功能",
      "MCP",
      "存储",
      "通讯录",
      "关于",
    ]);
    expect(
      screen.getByRole("button", { name: "通用" }).getAttribute("aria-current"),
    ).toBe("true");
  });

  it("切换分类后右边只显示对应的内容", async () => {
    renderSettings();

    // 默认是「通用」：开机启动可见，数据目录输入框不可见。
    expect(await screen.findByRole("checkbox", { name: /开机自启动/ })).toBeTruthy();
    expect(screen.queryByRole("textbox")).toBeNull();

    await openCategory("存储");
    expect(await screen.findByRole("textbox")).toBeTruthy();
    expect(screen.queryByRole("checkbox", { name: /开机自启动/ })).toBeNull();
  });

  it("分类栏拖动条能用方向键调宽、双击复位，并把宽度记住", async () => {
    renderSettings();
    const resizer = await screen.findByRole("separator", { name: "设置分类栏宽度" });
    expect(resizer.getAttribute("aria-valuenow")).toBe("200");

    // 方向键往右一下：宽一档，并立刻写进本地存储。
    fireEvent.keyDown(resizer, { key: "ArrowRight" });
    expect(resizer.getAttribute("aria-valuenow")).toBe("216");
    expect(window.localStorage.getItem("ymail.settings-nav-width.v1")).toBe("216");

    // 双击回到默认 200，也要落盘。
    fireEvent.doubleClick(resizer);
    expect(resizer.getAttribute("aria-valuenow")).toBe("200");
    expect(window.localStorage.getItem("ymail.settings-nav-width.v1")).toBe("200");
  });
});

describe("设置页通用分组", () => {
  it("拦截远程图片默认打开，点一下立即保存", async () => {
    renderSettings();

    const box = (await screen.findByRole("checkbox", {
      name: /拦截远程图片/,
    })) as HTMLInputElement;
    expect(box.checked).toBe(true);
    expect(screen.queryByRole("button", { name: "保存设置" })).toBeNull();

    fireEvent.click(box);

    await waitFor(() =>
      expect(api.saveAppSettings).toHaveBeenCalledWith({
        dataDir: "",
        attachmentDir: "",
        notifyNewMail: true,
        notifyNewMailWhen: "unfocused",
        notifyAiEnabled: false,
        blockRemoteImagesByDefault: false,
      }),
    );
  });

  it("拦截远程图片后面有感叹号提示，悬停能看到说明", async () => {
    renderSettings();

    const help = await screen.findByRole("img", { name: "远程图片说明" });
    expect(help.tagName.toLowerCase()).toBe("svg");
    expect(help.textContent).toBe(
      "远程图片默认拦截。被记住的发件人会直接显示图片，要恢复拦截就在「设置 > 通用」里移除。",
    );
  });

  it("邮件系统通知默认打开，点一下立即保存", async () => {
    renderSettings();

    const box = (await screen.findByRole("checkbox", {
      name: /启用邮件系统通知/,
    })) as HTMLInputElement;
    expect(box.checked).toBe(true);

    fireEvent.click(box);

    await waitFor(() =>
      expect(api.saveAppSettings).toHaveBeenCalledWith({
        dataDir: "",
        attachmentDir: "",
        notifyNewMail: false,
        notifyNewMailWhen: "unfocused",
        notifyAiEnabled: false,
        blockRemoteImagesByDefault: true,
      }),
    );
  });

  it("通知时机默认不聚焦，三个选项齐全，切换后立即保存", async () => {
    const backgroundSettings: AppSettings = {
      ...SETTINGS,
      notifyNewMailWhen: "background",
    };
    vi.mocked(api.saveAppSettings).mockResolvedValue(backgroundSettings);
    renderSettings();

    const select = (await screen.findByRole("combobox", {
      name: "通知时机",
    })) as HTMLSelectElement;
    expect(select.value).toBe("unfocused");
    expect(Array.from(select.options).map((option) => option.textContent)).toEqual([
      "不聚焦时通知",
      "任何时刻都通知",
      "仅在后台通知",
    ]);

    fireEvent.change(select, { target: { value: "background" } });

    await waitFor(() =>
      expect(api.saveAppSettings).toHaveBeenCalledWith({
        dataDir: "",
        attachmentDir: "",
        notifyNewMail: true,
        notifyAiEnabled: false,
        notifyNewMailWhen: "background",
        blockRemoteImagesByDefault: true,
      }),
    );
    await waitFor(() => expect(select.value).toBe("background"));
  });

  it("通知开关关闭时，通知时机下拉置灰但保留选择", async () => {
    const disabledSettings: AppSettings = {
      ...SETTINGS,
      notifyNewMail: false,
      notifyNewMailWhen: "background",
    };
    vi.mocked(api.getAppSettings).mockResolvedValue(disabledSettings);
    renderSettings();

    const box = (await screen.findByRole("checkbox", {
      name: /启用邮件系统通知/,
    })) as HTMLInputElement;
    const select = (await screen.findByRole("combobox", {
      name: "通知时机",
    })) as HTMLSelectElement;

    expect(box.checked).toBe(false);
    expect(select.disabled).toBe(true);
    expect(select.value).toBe("background");
  });
});
describe("设置页存储目录", () => {
  it("只显示一个可编辑目录输入框，并只读展示当前生效目录", async () => {
    renderSettings();
    await openCategory("存储");

    const inputs = await screen.findAllByRole("textbox");
    expect(inputs).toHaveLength(1);
    expect((inputs[0] as HTMLInputElement).value).toBe("");
    expect(screen.getByText(SETTINGS.activeDataDir)).toBeTruthy();
    expect(screen.getByText(SETTINGS.activeAttachmentDir)).toBeTruthy();
    expect(screen.getByText("当前生效的附件下载目录")).toBeTruthy();
    expect(screen.getByText("占用 1.5 MB")).toBeTruthy();
  });

  it("统计附件目录失败时显示暂无法统计，不阻塞设置页", async () => {
    vi.mocked(api.getAppSettings).mockResolvedValue({
      ...SETTINGS,
      activeAttachmentBytes: null,
    });
    renderSettings();
    await openCategory("存储");

    expect(await screen.findByText("占用 暂无法统计")).toBeTruthy();
    expect(screen.getByRole("button", { name: "保存设置" })).toBeTruthy();
  });

  it("保存时带上通知与远程图片开关，不提交单独附件目录", async () => {
    renderSettings();
    await openCategory("存储");

    fireEvent.click(await screen.findByRole("button", { name: "保存设置" }));

    await waitFor(() =>
      expect(api.saveAppSettings).toHaveBeenCalledWith({
        dataDir: "",
        attachmentDir: "",
        notifyNewMail: true,
        notifyNewMailWhen: "unfocused",
        notifyAiEnabled: false,
        blockRemoteImagesByDefault: true,
      }),
    );
    expect(await screen.findByText("设置已保存。")).toBeTruthy();
  });

  it("目标已有数据时先确认，再提交 confirmed=true 并提示重启", async () => {
    vi.mocked(api.getAppSettings)
      .mockResolvedValueOnce(SETTINGS)
      .mockResolvedValueOnce(NEW_SETTINGS);
    vi.mocked(api.changeDataDir)
      .mockResolvedValueOnce({ needsConfirmation: true, message: "目标目录已有数据" })
      .mockResolvedValueOnce({
        needsConfirmation: false,
        message: "目录已切换，请选择是否清理旧文件并重启",
      });
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);

    renderSettings();
    await openCategory("存储");
    const input = (await screen.findAllByRole("textbox"))[0] as HTMLInputElement;
    fireEvent.change(input, { target: { value: "D:/Mail" } });
    fireEvent.click(screen.getByRole("button", { name: "更改目录" }));

    await waitFor(() => expect(confirm).toHaveBeenCalled());
    await waitFor(() =>
      expect(api.changeDataDir).toHaveBeenNthCalledWith(1, "D:/Mail", false),
    );
    await waitFor(() =>
      expect(api.changeDataDir).toHaveBeenNthCalledWith(2, "D:/Mail", true),
    );
    expect(await screen.findByText("数据目录已经切换")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /清理并重启/ }));
    await waitFor(() => expect(api.restartApp).toHaveBeenCalledWith(true));
  });

  it("迁移失败时显示可读错误，不假装成功", async () => {
    vi.mocked(api.changeDataDir).mockRejectedValue(new Error("目标盘空间不够"));
    renderSettings();
    await openCategory("存储");

    const input = (await screen.findAllByRole("textbox"))[0] as HTMLInputElement;
    fireEvent.change(input, { target: { value: "D:/Mail" } });
    fireEvent.click(screen.getByRole("button", { name: "更改目录" }));

    expect(await screen.findByText(/目录切换失败：目标盘空间不够/)).toBeTruthy();
    expect(screen.queryByText("数据目录已经切换")).toBeNull();
  });

  it("打开目录只调用后端当前生效目录命令", async () => {
    renderSettings();
    await openCategory("存储");

    fireEvent.click(await screen.findByRole("button", { name: "打开目录" }));

    await waitFor(() => expect(api.openDataDir).toHaveBeenCalledTimes(1));
    expect(await screen.findByText("已打开当前数据目录。")).toBeTruthy();
  });
});

describe("设置页通讯录分组", () => {
  it("清空自动收集要先确认，确认后把删掉的条数说出来", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    vi.mocked(api.clearAutoContacts).mockResolvedValue(7);
    renderSettings();
    await openCategory("通讯录");

    fireEvent.click(screen.getByRole("button", { name: "清空自动收集的联系人" }));

    await waitFor(() => expect(api.clearAutoContacts).toHaveBeenCalledTimes(1));
    expect(confirm).toHaveBeenCalled();
    expect(await screen.findByText("已清掉 7 条自动收集的联系人")).toBeTruthy();
    confirm.mockRestore();
  });

  it("点取消就什么都不做", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    renderSettings();
    await openCategory("通讯录");

    fireEvent.click(screen.getByRole("button", { name: "清空自动收集的联系人" }));

    expect(api.clearAutoContacts).not.toHaveBeenCalled();
    confirm.mockRestore();
  });
});

describe("收件箱消息的标签组结果", () => {
  it("一封邮件按组顺序带出每组结果", () => {
    const groupResults: GroupResult[] = [
      {
        groupId: 2,
        groupName: "重要程度",
        kind: "score",
        labelId: null,
        labelName: null,
        labelColor: null,
        scoreMin: 1,
        scoreMax: 5,
        scoreValue: 87,
      },
      {
        groupId: 1,
        groupName: "内容分类",
        kind: "choice",
        labelId: 5,
        labelName: "账单",
        labelColor: "orange",
        scoreMin: null,
        scoreMax: null,
        scoreValue: null,
      },
    ];
    const message: InboxMessage = {
      id: 1,
      accountId: 1,
      folderId: 1,
      uid: 10,
      threadKey: "t1",
      subject: "账单",
      fromName: "张三",
      fromAddr: "z@example.com",
      dateUtc: "2026-10-11T00:00:00Z",
      size: 100,
      hasAttachments: false,
      isRead: false,
      isFlagged: false,
      snippet: "",
      accountEmail: "a@example.com",
      accountName: "测试账号",
      accountColor: "#3366ff",
      folderPath: "INBOX",
      groupResults,
    };

    expect(message.groupResults.map((result) => result.groupId)).toEqual([2, 1]);
    expect(message.groupResults[0].scoreValue).toBe(87);
    expect(message.groupResults[1].labelName).toBe("账单");
    expect(message.groupResults[1].kind).toBe("choice");
  });
});

describe("邮箱栏底部账号与设置入口", () => {
  it("账号打开同步，设置打开设置页，登录和退出后头像跟随变化", async () => {
    const profile = {
      login: "octocat", name: "八爪猫", scope: "sync" as const,
      avatarDataUrl: "data:image/png;base64,iVBORw0KGgo=",
    };
    vi.mocked(api.githubLoginStart).mockResolvedValue({
      loginId: "test-login", userCode: "TEST-1234",
      verificationUri: "https://github.com/login/device", expiresIn: 900, interval: 5,
    });
    vi.mocked(api.githubLoginPoll).mockImplementation(async () => {
      vi.mocked(api.githubLoginProfile).mockResolvedValue(profile);
      return { status: "authorized", ...profile };
    });
    vi.mocked(api.githubLoginSignOut).mockImplementation(async () => {
      vi.mocked(api.githubLoginProfile).mockResolvedValue(null);
    });
    render(<App />);

    const account = await screen.findByRole("button", { name: "GitHub 账号" });
    expect(within(account).queryByRole("img")).toBeNull();
    fireEvent.click(account);
    expect(await screen.findByRole("button", { name: "用 GitHub 登录" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "同步" }).getAttribute("aria-current")).toBe("true");
    expect(screen.queryByRole("button", { name: "设置同步" })).toBeNull();

    await openCategory("存储");
    const dataDir = await screen.findByRole("textbox");
    fireEvent.change(dataDir, { target: { value: "D:/未保存目录" } });
    fireEvent.click(screen.getByRole("button", { name: "设置" }));
    fireEvent.click(account);
    expect(screen.getByRole("button", { name: "同步" }).getAttribute("aria-current")).toBe("true");

    fireEvent.click(screen.getByRole("button", { name: "用 GitHub 登录" }));
    fireEvent.click(screen.getByRole("button", { name: "设置" }));
    await waitFor(() =>
      expect(within(account).getByRole("img").getAttribute("src")).toBe(profile.avatarDataUrl),
    );

    fireEvent.click(account);
    fireEvent.click(await screen.findByRole("button", { name: "退出登录" }));
    await waitFor(() => expect(within(account).queryByRole("img")).toBeNull());
    expect(await screen.findByRole("button", { name: "用 GitHub 登录" })).toBeTruthy();

    await openCategory("存储");
    expect((screen.getByRole("textbox") as HTMLInputElement).value).toBe("D:/未保存目录");
    fireEvent.click(screen.getByRole("button", { name: "设置" }));
    fireEvent.click(screen.getByRole("button", { name: "设置" }));
    expect(screen.getByRole("button", { name: "存储" }).getAttribute("aria-current")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "设置" }));
    fireEvent.click(account);
    expect(screen.getByRole("button", { name: "同步" }).getAttribute("aria-current")).toBe("true");
  });
});
