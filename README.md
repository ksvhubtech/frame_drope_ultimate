# FrameDrop

A local website for saving YouTube videos and public Instagram posts you own or have permission to download. Paste a link to either platform in the same box.

[FrameDrop User Manual (PDF)](docs/FrameDrop-User-Manual.pdf) — quick start, clip and keyframe walkthrough, saving files, and troubleshooting.

- **YouTube:** automatically selects the highest available video resolution and frame rate plus the best available audio, with no 1080p download cap. The preview has a separate 1080p ceiling and does not limit the saved file. With the Python edition of yt-dlp (included in this copy), FrameDrop fetches separate on-demand HTTP video and audio tracks simultaneously, then merges them without re-encoding. The selector uses `bestvideo+bestaudio/best` with resolution and frame-rate prioritization; if separate streams are unavailable, it falls back to the best combined format. On Railway, a private loopback-only BgUtils PO-token provider is started beside the app and yt-dlp uses YouTube's `mweb` client to request required Proof-of-Origin tokens. PO tokens do not bypass YouTube's separate IP-based bot gate or account-verification restrictions; YouTube may reject requests from hosted/datacenter server IPs even when the provider is running. Google sign-in to FrameDrop is not a YouTube sign-in. When YouTube blocks a server request, use YouTube's official download options where available, or upload a video file you own or have permission to use. Segmented formats can fetch up to four fragments at a time. The page shows download progress; speed still depends on video size, your connection, and YouTube.
- **If YouTube stops sending data:** the bundled downloader refreshes the on-demand stream links once. It keeps completed parallel tracks and retries interrupted ones one at a time in smaller chunks, resuming partial tracks when the format and size still match. If the connection still times out, try the download again later.
- **FrameDrop account sign-in:** Users sign into FrameDrop with Google OAuth. The account session is secured with an HttpOnly, SameSite cookie and is isolated per browser. Google Sign-In identifies the FrameDrop user; it does not supply YouTube session cookies, authenticate yt-dlp to YouTube, or bypass YouTube bot checks. Every device/browser signs in separately. Current download jobs and history remain temporary and are lost when the Railway process restarts; persistent cross-device history requires a database.
- **YouTube restrictions:** Public videos may work without a signed-in account. YouTube can still block server requests, require verification, or restrict downloads. FrameDrop does not bypass YouTube verification. Use official YouTube download options or provide an original video file when YouTube blocks automated access. Only save content you own or have permission to download.
- **Instagram:** saves a single photo or Reel directly. A carousel downloads as one ZIP containing numbered photos and videos in post order. FrameDrop selects the largest available photo and prefers the best video and audio streams without upscaling or re-encoding. Instagram may expose a lower resolution than the original upload.
- Instagram profiles, Stories, private posts, and posts that require a login are not supported. FrameDrop does not use browser cookies or ask for Instagram credentials.

## Requirements

- Node.js 22 or newer (also used by yt-dlp for YouTube format discovery)
- curl on your `PATH` for previews (included with current Windows and macOS)
- A current [yt-dlp](https://github.com/yt-dlp/yt-dlp#installation) with JavaScript support and [FFmpeg](https://ffmpeg.org/download.html), both available on your `PATH` or installed locally as described below

On Windows, FrameDrop also looks in `.tools\bin` beside the server for `yt-dlp.exe` and `ffmpeg.exe`. This copy has a private installation there; `npm start` uses it without changing your system `PATH`. Keep `.tools` in place. The downloader uses Windows' trusted certificates to verify HTTPS connections. If using a system installation instead, open a **new terminal** after installing and check with `yt-dlp --version` and `ffmpeg -version`.

Instagram uses the Python edition of yt-dlp with a photo-post adapter. It is installed in this copy's private runtime. For a fresh installation, use Python 3.10+ and run `python -m pip install -r requirements-instagram.txt` (use `python3` on macOS/Linux, or `.\.tools\cpython\tools\python.exe` if using the private Windows runtime). YouTube can still use the standalone yt-dlp executable without Python.

## Run

From this directory, run:

```powershell
npm start
```

Open http://127.0.0.1:3000, paste a supported link, and click **Download**. Leave the server running while the file is prepared. By default, the browser handles saving the finished file. Press Ctrl+C in the terminal to stop the server. Set `PORT` before starting if port 3000 is already in use.

## Video framing and clips

Leave **Aspect ratio → Original** and **Duration → Full video** to save the usual best-quality file without an extra encoding pass. For a single YouTube video or Instagram video:

- Choose **16:9**, **9:16**, **1:1**, **4:5**, or **Custom ratio** (for example `4:3` or `239:100`). Before framing, FrameDrop samples the selected footage for consistent black bars at the top and bottom or sides. It crops to the active picture, then fills the requested ratio without adding padding. A dark or fading scene alone is not enough to cut away part of the picture. **Original** keeps the source framing, including any existing bars.
- After choosing a ratio, **Framing** offers **Auto-follow**, **Center**, or **Timed moves**. Auto-follow holds while the subject stays comfortably in frame and pans for sustained movement. It follows visible motion and detail, not the identity of a particular person. Center locks the crop in the middle, including across shot changes.
- **Timed moves · video editor:** choose **Open video editor** to fetch the source and prepare a seekable editing copy of the full video or selected clip. Scrub or enter an original-video timestamp, then drag the crop over your subject (or use the Focus position slider). This adds or updates a keyframe. The frame keeps the chosen ratio; movement is horizontal when cropping width, vertical when cropping height. Press **Play** to watch the crop ease between keyframes and hear the source audio. **Mute** affects editor playback only; sources without a soundtrack show **No audio**. Select a diamond to revisit or delete it. The first keyframe sets the starting position and cannot be deleted. Add another at the same position to hold before panning; the last position holds to the end. Up to 33 keyframes are supported.
- On the timeline, **← / →** seek by a tenth of a second; hold **Shift** to seek by a full second. You can also enter an exact timestamp.
- While the editor opens, progress is shown separately for **Fetching source** and **Preparing edit copy**. The first percentage and ETA are for the current source transfer; the second uses encoded video time and the length of the selected clip or full video. If the total or speed is unknown, or the last estimate is stale, FrameDrop shows only what it can measure. You can cancel either step.
- The editor and final MP4 use the same source, picture boundaries, clip clock and crop dimensions. Editing copies are for framing, not output quality; audio and full resolution come from the retained original at export. Changing the source, clip or ratio starts a fresh edit. Drafts are temporary, not saved projects: discard an edit to release it, or it expires one hour after the last request for its footage or export. The separate looping **Preview** below the form is still a highlight reel.
- **Timed moves · enter times** keeps the numeric alternative: set a starting position and add up to 32 non-overlapping moves. For example, start at **50%**, then move from **0:05** to **0:07** ending at **0%** to hold center for five seconds, pan left for two, then stay left. All times are source times. If the picture already matches the requested ratio, choose Center or a different ratio; there is no room to pan.
- Choose **Time range** and enter start and end times from the **original video** as seconds, `m:ss`, or `h:mm:ss`. Fractional seconds are supported. For example, **1:05** to **1:20** saves a 15-second clip. FrameDrop checks the range against the downloaded source. The generated highlight preview is not an edit preview.
- The options work independently or together. Edits download the source first, then export an H.264 MP4 with its first audio track encoded as AAC if present. Trimming alone keeps the original framing. Final timing is limited by the source frame rate. **Cancel** also stops local framing and encoding.
- Photos and carousel ZIPs are not video exports; use **Original** and **Full video** for those. The download history identifies edited files by their ratio and/or time range.

## Appearance and settings

- The top-right **Theme** menu offers Light, Dark, and System. System follows operating-system changes immediately. Theme and **Use System Downloader** preferences are remembered in localStorage when browser storage is available.
- **Clear link** resets the input and preview. Download is enabled only for supported YouTube video and public Instagram post/Reel links.
- **Use System Downloader** starts the browser download automatically when enabled. When disabled without a selected folder, FrameDrop shows a **Download file** link instead; click it to start saving.
- **Default Save Location** uses the File System Access API where supported. Selecting a folder turns off system downloading and streams prepared files directly to that folder. The handle is remembered in IndexedDB where supported; the browser may ask for permission again. Existing files are never intentionally overwritten. A successful save is reported only after the write closes successfully, and a browser download link remains available if writing fails.
- Unsupported browsers keep their normal download behavior. Change their save location through browser settings. Cancelling a folder picker leaves the previous location unchanged. **Use browser downloads** forgets the selected folder and restores automatic browser downloading.
- The backend selects best-available source quality and combines Instagram carousels into ZIP files. Resolution limits and individual carousel downloads are not available.
- Settings includes **About** and **Help & Feedback** with supported links and common error guidance. Escape or an outside click closes the panels. The About version matches this copy's package metadata; keep the application-version meta tag in the frontend in sync when changing the package version.

Pasting a link starts the preview immediately, without starting a download. A minimal three-bar loading indicator replaces the thumbnail while the preview loads; the page no longer requests a separate cover. The animation disappears as soon as the first video frames or photo are decoded, with no minimum wait. Typing a link uses a short 150 ms debounce. YouTube links also show an embedded YouTube player beneath the generated preview. Browsers with Media Source Extensions can play the first highlight while later ones are still being prepared; other browsers play the completed loop. Pasting the same video again within two minutes reuses the most recently completed preview.

Downloads use the same subtle three-bar indicator alongside the real server status. The indicator is indeterminate, not a simulated percentage or completion estimate. It stops when preparation and any direct folder save finish, or when an error occurs. Browser-managed file transfers continue in the browser's download manager. Both loaders use the app's monochrome theme colors, follow Light, Dark, and System changes, respect reduced-motion preferences, and add no artificial delays.

## Download history and controls

The **Downloads** list shows the source link, video title when available, start time, progress, and status of recent jobs. It reloads from the server when you reopen or refresh the page, so an existing download can still be found and cancelled. Select **Refresh** to update the list manually. Each browser session can prepare one download or editor at a time. Different browser sessions start their work immediately; there is no shared worker-slot queue.

- **Cancel** stops the downloader and its child processes, including FFmpeg. An active job shows **Cancelling** until its worker exits, then **Cancelled**. Partial files are removed when cancellation completes.
- **Save file** is available for finished jobs until they expire. **Ready to save** means server preparation finished, not that a browser-managed transfer has completed. After reopening the page in the same browser session, use this link to save a finished file; recovering history does not start another browser download automatically.
- Estimated time comes from transfer bytes and measured speed, or the downloader's own ETA. It estimates the current transfer, not metadata lookup, later streams, merging, ZIP creation, or the subsequent browser download. Unknown or stale estimates display **Estimating time** rather than a made-up countdown.
- **Privacy and device isolation:** each browser profile receives a random, HttpOnly, Secure (on HTTPS), SameSite cookie. Download history, job IDs, prepared files, preview cache and editor drafts are scoped to that browser session; another browser/device cannot list, cancel or fetch them, even if it knows a job ID. Tabs in the same browser profile share one session. On a shared computer, use a separate browser profile or a private window for each person.
- The final file is saved by your browser to that device. To perform YouTube/Instagram extraction and FFmpeg editing, the server necessarily fetches and temporarily processes the source media in a private per-job folder; it is not stored permanently or exposed to other sessions. Prepared files are retained for up to one hour after completion and then deleted. In-memory history and sessions are lost when the server restarts. Use your browser's download manager to stop a file transfer that has already started in the browser.

## Preview playback

Longer videos loop four four-second moments in chronological order, one from each quarter. When YouTube provides replay data, the preview favors a frequently replayed moment in each quarter; otherwise it samples the middle of each quarter. Videos up to 16 seconds loop in full. Preview audio follows the same cuts when the source provides it. YouTube previews can fetch separate video and audio tracks while keeping the existing preview resolution.

Previews always start muted. Use the speaker button at the top-right of the generated video to unmute or mute it; a new preview resets to muted. The speaker is disabled and labelled **No audio available** for silent sources. Preview sound requires AAC playback support; browsers without it show an explicit notice and disable the speaker rather than pretending to unmute. Use **Pause preview** to stop the motion. If your device prefers reduced motion, select **Play preview** to start it.

Separate preview audio uses small 64 KiB range requests so slower audio streams do not have to deliver a full 1 MiB block before rendering can begin. Video ranges and the per-stream 64 MiB preview transfer cap are unchanged.

Photos appear as still images, and a carousel previews its first item. The dimensions shown are those of the preview (up to 1920 × 1080 or 1080 × 1920, without upscaling), not a limit on the download. Changing or clearing the link cancels the previous preview. If a platform blocks previews, you can still try **Download**.

Different browser sessions can process different links at the same time without waiting for a shared worker slot. A single browser session can prepare one download or editor at a time. The server has finite CPU and memory: many simultaneous FFmpeg exports can still slow down or exhaust the Railway instance, so true unlimited processing requires additional compute capacity. Temporary files are isolated per job and removed one hour after processing finishes. If the server is stopped, in-memory history is lost; temporary folders may require cleanup when the process is terminated unexpectedly. Access restrictions, rate limits, or platform changes can prevent a download; errors are shown on the page.
