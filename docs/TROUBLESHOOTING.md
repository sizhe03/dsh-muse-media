# 生成问题排查 · Troubleshooting

[中文](#中文) · [English](#english)

## 中文

**中国大陆用户先分清两种情况。** 在同一台电脑上，用普通浏览器和插件的登录窗口分别打开 [muse.ai](https://muse.ai/)。

1. **两个窗口都空白或连接超时。** 检查网址和浏览器的网络连接。若你平时通过单位或学校提供的网络访问 Muse，请确认这个独立浏览器窗口也能通过该网络打开官网。空白页本身无法说明账号被地区限制。
2. **普通浏览器能生成，只有插件窗口空白。** 在插件账号行关闭浏览器，再点「打开登录窗口」，在新窗口中登录同一个账号。仍然空白时，反馈 DSH 和插件版本、窗口地址及错误文字。请勿附上登录凭据。
3. **网页明确提示某项功能在当前地区不可用。** Muse 分地区开放，插件沿用该账号在网页上的权限。需要在 Muse 开放该功能的地区、用已获准的账号才能使用。若图片可用而视频受限，可以先用图片；可向 Muse 查询视频权限，或暂用当地可用的视频服务。[Muse 官方帮助](https://www.meta.com/en-gb/help/superintelligence/1303670544995562/)

| 遇到的情况 | 怎么查 |
| --- | --- |
| 网页有 4 张图，DSH 只收到 1 张 | 升级到 1.5.0 或更高版本。在最近 40 条任务中展开原记录，点「补取本轮图片」。在线补取需要原账号、对话和消息编号。如果 Muse 也只给了 1 张，重复取图不会多生成 3 张。 |
| 图片比预期小 | 去「设置 → Muse → 生成记录」，找到本次任务，点「打开文件所在位置」。在 Windows 文件属性的「详细信息」里查看实际宽高。若显示「仅预览」，打开该条记录的 Muse 原对话，检查可下载的原图。旧版曾保存过 498 × 498 的小图。 |
| 下载的文件和发送给别人的文件看起来不同 | 插件将取回的媒体字节直接写盘。用 PowerShell 对两个文件分别执行 `Get-FileHash -Algorithm SHA256 -LiteralPath '文件路径'`。相同的哈希说明两份文件内容一致。原图和预览的判断还要看实际像素。 |
| 成片画幅和请求的不一样 | 查看工具回执中的「成片规格」。这里显示从文件读到的宽高、比例和播放时长。「生成耗时」表示等待这次任务完成的时间。旧回执或缺少规格的回执可以用下方方法核对。 |
| 发送后显示「结果未知」 | 先到该账号的 Muse 原对话查看作品是否已经生成。再次提交是一次新的生成，可能再次消耗额度。 |
| Muse 提示内容不符合政策 | 查看插件附带的 Muse 原话，按具体原因调整描述。若显示超时，错误里的页面末尾文字有助于判断 Muse 当时返回了什么。 |
| 额度耗尽或限流 | 查看该账号的额度读数和上游给出的重置或重试时间。任务遇到这两类限制会停止。 |
| 页面打不开或登录失效 | 在该账号的浏览器窗口打开 muse.ai，确认网页可达并重新验证登录。插件用本机的 Chrome、Chromium 或 Edge，为每个账号单独保存浏览器配置。 |
| 指定账号被拦截（提示身份未核实或账号已变化） | 按邮箱、手机号等真实身份点名时，发送前和浏览器运行中的实时查额度会核实登录人。打开「设置 → Muse」，点对应账号行的「读取账号」（单槽位未运行时会临时无头启动读完即关）或「验证登录」核对真实账号；若同一浏览器目录换了号，旧额度与冷却会被清空。普通槽位 ID 或自定义名称只选浏览器槽位，不自动核验登录人是否更换。 |
| 额度显示上次读数、页面占用或未读到 | 已过重置时间的旧读数会提示待刷新核验；页面正被生成任务占用或浏览器未运行时不会抢占页面或冷启动窗口，查额度会直接返回带「未实时核验」标记的缓存值（或暂无可用读数说明），待生成结束后自动更新或在浏览器运行时点「刷新」。 |
| 旁聊规则显示「待确认」 | 展开账号查看时间和回执，点「重新读取回执」。连通测试会向 Muse 发送测试消息，设置和移除规则会在主聊天发送请求，重读回执仅查看已有回复。 |

### 读成片的真实宽高和时长

**最简单的方法：在文件上右键 → 属性 → 详细信息。** 视频会显示「帧宽度」「帧高度」「长度」「帧速率」。宽度等于高度即 1:1；宽高比接近 1.778 才是 16:9。

想批量或脚本读取，用这段 PowerShell（读 Windows 系统自带的媒体属性，不需要装 ffmpeg）：

```powershell
$f = 'C:\Users\你\.dsh\muse-media\media\你的文件.mp4'
$sh = New-Object -ComObject Shell.Application
$dir = $sh.Namespace((Split-Path $f))
$item = $dir.ParseName((Split-Path $f -Leaf))
"宽:  " + $dir.GetDetailsOf($item, 316)
"高:  " + $dir.GetDetailsOf($item, 314)
"时长: " + $dir.GetDetailsOf($item, 27)
"帧率: " + $dir.GetDetailsOf($item, 315)
```

怀表示例的工具参数填了 16:9，DSH 最后的总结也写了 16:9。读取 MP4 得到的成片是 960 × 960（1:1），播放时长 5 秒，生成耗时约 63 秒。

### 视频提示地区不可用
Muse 现已在[中国香港上线](https://apps.apple.com/hk/app/muse-from-meta/id6760173601)。能登录或生图，不代表同一个账号已开通视频。请在 [Muse 网页](https://muse.ai/) 单独确认。其他地区可参考[日本上线公告](https://about.fb.com/ja/news/2026/10/muse-personal-ai-agent-launches-in-japan/) · [新加坡上线公告](https://about.fb.com/news/2026/10/muse-is-now-available-in-singapore-the-worlds-first-personal-ai-agent-built-for-everyone/)

维护者记录过来自美国、加拿大、日本、新加坡的成功案例。在七个账号、两个月的观察中，一个账号在观察期结束时仍无法生成视频，同一账号的图片生成正常。该账号换 IP 后仍受限。注册邮箱、WebRTC 和 DNS 是当时排查的线索，单凭这些信息无法判定其他账号是否可用，也无法推断限制会持续多久。请记录 Muse 给该账号的原话。

[返回插件首页](../README.md)

## English

**If you are in mainland China, first check what the browser shows.** Open [muse.ai](https://muse.ai/) both in your usual browser and in the plugin’s sign-in window on the same computer.

1. **Both windows stay blank or time out.** Check the address and network connection. If you normally use a work or school network to reach Muse, verify that the separate browser window can reach the site on that network too. A blank page alone does not establish a region restriction.
2. **The website generates media, but the plugin window is blank.** Close the browser from the account row, reopen its sign-in window and sign in with the same account. If it stays blank, report the DSH and plugin versions, window address and error text. Keep login credentials private.
3. **Muse explicitly says a feature is unavailable in your region.** The plugin uses the features offered to that account on the web. Use the feature in a region where Muse offers it, with an eligible account. If images work and video does not, keep using images, check video access with Muse or use a video service available locally. [Muse Help Centre](https://www.meta.com/en-gb/help/superintelligence/1303670544995562/)

| Symptom | What to check |
| --- | --- |
| Muse shows four images but DSH saved one | With 1.5.0 or later, open the entry in the last 40 tasks and select **Check for more images**. Online retrieval needs the original account, conversation and message ID. If Muse produced only one image, retrieval cannot create the other three. |
| An image is smaller than expected | Find this specific task under Settings → Muse → History and select **Show in folder**. On Windows, check the pixel dimensions under Properties → Details. If the record says **Preview only**, open its Muse conversation and look for a full-size download. Some older versions saved 498 × 498 previews. |
| Two copies look different | The plugin saves the bytes it retrieves. Run `Get-FileHash -Algorithm SHA256 -LiteralPath 'file path'` on each copy in PowerShell. Matching hashes establish that the bytes match. Check the dimensions to distinguish a preview from a full-size image. |
| The video's shape differs from the request | The tool receipt reports the dimensions, aspect ratio and playback duration it could read from the file. Generation time measures how long the task took. For older receipts or missing fields, check the saved file as described below. |
| The outcome is unknown after sending | Check the conversation on the original Muse account for a result before submitting again. Another generation can spend more allowance. |
| Muse declined the content | Read Muse’s quoted reply and revise the prompt accordingly. A timeout may include the last text from the page, which can help identify the upstream response. |
| The account is out of allowance or rate-limited | Check the account reading and any reset or retry time supplied by Muse. Either limit stops the task. |
| Muse is unreachable or the sign-in expired | Open muse.ai in that account’s browser window, check connectivity, then verify sign-in. The plugin uses the local Chrome, Chromium or Edge installation and a separate browser profile per account. |
| A named account is blocked (identity unconfirmed or switched) | Naming an account by email or phone triggers live identity checks before sending and during live usage reads while that browser is running. Open **Settings → Muse** and select **Identify** (which may briefly launch a headless window for that single slot and close it afterwards) or **Verify** to confirm the signed-in account. Switching accounts inside a profile clears the previous account’s cached quota and cooldown; naming by ordinary slot ID or custom label selects the browser slot without guaranteeing the signed-in person never changed. |
| Usage shows a previous reading, page busy, or unavailable | Readings past their reset time are flagged for refresh rather than treated as current. While a generation owns the page or the browser is closed, usage queries never interrupt work or cold-launch Chrome — they return cached status explicitly marked as unverified (or explain why no reading is available). |
| A side-chat rule is unconfirmed | Expand the account, review the timestamp and select **Check chat receipt**. The connectivity test sends a test message. Setting or removing a rule sends a request in the main chat. Checking its receipt only reads existing replies. |

### Reading a video's real dimensions and duration

**Easiest: right-click the file → Properties → Details.** Windows shows Frame width, Frame height, Length and Frame rate. Width equal to height means 1:1; a ratio near 1.778 is 16:9.

To read it from a script, use this — it reads Windows' own media properties and needs no ffmpeg:

```powershell
$f = 'C:\Users\you\.dsh\muse-media\media\your-file.mp4'
$sh = New-Object -ComObject Shell.Application
$dir = $sh.Namespace((Split-Path $f))
$item = $dir.ParseName((Split-Path $f -Leaf))
"width:    " + $dir.GetDetailsOf($item, 316)
"height:   " + $dir.GetDetailsOf($item, 314)
"duration: " + $dir.GetDetailsOf($item, 27)
"fps:      " + $dir.GetDetailsOf($item, 315)
```

The pocket watch example requested 16:9 and the DSH chat summary repeated it. The saved MP4 measures 960 × 960 (1:1) and plays for 5 seconds. Generation took about 63 seconds.

### Muse reports video is unavailable in this region

Muse is available in [Hong Kong](https://apps.apple.com/hk/app/muse-from-meta/id6760173601), Japan and Singapore. Check video access separately at [muse.ai](https://muse.ai/) with the account you plan to use. [Japan launch](https://about.fb.com/ja/news/2026/10/muse-personal-ai-agent-launches-in-japan/) · [Singapore launch](https://about.fb.com/news/2026/10/muse-is-now-available-in-singapore-the-worlds-first-personal-ai-agent-built-for-everyone/)

The maintainer recorded successful runs in the United States, Canada, Japan and Singapore. Across seven accounts observed for two months, one still could not generate video at the end of the observation. Image generation kept working on that account. Changing IP did not restore video for that account. The investigation considered the registration email, WebRTC and DNS. These observations do not establish eligibility for other accounts or the duration of a restriction. Keep Muse’s reply for the affected account.

[Back to the plugin](../README.en.md)
