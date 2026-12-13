<h1 align="center">Muse 媒体 · DeepSeek Harness</h1>

<p align="center">用自己的 Muse 账号生成图片和视频，在原对话里续改，把成品带回 DSH。</p>

<p align="center">
  <a href="https://www.npmjs.com/package/dsh-muse-media"><img src="https://img.shields.io/npm/v/dsh-muse-media.svg" alt="npm version"></a>
  <a href="https://www.npmjs.com/package/dsh-muse-media"><img src="https://img.shields.io/npm/dm/dsh-muse-media.svg" alt="npm downloads"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/npm/l/dsh-muse-media.svg" alt="license"></a>
  <a href="#安装与登录"><img src="https://img.shields.io/badge/DeepSeek%20Harness-plugin-2f6fed" alt="DeepSeek Harness"></a>
</p>

<p align="center"><a href="#安装与登录">安装与登录</a> · <a href="docs/examples/cafe-portrait/README.md">作品与提示词</a> · <a href="#找到原图和原视频">找回成品</a> · <a href="https://github.com/sizhe03/dsh-muse-media/releases/latest">版本说明</a> · <a href="README.en.md">English</a></p>

**[Muse 已在中国香港上线](https://apps.apple.com/hk/app/muse-from-meta/id6760173601)。** 中国大陆用户请在安装前登录 [Muse 网页](https://muse.ai/)，分别试用需要的生图和视频功能。两项权限可能不同。

**1.5.0 · 一轮最多请求 4 张独立图片。** 修复了 Muse 已出多张、DSH 却只交付最后一张的问题。旧任务少图，先试[补取原图](#找到原图和原视频)，无需重新生成。

<p align="center"><a href="docs/examples/cafe-portrait/05.webp"><img src="docs/examples/cafe-portrait/05.webp" width="540" alt="蓝调时刻，女孩手持亮屏手机回望镜头，身后是亮着暖灯的咖啡馆"></a></p>

<p align="center"><strong>咖啡馆门前的蓝调时刻 · 05</strong><br>从午后到傍晚，来自同一对话里的一次续改。<a href="docs/examples/cafe-portrait/README.md">查看五张原图与逐轮提示词</a></p>

## 视频示例 · 同一张人像，两种镜头效果

先生成静态图片。下一条 DSH 消息附上 [05 实际用作首帧的图片](docs/examples/cafe-portrait/input-05.webp)，说「用 Muse 以这张图为首帧**生成视频**」，再贴下表中任一条提示词。两次都从这张照片开始，各自生成一条 5 秒 MP4，原片均为 832 × 1104、24 帧/秒。

| 第一版 · 镜头推近 | 第二版 · 保留更多原构图 |
| --- | --- |
| [![第 3 秒，镜头已推近，人物和手机占据大部分画面](docs/examples/cafe-portrait/05-gaze.jpg)](https://github.com/sizhe03/dsh-muse-media/blob/main/docs/examples/cafe-portrait/05-gaze.mp4) | [![第 3 秒，仍能看到裙摆、街道和咖啡馆玻璃门](docs/examples/cafe-portrait/05-camera.jpg)](https://github.com/sizhe03/dsh-muse-media/blob/main/docs/examples/cafe-portrait/05-camera.mp4) |
| 提示词要求保留视野。成片里她低头看手机时，镜头明显推近了。[播放原片](https://github.com/sizhe03/dsh-muse-media/blob/main/docs/examples/cafe-portrait/05-gaze.mp4) · [完整提示词](docs/examples/cafe-portrait/05-gaze.txt) | 这次把「摄影机绝对锁定」放在提示词第一行。同样是低头看手机，门上的手写字和身后的街景保留得更多。[播放原片](https://github.com/sizhe03/dsh-muse-media/blob/main/docs/examples/cafe-portrait/05-camera.mp4) · [完整提示词](docs/examples/cafe-portrait/05-camera.txt) |

两张预览均截自原片第 3 秒。

## 游戏美术与电商素材

我觉得这个插件已经能为商业项目节省试稿成本。DSH 可以管理我自己的多个 Muse 账号，按各自的免费周额度安排新任务。我最常用的做法是先比较几套图，再把时间花在选中的那套上。

- **游戏美术**　用同一张关卡截图做参考，一次比较木雕、糖果、微缩机械、像素画四种风格。缩到手机大小再看，哪一版的棋子和箭头最好辨认？
- **电商素材**　给同一件商品试四种布光，选好主图后拿它做视频首帧。交付前逐项核对颜色、结构和包装文字。

正式商用前，请核对参考素材的授权和适用的平台条款。

**维护者的使用体验。** 我用两个可正常生成的免费 Muse 账号，已经够我频繁做图和视频。有几轮用同一条提示词分别让 ChatGPT、Google 和 Muse 出图，我最后大多选了 Muse。我的 Google Pro 额度有时几轮就见底，Muse 出完一批图，周用量只涨了一点。我保存的成品里没看到可见水印。每个账号的实际余量可在设置里查看。

## 安装与登录

1. 在 DSH 插件市场搜索 **Muse 媒体** 并安装。
2. 打开 **设置 → Muse**，点 **新增账号**，再在账号行点 **打开登录窗口**。在弹出的浏览器里登录自己的 Muse 账号。
3. 回到设置页，等账号显示 **可用**。如果状态还没更新，点 **验证登录**。

- **窗口打开却一直空白？** 在同一台电脑的普通 Chrome 或 Edge 里打开同一网址。两边都打不开，先检查网络能否访问 Muse；普通浏览器能用，只有插件窗口空白，再按插件故障排查。
- **Muse 明确提示地区不可用？** 该功能需要在 Muse 已开放的地区、用有相应权限的账号使用。如果当前只有视频受限，可以继续用网页实测可用的生图功能；视频等 Muse 开放，或先用当地可用的视频工具。插件沿用网页权限。[地区排查与实测记录](docs/TROUBLESHOOTING.md#中文) · [Muse 官方帮助](https://www.meta.com/en-gb/help/superintelligence/1303670544995562/)

装好后，在对话里说「用 Muse 生图」，粘贴上面 10 号街拍的提示词即可。想试视频，可以上传 05 的首帧，再发送上面任一条视频提示词。每次生成使用所选 Muse 账号的额度，插件会调用本机安装的 Chrome、Chromium 或 Edge。

适用版本见 [插件清单](package.json)。通过市场安装后，可在 DSH 中接收更新。本地开发也可以通过 [npm](https://www.npmjs.com/package/dsh-muse-media) 安装：

```bash
npm install dsh-muse-media
```

### 市场里搜不到 Muse？复制这个索引地址

把下面的完整地址添加到 DSH 插件市场的索引列表，刷新后再次搜索 **Muse 媒体**。

```text
https://raw.githubusercontent.com/sizhe03/dsh-muse-media/main/market-index.json
```

## 一轮生成多张图

以往我主要测单图，直到做游戏美术对比，才发现 Muse 网页已有四个方案，DSH 却只保存了最后一张。1.5.0 会按顺序交付同一轮的图片，缺项也会标出来。

把轮数、每轮张数和调用上限写在同一条 DSH 消息里。可以直接试试这段游戏图标提示词。

> 用 Muse 设计游戏图标。连续执行三轮生成，每轮 4 张独立图片，每轮最多一次正式生成调用。缺图不补生成。
>
> 第一轮做木雕，第二轮做珐琅，第三轮做像素画。每轮都画 A 钥匙、B 宝箱、C 药瓶、D 指南针。每张只画一件物品，不要拼成四宫格。

这组要求最多用 **3 次生成**。每轮把 A 到 D 写进一条提示词，按轮依次提交，不能拆成四次并行调用。每轮可请求 1 到 4 张，实际张数取决于 Muse。如果第一轮只取回 1 张，保留这张、报告 1/4，再继续第二轮。

插件根据当前 DSH 用户消息和轮次拦截重复提交。它无法识别所有自然语言表述，建议保留示例中的调用上限和缺图处理方式。

## 接着改一张图或一段视频

刚生成 10 号街拍，接着说「保留人物和午后光线，把玻璃门上的涂鸦换成白色手写字」，就能在原 Muse 对话里继续改。默认的「自动选择」会为新作品开新对话，续改则沿用原作品的账号和对话。

想改几天前的作品，点 DSH 输入框旁的 **Muse**，按标题或账号搜索，再选中那条对话。此后，**当前 DSH 聊天**里的 Muse 生图和视频都会接到所选对话的最新一轮。选回「自动选择」即可解除固定。列表里找不到的作品，可以展开「通过 Muse 对话链接添加」，选择原账号并粘贴网页地址。

<img src="docs/thread-picker-zh.png" width="390" alt="输入框旁的 Muse 菜单已展开，可选自动选择、陶瓷咖啡杯或通过 Muse 对话链接添加">

*插件的对话选择器，使用示例账号和标题。*

## 找到原图和原视频

打开 **设置 → Muse → 生成记录**，找到对应作品，点 **打开文件所在位置**。Windows 会在资源管理器里直接选中那一份文件。也可以在记录里下载图片或视频，展开查看完整路径。

**已交付但少了几张图？** 在最近 40 条任务中找到这次生图，展开记录，点 **补取本轮图片**，或告诉 DSH「只取回任务 `<taskId>` 的图片，不要重新生成」，把占位符换成生图回执里的任务编号。插件会保留本地文件，尝试到原账号的原对话补取同一轮图片。旧记录缺少对话地址或消息编号时，可能只能读取本地文件。

如果记录标为 **仅预览**，下载按钮保存的是这张预览图。点 **打开 Muse 原对话** 查找上游可下载的原图，无需再次生成。缺少链接的旧记录可以从 Muse 的历史对话找回。

**遇到「结果未知」**，打开那条生成记录，点 **找回成品**。插件会核对原账号、原对话里的那条消息，取回已经生成的文件，无需再生成一次。你也可以点 **去 Muse 核对**，关联自己下载的文件，或结束跟进。

## 账号、额度与旁聊

- **看额度。** 输入框旁的「周额度已用」属于显示的 Muse 账号。空闲时是当前查看的账号，生成时是本次使用的账号。悬停可看重置时间，在账号页点「刷新」可读取新数据。
- **选账号。** 新作品默认优先使用周额度最早重置的可用账号。想指定账号，可以说「用 acc-02 生成这段视频」。指定账号无法完成请求时任务停止；续改或固定对话须用原账号。查额度也可以点名，省略时查询当前选中的账号。
- **减少不同作品互相干扰。** 默认在新账号首次验证登录后，插件向 **Muse 主聊天**发送一次长期规则，请 Muse 只沿用当前旁聊的内容。设置页可展开阅读规则全文。已有账号可手动设置，关闭自动设置只影响后续新账号。
- **视频原片优先。** 新账号首次验证登录时，默认另向 Muse 主聊天请求保存一条长期规则：先交付本轮第一版视频，指出偏差，等你明确要求后再返工。可单独关闭自动设置。已有账号可在账号行展开「视频原片优先」，设置、移除或读取主聊天回执。
- **核对或移除规则。** 展开账号可看设置或移除请求的时间和 Muse 实际回复。「待确认」时点「重新读取回执」会再读主聊天，无需重发。移除时只指明规则名 `DSH-Muse-旁聊独立-v1` 并请 Muse 避免复述。回执能确认 Muse 如何回应，实际生成效果仍取决于 Muse。

### 查看额度示意图和常用设置

![三个账号的周额度和输入框旁的额度提示](docs/preview.svg)

**常用的**（设置页里就能改，改完点「保存」）：

| 设置项 | 默认值 | 用途 |
| --- | --- | --- |
| `autoSetMemoryRule` | `true` | 新账号验证登录后自动写入旁聊独立规则。关闭只影响**以后新增**的账号，已写入的规则不会被移除 |
| `showQuotaInComposer` | `true` | 在输入框旁显示周额度 |
| `headlessAfterLogin` | `true` | 登录后在后台生成，不弹窗口 |
| `idleReapSeconds` | `600` | 浏览器闲置多少秒后关闭，`0` 表示保持打开 |
| `maxLiveBrowsers` | `2` | 同时运行的浏览器数，`0` 表示不限 |
| `imageTimeoutSeconds` | `300` | 等待图片的秒数 |
| `videoTimeoutSeconds` | `780` | 等待视频的秒数 |
| `autoRefreshQuotaSeconds` | `300` | 额度每多少秒自动刷新一次，`0` 表示不自动刷 |

**其余的在 `cordis.patch.yml` 里改**（一般不需要动）：

| 设置项 | 默认值 | 用途 |
| --- | --- | --- |
| `chromePath` | `""` | 指定 Chrome 路径，留空则自动探测 |
| `maxAccountsPerTask` | `2` | 单个任务最多尝试几个账号（含首选） |
| `quotaTimeoutSeconds` | `90` | 读取额度面板的超时 |
| `deliveryWarnSeconds` | `25` | 发送后多久仍无证据就提示「尚未确认送达」 |
| `deliveryUnknownSeconds` | `60` | 发送后多久判为「结果未知」 |
| `probeTimeoutSeconds` | `60` | 对话连通测试的超时 |
| `debugPortBase` | `19220` | 调试端口起始值，冲突时自动往上找 |

### 工具与原文提示词

| 工具 | 用法 |
| --- | --- |
| `muse_draw_image` | 每次提交一轮。多图时填写 `expectedCount` 指定目标张数（1 到 4），多轮时填写 `roundIndex` 指定轮次（从 1 开始的正整数）。 |
| `muse_read_images` | 只接收已交付生图任务的 `taskId`，取回已有图片，不发起生成或续改。 |
| `muse_draw_video` | 描述时长、镜头和动作。要从指定画面开始，把首帧放在第一张参考图。 |
| `muse_quota` | 读取 Muse 计划、本周已用比例、重置时间和额外额度。 |

上面的三轮示例中，DSH 应依次调用 `muse_draw_image`，`roundIndex` 分别传 `1`、`2`、`3`，每轮都传 `expectedCount: 4`。输入参考图由 `image` 单独指定，生图时最多 10 张，支持本机路径、`file://`、data URL 和对话附件的 `attachmentId`。

两个生成工具都接受完整的 `prompt`。需要逐字使用当前 DSH 聊天里的原文时，可用 `promptSource` 指定含首尾标点的起止短句，新增要求写入 `promptAmendment`。如果范围缺失或有多处匹配，插件会在创建任务前要求修正。

## 贡献者致谢

<a href="https://github.com/xmiao76"><img src="https://avatars.githubusercontent.com/u/15522278?v=4&amp;s=96" width="48" height="48" alt="xmiao76"></a>

感谢 [@xmiao76](https://github.com/xmiao76) 查明了 Muse 页面卡死后，后续生成任务为什么也会接连失败，并提交了页面自动恢复的修复和导航超时的回归测试。[问题 #1](https://github.com/sizhe03/dsh-muse-media/issues/1) · [修复 #2](https://github.com/sizhe03/dsh-muse-media/pull/2)

## 帮助与反馈

尺寸偏小、内容被拒、账号所在地区无法生成视频，或发送后结果未知时，先按现象查[排查指南](docs/TROUBLESHOOTING.md#中文)。报告故障时请附上操作步骤、实际结果，以及插件和 DSH 的版本。使用疑问和功能建议可发到 [Discussions](https://github.com/sizhe03/dsh-muse-media/discussions)。

[提交问题](https://github.com/sizhe03/dsh-muse-media/issues/new/choose) · [安全说明](SECURITY.md) · [设计说明](docs/DESIGN.md) · [参与贡献](CONTRIBUTING.md) · [第三方来源](THIRD_PARTY_NOTICES.md) · [MIT 许可](LICENSE)
