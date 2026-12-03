from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, Field, field_validator, model_validator

from .config import ALL_ASPECT_RATIOS, get_model_info, validate_external_http_url

#: 「百货」结果目录结构：row = 一行一个文件夹，flat = 所有行放进同一个文件夹
FOLDER_MODES: frozenset[str] = frozenset({"row", "flat"})


class SettingsUpdate(BaseModel):
    api_key: str | None = None
    clear_api_key: bool = False
    base_url: str | None = None
    model: str | None = None
    aspect_ratio: str | None = None
    quality: str | None = None
    image_size: str | None = None
    concurrency: int | None = Field(default=None, ge=1, le=10)
    poll_interval_sec: float | None = Field(default=None, ge=1, le=60)
    poll_timeout_sec: int | None = Field(default=None, ge=30, le=3600)
    source_dir: str | None = None
    output_dir: str | None = None
    image_proxy_url: str | None = None
    auto_retry_failed: bool | None = None
    max_retry_count: int | None = Field(default=None, ge=0, le=10)

    @field_validator("base_url", "image_proxy_url")
    @classmethod
    def validate_http_url(cls, value: str | None) -> str | None:
        if value is None or not value.strip():
            return value
        # 这里只做格式/协议检查，不做 DNS 解析：真正的公网校验在 async 路由里跑，
        # 避免设置保存请求把事件循环卡在 getaddrinfo 上。
        return validate_external_http_url(
            value,
            field_name="URL",
            resolve_host=False,
            require_https=True,
        )

    @field_validator("model")
    @classmethod
    def validate_model(cls, value: str | None) -> str | None:
        if value is None or not value.strip():
            return value
        model_id = value.strip()
        info = get_model_info(model_id)
        if info.get("id") != model_id:
            raise ValueError("不支持的模型")
        return model_id

    @field_validator("aspect_ratio")
    @classmethod
    def validate_aspect_ratio(cls, value: str | None) -> str | None:
        if value is None or not value.strip():
            return value
        cleaned = value.strip()
        if cleaned not in ALL_ASPECT_RATIOS:
            raise ValueError("不支持的图片比例")
        return cleaned

    @field_validator("quality")
    @classmethod
    def validate_quality(cls, value: str | None) -> str | None:
        if value is None or not value.strip():
            return value
        cleaned = value.strip()
        if cleaned not in {"auto", "low", "medium", "high"}:
            raise ValueError("不支持的质量选项")
        return cleaned

    @field_validator("image_size")
    @classmethod
    def validate_image_size(cls, value: str | None) -> str | None:
        if value is None or not value.strip():
            return value
        cleaned = value.strip()
        if cleaned not in {"1K", "2K", "4K"}:
            raise ValueError("不支持的图像尺寸")
        return cleaned


class PromptItem(BaseModel):
    prompt: str = Field(..., min_length=1)
    enabled: bool = True
    source_dir: str | None = None
    output_dir: str | None = None
    image_proxy_url: str | None = None
    extra_image_1: str | None = None
    extra_image_2: str | None = None
    # 兼容旧前端字段
    name: str | None = None

    @field_validator("source_dir", "output_dir", "extra_image_1", "extra_image_2")
    @classmethod
    def clean_optional_path(cls, value: str | None) -> str | None:
        if value is None:
            return None
        cleaned = value.strip()
        return cleaned or None


class BatchJobCreate(BaseModel):
    source_dir: str | None = None
    output_dir: str | None = None
    image_proxy_url: str | None = None
    model: str | None = None
    aspect_ratio: str | None = None
    quality: str | None = None
    image_size: str | None = None
    concurrency: int | None = Field(default=None, ge=1, le=10)
    poll_interval_sec: float | None = Field(default=None, ge=1, le=60)
    auto_retry_failed: bool | None = None
    max_retry_count: int | None = Field(default=None, ge=0, le=10)
    prompts: list[PromptItem] = Field(..., min_length=1, max_length=10)
    image_extensions: list[str] = Field(
        default_factory=lambda: [".jpg", ".jpeg", ".png", ".webp", ".bmp"]
    )

    @field_validator("image_extensions")
    @classmethod
    def validate_image_extensions(cls, values: list[str]) -> list[str]:
        allowed = {".jpg", ".jpeg", ".png", ".webp", ".bmp"}
        cleaned = []
        for value in values:
            ext = str(value or "").strip().lower()
            if not ext:
                continue
            if not ext.startswith("."):
                ext = f".{ext}"
            if ext not in allowed:
                raise ValueError("图片扩展名只允许 jpg/jpeg/png/webp/bmp")
            cleaned.append(ext)
        return sorted(set(cleaned)) or sorted(allowed)

    @field_validator("model")
    @classmethod
    def validate_model(cls, value: str | None) -> str | None:
        if value is None or not value.strip():
            return value
        model_id = value.strip()
        info = get_model_info(model_id)
        if info.get("id") != model_id:
            raise ValueError("不支持的模型")
        return model_id

    @field_validator("aspect_ratio")
    @classmethod
    def validate_aspect_ratio(cls, value: str | None) -> str | None:
        if value is None or not value.strip():
            return value
        cleaned = value.strip()
        if cleaned not in ALL_ASPECT_RATIOS:
            raise ValueError("不支持的图片比例")
        return cleaned

    @field_validator("quality")
    @classmethod
    def validate_quality(cls, value: str | None) -> str | None:
        if value is None or not value.strip():
            return value
        cleaned = value.strip()
        if cleaned not in {"auto", "low", "medium", "high"}:
            raise ValueError("不支持的质量选项")
        return cleaned

    @field_validator("image_size")
    @classmethod
    def validate_image_size(cls, value: str | None) -> str | None:
        if value is None or not value.strip():
            return value
        cleaned = value.strip()
        if cleaned not in {"1K", "2K", "4K"}:
            raise ValueError("不支持的图像尺寸")
        return cleaned


class ScheduleCreate(BaseModel):
    run_at: str = Field(..., min_length=1)
    payload: BatchJobCreate


class RowReference(BaseModel):
    """「百货」页面一行里的一张参考图（本机绝对路径）。"""

    path: str = Field(..., min_length=1, max_length=4096)

    @field_validator("path")
    @classmethod
    def clean_path(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("参考图路径不能为空")
        return cleaned


class RowCreate(BaseModel):
    """「百货」页面的一行：模型 + 提示词 + 参考图 + 比例 + 次数。"""

    key: str = Field(default="", max_length=64)
    index: int = Field(default=0, ge=0, le=999)
    model: str
    prompt: str = Field(..., min_length=1)
    aspect_ratio: str = "9:16"
    image_size: str = ""
    quality: str = ""
    count: int = Field(default=1, ge=1, le=50)
    # 本行结果保存目录；留空表示跟随百货全局保存地址
    output_dir: str = Field(default="", max_length=4096)
    refs: list[RowReference] = Field(default_factory=list)

    @field_validator("output_dir")
    @classmethod
    def clean_output_dir(cls, value: str) -> str:
        return value.strip()

    @field_validator("prompt")
    @classmethod
    def clean_prompt(cls, value: str) -> str:
        cleaned = value.strip()
        if not cleaned:
            raise ValueError("提示词不能为空")
        return cleaned

    @field_validator("model")
    @classmethod
    def validate_model(cls, value: str) -> str:
        model_id = value.strip()
        if get_model_info(model_id).get("id") != model_id:
            raise ValueError(f"不支持的模型: {model_id}")
        return model_id

    @field_validator("aspect_ratio")
    @classmethod
    def validate_aspect_ratio(cls, value: str) -> str:
        cleaned = value.strip()
        if cleaned not in ALL_ASPECT_RATIOS:
            raise ValueError("不支持的图片比例")
        return cleaned

    @field_validator("image_size")
    @classmethod
    def validate_image_size(cls, value: str) -> str:
        cleaned = (value or "").strip()
        if cleaned and cleaned not in {"1K", "2K", "4K"}:
            raise ValueError("不支持的图像尺寸")
        return cleaned

    @field_validator("quality")
    @classmethod
    def validate_quality(cls, value: str) -> str:
        cleaned = (value or "").strip()
        if cleaned and cleaned not in {"auto", "low", "medium", "high"}:
            raise ValueError("不支持的质量选项")
        return cleaned

    @model_validator(mode="after")
    def validate_model_capabilities(self) -> "RowCreate":
        """比例要按模型校验：GPT 系列支持的 3:1 对 nano 系列并不存在。

        接口层先挡住，避免整批提交到一半才因为某一行比例不支持而失败。
        """
        info = get_model_info(self.model)
        ratios = info.get("aspect_ratios") or []
        if ratios and self.aspect_ratio not in ratios:
            raise ValueError(f"{self.model} 不支持比例 {self.aspect_ratio}")
        sizes = info.get("image_sizes") or []
        if self.image_size and self.image_size not in sizes:
            raise ValueError(f"{self.model} 不支持分辨率 {self.image_size}")
        return self


class RowJobCreate(BaseModel):
    """一次提交的多行任务。"""

    output_dir: str | None = None
    #: ``row`` = 一行一个文件夹，``flat`` = 所有行的结果放进同一个文件夹
    folder_mode: str = "row"
    concurrency: int | None = Field(default=None, ge=1, le=10)
    poll_interval_sec: float | None = Field(default=None, ge=1, le=60)
    rows: list[RowCreate] = Field(..., min_length=1, max_length=50)

    @field_validator("folder_mode")
    @classmethod
    def clean_folder_mode(cls, value: str) -> str:
        cleaned = str(value or "").strip().lower() or "row"
        if cleaned not in FOLDER_MODES:
            raise ValueError("保存方式只支持「一行一个文件夹」或「全部一个文件夹」")
        return cleaned


class UploadImageRequest(BaseModel):
    """浏览器把拖拽/粘贴得到的图片以 data URL 交给后端暂存。"""

    name: str = Field(default="", max_length=200)
    data_url: str = Field(..., min_length=32, max_length=40_000_000)


class ApiResponse(BaseModel):
    ok: bool = True
    message: str = ""
    data: Any = None
