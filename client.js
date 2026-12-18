/**
 * Client half of `dsh-muse-media`: the composer pill and the settings card.
 *
 * Two surfaces, one data source. Both read the Host's own routes rather than
 * holding state of their own, because the Host is the only place that knows
 * which account is selected, whether a page is busy, and what the last read
 * actually returned:
 *
 *   GET  /plugins/dsh-muse-media/accounts          the pill and the card
 *   POST /plugins/dsh-muse-media/accounts/action   account operations
 *
 * The pill does **not** read `/plugins/dsh-muse-media/quota`. A8 makes that
 * route strictly loopback, and a Host bound to a LAN address would answer 403
 * there while the card kept working — a split no user could diagnose. The
 * account snapshot carries the same numbers plus the account the running task is
 * using (A4), so one read serves both surfaces.
 *
 * Styling uses only `--dsw-alias-*` tokens, so light/dark and theme changes come
 * from the host. Controls are hand-written rather than imported: a Harness
 * Client package cannot be required from a plugin, so the markup, focus ring
 * and disabled behaviour are reproduced here under this plugin's own class
 * prefix.
 *
 * Text is localized from a dictionary embedded in this file, read against the
 * live `locale` service snapshot. The plugin's `locale/*.json` files serve the
 * Plugin Manager's title and description, which is a different contract with a
 * different lifetime.
 */

window.__ModuleLoader__.load({
  id: "dsh-muse-media",
  factory(require) {
    const React = require("react");
    const h = React.createElement;
    const { useCallback, useEffect, useState } = React;

    const ACCOUNTS_PATH = "/plugins/dsh-muse-media/accounts";
    const ACTION_PATH = "/plugins/dsh-muse-media/accounts/action";

    /**
     * The one string that identifies this plugin's settings entry.
     *
     * Used four times — the section registration, the nav icon's cell key, the
     * sidebar page and the plugin-page card — and the icon slot is matched against
     * it by the shell, so it lives here rather than being repeated as a literal.
     */
    const SECTION_ID = "dsh-muse-media";

    /**
     * The settings-nav glyph.
     *
     * Inherits `currentColor`, so it follows the row's active/idle tint without any
     * colour of its own. `size` comes from the shell and is honoured so the mark
     * lines up with the shipped icons.
     */
    function MuseNavIcon({ size = 16 }) {
      return h(
        "svg",
        {
          viewBox: "0 0 24 24",
          width: size,
          height: size,
          fill: "none",
          "aria-hidden": "true",
          focusable: "false",
          style: { display: "block" },
        },
        h("path", {
          d: "M3 14.4C3 8.9 6.8 4 12 4c4.5 0 7.4 3.3 8 7.8.3 2 .7 3.4 1.5 4.5.4.6.1 1.3-.6 1.5-1.2.3-2.4.1-3.5-.4-1.5 1.6-3.7 2.5-6.4 2.5-4.7 0-8-1.9-8-5.5Z",
          stroke: "currentColor",
          strokeWidth: 1.8,
          strokeLinejoin: "round",
        }),
        h("circle", { cx: 8.1, cy: 12.7, r: 1.2, fill: "currentColor" }),
        h("circle", { cx: 13.4, cy: 12.1, r: 1.2, fill: "currentColor" }),
      );
    }

    /** Pill refresh cadence; the Host caches its own reads for 60 s. */
    const PILL_INTERVAL_MS = 45_000;
    const SETTINGS_INTERVAL_MS = 15_000;

    /** How many `verify` polls to spend watching one sign-in window. */
    const LOGIN_WATCH_TRIES = 40;
    const LOGIN_WATCH_INTERVAL_MS = 3_000;

    /* ---------------- copy ---------------- */

    const ZH = {
      "settings.manage": "管理账号",
      "settings.signInForQuota": "登录后可读取额度",
      "settings.duration": "耗时",
      "settings.weeklyReadings": "生成前后周额度已用",
      "settings.recordDetails": "生成详情",
      "settings.closeDetails": "收起管理",
      "settings.availability": "暂不可用",
      "settings.generationSettings": "生成与显示",
      "settings.execution": "浏览器与账号",
      "settings.timings": "刷新与等待时间",
      "settings.retryAccounts": "每项任务最多尝试的账号数",
      "settings.retryHint": "仅在确认登录失效时切换账号。",
      "settings.accountCount": "已添加 {count} 个账号",
      "settings.image": "图片",
      "settings.video": "视频",
      "settings.all": "全部",
      "settings.allAccounts": "全部账号",
      "settings.filterByAccount": "按账号筛选",
      "settings.delivered": "已交付",
      "settings.unsaved": "本地保存失败",
      "settings.quotaHigh": "接近用完",
      "settings.quotaFull": "已用完",
      "settings.preview": "预览",
      "settings.hidePreview": "收起预览",
      "settings.zeroFilter": "没有这类生成记录。",
      "settings.refs": "参考素材",
      "settings.scope": "周额度",
      "settings.pendingChanges": "有未保存的更改",
      "settings.emptyAccount": "添加 Muse 账号后，打开登录窗口完成首次登录。",
      "settings.regionHint": "Muse 已在中国香港上线。中国大陆用户请先在普通浏览器打开 muse.ai，分别试用生图和视频。若只有登录窗口空白，请在该窗口打开同一网址。各项权限以网页提示为准。",
      "settings.mediaMissing": "媒体文件不可用",
      "settings.fileMissing": "本地文件缺失",
      "settings.locateFile": "打开文件所在位置",
      "settings.filePath": "本地文件",
      "settings.saveImage": "下载图片",
      "settings.saveVideo": "下载视频",
      "settings.savePreview": "下载预览图",
      "settings.sourceChat": "打开 Muse 原对话",
      "settings.updated": "额度更新",
      "settings.historyCount": "最近 {count} 条",
      "pill.label": "Muse",
      "pill.used": "周额度已用 {pct}%",
      "pill.unknown": "周额度待刷新",
      "pill.busy": "处理中",
      "pill.failed": "额度读取失败",
      "pill.previous": "上次已用 {pct}%",
      "pill.plan": "套餐",
      "pill.reset": "重置日期",
      "pill.resetRecorded": "上次记录的重置日期",
      "pill.updated": "最近更新",
      "pill.accountViewing": "查看账号",
      "pill.accountRunning": "本次操作账号",
      "pill.realAccount": "Muse 账号",
      "pill.extra": "额外额度",
      "pill.usedShort": "已用 {pct}%",
      "pill.activity": "当前操作",
      "pill.error": "读取提示",

      "settings.title": "Muse 账号",
      "settings.version": "v{version}",
      /**
       * The sidebar entry, kept separate from the page heading.
       *
       * One key used to serve both, which forced the sidebar to name the page's
       * *content* ("Muse accounts"). A sidebar is a list of places, not of
       * headings: the neighbouring entries are `Trae` and `WorkBuddy`, so a bare
       * product name is what belongs here — and this page is not only accounts
       * (quota, browser control and the conversation test live there too).
       */
      "settings.nav": "Muse",
      "settings.intro":
        "每个账号有自己的浏览器数据目录。首次登录会打开一个可见窗口，你在窗口里登录一次即可；凭据由浏览器保存，插件不读取。",
      "settings.addAccount": "新增账号",
      "settings.accountsTitle": "账号",
      "settings.disk": "本地存储",
      "settings.history": "最近生成",
      "settings.paneAccounts": "账号",
      "settings.paneHistory": "生成记录",
      "settings.paneAdvanced": "设置",
      "settings.historyEmpty": "还没有生成记录。",
      "settings.showAll": "显示全部",
      "settings.stateUnknown": "结果未知",
      "settings.followUp": "待处理",
      "settings.reviewTask": "去 Muse 核对",
      "settings.recoverTask": "找回成品",
      "settings.rescan": "补取本轮图片",
      "settings.rescanned": "已保存 {count} 张，本次新增 {added} 张",
      "settings.partial": "部分待补取",
      "settings.previewOnly": "仅预览",
      "settings.legacyRecovery": "旧记录缺少消息编号。点击找回时，会在原账号核对生成时的对话和完整提示词。",
      "settings.attachFile": "关联本地文件",
      "settings.closeTask": "结束跟进",
      "settings.confirmClose": "确认结束跟进",
      "settings.closedTask": "已结束跟进",
      "settings.fromLocal": "手动关联",
      "settings.fromMuse": "已从 Muse 找回",
      "settings.readingTask": "正在读取原对话…",
      "settings.noAnchor": "这条记录无法自动找回，可关联已下载的成品。",
      "settings.stateFailed": "未完成",
      "settings.stateUnsaved": "已生成，本地保存失败；请到该账号的 Muse 会话取回",
      "settings.save": "保存",
      "settings.saved": "已保存",
      "settings.discard": "放弃",
      "settings.fieldHeadless": "生成时不显示窗口",
      "settings.fieldHeadlessHint": "关掉会弹出浏览器窗口，只在首次登录时才有必要。",
      "settings.openBrowser": "打开浏览器",
      "settings.opening": "正在打开…",
      "settings.openMediaDir": "打开媒体文件夹",
      "settings.fieldPill": "在输入框显示额度",
      "settings.fieldPillHint": "在对话输入框旁边显示本周已用百分比。",
      "settings.fieldAutoSubmitRandomName": "自动填写并提交随机姓名",
      "settings.fieldAutoSubmitRandomNameHint": "当 Muse 要求补全空白姓和名时，插件会在本机随机生成姓名并直接提交到当前 Muse 账号。关闭后由你手动填写，已提交的姓名不会撤销。",
      "settings.fieldIdle": "空闲回收（秒）",
      "settings.fieldIdleHint": "浏览器闲置这么久后关闭；0 表示不自动关闭。",
      "settings.fieldConcurrent": "同时运行的浏览器上限",
      "settings.fieldConcurrentHint": "每个无头浏览器约占 1 GB；0 表示不限制。",
      "settings.fieldRefresh": "额度刷新间隔（秒）",
      "settings.fieldRefreshHint": "0 关闭后台刷新；生成结束时总会刷新一次。",
      "settings.fieldImageTimeout": "生图超时（秒）",
      "settings.fieldVideoTimeout": "生视频超时（秒）",
      "settings.diagnostics": "诊断",
      "settings.diagState": "状态目录",
      "settings.diagTasks": "任务记录",
      "settings.diagMedia": "媒体文件",
      "settings.diagBrowsers": "运行中的浏览器",
      "settings.diagChrome": "浏览器来源",
      "settings.diagChromeAuto": "自动探测",
      "settings.diagChromeConfig": "配置指定",
      "settings.diskProfiles": "浏览器数据",
      "settings.diskMedia": "已下载媒体",
      "settings.clearMedia": "清空已下载媒体",
      "settings.less": "收起",
      "settings.quotaUsedShort": "本周已用",
      "settings.quotaNeverShort": "未读取",
      "settings.quotaNeverHint": "点「读取额度」",
      "settings.quotaNeverAction": "尚未读取",
      "settings.clearMediaHint": "清空后旧对话里的播放链接会失效",
      "settings.clearMediaConfirm": "确认清空？不可恢复",
      "settings.clearMediaDone": "已清空 {removed} 项，释放 {size}。旧对话里的播放链接现在会失效。",
      "settings.clearMediaFailed": "清空未完成：删除 {removed} 项，{failed} 项失败（{error}）。",
      "settings.cancel": "取消",
      "settings.addPending": "新增中…",
      "settings.addHint": "标签（可留空，自动命名）",
      "settings.label": "标签",
      "settings.login": "打开登录窗口",
      "settings.loginPending": "等待登录…",
      "settings.loginClosed": "登录窗口已关闭。需要时再点「打开登录窗口」。",
      "settings.verify": "验证登录",
      "settings.verifyPending": "正在验证…",
      "settings.test": "测试连通性",
      "settings.testPending": "测试中…",
      "settings.select": "同条件时优先",
      "settings.selected": "优先",
      "settings.selectedHint": "同条件下优先使用；实际仍会先选周额度最早重置的账号",
      "settings.remove": "删除",
      "settings.removeConfirm": "删除会连同该账号的浏览器数据目录一起清除，之后需要重新登录。确定删除 {label}？",
      "settings.refreshQuota": "读取额度",
      "settings.refreshShort": "刷新",
      "settings.quit": "关闭浏览器",
      "settings.empty": "还没有账号。先新增一个，再打开登录窗口完成登录。",
      "settings.noBrowser": "找不到可用的浏览器",
      "settings.noBrowserFix": "这个插件驱动你机器上已有的 Chrome 或 Edge，不自己带浏览器。请安装 Chrome，或在插件配置里用 chromePath 指定浏览器可执行文件的路径。",
      "settings.step1": "点「新增账号」建立一个账号（标签可留空，会自动命名）。",
      "settings.step2": "在账号那一行点「打开登录窗口」，会弹出一个独立的浏览器窗口。",
      "settings.step3": "在那个窗口里用你的 Muse 账号登录。插件不读取凭据，由浏览器自己保存。",
      "settings.step4": "登录完成后点「验证登录」（或等设置卡自动检测）。状态变成「可用」就能生成了。",
      "settings.busy": "页面正被一个生成任务占用，请等它结束。",
      "settings.running": "浏览器已开",
      "settings.status.new": "未登录",
      "settings.status.needs-login": "需要重新登录",
      "settings.status.ready": "可用",
      "settings.status.disabled": "已停用",
      "settings.probe.never": "尚未测试",
      "settings.probe.ok": "对话连通",
      "settings.probe.format": "对话连通（格式不符）",
      "settings.probe.failed": "测试失败",
      "settings.probe.timeout": "测试超时",
      "settings.quotaUsed": "本周已用",
      "settings.quotaNever": "尚未读取",
      "settings.quotaPlan": "计划",
      "settings.quotaReset": "重置",
      "settings.quotaResetPassed": "已过重置时间，待刷新",
      "settings.quotaResetRecorded": "上次记录的重置日期",
      "settings.quotaResetPending": "待刷新",
      "settings.quotaResetMaybePassed": "可能已过重置日期，待刷新",
      "settings.quotaUpdated": "更新于",
      "settings.quotaStale": "上次成功值",
      "settings.lastUsed": "最近使用",
      "settings.never": "从未",
      "settings.browser": "浏览器",
      "settings.profiles": "账号目录",
      "settings.readFailed": "读取账号状态失败：",
      "settings.seconds": "秒",
      "settings.unsent": "需要人工确认的任务",
      "settings.actionFailed": "操作失败。",
      "settings.identityUnknown": "真实账号待读取",
      "settings.identityUnknownHint": "从该账号的 Meta 账户中心读取真实登录邮箱（不会消耗额度）",
      "settings.readIdentity": "读取账号",
      "settings.refreshIdentity": "重新读取账号",
      "settings.readingIdentity": "正在读取真实账号…",
      "settings.lastSignedIn": "上次登录：{account}",
      "settings.lastObserved": "待核实（上次：{account}）",
      "settings.reverifyIdentity": "核实",
      "settings.duplicateAccount": "与 {labels} 相同账号",
      "settings.duplicateAccountHint": "这两个浏览器目录登录了同一个 Muse 账号，会共用同一份周额度",
      "settings.hideIdentity": "隐藏真实账号",
      "settings.showIdentity": "显示真实账号",
      "settings.privacyToggleHint": "仅在本机界面打码显示真实账号（卡片、Tooltip、下拉框、搜索与历史记录），开关保存在浏览器 localStorage；不改变磁盘数据，不读取或保存密码、Cookie、Token。",
      "settings.rename": "重命名",
      "settings.renamePlaceholder": "输入账号名称（如：主力号）",
    };

    const EN = {
      "settings.manage": "Manage account",
      "settings.signInForQuota": "Sign in to read usage",
      "settings.duration": "Duration",
      "settings.weeklyReadings": "Weekly usage before → after",
      "settings.recordDetails": "Generation details",
      "settings.closeDetails": "Close controls",
      "settings.availability": "Unavailable",
      "settings.generationSettings": "Generation & display",
      "settings.execution": "Browser & accounts",
      "settings.timings": "Refresh & timeouts",
      "settings.retryAccounts": "Account attempts per task",
      "settings.retryHint": "Switches accounts only after a confirmed sign-out.",
      "settings.accountCount": "{count} accounts added",
      "settings.image": "Image",
      "settings.video": "Video",
      "settings.all": "All",
      "settings.allAccounts": "All accounts",
      "settings.filterByAccount": "Filter by account",
      "settings.delivered": "Delivered",
      "settings.unsaved": "Local save failed",
      "settings.quotaHigh": "Nearly used up",
      "settings.quotaFull": "Fully used",
      "settings.preview": "Preview",
      "settings.hidePreview": "Hide preview",
      "settings.zeroFilter": "No generations of this type.",
      "settings.refs": "References",
      "settings.scope": "Weekly allowance",
      "settings.pendingChanges": "Unsaved changes",
      "settings.emptyAccount": "Add a Muse account, then open its browser to sign in.",
      "settings.regionHint": "Muse is available in Hong Kong. In mainland China, try images and video separately at muse.ai in your usual browser. If only the sign-in window is blank, open the same address there. Access depends on your Muse account.",
      "settings.mediaMissing": "Media unavailable",
      "settings.fileMissing": "Local file missing",
      "settings.locateFile": "Show in folder",
      "settings.filePath": "Local file",
      "settings.saveImage": "Download image",
      "settings.saveVideo": "Download video",
      "settings.savePreview": "Download preview",
      "settings.sourceChat": "Open Muse conversation",
      "settings.updated": "Usage updated",
      "settings.historyCount": "{count} recent tasks",
      "pill.label": "Muse",
      "pill.used": "{pct}% weekly used",
      "pill.unknown": "Awaiting quota",
      "pill.busy": "In progress",
      "pill.failed": "Quota unavailable",
      "pill.previous": "Last reading: {pct}% used",
      "pill.plan": "Plan",
      "pill.reset": "Resets",
      "pill.resetRecorded": "Last recorded reset",
      "pill.updated": "Updated",
      "pill.accountViewing": "Viewing account",
      "pill.accountRunning": "Account in use",
      "pill.realAccount": "Muse account",
      "pill.extra": "Extra allowance",
      "pill.usedShort": "{pct}% used",
      "pill.activity": "Activity",
      "pill.error": "Read error",

      "settings.title": "Muse accounts",
      "settings.version": "v{version}",
      "settings.nav": "Muse",
      "settings.intro":
        "Each account keeps its own browser data directory. The first sign-in opens a visible window; you sign in once there. The browser holds the credential and the plugin never reads it.",
      "settings.addAccount": "Add account",
      "settings.accountsTitle": "Accounts",
      "settings.disk": "Local storage",
      "settings.history": "Recent generations",
      "settings.paneAccounts": "Accounts",
      "settings.paneHistory": "History",
      "settings.paneAdvanced": "Settings",
      "settings.historyEmpty": "Nothing generated yet.",
      "settings.showAll": "Show all",
      "settings.stateUnknown": "unknown",
      "settings.followUp": "Needs attention",
      "settings.reviewTask": "Open in Muse",
      "settings.recoverTask": "Recover output",
      "settings.rescan": "Check for more images",
      "settings.rescanned": "{count} saved, {added} new",
      "settings.partial": "Incomplete",
      "settings.previewOnly": "Preview only",
      "settings.legacyRecovery": "This older record has no message ID. Recovery checks the original account’s conversation and full prompt.",
      "settings.attachFile": "Link local file",
      "settings.closeTask": "End follow-up",
      "settings.confirmClose": "Confirm end of follow-up",
      "settings.closedTask": "Follow-up closed",
      "settings.fromLocal": "Linked manually",
      "settings.fromMuse": "Recovered from Muse",
      "settings.readingTask": "Reading original chat…",
      "settings.noAnchor": "Automatic recovery is unavailable. You can link the downloaded output.",
      "settings.stateFailed": "did not finish",
      "settings.stateUnsaved": "Generated, local save failed. Retrieve it from this account’s Muse chat.",
      "settings.save": "Save",
      "settings.saved": "Saved",
      "settings.discard": "Discard",
      "settings.fieldHeadless": "Run generations headless",
      "settings.fieldHeadlessHint": "Turning this off opens a browser window for every generation.",
      "settings.openBrowser": "Open browser",
      "settings.opening": "Opening…",
      "settings.openMediaDir": "Open the media folder",
      "settings.fieldPill": "Show usage beside the composer",
      "settings.fieldPillHint": "Display the weekly percentage next to the message box.",
      "settings.fieldAutoSubmitRandomName": "Auto-fill and submit random name",
      "settings.fieldAutoSubmitRandomNameHint": "When Muse asks to complete blank first and last name fields, the plugin generates a random name locally and submits it directly to the current Muse account. Turning this off lets you fill it manually; previously submitted names are not reverted.",
      "settings.fieldIdle": "Reap an idle browser after (s)",
      "settings.fieldIdleHint": "0 keeps browsers open until DSH exits.",
      "settings.fieldConcurrent": "Live browser ceiling",
      "settings.fieldConcurrentHint": "One headless browser costs about 1 GB; 0 means no ceiling.",
      "settings.fieldRefresh": "Usage refresh interval (s)",
      "settings.fieldRefreshHint": "0 disables background refresh; a delivery still refreshes once.",
      "settings.fieldImageTimeout": "Image timeout (s)",
      "settings.fieldVideoTimeout": "Video timeout (s)",
      "settings.diagnostics": "Diagnostics",
      "settings.diagState": "State directory",
      "settings.diagTasks": "Task records",
      "settings.diagMedia": "Media files",
      "settings.diagBrowsers": "Browsers running",
      "settings.diagChrome": "Browser source",
      "settings.diagChromeAuto": "auto-detected",
      "settings.diagChromeConfig": "from config",
      "settings.diskProfiles": "browser data",
      "settings.diskMedia": "downloaded media",
      "settings.clearMedia": "Clear downloaded media",
      "settings.less": "Less",
      "settings.quotaUsedShort": "used this week",
      "settings.quotaNeverShort": "no reading",
      "settings.quotaNeverHint": "press Refresh",
      "settings.quotaNeverAction": "not read yet",
      "settings.clearMediaHint": "Old conversation links stop working afterwards",
      "settings.clearMediaConfirm": "Clear? This cannot be undone",
      "settings.clearMediaDone": "Cleared {removed} items, freed {size}. Old conversation links no longer work.",
      "settings.clearMediaFailed": "Clear incomplete: removed {removed}, {failed} failed ({error}).",
      "settings.cancel": "Cancel",
      "settings.addPending": "Adding…",
      "settings.addHint": "label (optional; auto-named when empty)",
      "settings.label": "Label",
      "settings.login": "Open sign-in window",
      "settings.loginPending": "Waiting for sign-in...",
      "settings.loginClosed": "The sign-in window was closed. Open it again when you are ready.",
      "settings.verify": "Verify sign-in",
      "settings.verifyPending": "Verifying...",
      "settings.test": "Test connection",
      "settings.testPending": "Testing...",
      "settings.select": "Prefer when tied",
      "settings.selected": "Preferred",
      "settings.selectedHint": "Ties go to this account; the soonest-expiring weekly allowance still ranks first",
      "settings.remove": "Remove",
      "settings.removeConfirm":
        "Removing also deletes this account's browser data directory, so you will sign in again. Remove {label}?",
      "settings.refreshQuota": "Read usage",
      "settings.refreshShort": "Refresh",
      "settings.quit": "Close browser",
      "settings.empty": "No accounts yet. Add one, then open its sign-in window.",
      "settings.noBrowser": "No usable browser found",
      "settings.noBrowserFix": "This plugin drives the Chrome or Edge already on your machine; it does not ship a browser. Install Chrome, or point chromePath at a browser executable in the plugin configuration.",
      "settings.step1": "Press \"Add account\" to create one. The label is optional; it is named for you.",
      "settings.step2": "On that account row press \"Open sign-in window\" to get a separate browser window.",
      "settings.step3": "Sign in to Muse in that window. The plugin never reads the credential; the browser keeps it.",
      "settings.step4": "Then press \"Verify sign-in\" (or wait for the card to detect it). Once the status reads usable, generation works.",
      "settings.busy": "A generation task is using the page. Wait for it to finish.",
      "settings.running": "Browser open",
      "settings.status.new": "Not signed in",
      "settings.status.needs-login": "Sign-in required",
      "settings.status.ready": "Ready",
      "settings.status.disabled": "Disabled",
      "settings.probe.never": "Not tested",
      "settings.probe.ok": "Conversation reachable",
      "settings.probe.format": "Reachable (wrong format)",
      "settings.probe.failed": "Test failed",
      "settings.probe.timeout": "Test timed out",
      "settings.quotaUsed": "Used this week",
      "settings.quotaNever": "Not read yet",
      "settings.quotaPlan": "Plan",
      "settings.quotaReset": "Resets",
      "settings.quotaResetPassed": "reset passed, refresh to verify",
      "settings.quotaResetRecorded": "Last recorded reset date",
      "settings.quotaResetPending": "refresh to verify",
      "settings.quotaResetMaybePassed": "reset date may have passed, refresh to verify",
      "settings.quotaUpdated": "Updated",
      "settings.quotaStale": "last good value",
      "settings.lastUsed": "Last used",
      "settings.never": "Never",
      "settings.browser": "Browser",
      "settings.profiles": "Account directory",
      "settings.readFailed": "Could not read account state: ",
      "settings.seconds": "s",
      "settings.unsent": "Tasks needing a human check",
      "settings.actionFailed": "The action failed.",
      "settings.identityUnknown": "Account not yet identified",
      "settings.identityUnknownHint": "Reads the signed-in email from Meta Accounts Center without using quota",
      "settings.readIdentity": "Identify",
      "settings.refreshIdentity": "Re-read account",
      "settings.readingIdentity": "Reading account…",
      "settings.lastSignedIn": "Last signed in: {account}",
      "settings.lastObserved": "Unverified (last: {account})",
      "settings.reverifyIdentity": "Verify",
      "settings.duplicateAccount": "Same account as {labels}",
      "settings.duplicateAccountHint": "These browser profiles are signed into the same Muse account and share one weekly allowance",
      "settings.hideIdentity": "Hide accounts",
      "settings.showIdentity": "Show accounts",
      "settings.privacyToggleHint": "Masks real accounts in this UI only (cards, tooltips, dropdowns, search, and history), saved locally in localStorage. Does not modify on-disk data and never reads or stores passwords, cookies, or tokens.",
      "settings.rename": "Rename",
      "settings.renamePlaceholder": "Account name (e.g. Main)",
    };

    function interpolate(template, values) {
      return String(template).replace(/\{(\w+)\}/g, (match, key) =>
        values[key] === undefined || values[key] === null ? match : String(values[key]),
      );
    }

    function makeTranslate(locale) {
      const dict = String(locale).toLowerCase().startsWith("zh") ? ZH : EN;
      return (key, values) => {
        const template = dict[key];
        if (typeof template !== "string") return key;
        return values === undefined ? template : interpolate(template, values);
      };
    }

    /* ---------------- plumbing ---------------- */

    async function fetchJson(path, init) {
      const response = await fetch(path, {
        ...init,
        headers: { accept: "application/json", ...(init && init.headers ? init.headers : {}) },
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return response.json();
    }

    const MEDIA_BASE = "/plugins/dsh-muse-media/media/";
    const HIDE_IDENTITY_KEY = "dsh-muse-media.hide-identity";
    const MIN_RESET_AT_MS = Date.UTC(2020, 0, 1);
    const MAX_RESET_AT_MS = Date.UTC(2100, 0, 1);

    function isValidResetAt(value) {
      return (
        typeof value === "number" &&
        Number.isFinite(value) &&
        value >= MIN_RESET_AT_MS &&
        value <= MAX_RESET_AT_MS
      );
    }

    function isQuotaResetPassed(quota, nowMs = Date.now()) {
      return isValidResetAt(quota?.resetAt) && quota.resetAt <= nowMs;
    }

    function bareDateResetOrdinal(raw, anchorDate) {
      if (typeof raw !== "string") return undefined;
      const text = raw.trim().normalize("NFKC");
      if (text === "") return undefined;
      if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:?\d{2})$/i.test(text)) {
        const ms = Date.parse(text);
        return Number.isFinite(ms) ? ms : undefined;
      }
      const MONTHS = {
        jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4,
        may: 5, jun: 6, june: 6, jul: 7, july: 7, aug: 8, august: 8,
        sep: 9, sept: 9, september: 9, oct: 10, october: 10, nov: 11, november: 11,
        dec: 12, december: 12,
      };
      let month;
      let day;
      const numeric = /(?:^|[^\d])(\d{1,2})\s*(?:月|-|\/)\s*(\d{1,2})\s*(?:日|\b)/.exec(text);
      if (numeric !== null) {
        month = Number(numeric[1]);
        day = Number(numeric[2]);
      } else {
        const named = /([A-Za-z]{3,9})\.?\s+(\d{1,2})/.exec(text);
        if (named !== null) {
          month = MONTHS[named[1].toLowerCase()];
          day = Number(named[2]);
        }
      }
      if (!Number.isInteger(month) || !Number.isInteger(day) || month < 1 || month > 12 || day < 1 || day > 31) {
        return undefined;
      }
      const year = anchorDate.getUTCFullYear();
      const thisYear = Date.UTC(year, month - 1, day);
      const anchorDay = Date.UTC(year, anchorDate.getUTCMonth(), anchorDate.getUTCDate());
      const targetYear = thisYear < anchorDay ? year + 1 : year;
      const check = new Date(Date.UTC(targetYear, month - 1, day));
      if (check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) return undefined;
      return Date.UTC(targetYear, month - 1, day);
    }

    function isBareDateResetStale(quota, nowMs = Date.now()) {
      if (!quota || isValidResetAt(quota.resetAt)) return false;
      const at = quota.at;
      if (typeof at !== "number" || !Number.isFinite(at) || at <= 0) return false;
      const reset = bareDateResetOrdinal(quota.reset, new Date(at));
      if (reset === undefined) return false;
      return reset <= nowMs;
    }

    function isBareDateUnverified(quota, nowMs = Date.now()) {
      if (!quota || isValidResetAt(quota.resetAt)) return false;
      const rawReset = typeof quota.reset === "string" ? quota.reset.trim() : "";
      if (rawReset === "") return false;
      return Boolean(
        quota.stale ||
          quota.cached ||
          quota.offline ||
          quota.ok === false ||
          quota.error ||
          isBareDateResetStale(quota, nowMs),
      );
    }

    function formatResetAt(resetAt, locale) {
      if (!isValidResetAt(resetAt)) return "";
      const rawLocale = typeof locale === "string" && locale.trim() !== "" ? locale.trim() : "zh-CN";
      const tag = rawLocale.toLowerCase() === "zh"
        ? "zh-CN"
        : rawLocale.toLowerCase() === "en"
          ? "en-US"
          : rawLocale;
      const options = {
        year: "numeric",
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      };
      try {
        return new Intl.DateTimeFormat(tag, options).format(new Date(resetAt));
      } catch {
        try {
          const fallbackTag = rawLocale.toLowerCase().startsWith("zh") ? "zh-CN" : "en-US";
          return new Intl.DateTimeFormat(fallbackTag, options).format(new Date(resetAt));
        } catch {
          return "";
        }
      }
    }

    function formatQuotaReset(quota, locale) {
      // Match the server's formatQuotaReset, using the viewer's timezone.
      return formatResetAt(quota?.resetAt, locale) ||
        (typeof quota?.reset === "string" ? quota.reset.trim() : "");
    }

    const KNOWN_PLAN_NAMES = [
      "免费版", "免費版", "免费计划", "免費計劃", "免费方案",
      "基础版", "基礎版", "标准版", "標準版", "个人版", "個人版",
      "专业版", "專業版", "进阶版", "進階版", "高级版", "高級版",
      "团队版", "團隊版", "企业版", "企業版", "旗舰版", "旗艦版",
      "Free", "Free plan", "Free Plan",
      "Pro", "Pro plan", "Pro Plan",
      "Plus", "Plus plan", "Plus Plan",
      "Team", "Team plan", "Team Plan",
      "Enterprise", "Enterprise plan", "Enterprise Plan",
    ];
    const KNOWN_PLAN_BY_LOWER = new Map(KNOWN_PLAN_NAMES.map((name) => [name.toLowerCase(), name]));
    const CP1252_REVERSE = new Map([
      [0x20ac, 0x80], [0x201a, 0x82], [0x0192, 0x83], [0x201e, 0x84],
      [0x2026, 0x85], [0x2020, 0x86], [0x2021, 0x87], [0x02c6, 0x88],
      [0x2030, 0x89], [0x0160, 0x8a], [0x2039, 0x8b], [0x0152, 0x8c],
      [0x017d, 0x8e], [0x2018, 0x91], [0x2019, 0x92], [0x201c, 0x93],
      [0x201d, 0x94], [0x2022, 0x95], [0x2013, 0x96], [0x2014, 0x97],
      [0x02dc, 0x98], [0x2122, 0x99], [0x0161, 0x9a], [0x203a, 0x9b],
      [0x0153, 0x9c], [0x017e, 0x9e], [0x0178, 0x9f],
    ]);
    const GB18030_PLAN_MAP = (() => {
      const pairs = [
        ["\u934f\u5d88\u5782\u9417\ufffd", "免费版"],
        ["\u934f\u5d88\u4e0d\u9417\ufffd", "免費版"],
        ["\u934f\u5d88\u5782\u7481\u2033\u579d", "免费计划"],
        ["\u934f\u5d88\u4e0d\u7477\u581d\u59b0", "免費計劃"],
        ["\u934f\u5d88\u5782\u93c2\u89c4\ue50d", "免费方案"],
        ["\u9369\u8679\ue505\u9417\ufffd", "基础版"],
        ["\u9369\u8679\ue633\u9417\ufffd", "基礎版"],
        ["\u93cd\u56e7\u566f\u9417\ufffd", "标准版"],
        ["\u59af\u6b10\u7c34\u9417\ufffd", "標準版"],
        ["\u6d93\ue043\u6c49\u9417\ufffd", "个人版"],
        ["\u934a\u5b29\u6c49\u9417\ufffd", "個人版"],
        ["\u6d93\u64b2\u7b1f\u9417\ufffd", "专业版"],
        ["\u704f\u581f\u30ad\u9417\ufffd", "專業版"],
        ["\u6769\u6da2\u6a01\u9417\ufffd", "进阶版"],
        ["\u95ab\u67e5\u6ba0\u9417\ufffd", "進階版"],
        ["\u6942\u6a3c\u9a87\u9417\ufffd", "高级版"],
        ["\u6942\u6a3c\u7906\u9417\ufffd", "高級版"],
        ["\u9365\u3224\u69e6\u9417\ufffd", "团队版"],
        ["\u9366\u6a40\u6b9c\u9417\ufffd", "團隊版"],
        ["\u6d7c\u4f77\u7b1f\u9417\ufffd", "企业版"],
        ["\u6d7c\u4f79\u30ad\u9417\ufffd", "企業版"],
        ["\u93c3\u6944\u57cc\u9417\ufffd", "旗舰版"],
        ["\u93c3\u6944\u58bb\u9417\ufffd", "旗艦版"],
      ];
      const map = new Map();
      for (const [garbled, canonical] of pairs) {
        map.set(garbled, canonical);
        if (garbled.endsWith("\ufffd")) {
          const prefix = garbled.slice(0, -1);
          map.set(prefix, canonical);
          map.set(prefix + "?", canonical);
        }
      }
      return map;
    })();

    function decodeUtf8Strict(bytes) {
      let out = "";
      for (let i = 0; i < bytes.length; ) {
        const b0 = bytes[i];
        if (b0 < 0x80) {
          out += String.fromCharCode(b0);
          i += 1;
        } else if (b0 >= 0xc2 && b0 <= 0xdf && i + 1 < bytes.length) {
          const b1 = bytes[i + 1];
          if ((b1 & 0xc0) !== 0x80) return undefined;
          out += String.fromCharCode(((b0 & 0x1f) << 6) | (b1 & 0x3f));
          i += 2;
        } else if (b0 >= 0xe0 && b0 <= 0xef && i + 2 < bytes.length) {
          const b1 = bytes[i + 1], b2 = bytes[i + 2];
          if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80) return undefined;
          const cp = ((b0 & 0x0f) << 12) | ((b1 & 0x3f) << 6) | (b2 & 0x3f);
          if (cp < 0x800 || (cp >= 0xd800 && cp <= 0xdfff)) return undefined;
          out += String.fromCharCode(cp);
          i += 3;
        } else if (b0 >= 0xf0 && b0 <= 0xf4 && i + 3 < bytes.length) {
          const b1 = bytes[i + 1], b2 = bytes[i + 2], b3 = bytes[i + 3];
          if ((b1 & 0xc0) !== 0x80 || (b2 & 0xc0) !== 0x80 || (b3 & 0xc0) !== 0x80) return undefined;
          const cp = ((b0 & 0x07) << 18) | ((b1 & 0x3f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f);
          if (cp < 0x10000 || cp > 0x10ffff) return undefined;
          out += String.fromCodePoint(cp);
          i += 4;
        } else {
          return undefined;
        }
      }
      return out;
    }

    function normalizePlanLabel(raw) {
      if (typeof raw !== "string") return "";
      const text = raw.trim();
      if (text === "") return "";
      const fromGb = GB18030_PLAN_MAP.get(text);
      if (fromGb !== undefined) return fromGb;
      if (!/^[\x20-\x7e]+$/.test(text)) {
        const bytes = [];
        let ok = true;
        for (let i = 0; i < text.length; i += 1) {
          const code = text.charCodeAt(i);
          if (code <= 0xff) bytes.push(code);
          else if (CP1252_REVERSE.has(code)) bytes.push(CP1252_REVERSE.get(code));
          else { ok = false; break; }
        }
        if (ok) {
          const decoded = decodeUtf8Strict(bytes);
          if (decoded !== undefined) {
            const known = KNOWN_PLAN_BY_LOWER.get(decoded.trim().toLowerCase());
            if (known !== undefined) return known;
          }
        }
      }
      if (text.includes("\ufffd") || /[\u0000-\u001f\u0080-\u009f]/.test(text) || /[\u00c2-\u00f4][\u0080-\u00bf]/.test(text)) {
        return "";
      }
      return text;
    }
    const privacyListeners = new Set();

    function readHideIdentity() {
      try {
        return window.localStorage?.getItem(HIDE_IDENTITY_KEY) === "1";
      } catch {
        return false;
      }
    }

    function writeHideIdentity(hidden) {
      try {
        if (hidden) window.localStorage?.setItem(HIDE_IDENTITY_KEY, "1");
        else window.localStorage?.removeItem(HIDE_IDENTITY_KEY);
      } catch {
        /* ignore restricted storage */
      }
      for (const listener of privacyListeners) {
        try {
          listener(Boolean(hidden));
        } catch {
          /* ignore subscriber errors */
        }
      }
    }

    function useHideIdentity() {
      const [hideIdentity, setHideIdentity] = useState(readHideIdentity);
      useEffect(() => {
        const onChange = (next) => setHideIdentity(Boolean(next));
        privacyListeners.add(onChange);
        const onStorage = (event) => {
          if (!event || event.key === null || event.key === HIDE_IDENTITY_KEY) {
            setHideIdentity(readHideIdentity());
          }
        };
        window.addEventListener?.("storage", onStorage);
        return () => {
          privacyListeners.delete(onChange);
          window.removeEventListener?.("storage", onStorage);
        };
      }, []);
      const toggle = useCallback(() => {
        setHideIdentity((prev) => {
          const next = !prev;
          writeHideIdentity(next);
          return next;
        });
      }, []);
      return [hideIdentity, toggle];
    }

    function maskIdentityValue(value) {
      if (typeof value !== "string") return "";
      const text = value.trim();
      if (text === "") return "";
      const at = text.indexOf("@");
      if (at > 0 && at < text.length - 1) {
        const local = text.slice(0, at);
        const domain = text.slice(at + 1);
        const prefix = local.length >= 3 ? local.slice(0, 2) : local.length === 2 ? local[0] : "";
        return `${prefix || "*"}***@${domain}`;
      }
      if (text.length <= 2) return `${text[0]}*`;
      return `${text.slice(0, text.length >= 5 ? 2 : 1)}***`;
    }

    function redactSensitiveValue(value) {
      const text = String(value ?? "");
      if (text === "") return "";
      let out = text.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, (match) => maskIdentityValue(match));
      out = out.replace(/(^|[^\w])(\+[1-9]\d{0,2}[\s\-()]?(?:\d[\s\-()]?){6,14}\d)(?!\w)/g, (_, lead, phone) => {
        const digits = phone.replace(/\D/g, "");
        if (digits.length < 7 || digits.length > 15) return `${lead}${phone}`;
        return `${lead}${maskIdentityValue(phone)}`;
      });
      out = out.replace(
        /(^|[^\d])((?:\(\d{2,4}\)\s*\d{3,4}[-\s]\d{4}|\d{3}[-\s]\d{4}[-\s]\d{4}|\d{3}[-\s]\d{3}[-\s]\d{4}))(?!\d)/g,
        (_, lead, phone) => `${lead}${maskIdentityValue(phone)}`,
      );
      out = out.replace(/(^|[^\d])(1[3-9]\d{9})(?!\d)/g, (_, lead, phone) => `${lead}${maskIdentityValue(phone)}`);
      return out;
    }

    function isStandalonePhoneLabel(value) {
      const text = String(value ?? "").normalize("NFKC").trim();
      if (!/^\+?[0-9][0-9\s\-()]{6,20}$/.test(text)) return false;
      const digits = text.replace(/\D/g, "");
      return digits.length >= 7 && digits.length <= 15;
    }

    function formatAccountLabel(label, hideIdentity) {
      const text = String(label ?? "");
      if (!hideIdentity) return text;
      const trimmed = text.trim();
      if (isStandalonePhoneLabel(trimmed)) return maskIdentityValue(trimmed);
      return redactSensitiveValue(text);
    }

    function containsSensitiveIdentifier(value) {
      const text = String(value ?? "");
      if (text === "") return false;
      if (isStandalonePhoneLabel(text)) return true;
      return redactSensitiveValue(text) !== text;
    }

    function formatAccountIdentity(identity, hideIdentity) {
      if (!identity || typeof identity !== "object") return undefined;
      const rawPrimary = identity.email || identity.handle || identity.displayName || "";
      if (!rawPrimary) {
        const masked = typeof identity.masked === "string" ? identity.masked.trim() : "";
        if (!masked) return undefined;
        return { primary: masked, text: masked, title: masked };
      }
      if (hideIdentity) {
        const masked = maskIdentityValue(rawPrimary);
        return { primary: masked, text: masked, title: masked };
      }
      const name = identity.displayName && identity.displayName.toLowerCase() !== rawPrimary.toLowerCase()
        ? identity.displayName
        : "";
      const text = name ? `${rawPrimary} \u00B7 ${name}` : rawPrimary;
      return { primary: rawPrimary, text, title: text };
    }

    function EyeIcon({ hidden }) {
      return h(
        "svg",
        {
          viewBox: "0 0 24 24",
          width: 14,
          height: 14,
          fill: "none",
          stroke: "currentColor",
          strokeWidth: 1.7,
          strokeLinecap: "round",
          strokeLinejoin: "round",
          "aria-hidden": "true",
          focusable: "false",
        },
        h("path", { d: "M2.5 12s3.5-6 9.5-6 9.5 6 9.5 6-3.5 6-9.5 6-9.5-6-9.5-6Z" }),
        h("circle", { cx: 12, cy: 12, r: 2.6 }),
        hidden && h("path", { d: "M4 4l16 16" }),
      );
    }

    /** Bytes as a short human figure, for the disk line. */
    function formatBytes(bytes) {
      if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return "\u2014";
      if (bytes < 1024) return `${bytes} B`;
      const mb = bytes / (1024 * 1024);
      if (mb < 1) return `${(bytes / 1024).toFixed(0)} KB`;
      if (mb < 1024) return `${mb.toFixed(mb < 10 ? 1 : 0)} MB`;
      return `${(mb / 1024).toFixed(2)} GB`;
    }

    function relativeTime(at, locale) {
      if (typeof at !== "number" || at <= 0) return "";
      const zh = String(locale).toLowerCase().startsWith("zh");
      const seconds = Math.max(0, Math.round((Date.now() - at) / 1000));
      if (seconds < 60) return zh ? "刚刚" : "just now";
      const minutes = Math.round(seconds / 60);
      if (minutes < 60) return zh ? `${minutes} 分钟前` : `${minutes} min ago`;
      const hours = Math.round(minutes / 60);
      if (hours < 24) return zh ? `${hours} 小时前` : `${hours} h ago`;
      return new Date(at).toLocaleDateString();
    }

    function readLocale(ctx) {
      const service = ctx.get("locale");
      if (service === undefined || typeof service.getSnapshot !== "function") return "en";
      const snapshot = service.getSnapshot();
      return typeof snapshot?.active === "string" ? snapshot.active : "en";
    }

    /**
     * Subscribe one component to the live locale.
     *
     * Reading the snapshot once would freeze the copy at mount; a subscription
     * makes a language switch re-render without remounting the slot.
     */
    function useLocale(ctx) {
      const [locale, setLocale] = useState(() => readLocale(ctx));
      useEffect(() => {
        const service = ctx.get("locale");
        if (service === undefined || typeof service.subscribe !== "function") return;
        return service.subscribe(() => setLocale(readLocale(ctx)));
      }, [ctx]);
      return locale;
    }

    const STYLE = `
.muse-pill,.muse-tip{--muse-meter:var(--dsw-alias-state-business-primary);--muse-track:var(--dsw-alias-border-l2);}
.muse-pill[data-state="high"],.muse-tip[data-state="high"],
.muse-pill[data-state="full"],.muse-tip[data-state="full"]{--muse-meter:var(--dsw-alias-state-warn-primary);}
.muse-pill[data-state="stale"],.muse-tip[data-state="stale"]{--muse-meter:var(--dsw-alias-label-secondary);}
.muse-pill{display:inline-flex;align-items:center;gap:6px;min-width:0;max-width:100%;padding:3px 5px;
  border-radius:5px;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;line-height:1.25;white-space:nowrap;}
.muse-pill:hover,.muse-pill:focus-visible{background:var(--dsw-alias-interactive-bg-hover);}
.muse-pill:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:1px;}
.muse-pill-label{font-weight:600;color:var(--dsw-alias-label-primary);}
.muse-pill-value,.muse-tip-value{font-variant-numeric:tabular-nums;}
.muse-pill-acct{max-width:12ch;overflow:hidden;text-overflow:ellipsis;}
.muse-meter{display:block;height:4px;border-radius:4px;background:var(--muse-track);overflow:hidden;}
.muse-pill .muse-meter{width:24px;flex:none;}
.muse-meter-fill{display:block;height:100%;border-radius:inherit;background:var(--muse-meter);}
.muse-tip{position:fixed;z-index:2147483000;box-sizing:border-box;overflow:auto;padding:12px 14px;
  border:1px solid var(--dsw-alias-border-l2);border-radius:10px;background:var(--dsw-alias-bg-layer-1);
  box-shadow:0 4px 16px rgba(0,0,0,.14);color:var(--dsw-alias-label-primary);font-size:12px;line-height:1.45;}
.muse-thread-trigger{display:inline-flex;align-items:center;gap:4px;justify-content:center;height:30px;padding:0 8px;border:1px solid transparent;border-radius:8px;cursor:pointer;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;}
.muse-thread-trigger:hover,.muse-thread-choice:hover{background:var(--dsw-alias-interactive-bg-hover);}
.muse-thread-trigger[data-pinned=true]{border-color:var(--dsw-alias-border-l2);color:var(--dsw-alias-brand-primary);}
.muse-thread-trigger span{max-width:9ch;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.muse-thread-menu{position:fixed;inset:auto;margin:0;box-sizing:border-box;max-height:min(460px,85vh);overflow:auto;width:min(360px,calc(100vw - 16px));padding:12px;border:1px solid var(--dsw-alias-border-l2);border-radius:12px;background:var(--dsw-alias-bg-layer-1,Canvas);color:var(--dsw-alias-label-primary);box-shadow:0 6px 24px #0002;font:inherit;font-size:13px;}
.muse-thread-menu::backdrop{background:transparent;}
.muse-thread-menu header{display:flex;align-items:center;justify-content:space-between;margin-bottom:8px;}
.muse-thread-choice,.muse-thread-menu summary{padding:6px;cursor:pointer;}
.muse-thread-menu button,.muse-thread-menu input,.muse-thread-menu select{font:inherit;color:inherit;}
.muse-thread-choice{display:block;text-align:start;width:100%;border:0;background:transparent;border-radius:6px;}
.muse-thread-choice strong{display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-weight:500;}
.muse-thread-choice small,.muse-thread-menu p{color:var(--dsw-alias-label-secondary);}
.muse-thread-choice[aria-pressed=true]{background:var(--dsw-alias-interactive-bg-hover);font-weight:600;}
.muse-thread-menu input,.muse-thread-menu select{width:100%;box-sizing:border-box;padding:6px 8px;margin:3px 0;border:1px solid var(--dsw-alias-border-l2);border-radius:6px;background:var(--dsw-alias-bg-layer-1,Canvas);}
.muse-thread-menu details{border-top:1px solid var(--dsw-alias-border-l2);margin-top:6px;}
.muse-thread-menu header button,.muse-thread-menu form button{background:transparent;border:1px solid var(--dsw-alias-border-l2);border-radius:6px;cursor:pointer;}
.muse-tip-head,.muse-tip-row{display:flex;align-items:baseline;justify-content:space-between;gap:12px;}
.muse-tip-head strong{font-size:13px;font-weight:600;}
.muse-tip-head span,.muse-tip-key,.muse-tip-foot{color:var(--dsw-alias-label-secondary);}
.muse-tip .muse-meter{margin-top:7px;}
.muse-tip-rows{display:grid;gap:5px;margin-top:10px;}
.muse-tip-key{flex:none;}
.muse-tip-value{text-align:end;min-width:0;overflow-wrap:anywhere;}
.muse-tip-foot{margin-top:9px;padding-top:7px;border-top:1px solid var(--dsw-alias-border-l2);}

.muse-card {
  --muse-line:var(--dsw-alias-settings-card-stroke,var(--dsw-alias-border-l3));
  --muse-panel:var(--dsw-alias-settings-card-fill,var(--dsw-alias-bg-layer-2));
  --muse-ink:var(--dsw-alias-label-primary);
  --muse-sub:var(--dsw-alias-label-secondary);
  --muse-accent:var(--dsw-alias-brand-primary);
  container-type:inline-size;display:flex;flex-direction:column;gap:18px;min-width:0;
  color:var(--muse-ink);font:inherit;font-size:14px;line-height:1.5;padding:6px 0 20px;
}
.muse-card *, .muse-card *::before, .muse-card *::after{box-sizing:border-box;}
.muse-card :is(h3,h4,h5,p,dl,dd){margin:0;}
.muse-card h3{display:flex;align-items:center;gap:9px;font-size:21px;line-height:30px;font-weight:600;letter-spacing:-.02em;}
.muse-card h4{font-size:15px;font-weight:600;line-height:24px;color:var(--muse-ink);}
.muse-head{display:grid;gap:16px;}
.muse-tabs{display:flex;gap:20px;border-bottom:1px solid var(--muse-line);}
.muse-tab,.muse-text-btn,.muse-filter button{appearance:none;border:0;background:transparent;color:inherit;font:inherit;cursor:pointer;}
.muse-tab{position:relative;padding:0 3px 10px;color:var(--muse-sub);font-weight:500;}
.muse-tab[data-active="true"]{color:var(--muse-ink);}
.muse-tab[data-active="true"]::after{content:"";position:absolute;height:2px;inset:auto 0 -1px;background:var(--muse-accent);border-radius:2px;}
.muse-section,.muse-pane{display:grid;gap:13px;min-width:0;}
.muse-list-head,.muse-account-top,.muse-record-head,.muse-allowance-line,.muse-foot-row,.muse-savebar{display:flex;align-items:center;gap:10px;min-width:0;}
.muse-list-label{display:flex;align-items:baseline;gap:7px;}
.muse-list-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap;}
.muse-privacy-toggle{gap:5px;color:var(--muse-sub);}
.muse-list-head,.muse-record-head,.muse-foot-row{justify-content:space-between;}
.muse-btn,.muse-input,.muse-filter button{font:inherit;font-size:13px;}
.muse-btn{appearance:none;display:inline-flex;align-items:center;justify-content:center;cursor:pointer;min-height:32px;
  padding:4px 12px;border:1px solid var(--muse-line);border-radius:8px;background:var(--dsw-alias-bg-base,transparent);color:var(--muse-ink);}
.muse-card button:not(:disabled):hover,.muse-fold summary:hover{background:var(--dsw-alias-interactive-bg-hover);}
.muse-btn--primary{background:var(--dsw-alias-button-primary-fill);color:var(--dsw-alias-label-primary-foreground);border-color:transparent;}
.muse-card .muse-btn--primary:hover{background:var(--dsw-alias-button-primary-hover);}
.muse-btn--danger,.muse-danger,.muse-history-error{color:var(--dsw-alias-state-error-primary);}
.muse-btn--quiet{background:transparent;}
.muse-card :is(button,summary,input,select):focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--muse-accent));outline-offset:2px;}
.muse-card button:disabled{opacity:.48;cursor:default;}
.muse-card-actions,.muse-confirm,.muse-foot-actions,.muse-diag-actions{display:flex;gap:8px;align-items:center;flex-wrap:wrap;}
.muse-input{min-width:0;border:1px solid var(--muse-line);border-radius:7px;padding:6px 9px;background:var(--dsw-alias-bg-base,transparent);color:var(--muse-ink);}
.muse-meta,.muse-field-hint,.muse-account-meta,.muse-diag dt{font-size:12px;color:var(--muse-sub);line-height:1.55;overflow-wrap:anywhere;}
.muse-list,.muse-records,.muse-fields,.muse-fold,.muse-foot,.muse-empty{border:1px solid var(--muse-line);border-radius:12px;background:var(--muse-panel);}
.muse-account,.muse-record{padding:16px 18px;display:grid;gap:9px;min-width:0;}
.muse-account + .muse-account,.muse-record + .muse-record{border-top:1px solid var(--muse-line);}
.muse-version{margin-inline-start:8px;font-size:12px;font-weight:400;font-variant-numeric:tabular-nums;color:var(--muse-sub);}
.muse-identity,.muse-account-meta,.muse-foot-figs{display:flex;gap:6px 12px;align-items:center;flex-wrap:wrap;min-width:0;}
.muse-identity-col{display:grid;gap:2px;flex:1;min-width:0;}
.muse-identity{flex:1;}
.muse-real-account{display:flex;align-items:center;gap:6px;font-size:12px;line-height:1.4;color:var(--muse-sub);user-select:text;min-width:0;max-width:100%;}
.muse-real-account-text{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0;}
.muse-real-account .muse-text-btn{flex:none;color:var(--muse-accent);}
.muse-real-account--muted{opacity:.82;}
.muse-rename-row{display:flex;gap:8px;align-items:center;flex-wrap:wrap;}
.muse-rename-row .muse-input{flex:1 1 160px;}
.muse-disclosure{appearance:none;background:transparent;border:0;border-radius:5px;padding:4px 2px;color:inherit;font:inherit;text-align:start;cursor:pointer;}
.muse-disclosure::after{content:"";display:inline-block;width:6px;height:6px;margin:0 4px 2px 8px;border:solid var(--muse-sub);border-width:0 1.5px 1.5px 0;transform:rotate(-45deg);}
.muse-disclosure[aria-expanded="true"]::after{transform:rotate(45deg);}
.muse-unsaved{display:inline-block;vertical-align:middle;margin-inline-start:5px;width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-state-warn-primary);}
.muse-name,.muse-record-copy strong{font-size:14px;font-weight:600;overflow-wrap:anywhere;}
.muse-chip,.muse-tag{display:inline-flex;align-items:center;padding:1px 7px;border-radius:5px;background:var(--dsw-alias-interactive-bg-hover);font-size:12px;line-height:18px;}
.muse-state{display:inline-flex;align-items:center;gap:5px;font-size:12px;color:var(--muse-ink);}
.muse-state::before{content:"";width:6px;height:6px;flex:none;border-radius:50%;background:var(--dsw-alias-state-idle-primary);}
.muse-state[data-tone="ok"]::before{background:var(--dsw-alias-state-success-primary);}
.muse-state[data-tone="bad"]::before{background:var(--dsw-alias-state-error-primary);}
.muse-state[data-tone="warn"]::before{background:var(--dsw-alias-state-warn-primary);}
.muse-tag--warn,.muse-warning{color:var(--dsw-alias-state-warn-primary);}
.muse-tag--bad{color:var(--dsw-alias-state-error-primary);}
.muse-allowance{display:grid;gap:5px;}
.muse-allowance-line{font-size:12px;gap:6px;}
.muse-allowance-line strong{font-weight:550;font-variant-numeric:tabular-nums;}
.muse-text-btn{padding:2px 5px;border-radius:4px;font-size:12px;}
.muse-allowance-line button{margin-left:auto;color:var(--muse-accent);}
.muse-allowance progress{appearance:none;width:100%;height:4px;border:0;border-radius:4px;overflow:hidden;}
.muse-allowance progress::-webkit-progress-bar{background:var(--dsw-alias-border-l2);}
.muse-allowance progress::-webkit-progress-value{background:var(--dsw-alias-state-business-primary);border-radius:4px;}
.muse-allowance[data-tone="high"] progress::-webkit-progress-value{background:var(--dsw-alias-state-warn-primary);}
.muse-allowance[data-tone="full"] progress::-webkit-progress-value{background:var(--dsw-alias-state-warn-primary);}
.muse-allowance[data-tone="stale"] progress::-webkit-progress-value{background:var(--muse-sub);}
.muse-account-meta:empty{display:none;}
.muse-account-details{display:grid;gap:10px;padding-top:12px;border-top:1px solid var(--muse-line);}
.muse-confirm p{flex-basis:100%;}
.muse-empty{padding:24px 18px;color:var(--muse-sub);}
.muse-card .muse-warning{color:var(--muse-ink);border-inline-start:2px solid var(--dsw-alias-state-warn-primary);padding-inline-start:8px;}
.muse-warning,.muse-notice{font-size:13px;overflow-wrap:anywhere;}
.muse-notice{padding:9px 12px;border-left:3px solid var(--muse-accent);background:var(--muse-panel);}
.muse-notice[data-kind="error"]{border-color:var(--dsw-alias-state-error-primary);}
.muse-notice[data-kind="warn"]{border-color:var(--dsw-alias-state-warn-primary);}
.muse-filter-bar{display:flex;align-items:center;gap:8px;flex-wrap:wrap;}
.muse-filter{display:flex;width:fit-content;gap:2px;padding:3px;border-radius:8px;background:var(--dsw-alias-interactive-bg-hover);}
.muse-filter button{padding:3px 12px;border-radius:6px;color:var(--muse-sub);}
.muse-filter button[aria-pressed="true"]{background:var(--dsw-alias-bg-layer-1);color:var(--muse-ink);box-shadow:0 0 0 1px var(--muse-line);}
.muse-history-account{padding:4px 8px;min-height:30px;max-width:220px;}
.muse-record-summary{display:flex;align-items:center;gap:10px;flex:1;min-width:0;}
.muse-record-toggle{appearance:none;border:0;border-radius:6px;padding:0;background:transparent;
  color:inherit;font:inherit;text-align:start;cursor:pointer;}
.muse-record-toggle::after{content:"";width:7px;height:7px;flex:none;margin:0 6px;
  border:solid var(--muse-sub);border-width:0 1.5px 1.5px 0;transform:rotate(45deg);}
.muse-record-toggle[aria-expanded="true"]::after{transform:rotate(225deg);}
.muse-thumb{display:grid;place-items:center;flex:none;width:42px;height:42px;background:var(--dsw-alias-interactive-bg-hover);border-radius:8px;overflow:hidden;color:var(--muse-sub);}
.muse-thumb img{width:100%;height:100%;object-fit:cover;}
.muse-record-head{align-items:center;}
.muse-record-copy{flex:1;display:grid;gap:4px;min-width:0;}
.muse-record-head .muse-state{flex:none;}
.muse-record-toggle[aria-expanded="false"] strong{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;}
.muse-record-actions{display:flex;align-items:center;gap:6px 12px;flex-wrap:wrap;}
.muse-record-actions a,.muse-record-actions button{font:inherit;font-size:12px;color:var(--muse-sub);text-decoration:underline;text-underline-offset:3px;}
.muse-record-facts dd{user-select:text;}
.muse-record-facts{display:grid;grid-template-columns:max-content minmax(0,1fr);gap:4px 14px;padding-inline-start:52px;font-size:12px;}
.muse-record-facts dt{color:var(--muse-sub);}.muse-record-facts dd{overflow-wrap:anywhere;font-variant-numeric:tabular-nums;}
.muse-preview{padding-inline-start:52px;display:grid;gap:8px;justify-items:start;}
.muse-gallery{display:grid;gap:14px;grid-template-columns:repeat(auto-fit,minmax(min(100%,210px),1fr));}
.muse-gallery figure{min-width:0;margin:0;display:grid;align-content:start;gap:6px;}
.muse-gallery img{width:100%;height:180px;object-fit:contain;border-radius:8px;background:var(--muse-panel);}
.muse-gallery figcaption{overflow-wrap:anywhere;}
.muse-gallery .muse-record-actions{padding:0;margin:0;}
.muse-preview-media{max-width:100%;max-height:min(320px,50vh);border-radius:8px;}
.muse-pane>.muse-btn{justify-self:start;}
.muse-fields{margin:0;padding:0 16px;min-width:0;}
.muse-field{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:13px 0;}
.muse-field+.muse-field{border-top:1px solid var(--muse-line);}
.muse-field-copy{min-width:0;display:grid;gap:2px;}
.muse-field-label{font-size:14px;font-weight:500;color:var(--muse-ink);}
.muse-input--num{width:78px;text-align:end;flex:none;font-variant-numeric:tabular-nums;}
.muse-switch{appearance:none;position:relative;flex:none;width:34px;height:20px;margin:0;border:1px solid var(--dsw-alias-border-l3);
  border-radius:12px;background:var(--dsw-alias-border-l2);cursor:pointer;}
.muse-switch::before{content:"";position:absolute;top:2px;left:2px;width:14px;height:14px;border-radius:50%;
  background:var(--dsw-alias-switch-thumb);box-shadow:0 1px 2px var(--muse-line);}
.muse-switch:checked{background:var(--dsw-alias-button-primary-fill);border-color:transparent;}
.muse-switch:checked::before{left:16px;background:var(--dsw-alias-label-primary-foreground);}
.muse-fold>summary{padding:13px 16px;cursor:pointer;font-weight:500;border-radius:inherit;}
.muse-fold>summary::marker{color:var(--muse-sub);}
.muse-fold .muse-fields{border:0;background:transparent;}
.muse-savebar{position:sticky;bottom:0;z-index:1;flex-wrap:wrap;justify-content:flex-end;padding:10px 12px;background:var(--dsw-alias-bg-layer-1);border:1px solid var(--muse-line);border-radius:10px;box-shadow:0 2px 8px var(--dsw-alias-border-l2);}
.muse-savebar span{margin-right:auto;font-size:13px;}
.muse-diag dl{display:grid;grid-template-columns:max-content minmax(0,1fr);gap:6px 16px;padding:0 16px 12px;}
.muse-diag dd{font-size:13px;overflow-wrap:anywhere;}
.muse-diag-actions{margin:0 16px 14px;}
.muse-foot{display:grid;padding:14px 16px;gap:8px;}
.muse-foot-actions p{flex-basis:100%;}
.muse-foot-row,.muse-account-top{flex-wrap:wrap;}
.muse-foot-fig{display:flex;align-items:baseline;gap:5px;font-size:12px;}
.muse-foot-fig strong{font-size:14px;}
@container(max-width:440px){.muse-account,.muse-record{padding:13px;}
 .muse-account-top{gap:6px;}.muse-identity-col{flex:1 1 135px;}.muse-record-facts,.muse-preview{padding-inline-start:0;}.muse-field{gap:10px;}
 .muse-record-head{align-items:flex-start;flex-wrap:wrap;}.muse-tabs{gap:15px;}}
@media(forced-colors:active){.muse-switch{appearance:auto;}.muse-switch::before{display:none;}}
`;

    /** Install this plugin's stylesheet once per slot entry. */
    function useStyleTag() {
      useEffect(() => {
        const tag = document.createElement("style");
        tag.dataset.plugin = "dsh-muse-media";
        tag.textContent = STYLE;
        document.head.appendChild(tag);
        return () => {
          tag.remove();
        };
      }, []);
    }

    /**
     * Hover tooltip portaled to `document.body`.
     *
     * The composer dock clips overflow and the slot catalog says fixed overlays
     * must portal, so the tip cannot live inside the pill.
     */
    function UsageMeter({ pct }) {
      if (!Number.isFinite(pct)) return null;
      return h("span", { className: "muse-meter", "aria-hidden": true },
        h("span", { className: "muse-meter-fill", style: { width: Math.max(0, Math.min(100, pct)) + "%" } }),
      );
    }

    function Tooltip({ id, anchor, title, status, pct, state, rows, updated, onMouseEnter, onMouseLeave }) {
      if (!anchor) return null;
      const gap = 6;
      const width = Math.min(280, window.innerWidth - 16);
      const left = Math.max(8, Math.min(anchor.right - width, window.innerWidth - width - 8));
      const above = anchor.top >= window.innerHeight - anchor.bottom;
      const position = above ? { bottom: window.innerHeight - anchor.top + gap } : { top: anchor.bottom + gap };
      const available = above ? anchor.top : window.innerHeight - anchor.bottom;
      return require("react-dom").createPortal(
        h("div", { id, role: "tooltip", className: "muse-tip", "data-state": state, onMouseEnter, onMouseLeave,
          style: { ...position, left, width, maxHeight: Math.max(0, available - gap - 8) } },
          h("div", { className: "muse-tip-head" }, h("strong", null, title), h("span", null, status)),
          h(UsageMeter, { pct }),
          rows.length > 0 && h("div", { className: "muse-tip-rows" }, rows.map(([key, value]) =>
            h("div", { className: "muse-tip-row", key },
              h("span", { className: "muse-tip-key" }, key),
              h("span", { className: "muse-tip-value" }, value)))),
          updated && h("div", { className: "muse-tip-foot" }, updated),
        ), document.body,
      );
    }

    /* ---------------- pill ---------------- */

    /**
     * The composer pill.
     *
     * It is a **readout**, not a control. The number comes from the Host, which
     * refreshes it on its own timer (`autoRefreshQuotaSeconds`) whenever a
     * browser is already running — so the figure follows usage without the user
     * pressing anything, and without a window ever appearing to fetch it. A
     * manual refresh button was removed deliberately: it asked the user to do
     * work the Host can do itself, and on a LAN-bound Host the route behind it
     * answers 403 (A8), so it failed in exactly the setup it was meant to help.
     *
     * The data source is the account snapshot, not the quota route, for the same
     * reason: one read serves the pill and the settings card, and it carries the
     * account the *task* is using (A4).
     */
    function MuseQuotaPill({ ctx }) {
      useStyleTag();
      const locale = useLocale(ctx);
      const t = makeTranslate(locale);
      const [view, setView] = useState(undefined);
      const [tip, setTip] = useState(undefined);
      const [hideIdentity] = useHideIdentity();
      const tipId = React.useId();
      const trigger = React.useRef(null);
      const closeTimer = React.useRef();
      const cancelClose = () => clearTimeout(closeTimer.current);
      const scheduleClose = () => {
        cancelClose();
        if (document.activeElement !== trigger.current) {
          closeTimer.current = setTimeout(() => setTip(undefined), 140);
        }
      };
      useEffect(() => () => clearTimeout(closeTimer.current), []);
      useEffect(() => {
        if (!tip) return;
        const dismiss = (event) => {
          if (event.key !== "Escape") return;
          event.stopPropagation();
          setTip(undefined);
        };
        document.addEventListener("keydown", dismiss, true);
        return () => document.removeEventListener("keydown", dismiss, true);
      }, [tip]);

      const load = useCallback(async () => {
        try {
          setView(await fetchJson(ACCOUNTS_PATH));
        } catch (error) {
          setView({ quota: { show: true, ok: false, status: "error", reason: String(error) } });
        }
      }, []);

      useEffect(() => {
        void load();
        // Faster than the Host's own refresh so a number that changed while the
        // tab was hidden appears promptly; this is a cheap local read.
        const timer = setInterval(() => {
          void load();
        }, PILL_INTERVAL_MS);
        return () => {
          clearInterval(timer);
        };
      }, [load]);

      // The snapshot carries the pill's own block plus the account list, so the
      // numbers and the account label come from one consistent read. The Host
      // puts the live figure on the selected (or the running task's) account.
      const quota = view === undefined ? undefined : view.quota ?? view;
      if (quota === undefined || quota.show === false) return null;

      // The account the number belongs to: the running task's account when a
      // task is active, otherwise the hand-picked one (G2/A4).
      const accounts = view.accounts ?? [];
      const activeAccount =
        quota.account !== undefined
          ? quota.account
          : (accounts.find((entry) => entry.selected === true) ??
            accounts.find((entry) => entry.status === "ready"));
      const live = activeAccount?.quota;

      const pct = Number.isFinite(live?.usedPct) ? live.usedPct : undefined;
      const error = live?.error || quota.reason;
      const resetPassed = isQuotaResetPassed(live);
      const bareDateStale = isBareDateResetStale(live);
      const bareDateUnverified = isBareDateUnverified(live);
      const resetText = formatQuotaReset(live, locale);
      let state = "ok";
      if (pct === undefined) state = error || live?.ok === false ? "error" : "waiting";
      else if (live.stale || error || resetPassed || bareDateUnverified) state = "stale";
      else if (pct >= 100) state = "full";
      else if (pct >= 80) state = "high";

      const text = pct !== undefined
        ? t(state === "stale" ? "pill.previous" : "pill.used", { pct })
        : t(state === "error" ? "pill.failed" : "pill.unknown");
      let status = pct === undefined ? text : t("pill.usedShort", { pct });
      if (state === "high" || state === "full") {
        status += " · " + t(state === "full" ? "settings.quotaFull" : "settings.quotaHigh");
      } else if (state === "stale") {
        status = t("pill.previous", { pct });
      }
      const rows = [];
      const activeLabel = activeAccount ? formatAccountLabel(activeAccount.label, hideIdentity) : "";
      if (activeAccount) rows.push([t(quota.duringTask ? "pill.accountRunning" : "pill.accountViewing"), activeLabel]);
      const realIdentity = formatAccountIdentity(activeAccount?.identity, hideIdentity);
      if (realIdentity) {
        const unconfirmed = activeAccount?.identityConfirmed === false || activeAccount?.identity?.confirmed === false;
        const identityText = activeAccount?.status === "needs-login"
          ? t("settings.lastSignedIn", { account: realIdentity.text })
          : unconfirmed
            ? t("settings.lastObserved", { account: realIdentity.text })
            : realIdentity.text;
        rows.push([t("pill.realAccount"), identityText]);
      }
      const safePlan = normalizePlanLabel(live?.plan);
      if (safePlan) rows.push([t("pill.plan"), safePlan]);
      if (resetText) {
        rows.push([
          t(bareDateUnverified ? "pill.resetRecorded" : "pill.reset"),
          resetPassed
            ? resetText + " · " + t("settings.quotaResetPassed")
            : bareDateUnverified
              ? resetText + " · " + t(bareDateStale ? "settings.quotaResetMaybePassed" : "settings.quotaResetPending")
              : resetText,
        ]);
      }
      const extra = [];
      if (Number.isFinite(live?.extraUsedPct)) extra.push(t("pill.usedShort", { pct: live.extraUsedPct }));
      if (live?.extraLeft != null && live.extraLeft !== "") extra.push(live.extraLeft);
      if (extra.length) rows.push([t("pill.extra"), extra.join(" · ")]);
      if (quota.busy) rows.push([t("pill.activity"), formatAccountLabel(quota.busy, hideIdentity)]);
      if (error) rows.push([t("pill.error"), formatAccountLabel(error, hideIdentity)]);
      const openTip = (event) => {
        cancelClose();
        setTip(event.currentTarget.getBoundingClientRect());
      };

      return h("span", {
        className: "muse-pill", "data-state": state, tabIndex: 0, ref: trigger,
        "aria-describedby": tip ? tipId : undefined,
        onMouseEnter: openTip, onFocus: openTip, onClick: openTip,
        onMouseLeave: scheduleClose, onBlur: () => setTip(undefined),
      },
        h("span", { className: "muse-pill-label" }, t("pill.label")),
        h(UsageMeter, { pct }),
        h("span", { className: "muse-pill-value" }, text),
        quota.busy && h("span", null, t("pill.busy")),
        quota.showLabel && activeAccount && h("span", { className: "muse-pill-acct" }, "· " + activeLabel),
        h(Tooltip, { id: tipId, anchor: tip, title: t("pill.label") + " " + t("settings.scope"),
          status, pct, state, rows, onMouseEnter: cancelClose, onMouseLeave: scheduleClose,
          updated: live?.at && t("pill.updated") + " · " + relativeTime(live.at, locale) }),
      );
    }

    function ThreadPicker({ ctx, sessionId }) {
      useStyleTag();
      const locale = useLocale(ctx);
      const tr = (zh, en) => String(locale).toLowerCase().startsWith("zh") ? zh : en;
      const [view, setView] = useState();
      const [open, setOpen] = useState(false);
      const [query, setQuery] = useState("");
      const [url, setUrl] = useState("");
      const [title, setTitle] = useState("");
      const [accountId, setAccount] = useState("");
      const [error, setError] = useState("");
      const [busy, setBusy] = useState(false);
      const [hideIdentity] = useHideIdentity();
      const dialog = React.useRef(null);
      const trigger = React.useRef(null);
      const sequence = React.useRef(0);
      const request = useCallback(async (action = "list-threads", fields = {}) => {
        const seq = ++sequence.current;
        setError(""); setBusy(true);
        try {
          const data = await fetchJson(ACTION_PATH, { method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify({ action, sessionId, ...fields }) });
          if (data.error || !Array.isArray(data.threads)) throw new Error(data.error || "Muse unavailable");
          if (seq !== sequence.current) return;
          setView(data);
          if (action !== "list-threads") setOpen(false);
        } catch (e) {
          if (seq === sequence.current) setError(e.message);
        } finally { if (seq === sequence.current) setBusy(false); }
      }, [sessionId]);
      useEffect(() => {
        void request();
        return () => { sequence.current++; };
      }, [request]);
      useEffect(() => {
        if (!open || !dialog.current) return;
        const node = dialog.current;
        node.showModal();
        node.querySelector('input[type="search"]')?.focus();
        const place = () => {
          const rect = trigger.current.getBoundingClientRect();
          node.style.left = Math.max(8, Math.min(rect.right - node.offsetWidth, innerWidth - node.offsetWidth - 8)) + "px";
          const above = rect.top > innerHeight - rect.bottom;
          node.style.maxHeight = Math.max(60, Math.min(460, (above ? rect.top : innerHeight - rect.bottom) - 12)) + "px";
          node.style.top = above ? "auto" : rect.bottom + 4 + "px";
          node.style.bottom = above ? innerHeight - rect.top + 4 + "px" : "auto";
        };
        place(); window.addEventListener("resize", place);
        return () => { window.removeEventListener("resize", place); node.close(); trigger.current?.focus(); };
      }, [open]);
      const chosen = view?.threads.find(row => row.key === view.selected);
      const label = tr("Muse 对话", "Muse conversations");
      const accounts = view?.accounts ?? [];
      const account = accountId || accounts[0]?.id || "";
      const accountObj = id => accounts.find(a => a.id === id);
      const accountLabel = id => {
        const entry = accountObj(id);
        if (!entry) return id;
        const displayLabel = formatAccountLabel(entry.label, hideIdentity);
        const real = entry.identityConfirmed === false ? undefined : formatAccountIdentity(entry.identity, hideIdentity);
        return real ? `${displayLabel} (${real.primary})` : displayLabel;
      };
      const accountSearch = id => {
        const entry = accountObj(id);
        if (!entry) return id;
        const displayLabel = formatAccountLabel(entry.label, hideIdentity);
        if (entry.identityConfirmed === false) return displayLabel;
        if (hideIdentity) {
          const real = formatAccountIdentity(entry.identity, true);
          return [displayLabel, real?.primary].filter(Boolean).join(" ");
        }
        return [entry.label, entry.identity?.email, entry.identity?.handle, entry.identity?.displayName]
          .filter(Boolean)
          .join(" ");
      };
      const threads = (view?.threads ?? []).filter(row =>
        (row.title + " " + accountSearch(row.accountId)).toLowerCase().includes(query.trim().toLowerCase()));
      const choose = key => request("select-thread", { key });
      const choice = (key, title, subtitle) => h("button", { type: "button", key: key ?? "auto",
        className: "muse-thread-choice", disabled: busy, "aria-pressed": !!view && view.selected === key,
        onClick: () => choose(key) }, h("strong", null, (view && view.selected === key ? "✓ " : "") + title), h("small", null, subtitle));
      return h(React.Fragment, null,
        h("button", { type: "button", ref: trigger, className: "muse-thread-trigger", "data-pinned": !!chosen,
          title: chosen ? label + " · " + chosen.title : label, "aria-label": label + (chosen ? " · " + chosen.title : ""),
          "aria-haspopup": "dialog", "aria-expanded": open,
          onClick: () => { setQuery(""); setUrl(""); setTitle(""); setOpen(true); void request(); } },
          h("svg", { viewBox: "0 0 24 24", width: 17, height: 17, fill: "none", stroke: "currentColor",
            strokeWidth: 1.6, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true },
            h("path", { d: "M20 11a7 7 0 0 1-7 7H8l-5 3 1.4-5A7 7 0 0 1 10 4h3a7 7 0 0 1 7 7Z" }),
            h("path", { d: "M8 9h7M8 12.5h4" })), h("span", null, chosen ? chosen.title : "Muse")),
        open && require("react-dom").createPortal(h("dialog", { ref: dialog, className: "muse-thread-menu",
          "aria-label": label, onCancel: () => setOpen(false), onClick: event => {
            if (event.target !== dialog.current) return;
            const r = dialog.current.getBoundingClientRect();
            if (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom) setOpen(false);
          } },
          h("header", null, h("strong", null, label), h("button", { type: "button", onClick: () => setOpen(false),
            "aria-label": tr("关闭", "Close") }, "×")),
          h("input", { type: "search", autoFocus: true, placeholder: tr("搜索标题或账号", "Search title or account"),
            "aria-label": tr("搜索对话", "Search conversations"), value: query, onChange: e => setQuery(e.target.value) }),
          choice(null, tr("自动选择", "Automatic"), tr("新作品开新对话，续改沿用原作品", "New work starts fresh. Edits follow their source.")),
          threads.map(row => choice(row.key, row.title, accountLabel(row.accountId) + " · " + relativeTime(row.updatedAt, locale))),
          !threads.length && h("p", null, busy ? tr("正在读取…", "Loading…") : tr("没有匹配的对话", "No matching conversations")),
          h("details", null, h("summary", null, tr("通过 Muse 对话链接添加", "Add a Muse conversation link")),
            h("form", { onSubmit: event => { event.preventDefault(); void request("import-thread", { url: url.trim(), title: title.trim(), accountId: account }); } },
              h("select", { value: account, onChange: e => setAccount(e.target.value), "aria-label": tr("原对话的账号", "Original account") },
                accounts.map(a => {
                  const displayLabel = formatAccountLabel(a.label, hideIdentity);
                  const real = a.identityConfirmed === false ? undefined : formatAccountIdentity(a.identity, hideIdentity);
                  return h("option", { key: a.id, value: a.id }, real ? `${displayLabel} (${real.primary})` : displayLabel);
                })),
              h("input", { type: "url", required: true, value: url, placeholder: "https://muse.ai/thread/…",
                "aria-label": tr("Muse 对话链接", "Muse conversation URL"), onChange: e => setUrl(e.target.value) }),
              h("input", { value: title, maxLength: 96, placeholder: tr("对话名称（可选）", "Conversation name (optional)"),
                "aria-label": tr("对话名称", "Conversation name"), onChange: e => setTitle(e.target.value) }),
              h("button", { disabled: busy || !account || !url.trim() }, tr("添加并切换", "Add and select")))),
          error && h("p", { role: "alert" }, error)), document.body));
    }

    /* ---------------- settings card ---------------- */

    /**
     * One account, as a row that can be scanned rather than read.
     *
     * The previous shape printed four facts at equal weight in one line — quota,
     * plan, reset, "updated N ago", "last used N ago" — so nothing stood out and two
     * of them ("updated" and "last used") said nearly the same thing. A settings
     * page is scanned for one question first ("which account can run, and how much
     * has it got left"), so:
     *
     *   - the **percentage is a number**, set apart and coloured by how much is
     *     left, because it is the one figure a user comes here to read;
     *   - the secondary facts collapse to one quiet line, with the redundant
     *     timestamps merged into a single "last used";
     *   - the actions split into the one that matters (sign in / verify, depending
     *     on state) and a "more" disclosure for maintenance and deletion.
     */
    function ruleStatus(receipt, zh) {
      if (!receipt) return zh ? "无设置记录" : "No recorded operation";
      const set = receipt.action === "set";
      const op = set ? (zh ? "设置" : "Set") : (zh ? "移除" : "Remove");
      const labels = {
        set: zh ? "Muse 已确认设置" : "Muse confirmed saving",
        removed: zh ? "Muse 已确认移除" : "Muse confirmed removal",
        absent: zh ? "Muse 表示未找到此规则" : "Muse reported rule not found",
        refused: zh ? "Muse 表示无法保存" : "Muse reported it could not save",
        "not-sent": zh ? op + "未发送" : op + " request not sent",
        unconfirmed: zh ? op + "待确认" : op + " unconfirmed",
      };
      return labels[receipt.outcome] || op;
    }

    function RuleSettings({ rule, title, description, enabled, locale, pending, save }) {
      const zh = String(locale).toLowerCase().startsWith("zh");
      return h("section", { className: "muse-foot" },
        h("label", { className: "muse-foot-row" },
          h("strong", null, title),
          h("input", { type: "checkbox", checked: enabled === true,
            disabled: pending !== undefined, onChange: e => save(e.target.checked) })),
        h("p", { className: "muse-meta" }, description),
        h("details", null, h("summary", null, zh ? "查看将写入的完整规则" : "View the complete rule"),
          h("p", null, rule.name), h("p", null, rule.text),
          h("p", { className: "muse-meta" }, zh ? "移除时只引用规则名称，要求 Muse 不复述内容。主聊天中的历史消息会保留。"
            : "Removal identifies the rule by name and asks Muse not to repeat it. Existing chat messages remain.")));
    }

    function AccountRuleActions({ title, state, suffix, button, zh, locale, pending, importable }) {
      const latest = state?.latest;
      const confirmed = state?.lastConfirmed;
      const canRemove = state?.possiblyPresent;
      return h("section", null,
        h("strong", null, title),
        h("span", { className: "muse-meta" }, " · " + ruleStatus(latest, zh)),
        h("div", { className: "muse-card-actions" },
          (latest?.outcome === "unconfirmed" || importable && !latest) && button(`recheck-${suffix}`, zh ? "重新读取回执" : "Check chat receipt"),
          latest?.outcome !== "set" && button(`set-${suffix}`, latest ? (zh ? "重新设置规则" : "Set rule again") : (zh ? "设置规则" : "Set rule")),
          (canRemove || importable && !latest || latest?.action === "remove" && latest.outcome === "unconfirmed") &&
            button(`remove-${suffix}`, zh ? "移除此规则" : "Remove this rule")),
        [`set-${suffix}`, `remove-${suffix}`, `recheck-${suffix}`].includes(pending) &&
          h("p", { role: "status", className: "muse-meta" }, pending === `recheck-${suffix}`
            ? (zh ? "正在主聊天中查找已有回执…" : "Checking main chat for an existing receipt…")
            : (zh ? "正在处理规则请求，等待 Muse 主聊天回执…" : "Processing the rule request and waiting for Muse’s reply…")),
        latest && h("details", { className: "muse-rule-receipt" },
          h("summary", null, (latest.importedPrompt ? (zh ? "从主聊天读取于 · " : "Read from main chat · ") : (zh ? "查看回执 · " : "View receipt · ")) + new Date(latest.at).toLocaleString(locale)),
          h("p", null, ruleStatus(latest, zh)),
          h("p", { style: { whiteSpace: "pre-wrap", overflowWrap: "anywhere" } }, latest.reply ||
            (zh ? "未收到可确认的回复。" : "No attributable reply received.")),
          latest.delivered && h("p", { className: "muse-meta" }, zh ? "主聊天中已看到规则请求。" : "Request found in main chat."),
          latest.checkedAt && h("p", { className: "muse-meta" },
            (zh ? "最近核对主聊天 · " : "Main chat checked · ") + new Date(latest.checkedAt).toLocaleString(locale)),
          latest.legacyHistory && h("p", { className: "muse-meta" }, zh ? "旧请求没有编号，回执对应主聊天中可核对的操作，原点击是否送达仍待确认。" : "This older request had no ID. The receipt describes the operation found in main chat. Delivery of the original click is unknown."),
          latest.detail && h("p", { className: "muse-meta" }, latest.detail),
          confirmed && confirmed.at !== latest.at && h("div", { className: "muse-meta" },
            (zh ? "上次明确回执 · " : "Last confirmed status · ") + new Date(confirmed.at).toLocaleString(locale) +
            " · " + ruleStatus(confirmed, zh), h("p", null, confirmed.reply))));
    }

    function AccountRow({ account, t, locale, busy, pending, pendingAccount, onAction, hasVideoRule, hideIdentity }) {
      const [confirming, setConfirming] = useState(false);
      const [renaming, setRenaming] = useState(false);
      const [renameDraft, setRenameDraft] = useState("");
      const statusText = t(`settings.status.${account.status}`);
      const statusTone =
        account.status === "ready" && account.usable ? "ok" : account.status === "needs-login" ? "bad" : "warn";

      const zh = String(locale).toLowerCase().startsWith("zh");
      const latest = account.memoryRule?.latest;
      const rowPending = pendingAccount === account.id ? pending : undefined;
      const probe = account.probe;
      const probeNode =
        probe !== undefined && probe.checkedAt !== undefined
          ? h(
              "span",
              {
                className: `muse-tag muse-tag--${
                  probe.ok === true ? (probe.formatMismatch ? "warn" : "ok") : "bad"
                }`,
                title: probe.note ?? "",
              },
              `${
                probe.ok === true
                  ? probe.formatMismatch
                    ? t("settings.probe.format")
                    : t("settings.probe.ok")
                  : probe.code === "PROBE_INCOMPLETE" || probe.code === "PROBE_TIMEOUT"
                    ? t("settings.probe.timeout")
                    : t("settings.probe.failed")
              } \u00B7 ${relativeTime(probe.checkedAt, locale)}`,
            )
          : h("span", { className: "muse-meta" }, t("settings.probe.never"));

      const quota = account.quotaLive?.ok ? account.quotaLive : account.quota;
      const hasQuota = Number.isFinite(quota?.usedPct);
      const resetPassed = isQuotaResetPassed(quota);
      const bareDateStale = isBareDateResetStale(quota);
      const bareDateUnverified = isBareDateUnverified(quota);
      const unconfirmedPeriod = resetPassed || bareDateUnverified;
      const isQuotaStale = Boolean(quota?.stale || unconfirmedPeriod);
      const resetText = formatQuotaReset(quota, locale);
      const tone = !hasQuota
        ? "none"
        : unconfirmedPeriod
          ? "stale"
          : quota.usedPct >= 100
            ? "full"
            : quota.usedPct >= 80
              ? "high"
              : "ok";
      const [expanded, setExpanded] = useState(false);
      const detailsId = React.useId();
      const stateLabel = account.status === "ready" && !account.usable
        ? account.usableReason || t("settings.availability") : statusText;
      const disabled = pending !== undefined;
      const button = (action, label, options) =>
        h(
          "button",
          {
            type: "button",
            className: `muse-btn${options?.primary ? " muse-btn--primary" : ""}${
              options?.danger ? " muse-btn--danger" : ""
            }`,
            disabled: disabled || (busy && action !== "quit-browser"),
            onClick: () => onAction(action, account.id),
          },
          label,
        );

      /**
       * The one action this account most likely needs.
       *
       * A never-signed-in account needs a window; a ready one needs verification
       * only when something looks wrong; a signed-out one needs to sign in again.
       * Everything else is maintenance and goes behind "more".
       */
      const needsSignIn = account.status === "new" || account.status === "needs-login";
      /**
       * A working account has no primary action.
       *
       * Verification already happened — the row says 可用 — so making "verify" the loudest
       * control asks the user to redo something that succeeded. Signing in is the only state
       * that genuinely blocks work, and that is the only one that gets the filled button.
       */
      const primaryAction = needsSignIn
        ? button("login", pending === "login" ? t("settings.loginPending") : t("settings.login"), {
            primary: true,
          })
        : null;

      const displayAccountLabel = formatAccountLabel(account.label || account.id, hideIdentity);
      const formattedIdentity = formatAccountIdentity(account.identity, hideIdentity);
      const isIdentityUnconfirmed = account.status === "ready" &&
        (account.identityConfirmed === false || account.identity?.confirmed === false);
      const duplicateLabels = Array.isArray(account.duplicateOf) && account.duplicateOf.length > 0
        ? account.duplicateOf.map((entry) => formatAccountLabel(entry.label || entry.id, hideIdentity)).join(zh ? "、" : ", ")
        : "";
      let realAccountLine = null;
      if (rowPending === "read-identity") {
        realAccountLine = h("div", { className: "muse-real-account muse-real-account--muted" },
          h("span", { className: "muse-real-account-text" }, t("settings.readingIdentity")));
      } else if (formattedIdentity) {
        const text = account.status === "needs-login"
          ? t("settings.lastSignedIn", { account: formattedIdentity.text })
          : isIdentityUnconfirmed
            ? t("settings.lastObserved", { account: formattedIdentity.text })
            : formattedIdentity.text;
        const muted = account.status === "needs-login" || isIdentityUnconfirmed;
        realAccountLine = h("div", {
          className: `muse-real-account${muted ? " muse-real-account--muted" : ""}`,
          title: muted ? text : formattedIdentity.title,
        },
        h("span", { className: "muse-real-account-text" }, text),
        isIdentityUnconfirmed && h("button", {
          type: "button",
          className: "muse-text-btn",
          disabled: disabled || busy,
          onClick: () => void onAction("read-identity", account.id),
        }, t("settings.reverifyIdentity")));
      } else if (account.status === "ready") {
        realAccountLine = h("div", {
          className: "muse-real-account muse-real-account--muted",
          title: t("settings.identityUnknownHint"),
        },
        h("span", { className: "muse-real-account-text" }, t("settings.identityUnknown")),
        h("button", {
          type: "button",
          className: "muse-text-btn",
          disabled: disabled || busy,
          onClick: () => void onAction("read-identity", account.id),
        }, t("settings.readIdentity")));
      }
      const saveRename = async () => {
        const trimmed = renameDraft.trim();
        if (!trimmed || trimmed === (account.label || account.id)) {
          setRenaming(false);
          return;
        }
        const ok = await onAction("rename", account.id, { label: trimmed });
        if (ok) setRenaming(false);
      };

      return h("article", { className: "muse-account" },
        h("div", { className: "muse-account-top" },
          h("div", { className: "muse-identity-col" },
            h("div", { className: "muse-identity" },
              h("button", { type: "button", className: "muse-name muse-disclosure", "aria-expanded": expanded,
                "aria-controls": expanded ? detailsId : undefined, title: t(expanded ? "settings.closeDetails" : "settings.manage"),
                onClick: () => { setExpanded(!expanded); setConfirming(false); setRenaming(false); } }, displayAccountLabel),
              account.selected && h("span", { className: "muse-chip", title: t("settings.selectedHint") }, t("settings.selected")),
              h("span", { className: "muse-state", "data-tone": statusTone }, stateLabel),
              duplicateLabels && h("span", { className: "muse-tag muse-tag--warn", title: t("settings.duplicateAccountHint") },
                t("settings.duplicateAccount", { labels: duplicateLabels }))),
            realAccountLine),
          primaryAction),
        h("div", { className: "muse-allowance", "data-tone": tone },
          h("div", { className: "muse-allowance-line" },
            h("span", null, t("settings.scope")),
            hasQuota
              ? h("strong", null, t(unconfirmedPeriod ? "pill.previous" : "pill.usedShort", { pct: quota.usedPct }))
              : h("span", { className: "muse-meta" }, t(needsSignIn ? "settings.signInForQuota" : "settings.quotaNeverShort")),
            !unconfirmedPeriod && tone === "high" && h("span", { className: "muse-meta" }, t("settings.quotaHigh")),
            !unconfirmedPeriod && tone === "full" && h("span", { className: "muse-meta" }, t("settings.quotaFull")),
            isQuotaStale && h("span", { className: "muse-meta" }, t("settings.quotaStale")),
            !needsSignIn && h("button", { type: "button", className: "muse-text-btn", disabled: disabled || busy,
              onClick: () => onAction("refresh-quota", account.id) }, t("settings.refreshShort"))),
          hasQuota && h("progress", { max: 100, value: quota.usedPct, "aria-label": t("settings.scope") })),
        h("div", { className: "muse-account-meta" },
          normalizePlanLabel(quota?.plan) && h("span", null, normalizePlanLabel(quota?.plan)),
          resetText && h("span", null,
            t(bareDateUnverified ? "settings.quotaResetRecorded" : "settings.quotaReset") + " " + (
              resetPassed
                ? resetText + " · " + t("settings.quotaResetPassed")
                : bareDateUnverified
                  ? resetText + " · " + t(bareDateStale ? "settings.quotaResetMaybePassed" : "settings.quotaResetPending")
                  : resetText
            )),
          account.running && h("span", null, t("settings.running")),
          probe?.checkedAt && probeNode,
          h("span", null, (zh ? "旁聊规则 · " : "Side-chat rule · ") + ruleStatus(latest, zh))),
        quota?.error && h("p", { className: "muse-warning" }, formatAccountLabel(quota.error, hideIdentity)),
        expanded && h("div", { id: detailsId, className: "muse-account-details" },
          h("div", { className: "muse-account-meta" },
            h("span", null, t("settings.lastUsed") + " " + (account.lastUsedAt ? relativeTime(account.lastUsedAt, locale) : t("settings.never"))),
            quota?.at && h("span", null, t("settings.updated") + " " + relativeTime(quota.at, locale)),
            !probe?.checkedAt && probeNode),
          probe?.note && h("p", { className: "muse-meta" }, probe.note),
          h(AccountRuleActions, { title: zh ? "旁聊独立" : "Independent side chats",
            state: account.memoryRule, suffix: "memory-rule", button, zh, locale, pending: rowPending }),
          hasVideoRule && h(AccountRuleActions, { title: zh ? "视频原片优先" : "Original video first",
            state: account.videoRule, suffix: "video-rule", button, zh, locale, pending: rowPending, importable: true }),
          renaming && h("div", { className: "muse-rename-row" },
            h("input", {
              className: "muse-input",
              value: renameDraft,
              maxLength: 60,
              placeholder: t("settings.renamePlaceholder"),
              "aria-label": t("settings.label"),
              autoFocus: true,
              disabled,
              onChange: (event) => setRenameDraft(event.target.value),
              onKeyDown: (event) => {
                if (event.key === "Enter" && !disabled) void saveRename();
                else if (event.key === "Escape") setRenaming(false);
              },
            }),
            h("button", {
              type: "button",
              className: "muse-btn muse-btn--primary",
              disabled: disabled || renameDraft.trim() === "" || renameDraft.trim() === (account.label || account.id),
              onClick: () => void saveRename(),
            }, t("settings.save")),
            h("button", {
              type: "button",
              className: "muse-btn",
              disabled,
              onClick: () => setRenaming(false),
            }, t("settings.cancel"))),
          h("div", { className: "muse-card-actions" },
            !renaming && h("button", {
              type: "button",
              className: "muse-btn",
              disabled,
              onClick: () => { setRenameDraft(account.label || account.id); setRenaming(true); },
            }, t("settings.rename")),
            !needsSignIn && button(
              "read-identity",
              rowPending === "read-identity"
                ? t("settings.readingIdentity")
                : t(formattedIdentity ? "settings.refreshIdentity" : "settings.readIdentity"),
            ),
            button("open-browser", t("settings.openBrowser")), !needsSignIn && button("verify", t("settings.verify")),
            button("probe", t("settings.test")), !account.selected && button("select", t("settings.select")),
            account.running && button("quit-browser", t("settings.quit")),
            !confirming && h("button", { type: "button", className: "muse-text-btn muse-danger", disabled: disabled || busy,
              onClick: () => setConfirming(true) }, t("settings.remove"))),
          confirming && h("div", { className: "muse-confirm" },
            h("p", null, t("settings.removeConfirm", { label: displayAccountLabel })),
            button("remove", t("settings.remove"), { danger: true }),
            h("button", { type: "button", className: "muse-btn", onClick: () => setConfirming(false) }, t("settings.cancel")))),
      );
    }

    /**
     * What the account has been generating, and what it cost.
     *
     * The journal already held this; the page never showed it, so a user could not
     * see which account paid for which picture, or what a video costs relative to an
     * image. Costs are shown per task and summarised for the last week, because the
     * weekly allowance is the budget that expires.
     */
    function RecordThumbnail({ task }) {
      const [unavailable, setUnavailable] = useState(false);
      const video = task.kind === "video";
      return h("span", { className: "muse-thumb", "aria-hidden": "true" },
        !video && task.media && !unavailable
          ? h("img", { src: MEDIA_BASE + encodeURIComponent(task.media), loading: "lazy", alt: "", onError: () => setUnavailable(true) })
          : h("svg", { width: 19, height: 19, viewBox: "0 0 24 24", stroke: "currentColor",
              fill: "none", strokeWidth: 1.5, strokeLinejoin: "round", strokeLinecap: "round" },
              video ? h("path", { d: "M3 6h12v12H3z M15 10l6-3v10l-6-3" }) :
                h("path", { d: "M3 4h18v16H3z M4 17l5-5 4 4 3-3 4 4 M15 8h.01" })));
    }

    function GalleryImage({ item, index, total, t, locating, revealFile }) {
      const [failed, setFailed] = useState(false);
      const src = item.media && MEDIA_BASE + encodeURIComponent(item.media);
      const number = (index + 1) + "/" + total;
      return h("figure", null,
        src && !failed && h("img", { src, loading: "lazy", alt: number, onError: () => setFailed(true) }),
        h("figcaption", { className: "muse-meta" }, number,
          item.width && item.height ? " · " + item.width + "×" + item.height : "",
          item.previewOnly ? " · " + t("settings.previewOnly") : "",
          !src || failed ? " · " + (item.error || t("settings.mediaMissing")) : ""),
        src && h("div", { className: "muse-record-actions" },
          h("button", { type: "button", className: "muse-text-btn", onClick: () => revealFile(index),
            disabled: locating, title: item.filePath }, t("settings.locateFile")),
          h("a", { href: src, download: item.media }, t(item.previewOnly ? "settings.savePreview" : "settings.saveImage"))));
    }

    function HistoryRecord({ task, t, locale, refresh, hideIdentity }) {
      const [open, setOpen] = useState(false);
      const [failed, setFailed] = useState(false);
      const [locating, setLocating] = useState(false);
      const [locationError, setLocationError] = useState("");
      const [action, setAction] = useState("");
      const [confirmClose, setConfirmClose] = useState(false);
      const fileInput = React.useRef(null);
      const [receipt, setReceipt] = useState("");
      const gallery = task.outputs?.length > 1;
      const followUp = (!gallery && task.missingFile) || task.state === "unknown" || task.state === "generated-unsaved";
      async function resolveTask(name, file) {
        setAction(name);
        setReceipt("");
        setLocationError("");
        try {
          const result = file
            ? await fetchJson("/plugins/dsh-muse-media/task-file?taskId=" + encodeURIComponent(task.id),
              { method: "POST", headers: { "content-type": "application/octet-stream" }, body: file })
            : await fetchJson(ACTION_PATH, { method: "POST", headers: { "content-type": "application/json" },
              body: JSON.stringify({ action: name, taskId: task.id }) });
          if (!result.ok) throw new Error(result.error || t("settings.actionFailed"));
          if (name === "rescan-images") setReceipt(t("settings.rescanned", { count: result.outputCount, added: result.added }));
          setConfirmClose(false);
          await refresh();
        } catch (error) { setLocationError(error.message); }
        finally { setAction(""); }
      }
      async function revealFile(index) {
        setLocating(true);
        setLocationError("");
        try {
          const result = await fetchJson(ACTION_PATH, { method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify({ action: "reveal-task-file", taskId: task.id, index }) });
          if (!result.ok) throw new Error(result.error || t("settings.mediaMissing"));
        } catch (error) { setLocationError(error.message); }
        finally { setLocating(false); }
      }
      const kind = t("settings." + (task.kind === "video" ? "video" : "image"));
      const title = task.prompt || task.media || kind;
      const taskAccountLabel = formatAccountLabel(task.account, hideIdentity);
      const meta = [kind, taskAccountLabel, relativeTime(task.at, locale)].filter(Boolean);
      const details = [];
      const realAccount = formatAccountIdentity(task.accountIdentity, hideIdentity);
      if (realAccount) details.push([t("pill.realAccount"), realAccount.text]);
      if (Number.isFinite(task.durationMs)) {
        details.push([t("settings.duration"), Math.round(task.durationMs / 1000) + " " + t("settings.seconds")]);
      }
      if (Number.isFinite(task.quotaBefore) && Number.isFinite(task.quotaAfter)) {
        details.push([t("settings.weeklyReadings"), task.quotaBefore + "% → " + task.quotaAfter + "%"]);
      }
      if (gallery || (task.state === "delivered" && task.expectedCount > 1)) {
        const saved = task.outputs?.filter(item => item.media).length ?? (task.media ? 1 : 0);
        meta.unshift(saved + "/" + Math.max(task.outputs?.length ?? 0, task.expectedCount ?? 0));
      }
      if (!gallery && task.filePath) details.push([t("settings.filePath"), task.filePath]);
      if (task.references?.length) details.push([t("settings.refs"), task.references.join("、")]);
      if (task.resolvedBy) meta.push(t(task.resolvedBy === "local" ? "settings.fromLocal" : "settings.fromMuse"));
      const states = { delivered: "delivered", failed: "stateFailed", unknown: "stateUnknown", "generated-unsaved": "unsaved", closed: "closedTask" };
      const summary = [
        h(RecordThumbnail, { key: "thumb", task }),
        h("span", { key: "copy", className: "muse-record-copy" }, h("strong", null, title),
          h("span", { className: "muse-meta" }, meta.join(" · "))),
      ];
      const summaryLabel = t(task.media ? (open ? "settings.hidePreview" : "settings.preview") : "settings.recordDetails");
      return h("article", { className: "muse-record" },
        h("div", { className: "muse-record-head" },
          gallery || task.media || details.length || followUp
            ? h("button", { type: "button", className: "muse-record-summary muse-record-toggle",
                "aria-expanded": open, "aria-label": summaryLabel + " · " + title, title: summaryLabel,
                onClick: () => { setFailed(false); setOpen(!open); } }, ...summary)
            : h("div", { className: "muse-record-summary" }, ...summary),
          h("span", { className: "muse-state", "data-tone": task.state === "closed" ? "neutral" : task.partial || task.missingFile || task.previewOnly ? "warn" : task.state === "delivered" ? "ok" : task.state === "failed" ? "bad" : "warn" },
            task.partial ? t("settings.partial") : task.missingFile ? t("settings.fileMissing") : task.previewOnly ? (String(locale).startsWith("zh") ? "仅预览" : "Preview only") : t("settings." + (states[task.state] || "stateUnknown")))),
        (task.media || task.threadUrl) && h("div", { className: "muse-record-actions" },
          !gallery && task.media && h("button", { type: "button", className: "muse-text-btn", onClick: () => revealFile(),
            disabled: locating, title: task.filePath }, t("settings.locateFile")),
          !gallery && task.media && !failed && h("a", { href: MEDIA_BASE + encodeURIComponent(task.media), download: task.media },
            t(task.previewOnly ? "settings.savePreview" : task.kind === "video" ? "settings.saveVideo" : "settings.saveImage")),
          open && !followUp && task.canRescan && h("button", { type: "button", disabled: !!action, className: "muse-text-btn",
            onClick: () => resolveTask("rescan-images") }, t(action ? "settings.readingTask" : "settings.rescan")),
          !followUp && task.threadUrl && (task.previewOnly || open || locationError) && h("a", { href: task.threadUrl,
            target: "_blank", rel: "noopener noreferrer", title: taskAccountLabel }, t("settings.sourceChat"))),
        receipt && h("p", { className: "muse-meta", role: "status" }, receipt),
        locationError && h("p", { className: "muse-warning", role: "alert" }, locationError),
        open && followUp && h(React.Fragment, null,
          !task.recoverable && h("p", { className: "muse-meta" }, t("settings.noAnchor")),
          task.recoverable && task.legacyRecovery && h("p", { className: "muse-meta" }, t("settings.legacyRecovery")),
          h("div", { className: "muse-record-actions" },
            task.recoverable && h("button", { type: "button", disabled: !!action, className: "muse-text-btn",
              onClick: () => resolveTask("recover-task") }, t(action === "recover-task" ? "settings.readingTask" : "settings.recoverTask")),
            task.reviewable && h("button", { type: "button", disabled: !!action, className: "muse-text-btn",
              onClick: () => resolveTask("review-task") }, t("settings.reviewTask")),
            h("input", { type: "file", hidden: true, ref: fileInput, accept: task.kind === "video" ? ".mp4,.webm,.mov" : ".png,.jpg,.jpeg,.webp,.gif",
              onChange: event => { const file = event.target.files?.[0]; event.target.value = ""; if (file) void resolveTask("attach-task-file", file); } }),
            h("button", { type: "button", className: "muse-text-btn", disabled: !!action,
              onClick: () => fileInput.current?.click() }, t("settings.attachFile")),
            !task.missingFile && h("button", { type: "button", className: "muse-text-btn", disabled: !!action,
              onClick: () => confirmClose ? resolveTask("close-task") : setConfirmClose(true) },
            t(confirmClose ? "settings.confirmClose" : "settings.closeTask")),
            confirmClose && h("button", { type: "button", className: "muse-text-btn", disabled: !!action,
              onClick: () => setConfirmClose(false) }, t("settings.cancel")))),
        (task.state !== "delivered" || (open && task.resolvedBy)) && task.note &&
          h("p", { className: followUp || task.state === "failed" ? "muse-warning" : "muse-meta" }, formatAccountLabel(task.note, hideIdentity)),
        open && details.length > 0 && h("dl", { className: "muse-record-facts" },
          details.map(([label, value]) => h(React.Fragment, { key: label }, h("dt", null, label), h("dd", null, value)))),
        gallery && open && h("div", { className: "muse-gallery" },
          task.outputs.map((item, index) => h(GalleryImage, {
            key: index + ":" + item.media, item, index, total: task.outputs.length, t, locating, revealFile,
          }))),
        !gallery && task.media && open && h("div", { className: "muse-preview" },
          failed ? h("span", { role: "status", className: "muse-meta" }, t("settings.mediaMissing")) :
            h(task.kind === "video" ? "video" : "img", {
              className: "muse-preview-media", src: MEDIA_BASE + encodeURIComponent(task.media),
              controls: task.kind === "video", alt: task.kind === "image" ? title : undefined,
              onError: () => setFailed(true),
            })));
    }

    function HistorySection({ history, accounts, t, locale, refresh, hideIdentity, onToggleHideIdentity }) {
      const [filter, setFilter] = useState("all");
      const [accountFilter, setAccountFilter] = useState("all");
      const [limit, setLimit] = useState(8);
      // Determine whether any single slot holds tasks from multiple real
      // accounts (after an account switch). Never backfill a task's identity
      // from `live.identity`.
      const slotIdentitySets = new Map();
      for (const task of history) {
        const slotKey = task.accountId || task.account;
        if (!slotKey) continue;
        let set = slotIdentitySets.get(slotKey);
        if (!set) {
          set = new Set();
          slotIdentitySets.set(slotKey, set);
        }
        if (task.accountIdentityKey) set.add(task.accountIdentityKey);
      }
      const optionKeyFor = (task) => {
        const slotKey = task.accountId || task.account;
        if (!slotKey) return "";
        const ids = slotIdentitySets.get(slotKey);
        if (ids && ids.size > 1) return `${slotKey}|${task.accountIdentityKey || ""}`;
        return slotKey;
      };
      const accountOptions = (() => {
        const groups = new Map();
        const byId = new Map((accounts ?? []).map((entry) => [entry.id, entry]));
        for (const task of history) {
          const key = optionKeyFor(task);
          if (!key) continue;
          const live = task.accountId ? byId.get(task.accountId) : undefined;
          const label = formatAccountLabel(live?.label || task.account || key, hideIdentity);
          const real = formatAccountIdentity(task.accountIdentity, hideIdentity);
          const existing = groups.get(key);
          if (!existing) {
            groups.set(key, { label, primary: real?.primary, mixed: false });
          } else if (existing.primary !== real?.primary) {
            existing.mixed = true;
          }
        }
        return [...groups.entries()].map(([key, info]) => [
          key,
          !info.mixed && info.primary ? `${info.label} (${info.primary})` : info.label,
        ]);
      })();
      const activeAccountFilter = accountFilter !== "all" && accountOptions.some(([key]) => key === accountFilter)
        ? accountFilter
        : "all";
      const filtered = history.filter((task) => {
        if (activeAccountFilter !== "all" && optionKeyFor(task) !== activeAccountFilter) return false;
        return filter === "followUp"
          ? task.partial || task.missingFile || task.state === "unknown" || task.state === "generated-unsaved"
          : filter === "all" || task.kind === filter;
      });
      const hasHistoryIdentity = history.some((task) =>
        Boolean(task.accountIdentity) || containsSensitiveIdentifier(task.account));
      return h("section", { className: "muse-pane" },
        h("header", { className: "muse-list-head" },
          h("div", { className: "muse-list-label" },
            h("h4", null, t("settings.history")),
            h("span", { className: "muse-meta" }, t("settings.historyCount", { count: filtered.length }))),
          hasHistoryIdentity && onToggleHideIdentity && h("div", { className: "muse-list-actions" },
            h("button", {
              type: "button",
              className: "muse-btn muse-btn--quiet muse-privacy-toggle",
              "aria-pressed": hideIdentity,
              title: t("settings.privacyToggleHint"),
              onClick: onToggleHideIdentity,
            }, h(EyeIcon, { hidden: hideIdentity }), t(hideIdentity ? "settings.showIdentity" : "settings.hideIdentity")))),
        h("div", { className: "muse-filter-bar" },
          h("div", { className: "muse-filter", role: "group", "aria-label": t("settings.history") },
            ["all", "followUp", "image", "video"].map((key) => h("button", { type: "button", key, "aria-pressed": filter === key,
              onClick: () => { setFilter(key); setLimit(8); } }, t("settings." + key)))),
          accountOptions.length > 1 && h("select", {
            className: "muse-input muse-history-account",
            value: activeAccountFilter,
            "aria-label": t("settings.filterByAccount"),
            onChange: (event) => { setAccountFilter(event.target.value); setLimit(8); },
          },
          h("option", { value: "all" }, t("settings.allAccounts")),
          accountOptions.map(([key, label]) => h("option", { key, value: key }, label)))),
        filtered.length === 0 && h("p", { className: "muse-empty" }, t(history.length ? "settings.zeroFilter" : "settings.historyEmpty")),
        filtered.length > 0 && h("div", { className: "muse-records" }, filtered.slice(0, limit).map((task) =>
          h(HistoryRecord, { key: task.id, task, t, locale, refresh, hideIdentity }))),
        filtered.length > 8 && h("button", { type: "button", className: "muse-btn", onClick: () => setLimit(limit === 8 ? filtered.length : 8) },
          t(limit === 8 ? "settings.showAll" : "settings.less")));
    }

    /**
     * The settings that shape how the browser and the timeouts behave.
     *
     * Held as local draft state and written on one button, because these are values
     * whose effect the user cannot see immediately — a slider that saves on every
     * keystroke would restart the browser mid-typing.
     */
    function SettingsSection({ settings, draft, setDraft, dirty, diagnostics, paths, browser, t, pending, onSave, children }) {
      const value = (key) => (key in draft ? draft[key] : settings[key]);


      const fieldCopy = (label, hint) =>
        h(
          "span",
          { className: "muse-field-copy" },
          h("span", { className: "muse-field-label" }, label),
          hint === undefined ? null : h("span", { className: "muse-field-hint" }, hint),
        );

      const toggle = (key, label, hint) =>
        h(
          "label",
          { className: "muse-field" },
          fieldCopy(label, hint),
          h("input", {
            type: "checkbox",
            role: "switch",
            className: "muse-switch",
            checked: value(key) === true,
            onChange: (event) => setDraft({ ...draft, [key]: event.target.checked }),
          }),
        );

      const numberField = (key, label, hint, min, max) =>
        h(
          "label",
          { className: "muse-field" },
          fieldCopy(label, hint),
          h("input", {
            type: "number",
            className: "muse-input muse-input--num",
            value: String(value(key) ?? ""),
            min,
            max,
            required: true,
            onChange: (event) =>
              setDraft({ ...draft, [key]: event.target.value === "" ? "" : Number(event.target.value) }),
          }),
        );

      const saving = pending === "save-settings";
      return h("form", {
        className: "muse-pane",
        onSubmit: async (event) => {
          event.preventDefault();
          if (!dirty || pending || saving) return;
          if (await onSave(draft)) setDraft({});
        },
      },
        h("h4", null, t("settings.generationSettings")),
        h("fieldset", { className: "muse-fields", disabled: saving, "aria-label": t("settings.generationSettings") },
          toggle("showQuotaInComposer", t("settings.fieldPill"), t("settings.fieldPillHint")),
          toggle("autoSubmitRandomName", t("settings.fieldAutoSubmitRandomName"), t("settings.fieldAutoSubmitRandomNameHint"))),
        h("details", { className: "muse-fold" },
          h("summary", null, t("settings.execution")),
          h("fieldset", { className: "muse-fields", disabled: saving, "aria-label": t("settings.execution") },
            toggle("headlessAfterLogin", t("settings.fieldHeadless"), t("settings.fieldHeadlessHint")),
            numberField("idleReapSeconds", t("settings.fieldIdle"), t("settings.fieldIdleHint"), 0, 86400),
            numberField("maxLiveBrowsers", t("settings.fieldConcurrent"), t("settings.fieldConcurrentHint"), 0, 8),
            numberField("maxAccountsPerTask", t("settings.retryAccounts"), t("settings.retryHint"), 1, 5))),
        h("details", { className: "muse-fold" },
          h("summary", null, t("settings.timings")),
          h("fieldset", { className: "muse-fields", disabled: saving, "aria-label": t("settings.timings") },
            numberField("autoRefreshQuotaSeconds", t("settings.fieldRefresh"), t("settings.fieldRefreshHint"), 0, 86400),
            numberField("imageTimeoutSeconds", t("settings.fieldImageTimeout"), undefined, 30, 1800),
            numberField("videoTimeoutSeconds", t("settings.fieldVideoTimeout"), undefined, 60, 3600))),
        diagnostics === undefined
          ? null
          : h(
              "details",
              { className: "muse-fold muse-diag" },
              h("summary", null, t("settings.diagnostics")),
              h(
                "dl",
                null,
                [
                  [t("settings.diagState"), diagnostics.stateRoot],
                  [t("settings.browser"), browser?.path],
                  [t("settings.profiles"), paths?.profiles],
                  [t("settings.diagTasks"), String(diagnostics.taskCount ?? 0)],
                  [t("settings.diagMedia"), String(diagnostics.mediaCount ?? 0)],
                  [t("settings.diagBrowsers"), String(diagnostics.browserRunning ?? 0)],
                  [
                    t("settings.diagChrome"),
                    diagnostics.chromeSource === "config" ? t("settings.diagChromeConfig") : t("settings.diagChromeAuto"),
                  ],
                ].map(([key, val]) =>
                  h(
                    React.Fragment,
                    { key },
                    h("dt", null, key),
                    h("dd", null, String(val ?? "—")),
                  ),
                ),
              ),
            ),
        children,
        dirty && h("div", { className: "muse-savebar" },
          h("span", { role: "status" }, t("settings.pendingChanges")),
          h("button", { type: "button", className: "muse-btn", disabled: saving, onClick: () => setDraft({}) }, t("settings.discard")),
          h("button", { type: "submit", className: "muse-btn muse-btn--primary", disabled: saving || pending !== undefined }, t("settings.save"))),
      );
    }

    function DiskFooter({ snapshot, t, pending, confirmingMedia, setConfirmingMedia, onClear, onRevealMediaDir }) {
      if (snapshot === undefined) return null;
      const profileTotal = Object.values(snapshot.profileBytes ?? {}).reduce(
        (sum, value) => sum + (value ?? 0),
        0,
      );
      const hasMedia = (snapshot.mediaBytes ?? 0) > 0;

      return h(
        "div",
        { className: "muse-foot" },
        h("div", { className: "muse-list-head" }, h("h4", null, t("settings.disk")),
          h("button", { type: "button", className: "muse-btn", disabled: pending !== undefined, onClick: onRevealMediaDir }, t("settings.openMediaDir"))),
        h(
          "div",
          { className: "muse-foot-row" },
          h(
            "div",
            { className: "muse-foot-figs" },
            snapshot.profileBytes === undefined
              ? null
              : h(
                  "span",
                  { className: "muse-foot-fig" },
                  h("strong", null, formatBytes(profileTotal)),
                  h("span", null, t("settings.diskProfiles")),
                ),
            snapshot.mediaBytes === undefined
              ? null
              : h(
                  "span",
                  { className: "muse-foot-fig" },
                  h("strong", null, formatBytes(snapshot.mediaBytes)),
                  h("span", null, t("settings.diskMedia")),
                ),
          ),
          /**
           * Clearing media is offered, never automatic.
           *
           * The plugin does not delete delivered files on its own: each one cost real
           * quota and is linked from the conversation message that announced it, so
           * removing one breaks that message. The user decides — and since the action
           * cannot be undone, it takes a second click.
           */
          hasMedia
            ? h(
                "div",
                { className: "muse-foot-actions" },
                confirmingMedia
                  ? h(
                      React.Fragment,
                      null,
                      h("p", { className: "muse-meta", role: "status" }, t("settings.clearMediaHint")),
                      h(
                        "button",
                        {
                          type: "button",
                          className: "muse-btn muse-btn--danger",
                          disabled: pending !== undefined,
                          onClick: () => {
                            setConfirmingMedia(false);
                            onClear();
                          },
                        },
                        t("settings.clearMediaConfirm"),
                      ),
                      h(
                        "button",
                        {
                          type: "button",
                          className: "muse-btn muse-btn--quiet",
                          onClick: () => setConfirmingMedia(false),
                        },
                        t("settings.cancel"),
                      ),
                    )
                  : h(
                      "button",
                      {
                        type: "button",
                        className: "muse-btn muse-btn--quiet",
                        disabled: pending !== undefined,
                        title: t("settings.clearMediaHint"),
                        onClick: () => setConfirmingMedia(true),
                      },
                      t("settings.clearMedia"),
                    ),
              )
            : null,
        ),
      );
    }

    function MuseSettingsCard({ ctx }) {
      useStyleTag();
      const locale = useLocale(ctx);
      const zh = String(locale).toLowerCase().startsWith("zh");
      const t = React.useMemo(() => makeTranslate(locale), [locale]);
      const [snapshot, setSnapshot] = useState(undefined);
      const [label, setLabel] = useState("");
      const [pending, setPending] = useState(undefined);
      const [pendingAccount, setPendingAccount] = useState(undefined);
      const [notice, setNotice] = useState(undefined);
      /** Account whose sign-in window is open and whose session is being watched. */
      const [watching, setWatching] = useState(undefined);
      /** Media clearing is destructive and irreversible, so it takes two clicks. */
      const [confirmingMedia, setConfirmingMedia] = useState(false);
      /** The label field is hidden until someone asks to add an account. */
      const [adding, setAdding] = useState(false);
      /** Mask real account identifiers on screen for screenshots and recordings. */
      const [hideIdentity, toggleHideIdentity] = useHideIdentity();
      /**
       * Which pane is showing.
       *
       * Everything used to be one column — accounts, history, settings, diagnostics,
       * footer — separated by rules. That reads as a single very long form, and on a
       * 700px-wide settings panel it buries the account list under three sections a
       * user only visits occasionally. `settings.section` gives one page, so the split
       * has to live inside the component: three panes with one always visible.
       *
       * Accounts is the default because adding and signing in is what people open
       * this page to do.
       */
      const [pane, setPane] = useState("accounts");
      const [draft, setDraft] = useState({});
      const dirty = Object.keys(draft).some((key) => draft[key] !== snapshot?.settings?.[key]);

      const readVersion = React.useRef(0);
      const load = useCallback(async () => {
        const version = ++readVersion.current;
        try {
          const next = await fetchJson(ACCOUNTS_PATH);
          if (version === readVersion.current) setSnapshot(next);
        } catch (error) {
          if (version === readVersion.current) setNotice({ kind: "error", text: t("settings.readFailed") + String(error) });
        }
      }, [t]);

      useEffect(() => {
        void load();
        return () => { readVersion.current++; };
      }, [load]);

      useEffect(() => {
        if (pending !== undefined) return;
        let reading = false;
        const refresh = async () => {
          if (document.hidden || reading) return;
          reading = true;
          try { await load(); } finally { reading = false; }
        };
        const timer = setInterval(refresh, SETTINGS_INTERVAL_MS);
        document.addEventListener("visibilitychange", refresh);
        return () => {
          clearInterval(timer);
          document.removeEventListener("visibilitychange", refresh);
        };
      }, [load, pending]);

      /**
       * Watch an open sign-in window.
       *
       * The Host's `login` answers as soon as the window exists, because a
       * person may need minutes. So the card asks the Host's own authenticated
       * check every few seconds instead of leaving the user to press "verify"
       * after they already signed in.
       *
       * Two stopping conditions, both required:
       *   - the account turns usable, or
       *   - the window is gone. A person who closed the sign-in window decided
       *     not to sign in; the Host's `verify` never launches a browser, so
       *     continuing to poll cannot resurrect the window either.
       */
      useEffect(() => {
        if (watching === undefined) return undefined;
        let live = true;
        let tries = 0;
        let timer;
        const tick = async () => {
          if (!live) return;
          tries += 1;
          try {
            const result = await fetchJson(ACTION_PATH, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ action: "verify", accountId: watching }),
            });
            if (!live) return;
            if (result?.snapshot !== undefined) setSnapshot(result.snapshot);
            if (result?.ok === true) {
              setNotice({ kind: "ok", text: t("settings.status.ready") });
              setWatching(undefined);
              return;
            }
            const row = (result?.snapshot?.accounts ?? []).find((entry) => entry.id === watching);
            if (row !== undefined && row.running !== true) {
              setNotice({ kind: "warn", text: t("settings.loginClosed") });
              setWatching(undefined);
              return;
            }
          } catch {
            /* the user may still be on the sign-in page; keep waiting */
          }
          if (!live) return;
          if (tries >= LOGIN_WATCH_TRIES) {
            setWatching(undefined);
            return;
          }
          timer = setTimeout(tick, LOGIN_WATCH_INTERVAL_MS);
        };
        timer = setTimeout(tick, 2_500);
        return () => {
          live = false;
          clearTimeout(timer);
        };
      }, [watching, t]);

      const runAction = useCallback(
        async (action, accountId, extra) => {
          readVersion.current++;
          setPendingAccount(accountId);
          setPending(action);
          setNotice(undefined);
          try {
            const result = await fetchJson(ACTION_PATH, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ action, accountId, ...(extra ?? {}) }),
            });
            if (result?.snapshot !== undefined) setSnapshot(result.snapshot);
            /**
             * A settings save reports which keys landed.
             *
             * The Host validates and clamps each value, so a rejected field must not
             * look identical to a successful save.
             */
            if (action === "save-settings" && result !== undefined) {
              setNotice(
                result.ok === true
                  ? {
                      kind: "ok",
                      text: t("settings.saved"),
                    }
                  : { kind: "error", text: result.error ?? t("settings.actionFailed") },
              );
            } else if (action === "clear-media" && result !== undefined) {
              /**
               * Clearing media reports what happened, in numbers.
               *
               * "Nothing happened" and "it failed" must not look the same, and the
               * user needs to know their old links stopped working.
               */
              if (result.ok === false) {
                setNotice({
                  kind: "error",
                  text: t("settings.clearMediaFailed", {
                    removed: String(result.removed ?? 0),
                    failed: String(result.failed ?? 0),
                    error: String(result.error ?? ""),
                  }),
                });
              } else {
                setNotice({
                  kind: "ok",
                  text: t("settings.clearMediaDone", {
                    removed: String(result.removed ?? 0),
                    size: formatBytes(result.bytes ?? 0),
                  }),
                });
              }
            } else if (result !== undefined && result.ok === false) {
              setNotice({ kind: "error", text: result.error ?? t("settings.actionFailed") });
            } else if (action === "reveal-media") {
              /**
               * No banner for a successful open.
               *
               * Opening a folder is not an operation whose result belongs on this page — the window is the result. An earlier version printed the
               * path as a notice, which read as an error: a coloured strip at the top of a settings page is what the other failures use, so a
               * success wearing the same clothes is worse than silence.
               *
               * The failure path above still speaks, because a failed open leaves the user with nothing.
               */
            } else if (result?.receipt) {
              const r = result.receipt;
              setNotice({ kind: ["set", "removed", "absent"].includes(r.outcome) ? "ok" : "warn",
                text: ruleStatus(r, String(locale).toLowerCase().startsWith("zh")) });
            } else if (action === "probe" && result !== undefined) {
              setNotice({
                kind: result.ok === true ? (result.formatMismatch ? "warn" : "ok") : "error",
                text:
                  result.ok === true
                    ? `${result.formatMismatch ? t("settings.probe.format") : t("settings.probe.ok")} ${
                        Math.round((result.elapsedMs ?? 0) / 1000)
                      }${t("settings.seconds")}`
                    : result.note ?? t("settings.probe.failed"),
              });
            } else if (action === "login" && result !== undefined) {
              setNotice(
                result.ok === true
                  ? { kind: "ok", text: t("settings.status.ready") }
                  : { kind: "warn", text: result.note ?? t("settings.loginPending") },
              );
              // The window is up; watch it instead of asking the user to come
              // back and press a button.
              setWatching(result.ok === true ? undefined : accountId);
            } else if (action === "verify" && result !== undefined && result.verdict === "no-window") {
              setNotice({ kind: "warn", text: t("settings.loginClosed") });
            }
            await load();
            return result?.ok === true;
          } catch (error) {
            setNotice({ kind: "error", text: String(error) });
          } finally {
            setPending(undefined);
          }
        },
        [load, t, locale],
      );

      const busy = snapshot !== undefined && snapshot.busy !== undefined && snapshot.busy !== null;
      const accounts = snapshot === undefined ? [] : snapshot.accounts ?? [];

      return h(
        "div",
        { className: "muse-card" },
        h(
          "div",
          { className: "muse-head" },
          /**
           * The section heading belongs here.
           *
           * I removed it assuming the settings shell prints the section title above this slot.
           * It does not: the "Codex 订阅" line at the top of that page is drawn by that plugin
           * itself. So with no heading here, switching from another section into Muse lost a
           * line, and the pane started straight at the tabs.
           */
          h("h3", null,
            h(MuseNavIcon, { size: 24 }),
            t("settings.nav"),
            // The build that produced this pane, so a report can name it without digging through node_modules.
            snapshot?.version === undefined
              ? null
              : h("span", { className: "muse-version" }, t("settings.version", { version: snapshot.version })),),
        /**
         * Three panes, one visible.
         *
         * The page used to be a single column: accounts, then history, then settings,
         * then diagnostics, then the disk footer. On a settings panel that is one long
         * scroll, and the account list — the reason to open this page at all — ended up
         * above three sections most people visit once. Tabs keep the default view to
         * the thing that changes: which account runs.
         */
        snapshot === undefined
          ? null
          : h(
              "div",
              { className: "muse-tabs", role: "group", "aria-label": t("settings.nav") },
              [
                { id: "accounts", label: t("settings.paneAccounts") },
                { id: "history", label: t("settings.paneHistory") },
                { id: "advanced", label: t("settings.paneAdvanced") },
              ].map((entry) =>
                h(
                  "button",
                  {
                    key: entry.id,
                    type: "button",

                    className: "muse-tab",
                    "aria-pressed": pane === entry.id,
                    "data-active": pane === entry.id,
                    onClick: () => {
                      setPane(entry.id);
                      if (notice?.kind === "ok") setNotice(undefined);
                    },
                  },
                  entry.label,
                  entry.id === "advanced" && dirty && h("span", { className: "muse-unsaved", title: t("settings.pendingChanges"),
                    role: "img", "aria-label": t("settings.pendingChanges") }),
                ),
              ),
            ),
        ),
        busy ? h("div", { className: "muse-notice", "data-kind": "warn" }, t("settings.busy")) : null,
        notice !== undefined
          ? h("div", { className: "muse-notice", "data-kind": notice.kind }, notice.text)
          : null,
        snapshot !== undefined && (snapshot.unsent ?? []).length > 0
          ? h(
              "div",
              { className: "muse-notice", "data-kind": "warn" },
              `${t("settings.unsent")}: ${snapshot.unsent
                .map((task) => `${task.id} \u00B7 ${task.accountLabel ?? "?"} \u00B7 ${task.note ?? task.state}`)
                .join("; ")}`,
            )
          : null,
        /* ---- accounts pane ---- */
        pane !== "accounts"
          ? null
          : h(
              React.Fragment,
              null,
              h(
                "div",
                { className: "muse-section" },
                /**
                 * A header row, not a form.
                 *
                 * The label input used to sit permanently at the top of this pane, so opening
                 * the page to read the current account meant meeting an empty text field
                 * first. Adding an account is occasional; the list is what people come for.
                 * "New account" reveals the field in place, so the flow costs the same and the
                 * default view is the list.
                 */
                h(
                  "div",
                  { className: "muse-list-head" },
                  h("div", { className: "muse-list-label" }, h("h4", null, t("settings.accountsTitle")),
                    accounts.length > 0 && h("span", { className: "muse-meta", "aria-label": t("settings.accountCount", { count: accounts.length }) }, accounts.length)),
                  h("div", { className: "muse-list-actions" },
                    (accounts.some((account) => account.identity || containsSensitiveIdentifier(account.label)) ||
                      (snapshot?.history ?? []).some((task) => task.accountIdentity || containsSensitiveIdentifier(task.account))) && h(
                      "button",
                      {
                        type: "button",
                        className: "muse-btn muse-btn--quiet muse-privacy-toggle",
                        "aria-pressed": hideIdentity,
                        title: t("settings.privacyToggleHint"),
                        onClick: toggleHideIdentity,
                      },
                      h(EyeIcon, { hidden: hideIdentity }),
                      t(hideIdentity ? "settings.showIdentity" : "settings.hideIdentity"),
                    ),
                    h(
                      "button",
                      {
                        type: "button",
                        className: adding ? "muse-btn muse-btn--quiet" : "muse-btn muse-btn--primary",
                        disabled: pending !== undefined || busy,
                        "aria-expanded": adding === true,
                        onClick: () => {
                          setAdding((open) => open !== true);
                          setLabel("");
                        },
                      },
                      adding ? t("settings.cancel") : t("settings.addAccount"),
                    )),
                ),
                (adding || accounts.length === 0 || accounts.some(account => account.status === "new" || account.status === "needs-login")) &&
                  h("p", { className: "muse-meta" }, t("settings.regionHint")),
                adding
                  ? h(
                      "div",
                      { className: "muse-card-actions" },
                      h("input", {
                        className: "muse-input",
                        value: label,
                        placeholder: t("settings.addHint"),
                        "aria-label": t("settings.label"),
                        autoFocus: true,
                        onChange: (event) => setLabel(event.target.value),
                        onKeyDown: (event) => {
                          if (event.key !== "Enter" || pending !== undefined || busy) return;
                          void runAction("add", undefined, label.trim() === "" ? {} : { label });
                          setLabel("");
                          setAdding(false);
                        },
                      }),
                      h(
                        "button",
                        {
                          type: "button",
                          className: "muse-btn muse-btn--primary",
                          /**
                           * The label is optional, so this button is never disabled for being
                           * empty. Requiring a name made it grey and inert on a fresh card —
                           * the only state a new user sees first — while the Host derives
                           * `acc-N` anyway.
                           */
                          disabled: pending !== undefined || busy,
                          onClick: () => {
                            void runAction("add", undefined, label.trim() === "" ? {} : { label });
                            setLabel("");
                            setAdding(false);
                          },
                        },
                        pending === "add" ? t("settings.addPending") : t("settings.addAccount"),
                      ),
                    )
                  : null,
                snapshot?.memoryRule && h(RuleSettings, { rule: snapshot.memoryRule, locale, pending,
                  title: zh ? "为新账号自动设置旁聊独立规则（推荐）" : "Automatically set the side-chat rule for new accounts",
                  description: zh ? "首次登录时向 Muse 主聊天发送一次。同一旁聊仍可续改，关闭只影响后续新账号。" : "Request independent side chats on first sign-in. Edits can continue in the same chat. Turning this off affects future accounts.",
                  enabled: snapshot.settings.autoSetMemoryRule,
                  save: enabled => void runAction("save-settings", undefined, { settings: { autoSetMemoryRule: enabled } }) }),
                snapshot?.videoRule && h(RuleSettings, { rule: snapshot.videoRule, locale, pending,
                  title: zh ? "为新账号自动设置视频原片优先" : "Request the original video first for new accounts",
                  description: zh ? "请 Muse 先交付本轮第一版视频，说明偏差，等你要求后再返工。已有账号可在下方展开管理。关闭只影响后续新账号。" : "Ask Muse to deliver the first video, flag discrepancies and wait for your edits. Manage existing accounts below. Turning this off affects future accounts.",
                  enabled: snapshot.settings.autoSetVideoRule,
                  save: enabled => void runAction("save-settings", undefined, { settings: { autoSetVideoRule: enabled } }) }),
                snapshot === undefined
                ? h("p", null, "\u2026")
                : accounts.length === 0
                  ? // The steps live in the page head; repeating them here said the same
                    // thing twice in one screen.
                    h("p", { className: "muse-empty" }, t("settings.emptyAccount"))
                  : h(
                      "div",
                      { className: "muse-list" },
                      accounts.map((account) =>
                        h(AccountRow, {
                          key: account.id,
                          hasVideoRule: Boolean(snapshot.videoRule),
                          account,
                          t,
                          locale,
                          busy,
                          pending,
                          pendingAccount,
                          hideIdentity,
                          onAction: (action, accountId, extra) => runAction(action, accountId, extra),
                        }),
                      ),
                    ),
              ),
            ),
        /* ---- history pane ---- */
        pane === "history" && snapshot ? h(HistorySection, { history: snapshot.history ?? [], accounts, t, locale, refresh: load, hideIdentity, onToggleHideIdentity: toggleHideIdentity }) : null,
        /* ---- advanced pane ---- */
        pane !== "advanced"
          ? null
          : snapshot === undefined || snapshot.settings === undefined
            ? h("p", { className: "muse-meta" }, "\u2026")
            : h(
                SettingsSection, {
                  settings: snapshot.settings, draft, setDraft, dirty,
                  diagnostics: snapshot.diagnostics, paths: snapshot.paths, browser: snapshot.browser,
                  t,
                  pending,
                  onSave: (patch) => runAction("save-settings", undefined, { settings: patch }),
                },
                /** Disk, clearing and paths: maintenance, so they live with maintenance. */
                h(DiskFooter, {
                  snapshot,
                  t,
                  pending,
                  confirmingMedia,
                  setConfirmingMedia,
                  onClear: () => void runAction("clear-media"),
                  onRevealMediaDir: () => void runAction("reveal-media"),
                }),
              ),
        /**
         * A missing browser is stated on every pane: without one, nothing on this page
         * can work, so hiding it behind a tab would be the wrong trade.
         */
        snapshot !== undefined && snapshot.browser?.error !== undefined
          ? h(
              "div",
              { className: "muse-notice", "data-kind": "error" },
              h("strong", null, t("settings.noBrowser")),
              h("div", null, snapshot.browser.error),
              h("div", null, t("settings.noBrowserFix")),
            )
          : null,
      );
    }

    /* ---------------- plugin entry ---------------- */

    /**
     * Register both surfaces, plus the same card as its own settings page.
     *
     * `slots.inject` is the documented form: the callback's registrations are
     * disposed when the owning declaration collapses and reinstalled when it
     * returns, so the plugin survives a session switch in the composer.
     */
    function apply(ctx) {
      const Pill = (props) => h(MuseQuotaPill, { ...props, ctx });
      const Picker = props => props.sessionId ? h(ThreadPicker, { key: props.sessionId, sessionId: props.sessionId, ctx }) : null;
      ctx.slots.inject("conversation.input.right", () =>
        ctx.slots.register({ name: "conversation.input.right", id: "dsh-muse-thread-picker", order: 20 }, Picker));
      const Card = (props) => h(MuseSettingsCard, { ...props, ctx });

      ctx.slots.inject("conversation.composer.dock", () =>
        ctx.slots.register(
          { name: "conversation.composer.dock", id: "dsh-muse-media-quota", order: 12 },
          Pill,
        ),
      );

      ctx.slots.inject("plugins.bundle.config", () =>
        ctx.slots.register({ name: "plugins.bundle.config", key: SECTION_ID }, Card),
      );

      // The same card in the Plugins settings section, which is where a user
      // looks for a plugin's configuration without hunting for its bundle page.
      ctx.slots.inject("settings.section", () =>
        ctx.slots.register(
          {
            name: "settings.section",
            id: SECTION_ID,
            order: 36,
            label: () => makeTranslate(readLocale(ctx))("settings.nav"),
          },
          Card,
        ),
      );

      /**
       * The nav glyph, under the same id as the section.
       *
       * `settings.section.icon` is addressed by id — the shell renders it with
       * `{ only: row.id }` and silently keeps its default glyph when nothing matches
       * — so registering the section without an icon is why this plugin's entry
       * looked like every other unconfigured row. Both registrations are made in one
       * place so the id cannot drift apart.
       */
      ctx.slots.inject("settings.section.icon", () =>
        ctx.slots.register(
          {
            name: "settings.section.icon",
            id: SECTION_ID,
            order: 36,
          },
          MuseNavIcon,
        ),
      );
    }

    return { inject: ["slots", "locale"], apply };
  },
});
