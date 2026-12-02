from __future__ import annotations

"""「百货」页面的参考图存储与缩略图。

浏览器拖拽 / 粘贴 / 上传得到的图片以 data URL 交给后端，落盘到
``data/uploads``；界面上的缩略图统一由 ``data/thumbs`` 缓存提供，避免每
次轮询都把原图重新读一遍。所有路径校验都走 ``config.assert_row_reference``，
和真正的任务提交共用同一套规则。
"""

import base64
import binascii
import hashlib
import io
import mimetypes
import re
import time
import uuid
from pathlib import Path
from typing import Any

from PIL import Image, ImageOps, UnidentifiedImageError

from .config import assert_row_reference, thumbs_dir, uploads_dir

#: 单张参考图上限（解码后）。商品实拍图通常 2–8MB，25MB 足够且能挡住误传。
MAX_IMAGE_BYTES = 25 * 1024 * 1024

#: 缩略图源文件上限。本地路径引用不受浏览器 25MB 上传限制约束，
#: 这里防止一张超大图在缩略图生成时把内存打满。
MAX_THUMB_SOURCE_BYTES = 128 * 1024 * 1024
MAX_THUMB_SOURCE_PIXELS = 80_000_000

#: 单张缩略图上限（像素边长）。
MAX_THUMB_SIZE = 1024

_IMAGE_SUFFIXES = {".jpg", ".jpeg", ".png", ".webp", ".bmp"}
_MIME_TO_SUFFIX = {
    "image/jpeg": ".jpg",
    "image/jpg": ".jpg",
    "image/png": ".png",
    "image/webp": ".webp",
    "image/bmp": ".bmp",
}
_SUFFIX_TO_MIME = {
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".png": "image/png",
    ".webp": "image/webp",
    ".bmp": "image/bmp",
}

_SAFE_NAME = re.compile(r"[^\w\u4e00-\u9fff.\- ]+", re.UNICODE)


def _sanitize_name(raw: str) -> str:
    name = Path(str(raw or "")).name.strip()
    name = _SAFE_NAME.sub("_", name).strip(" ._")
    return name[:80] or "image"


def _image_size(path: Path) -> tuple[int, int]:
    try:
        with Image.open(path) as image:
            return int(image.width), int(image.height)
    except (UnidentifiedImageError, OSError, ValueError):
        return 0, 0


def save_data_url(name: str, data_url: str) -> dict[str, Any]:
    """把 data URL 解码落盘，返回界面需要的记录。"""
    header, _, payload = str(data_url).partition(",")
    if not payload or "base64" not in header:
        raise ValueError("图片数据格式不正确，请重新拖入或粘贴")
    mime = header[5:].split(";", 1)[0].strip().lower()
    suffix = _MIME_TO_SUFFIX.get(mime)
    if not suffix:
        # 少数浏览器给的是 image/heic 之类；仍按 PNG 存会误导，直接拒绝
        raise ValueError(f"不支持的图片格式：{mime or '未知'}")
    try:
        data = base64.b64decode(payload, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise ValueError("图片数据损坏，请重新选择图片") from exc
    if not data:
        raise ValueError("图片内容为空")
    if len(data) > MAX_IMAGE_BYTES:
        raise ValueError(f"图片超过 {MAX_IMAGE_BYTES // (1024 * 1024)}MB，请先压缩后再添加")

    clean_name = _sanitize_name(name)
    if Path(clean_name).suffix.lower() not in _IMAGE_SUFFIXES:
        clean_name = f"{clean_name}{suffix}"
    digest = hashlib.sha1(data).hexdigest()[:16]
    target = uploads_dir() / f"{digest}__{clean_name}"
    # 先写临时文件并验证，确认是能解码的图片后再原子替换，
    # 避免损坏图片在 uploads 目录里留下无法打开的孤儿文件。
    tmp = target.with_name(f"{target.name}.{uuid.uuid4().hex}.tmp")
    try:
        tmp.write_bytes(data)
        width, height = _image_size(tmp)
        if not width or not height:
            raise ValueError("无法读取这张图片，请换一张")
        tmp.replace(target)
    finally:
        tmp.unlink(missing_ok=True)
    return {
        "path": str(target.resolve()),
        "name": clean_name,
        "size": len(data),
        "width": width,
        "height": height,
        "mtime": time.time(),
    }


def _entry(path: Path, mtime: float) -> dict[str, Any]:
    name = path.name
    if "__" in name:
        name = name.split("__", 1)[1]
    try:
        size = path.stat().st_size
    except OSError:
        return {}
    return {
        "path": str(path.resolve()),
        "name": name,
        "size": size,
        "mtime": mtime,
    }


def list_recent(limit: int = 60) -> list[dict[str, Any]]:
    """最近上传的参考图，供「画廊选图」使用。只读目录信息，不解码图片。"""
    limit = max(1, min(int(limit or 60), 200))
    folder = uploads_dir()
    found: list[tuple[float, Path]] = []
    for item in folder.iterdir():
        if not item.is_file() or item.suffix.lower() not in _IMAGE_SUFFIXES:
            continue
        try:
            found.append((item.stat().st_mtime, item))
        except OSError:
            continue
    found.sort(key=lambda pair: pair[0], reverse=True)
    entries: list[dict[str, Any]] = []
    for mtime, item in found[:limit]:
        entry = _entry(item, mtime)
        if entry:
            entries.append(entry)
    return entries


def raw_image(path: str) -> tuple[Path, str]:
    """校验并返回原图路径与 media type（用于灯箱大图）。"""
    resolved = assert_row_reference(Path(path), field_name="图片")
    return resolved, _SUFFIX_TO_MIME.get(resolved.suffix.lower(), "application/octet-stream")


def thumbnail_for(path: str, size: int = 96) -> tuple[Path, str]:
    """返回缩略图文件。按源文件 mtime 缓存，第二次起直接命中。"""
    source = assert_row_reference(Path(path), field_name="图片")
    size = max(32, min(int(size or 96), MAX_THUMB_SIZE))
    try:
        stat = source.stat()
    except OSError as exc:
        raise ValueError("图片不存在") from exc
    if stat.st_size > MAX_THUMB_SOURCE_BYTES:
        raise ValueError(
            f"图片超过 {MAX_THUMB_SOURCE_BYTES // (1024 * 1024)}MB，无法生成缩略图"
        )

    key = hashlib.sha1(
        f"{source}|{stat.st_mtime_ns}|{stat.st_size}|{size}".encode("utf-8")
    ).hexdigest()
    target = thumbs_dir() / f"{key}.jpg"
    if target.exists() and target.stat().st_size > 0:
        return target, "image/jpeg"

    try:
        with Image.open(source) as image:
            if image.width * image.height > MAX_THUMB_SOURCE_PIXELS:
                raise ValueError(
                    f"图片像素过大（{image.width}×{image.height}），无法生成缩略图"
                )
            image = ImageOps.exif_transpose(image)
            image.thumbnail((size, size), Image.Resampling.LANCZOS)
            if image.mode in {"RGBA", "LA"} or (image.mode == "P" and "transparency" in image.info):
                rgba = image.convert("RGBA")
                canvas = Image.new("RGB", rgba.size, (255, 255, 255))
                canvas.paste(rgba, mask=rgba.getchannel("A"))
                image = canvas
            elif image.mode != "RGB":
                image = image.convert("RGB")
            buffer = io.BytesIO()
            image.save(buffer, format="JPEG", quality=84, optimize=True)
    except ValueError as exc:
        raise ValueError(str(exc) or "无法生成缩略图，这张图片可能已损坏") from exc
    except (UnidentifiedImageError, OSError, Image.DecompressionBombError) as exc:
        raise ValueError("无法生成缩略图，这张图片可能已损坏") from exc

    # 同一张图可能被并行请求两次，临时文件名不能共用，否则会写坏 JPEG
    tmp = target.with_name(f"{target.stem}.{uuid.uuid4().hex}.tmp")
    tmp.write_bytes(buffer.getvalue())
    tmp.replace(target)
    return target, "image/jpeg"


def guess_media_type(path: str) -> str:
    suffix = Path(str(path or "")).suffix.lower()
    return _SUFFIX_TO_MIME.get(suffix) or mimetypes.guess_type(str(path))[0] or "application/octet-stream"
