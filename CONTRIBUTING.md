# 参与贡献

这个插件通过 CDP 驱动真实的 Chrome 操作 muse.ai，所以最需要帮助的地方是**报告哪些情况下它会出错**——尤其是那些看起来像插件坏了、实际是上游改版造成的问题。

## 通过什么方式

- 遇到故障时，请写明操作步骤、实际结果、插件和 DSH 版本。[报告故障](https://github.com/sizhe03/dsh-muse-media/issues/new/choose)
- 使用疑问或功能建议可以在讨论区交流。[参与讨论](https://github.com/sizhe03/dsh-muse-media/discussions)
- **安全漏洞** —— **不要开公开 issue**，走 [`SECURITY.md`](SECURITY.md) 里的私密报告通道。
- **想改代码** —— 直接开 PR，或者先开 issue 说说你的想法。

**这个项目没有客服邮箱。** 所有讨论都留在仓库里，这样别人遇到同样的问题能搜到答案。

## 报告问题前

请先确认这几点，能省掉大量来回：

1. **重启过 Harness 吗？** 插件的 UI 是客户端代码，装完或更新后需要重新加载才生效。
2. **Chrome 能正常打开 muse.ai 并登录吗？** 插件不改网络环境，用的是你自己的浏览器。
3. **设置 → Muse → 设置 → 诊断** 里的信息能贴出来吗？里面是状态目录、任务数、媒体数、浏览器来源，没有凭据。

**不要贴**：账号密码、`.npmrc` 里的 token、Muse 的 cookie 或会话 token。这些插件本身也不读取。

## 报告什么

有用的报告长这样：

```
现象：生视频时任务卡在「已发送」，等了 13 分钟后报超时
账号数：2 个，都是「可用」
额度：acc-01 25%，acc-2 2%
最近成功：2 小时前，同一提示词
Chrome 版本：157.0.0.0
Harness 版本：0.2.2-rc.5
诊断页信息：（贴过来）
```

关键在于**能复现的最小条件**。如果某个提示词必失败、换个说法就成功，把这个差异写出来——那通常指向上游的输入校验，而不是插件逻辑。

## 可以预期我这样处理

- **上游限流或额度耗尽**：任务停止并如实报错，不会自动换号。这是有意设计——换号等于替你从另一个账号花额度，没有你的同意不该做。
- **muse.ai 改版导致页面选择器失效**：这类问题优先级最高，因为整个插件都依赖那几个选择器。
- **新增功能请求**：会评估是否值得做，但不会为了「功能多」而加。这个插件故意不提供代理中转、签到领取、媒体库这些东西——它们是另一个产品的范围。

## 提交代码与发版

在仓库根目录运行 `npm run check` 检查语法并执行测试，用 `npm pack --dry-run` 核对打包内容。分支推送和 PR 会运行 CI。页面测试会在 Chrome 中运行本地测试页面，涉及真实 Muse 网页布局的改动还需要在真实账号验证。

### 维护者发布

1. 获得发布确认后，从最新的 `main` 更新包版本和 `CHANGELOG.md`。为新版本单独写一节，标题格式为 `## [X.Y.Z] — YYYY-MM-DD`。这一节会直接出现在 GitHub Release 中。工作流文件如有变化，请先单独合入 `main`。
2. 运行 `npm test`，用 `node scripts/release.mjs notes` 预览说明。提交后只推送对应的标签，例如 `git tag vX.Y.Z` 和 `git push origin vX.Y.Z`。请把 X.Y.Z 换成实际版本号，暂时保留本地版本提交。
3. 在 [publish 工作流](https://github.com/sizhe03/dsh-muse-media/actions/workflows/publish.yml) 查看结果。开启 `NPM_PUBLISH_ENABLED` 后，标签推送依次触发测试、OIDC 发布和 `finalize`。后者会安装指定版本，验证 npm 签名、来源提交和包摘要，将发布提交及市场索引快进推到 `main`，再创建 GitHub Release。
4. 等 `finalize` 成功后执行 `git pull --ff-only origin main`，检查最新发行版和市场索引。社区市场可能稍后才刷新。

**中途失败时**，先看失败步骤。npm 已发布时，可对原标签运行 **Re-run failed jobs**。已存在的发行说明会保留。若主分支已分叉或不允许自动推送，请保留标签，将发布提交与索引一起合入最新主分支。手动恢复可用 `node scripts/sync-market-index.mjs` 同步索引并核对差异，再用 `node scripts/release.mjs notes` 生成发行说明。不要移动标签或重复发布 npm 包。

手动运行工作流默认只测试和预览。只有在分支上明确勾选 `rehearse_oidc` 才会真实发布一个 `oidc-test` 预发布包，保留 `latest` 和市场索引。

## Development and releases

Run `npm run check` and `npm pack --dry-run`. Branch pushes and pull requests run CI. Browser tests use local fixtures. Check changes to live Muse markup with a real account too.

1. After maintainer approval, start from current `main`. Land workflow edits separately first. Bump the version and add a dedicated `## [X.Y.Z] — YYYY-MM-DD` section to `CHANGELOG.md`.
2. Run `npm test` and preview the public notes with `node scripts/release.mjs notes`. Commit, tag that commit and push only the matching tag with `git push origin vX.Y.Z`.
3. With `NPM_PUBLISH_ENABLED` enabled, [publish](https://github.com/sizhe03/dsh-muse-media/actions/workflows/publish.yml) verifies the tag and publishes via OIDC. The `finalize` job installs the exact package, verifies signatures, provenance and digest, fast-forwards `main` with the release and market index, and creates the GitHub Release.
4. Once it succeeds, run `git pull --ff-only origin main` and check the release and index. Community discovery may refresh later.

If npm has already published, use **Re-run failed jobs** on the original tag run. Existing releases are preserved. If the branch diverged or repository rules block the push, integrate the tagged changes and updated index together on current `main`. For manual recovery use `node scripts/sync-market-index.mjs`, review the diff and use `node scripts/release.mjs notes` for the release body. Keep the original tag and npm version.

Manual runs default to tests and a preview. Explicitly selecting `rehearse_oidc` on a branch publishes a real throwaway prerelease under `oidc-test`, leaving `latest` and the market index untouched.

## 许可

提交的代码按 MIT 授权，与项目一致。
