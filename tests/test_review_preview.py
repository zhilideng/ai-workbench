"""原生预览必须留在前端分配的内容区内。"""
from types import SimpleNamespace

import pytest

AK = pytest.importorskip("AppKit")
from workbench.desktop import review_preview


@pytest.mark.parametrize("document", [False, True])
def test_preview_resets_frame_after_host_flips_new_subview(monkeypatch, tmp_path, document):
    # pywebview 的 WebKitHost 添加子视图时会再次翻转纵坐标。
    class Host:
        def bounds(self):
            return AK.NSMakeRect(0, 0, 1380, 836)

        def isFlipped(self):
            return True

        def addSubview_positioned_relativeTo_(self, child, position, relative):
            self.child = child
            frame = child.frame
            frame.origin.y = 836 - frame.origin.y - frame.size.height

    class View:
        def initWithFrame_(self, frame):
            self.setFrame_(frame)
            return self

        def initWithFrame_configuration_(self, frame, config):
            return self.initWithFrame_(frame)

        def setFrame_(self, frame):
            self.frame = AK.NSMakeRect(*frame.origin, *frame.size)

        def setPreviewItem_(self, item):
            pass

        def setNavigationDelegate_(self, delegate):
            pass

        def setHidden_(self, hidden):
            pass

        def loadRequest_(self, request):
            pass

        def setMagnification_(self, value):
            self.scale = value

        setPageZoom_ = setMagnification_
        setHasVerticalScroller_ = setHasHorizontalScroller_ = setAutohidesScrollers_ = setHidden_
        setMinMagnification_ = setMaxMagnification_ = setDocumentView_ = setHidden_

    host = Host()
    window = SimpleNamespace(native=SimpleNamespace(contentView=lambda: host))
    preview = review_preview.ReviewPreview(window, "http://localhost:9999")
    rect = [84.5, 165.25, 901, 613.5]
    factory = SimpleNamespace(alloc=View)
    if document:
        monkeypatch.setattr(review_preview.AppKit, "NSScrollView", factory)
        monkeypatch.setattr(review_preview.Quartz, "QLPreviewView", factory)
        result = preview.place_document("doc", tmp_path / "周报.docx", rect)
    else:
        monkeypatch.setattr(review_preview.WebKit, "WKWebView", factory)
        result = preview.place("web", "https://example.com/", rect)
    assert result["ok"]
    assert [*host.child.frame.origin, *host.child.frame.size] == rect
    assert preview.zoom(preview.key, 1.5)["ok"]
    assert not preview.zoom("other", 2)["ok"]
    assert not preview.zoom(preview.key, 4.5)["ok"]
    assert host.child.scale == 1.5
