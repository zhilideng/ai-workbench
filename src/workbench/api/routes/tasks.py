from typing import Optional

from fastapi import APIRouter, Depends, Query
from fastapi.responses import FileResponse, Response

from workbench.api.deps import get_runner
from workbench.api.schemas import ApprovalIn, PrewarmIn, ReviewFeedbackIn, ReviewTargetIn, RunIn, TaskIn, TaskPatch
from workbench.core.attachments import image_type
from workbench.core.errors import BadRequest, NotFound
from workbench.services import attachment_preview, review, tasks
from workbench.services.runner import Runner

router = APIRouter(prefix="/tasks", tags=["tasks"])

# 预览 AI 引用的本地文件：禁止脚本执行
FILE_HEADERS = {"Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox",
                "X-Content-Type-Options": "nosniff", "Cache-Control": "no-cache"}


@router.get("")
def list_tasks(project: Optional[str] = None):
    return tasks.list_tasks(project)


@router.post("")
async def create_task(body: TaskIn, runner: Runner = Depends(get_runner)):
    return await tasks.create_task(runner, **body.model_dump())


@router.post("/prewarm")
async def prewarm(body: PrewarmIn):
    """新建任务的输入框就绪时预热（只在后台准备会话，立即返回）。"""
    return tasks.prewarm(**body.model_dump())


@router.get("/{task_id}")
def get_task(task_id: int):
    return tasks.get_task(task_id)


@router.patch("/{task_id}")
def patch_task(task_id: int, body: TaskPatch):
    return tasks.patch_task(task_id, body.model_dump())


@router.delete("/{task_id}")
async def delete_task(task_id: int, runner: Runner = Depends(get_runner)):
    return await tasks.delete_task(runner, task_id)


@router.post("/{task_id}/prewarm")
async def prewarm_task(task_id: int):
    """打开已有任务时预热：提前恢复它的会话。"""
    return tasks.prewarm_task(task_id)


@router.post("/{task_id}/approval")
async def approval(task_id: int, body: ApprovalIn, runner: Runner = Depends(get_runner)):
    """在运行器所在的事件循环回复 CLI 审批请求。"""
    runner.decide(task_id, body.id, body.decision, body.run_id)
    return {"ok": True}


@router.post("/{task_id}/run")
async def run_task(task_id: int, body: RunIn, runner: Runner = Depends(get_runner)):
    return await tasks.send(runner, task_id, **body.model_dump())


@router.post("/{task_id}/cancel")
async def cancel_task(task_id: int, runner: Runner = Depends(get_runner)):
    return tasks.cancel(runner, task_id)


@router.get("/{task_id}/file")
def task_file(task_id: int, path: str):
    return FileResponse(tasks.resolve_file(task_id, path), headers=FILE_HEADERS)


@router.get("/{task_id}/review")
def get_review(task_id: int):
    return review.get_review(task_id)


@router.get("/{task_id}/review/images/{run_id}/{image_id}")
def review_image(task_id: int, run_id: int, image_id: int):
    output = review.get_recorded_image(task_id, run_id, image_id)
    if output.path and output.path.is_file():
        return FileResponse(output.path, media_type=image_type(output.path), headers=FILE_HEADERS)
    if inline := output.inline_bytes():
        data, media = inline
        return Response(data, media_type=media, headers=FILE_HEADERS)
    raise NotFound("这张成果图片已无法读取")


@router.get("/{task_id}/review/image")
def preview_image(task_id: int, path: str, size: int = Query(4096, ge=128, le=4096)):
    file = tasks.resolve_file(task_id, path)
    if review.artifact(str(file))["kind"] != "image" or file.suffix.lower() == ".svg":
        raise BadRequest("请选择位图文件")
    png = attachment_preview.render_image(file, size)
    return Response(png, media_type="image/png", headers=FILE_HEADERS)


@router.get("/{task_id}/review/pdf")
def review_pdf(task_id: int, path: str):
    return {"page_sizes": attachment_preview.pdf_page_sizes(tasks.resolve_file(task_id, path))}


@router.get("/{task_id}/review/pdf/{page}")
def review_pdf_page(task_id: int, page: int, path: str, size: int = Query(1600, ge=128, le=1600)):
    png = attachment_preview.render_pdf_page(tasks.resolve_file(task_id, path), page, size)
    return Response(png, media_type="image/png", headers=FILE_HEADERS)


@router.put("/{task_id}/review/target")
def set_review_target(task_id: int, body: ReviewTargetIn):
    return review.set_target(task_id, body.run_id, body.target)


@router.post("/{task_id}/review/feedback")
async def review_feedback(task_id: int, body: ReviewFeedbackIn, runner: Runner = Depends(get_runner)):
    comments = [item.model_dump() for item in body.comments] or [body.model_dump(exclude={"run_id", "comments", "images"})]
    message, images = review.feedback_message(task_id, body.run_id, comments, body.images)
    # 标注图已按本次意见编号，交接历史时不能在前面插入任务原始附件。
    return await tasks.send(runner, task_id, message=message, images=images, include_initial_attachments=not images)
