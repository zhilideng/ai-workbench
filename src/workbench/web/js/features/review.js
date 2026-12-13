// 待验收成果、局部标注及原会话反馈。
import {apiq, upload} from '../core/api.js';
import {call, isNative} from '../core/native.js';
import {readAttachmentText} from '../core/attachment-view.js';
import {artifactFileUrl} from '../core/paths.js';

const reviewUrl = task => '/api/tasks/'+task.id+'/review';
const targetKey = () => crypto.randomUUID();
const localArtifact = (task, item) => artifactFileUrl(task.id,item);
const errorText = (error, fallback) => error?.message || fallback;
const isReviewWeb = item => ['web','html'].includes(item?.kind);
const usesReviewWeb = r => isReviewWeb(r?.item) || (!!r?.item?.app_preview && !r.screenshot);
const canEditRun = (task,outputs) => !!outputs?.run_id && !task.agent_id && ['review','done'].includes(task.status)
  && task.runs?.at(-1)?.id===outputs.run_id;
const TEXT_LIMIT = 256*1024;
const MAX_MARKS = 20;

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
  data(){ return {review:null}; },
  computed:{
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
      return r?.screenshot?.url || (r?.item?.kind==='image' ? this.reviewSource : '');
    },
    currentReviewFrame(){
      const r=this.review, frame=r?.imageFrame;
      return frame && frame.key===r.key && frame.source===this.reviewImageSource ? frame : null;
    },
    reviewImage(){ return this.currentReviewFrame?.url || this.reviewImageSource; },
    reviewWeb(){ return usesReviewWeb(this.review); },
    reviewNativeApp(){
      const r=this.review;
      return this.native && r?.item?.kind==='app' && !r.readOnly && (!this.reviewWeb || !!r.loadError);
    },
    reviewAppStart(){
      const r=this.review;
      return this.reviewNativeApp && !r.trial && (!r.screenshot || !!r.loadError);
    },
    reviewLocked(){
      const r=this.review;
      return !!(r?.busy || r?.capturing || r?.opening);
    },
    canSelectReviewPart(){ return !!(this.review?.ready && (this.reviewWeb || this.reviewImage)); },
    reviewImageMarks(){
      const frame=this.currentReviewFrame;
      return frame ? this.review.marks.filter(mark=>mark.frame===frame) : [];
    },
    reviewFrames(){ return [...new Set(this.review?.marks.map(mark=>mark.frame).filter(Boolean))]; },
    reviewAppFrames(){
      if (!this.reviewNativeApp) return [];
      const r=this.review;
      return [...new Set(r.marks.filter(mark=>mark.frame && mark.target===r.item.target).map(mark=>mark.frame))];
    },
    reviewPendingNotes(){
      return this.review?.marks.filter(mark=>!mark.note.trim()).length || 0;
    },
    reviewNoteCount(){
      const r=this.review;
      return r ? r.marks.length + Number(!!r.note.trim()) : 0;
    },
    canSendReview(){
      const r=this.review;
      return !!(r?.feedback && !r.readOnly && r.data && !this.reviewLocked && !r.anchor && this.reviewNoteCount && !this.reviewPendingNotes);
    },
  },
  methods:{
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
    artifactViewUrl(item){ return localArtifact(this.sel,item); },
    artifactPdfThumbnail(item){
      return reviewUrl(this.sel)+'/pdf/1?size=240&path='+encodeURIComponent(item.target);
    },
    artifactKind(item){
      return {web:'网页',html:'本地网页',app:'应用',pdf:'PDF',text:'文本',video:'视频',audio:'音频'}[item.kind]
        || item.target.match(/\.([^.\/]+)$/)?.[1].toUpperCase() || '文件';
    },
    async openReview(task,event,outputs=null,initial=null,tryApp=false){
      if (this.review) return;
      const readOnly=!!outputs && !canEditRun(task,outputs);
      this.review={task, trigger:event?.currentTarget, data:null, item:null, loading:true,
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
        r.data=outputs || await apiq(reviewUrl(task));
        if (this.review!==r) return;
        this.setReviewItem(initial || r.data.artifacts[0] || null,true);
        // 只有明确点击「试用应用」才运行程序。普通链接和自动发现的成果只展示预览入口。
        if (tryApp && initial && this.reviewNativeApp) await this.startReviewTrial();
      }catch(error){
        r.loadError=errorText(error,'读取成果失败');
      }finally{ r.loading=false; }
    },
    dismissReviewMenu(event){
      const r=this.review;
      if (!r) return;
      if (r.more) r.more=false;
      else if (event.target===event.currentTarget && !r.trial) this.closeReview();
    },
    cancelReview(){
      const r=this.review;
      if (this.reviewLocked) return;
      if (r.more){ r.more=false; this.$refs.reviewMore?.focus(); }
      else if (r.trial) this.returnToReview();
      else this.closeReview();
    },
    async closeReview(){
      const r=this.review;
      if (!r || this.reviewLocked) return;
      if (r.trial && !await this.returnToReview()) return;
      this.stopReviewWeb(r);
      this.clearReviewFrame(r);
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
      Object.assign(r,{item,key:targetKey(), auto, fallback, error:'', loadError:'', ready:false,
        page:item?.kind==='web' ? item.target : '', filePreview:null,
        region:null, anchor:null, screenshot:null,more:false});
      if (this.reviewNativeApp) r.feedback=true;
      if (this.reviewWeb && isNative()) this.$nextTick(()=>this.startReviewWeb(r));
      if (['text','pdf'].includes(item?.kind)) this.loadReviewFile(r);
    },
    failReviewItem(r,error){
      if (this.review!==r || r.loadError) return;
      if (r.item) r.failed.push(r.item.target);
      const alternatives=r.webBackups ?? r.data?.artifacts ?? [];
      const next=r.auto && r.item?.kind!=='app' && alternatives.find(item=>!r.failed.includes(item.target));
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
      try{
        let content;
        if (item.kind==='pdf'){
          const url=reviewUrl(r.task)+'/pdf', query='?path='+encodeURIComponent(item.target);
          const {page_sizes}=await apiq(url+query);
          content={pages:page_sizes.map(([width,height],index)=>({ratio:`${width} / ${height}`,src:`${url}/${index+1}${query}`}))};
        }else{
          const response=await fetch(localArtifact(r.task,item),{headers:{Range:`bytes=0-${TEXT_LIMIT}`}});
          if (!response.ok) throw new Error('无法读取文件');
          content=await readAttachmentText(await response.blob(),TEXT_LIMIT);
          if (!content) throw new Error('无法在这里显示这个文件');
        }
        if (this.review===r && key===r.key) r.filePreview=content;
      }catch(error){
        if (this.review===r && key===r.key) this.failReviewItem(r,errorText(error,'无法读取文件'));
      }
    },
    startReviewWeb(r){
      const stage=this.$refs.reviewWeb;
      if (this.review!==r || !stage || r.loadError) return;
      const {key,item}=r;
      const args=item.kind==='web' ? ['place_review_web',key,item.target]
        : [item.kind==='app' ? 'place_review_app' : 'place_review_html',key,r.task.id,item.target];
      const loadError=item.kind==='app' ? '无法内嵌试用此应用' : '无法打开网页预览';
      r.timer=setTimeout(()=>{
        if (this.review===r && r.key===key && !r.ready) this.failReviewItem(r,'预览加载超时');
      },14000);
      const place=async()=>{
        if (this.review!==r || r.key!==key || r.loadError || !stage.isConnected) return;
        const {x,y,width,height}=stage.getBoundingClientRect();
        if (!width || !height) return;
        try{
          const result=await call(...args,[x,y,width,height]);
          if (this.review===r && r.key===key && !result?.ok) this.failReviewItem(r,result?.error || loadError);
        }catch(error){
          if (this.review===r && r.key===key) this.failReviewItem(r,errorText(error,loadError));
        }
      };
      const schedule=()=>{
        if (stage.pendingPlacement) return;
        stage.pendingPlacement=true;
        this._reviewPlacement=(this._reviewPlacement || Promise.resolve()).then(async()=>{
          stage.pendingPlacement=false;
          await place();
        });
      };
      this._reviewResize=new ResizeObserver(schedule);
      this._reviewResize.observe(stage);
      schedule();
    },
    stopReviewWeb(r){
      clearTimeout(r.timer);
      this._reviewResize?.disconnect();
      this._reviewResize=null;
      if (usesReviewWeb(r) && isNative()){
        const key=r.key;
        this._reviewPlacement=(this._reviewPlacement || Promise.resolve()).then(()=>call('close_review_web',key)).catch(()=>{});
      }
    },
    reviewEvent(event){
      const r=this.review;
      if (!r || event.key!==r.key || r.loadError) return;
      const previousPage=r.page;
      if (event.url) r.page=event.url;
      if (event.type==='escape'){ this.closeReview(); return; }
      if (event.type==='loading'){
        r.ready=false;
      }else if (event.type==='ready'){
        clearTimeout(r.timer);
        r.ready=true;
        r.auto=false;
        this.syncReviewMarks();
      }else if (event.type==='error'){
        this.failReviewItem(r,event.error);
      }else if (event.type==='selection' && r.mode==='part' && r.feedback && !r.busy){
        this.addReviewMark({label:event.label,selector:event.selector,location:event.label+' · '+event.selector});
        if (previousPage!==r.page) this.syncReviewMarks();
      }
    },
    syncReviewMarks(){
      const r=this.review;
      if (!r || !this.reviewWeb || !isNative()) return;
      const key=r.key, revision=++r.markRevision;
      this._reviewModes=(this._reviewModes || Promise.resolve()).then(async()=>{
        if (this.review!==r || r.key!==key || revision!==r.markRevision || !r.ready) return;
        const selected=r.marks.filter(mark=>mark.selector && mark.target===r.item.target && mark.page===r.page);
        await call('review_web_mode',key,r.feedback && r.mode==='part',
          selected.map(({selector,number})=>({selector,number})));
      }).catch(()=>{});
    },
    async reloadReviewWeb(){
      const r=this.review;
      if (r.loadError){ this.setReviewItem(r.item); return; }
      r.error='';
      try{
        const result=await call('reload_review_web',r.key);
        if (!result?.ok) r.error=result?.error || '无法重新载入网页';
      }catch(error){ r.error=errorText(error,'无法重新载入网页'); }
    },
    toggleReviewFeedback(){
      const r=this.review;
      r.feedback=!r.feedback;
      this.syncReviewMarks();
      if (r.feedback && r.mode==='whole') this.$nextTick(()=>this.$refs.reviewNote?.focus());
    },
    setReviewMode(mode){
      const r=this.review;
      if (r.busy) return;
      r.mode=mode;
      Object.assign(r,{anchor:null,region:null});
      this.syncReviewMarks();
    },
    async chooseReviewTarget(){
      const r=this.review;
      if (r.readOnly || !r.data?.run_id || r.opening) return;
      r.opening=true;
      r.error='';
      try{
        const path=await call('choose_review_file',r.task.workdir || r.task.source_path || '');
        if (!path) return;
        r.data=await apiq(reviewUrl(r.task)+'/target',{method:'PUT',body:{run_id:r.data.run_id,target:path}});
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
      r.opening=true;
      r.error='';
      const key=targetKey();
      try{
        const result=await call('start_review_trial',key,r.task.id,r.item.target);
        if (!result?.ok) throw new Error(result?.error || '无法启动试用');
        if (this.review!==r){
          await call('close_review_trial',key);
          return;
        }
        Object.assign(r,{trial:key,compact:!!result.compact,feedback:true,anchor:null,region:null,more:false});
      }catch(error){ r.error=errorText(error,'无法启动试用'); }
      finally{ r.opening=false; }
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
    async captureReviewApp(manual=false){
      const r=this.review;
      if (this.reviewLocked) return;
      r.capturing=true;
      r.error='';
      try{
        const result=await call('capture_review_screen',manual ? '' : r.trial);
        if (result?.cancelled) return;
        if (!result?.ok) throw new Error(result?.error || '无法截取应用');
        if (await this.returnToReview()) this.useReviewScreenshot(r,result);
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
        if (await this.returnToReview()) this.useReviewScreenshot(r,result);
      }
      catch(error){r.error=errorText(error,'读取截图失败');}
      finally{r.capturing=false;}
    },
    useReviewScreenshot(r,result,frame=null){
      if (this.review!==r) return;
      this.stopReviewWeb(r);
      this.clearReviewFrame(r);
      Object.assign(r,{key:frame?.key || targetKey(),screenshot:result,imageFrame:frame,
        page:'',region:null,anchor:null,ready:false,error:'',loadError:''});
      if (!r.readOnly) Object.assign(r,{feedback:true,mode:'part'});
    },
    async showReviewFrame(frame,number){
      const r=this.review;
      if (this.reviewLocked || !this.reviewAppFrames.includes(frame) || !await this.returnToReview()) return;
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
    addReviewMark({label,selector='',region=null,location}){
      const r=this.review, target=r.item?.target || '', page=r.page, key=r.key;
      if (selector && r.marks.some(mark=>mark.selector===selector && mark.target===target && mark.page===page)) return;
      if (r.marks.length>=MAX_MARKS){ r.error='每次最多提交 20 处局部标注'; return; }
      const frame=region ? this.currentReviewFrame : null;
      if (region && !frame) return;
      const number=r.nextNumber++;
      const screenshot=selector ? this.captureReviewWeb(key,selector,page).catch(()=> '') : null;
      r.marks.push({label,selector,region,frame,location,target,page,number,note:'',screenshot});
      this.syncReviewMarks();
      if (region) this.focusReviewMark(number);
      else this.$nextTick(()=>this.$refs.reviewMarks?.lastElementChild?.scrollIntoView({block:'nearest'}));
    },
    removeReviewMark(number){
      const r=this.review;
      if (r.busy) return;
      r.error='';
      r.marks=r.marks.filter(mark=>mark.number!==number);
      this.syncReviewMarks();
    },
    startReviewRegion(event){
      const r=this.review;
      if (!r.feedback || r.mode!=='part' || r.busy || event.button!==0) return;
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
      if (r.anchor) r.region=imageRegion(r.anchor,imagePoint(event));
    },
    endReviewRegion(event){
      const r=this.review;
      if (!r.anchor) return;
      this.moveReviewRegion(event);
      const {width,height}=event.currentTarget.getBoundingClientRect();
      const region=r.region;
      Object.assign(r,{anchor:null,region:null});
      if (region.w*width<4 || region.h*height<4 || event.type==='pointercancel') return;
      const location=[region.x,region.y,region.w,region.h].map(v=>Math.round(v*100)+'%').join(',')+'（左上宽高）';
      this.addReviewMark({label:'截图局部',location,region});
    },
    async captureReviewWeb(key,selector='',page=''){
      const result=await call('capture_review_web',key,selector,page);
      return result?.ok ? result.path : '';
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
      // 应用的整体意见不绑定回看中的某一帧，已标注的图按框选顺序各发送一次。
      if (this.reviewNativeApp && (r.trial || this.reviewAppFrames.length)) return '';
      if (attachments.has(this.currentReviewFrame)) return attachments.get(this.currentReviewFrame);
      if (this.reviewWeb && r.ready) return this.captureReviewWeb(r.key,'',r.page);
      if (this.reviewImage && r.ready) return this.reviewImageAttachment();
      return '';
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
        const batch=r.marks.map(async ({note,target,page,location,selector,screenshot,frame,number})=>({
          scope:'part',note,target,page:feedbackPage(target,page),location:frame ? '' : location,selector,number,
          annotated_frame:!!frame,image:frame ? await attachments.get(frame) : await screenshot,
        }));
        if (r.note.trim()){
          const target=r.item?.target || '';
          const comment={scope:'whole',note:r.note,target,page:feedbackPage(target,r.page)};
          batch.unshift(this.reviewWholeImage(attachments).catch(()=> '').then(image=>({...comment,image})));
        }
        const comments=await Promise.all(batch);
        await apiq(reviewUrl(r.task)+'/feedback',{method:'POST',body:{run_id:r.data.run_id,comments}});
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
