<p align="center">
  <img src="icon.svg" width="76" height="76" alt="Muse media">
</p>

<h1 align="center">Muse Media for DeepSeek Harness</h1>

<p align="center">Generate images and videos with your Muse account. Revise a work in its original chat and bring the full-size result back to DSH.</p>

<p align="center">
  <a href="https://www.npmjs.com/package/dsh-muse-media"><img src="https://img.shields.io/npm/v/dsh-muse-media.svg" alt="npm version"></a>
  <a href="https://www.npmjs.com/package/dsh-muse-media"><img src="https://img.shields.io/npm/dm/dsh-muse-media.svg" alt="npm downloads"></a>
  <a href="https://github.com/sizhe03/dsh-muse-media/actions/workflows/ci.yml"><img src="https://github.com/sizhe03/dsh-muse-media/actions/workflows/ci.yml/badge.svg" alt="CI status"></a>
  <a href="./LICENSE"><img src="https://img.shields.io/npm/l/dsh-muse-media.svg" alt="license"></a>
  <a href="#install-and-sign-in"><img src="https://img.shields.io/badge/DeepSeek%20Harness-plugin-2f6fed" alt="DeepSeek Harness"></a>
</p>

<p align="center">
  <a href="README.md">简体中文</a> · <strong>English</strong>
  &nbsp;|&nbsp;
  <a href="#install-and-sign-in">Install</a> · <a href="docs/examples/cafe-portrait/README.en.md">Portraits</a> · <a href="#game-art-and-product-photography">Game art</a> · <a href="#find-the-saved-file">Recover a result</a> · <a href="https://github.com/sizhe03/dsh-muse-media/releases/latest">Release notes</a>
</p>

<p align="center">
  <a href="docs/examples/cafe-portrait/05.webp">
    <img src="docs/examples/cafe-portrait/05.webp" width="520" alt="A woman looking back at a café door at blue hour, a lit phone in her hands">
  </a>
</p>

<p align="center">
  <strong>Blue hour at the café · 05</strong><br>
  From afternoon light to dusk in one edit · <a href="docs/examples/cafe-portrait/README.en.md">See the five portraits and prompts</a>
</p>

> [!NOTE]
> **[Muse is now available in Hong Kong](https://apps.apple.com/hk/app/muse-from-meta/id6760173601).** In mainland China, sign in to [Muse](https://muse.ai/) before installing and try image and video generation separately — access can differ.

> [!TIP]
> **Version 1.6.1 supports DSH 0.4.x. Before connecting, review [automatic name submission](#install-and-sign-in). It is enabled by default.**
>
> You can now verify the signed-in account, edit its label and spot duplicate logins. Exact reset times appear in your local time zone. If a video was generated but never saved, open **Muse accounts → History → Needs attention**, expand the task and select **Recover output**. This checks the original conversation without generating another video.

---

## Video examples · Two takes from the same portrait

Start with a still image. In a new DSH message, attach [the copy of portrait 05 used for both takes](docs/examples/cafe-portrait/input-05.webp), ask Muse to **generate a video**, and paste either prompt below. Each take started from that photo. Both MP4s run for 5 seconds at `832 × 1104` and `24 fps`.

<table>
  <tr>
    <th width="50%">Take 1 · The camera moves closer</th>
    <th width="50%">Take 2 · A steadier frame</th>
  </tr>
  <tr>
    <td align="center">
      <a href="https://github.com/sizhe03/dsh-muse-media/blob/main/docs/examples/cafe-portrait/05-gaze.mp4">
        <img src="docs/examples/cafe-portrait/05-gaze.jpg" width="360" alt="At three seconds, the subject and her phone fill the frame">
      </a>
    </td>
    <td align="center">
      <a href="https://github.com/sizhe03/dsh-muse-media/blob/main/docs/examples/cafe-portrait/05-camera.mp4">
        <img src="docs/examples/cafe-portrait/05-camera.jpg" width="360" alt="At three seconds, more of the dress, street and café door remain visible">
      </a>
    </td>
  </tr>
  <tr>
    <td>
      She looks down at her phone. The camera moves in despite the request to preserve the framing.<br>
      <a href="https://github.com/sizhe03/dsh-muse-media/blob/main/docs/examples/cafe-portrait/05-gaze.mp4">▶ Play the MP4</a> · <a href="docs/examples/cafe-portrait/05-gaze.txt">Full prompt in Chinese</a>
    </td>
    <td>
      The second prompt puts the fixed camera first. As she looks down, more of the door lettering and street stay in view.<br>
      <a href="https://github.com/sizhe03/dsh-muse-media/blob/main/docs/examples/cafe-portrait/05-camera.mp4">▶ Play the MP4</a> · <a href="docs/examples/cafe-portrait/05-camera.txt">Full prompt in Chinese</a>
    </td>
  </tr>
</table>

*Both previews show the frame at 3 seconds.*

---

## Game art and product photography

### The Bone Duke · Four poses in one charge

![The stag lowers its antlers, pushes off, charges through the air and drops to its knees](docs/examples/game-art/stag.webp)

I supplied a standing pose and a motion reference strip. Muse returned four separate images in one round. Side by side, the silhouettes make the weight shift easy to read. The second pose still needs a camera adjustment before it goes into the game.

The last two files initially arrived as 498 × 498 previews. With the fix, I retrieved all four 1600 × 1600 originals from the same task without generating again. The strip above is the original layout with the backgrounds removed locally. Its last two panels use the earlier previews.

**Try it with your character.** Attach your own pose and motion references, then use this shortened prompt.

> Use Muse once to generate four separate square images of the same game character. Keep proportions, facing direction, camera angle and lighting consistent. A lowers its head to prepare, B pushes off with hind legs and reaches forward, C charges with all four hooves airborne, D lands on its front knees and loses balance. Show the whole character with space around it on a solid background. No text, shadows or grids. Do not generate again if an image is missing.

### Comparing concepts on a budget

I use the plugin to keep the cost of exploring ideas down on commercial projects. DSH tracks the free weekly allowance on each of my Muse accounts so I can compare several directions before spending time on a final version.

- **Game art**: Use one level screenshot to try carved wood, candy, miniature machinery and pixel art. Check which version keeps the pieces and arrows readable at phone size.
- **Product photos**: Try four lighting setups for one product. Use the strongest shot as the first frame of a short video, and check colors, shape and packaging text against the product before delivery.

> [!NOTE]
> **From the maintainer**: Two free Muse accounts with generation access have covered my frequent image and video work. I ran the same image prompts through ChatGPT, Google and Muse across several rounds and usually kept the Muse result. In some sessions my Google Pro allowance ran out after a few rounds, while a batch of Muse images barely moved my weekly usage, with no visible watermark on the files I kept. Check your own allowance in Settings, and verify your rights to source material and platform terms before commercial use.

---

## Install and sign in

> [!IMPORTANT]
> **Some Muse accounts now see “Add your full name.”** Since 1.6.0, the plugin has enabled **Auto-fill and submit random name** by default, including on upgrades with no prior preference. Once the plugin verifies the signed-in account and finds a single standard prompt with both fields empty, it submits a locally generated random name once without asking for confirmation. This may change your account profile. Turning the setting off does not undo a submission.
>
> To enter your own name, turn this off under **Muse accounts → Settings → Generation & display** and save before using the account. If a field is already filled, the account cannot be confirmed, or Muse asks for a real name, ID, verification or consent, complete the prompt yourself in Muse.

**Requirements**
- **Chrome, Chromium, or Edge** installed locally (the plugin drives your local browser over CDP; no browser is bundled)
- Your own **Muse account** (a free account works)
- DSH 0.2.x from 0.2.2-rc.5 or 0.3.x from 0.3.0-rc.1. The version check also accepts 0.4.x prereleases and stable builds. Plugin loading, the account settings endpoint and the no-account quota response were verified on Windows with DSH 0.4.0-rc.1. Future host API changes may still affect functionality. See [package.json](package.json) for exact ranges and Node requirements.

**Setup**

1. Search for **Muse media** in the DSH plugin market and install it.
2. Go to **Settings → Muse**, select **Add account**, then **Open sign-in window** on the account row. Sign in to Muse in that browser window.
3. Return to Settings and wait for the account to show **Ready**. If the status hasn’t updated, select **Verify sign-in**.

Once installed, ask DSH to generate an image with Muse and paste the [prompt for portrait 10](docs/examples/cafe-portrait/10.txt) (see the full five-shot series in the [gallery and prompts](docs/examples/cafe-portrait/README.en.md)). To try video, attach [portrait 05](docs/examples/cafe-portrait/input-05.webp) and send either video prompt above. Each generation uses the selected Muse account’s allowance.

> [!IMPORTANT]
> - **Blank sign-in window?** Open the same address in your usual Chrome or Edge browser. If both are blank, check whether your network can reach Muse. If the site works there and only the plugin window stays blank, follow the plugin troubleshooting steps.
> - **Muse says the feature is unavailable in your region?** Use it in a region where Muse offers it, with an eligible account. If only video is restricted, you can still use image generation if it works on the web; for video, wait for access or use a service available locally. [Troubleshooting and observed results](docs/TROUBLESHOOTING.md#english) · [Muse Help Centre](https://www.meta.com/en-gb/help/superintelligence/1303670544995562/)

Market installs receive updates through DSH. For local development, the package is also available on [npm](https://www.npmjs.com/package/dsh-muse-media):

```bash
npm install dsh-muse-media
```

### Can’t find Muse in the market? Copy the index URL

Add this URL to the DSH plugin market’s index list, refresh it, then search for **Muse media** again:

```text
https://raw.githubusercontent.com/sizhe03/dsh-muse-media/main/market-index.json
```

---

## Request several images in one round

I mostly tested single images until a game art project exposed the issue: Muse showed four options, but DSH had saved only the last one. Version 1.5.0 delivers the images in order and flags missing files.

State the **number of rounds, images per round, and call limit** in the same DSH message. Try this example for a set of game icons:

> Use Muse to design game icons. Run 3 rounds, 4 images per round, at most one generation call per round. Do not generate replacements for missing images.
>
> Use carved wood in round 1, enamel in round 2 and pixel art in round 3. In every round draw A) a key, B) a chest, C) a potion bottle and D) a compass. Give each item its own image. No grids.

This request allows **up to 3 generation calls**. Run the rounds in order, with A through D together in one prompt per round — never split them into parallel calls. Each round can request 1 to 4 images, and Muse may return fewer; if only one image comes back in the first round, keep it, report `1/4` and move to round 2.

> [!TIP]
> Each numbered image round can run once per DSH user message, even if you switch accounts or change the prompt. Send a new message to start a separate work. Include the **call limit** and **instructions for missing images** in your request.

---

## Continue an image or video

After generating [portrait 10](docs/examples/cafe-portrait/10.webp), ask “Keep the person and the afternoon light. Replace the drawings on the glass with white handwritten lettering.” **Automatic** opens a fresh Muse conversation for new work and returns to the original account and conversation for edits.

To revisit an older project, select **Muse** beside the DSH composer and search by title or account. Once selected, image and video requests in **this DSH chat** continue from the latest turn in that Muse conversation; choose **Automatic** to unpin it. If it is missing from the list, expand the link option, select the original account, and paste the Muse conversation URL.

<p align="center">
  <img src="docs/thread-picker-en.png" width="400" alt="Open Muse menu beside the composer with Automatic, Ceramic coffee mug, and the option to add a conversation link">
  <br>
  <em>The plugin’s conversation picker, shown with a sample account and title</em>
</p>

---

## Find the saved file

Go to **Settings → Muse → History**, find the work, and select **Show in folder** (Windows selects that exact file in Explorer). You can also download the image or video from its record, or expand the record to see its full path.

When a delivery needs follow-up, recover what Muse already created before spending another generation credit:

| What you see | Recommended action |
| --- | --- |
| **Delivered, but missing images** | Find the image task in the 40 most recent records, expand it, and select **Check for more images** — or ask DSH to “Retrieve the images from task `<taskId>` without generating anything.” |
| **Marked “Preview only”** | Its download is the preview image. Open the original Muse conversation from the record to look for the full-size download without regenerating. |
| **Status “Outcome unknown”** | For images and videos, expand the history entry and select **Recover output** to check the original account and message without generating again. If the button is unavailable, attach a file you downloaded manually. `muse_read_images` only reads delivered images. |

*Note: Older tasks without a saved conversation URL or message ID may only have local files available, or can be checked directly in Muse’s conversation history.*

---

## Accounts, usage and side chats

- **Identify, rename, and spot duplicates**: During sign-in, verification, or when you manually select **Identify** on an account row, the plugin confirms the signed-in account from restricted session/settings controls or a short-lived Meta Accounts Center background tab in that same browser profile. Selecting **Identify** on a single idle slot may briefly launch a headless browser for that slot and close it immediately after reading; opening Settings never batch-launches accounts, and **Refresh** for usage never cold-launches a closed browser. You can **Rename** an account’s display label in place without changing its underlying profile `id`, and duplicate sign-ins across slots are flagged automatically.
- **Hide accounts and privacy boundary**: Email addresses and phone numbers are personal information. The **Hide accounts** toggle in Settings masks them in the UI only (account cards, tooltips, error notices, dropdowns, search, and history) and stores the toggle in browser `localStorage`; it **does not provide anonymity and does not modify files on disk**. `state.json` may still store personal identifiers (email, phone handle, or display name) to distinguish slots. Logs, tool errors, `muse_quota` receipts, and the account label/identity fields in `tasks.json` redact emails and phone numbers, while **prompts and reference filenames in `tasks.json` are saved verbatim** (if your prompt or filename includes an email or phone number, it remains there). Review `state.json`, `tasks.json`, and screenshots before sharing diagnostics. Passwords, cookies, and session tokens are never read or stored.
- **Choose an account and guard against switches**: New work defaults to an available account whose **weekly allowance resets soonest**. Explicit selection distinguishes slot names from real identities:
  - By **ordinary slot ID** (such as `acc-02`) or **ordinary custom label**: selects that browser profile slot, without guaranteeing that the signed-in person inside that profile has not changed externally.
  - By **email or phone handle**: triggers live identity verification before sending a generation and during live usage checks while that account’s browser is running; ambiguity, label/identity collisions, account switches, or failed live verification stop the call rather than silently substituting another slot. Switching accounts inside a slot clears the previous account’s cached quota and cooldown; edits and pinned chats always stay on the original account.
- **Read usage and status hints**: The weekly figure beside the composer belongs to the displayed Muse account (the account you are viewing while idle, or the account running during generation). Hover for the reset time, or select **Refresh** in Accounts (never cold-launching a closed browser). When that account’s browser is closed, `muse_quota` returns the stored cached reading explicitly marked as offline and unverified — whether queried by slot ID, custom label, or email — rather than cold-launching Chrome or rejecting all cached receipts. Reset times use your local time zone, a four-digit year and a 24-hour clock. If Muse supplies no valid timestamp, the original date label is shown. Formatting leaves stored values intact. The UI follows your selected language and `muse_quota` receipts use Chinese. Both the UI and `muse_quota` distinguish current-cycle readings, **expired previous readings** (clearing current-cycle full/low warnings and asking to refresh), **busy-page caches** (including a prior failed read, keeping `0%` distinct from no history), **offline caches**, and **actual read failures** (preserving redacted failure reasons across the 60-second failure cache).
- **Keep projects separate**: By default, after a new account’s first verified sign-in, the plugin sends a rule to the **main Muse chat** asking Muse to use only the current side chat’s context (read the full rule in Settings). Existing accounts can request it manually; turning off automatic setup applies to future accounts.
- **Original video first**: On first verified sign-in, new accounts also ask Muse to deliver the first video from each run and wait for instructions before reworking it. This rule has its own switch and can be set, removed, or rechecked from the account row.
- **Check or remove the rule**: Expand an account to see the time and Muse’s reply to the last set or removal request. If unconfirmed, **Check chat receipt** reads the existing conversation again. Removal identifies the rule by its name, `DSH-Muse-旁聊独立-v1`, and asks Muse to avoid repeating it; its effect on a particular generation still depends on Muse.
- **Auto-fill and submit random name (enabled by default)**: When Muse shows a single “Add your full name” prompt with both fields blank, the plugin checks the active account, generates a random name locally and submits it once. It does not log or store the generated name. If the account cannot be verified, the form is prefilled, another dialog is open, or verification or consent is required, you’ll need to handle the prompt yourself. To fill it yourself instead, turn off **Auto-fill and submit random name** under **Muse accounts → Settings → Generation & display** and select **Save** (or set `autoSubmitRandomName: false` in configuration). Turning it off does not revert names already submitted; please check Muse’s own terms for profile requirements.

### Usage display and common settings

<p align="center">
  <img src="docs/quota-preview-en.png" width="680" alt="Three Muse accounts with weekly usage bars in Settings and the allowance indicator with hover tooltip beside the composer">
  <br>
  <em>Accounts weekly usage view and composer allowance indicator</em>
</p>

**Common settings** — change these in Settings and select Save:

| Setting | Default | Purpose |
| --- | :---: | --- |
| `autoSetMemoryRule` | `true` | Write the side-chat rule after a new account's first verified sign-in. Turning it off affects only accounts added later; rules already written are not removed. |
| `autoSubmitRandomName` | `true` | When Muse asks to complete blank first and last name fields, generate a random name locally and submit it directly to the current Muse account. Turn off to fill manually; previously submitted names are not reverted. |
| `showQuotaInComposer` | `true` | Show weekly usage beside the composer |
| `headlessAfterLogin` | `true` | Generate in the background after sign-in |
| `idleReapSeconds` | `600` | Seconds before closing an idle browser. Use `0` to keep it open. |
| `maxLiveBrowsers` | `2` | Concurrent browsers. Use `0` for unlimited. |
| `imageTimeoutSeconds` | `300` | Seconds to wait for an image |
| `videoTimeoutSeconds` | `780` | Seconds to wait for a video |
| `autoRefreshQuotaSeconds` | `300` | Seconds between automatic usage refreshes. Use `0` to stop refreshing automatically. |

<details>
<summary><strong>Show advanced <code>cordis.patch.yml</code> settings (rarely need changing)</strong></summary>

<br>

| Setting | Default | Purpose |
| --- | :---: | --- |
| `chromePath` | `""` | Explicit Chrome path; detected automatically when empty |
| `maxAccountsPerTask` | `2` | Accounts tried per task, including the preferred one |
| `quotaTimeoutSeconds` | `90` | Timeout for reading the usage panel |
| `deliveryWarnSeconds` | `25` | Seconds after sending before warning that delivery is unconfirmed |
| `deliveryUnknownSeconds` | `60` | Seconds after sending before the outcome is treated as unknown |
| `probeTimeoutSeconds` | `60` | Timeout for the conversation check |
| `debugPortBase` | `19220` | First debug port; the next free one is used if taken |

</details>

### Tools and verbatim prompts

| Tool | Use |
| --- | --- |
| `muse_draw_image` | Submit one round. For multiple images, set `expectedCount` to the target count (1 to 4). For multiple rounds, set `roundIndex` to the round number (a positive integer starting at 1). |
| `muse_read_images` | Accepts only the `taskId` of a delivered image task. Retrieves existing images without starting a generation or edit. |
| `muse_draw_video` | Describe duration, camera and motion. To start from a particular frame, pass it as the first reference image. |
| `muse_quota` | Read the Muse plan, weekly usage, next reset, and extra allowance. |

For the game icons above, DSH should call `muse_draw_image` with `roundIndex` set to `1`, `2` and `3` in order, passing `expectedCount: 4` each time. Supply reference images separately via `image`. Image generation accepts up to 10 references as local paths, `file://` URLs, data URLs or chat attachment IDs (`attachmentId`).

Both generation tools accept a complete `prompt`. To reuse a brief verbatim from the current DSH chat, supply its exact opening and closing excerpts, including punctuation, in `promptSource`. Put additional instructions in `promptAmendment`. A missing or ambiguous range stops the call before task creation.

---

## Contributor acknowledgements

<table>
  <tr>
    <td align="center" width="76">
      <a href="https://github.com/xmiao76">
        <img src="https://avatars.githubusercontent.com/u/15522278?v=4&amp;s=96" width="52" height="52" alt="xmiao76">
      </a>
    </td>
    <td>
      Thanks to <a href="https://github.com/xmiao76"><strong>@xmiao76</strong></a> for tracing a series of failed generations to a stuck Muse page, contributing a fix that lets later tasks recover, and adding regression tests for navigation timeouts.<br>
      <a href="https://github.com/sizhe03/dsh-muse-media/issues/1">Issue #1</a> · <a href="https://github.com/sizhe03/dsh-muse-media/pull/2">Pull request #2</a>
    </td>
  </tr>
  <tr>
    <td align="center" width="76">
      <a href="https://github.com/win165-ai">
        <img src="https://avatars.githubusercontent.com/u/354303954?v=4&amp;s=96" width="52" height="52" alt="win165-ai">
      </a>
    </td>
    <td>
      Thanks to <a href="https://github.com/win165-ai"><strong>@win165-ai</strong></a> for using CPU profiles and request timings to trace a Windows stall every 45 seconds to read-only reference copies and testing a cleanup workaround.<br>
      <a href="https://github.com/sizhe03/dsh-muse-media/issues/6">Issue #6</a> · Fixed in 1.5.2
    </td>
  </tr>
</table>

## Help and feedback

For a small image, a refusal, a region restriction, or an unknown outcome after sending, look up the symptom in [Troubleshooting](docs/TROUBLESHOOTING.md#english). When reporting a bug, include the steps, what happened, and your plugin and DSH versions. For questions and feature ideas, use [Discussions](https://github.com/sizhe03/dsh-muse-media/discussions).

[Report an issue](https://github.com/sizhe03/dsh-muse-media/issues/new/choose) · [Security](SECURITY.md) · [Design](docs/DESIGN.md) · [Contributing](CONTRIBUTING.md#development-and-releases) · [Credits](THIRD_PARTY_NOTICES.md)

## License

Released under the [MIT License](LICENSE).
