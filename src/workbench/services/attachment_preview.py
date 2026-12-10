"""用 macOS Quartz 将 PDF 页面渲染为侧边栏可显示的图片。"""
from __future__ import annotations

import math
from pathlib import Path

from workbench.core.errors import BadRequest, NotFound


def _pdf(path: Path):
    try:
        import Quartz
        from Foundation import NSURL
    except ImportError as exc:
        raise BadRequest("当前系统无法预览 PDF") from exc
    with path.open("rb") as source:
        if b"%PDF-" not in source.read(1024):
            raise BadRequest("此附件不是有效的 PDF")
    doc = Quartz.CGPDFDocumentCreateWithURL(NSURL.fileURLWithPath_(str(path)))
    if doc is None:
        raise BadRequest("无法打开 PDF")
    if not Quartz.CGPDFDocumentIsUnlocked(doc):
        raise BadRequest("PDF 需要密码，请保存后打开")
    count = Quartz.CGPDFDocumentGetNumberOfPages(doc)
    if count < 1:
        raise BadRequest("PDF 中没有可预览的页面")
    return Quartz, doc, count


def _page_size(quartz, page) -> tuple[float, float] | None:
    if page is None:
        return None
    width, height = quartz.CGPDFPageGetBoxRect(page, quartz.kCGPDFCropBox).size
    if not all(math.isfinite(size) and size > 0 for size in (width, height)):
        return None
    if quartz.CGPDFPageGetRotationAngle(page) % 180:
        return height, width
    return width, height


def pdf_page_sizes(path: Path) -> list[tuple[float, float]]:
    quartz, doc, count = _pdf(path)
    return [_page_size(quartz, quartz.CGPDFDocumentGetPage(doc, number)) or (3, 4)
            for number in range(1, count + 1)]


def render_pdf_page(path: Path, number: int, max_dimension: int = 1600) -> bytes:
    quartz, doc, count = _pdf(path)
    from Foundation import NSMutableData

    if not 1 <= number <= count:
        raise NotFound("PDF 页面不存在")
    page = quartz.CGPDFDocumentGetPage(doc, number)
    if page is None:
        raise BadRequest("无法读取 PDF 页面")
    size = _page_size(quartz, page)
    if size is None:
        raise BadRequest("PDF 页面尺寸无效")
    page_width, page_height = size
    scale = max_dimension / max(page_width, page_height)
    width, height = max(1, round(page_width * scale)), max(1, round(page_height * scale))
    bounds = quartz.CGRectMake(0, 0, width, height)
    colorspace = quartz.CGColorSpaceCreateDeviceRGB()
    context = quartz.CGBitmapContextCreate(None, width, height, 8, width * 4, colorspace,
                                           quartz.kCGImageAlphaPremultipliedLast)
    quartz.CGContextSetRGBFillColor(context, 1, 1, 1, 1)
    quartz.CGContextFillRect(context, bounds)
    # 页面变换本身只缩小。先缩放坐标，再让 Quartz 处理裁剪框的偏移和旋转。
    quartz.CGContextScaleCTM(context, width / page_width, height / page_height)
    frame = quartz.CGRectMake(0, 0, page_width, page_height)
    transform = quartz.CGPDFPageGetDrawingTransform(page, quartz.kCGPDFCropBox, frame, 0, True)
    quartz.CGContextConcatCTM(context, transform)
    quartz.CGContextDrawPDFPage(context, page)
    image = quartz.CGBitmapContextCreateImage(context)
    data = NSMutableData.alloc().init()
    destination = quartz.CGImageDestinationCreateWithData(data, "public.png", 1, None)
    quartz.CGImageDestinationAddImage(destination, image, None)
    if not quartz.CGImageDestinationFinalize(destination):
        raise BadRequest("无法生成 PDF 页面预览")
    return bytes(data)
