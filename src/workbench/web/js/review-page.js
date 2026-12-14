// 由原生预览加载到独立的 WKContentWorld，仅在「局部」模式下接管网页上的拖动。
(() => {
  const post = event => window.webkit.messageHandlers.workbenchReview.postMessage(event);
  const surface = document.createElement('div');
  const outline = document.createElement('div');
  surface.setAttribute('aria-hidden','true');
  surface.style.cssText = 'all:initial;position:fixed;inset:0;z-index:2147483647;cursor:crosshair;touch-action:none;user-select:none';
  outline.style.cssText = 'all:initial;display:none;position:absolute;pointer-events:none;box-sizing:border-box;border:2px dashed #7750ff;background:#7750ff18';
  surface.append(outline);
  let anchor = null;
  let interactiveApp = false;

  function region(event){
    const x = Math.max(0,Math.min(innerWidth,event.clientX));
    const y = Math.max(0,Math.min(innerHeight,event.clientY));
    return {
      x:Math.min(anchor.x,x), y:Math.min(anchor.y,y),
      w:Math.abs(anchor.x-x), h:Math.abs(anchor.y-y),
    };
  }
  function cancel(){
    anchor = null;
    outline.style.display = 'none';
  }

  surface.addEventListener('pointerdown', event=>{
    if (event.button!==0 || anchor) return;
    event.preventDefault();
    event.stopPropagation();
    surface.setPointerCapture(event.pointerId);
    anchor = {x:event.clientX,y:event.clientY,id:event.pointerId};
  });
  surface.addEventListener('pointermove', event=>{
    if (anchor?.id!==event.pointerId) return;
    const {x,y,w,h} = region(event);
    Object.assign(outline.style,{display:'block',left:x+'px',top:y+'px',width:w+'px',height:h+'px'});
  });
  surface.addEventListener('pointerup', event=>{
    if (anchor?.id!==event.pointerId) return;
    event.stopPropagation();
    const {x,y,w,h} = region(event);
    cancel();
    if (w<4 || h<4) return;
    post({type:'region', region:{x:x/innerWidth,y:y/innerHeight,w:w/innerWidth,h:h/innerHeight}});
  });
  surface.addEventListener('lostpointercapture',cancel);
  surface.addEventListener('click',event=>event.stopPropagation());
  addEventListener('resize',cancel);
  addEventListener('keydown',event=>{
    if (event.key!=='Escape' || (interactiveApp && !surface.isConnected)) return;
    event.stopImmediatePropagation();
    if (anchor) cancel();
    else post({type:'escape'});
  },true);
  window.workbenchReview = {
    mode(enabled,app){
      interactiveApp = app;
      if (enabled && !surface.isConnected) document.documentElement.append(surface);
      if (!enabled){
        cancel();
        surface.remove();
      }
    },
  };
})();
