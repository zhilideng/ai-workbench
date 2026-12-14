// 待验收成果、局部标注及原会话反馈。
import {apiq, upload} from '../core/api.js';
import {call, isNative} from '../core/native.js';
import PreviewZoom from '../components/preview-zoom.js';
import {readAttachmentText} from '../core/attachment-view.js';
import {artifactFileUrl, artifactImageUrl} from '../core/paths.js';
import {DRAFT_MAX_AGE, loadDraft, takeDraft, writeDraft} from '../core/reply-drafts.js';

const reviewUrl = task => '/api/tasks/'+task.id+'/review';
const targetKey = () => crypto.randomUUID();
const localArtifact = (task, item) => artifactFileUrl(task.id,item);
const errorText = (error, fallback) => error?.message || fallback;
const isReviewWeb = item => ['web','html'].includes(item?.kind);
const hasReviewPage = item => isReviewWeb(item) || !!item?.app_preview;
const noteSource = r => ({target:r.item?.target || '',page:r.page || '',label:r.item?.label || ''});
const usesReviewWeb = r => !r?.screenshot && hasReviewPage(r?.item);
const usesNativeView = r => usesReviewWeb(r) || r?.item?.kind==='document';
const stopped = run => ['cancelled','error','interrupted'].includes(run?.status);
const canReview = task => !!task && !task.agent_id && !task.parent_task_id && (
  ['review','done'].includes(task.status) || (['cancelled','failed'].includes(task.status)
    && stopped(task.runs?.at(-1)) && task.runs.some(run=>run.status==='success')));
const canEditRun = (task,outputs) => !!outputs?.run_id && canReview(task)
  && (task.runs?.at(-1)?.id===outputs.run_id || (stopped(task.runs?.at(-1))
    && task.runs.findLast(run=>run.status==='success')?.id===outputs.run_id));
const TEXT_LIMIT = 256*1024;
const MAX_MARKS = 20;
const TRIAL_RESTART='trial-restart';
const RESTART_MAX_AGE=15*60*1000;

function webBackups(data,item){
  if (item?.kind!=='web') return [];
  return [...data.artifacts.filter(asset=>asset.kind==='html'),...(data.web_backups?.[item.target] || [])];
}

function imagePoint(event) {
  const rect=event.currentTarget.getBoundingClientRect();
  return {
    x:Math.max(0,Math.min(1,(event.clientX-rect.left)/rect.width)),
    y:Math.max(0,Math.min(1,(event.clientY-rect.top)/rect.height)),
  };
}

function imageRegion(a,b) {
  return {x:Math.min(a.x,b.x), y:Math.min(a.y,b.y), w:Math.abs(a.x-b.x), h:Math.abs(a.y-b.y)};
}

function reviewCanvas(image,maxSide){
  const {naturalWidth:width,naturalHeight:height}=image;
  const scale=Math.min(1,maxSide/Math.max(width,height),Math.sqrt(4*1024*1024/(width*height)));
  const canvas=document.createElement('canvas');
  canvas.width=Math.max(1,Math.round(width*scale));
  canvas.height=Math.max(1,Math.round(height*scale));
  canvas.getContext('2d').drawImage(image,0,0,canvas.width,canvas.height);
  return canvas;
}

async function trialThumbnail(frame){
  if (!frame.source.startsWith('blob:')) return frame.source;
  // 恢复草稿后的 blob URL 只能在创建它的 WebView 内使用。
  if (frame.thumbnail) return frame.thumbnail;
  const image=new Image();
  image.src=frame.source;
  await image.decode();
  frame.thumbnail=reviewCanvas(image,128).toDataURL('image/png');
  return frame.thumbnail;
}

function encodeReviewCanvas(canvas){
  return new Promise(resolve=>canvas.toBlob(resolve,'image/png'));
}

function drawReviewBoxes(canvas,marks){
  const {width,height}=canvas, context=canvas.getContext('2d');
  const line=Math.max(2,Math.round(Math.min(width,height)*.003));
  const size=Math.max(15,Math.round(Math.min(width,height)*.023));
  const padding=Math.ceil(size*.35), badgeHeight=size+padding;
  context.lineWidth=line;
  context.font=`700 ${size}px system-ui`;
  context.textBaseline='middle';
  const boxes=marks.map(({region,number})=>({
    x:region.x*width,y:region.y*height,w:region.w*width,h:region.h*height,text:String(number),
  }));
  for (const {x,y,w,h} of boxes){
    context.lineWidth=line+2;
    context.strokeStyle='#fff';
    context.strokeRect(x,y,w,h);
    context.lineWidth=line;
    context.strokeStyle='#6039ed';
    context.strokeRect(x,y,w,h);
  }
  const placed=[];
  for (const box of boxes){
    const w=Math.ceil(context.measureText(box.text).width)+2*padding;
    const corners=[[box.x,box.y],[box.x+box.w-w,box.y],[box.x,box.y+box.h-badgeHeight],
      [box.x+box.w-w,box.y+box.h-badgeHeight],[box.x,box.y-badgeHeight]];
    const candidates=corners.map(([x,y])=>[Math.max(0,Math.min(width-w,x)),Math.max(0,Math.min(height-badgeHeight,y))]);
    const [x,y]=candidates.find(([x,y])=>placed.every(p=>x>=p.x+p.w || x+w<=p.x || y>=p.y+badgeHeight || y+badgeHeight<=p.y))
      || candidates[0];
    placed.push({x,y,w});
    context.fillStyle='#6039ed';
    context.fillRect(x,y,w,badgeHeight);
    context.fillStyle='#fff';
    context.fillText(box.text,x+padding,y+badgeHeight/2);
  }
}

export default {
  components:{PreviewZoom},
  data(){ return {review:null}; },
  computed:{
    canReviewConversation(){ return canReview(this.sel); },
    reviewChoices(){
      const {data,item}=this.review;
      const items=data?.artifacts || [];
      return item && !items.some(asset=>asset.target===item.target) ? [...items,item] : items;
    },
    reviewSource(){
      const r=this.review;
      return r?.item && r.item.kind!=='web' ? localArtifact(r.task,r.item) : '';
    },
    reviewImageSource(){
      const r=this.review;
      return r?.screenshot?.url || (r?.item?.kind==='image' ? artifactImageUrl(this.reviewSource,r.convertImage) : '');
    },
    currentReviewFrame(){
      const r=this.review, frame=r?.imageFrame;
      return frame && frame.key===r.key && frame.source===this.reviewImageSource ? frame : null;
    },
    reviewImage(){ return this.currentReviewFrame?.url || this.reviewImageSource; },
    reviewWeb(){ return usesReviewWeb(this.review); },
    reviewZoomable(){
      const r=this.review;
      return !!(r && !r.trial && !r.loadError && (this.reviewImage || r.filePreview
        || (this.native && this.reviewNativeView) || r.item?.kind==='video'));
    },
    reviewNativeView(){ return usesNativeView(this.review); },
    reviewNativeApp(){
      const r=this.review;
      return this.native && r?.item?.kind==='app' && !r.readOnly
        && (!r.item.app_preview || !!r.loadError || (!!r.screenshot && !r.imageFrame?.page));
    },
    reviewAppStart(){
      const r=this.review;
      return this.reviewNativeApp && !r.trial && (!r.screenshot || !!r.loadError);
    },
    reviewQuickStart(){ return this.reviewAppStart && this.reviewChoices.length===1; },
    reviewLocked(){
      const r=this.review;
      return !!(r?.busy || r?.capturing || r?.opening);
    },
    trialCaptureKey(){ return this.review?.more ? '' : this.review?.trial || ''; },
    canSelectReviewPart(){ return !!(this.review?.ready && ((this.native && this.reviewWeb) || this.reviewImage)); },
    reviewImageMarks(){
      const frame=this.currentReviewFrame;
      return frame ? this.review.marks.filter(mark=>mark.frame===frame) : [];
    },
    reviewFrames(){ return [...new Set(this.review?.marks.map(mark=>mark.frame).filter(Boolean))]; },
    reviewResultFrames(){
      if (!this.reviewNativeApp && !hasReviewPage(this.review?.item)) return [];
      const r=this.review;
      return [...new Set(r.marks.filter(mark=>mark.frame && mark.target===r.item.target).map(mark=>mark.frame))];
    },
    reviewPendingNotes(){
      return this.review?.marks.filter(mark=>!mark.note.trim()).length || 0;
    },
    reviewNoteElsewhere(){
      const r=this.review, source=r?.noteSource;
      return !!(source && (source.target!==r.item?.target || source.page!==(r.page || '')));
    },
    reviewNoteCount(){
      const r=this.review;
      return r ? r.marks.length + Number(!!r.note.trim()) : 0;
    },
    canSendReview(){
      const r=this.review;
      return !!(r?.feedback && !r.readOnly && r.data && !this.reviewLocked && !r.anchor && !r.reselect && this.reviewNoteCount && !this.reviewPendingNotes);
    },
  },
  watch:{
    trialCaptureKey:{
      flush:'post',
      handler(key,previous,onCleanup){
        if (!key) return;
        // 试用窗口失焦前由原生按钮响应。菜单展开时移除，避免挡住菜单项。
        const button=this.$refs.trialCapture;
        if (!button) return;
        const place=()=>{
          this._trialPlacement=(this._trialPlacement || Promise.resolve()).then(()=>{
            if (this.review?.trial!==key) return;
            const {x,y,width,height}=button.getBoundingClientRect();
            return call('place_trial_capture',key,this.trialCaptureKey===key ? [x,y,width,height] : []);
          }).catch(()=>{}); // 旧版桌面仍可直接点网页按钮
        };
        const observer=new ResizeObserver(place);
        observer.observe(button);
        observer.observe(this.$refs.reviewDialog);
        onCleanup(()=>{ observer.disconnect(); place(); });
      },
    },
  },
  methods:{
    trackReviewNote(value){
      const r=this.review;
      if (!value.trim()) r.noteSource=null;
      else if (!r.noteSource) r.noteSource=noteSource(r);
    },
    canReviewEarlierRun(run){
      return this.canReviewConversation && run.status==='success' && run.id!==this.sel.runs.at(-1)?.id
        && !!this.runArtifacts[run.id]?.artifacts.length;
    },
    editEarlierRun(run,event){
      if (this.canReviewEarlierRun(run)) return this.openReview(this.sel,event,this.runArtifacts[run.id]);
    },
    canTryNativeArtifact(runId,item){
      return item.kind==='app' && !item.app_preview && this.native && canEditRun(this.sel,this.runArtifacts[runId]);
    },
    async openRunArtifact(runId,item,trigger){
      const task=this.sel, data=this.runArtifacts[runId];
      if (!task || !data) return;
      if (item.kind==='image'){
        this.previewImage(localArtifact(task,item),item.label);
      }else if (isReviewWeb(item) && isNative()){
        this.openBrowser(task,item,trigger,webBackups(data,item));
      }else if (item.kind==='file' && isNative()){
        const result=await call('open_task_file',task.id,item.target);
        if (result && !result.ok) alert(result.error);
      }else{
        await this.openReview(task,{currentTarget:trigger},data,item);
      }
    },
    artifactViewUrl(item){ return artifactImageUrl(localArtifact(this.sel,item),false,480); },
    artifactThumbnailFailed(event,item){
      const image=event.currentTarget;
      if (!this.sel || !image.isConnected) return;
      const fallback=artifactImageUrl(localArtifact(this.sel,item),true,480);
      if (image.getAttribute('src')!==fallback) image.setAttribute('src',fallback);
      else image.classList.add('unavailable');
    },
    artifactPdfThumbnail(item){
      return reviewUrl(this.sel)+'/pdf/1?size=240&path='+encodeURIComponent(item.target);
    },
    artifactKind(item){
      return {web:'网页',html:'本地网页',app:'应用',image:'图片',pdf:'PDF',text:'文本',video:'视频',audio:'音频'}[item.kind]
        || item.target.match(/\.([^.\/]+)$/)?.[1].toUpperCase() || '文件';
    },
    reviewIcon(item){
      return {app:'laptop',html:'globe',web:'globe',image:'image',video:'play'}[item.kind] || 'file';
    },
    toggleReviewChoices(){
      const r=this.review;
      r.more=false;
      r.choosing=!r.choosing;
      if (r.choosing) this.$nextTick(()=>this.$refs.resultOptions?.querySelector('[aria-checked=true]')?.focus());
      else this.$refs.resultPickerButton?.focus();
    },
    moveReviewChoice(step){
      const menu=this.$refs.resultOptions;
      if (!menu) return this.toggleReviewChoices();
      const options=Array.from(menu.children);
      const index=options.indexOf(document.activeElement);
      options[(index+step+options.length)%options.length]?.focus();
    },
    pickReviewChoice(item){
      this.review.choosing=false;
      this.$refs.resultPickerButton?.focus();
      if (item.target!==this.review.item.target){
        this.review.feedback=!this.review.readOnly;
        this.setReviewItem(item);
      }
    },
    async openReview(task,event,outputs=null,initial=null,tryApp=false,restart=null){
      if (this._trialReview) return call('focus_review_trial',this._trialReview.trial);
      if (this.review) return;
      // 只有明确点了历史轮次下的「修改成果」才允许编辑更早的成果。
      const earlier=outputs && !initial && task===this.sel && canReview(task)
        && task.runs.some(run=>run.id===outputs.run_id && run.status==='success');
      const readOnly=!!outputs && !earlier && !canEditRun(task,outputs);
      this.review={task, trigger:event?.currentTarget, data:null, item:null, loading:true,
        baseRunId:outputs ? task.runs?.at(-1)?.id : null, reselect:null, draftURLs:[],
        key:'', error:'', loadError:'', fallback:'', failed:[], timer:0, auto:false, webBackups:null,
        note:'', marks:[], nextNumber:1, focusedMark:null, imageFrame:null, markRevision:0, mode:'whole', feedback:!readOnly, readOnly, busy:false, ready:false,
        page:'', screenshot:null, anchor:null, region:null, capturing:false, opening:false, trial:'', compact:false, more:false, filePreview:null};
      const r=this.review;
      await this.$nextTick();
      await this.syncBrowserVisibility().catch(()=>{});
      if (this.review!==r) return;
      this.$refs.reviewDialog.showModal();
      this.$refs.reviewTitle.focus();
      try{
        r.data=outputs || await apiq(reviewUrl(task),{signal:AbortSignal.timeout?.(20000)});
        if (this.review!==r) return;
        if (restart){
          const item=r.data.artifacts.find(a=>a.kind==='app' && a.target===restart.target);
          if (!item || readOnly) return this.closeReview();
          this.setReviewItem(item);
          r.note=restart.text;
          r.noteSource=restart.noteSource;
          if (restart.marks.length) this.restoreReviewDraft(restart,r.data.run_id);
          if (this.reviewNativeApp) await this.startReviewTrial();
          return;
        }
        const last=task.runs?.at(-1);
        if (!initial && !readOnly && stopped(last) && (r.baseRunId || r.data.run_id)===last.id){
          const draft=await loadDraft('review:'+task.id).catch(()=>null);
          if (this.review!==r) return;
          if (this.restoreReviewDraft(draft,last.id)) return;
        }
        this.setReviewItem(initial || r.data.artifacts[0] || null,true);
        // 只有明确点击「试用应用」才运行程序。普通链接和自动发现的成果只展示预览入口。
        if (tryApp && initial && this.reviewNativeApp) await this.startReviewTrial();
      }catch(error){
        r.loadError=error.name==='TimeoutError' ? '读取成果超时' : errorText(error,'读取成果失败');
      }finally{ r.loading=false; }
    },
    dismissReviewMenu(event){
      const r=this.review;
      if (!r) return;
      if (r.choosing) r.choosing=false;
      else if (r.more) r.more=false;
      else if (event.target===event.currentTarget && !r.trial) this.closeReview();
    },
    cancelReview(){
      const r=this.review;
      if (this.reviewLocked) return;
      if (r.choosing) this.toggleReviewChoices();
      else if (r.more){ r.more=false; this.$refs.reviewMore?.focus(); }
      else if (r.reselect) this.cancelReselect();
      else if (r.trial) this.returnToReview();
      else this.closeReview();
    },
    async closeReview(){
      const r=this.review;
      if (!r || this.reviewLocked) return;
      if (r.trial && !await this.returnToReview()) return;
      this.stopReviewWeb(r);
      this.clearReviewFrame(r);
      r.draftURLs?.forEach(url=>URL.revokeObjectURL(url));
      this.$refs.reviewDialog?.close();
      this.review=null;
      this.$nextTick(()=>r.trigger?.isConnected && r.trigger.focus());
    },
    setReviewItem(item,auto=item?.kind==='web',fallback=''){
      const r=this.review;
      if (r.trial) return;
      this.stopReviewWeb(r);
      this.clearReviewFrame(r);
      if (!fallback) r.failed=[];
      if (item?.kind==='web') r.webBackups=webBackups(r.data,item);
      else if (!fallback) r.webBackups=null;
      Object.assign(r,{item,key:targetKey(), zoom:100, pan:null, auto, fallback, error:'', loadError:'', ready:false,
        page:item?.kind==='web' ? item.target : '', filePreview:null,convertImage:false,
        region:null, anchor:null, screenshot:null,more:false,choosing:false});
      if (this.reviewNativeApp) r.feedback=true;
      if (!this.reviewWeb && !this.reviewImage && !r.marks?.length) r.mode='whole';
      const key=r.key;
      if (this.reviewNativeView || item?.kind==='image') this.$nextTick(()=>{
        if (this.review!==r || r.key!==key || r.ready || r.loadError) return;
        if (item.kind==='image') this.watchReviewLoad(r);
        else if (isNative()) this.startReviewWeb(r);
      });
      if (['text','pdf'].includes(item?.kind)) this.loadReviewFile(r);
    },
    watchReviewLoad(r){
      const key=r.key;
      clearTimeout(r.timer);
      r.timer=setTimeout(()=>{
        if (this.review===r && r.key===key && !r.ready) this.failReviewItem(r,'预览加载超时');
      },20000);
    },
    async retryReview(){
      const r=this.review;
      if (r.item) return this.setReviewItem(r.item,false);
      await this.closeReview();
      if (!this.review) return this.openReview(r.task,{currentTarget:r.trigger});
    },
    failReviewItem(r,error){
      if (this.review!==r || r.loadError) return;
      if (r.item) r.failed.push(r.item.target);
      const next=r.auto && r.webBackups?.find(item=>!r.failed.includes(item.target));
      if (next){
        this.setReviewItem(next,true,r.fallback || error);
        return;
      }
      this.stopReviewWeb(r);
      Object.assign(r,{loadError:error,ready:false});
      if (this.reviewNativeApp) r.feedback=true;
    },
    async loadReviewFile(r){
      const key=r.key, {item}=r;
      const controller=this._reviewRequest=new AbortController();
      this.watchReviewLoad(r);
      try{
        let content;
        if (item.kind==='pdf'){
          const url=reviewUrl(r.task)+'/pdf', query='?path='+encodeURIComponent(item.target);
          const {page_sizes}=await apiq(url+query,{signal:controller.signal});
          content={pages:page_sizes.map(([width,height],index)=>({ratio:`${width} / ${height}`,src:`${url}/${index+1}${query}`}))};
        }else{
          const response=await fetch(localArtifact(r.task,item),{headers:{Range:`bytes=0-${TEXT_LIMIT}`},signal:controller.signal});
          if (!response.ok) throw new Error('无法读取文件');
          content=await readAttachmentText(await response.blob(),TEXT_LIMIT);
          if (!content) throw new Error('无法在这里显示这个文件');
        }
        if (this.review===r && key===r.key && !r.loadError){
          clearTimeout(r.timer);
          r.filePreview=content;
          r.ready=true;
        }
      }catch(error){
        if (this.review===r && key===r.key && !controller.signal.aborted) this.failReviewItem(r,errorText(error,'无法读取文件'));
      }finally{
        if (this._reviewRequest===controller) this._reviewRequest=null;
      }
    },
    startReviewWeb(r){
      const stage=this.$refs.reviewWeb;
      if (this.review!==r || !stage || r.loadError) return;
      const {key,item}=r;
      const args=item.kind==='web' ? ['place_review_web',key,item.target]
        : ['place_review_'+item.kind,key,r.task.id,item.target];
      const loadError=item.kind==='app' ? '无法内嵌试用此应用' : item.kind==='document' ? '无法打开文档预览' : '无法打开网页预览';
      this.watchReviewLoad(r);
      const place=async()=>{
        if (this.review!==r || r.key!==key || r.loadError || !stage.isConnected) return;
        const {x,y,width,height}=stage.getBoundingClientRect();
        if (!width || !height) return;
        try{
          const result=await call(...args,[x,y,width,height]);
          if (this.review!==r || r.key!==key || r.loadError) return;
          if (!result?.ok) this.failReviewItem(r,result?.error || loadError);
          else if (item.kind==='document'){
            // 系统接管后由快速查看异步显示文档，保留重新载入与外部打开入口。
            clearTimeout(r.timer);
            r.ready=true;
          }
        }catch(error){
          if (this.review===r && r.key===key) this.failReviewItem(r,errorText(error,loadError));
        }
      };
      let pending=false;
      const schedule=()=>{
        if (pending) return;
        pending=true;
        this._reviewPlacement=(this._reviewPlacement || Promise.resolve()).then(async()=>{
          pending=false;
          await place();
        });
      };
      this._reviewResize=new ResizeObserver(schedule);
      this._reviewResize.observe(stage);
      schedule();
    },
    stopReviewWeb(r){
      clearTimeout(r.timer);
      this._reviewRequest?.abort();
      this._reviewRequest=null;
      this._reviewResize?.disconnect();
      this._reviewResize=null;
      if (usesNativeView(r) && isNative()){
        const key=r.key;
        this._reviewPlacement=(this._reviewPlacement || Promise.resolve()).then(()=>call('close_review_web',key)).catch(()=>{});
      }
    },
    reviewEvent(event){
      const r=this.review;
      if (event.type==='trialRestart') return this.saveTrialRestart(event);
      if (event.type==='trialEnd') return this.finishReviewTrial(event);
      if (event.type==='trialCapture'){
        if (event.key && event.key===this.trialCaptureKey) this.captureReviewApp();
        return;
      }
      if (!r || event.key!==r.key || r.loadError) return;
      if (event.url) r.page=event.url;
      if (event.type==='escape'){ this.closeReview(); return; }
      if (event.type==='loading'){
        r.ready=false;
        this.watchReviewLoad(r);
      }else if (event.type==='ready'){
        clearTimeout(r.timer);
        r.ready=true;
        r.auto=false;
        this.syncReviewMode();
      }else if (event.type==='error'){
        this.failReviewItem(r,event.error);
      }else if (event.type==='region' && this.reviewWeb && r.mode==='part' && r.feedback && r.ready){
        return this.addReviewWebRegion(event.region);
      }
    },
    syncReviewMode(){
      const r=this.review;
      if (!r || !this.reviewWeb || !isNative()) return;
      const key=r.key, revision=++r.markRevision;
      this._reviewModes=(this._reviewModes || Promise.resolve()).then(async()=>{
        if (this.review!==r || r.key!==key || revision!==r.markRevision || !r.ready) return;
        await call('review_web_mode',key,r.feedback && r.mode==='part');
      }).catch(()=>{});
    },
    async addReviewWebRegion(region){
      const r=this.review;
      if (this.reviewLocked || !region) return;
      const {x,y,w,h}=region;
      if (![x,y,w,h].every(value=>Number.isFinite(value) && value>=0 && value<=1)
          || !w || !h || x+w>1.000001 || y+h>1.000001) return;
      if (r.marks.length>=MAX_MARKS){ r.error='每次最多提交 20 处局部标注'; return; }

      const {key,page}=r;
      r.capturing=true;
      r.error='';
      try{
        const result=await call('capture_review_web',key,page);
        if (!result?.ok || !result.url) throw new Error(result?.error || '无法截取当前网页');
        const response=await fetch(result.url);
        if (!response.ok) throw new Error('无法读取网页截图');
        const bitmap=await response.blob();
        if (this.review!==r || r.key!==key || r.page!==page) return;
        const frame={key:targetKey(),source:result.url,screenshot:result,bitmap:Promise.resolve(bitmap),page};
        this.addReviewMark({label:'截图局部',region,frame});
      }catch(error){
        if (this.review===r && r.key===key) r.error=errorText(error,'无法截取当前网页');
      }finally{ r.capturing=false; }
    },
    returnToReviewWeb(){
      const r=this.review;
      if (!hasReviewPage(r.item) || !r.screenshot || this.reviewLocked) return;
      r.mode='part';
      this.setReviewItem(r.item,false);
    },
    async reloadReviewWeb(){
      const r=this.review;
      if (r.loadError || r.item.kind==='document'){ this.setReviewItem(r.item,false); return; }
      r.error='';
      try{
        const result=await call('reload_review_web',r.key);
        if (!result?.ok) r.error=result?.error || '无法重新载入网页';
      }catch(error){ r.error=errorText(error,'无法重新载入网页'); }
    },
    toggleReviewFeedback(){
      const r=this.review;
      this.cancelReselect();
      r.feedback=!r.feedback;
      this.syncReviewMode();
      if (r.feedback && r.mode==='whole') this.$nextTick(()=>this.$refs.reviewNote?.focus());
    },
    setReviewMode(mode){
      const r=this.review;
      if (this.reviewLocked) return;
      r.mode=mode;
      this.cancelReselect();
      this.syncReviewMode();
    },
    async chooseReviewTarget(){
      const r=this.review;
      if (r.readOnly || !r.data?.run_id || r.opening) return;
      r.opening=true;
      r.error='';
      try{
        const path=await call('choose_review_file',r.task.workdir || r.task.source_path || '');
        if (!path) return;
        r.data=await apiq(reviewUrl(r.task)+'/target',{method:'PUT',body:{run_id:r.baseRunId || r.data.run_id,target:path}});
        if (this.review!==r) return;
        this.setReviewItem(r.data.artifacts[0]);
      }catch(error){r.error=errorText(error,'无法打开选中的成果');}
      finally{r.opening=false;}
    },
    async approveReview(){
      const r=this.review;
      if (r.readOnly || r.busy || r.capturing || r.opening) return;
      r.busy=true;
      r.error='';
      try{
        const task=await apiq('/api/tasks/'+r.task.id,{method:'PATCH',body:{status:'done'}});
        if (this.sel?.id===task.id) this.sel={...task,runs:this.sel.runs};
      }catch(error){
        r.error=errorText(error,'无法完成验收');
        return;
      }finally{r.busy=false;}
      this.closeReview();
      this.refreshTasks();
    },
    async openReviewFile(){
      const r=this.review, item=r.item;
      r.error='';
      if (!isNative()) return;
      try{
        const result=await call(item.kind==='app'?'open_review_app':'open_task_file',r.task.id,item.target);
        if (!result?.ok) r.error=result?.error || '无法打开成果';
      }catch(error){r.error=errorText(error,'无法打开成果');}
    },
    async startReviewTrial(){
      const r=this.review;
      if (this.reviewLocked || !this.reviewNativeApp || r.trial) return;
      this.cancelReselect();
      r.opening=true;
      r.error='';
      const key=targetKey();
      try{
        const frames=this.reviewFrames;
        const previews=new Map(await Promise.all(frames.map(async(frame,index)=>[
          frame,{index,source:await trialThumbnail(frame)},
        ])));
        if (this.review!==r) return;
        const marks=r.marks.map(({number,label,note,frame,target})=>({
          number,label,note,target,frame:previews.get(frame),
        }));
        const result=await call('start_review_trial',key,r.task.id,r.item.target,{
          note:r.note,noteSource:r.noteSource,marks,item:{kind:'app',target:r.item.target},
          data:{run_id:r.data.run_id},task:{id:r.task.id,session_id:!!r.task.session_id},
        });
        if (!result?.ok) throw new Error(result?.error || '无法启动试用');
        if (this.review!==r){
          await call('close_review_trial',key);
          return;
        }
        Object.assign(r,{trial:key,compact:!!result.compact,feedback:true,anchor:null,region:null,more:false});
        if (result.detached){
          this._trialReview=r;
          this.$refs.reviewDialog.close();
          this.review=null;
        }
      }catch(error){ r.error=errorText(error,'无法启动试用'); }
      finally{ r.opening=false; }
    },
    applyTrialChanges(r,{marks,note,noteSource}){
      const notes=new Map(marks.map(m=>[m.number,m.note]));
      r.note=note;
      r.noteSource=noteSource;
      r.marks=r.marks.filter(m=>notes.has(m.number));
      for (const mark of r.marks) mark.note=notes.get(mark.number);
    },
    async saveTrialRestart({key,changes}){
      const r=this._trialReview;
      if (!r || r.trial!==key || r.opening) return false;
      this.applyTrialChanges(r,changes);
      const frames=[...new Set(r.marks.map(m=>m.frame).filter(Boolean))];
      // 将底图字节保存在事务中，避免重启后依赖 WebKit 的临时 Blob 文件。
      const images=await Promise.all(frames.map(async frame=>(await frame.bitmap)?.arrayBuffer()));
      const marks=await Promise.all(r.marks.map(async m=>({
        number:m.number,note:m.note,target:m.target,page:m.page,label:m.label,selector:m.selector,
        location:m.location,region:m.region && {...m.region},index:frames.indexOf(m.frame),
        screenshot:await m.screenshot,
      })));
      if (images.some(image=>!image) || this._trialReview!==r || r.trial!==key) return false;
      r.restartPending=true;
      await writeDraft({id:TRIAL_RESTART,resumeTrial:true,updatedAt:Date.now(),taskId:r.task.id,
        runId:r.data.run_id,latest:r.baseRunId || r.data.run_id,target:r.item.target,text:r.note,
        noteSource:r.noteSource && {...r.noteSource},images,marks});
      return true;
    },
    async resumeTrial(draft){
      if (!draft?.resumeTrial || Date.now()-draft.updatedAt>RESTART_MAX_AGE || this.review || this.sel) return;
      if (!await call('screen_capture_allowed') || this.review || this.sel) return;
      await this.openTask(draft.taskId,{selectProject:true});
      const task=this.sel;
      if (task?.id!==draft.taskId || !canReview(task) || task.runs.at(-1)?.id!==draft.latest) return;
      const data=draft.runId===draft.latest ? await apiq(reviewUrl(task)) : this.runArtifacts[draft.runId];
      if (this.sel!==task || data?.run_id!==draft.runId || !data.artifacts.some(a=>a.kind==='app' && a.target===draft.target)) return;
      await this.openReview(task,null,data,null,false,draft);
    },
    async resumeTrialAfterPermission(){
      const draft=await takeDraft(TRIAL_RESTART);
      if (draft) await this.resumeTrial(draft);
    },
    async finishReviewTrial({key,changes}){
      const r=this._trialReview;
      if (!r || r.trial!==key || r.opening) return;
      r.opening=true;
      const {action,number,result}=changes;
      this.applyTrialChanges(r,changes);
      if (r.restartPending){
        await takeDraft(TRIAL_RESTART).catch(()=>{});
        r.restartPending=false;
      }
      try{
        await call('close_review_trial',key);
      }finally{
        Object.assign(r,{trial:'',compact:false,opening:false});
        this._trialReview=null;
        this.review=r;
      }
      if (action==='close' && !this.reviewNoteCount) return this.closeReview();
      if (action==='capture') this.useReviewScreenshot(r,result);
      await this.$nextTick();
      await this.syncBrowserVisibility().catch(()=>{});
      this.$refs.reviewDialog.showModal();
      this.$refs.reviewTitle.focus();
      if (action==='send') return this.sendReview();
      const mark=r.marks.find(m=>m.number===number);
      if (mark && action==='reselect') return this.reselectReviewMark(mark);
      if (mark && action==='frame') return this.showReviewFrame(mark.frame,number);
    },
    async compactReviewTrial(compact,focusNote=false){
      const r=this.review;
      if (!r.trial || r.opening || r.busy) return;
      r.opening=true;
      try{
        const result=await call('compact_review_trial',r.trial,compact);
        if (!result?.ok) throw new Error(result?.error || '无法调整面板');
        r.compact=compact;
        if (focusNote) this.focusTrialNote();
      }catch(error){
        r.error=errorText(error,'无法调整面板');
        if (r.compact) await this.returnToReview();
      }finally{ r.opening=false; }
    },
    focusTrialNote(){
      const marks=this.review.marks;
      const mark=marks.find(item=>!item.note.trim()) || marks[0];
      if (mark) this.focusReviewMark(mark.number);
      else this.$nextTick(()=>this.$refs.reviewNote?.focus());
    },
    async returnToReview(){
      const r=this.review;
      if (!r.trial) return true;
      r.opening=true;
      try{
        const result=await call('close_review_trial',r.trial);
        if (!result?.ok) throw new Error(result?.error || '无法恢复预览窗口');
        Object.assign(r,{trial:'',compact:false,more:false});
        return true;
      }catch(error){ r.error=errorText(error,'无法恢复预览窗口'); return false; }
      finally{ r.opening=false; }
    },
    requestReviewCapture(key){ return call('capture_review_screen',key); },
    async captureReviewApp(manual=false){
      const r=this.review;
      if (this.reviewLocked) return;
      r.capturing=true;
      r.error='';
      try{
        const result=await this.requestReviewCapture(manual ? '' : r.trial);
        if (result?.cancelled) return;
        if (!result?.ok) throw new Error(result?.error || '无法截取应用');
        await this.receiveReviewScreenshot(result);
      }catch(error){
        if (r.compact) await this.compactReviewTrial(false);
        r.error=errorText(error,'无法截取应用');
      }
      finally{r.capturing=false;}
    },
    async chooseReviewImage(event){
      const input=event.target, file=input.files[0], r=this.review;
      input.value='';
      if (!file || this.reviewLocked) return;
      r.capturing=true;
      r.error='';
      try{
        const result=await upload(file,true);
        await this.receiveReviewScreenshot(result);
      }
      catch(error){r.error=errorText(error,'读取截图失败');}
      finally{r.capturing=false;}
    },
    async receiveReviewScreenshot(result){
      const r=this.review;
      if (await this.returnToReview()) this.useReviewScreenshot(r,result);
    },
    useReviewScreenshot(r,result,frame=null){
      if (this.review!==r) return;
      this.stopReviewWeb(r);
      this.clearReviewFrame(r);
      Object.assign(r,{key:frame?.key || targetKey(),zoom:100,pan:null,screenshot:result,imageFrame:frame,
        page:frame?.page || '',region:null,anchor:null,ready:false,error:'',loadError:''});
      if (!r.readOnly) Object.assign(r,{feedback:true,mode:'part'});
    },
    async showReviewFrame(frame,number){
      const r=this.review;
      if (this.reviewLocked || !this.reviewResultFrames.includes(frame) || !await this.returnToReview()) return;
      this.cancelReselect();
      if (this.currentReviewFrame===frame) r.mode='part';
      else this.useReviewScreenshot(r,frame.screenshot,frame);
      if (number) this.focusReviewMark(number);
    },
    focusReviewMark(number){
      this.$nextTick(()=>{
        const row=this.$refs.reviewMarks?.querySelector('[data-number="'+number+'"]');
        row?.scrollIntoView({block:'nearest'});
        row?.querySelector('textarea')?.focus({preventScroll:true});
      });
    },
    clearReviewFrame(r){
      r.reselect=null;
      if (r.imageFrame?.url){
        URL.revokeObjectURL(r.imageFrame.url);
        r.imageFrame.url='';
      }
      r.imageFrame=null;
    },
    freezeReviewFrame(image){
      const r=this.review;
      if (!image.naturalWidth || !image.complete) return null;
      this.clearReviewFrame(r);
      const bitmap=encodeReviewCanvas(reviewCanvas(image,2560)).catch(()=>null);
      r.imageFrame={key:r.key,source:this.reviewImageSource,screenshot:r.screenshot,bitmap,url:''};
      const frame=r.imageFrame;
      bitmap.then(blob=>{
        if (blob && this.review===r && this.currentReviewFrame===frame) frame.url=URL.createObjectURL(blob);
      });
      return frame;
    },
    reviewRegionStyle(box){
      return {left:box.x*100+'%',top:box.y*100+'%',width:box.w*100+'%',height:box.h*100+'%'};
    },
    reviewImageFailed(event){
      const r=this.review;
      if (!r || event.currentTarget!==this.$refs.reviewImage) return;
      if (!r.screenshot && !r.convertImage && artifactImageUrl(this.reviewSource,true)!==this.reviewImageSource){
        r.convertImage=true;
        this.watchReviewLoad(r);
        return;
      }
      this.failReviewItem(r,'无法显示图片，请检查文件是否完整或当前系统是否支持该格式');
    },
    reviewImageLoaded(event){
      const image=event.currentTarget;
      if (!this.review || image.isConnected===false || (this.$refs && image!==this.$refs.reviewImage)) return;
      clearTimeout(this.review.timer);
      const {naturalWidth:width,naturalHeight:height}=image;
      if (!width || !height) return this.reviewImageFailed(event);
      // 用完整图像的宽高比计算适应尺寸，框选层随图像一起缩放。
      image.style.width=`calc(min(${width}px, 100cqw, 100cqh * ${width/height}) * var(--preview-scale))`;
      image.style.aspectRatio=`${width} / ${height}`;
      this.review.ready=true;
    },
    zoomReview(value,event){
      const r=this.review, stage=this.$refs.reviewStage;
      if (!r || r.anchor || r.busy || r.zoom===value) return;
      const old=r.zoom;
      r.zoom=value;
      if (!stage) return;
      const bounds=stage.getBoundingClientRect();
      const x=event ? event.clientX-bounds.left : stage.clientWidth/2;
      const y=event ? event.clientY-bounds.top : stage.clientHeight/2;
      const img=this.$refs.reviewImage;
      const before=img?.getBoundingClientRect();
      const sx=stage.scrollLeft+x, sy=stage.scrollTop+y;
      this.$nextTick(()=>{
        if (this.review!==r || r.zoom!==value || stage!==this.$refs.reviewStage) return;
        if (before?.width && before.height){
          const after=img.getBoundingClientRect();
          stage.scrollLeft+=after.left-bounds.left+(x+bounds.left-before.left)*after.width/before.width-x;
          stage.scrollTop+=after.top-bounds.top+(y+bounds.top-before.top)*after.height/before.height-y;
        }else{
          stage.scrollLeft=sx*value/old-x;
          stage.scrollTop=sy*value/old-y;
        }
      });
    },
    reviewWheel(event){
      if (!event.deltaY || (!event.ctrlKey && !event.metaKey && !this.reviewImage)) return;
      event.preventDefault();
      const rate=event.ctrlKey ? .01 : .002;
      const zoom=Math.round(this.review.zoom*Math.exp(-event.deltaY*rate));
      this.zoomReview(Math.max(50,Math.min(400,zoom)),event);
    },
    cancelReselect(){
      Object.assign(this.review,{reselect:null,anchor:null,region:null});
    },
    async reselectReviewMark(mark){
      const r=this.review;
      if (this.reviewLocked || !mark.frame || !r.marks.includes(mark)) return;
      if (r.reselect===mark.number){ this.cancelReselect(); return; }
      if (r.trial || this.currentReviewFrame!==mark.frame) await this.showReviewFrame(mark.frame);
      if (this.review!==r || r.trial || this.currentReviewFrame!==mark.frame) return;
      Object.assign(r,{reselect:mark.number,mode:'part',anchor:null,region:null,error:''});
    },
    addReviewMark({label,region,location,frame=this.currentReviewFrame}){
      const r=this.review;
      if (!frame || !region) return;
      if (r.marks.length>=MAX_MARKS){ r.error='每次最多提交 20 处局部标注'; return; }
      const number=r.nextNumber++;
      r.marks.push({label,region,frame,location,target:r.item?.target || '',page:r.page,number,note:''});
      this.focusReviewMark(number);
    },
    removeReviewMark(number){
      const r=this.review;
      if (r.busy) return;
      if (r.reselect===number) this.cancelReselect();
      r.error='';
      r.marks=r.marks.filter(mark=>mark.number!==number);
    },
    startReviewRegion(event){
      const r=this.review;
      if (r.busy || event.button!==0) return;
      if (!r.feedback || r.mode!=='part'){
        const stage=this.$refs.reviewStage;
        if (stage && r.zoom>100){
          event.currentTarget.setPointerCapture(event.pointerId);
          r.pan={x:event.clientX+stage.scrollLeft,y:event.clientY+stage.scrollTop};
        }
        return;
      }
      try{
        if (!this.currentReviewFrame && !this.freezeReviewFrame(event.currentTarget)) return;
      }catch(error){
        r.error=errorText(error,'无法定格当前画面');
        return;
      }
      event.preventDefault();
      event.currentTarget.setPointerCapture(event.pointerId);
      r.anchor=imagePoint(event);
      r.region=imageRegion(r.anchor,r.anchor);
    },
    moveReviewRegion(event){
      const r=this.review;
      if (r.pan) this.$refs.reviewStage.scrollTo(r.pan.x-event.clientX,r.pan.y-event.clientY);
      if (r.anchor) r.region=imageRegion(r.anchor,imagePoint(event));
    },
    endReviewRegion(event){
      const r=this.review;
      r.pan=null;
      if (!r.anchor) return;
      this.moveReviewRegion(event);
      const {width,height}=event.currentTarget.getBoundingClientRect();
      const region=r.region;
      Object.assign(r,{anchor:null,region:null});
      if (region.w*width<4 || region.h*height<4 || event.type==='pointercancel') return;
      const location=[region.x,region.y,region.w,region.h].map(v=>Math.round(v*100)+'%').join(',')+'（左上宽高）';
      if (r.reselect){
        const mark=this.reviewImageMarks.find(m=>m.number===r.reselect);
        this.cancelReselect();
        if (mark){
          Object.assign(mark,{region,location});
          this.focusReviewMark(mark.number);
        }
        return;
      }
      this.addReviewMark({label:'截图局部',location,region});
    },
    async reviewImageAttachment(){
      if (this.review?.screenshot?.path) return this.review.screenshot.path;
      const image=this.$refs.reviewImage;
      if (!image?.naturalWidth) return '';
      const png=await encodeReviewCanvas(reviewCanvas(image,1400));
      if (!png) throw new Error('无法截取所选画面');
      return (await upload(new File([png],'验收截图.png',{type:'image/png'}),true)).path;
    },
    async reviewFrameAttachment(frame,marks){
      const bitmap=await frame.bitmap;
      if (!bitmap) throw new Error('标注画面无法读取，请重新框选');
      const image=await createImageBitmap(bitmap);
      try{
        const canvas=document.createElement('canvas');
        canvas.width=image.width;
        canvas.height=image.height;
        canvas.getContext('2d').drawImage(image,0,0);
        drawReviewBoxes(canvas,marks);
        const png=await encodeReviewCanvas(canvas);
        if (!png) throw new Error('无法生成带标注的画面');
        return (await upload(new File([png],'成果标注.png',{type:'image/png'}),true)).path;
      }finally{ image.close(); }
    },
    async reviewWholeImage(attachments){
      const r=this.review;
      // 整体意见不绑定回看中的应用或网页截图。标注图按框选顺序各发送一次。
      if (r.trial || this.reviewResultFrames.length) return '';
      if (attachments.has(this.currentReviewFrame)) return attachments.get(this.currentReviewFrame);
      if (this.reviewWeb && r.ready){
        const result=await call('capture_review_web',r.key,r.page);
        return result?.ok ? result.path : '';
      }
      if (this.reviewImage && r.ready) return this.reviewImageAttachment();
      return '';
    },
    // 只在本机留一份可重画的底图和框坐标。已发送的图片和历史消息始终不变。
    async saveReviewDraft(r,runId){
      if (!runId || !r.marks.length || !r.marks.every(m=>m.frame && m.target===r.item?.target)) return;
      const frames=[...new Set(r.marks.map(m=>m.frame))];
      const images=await Promise.all(frames.map(f=>f.bitmap));
      if (images.some(image=>!image)) return;
      const marks=r.marks.map(({number,note,location,region,frame,page})=>({
        number,note,location,region:{...region},page,index:frames.indexOf(frame),
      }));
      await writeDraft({id:'review:'+r.task.id,runId,updatedAt:Date.now(),target:r.item.target,text:r.note,
        noteSource:r.noteSource && {...r.noteSource},images,marks});
    },
    restoreReviewDraft(draft,runId){
      const r=this.review;
      if (!draft || draft.runId!==runId || Date.now()-draft.updatedAt>DRAFT_MAX_AGE) return false;
      const item=r.data.artifacts.find(item=>item.target===draft.target);
      if (!item || !draft.marks.length) return false;
      const frames=draft.images.map((image,index)=>{
        const blob=image instanceof Blob ? image : new Blob([image],{type:'image/png'});
        const source=URL.createObjectURL(blob);
        r.draftURLs.push(source);
        const page=draft.marks.find(mark=>mark.index===index)?.page || '';
        return {key:targetKey(),source,screenshot:{url:source},bitmap:Promise.resolve(blob),page};
      });
      r.item=item;
      r.note=draft.text;
      r.noteSource=draft.noteSource;
      r.marks=draft.marks.map(({index,...m})=>({target:item.target,page:'',label:'截图局部',selector:'',...m,frame:frames[index]}));
      r.nextNumber=Math.max(...r.marks.map(m=>m.number))+1;
      const frame=r.marks.find(m=>m.target===item.target && m.frame)?.frame;
      if (frame) this.useReviewScreenshot(r,frame.screenshot,frame);
      return true;
    },
    async sendReview(){
      if (!this.canSendReview) return;
      const r=this.review;
      r.busy=true;
      r.error='';
      try{
        const appFolders=new Map(r.data.artifacts.filter(item=>item.app_preview)
          .map(item=>[item.target,item.app_preview.replace(/[^/]+$/,'')]));
        const feedbackPage=(target,page)=>page ? (appFolders.get(target) || '')+page : '';
        const groups=new Map();
        for (const mark of r.marks){
          if (!mark.frame) continue;
          if (!groups.has(mark.frame)) groups.set(mark.frame,[]);
          groups.get(mark.frame).push(mark);
        }
        const attachments=new Map(Array.from(groups,([frame,marks])=>[frame,this.reviewFrameAttachment(frame,marks)]));
        const batch=r.marks.map(async ({note,target,page,frame,number})=>({
          scope:'part',note,target,page:feedbackPage(target,page),number,
          annotated_frame:true,image:await attachments.get(frame),
        }));
        if (r.note.trim()){
          const {target,page}=r.noteSource || noteSource(r);
          const comment={scope:'whole',note:r.note,target,page:feedbackPage(target,page)};
          // 切换成果后不能把当前预览的截图附在之前的整体意见上。
          if (this.reviewNoteElsewhere) batch.unshift(comment);
          else batch.unshift(this.reviewWholeImage(attachments).catch(()=> '').then(image=>({...comment,image})));
        }
        const comments=await Promise.all(batch);
        const result=await apiq(reviewUrl(r.task)+'/feedback',{method:'POST',body:{run_id:r.baseRunId || r.data.run_id,comments}});
        // 发送成功后，本地草稿写入失败也不能引导用户重复发送。
        await this.saveReviewDraft(r,result?.run_id).catch(()=>{});
      }catch(error){
        r.error=errorText(error,'发送修改意见失败');
        return;
      }finally{r.busy=false;}
      await this.closeReview();
      await this.openTask(r.task.id);
      this.refreshTasks();
    },
  },
};
