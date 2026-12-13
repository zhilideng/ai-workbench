// 由原生预览加载到独立的 WKContentWorld，只对预览中的文档生效。
(() => {
  const post = event => window.webkit.messageHandlers.workbenchReview.postMessage(event);
  const overlay = document.createElement('div');
  overlay.setAttribute('aria-hidden', 'true');
  overlay.style.cssText = 'all:initial;position:fixed;display:none;pointer-events:none;z-index:2147483647;box-sizing:border-box;border:2px solid #7750ff;border-radius:5px;box-shadow:0 0 0 2px #7750ff35';
  let enabled = false;
  let interactiveApp = false;
  let marks = [];

  function bounds(element) {
    if (!element?.isConnected) return null;
    const rect = element.getBoundingClientRect();
    const x = Math.max(0, rect.left);
    const y = Math.max(0, rect.top);
    const width = Math.min(innerWidth, rect.right) - x;
    const height = Math.min(innerHeight, rect.bottom) - y;
    return width > 1 && height > 1 ? {x, y, width, height} : null;
  }

  function draw(box,element) {
    const rect = bounds(element);
    box.style.display = rect ? 'block' : 'none';
    if (!rect) return;
    Object.assign(box.style, {left:rect.x+'px', top:rect.y+'px', width:rect.width+'px',height:rect.height+'px'});
  }

  function resolve(selector){
    try{ return document.querySelector(selector); }
    catch(_){ return null; }
  }

  function shortSelector(element) {
    const tag = CSS.escape(element.localName);
    const candidates = [];
    if (element.id) candidates.push('#'+CSS.escape(element.id));
    const attributes = ['data-testid','data-test','data-cy','data-annotation-label','name'];
    if (element.localName==='a' && element.getAttribute('href')?.startsWith('#')) attributes.push('href');
    for (const name of attributes) {
      const value=element.getAttribute(name);
      if (value && value.length<=80 && !/[\x00-\x1f\x7f]/.test(value)){
        candidates.push(tag+'['+name+'='+JSON.stringify(value)+']');
      }
    }
    candidates.push(...Array.from(element.classList, name=>tag+'.'+CSS.escape(name)),tag);
    return candidates.find(candidate=>{
      if (candidate.length>120) return false;
      const matches=document.querySelectorAll(candidate);
      return matches.length===1 && matches[0]===element;
    });
  }

  function selector(element) {
    const names = [];
    for (let node = element; node && names.length < 12; node = node.parentElement) {
      const anchor=shortSelector(node);
      if (anchor) {
        names.unshift(anchor);
        break;
      }
      const index = [...(node.parentElement?.children || [])].indexOf(node);
      names.unshift(CSS.escape(node.localName) + (index < 0 ? '' : ':nth-child('+(index+1)+')'));
    }
    return names.join(' > ').slice(0,1000);
  }

  function target(event) {
    const element=event.target;
    if (!(element instanceof Element)) return null;
    if (event.shiftKey) return element.closest('section,article,fieldset,aside,form,[role="region"]') || element;
    return element.closest('[data-annotation-label],button,a,label,input,select,textarea,[role="button"],[role="tab"]') || element;
  }
  addEventListener('pointermove', event=>{
    if (enabled) draw(overlay,target(event));
  }, true);
  addEventListener('pointerleave', ()=>{
    if (enabled) draw(overlay,null);
  }, true);
  addEventListener('click', event=>{
    const element = target(event);
    if (!enabled || !element || !bounds(element)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    draw(overlay,null);
    const label = element.getAttribute('data-annotation-label') || element.getAttribute('aria-label') || element.getAttribute('alt')
      || element.textContent || element.localName;
    post({type:'selection', label:label.trim().replace(/\s+/g,' ').slice(0,100) || element.localName,
      selector:selector(element)});
  }, true);
  const redraw = ()=>{
    draw(overlay,null);
    for (const {box,selector} of marks) draw(box,resolve(selector));
  };
  addEventListener('scroll', redraw, true);
  addEventListener('resize', redraw);
  addEventListener('keydown', event=>{
    if (event.key !== 'Escape' || (interactiveApp && !enabled)) return;
    event.stopImmediatePropagation();
    post({type:'escape'});
  }, true);
  window.workbenchReview = {
    mode(value,items,app){
      enabled = value;
      interactiveApp = app;
      if (!overlay.isConnected){
        overlay.style.borderStyle='dashed';
        document.documentElement.append(overlay);
      }
      for (const {box} of marks) box.remove();
      marks = enabled ? items.map(({selector,number})=>{
        const box=overlay.cloneNode();
        box.style.borderStyle='solid';
        const badge=document.createElement('span');
        badge.style.cssText='all:initial;position:absolute;top:0;left:0;box-sizing:border-box;min-width:18px;padding:2px 4px;text-align:center;border-radius:0 0 5px 0;background:#5932ed;color:#fff;font:600 11px/1.2 system-ui';
        badge.textContent=number;
        box.append(badge);
        document.documentElement.append(box);
        return {box,selector};
      }) : [];
      redraw();
    },
    rect:selector=>bounds(resolve(selector)),
  };
})();
