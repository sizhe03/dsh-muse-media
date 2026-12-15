<p align="center">
  <img src="https://raw.githubusercontent.com/sizhe03/dsh-muse-media/main/icon.svg" width="76" height="76" alt="Muse 媒体">
</p>

<h1 align="center">Muse 媒体 · DeepSeek Harness</h1>

<p align="center">用自己的 Muse 账号生成图片和视频，在原对话里续改，把成品带回 DSH。</p>

<p align="center">
  <a href="https://www.npmjs.com/package/dsh-muse-media"><img src="https://img.shields.io/npm/v/dsh-muse-media.svg" alt="npm version"></a>
  <a href="https://www.npmjs.com/package/dsh-muse-media"><img src="https://img.shields.io/npm/dm/dsh-muse-media.svg" alt="npm downloads"></a>
  <a href="https://github.com/sizhe03/dsh-muse-media/actions/workflows/ci.yml"><img src="https://github.com/sizhe03/dsh-muse-media/actions/workflows/ci.yml/badge.svg" alt="CI status"></a>
  <a href="https://github.com/sizhe03/dsh-muse-media/blob/main/LICENSE"><img src="https://img.shields.io/npm/l/dsh-muse-media.svg" alt="license"></a>
  <a href="#安装与登录"><img src="https://img.shields.io/badge/DeepSeek%20Harness-plugin-2f6fed" alt="DeepSeek Harness"></a>
</p>

<p align="center">
  <a href="#安装与登录">安装</a> · <a href="https://github.com/sizhe03/dsh-muse-media/blob/main/docs/examples/cafe-portrait/README.md">人像</a> · <a href="#游戏美术与电商素材">游戏美术</a> · <a href="#找到原图和原视频">找回成品</a> · <a href="https://github.com/sizhe03/dsh-muse-media/releases/latest">版本说明</a> · <a href="https://github.com/sizhe03/dsh-muse-media/blob/main/README.en.md">English</a>
</p>

<p align="center">
  <a href="https://github.com/sizhe03/dsh-muse-media/blob/main/docs/examples/cafe-portrait/05.webp">
    <img src="https://raw.githubusercontent.com/sizhe03/dsh-muse-media/main/docs/examples/cafe-portrait/05.webp" width="520" alt="蓝调时刻，女孩手持亮屏手机回望镜头，身后是亮着暖灯的咖啡馆">
  </a>
</p>

<p align="center">
  <strong>咖啡馆门前的蓝调时刻 · 05</strong><br>
  从午后到傍晚，来自同一对话里的一次续改 · <a href="https://github.com/sizhe03/dsh-muse-media/blob/main/docs/examples/cafe-portrait/README.md">查看五张原图与逐轮提示词</a>
</p>

> [!NOTE]
> **[Muse 已在中国香港上线](https://apps.apple.com/hk/app/muse-from-meta/id6760173601)。** 中国大陆用户请在安装前先登录 [Muse 网页](https://muse.ai/)，分别试用需要的生图和视频功能，两项权限可能不同。

> [!TIP]
> **1.5.2 修复了 Windows 上打开对话时的周期性卡顿。** 更新并重启 DSH 后，插件会在后台清理残留的只读参考图副本，保留原图和生成结果。DSH 0.3 系列从 rc.1 起按范围匹配，后续 RC 可直接通过版本检查。

---

## 视频示例 · 同一张人像，两种镜头效果

先生成静态图片。下一条 DSH 消息附上 [05 实际用作首帧的图片](https://github.com/sizhe03/dsh-muse-media/blob/main/docs/examples/cafe-portrait/input-05.webp)，说「用 Muse 以这张图为首帧**生成视频**」，再贴下表中任一条提示词。两次都从这张照片开始，各自生成一条 5 秒 MP4，原片均为 `832 × 1104`、`24 fps`。

<table>
  <tr>
    <th width="50%">第一版 · 镜头推近</th>
    <th width="50%">第二版 · 保留更多原构图</th>
  </tr>
  <tr>
    <td align="center">
      <a href="https://github.com/sizhe03/dsh-muse-media/blob/main/docs/examples/cafe-portrait/05-gaze.mp4">
        <img src="https://raw.githubusercontent.com/sizhe03/dsh-muse-media/main/docs/examples/cafe-portrait/05-gaze.jpg" width="360" alt="第 3 秒，镜头已推近，人物和手机占据大部分画面">
      </a>
    </td>
    <td align="center">
      <a href="https://github.com/sizhe03/dsh-muse-media/blob/main/docs/examples/cafe-portrait/05-camera.mp4">
        <img src="https://raw.githubusercontent.com/sizhe03/dsh-muse-media/main/docs/examples/cafe-portrait/05-camera.jpg" width="360" alt="第 3 秒，仍能看到裙摆、街道和咖啡馆玻璃门">
      </a>
    </td>
  </tr>
  <tr>
    <td>
      提示词要求保留视野，成片里她低头看手机时镜头明显推近了。<br>
      <a href="https://github.com/sizhe03/dsh-muse-media/blob/main/docs/examples/cafe-portrait/05-gaze.mp4">▶ 播放原片</a> · <a href="https://github.com/sizhe03/dsh-muse-media/blob/main/docs/examples/cafe-portrait/05-gaze.txt">完整提示词</a>
    </td>
    <td>
      这次把「摄影机绝对锁定」放在第一行，门上的手写字和身后的街景保留得更多。<br>
      <a href="https://github.com/sizhe03/dsh-muse-media/blob/main/docs/examples/cafe-portrait/05-camera.mp4">▶ 播放原片</a> · <a href="https://github.com/sizhe03/dsh-muse-media/blob/main/docs/examples/cafe-portrait/05-camera.txt">完整提示词</a>
    </td>
  </tr>
</table>

*两张预览均截自原片第 3 秒。*

---

## 游戏美术与电商素材

### 鹿骨公爵 · 一次冲锋的四个动作

![鹿骨公爵从左到右依次压低鹿角、蹬地起跳、腾空冲锋、前膝落地](https://raw.githubusercontent.com/sizhe03/dsh-muse-media/main/docs/examples/game-art/stag.webp)

**压低鹿角 → 后腿蹬地 → 四蹄腾空 → 前膝落地。** 我把一张角色立姿和一条动作参考图交给 Muse，一轮拿到四张独立的角色图。横排对照时，既能看出发力和失衡的区别，也容易发现第二张的视角稍平，进游戏前还要校正。

这组图恰好暴露了取图问题。第三、四张最初只有 498 × 498 的预览。修复后从**原任务**取齐了四张 1600 × 1600 原图，没有重画。上图沿用首次试稿的去背排版，后两格使用当时的预览。

**换成你的角色试试** · 附上自己的立姿和动作参考图，再发送这段简化提示词。

> 用 Muse 一次生成 4 张独立的方形游戏角色图，不要拼图。保持参考角色的体型、朝向、俯视角度和光源一致。A 压低头部蓄力，B 后腿蹬地、前腿前探，C 四蹄离地向前冲，D 前膝落地、重心失衡。每张只画一个完整角色，四周留白，纯色背景，无文字和投影。只调用一次，缺图不补生成。

### 试稿成本

这个插件很适合为商业项目节省试稿成本。DSH 可以集中管理自己的多个 Muse 账号，按各自的免费周额度安排新任务，先横向比较几套方向，再把时间花在选中的那套上。

- **游戏美术**：用同一张关卡截图做参考，一次比较木雕、糖果、微缩机械、像素画四种风格。缩到手机大小再看，哪一版的棋子和箭头最好辨认？
- **电商素材**：给同一件商品试四种布光，选好主图后拿它做视频首帧。交付前逐项核对颜色、结构和包装文字。

> [!NOTE]
> **维护者的使用体验**：我用两个可正常生成的免费 Muse 账号，已经够日常频繁做图和视频。有几轮用同一条提示词分别让 ChatGPT、Google 和 Muse 出图，最后大多选了 Muse；Google Pro 额度有时几轮就见底，Muse 出完一批图周用量只涨了一点，且保存的成品里没看到可见水印。每个账号的实际余量可在设置里查看。正式商用前，请核对参考素材的授权和适用的平台条款。

---

## 安装与登录

**前置条件**
- 本机已安装 **Chrome、Chromium 或 Edge**（插件通过 CDP 驱动本机浏览器，不打包浏览器）
- 一个自己的 **Muse 账号**（免费账号即可）
- DSH 0.2 系列从 0.2.2-rc.5 起，0.3 系列从 0.3.0-rc.1 起。0.3.x 后续版本可通过版本检查，宿主接口变化仍可能影响功能。具体范围及 Node 要求见 [package.json](https://github.com/sizhe03/dsh-muse-media/blob/main/package.json)。

**安装步骤**

1. 在 DSH 插件市场搜索 **Muse 媒体** 并安装。
2. 打开 **设置 → Muse**，点 **新增账号**，再在账号行点 **打开登录窗口**，在弹出的浏览器里登录自己的 Muse 账号。
3. 回到设置页，等账号显示 **可用**；如果状态还没更新，点 **验证登录**。

装好后，在对话里说「用 Muse 生图」，直接粘贴 [10 号午后街拍提示词](https://github.com/sizhe03/dsh-muse-media/blob/main/docs/examples/cafe-portrait/10.txt) 即可试跑（完整五张连拍见[作品与提示词](https://github.com/sizhe03/dsh-muse-media/blob/main/docs/examples/cafe-portrait/README.md)）。想试视频，可以上传 [05 首帧](https://github.com/sizhe03/dsh-muse-media/blob/main/docs/examples/cafe-portrait/input-05.webp)，再发送上面任一条视频提示词。每次生成真实消耗所选 Muse 账号的额度。

> [!IMPORTANT]
> - **登录窗口打开却一直空白？** 在同一台电脑的普通 Chrome 或 Edge 里打开同一网址。两边都打不开，先检查网络能否访问 Muse；普通浏览器能用、只有插件窗口空白，再按插件故障排查。
> - **Muse 明确提示地区不可用？** 该功能需要在 Muse 已开放的地区、用有相应权限的账号使用。如果当前只有视频受限，可以继续用网页实测可用的生图功能；视频等 Muse 开放，或先用当地可用的视频工具。插件沿用网页权限。[地区排查与实测记录](https://github.com/sizhe03/dsh-muse-media/blob/main/docs/TROUBLESHOOTING.md#中文) · [Muse 官方帮助](https://www.meta.com/en-gb/help/superintelligence/1303670544995562/)

通过市场安装后，可在 DSH 中接收更新。本地开发也可以通过 [npm](https://www.npmjs.com/package/dsh-muse-media) 安装：

```bash
npm install dsh-muse-media
```

### 市场里搜不到 Muse？复制这个索引地址

把下面的完整地址添加到 DSH 插件市场的索引列表，刷新后再次搜索 **Muse 媒体**：

```text
https://raw.githubusercontent.com/sizhe03/dsh-muse-media/main/market-index.json
```

---

## 一轮生成多张图

以往主要测单图，直到做游戏美术对比，才发现 Muse 网页已有四个方案，DSH 却只保存了最后一张。1.5.0 会按顺序交付同一轮的全部图片，缺项也会明确标出来。

把**轮数、每轮张数和调用上限**写在同一条 DSH 消息里，可以直接试试这段游戏图标提示词：

> 用 Muse 设计游戏图标。连续执行三轮生成，每轮 4 张独立图片，每轮最多一次正式生成调用。缺图不补生成。
>
> 第一轮做木雕，第二轮做珐琅，第三轮做像素画。每轮都画 A 钥匙、B 宝箱、C 药瓶、D 指南针。每张只画一件物品，不要拼成四宫格。

这组要求最多用 **3 次生成**。每轮把 A 到 D 写进一条提示词，按轮依次提交，不能拆成四次并行调用。每轮可请求 1 到 4 张，实际张数取决于 Muse；如果第一轮只取回 1 张，保留这张、报告 `1/4`，再继续第二轮。

> [!TIP]
> 插件根据当前 DSH 用户消息和轮次拦截重复提交，但无法识别所有自然语言表述，建议保留示例中的**调用上限**和**缺图处理方式**。

---

## 接着改一张图或一段视频

刚生成 [10 号街拍](https://github.com/sizhe03/dsh-muse-media/blob/main/docs/examples/cafe-portrait/10.webp) 后，接着说「保留人物和午后光线，把玻璃门上的涂鸦换成白色手写字」，就能在原 Muse 对话里继续改。默认的 **自动选择** 会为新作品开新对话，续改则沿用原作品的账号和对话。

想改几天前的作品，点 DSH 输入框旁的 **Muse**，按标题或账号搜索并选中那条对话。此后，**当前 DSH 聊天**里的 Muse 生图和视频都会接到所选对话的最新一轮；选回 **自动选择** 即可解除固定。列表里找不到的作品，可以展开「通过 Muse 对话链接添加」，选择原账号并粘贴网页地址。

<p align="center">
  <img src="https://raw.githubusercontent.com/sizhe03/dsh-muse-media/main/docs/thread-picker-zh.png" width="400" alt="输入框旁的 Muse 菜单已展开，可选自动选择、陶瓷咖啡杯或通过 Muse 对话链接添加">
  <br>
  <em>插件的对话选择器（示例账号与标题）</em>
</p>

---

## 找到原图和原视频

打开 **设置 → Muse → 生成记录**，找到对应作品，点 **打开文件所在位置**（Windows 会在资源管理器里直接选中那份文件），也可以直接下载图片/视频或展开查看完整路径。

遇到异常状态时，无需急着重新消耗额度生成，可按记录状态直接处理：

| 你看到的情况 | 推荐操作 |
| --- | --- |
| **已交付但少了几张图** | 在最近 40 条任务中展开记录，点 **补取本轮图片**，或告诉 DSH「只取回任务 `<taskId>` 的图片，不要重新生成」。插件会保留本地文件并到原账号原对话补取。 |
| **标记为「仅预览」** | 下载按钮保存的是预览图。点 **打开 Muse 原对话** 查找上游可下载的原图，无需再次生成。 |
| **遇到「结果未知」** | 展开记录点 **找回成品**，插件会核对原账号与原对话消息并取回已生成的文件；也可点 **去 Muse 核对**，关联自己下载的文件或结束跟进。 |

*注：缺少对话地址或消息编号的旧记录，可能只能读取本地文件或回 Muse 历史对话手动找回。*

---

## 账号、额度与旁聊

- **看额度**：输入框旁的「周额度已用」属于当前显示的 Muse 账号（空闲时为正在查看的账号，生成时为本次执行任务的账号）。悬停可看重置时间，在账号页点「刷新」可读取最新数据。
- **选账号**：新作品默认优先使用**周额度最早重置**的可用账号。想点名指定，可以说「用 acc-02 生成这段视频」；指定账号不可用时任务停止。续改或固定对话须用原账号。查额度也可以点名，省略时查当前选中的账号。
- **减少不同作品互相干扰**：默认在新账号首次验证登录后，向 **Muse 主聊天**发送一次长期规则，请 Muse 只沿用当前旁聊的内容（设置页可展开阅读全文）。已有账号可手动设置，关闭自动设置只影响后续新账号。
- **视频原片优先**：新账号首次验证登录时，默认另向 Muse 主聊天请求保存一条长期规则——先交付本轮第一版视频、指出偏差，等你明确要求后再返工。可单独关闭，也可在账号行展开「视频原片优先」进行设置、移除或重读回执。
- **核对或移除规则**：展开账号可看设置/移除请求的时间和 Muse 实际回复。「待确认」时点「重新读取回执」会重读主聊天，无需重发。移除时只指明规则名 `DSH-Muse-旁聊独立-v1` 并请 Muse 避免复述；实际生成效果仍取决于 Muse。

### 额度界面与常用设置

<p align="center">
  <img src="https://raw.githubusercontent.com/sizhe03/dsh-muse-media/main/docs/quota-preview-zh.png" width="680" alt="设置页里的三个 Muse 账号周额度状态，以及对话输入框旁的周额度提示与悬停详情">
  <br>
  <em>设置页账号周额度与输入框旁额度胶囊示意图</em>
</p>

**常用设置**（在设置页里修改后点「保存」即可生效）：

| 设置项 | 默认 | 用途 |
| --- | :---: | --- |
| `autoSetMemoryRule` | `true` | 新账号验证登录后自动写入旁聊独立规则。关闭只影响**以后新增**的账号，已写入的规则不会被移除 |
| `showQuotaInComposer` | `true` | 在输入框旁显示周额度 |
| `headlessAfterLogin` | `true` | 登录后在后台生成，不弹窗口 |
| `idleReapSeconds` | `600` | 浏览器闲置多少秒后关闭，`0` 表示保持打开 |
| `maxLiveBrowsers` | `2` | 同时运行的浏览器数，`0` 表示不限 |
| `imageTimeoutSeconds` | `300` | 等待图片的秒数 |
| `videoTimeoutSeconds` | `780` | 等待视频的秒数 |
| `autoRefreshQuotaSeconds` | `300` | 额度每多少秒自动刷新一次，`0` 表示不自动刷 |

<details>
<summary><strong>展开查看 <code>cordis.patch.yml</code> 高级配置（一般无需修改）</strong></summary>

<br>

| 设置项 | 默认 | 用途 |
| --- | :---: | --- |
| `chromePath` | `""` | 指定 Chrome 路径，留空则自动探测 |
| `maxAccountsPerTask` | `2` | 单个任务最多尝试几个账号（含首选） |
| `quotaTimeoutSeconds` | `90` | 读取额度面板的超时 |
| `deliveryWarnSeconds` | `25` | 发送后多久仍无证据就提示「尚未确认送达」 |
| `deliveryUnknownSeconds` | `60` | 发送后多久判为「结果未知」 |
| `probeTimeoutSeconds` | `60` | 对话连通测试的超时 |
| `debugPortBase` | `19220` | 调试端口起始值，冲突时自动往上找 |

</details>

### 工具与原文提示词

| 工具 | 用法 |
| --- | --- |
| `muse_draw_image` | 每次提交一轮。多图时填写 `expectedCount` 指定目标张数（1 到 4），多轮时填写 `roundIndex` 指定轮次（从 1 开始的正整数）。 |
| `muse_read_images` | 只接收已交付生图任务的 `taskId`，取回已有图片，不发起生成或续改。 |
| `muse_draw_video` | 描述时长、镜头和动作。要从指定画面开始，把首帧放在第一张参考图。 |
| `muse_quota` | 读取 Muse 计划、本周已用比例、重置时间和额外额度。 |

上面的三轮示例中，DSH 应依次调用 `muse_draw_image`，`roundIndex` 分别传 `1`、`2`、`3`，每轮都传 `expectedCount: 4`。输入参考图由 `image` 单独指定，生图时最多 10 张，支持本机路径、`file://`、data URL 和对话附件的 `attachmentId`。

两个生成工具都接受完整的 `prompt`。需要逐字使用当前 DSH 聊天里的原文时，可用 `promptSource` 指定含首尾标点的起止短句，新增要求写入 `promptAmendment`。如果范围缺失或有多处匹配，插件会在创建任务前要求修正。

---

## 贡献者致谢

<table>
  <tr>
    <td align="center" width="76">
      <a href="https://github.com/xmiao76">
        <img src="https://avatars.githubusercontent.com/u/15522278?v=4&amp;s=96" width="52" height="52" alt="xmiao76">
      </a>
    </td>
    <td>
      感谢 <a href="https://github.com/xmiao76"><strong>@xmiao76</strong></a> 查明了 Muse 页面卡死后后续生成任务为何接连失败，并提交了页面自动恢复修复和导航超时回归测试。<br>
      <a href="https://github.com/sizhe03/dsh-muse-media/issues/1">问题 #1</a> · <a href="https://github.com/sizhe03/dsh-muse-media/pull/2">修复 #2</a>
    </td>
  </tr>
  <tr>
    <td align="center" width="76">
      <a href="https://github.com/win165-ai">
        <img src="https://avatars.githubusercontent.com/u/354303954?v=4&amp;s=96" width="52" height="52" alt="win165-ai">
      </a>
    </td>
    <td>
      感谢 <a href="https://github.com/win165-ai"><strong>@win165-ai</strong></a> 通过 CPU 采样和请求耗时对比，查明 Windows 上每隔 45 秒卡顿的原因，并验证了清理只读参考图副本的办法。<br>
      <a href="https://github.com/sizhe03/dsh-muse-media/issues/6">问题 #6</a> · 1.5.2 修复
    </td>
  </tr>
</table>

## 帮助与反馈

尺寸偏小、内容被拒、账号所在地区无法生成视频，或发送后结果未知时，先按现象查[排查指南](https://github.com/sizhe03/dsh-muse-media/blob/main/docs/TROUBLESHOOTING.md#中文)。报告故障时请附上操作步骤、实际结果，以及插件和 DSH 的版本。使用疑问和功能建议可发到 [Discussions](https://github.com/sizhe03/dsh-muse-media/discussions)。

[提交问题](https://github.com/sizhe03/dsh-muse-media/issues/new/choose) · [安全说明](https://github.com/sizhe03/dsh-muse-media/blob/main/SECURITY.md) · [设计说明](https://github.com/sizhe03/dsh-muse-media/blob/main/docs/DESIGN.md) · [参与贡献](https://github.com/sizhe03/dsh-muse-media/blob/main/CONTRIBUTING.md) · [第三方来源](https://github.com/sizhe03/dsh-muse-media/blob/main/THIRD_PARTY_NOTICES.md)

## 开源协议

本项目基于 [MIT License](https://github.com/sizhe03/dsh-muse-media/blob/main/LICENSE) 开源。
