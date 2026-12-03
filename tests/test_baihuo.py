"""百货行式任务的回归测试。

只测纯本机逻辑：模型/比例校验、参考图去重与顺序、行任务拆分、上传暂存与
缩略图。不联网、不启动 Web 服务，也不依赖真实 API Key。
"""

from __future__ import annotations

import asyncio
import base64
import io
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from PIL import Image
from pydantic import ValidationError

import backend.job_manager as jm
from backend import api_client, config, uploads
from backend.api_client import NoovaApiError, NoovaClient
from backend.config import validate_external_http_url
from backend.job_manager import BatchJob, JobManager, JobTask
from backend.models import RowCreate, RowJobCreate


def make_png(path: Path, color: tuple[int, int, int] = (200, 50, 50), size: tuple[int, int] = (32, 32)) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    Image.new("RGB", size, color).save(path)
    return path


class BaihuoBackendTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        root = Path(self._tmp.name)
        self.addCleanup(self._tmp.cleanup)
        self.data_dir = root / "data"
        self.output_dir = root / "outputs"
        self.output_dir.mkdir(parents=True, exist_ok=True)

        patches = [
            mock.patch.object(config, "DATA_DIR", self.data_dir),
            mock.patch.object(config, "CONFIG_PATH", self.data_dir / "settings.json"),
            mock.patch.object(config, "JOBS_PATH", self.data_dir / "jobs.json"),
            mock.patch.object(config, "SCHEDULES_PATH", self.data_dir / "schedules.json"),
            mock.patch.object(jm, "JOBS_PATH", self.data_dir / "jobs.json"),
            mock.patch.object(jm, "SCHEDULES_PATH", self.data_dir / "schedules.json"),
        ]
        for patch in patches:
            patch.start()
            self.addCleanup(patch.stop)

        self.settings = {
            "api_key": "test-key",
            "base_url": "https://example.com",
            "output_dir": str(self.output_dir),
            "concurrency": 3,
            "poll_interval_sec": 1,
            "quality": "auto",
            "auto_retry_failed": False,
            "max_retry_count": 0,
        }
        settings_patch = mock.patch.object(jm, "load_settings", lambda: dict(self.settings))
        settings_patch.start()
        self.addCleanup(settings_patch.stop)

        self.manager = JobManager()
        # 不真正启动后台任务，测试只关心创建出来的任务结构
        self.manager._start_job_task = lambda job_id: None  # type: ignore[method-assign]

    def ref(self, name: str, color: tuple[int, int, int] = (20, 80, 160)) -> Path:
        return make_png(Path(self._tmp.name) / "refs" / name, color)

    # ---- 模型 / 行参数校验 ----

    def test_row_model_and_ratio_are_validated(self) -> None:
        with self.assertRaises(ValidationError):
            RowCreate(model="not-a-model", prompt="商品图")
        with self.assertRaises(ValidationError):
            RowCreate(model="nano-banana-2", prompt="商品图", aspect_ratio="3:1")
        with self.assertRaises(ValidationError):
            RowCreate(model="nano-banana-2", prompt="商品图", image_size="8K")
        with self.assertRaises(ValidationError):
            RowCreate(model="nano-banana-2", prompt="   ")
        # 合法组合必须通过
        row = RowCreate(
            model="nano-banana-2",
            prompt="红色保温杯，白底棚拍",
            aspect_ratio="1:1",
            image_size="2K",
            count=3,
            refs=[{"path": str(self.ref("ok.png"))}],
        )
        self.assertEqual(row.count, 3)
        self.assertEqual(len(row.refs), 1)

    def test_prompt_has_no_artificial_length_limit(self) -> None:
        long_prompt = "商品图" * 5000  # 15000 字符，刻意超过旧版 8000
        row = RowCreate(model="nano-banana-2", prompt=long_prompt, aspect_ratio="1:1", count=1)
        self.assertEqual(len(row.prompt), len(long_prompt))

    def test_image_size_must_match_model_capability(self) -> None:
        with self.assertRaises(ValidationError):
            RowCreate(model="GPT Image 2.5 sunburst", prompt="商品图", image_size="2K")
        row = RowCreate(model="nano-banana-2", prompt="商品图", image_size="2K")
        self.assertEqual(row.image_size, "2K")

    def test_api_url_requires_https(self) -> None:
        with self.assertRaises(ValueError):
            validate_external_http_url(
                "http://example.com", field_name="API Base URL", resolve_host=False, require_https=True
            )
        self.assertEqual(
            validate_external_http_url(
                "https://example.com/", field_name="API Base URL", resolve_host=False, require_https=True
            ),
            "https://example.com",
        )
        # 下载地址仍然允许 http（结果图 CDN 可能不是 https）
        self.assertEqual(
            validate_external_http_url("http://example.com/a.png", resolve_host=False),
            "http://example.com/a.png",
        )

    # ---- 参考图顺序 / 去重 / 任务拆分 ----

    def test_rows_job_splits_tasks_and_keeps_source_order(self) -> None:
        # 上传暂存的真实文件名带 16 位摘要前缀，结果命名要还原成原名
        first = self.ref("0123456789abcdef__first.png")
        second = self.ref("second.png", (160, 90, 30))

        job = asyncio.run(
            self.manager.create_rows_job(
                {
                    "output_dir": str(self.output_dir),
                    "rows": [
                        {
                            "key": "row-a",
                            "index": 0,
                            "model": "nano-banana-2",
                            "prompt": "正面商品图",
                            "aspect_ratio": "1:1",
                            "image_size": "2K",
                            "count": 2,
                            "refs": [{"path": str(first)}, {"path": str(second)}],
                        },
                        {
                            "key": "row-b",
                            "index": 1,
                            "model": "GPT Image 2.5 sunburst",
                            "prompt": "侧面商品图",
                            "aspect_ratio": "9:16",
                            "count": 1,
                            "refs": [],
                        },
                    ],
                }
            )
        )

        self.assertEqual(job.kind, "baihuo")
        self.assertEqual(len(job.tasks), 3)
        # 显式给了「百货保存地址」就直接用它本身，不再额外套一层「百货」
        self.assertEqual(job.output_dir, str(self.output_dir.resolve()))

        tasks_a = [task for task in job.tasks if task.row_key == "row-a"]
        self.assertEqual(len(tasks_a), 2)
        for task in tasks_a:
            self.assertEqual(task.model, "nano-banana-2")
            self.assertEqual(task.aspect_ratio, "1:1")
            self.assertEqual(task.image_size, "2K")
            # 第一张参考图是源图，后面的作为固定参考图
            self.assertEqual(task.image_path, str(first.resolve()))
            self.assertEqual(task.image_name, "first.png")
            self.assertEqual(task.extra_image_1, str(second.resolve()))
            self.assertEqual(task.extra_image_2, "")
            # nano 系列不支持 quality，留空；GPT 系列才回填设置里的默认值
            self.assertEqual(task.quality, "")
        self.assertEqual({task.output_name for task in tasks_a}, {"first_01", "first_02"})
        self.assertTrue(all("行1-" in task.output_dir for task in tasks_a))

        task_b = next(task for task in job.tasks if task.row_key == "row-b")
        self.assertEqual(task_b.image_path, "")
        self.assertEqual(task_b.image_size, "")
        self.assertEqual(task_b.output_name, "行2")
        self.assertTrue("行2-" in task_b.output_dir)
        self.assertEqual(task_b.quality, "auto")

        as_dict = job.to_dict()
        self.assertEqual(as_dict["kind"], "baihuo")
        self.assertEqual({item["row_key"] for item in as_dict["tasks"]}, {"row-a", "row-b"})

    def test_rows_job_falls_back_to_settings_output_dir(self) -> None:
        # 没给「百货保存地址」时退回设置里的输出目录，并在其下建「百货」
        job = asyncio.run(
            self.manager.create_rows_job(
                {
                    "rows": [
                        {
                            "key": "row-a",
                            "model": "nano-banana-2",
                            "prompt": "回退输出目录",
                            "aspect_ratio": "1:1",
                            "count": 1,
                            "refs": [],
                        }
                    ],
                }
            )
        )
        self.assertEqual(job.output_dir, str((self.output_dir / "百货").resolve()))
        self.assertIn("行1-", job.tasks[0].output_dir)

    def test_row_output_dir_overrides_global_address(self) -> None:
        # 行级保存地址优先：直接写进该目录，不再套「行N-提示词」子目录
        row_out = self.output_dir / "指定行目录"
        row_out.mkdir(parents=True, exist_ok=True)
        job = asyncio.run(
            self.manager.create_rows_job(
                {
                    "output_dir": str(self.output_dir),
                    "rows": [
                        {
                            "key": "row-a",
                            "model": "nano-banana-2",
                            "prompt": "行级地址",
                            "aspect_ratio": "1:1",
                            "count": 1,
                            "output_dir": str(row_out),
                            "refs": [],
                        }
                    ],
                }
            )
        )
        task = job.tasks[0]
        self.assertEqual(task.output_dir, str(row_out.resolve()))
        self.assertEqual(job.output_dir, str(self.output_dir.resolve()))

    def test_rows_job_flat_mode_puts_every_row_in_one_folder(self) -> None:
        # 「全部放一个文件夹」：不再按行建「行N-提示词」子目录
        first = self.ref("flat-a.png")
        second = self.ref("flat-b.png", (30, 120, 60))
        job = asyncio.run(
            self.manager.create_rows_job(
                {
                    "output_dir": str(self.output_dir),
                    "folder_mode": "flat",
                    "rows": [
                        {
                            "key": "row-a",
                            "model": "nano-banana-2",
                            "prompt": "第一行",
                            "aspect_ratio": "1:1",
                            "count": 1,
                            "refs": [{"path": str(first)}],
                        },
                        {
                            "key": "row-b",
                            "model": "nano-banana-2",
                            "prompt": "第二行",
                            "aspect_ratio": "1:1",
                            "count": 1,
                            "refs": [{"path": str(second)}],
                        },
                    ],
                }
            )
        )
        self.assertEqual({task.output_dir for task in job.tasks}, {str(self.output_dir.resolve())})
        self.assertEqual({task.output_name for task in job.tasks}, {"flat-a", "flat-b"})

    def test_flat_mode_names_do_not_collide(self) -> None:
        # 同一个目录里两行用同一张源图：输出名要提前错开，避免互相覆盖
        same = self.ref("same-flat.png")
        job = asyncio.run(
            self.manager.create_rows_job(
                {
                    "output_dir": str(self.output_dir),
                    "folder_mode": "flat",
                    "rows": [
                        {
                            "key": "row-a",
                            "model": "nano-banana-2",
                            "prompt": "第一段提示词",
                            "aspect_ratio": "1:1",
                            "count": 1,
                            "refs": [{"path": str(same)}],
                        },
                        {
                            "key": "row-b",
                            "model": "nano-banana-2",
                            "prompt": "第二段提示词",
                            "aspect_ratio": "1:1",
                            "count": 1,
                            "refs": [{"path": str(same)}],
                        },
                    ],
                }
            )
        )
        self.assertEqual(sorted(task.output_name for task in job.tasks), ["same-flat", "same-flat_2"])

    def test_unknown_folder_mode_is_rejected(self) -> None:
        with self.assertRaisesRegex(ValidationError, "保存方式"):
            RowJobCreate(
                output_dir=str(self.output_dir),
                folder_mode="weird",
                rows=[{"model": "nano-banana-2", "prompt": "保存方式", "aspect_ratio": "1:1"}],
            )
        with self.assertRaisesRegex(ValueError, "保存方式"):
            asyncio.run(
                self.manager.create_rows_job(
                    {
                        "output_dir": str(self.output_dir),
                        "folder_mode": "weird",
                        "rows": [
                            {
                                "key": "row-a",
                                "model": "nano-banana-2",
                                "prompt": "保存方式",
                                "aspect_ratio": "1:1",
                                "count": 1,
                                "refs": [],
                            }
                        ],
                    }
                )
            )

    def test_reference_images_are_unlimited_and_first_is_source(self) -> None:
        refs = [self.ref(f"ref-{index}.png", (20 * index, 60, 120)) for index in range(5)]
        job = asyncio.run(
            self.manager.create_rows_job(
                {
                    "output_dir": str(self.output_dir),
                    "rows": [
                        {
                            "key": "row-a",
                            "model": "nano-banana-2",
                            "prompt": "五张参考图",
                            "aspect_ratio": "1:1",
                            "count": 1,
                            "refs": [{"path": str(path)} for path in refs],
                        }
                    ],
                }
            )
        )
        task = job.tasks[0]
        # 张数不限；第一张是源图，其余全部作为固定参考图
        self.assertEqual(task.image_path, str(refs[0].resolve()))
        self.assertEqual(task.ref_images, [str(path.resolve()) for path in refs[1:]])
        self.assertEqual(task.output_name, "ref-0")

    def test_duplicate_reference_paths_are_deduped(self) -> None:
        same = self.ref("same.png")
        job = asyncio.run(
            self.manager.create_rows_job(
                {
                    "output_dir": str(self.output_dir),
                    "rows": [
                        {
                            "key": "row-a",
                            "model": "nano-banana-2",
                            "prompt": "同图重复",
                            "aspect_ratio": "1:1",
                            "count": 1,
                            "refs": [{"path": str(same)}, {"path": str(same)}],
                        }
                    ],
                }
            )
        )
        task = job.tasks[0]
        self.assertEqual(task.image_path, str(same.resolve()))
        self.assertEqual(task.extra_image_1, "")
        self.assertEqual(task.extra_image_2, "")

    def test_duplicate_row_keys_get_distinct_keys(self) -> None:
        job = asyncio.run(
            self.manager.create_rows_job(
                {
                    "output_dir": str(self.output_dir),
                    "rows": [
                        {
                            "key": "same",
                            "index": 0,
                            "model": "nano-banana-2",
                            "prompt": "第一行",
                            "aspect_ratio": "1:1",
                            "count": 1,
                        },
                        {
                            "key": "same",
                            "index": 1,
                            "model": "nano-banana-2",
                            "prompt": "第二行",
                            "aspect_ratio": "1:1",
                            "count": 1,
                        },
                    ],
                }
            )
        )
        keys = [task.row_key for task in job.tasks]
        self.assertEqual(len(keys), 2)
        self.assertNotEqual(keys[0], keys[1])

    def test_total_image_limit_is_enforced(self) -> None:
        rows = [
            {
                "key": f"row-{index}",
                "index": index,
                "model": "nano-banana-2",
                "prompt": f"第 {index} 行",
                "aspect_ratio": "1:1",
                "count": 50,
            }
            for index in range(5)
        ]
        with self.assertRaisesRegex(ValueError, "200"):
            asyncio.run(self.manager.create_rows_job({"output_dir": str(self.output_dir), "rows": rows}))

    def test_missing_reference_file_is_rejected(self) -> None:
        with self.assertRaisesRegex(ValueError, "参考图"):
            asyncio.run(
                self.manager.create_rows_job(
                    {
                        "output_dir": str(self.output_dir),
                        "rows": [
                            {
                                "key": "row-a",
                                "model": "nano-banana-2",
                                "prompt": "参考图不存在",
                                "aspect_ratio": "1:1",
                                "count": 1,
                                "refs": [{"path": str(Path(self._tmp.name) / "missing.png")}],
                            }
                        ],
                    }
                )
            )

    def test_missing_api_key_fails_before_job_creation(self) -> None:
        self.settings["api_key"] = ""
        with self.assertRaisesRegex(ValueError, "API Key"):
            asyncio.run(
                self.manager.create_rows_job(
                    {
                        "output_dir": str(self.output_dir),
                        "rows": [
                            {
                                "key": "row-a",
                                "model": "nano-banana-2",
                                "prompt": "没有 key",
                                "aspect_ratio": "1:1",
                                "count": 1,
                            }
                        ],
                    }
                )
            )

    def test_batch_job_requires_api_key_and_valid_model_ratio(self) -> None:
        source = Path(self._tmp.name) / "source"
        make_png(source / "a.png")
        payload = {
            "model": "nano-banana-2",
            "aspect_ratio": "1:1",
            "prompts": [
                {"prompt": "批量", "source_dir": str(source), "output_dir": str(self.output_dir)}
            ],
        }
        self.settings["api_key"] = ""
        with self.assertRaisesRegex(ValueError, "API Key"):
            asyncio.run(self.manager.create_job(payload))

        self.settings["api_key"] = "test-key"
        with self.assertRaisesRegex(ValueError, "不支持比例"):
            asyncio.run(self.manager.create_job({**payload, "aspect_ratio": "3:1"}))

    def test_image_preparation_rejects_oversized_source(self) -> None:
        path = self.ref("too-big.png")
        with mock.patch.object(api_client, "MAX_SOURCE_IMAGE_BYTES", 10):
            with self.assertRaisesRegex(NoovaApiError, "上限"):
                NoovaClient._prepare_image_bytes(path)
        with mock.patch.object(api_client, "MAX_SOURCE_IMAGE_PIXELS", 10):
            with self.assertRaisesRegex(NoovaApiError, "像素过大"):
                NoovaClient._prepare_image_bytes(path)

    def test_thumbnail_rejects_oversized_source(self) -> None:
        path = self.ref("thumb-big.png")
        with mock.patch.object(uploads, "MAX_THUMB_SOURCE_BYTES", 10):
            with self.assertRaisesRegex(ValueError, "图片超过"):
                uploads.thumbnail_for(str(path), 44)

    def test_invalid_upload_does_not_leave_orphan_file(self) -> None:
        folder = uploads.uploads_dir()
        before = {item.name for item in folder.iterdir() if item.is_file()}
        with self.assertRaises(ValueError):
            uploads.save_data_url("bad.png", "data:image/png;base64,not-base64!!")
        after = {item.name for item in folder.iterdir() if item.is_file()}
        self.assertEqual(before, after)

    def test_settings_write_is_atomic_and_corrupt_file_is_backed_up(self) -> None:
        config.save_settings({"api_key": "secret-value", "base_url": "https://example.com"})
        self.assertFalse(config.CONFIG_PATH.with_suffix(".tmp").exists())
        config.CONFIG_PATH.write_text("{not-json", encoding="utf-8")
        loaded = config.load_settings()
        self.assertEqual(loaded["api_key"], "")
        backups = list(config.DATA_DIR.glob("settings.corrupt-*.json"))
        self.assertEqual(len(backups), 1)
        self.assertIn("{not-json", backups[0].read_text(encoding="utf-8"))

    def test_uploaded_file_name_prefix_is_stripped_for_output(self) -> None:
        self.assertEqual(
            jm.display_image_name(Path("0123456789abcdef__商品 图.png")),
            "商品 图.png",
        )
        # 不是 16 位摘要前缀的名字保持原样，不能误伤正常文件名
        self.assertEqual(jm.display_image_name(Path("abc__商品图.png")), "abc__商品图.png")
        self.assertEqual(jm.display_image_name(Path("普通商品.png")), "普通商品.png")

    # ---- 上传暂存 / 缩略图 ----

    def test_upload_thumbnail_and_recent_list(self) -> None:
        buffer = io.BytesIO()
        Image.new("RGB", (48, 32), (90, 140, 220)).save(buffer, format="PNG")
        data_url = "data:image/png;base64," + base64.b64encode(buffer.getvalue()).decode("ascii")

        record = uploads.save_data_url("测试 图.png", data_url)
        saved = Path(record["path"])
        self.assertTrue(saved.is_file())
        self.assertEqual(record["name"], "测试 图.png")
        self.assertEqual((record["width"], record["height"]), (48, 32))

        thumb, media_type = uploads.thumbnail_for(record["path"], 44)
        self.assertEqual(media_type, "image/jpeg")
        self.assertTrue(thumb.is_file())
        with Image.open(thumb) as image:
            self.assertLessEqual(max(image.size), 44)

        recent = uploads.list_recent(limit=5)
        self.assertEqual(recent[0]["path"], record["path"])
        self.assertEqual(recent[0]["name"], "测试 图.png")

        raw_path, raw_type = uploads.raw_image(record["path"])
        self.assertEqual(raw_path, saved.resolve())
        self.assertEqual(raw_type, "image/png")

    # ---- 任务序列化 ----

    def test_job_task_roundtrip_keeps_row_fields(self) -> None:
        task = JobTask(
            id="t1",
            image_path="",
            image_name="x.png",
            prompt_name="p",
            prompt="prompt",
            source_dir="",
            output_dir="out",
            row_key="row-a",
            row_index=2,
            model="nano-banana-2",
            aspect_ratio="1:1",
            quality="high",
            image_size="2K",
            output_name="行3",
        )
        restored = JobTask.from_dict(task.to_dict())
        self.assertEqual(restored.row_key, "row-a")
        self.assertEqual(restored.row_index, 2)
        self.assertEqual(restored.model, "nano-banana-2")
        self.assertEqual(restored.output_name, "行3")

    def test_job_from_dict_keeps_baihuo_kind(self) -> None:
        job = BatchJob(
            id="job1",
            source_dir="",
            output_dir="out",
            model="nano-banana-2",
            aspect_ratio="1:1",
            quality="auto",
            concurrency=2,
            kind="baihuo",
        )
        restored = BatchJob.from_dict(job.to_dict())
        self.assertEqual(restored.kind, "baihuo")


if __name__ == "__main__":
    unittest.main()
