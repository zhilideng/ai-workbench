// 附件的侧边预览，以及图片的放大视图。
import {apiq} from '../core/api.js';
import {attachmentUrl, isPdfAttachment, readAttachmentText} from '../core/attachment-view.js';
import {artifactImageUrl} from '../core/paths.js';

const TEXT_LIMIT=256*1024;

export default {
  data(){ return {
      pv:null, attachmentPanel:null,
  }; },
  computed:{
    pvPct(){ return this.pv ? Math.round(this.pv.s*this.pv.fit*100) : 100; },
  },
  watch:{
    'sel.id'(){ this.closeAttachmentPreview(); },
    'attachmentPanel.attachment.path'(){
      if (this.attachmentPanel?.kind==='pdf') this.loadPdfPreview(this.attachmentPanel);
    },
  },
  beforeUnmount(){ this.closeAttachmentPreview(); },
  methods:{
    async openAttachmentPreview(attachment){
      if (attachment.preview){
        this.previewImage(attachment.preview,attachment.name);
        return;
      }
      this.closeAttachmentPreview();
      this.attachmentPanel={attachment, name:attachment.pasted ? '粘贴的文本' : attachment.name, kind:'',
        pdfUrl:'', pages:[], message:'', text:'', truncated:false, loading:false};
      const panel=this.attachmentPanel;
      const {file,url}=attachment;
      if (isPdfAttachment(attachment)){
        panel.kind='pdf';
        await this.loadPdfPreview(panel);
        return;
      }
      panel.loading=true;
      try{
        let blob=file;
        if (!blob){
          const response=await fetch(url,{headers:{Range:`bytes=0-${TEXT_LIMIT}`}});
          if (!response.ok) throw new Error('读取附件失败');
          blob=await response.blob();
        }
        const result=await readAttachmentText(blob,TEXT_LIMIT);
        if (!result){
          panel.message='此文件类型暂时无法预览';
        }else{
          panel.kind='text';
          Object.assign(panel,result);
        }
      }catch(e){ panel.message=e.message || '读取附件失败'; }
      finally{ panel.loading=false; }
    },
    async loadPdfPreview(panel){
      const source=attachmentUrl(panel.attachment);
      if (!source || panel.pdfUrl===source) return;
      panel.pdfUrl=source;
      panel.loading=true;
      panel.message='';
      try{
        const {page_sizes}=await apiq(source+'/preview');
        panel.pages=page_sizes.map(([width,height],index)=>({
          ratio:`${width} / ${height}`, src:`${source}/preview/${index+1}`,
        }));
      }catch(e){ panel.message=e.message || '读取 PDF 失败'; }
      finally{ panel.loading=false; }
    },
    closeAttachmentPreview(){ this.attachmentPanel=null; },
    openPreview(e){
      const img=e.target.closest && e.target.closest('.ai-text img, .bubble-imgs img');
      if (!img) return;
      e.preventDefault(); window.getSelection && window.getSelection().removeAllRanges();
      const src=img.getAttribute('src')||'';
      let name=img.getAttribute('alt')||'image';
      if (img.closest('.bubble-imgs')) return this.previewImage(src,name);
      try{ const p=new URL(src, location.href).searchParams.get('path'); name=(p||new URL(src, location.href).pathname).split('/').pop()||name; }catch(_){}
      this.previewImage(img.getAttribute('data-wb-original') || src, name, {alt:img.getAttribute('alt')||''});
    },
    previewImage(src, name, {alt=name,kind='image'}={}){
      this.pv={src, display:artifactImageUrl(src), alt, name, kind, s:1, x:0, y:0, fit:1, drag:false};
      this.$nextTick(()=>this.$refs.pvClose?.focus());
    },
    pvFailed(event){
      if (!this.pv || event.currentTarget!==this.$refs.pvImg) return;
      const fallback=artifactImageUrl(this.pv.src,true);
      if (fallback!==this.pv.display) this.pv.display=fallback;
      else this.pv.failed=true;
    },
    pvLoaded(){ const im=this.$refs.pvImg; if (im && im.naturalWidth) this.pv.fit = (im.clientWidth - 24) / im.naturalWidth; },
    pvZoom(f, cx, cy){
      const pv=this.pv, st=this.$refs.pvStage; if (!pv || !st) return;
      const r=st.getBoundingClientRect();
      const px=(cx==null ? r.left+r.width/2 : cx)-(r.left+r.width/2), py=(cy==null ? r.top+r.height/2 : cy)-(r.top+r.height/2);
      const ns=Math.min(20/pv.fit, Math.max(0.1, pv.s*f)), k=ns/pv.s;
      pv.x = px-(px-pv.x)*k; pv.y = py-(py-pv.y)*k; pv.s = ns;
      if (ns<=1){ pv.x=pv.y=0; }   // 缩到适应大小以下时居中
    },
    pvReset(){ Object.assign(this.pv, {s:1, x:0, y:0}); },
    pvActual(){ Object.assign(this.pv, {s:1/(this.pv.fit||1), x:0, y:0}); },
    pvWheel(e){ this.pvZoom(Math.exp(-e.deltaY*(e.ctrlKey?0.01:0.0015)), e.clientX, e.clientY); },
    pvDown(e){
      if (e.button!==0) return;
      const pv=this.pv, sx=e.clientX, sy=e.clientY, ox=pv.x, oy=pv.y, onImg=e.target===this.$refs.pvImg;
      let moved=false;
      const mv=ev=>{ const dx=ev.clientX-sx, dy=ev.clientY-sy;
        if (!moved && Math.hypot(dx,dy)>4){ moved=true; pv.drag=true; }
        if (moved){ pv.x=ox+dx; pv.y=oy+dy; } };
      const up=ev=>{ window.removeEventListener('mousemove',mv); window.removeEventListener('mouseup',up); pv.drag=false;
        if (moved) return;
        if (onImg) this.pvZoom(ev.altKey ? 1/1.6 : 1.6, ev.clientX, ev.clientY);
        else this.pv=null; };
      window.addEventListener('mousemove',mv); window.addEventListener('mouseup',up);
      e.preventDefault();
    },
  },
};
