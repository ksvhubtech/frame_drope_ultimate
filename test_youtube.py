import subprocess
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

from yt_dlp import YoutubeDL
from yt_dlp.utils import DownloadError
from youtube_download import download_video


class YouTubeTransfers(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        temp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(temp.cleanup)
        root = cls.media_root = Path(temp.name)
        ffmpeg = ["ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error"]
        subprocess.run(ffmpeg + ["-f", "lavfi", "-i", "color=s=64x64:r=5", "-f", "lavfi", "-i",
                                 "anullsrc=r=8000:cl=mono", "-t", "0.4", "-c:v", "mpeg4",
                                 "-c:a", "aac", str(root / "both.mp4")], check=True)
        subprocess.run(ffmpeg + ["-i", str(root / "both.mp4"), "-map", "0:v", "-c", "copy", str(root / "v.mp4"),
                                 "-map", "0:a", "-c", "copy", str(root / "a.m4a")], check=True)
        pair = threading.Barrier(2)

        class Media(BaseHTTPRequestHandler):
            def do_GET(self):
                name = self.path[1:]
                if name not in ("v.mp4", "a.m4a", "both.mp4"):
                    return self.send_error(404)
                if name != "both.mp4":
                    try:
                        pair.wait(timeout=5)
                    except threading.BrokenBarrierError:
                        return self.send_error(409, "Tracks did not overlap")
                data = (root / name).read_bytes()
                self.send_response(200)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

        server = ThreadingHTTPServer(("127.0.0.1", 0), Media)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        cls.addClassCleanup(server.server_close)
        cls.addClassCleanup(server.shutdown)
        cls.base = f"http://127.0.0.1:{server.server_port}"

    def download(self, info, folder):
        messages = []
        with patch.object(YoutubeDL, "extract_info", return_value={"id": "sample", "title": "Sample", **info}) as extract:
            file = download_video("https://youtu.be/abcdefghijk", Path(folder), "node", messages.append)
        extract.assert_called_once()
        subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-i", str(file), "-map", "0:v", "-map", "0:a",
                        "-c", "copy", "-f", "null", "-"], check=True)
        return file, messages

    def test_both_tracks_start_before_either_finishes(self):
        tracks = [
            {"url": self.base + "/v.mp4", "protocol": "http", "vcodec": "mpeg4", "acodec": "none"},
            {"url": self.base + "/a.m4a", "protocol": "http", "vcodec": "none", "acodec": "aac"},
        ]
        with tempfile.TemporaryDirectory() as folder:
            file, messages = self.download({"requested_formats": tracks}, folder)
            self.assertEqual(list(Path(folder).iterdir()), [file])
            self.assertTrue(any("MiB received" in m for m in messages))

    def test_combined_stream_uses_native_downloader_without_refetching_metadata(self):
        with tempfile.TemporaryDirectory() as folder:
            file, _ = self.download({"url": self.base + "/both.mp4", "ext": "mp4",
                                     "vcodec": "mpeg4", "acodec": "aac"}, folder)
            self.assertEqual(file.suffix, ".mp4")

    def test_stalled_video_resumes_on_refreshed_url_without_redownloading_audio(self):
        requests = []
        release = threading.Event()
        video = (self.media_root / "v.mp4").read_bytes()
        audio = (self.media_root / "a.m4a").read_bytes()

        class Media(BaseHTTPRequestHandler):
            def do_GET(self):
                byte_range = self.headers.get("Range")
                requests.append((self.path, byte_range))
                data = audio if self.path == "/audio" else video
                start = int(byte_range[6:].split("-")[0]) if byte_range else 0
                self.send_response(206 if byte_range else 200)
                if byte_range:
                    self.send_header("Content-Range", f"bytes {start}-{len(data)-1}/{len(data)}")
                self.send_header("Content-Length", str(len(data) - start))
                self.end_headers()
                if self.path == "/stalled":
                    self.wfile.write(data[start:start+64])
                    self.wfile.flush()
                    release.wait(5)
                else:
                    self.wfile.write(data[start:])

        server = ThreadingHTTPServer(("127.0.0.1", 0), Media)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        self.addCleanup(release.set)
        base = f"http://127.0.0.1:{server.server_port}"
        tracks = [
            {"format_id": "v", "url": base + "/stalled", "protocol": "http", "vcodec": "mpeg4",
             "acodec": "none", "filesize": len(video)},
            {"format_id": "a", "url": base + "/audio", "protocol": "http", "acodec": "aac", "vcodec": "none"},
        ]
        initial = {"id": "sample", "title": "Sample", "requested_formats": tracks}
        fresh = {**initial, "formats": [{**tracks[0], "url": base + "/fresh"}, tracks[1]]}
        messages = []
        def short_timeout(opts, **kwargs):
            return YoutubeDL({**opts, "proxy": "", "socket_timeout": 0.5, "buffersize": 64, "retries": 0}, **kwargs)

        with tempfile.TemporaryDirectory() as folder, patch("youtube_download.YoutubeDL", side_effect=short_timeout), \
                patch.object(YoutubeDL, "extract_info", side_effect=[initial, fresh]) as lookup:
            file = download_video("https://youtu.be/abcdefghijk", Path(folder), "node", messages.append)
            self.assertEqual(lookup.call_count, 2)
            self.assertEqual([p for p, _ in requests].count("/audio"), 1)
            self.assertRegex(next(r for p, r in requests if p == "/fresh"), r"^bytes=64-\d+$")
            self.assertTrue(any("Refreshing" in msg for msg in messages))
            subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-xerror", "-i", str(file),
                            "-map", "0:v", "-map", "0:a", "-f", "null", "-"], check=True)

    def test_native_download_refreshes_once_only_for_timeout(self):
        info = {"id": "sample", "title": "Sample", "url": self.base + "/both.mp4", "ext": "mp4"}
        for error, lookups in [("Read timed out.", 2), ("HTTP Error 403: Forbidden", 1)]:
            with self.subTest(error=error), tempfile.TemporaryDirectory() as folder, \
                    patch.object(YoutubeDL, "extract_info", side_effect=[info, DownloadError(error)]) as lookup, \
                    patch.object(YoutubeDL, "process_ie_result", side_effect=DownloadError(error)):
                with self.assertRaisesRegex(DownloadError, error):
                    download_video("https://youtu.be/abcdefghijk", Path(folder), "node", lambda _: None)
                self.assertEqual(lookup.call_count, lookups)

    def test_native_progress_reports_title_and_real_eta_then_clears_eta_for_merging(self):
        events = []
        with tempfile.TemporaryDirectory() as folder, patch("youtube_download.YoutubeDL") as constructor:
            worker = constructor.return_value.__enter__.return_value
            worker.extract_info.return_value = {"id": "sample", "title": "Sample video"}
            output = str(Path(folder) / "sample.mp4")

            def transfer(info, download):
                hook = worker.add_progress_hook.call_args.args[0]
                hook({"downloaded_bytes": 100, "total_bytes": 1000, "eta": 12})
                postprocess = worker.add_postprocessor_hook.call_args.args[0]
                postprocess({"status": "started", "postprocessor": "Merger"})
                return {"requested_downloads": [{"filepath": output}]}

            worker.process_ie_result.side_effect = transfer
            download_video("https://youtu.be/abcdefghijk", Path(folder), "node",
                           lambda _: None, lambda **value: events.append(value))
        self.assertEqual(events[0]["title"], "Sample video")
        self.assertEqual(events[1]["eta_seconds"], 12)
        self.assertEqual(events[2], {})
