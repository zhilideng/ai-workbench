from fastapi import APIRouter, Query, Request
from fastapi.responses import FileResponse, Response

from workbench.api.routes.tasks import FILE_HEADERS
from workbench.core.attachments import file_name, image_type
from workbench.core.errors import PayloadTooLarge
from workbench.services import attachment_preview, uploads

router = APIRouter(prefix="/uploads", tags=["uploads"])


@router.post("")
async def upload(request: Request, name: str = "附件", draft: bool = False):
    """上传附件：请求体为文件原始字节，返回随消息提交的本机路径。"""
    data = bytearray()
    async for chunk in request.stream():
        if len(data) + len(chunk) > uploads.MAX_UPLOAD:
            raise PayloadTooLarge("附件不能超过 20MB")
        data.extend(chunk)
    return uploads.save(data, name, request.headers.get("content-type", ""), draft=draft)


@router.get("/{name}")
def get_upload(name: str):
    f = uploads.resolve(name)
    return FileResponse(f, media_type=image_type(f) or "application/octet-stream",
                        filename=file_name(f), headers=FILE_HEADERS)


@router.get("/{name}/preview")
def preview_pdf(name: str):
    page_sizes = attachment_preview.pdf_page_sizes(uploads.resolve(name))
    return {"pages": len(page_sizes), "page_sizes": page_sizes}


@router.get("/{name}/preview/{page}")
def preview_pdf_page(name: str, page: int, size: int = Query(1600, ge=128, le=1600)):
    png = attachment_preview.render_pdf_page(uploads.resolve(name), page, size)
    return Response(png, media_type="image/png", headers=FILE_HEADERS)
