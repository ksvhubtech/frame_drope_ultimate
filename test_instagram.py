import tempfile
import threading
import unittest
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch
from zipfile import ZipFile

from PIL import Image
from yt_dlp.extractor.instagram import InstagramIE
from yt_dlp.utils import DownloadError
from instagram_download import download_post, preview_source


class PostDownloads(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        self.output = root / "output"
        self.output.mkdir()
        self.media = {"low.jpg": b"small photo", "high.jpg": b"large photo",
                      "low.mp4": b"small video", "high.mp4": b"large video"}
        for name, data in self.media.items():
            (root / name).write_bytes(data)
        server = ThreadingHTTPServer(("127.0.0.1", 0), partial(SimpleHTTPRequestHandler, directory=root))
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        self.base = f"http://127.0.0.1:{server.server_port}"

    def versions(self, ext):
        return [{"url": f"{self.base}/{size}.{ext}", "width": pixels, "height": pixels}
                for size, pixels in [("low", 100), ("high", 1080)]]

    def extract(self, post, kind, action):
        post.update({"pk": "123", "code": "TestPost", "user": {"pk": "456", "username": "creator"},
                     "caption": None, "taken_at": 1600000000})
        def metadata(extractor, url):
            return extractor._extract_product(post, video_id="TestPost", get_comments=False)
        with patch.object(InstagramIE, "_real_extract", metadata):
            return action(f"https://www.instagram.com/{kind}/TestPost/")

    def download(self, post, kind="p"):
        return self.extract(post, kind, lambda url: download_post(url, self.output))

    def test_preview_selects_first_carousel_photo_or_reel_without_downloading(self):
        cdn = "https://cdn.example.invalid/"
        def versions(ext):
            return [{"url": f"{cdn}{size}.{ext}", "width": size, "height": size} for size in (320, 1080)]
        photo = {"pk": "111", "media_type": 1, "image_versions2": {"candidates": versions("jpg")}}
        reel = {"pk": "222", "media_type": 2, "video_versions": versions("mp4")[::-1]}
        preview = self.extract({"media_type": 8, "carousel_media": [photo, reel]}, "p", preview_source)
        self.assertEqual(preview["url"], f"{cdn}1080.jpg")
        self.assertEqual(preview["format_id"], "photo")
        self.assertTrue(preview["carousel"])
        preview = self.extract(reel, "reel", preview_source)
        self.assertEqual(preview["url"], f"{cdn}1080.mp4")
        self.assertFalse(preview["carousel"])
        self.assertEqual(list(self.output.iterdir()), [])

    def test_best_photo_saved_directly(self):
        result = self.download({"media_type": 1, "image_versions2": {"candidates": self.versions("jpg")}})
        self.assertEqual(result.suffix, ".jpg")
        self.assertEqual(result.read_bytes(), self.media["high.jpg"])

    def test_mixed_carousel_uses_best_versions_and_keeps_order(self):
        photo = {"pk": "111", "media_type": 1, "image_versions2": {"candidates": self.versions("jpg")}}
        video = {**photo, "pk": "222", "media_type": 2, "video_versions": self.versions("mp4")[::-1]}
        result = self.download({"media_type": 8, "carousel_media": [video, photo], "carousel_media_count": 2})
        with ZipFile(result) as bundle:
            self.assertEqual(bundle.namelist(), ["Instagram-TestPost-01.mp4", "Instagram-TestPost-02.jpg"])
            self.assertEqual([bundle.read(name) for name in bundle.namelist()],
                             [self.media["high.mp4"], self.media["high.jpg"]])

    def test_selects_largest_photo_even_without_reported_dimensions(self):
        for name, size in [("small.png", (4, 3)), ("large.png", (16, 12))]:
            Image.new("RGB", size).save(self.output.parent / name)
        candidates = [{"url": f"{self.base}/{name}"} for name in ("small.png", "large.png")]
        result = self.download({"media_type": 1, "image_versions2": {"candidates": candidates}})
        with Image.open(result) as image:
            self.assertEqual(image.size, (16, 12))

    def test_video_preview_is_not_delivered_as_a_reel(self):
        with self.assertRaisesRegex(DownloadError, "did not expose a downloadable video"):
            self.download({"media_type": 2, "image_versions2": {"candidates": self.versions("jpg")}}, "reel")
        self.assertEqual(list(self.output.iterdir()), [])
