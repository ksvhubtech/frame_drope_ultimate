import json
import os
import subprocess
import sys
import tempfile
import threading
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

from yt_dlp import YoutubeDL
from yt_dlp.networking.exceptions import TransportError
from yt_dlp.utils import DownloadError
from download_progress import details, progress, transfer_message


def direct_pair(info):
    tracks = info.get("requested_formats") or []
    if (len(tracks) != 2 or info.get("is_live")
            or any(t.get("protocol") not in {"http", "https"} or t.get("has_drm") for t in tracks)):
        return None
    video = next((t for t in tracks if t.get("vcodec") not in {None, "none"} and t.get("acodec") == "none"), None)
    audio = next((t for t in tracks if t.get("acodec") not in {None, "none"} and t.get("vcodec") == "none"), None)
    return (video, audio) if video and audio else None


TRANSFER_ERRORS = (DownloadError, TransportError, TimeoutError)
RECOVERY_OPTIONS = {"concurrent_fragment_downloads": 1, "http_chunk_size": 1024 * 1024, "retries": 1}


def is_timeout(error):
    # yt-dlp sometimes flattens the underlying socket error into a DownloadError.
    return isinstance(error, TimeoutError) or "timed out" in str(error).lower()


def fetch_pair(info, tracks, output, options, report, refresh, detail=details):
    sizes = [t.get("filesize") or t.get("filesize_approx") for t in tracks]
    received = [0, 0]
    speeds = [0, 0]
    lock = threading.Lock()
    stopped = threading.Event()
    last_update = 0

    def fetch(index, dest, metadata, stream, settings):
        def update(event):
            nonlocal last_update
            if stopped.is_set():
                raise DownloadError("The other stream failed.")
            with lock:
                received[index] = event.get("downloaded_bytes") or received[index]
                sizes[index] = event.get("total_bytes") or event.get("total_bytes_estimate") or sizes[index]
                speeds[index] = event.get("speed") or 0
                if event.get("status") == "finished":
                    sizes[index] = received[index]
                    speeds[index] = 0
                now = time.monotonic()
                if now - last_update >= 0.5:
                    last_update = now
                    amount = sum(received)
                    report(transfer_message("Downloading video and audio", amount, sum(sizes) if all(sizes) else None))
                    speed = sum(speeds)
                    detail(eta_seconds=max(0, sum(sizes) - amount) / speed if all(sizes) and speed > 0 else None)

        track = {**metadata, **stream}
        track.pop("requested_formats", None)
        track.pop("requested_downloads", None)
        with YoutubeDL({**settings, "progress_hooks": [update]}, auto_init=False) as worker:
            success, _ = worker.dl(str(dest), track)
            if not success:
                raise DownloadError("Could not finish the selected YouTube stream.")

    with tempfile.TemporaryDirectory(dir=output.parent) as tmp:
        paths = [Path(tmp) / name for name in ("video", "audio")]
        report("Connecting to the selected video and audio streams...")
        interrupted = []
        with ThreadPoolExecutor(max_workers=2) as pool:
            futures = {pool.submit(fetch, i, name, info, tracks[i], options): i for i, name in enumerate(paths)}
            try:
                for future in as_completed(futures):
                    try:
                        future.result()
                    except TRANSFER_ERRORS as exc:
                        if not is_timeout(exc):
                            raise
                        interrupted.append(futures[future])
                        report("A YouTube stream timed out. Keeping the other track for the retry...")
                        detail()
            finally:
                stopped.set()
        if interrupted:
            report("Refreshing the YouTube stream links and retrying the interrupted tracks...")
            detail()
            fresh = refresh()
            if fresh["id"] != info["id"]:
                raise DownloadError("YouTube returned a different video. Please retry the original link.")
            formats = fresh.get("formats") or fresh.get("requested_formats") or []
            stopped.clear()
            for index in interrupted:
                old = tracks[index]
                stream = next((f for f in formats if old.get("format_id") and
                               all(f.get(k) == old.get(k) for k in ("format_id", "vcodec", "acodec", "ext", "language"))
                               and f.get("protocol") in {"http", "https"} and not f.get("has_drm")), None)
                if stream is None:
                    raise DownloadError("The selected YouTube quality is no longer available. Please retry the link.")
                # Only append a byte range if the refreshed representation still has the same known length.
                if not old.get("filesize") or stream.get("filesize") != old["filesize"]:
                    paths[index].with_suffix(".part").unlink(missing_ok=True)
                    received[index] = 0
                fetch(index, paths[index], fresh, stream, {**options, **RECOVERY_OPTIONS})
        report("Combining the downloaded video and audio without re-encoding...")
        detail()
        subprocess.run(["ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error", "-n",
                        "-i", str(paths[0]), "-i", str(paths[1]), "-map", "0:v:0", "-map", "1:a:0",
                        "-c", "copy", str(output)], check=True)
    return output


def selected_quality(info):
    formats = info.get("requested_formats") or [info]
    video = next((item for item in formats if item.get("vcodec") not in {None, "none"}), info)
    width = video.get("width") or info.get("width")
    height = video.get("height") or info.get("height")
    fps = video.get("fps") or info.get("fps")
    if not isinstance(width, (int, float)) or not isinstance(height, (int, float)):
        return None
    label = f"{int(width)}×{int(height)}"
    if isinstance(fps, (int, float)) and fps > 0:
        label += f" · {fps:g} fps"
    return label


def download_video(url, directory, node, report=progress, detail=details, cookie_file=None):
    options = {
        "format": "bestvideo+bestaudio/best", "format_sort": ["res", "fps", "hdr:12"],
        "merge_output_format": "mkv",
        "extractor_args": {"youtube": {"player_client": ["mweb"]}},
        "noplaylist": True, "windowsfilenames": True,
        "outtmpl": str(directory / "%(title).120B [%(id)s].%(ext)s"),
        "js_runtimes": {"node": {"path": node}},
        "compat_opts": {"no-certifi"} if os.name == "nt" else set(),
        "quiet": True, "logtostderr": True, "noprogress": True, "no_warnings": True,
        "concurrent_fragment_downloads": 4, "socket_timeout": 30,
        "retries": 1, "fragment_retries": 1, "skip_unavailable_fragments": False,
    }
    if cookie_file:
        options["cookiefile"] = str(cookie_file)

    with YoutubeDL(dict(options)) as downloader:
        info = downloader.extract_info(url, download=False)
        detail(title=info.get("title"), quality=selected_quality(info))
        tracks = direct_pair(info)
        if tracks:
            output = Path(downloader.prepare_filename({**info, "ext": "mkv"}))
            def refresh():
                with YoutubeDL(options) as lookup:
                    return lookup.extract_info(url, download=False)
            return fetch_pair(info, tracks, output, options, report, refresh, detail)
        # Muxed, live and fragmented formats stay with yt-dlp's native pipeline.
        last_update = 0

        def update(event):
            nonlocal last_update
            now = time.monotonic()
            if now - last_update < 0.5:
                return
            last_update = now
            amount = event.get("downloaded_bytes") or 0
            total = event.get("total_bytes") or event.get("total_bytes_estimate")
            report(transfer_message("Downloading stream", amount, total))
            detail(eta_seconds=event.get("eta"))

        downloader.add_progress_hook(update)
        def postprocess(event):
            if event["status"] == "started" and event["postprocessor"] == "Merger":
                report("Combining the downloaded video and audio without re-encoding...")
                detail()

        downloader.add_postprocessor_hook(postprocess)
        try:
            result = downloader.process_ie_result(info, download=True)
            return Path(result["requested_downloads"][0]["filepath"])
        except TRANSFER_ERRORS as exc:
            if info.get("is_live") or not is_timeout(exc):
                raise
        report("YouTube timed out. Refreshing the stream link and retrying...")
        detail()
        # A refreshed native format may differ: don't append it to the old partial file.
        with tempfile.TemporaryDirectory(dir=directory) as tmp:
            opts = {**options, **RECOVERY_OPTIONS, "outtmpl": str(Path(tmp) / Path(options["outtmpl"]).name),
                    "progress_hooks": [update], "postprocessor_hooks": [postprocess]}
            with YoutubeDL(opts) as retry:
                result = retry.extract_info(url, download=True)
            file = Path(result["requested_downloads"][0]["filepath"])
            return file.replace(directory / file.name)


if __name__ == "__main__":
    try:
        print(json.dumps(str(download_video(
            sys.argv[1], Path(sys.argv[2]), sys.argv[3],
            cookie_file=sys.argv[4] if len(sys.argv) > 4 else None
        ))))
    except (DownloadError, TransportError, OSError, subprocess.CalledProcessError) as exc:
        message = str(exc)
        if any(term in message.lower() for term in (
                "sign in to confirm", "not a bot", "http error 403", "po token", "botguard")):
            message = (
                "YouTube blocked FrameDrop's server request with an anti-bot or access check. "
                "PO tokens provide playback tokens but do not clear separate bot or account-verification checks. "
                "Google sign-in to FrameDrop is not a YouTube sign-in. This video cannot be fetched from this server. "
                "Use YouTube's official download options where available, or upload a video file you own or have permission to use."
            )
        sys.exit(message)
