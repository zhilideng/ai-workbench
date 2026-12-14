"""在浏览器和成果验收窗口内放置隔离的 WebKit 视图或系统文档预览。"""
from __future__ import annotations

import json
import logging
from pathlib import Path
from threading import Event
from urllib.parse import urlsplit

import AppKit
import Foundation
import Quartz
import WebKit
from PyObjCTools import AppHelper

from workbench.core.errors import WorkbenchError
from workbench.services import review, uploads

log = logging.getLogger(__name__)
_SOURCE = Path(__file__).resolve().parent.parent / "web" / "js" / "review-page.js"
_HANDLER = "workbenchReview"
_BROWSER_SCRIPT = """for (const event of ['hashchange', 'popstate']) {
    addEventListener(event, () => window.webkit.messageHandlers.workbenchReview.postMessage({type: 'location'}));
}"""


def _message(error: str) -> dict:
    return {"ok": False, "error": error}


def on_main(action, timeout: int = 10) -> dict:
    done = Event()
    result = {}

    def perform():
        if done.is_set():
            return
        try:
            result.update(action() or {"ok": True})
        except WorkbenchError as e:
            result.update(_message(e.message))
        except Exception:
            log.exception("成果预览操作失败")
            result.update(_message("成果预览操作失败"))
        finally:
            done.set()

    if Foundation.NSThread.isMainThread():
        perform()
        return result
    AppHelper.callAfter(perform)
    if not done.wait(timeout):
        done.set()
        return _message("成果预览响应超时")
    return result


class _ReviewDelegate(Foundation.NSObject):
    def webView_decidePolicyForNavigationAction_decisionHandler_(self, view, action, decision):
        url = str(action.request().URL().absoluteString())
        allowed = self.preview.allows(url)
        frame = action.targetFrame()
        decision(WebKit.WKNavigationActionPolicyAllow if allowed and frame is not None
                 else WebKit.WKNavigationActionPolicyCancel)
        if allowed and frame is None:
            view.loadRequest_(action.request())

    def webView_decidePolicyForNavigationResponse_decisionHandler_(self, view, response, decision):
        reply = response.response()
        url = str(reply.URL().absoluteString())
        if not self.preview.allows(url):
            decision(WebKit.WKNavigationResponsePolicyCancel)
            return
        if response.isForMainFrame() and isinstance(reply, Foundation.NSHTTPURLResponse) and reply.statusCode() >= 400:
            decision(WebKit.WKNavigationResponsePolicyCancel)
            self.preview.notify("error", error=f"网页暂时无法打开（HTTP {reply.statusCode()}）")
            return
        decision(WebKit.WKNavigationResponsePolicyAllow)

    def webView_didStartProvisionalNavigation_(self, view, navigation):
        self.preview.loaded = False
        self.preview.notify("loading")

    def webView_didFinishNavigation_(self, view, navigation):
        self.preview.loaded = True
        self.preview.set_page_mode()
        self.preview.notify("ready")

    def webView_didFailProvisionalNavigation_withError_(self, view, navigation, error):
        if error.code() != Foundation.NSURLErrorCancelled:
            self.preview.notify("error", error="无法连接到这个网页")

    def webView_didFailNavigation_withError_(self, view, navigation, error):
        self.webView_didFailProvisionalNavigation_withError_(view, navigation, error)

    def webViewWebContentProcessDidTerminate_(self, view):
        self.preview.loaded = False
        self.preview.notify("error", error="预览页面已关闭，请重新载入")

    def userContentController_didReceiveScriptMessage_(self, controller, message):
        preview = self.preview
        if not preview.view or not message.frameInfo().isMainFrame():
            return
        body = message.body()
        if not isinstance(body, (dict, Foundation.NSDictionary)):
            return
        if body.get("type") == "region" and preview.annotating:
            region = body.get("region")
            if isinstance(region, (dict, Foundation.NSDictionary)):
                preview.notify("region", region=dict(region))
        if body.get("type") == "escape":
            preview.notify("escape")
        if body.get("type") == "location" and preview.browser:
            preview.notify("location")


class ReviewPreview:
    def __init__(self, window, address: str, *, browser: bool = False):
        self.window = window
        self.app_port = urlsplit(address).port
        self.browser = browser
        self.document = self.document_scroll = None
        self.view = self.delegate = self.world = None
        self.key = self.url = ""
        self.site = None
        self.local_path = None
        self.interactive_app = False
        self.loaded = self.annotating = False

    def allows(self, url: str) -> bool:
        try:
            parts = urlsplit(review.web_url(url))
        except WorkbenchError:
            return False
        if self.site and not self.browser:
            return f"{parts.scheme}://{parts.netloc}" == self.site.origin
        # 预览使用独立且临时的站点存储，也不允许把工作台 API 当作预览成果。
        return not (parts.hostname in {"localhost", "127.0.0.1", "::1", "0.0.0.0"} and parts.port == self.app_port)

    def page(self) -> str:
        url = self.view.URL()
        current = str(url.absoluteString()) if url else self.url
        if self.local_path:
            # 不把临时本机地址或启动令牌带入界面和反馈消息。
            return current.removeprefix(self.site.origin+"/") if current != self.site.url else self.local_path.name
        return current

    def notify(self, event: str, **fields) -> None:
        if not self.view:
            return
        payload = {"key": self.key, "type": event, "url": self.page(), **fields}
        callback = "reviewEvent"
        if self.browser:
            callback = "browserEvent"
            payload.update(title=str(self.view.title() or ""), back=bool(self.view.canGoBack()), forward=bool(self.view.canGoForward()))
        self.window.native.contentView().evaluateJavaScript_completionHandler_(
            f"window.wb?.{callback}({json.dumps(payload, ensure_ascii=True)})", None)

    def _frame(self, view, rect: list[float]):
        left, top, width, height = (float(v) for v in rect)
        area = view.bounds().size
        left, top = max(0, min(left, area.width)), max(0, min(top, area.height))
        width, height = max(0, min(width, area.width - left)), max(0, min(height, area.height - top))
        y = top if view.isFlipped() else area.height - top - height
        return AppKit.NSMakeRect(left, y, width, height)

    @staticmethod
    def _mount(host, child, frame):
        host.addSubview_positioned_relativeTo_(child, AppKit.NSWindowAbove, None)
        # pywebview 的 WebKitHost 添加子视图时会翻转纵坐标。挂载后按实际预览区定位，
        # 避免首次显示或同尺寸切换时没有后续 resize 事件来纠正位置。
        child.setFrame_(frame)

    def place_document(self, key: str, path: Path, rect: list[float]) -> dict:
        def place_view():
            host = self.window.native.contentView()
            frame = self._frame(host, rect)
            if self.document and self.key == key and self.local_path == path:
                self.document_scroll.setFrame_(frame)
                self.document.setFrameSize_(frame.size)
                return
            self._close()
            self.document = Quartz.QLPreviewView.alloc().initWithFrame_(AppKit.NSMakeRect(0, 0, *frame.size))
            if self.document is None:
                return _message("无法启动系统快速查看，请在系统中打开文档")
            self.key, self.local_path = key, path
            # 快速查看没有统一的缩放接口，限制在独立的滚动区内放大。
            scroll = self.document_scroll = AppKit.NSScrollView.alloc().initWithFrame_(frame)
            scroll.setHasVerticalScroller_(True)
            scroll.setHasHorizontalScroller_(True)
            scroll.setAutohidesScrollers_(True)
            scroll.setMinMagnification_(0.5)
            scroll.setMaxMagnification_(4)
            scroll.setDocumentView_(self.document)
            self._mount(host, scroll, frame)
            self.document.setPreviewItem_(Foundation.NSURL.fileURLWithPath_(str(path)))

        return on_main(place_view)

    def place(self, key: str, url: str, rect: list[float], local_path: Path | None = None, *,
              visible: bool = True, interactive_app: bool = False) -> dict:
        def place_view():
            host = self.window.native.contentView()
            frame = self._frame(host, rect)
            if self.view and self.key == key and self.local_path == local_path and (local_path or self.url == url):
                self.view.setFrame_(frame)
                self.view.setHidden_(not visible)
                return
            self._close()
            if local_path:
                from workbench.desktop.review_site import LocalReviewSite

                self.site = LocalReviewSite(local_path)
                self.local_path = local_path
            address = self.site.url if self.site else url
            if not self.allows(address):
                self._close()
                return _message("这个网页地址无法用于成果预览")
            self.key, self.url = key, address
            self.interactive_app = interactive_app
            config = WebKit.WKWebViewConfiguration.alloc().init()
            config.setWebsiteDataStore_(WebKit.WKWebsiteDataStore.nonPersistentDataStore())
            self.world = WebKit.WKContentWorld.worldWithName_("workbench.review")
            controller = config.userContentController()
            script = _BROWSER_SCRIPT if self.browser else _SOURCE.read_text(encoding="utf-8")
            source = WebKit.WKUserScript.alloc().initWithSource_injectionTime_forMainFrameOnly_inContentWorld_(
                script, WebKit.WKUserScriptInjectionTimeAtDocumentEnd, True, self.world)
            self.delegate = _ReviewDelegate.alloc().init()
            self.delegate.preview = self
            controller.addUserScript_(source)
            controller.addScriptMessageHandler_contentWorld_name_(self.delegate, self.world, _HANDLER)
            self.view = WebKit.WKWebView.alloc().initWithFrame_configuration_(frame, config)
            self.view.setNavigationDelegate_(self.delegate)
            self.view.setHidden_(not visible)
            self._mount(host, self.view, frame)
            self.view.loadRequest_(Foundation.NSURLRequest.requestWithURL_(Foundation.NSURL.URLWithString_(address)))

        return on_main(place_view)

    def set_page_mode(self) -> None:
        if not self.browser and self.view and self.loaded:
            flag = "true" if self.annotating else "false"
            self.view.evaluateJavaScript_inFrame_inContentWorld_completionHandler_(
                f"window.workbenchReview?.mode({flag},{json.dumps(self.interactive_app)})", None, self.world, None)

    def mode(self, key: str, enabled: bool) -> dict:
        def set_mode():
            if key == self.key:
                self.annotating = bool(enabled)
                self.set_page_mode()
        return on_main(set_mode)

    def zoom(self, key: str, scale: float) -> dict:
        def update():
            if key != self.key or not 0.5 <= scale <= 4:
                return _message("预览已切换或缩放比例无效")
            if self.document_scroll:
                self.document_scroll.setMagnification_(scale)
            elif self.view:
                self.view.setPageZoom_(scale)
            else:
                return _message("请等待预览加载完成")
        return on_main(update)

    def reload(self, key: str) -> dict:
        def load():
            if self.view and key == self.key:
                self.view.reload()
        return on_main(load)

    def navigate(self, key: str, action: str) -> dict:
        def move():
            view = self.view
            if not view or key != self.key:
                return
            if action == "back" and view.canGoBack():
                view.goBack()
            elif action == "forward" and view.canGoForward():
                view.goForward()
            elif action == "reload":
                view.reload()
        return on_main(move)

    def show(self, key: str, visible: bool) -> dict:
        def update():
            if self.view and key == self.key:
                self.view.setHidden_(not visible)
        return on_main(update)

    def capture(self, key: str, page: str = "") -> dict:
        done = Event()
        result = {}

        def finish(image, error):
            try:
                if (image and not error and not done.is_set() and key == self.key
                        and self.view and self.loaded and (not page or page == self.page())):
                    bitmap = AppKit.NSBitmapImageRep.imageRepWithData_(image.TIFFRepresentation())
                    result["png"] = bytes(bitmap.representationUsingType_properties_(AppKit.NSBitmapImageFileTypePNG, {}))
            except Exception:
                log.exception("生成验收截图失败")
            finally:
                done.set()

        def start():
            if done.is_set() or key != self.key or not self.view or not self.loaded or (page and page != self.page()):
                done.set()
                return
            rect = self.view.bounds()
            config = WebKit.WKSnapshotConfiguration.alloc().init()
            config.setRect_(rect)
            config.setSnapshotWidth_(min(2560, int(rect.size.width * 2)))
            self.view.takeSnapshotWithConfiguration_completionHandler_(config, finish)

        AppHelper.callAfter(start)
        if not done.wait(8) or "png" not in result:
            done.set()
            return _message("暂时无法截取网页，请确认页面和所选位置仍可见")
        try:
            return {"ok": True, **uploads.save(result["png"], "成果预览.png", "image/png", draft=True)}
        except WorkbenchError as e:
            return _message(e.message)

    def close(self, key: str | None = None) -> dict:
        return on_main(lambda: self._close() if key is None or key == self.key else None)

    def _close(self) -> None:
        if self.document:
            self.document.close()
            self.document_scroll.removeFromSuperview()
            self.document = self.document_scroll = None
        if self.view:
            self.view.setNavigationDelegate_(None)
            self.view.configuration().userContentController().removeScriptMessageHandlerForName_contentWorld_(
                _HANDLER, self.world)
            self.view.stopLoading()
            self.view.removeFromSuperview()
            self.delegate.preview = None
        self.view = self.delegate = self.world = None
        self.key = self.url = ""
        if self.site:
            self.site.close()
        self.site = self.local_path = None
        self.interactive_app = False
        self.loaded = self.annotating = False
