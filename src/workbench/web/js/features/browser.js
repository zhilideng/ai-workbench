// 对话中的网页在独立浏览器里打开，保持会话可见。
import {call, isNative} from '../core/native.js';

const webAddress = value => /^https?:\/\//i.test(value || '');

export default {
  data(){ return {browser:null}; },
  computed:{
    browserBlocked(){
      return !!(this.review || this.pv || this.sourceEditor || this.ssh?.open || this.sideOpen || this.pswOpen);
    },
    browserExternal(){ return webAddress(this.browser?.page) ? this.browser.page : ''; },
  },
  watch:{
    'sel.id'(id){ if (this.browser && this.browser.taskId!==id) this.closeBrowser(false); },
    browserBlocked(){ this.syncBrowserVisibility().catch(()=>{}); },
    attachmentPanel(panel){ if (panel && this.browser) this.closeBrowser(false); },
  },
  methods:{
    openBrowser(task,item,trigger,alternatives=[]){
      const expanded=this.browser?.expanded || false;
      this.closeBrowser(false);
      this.closeAttachmentPreview();
      this.browser={taskId:task.id,trigger,expanded,alternatives:[...alternatives],key:'',item:null,
        title:'',page:'',loading:true,error:'',fallback:false,ready:false,back:false,forward:false,timer:0};
      this.setBrowserItem(this.browser,item);
    },
    setBrowserItem(b,item,fallback=''){
      this.stopBrowserView(b);
      const key=crypto.randomUUID();
      Object.assign(b,{item,key,zoom:100,title:item.label,page:item.target,loading:true,
        error:'',fallback,ready:false,back:false,forward:false});
      this.$nextTick(()=>this.startBrowserView(b,key));
    },
    browserAction(action){
      const next=(this._browserActions || Promise.resolve()).then(action);
      this._browserActions=next.catch(()=>{});
      return next;
    },
    startBrowserView(b,key){
      const stage=this.$refs.browserStage;
      if (this.browser!==b || b.key!==key || !stage) return;
      b.timer=setTimeout(()=>{
        if (this.browser===b && b.key===key && !b.ready) this.failBrowser(b,'网页加载超时');
      },14000);
      const schedule=()=>this.browserAction(async()=>{
        if (this.browser!==b || b.key!==key || !stage.isConnected || b.error) return;
        const {x,y,width,height}=stage.getBoundingClientRect();
        if (!width || !height) return;
        const url=b.item.kind==='web' ? b.item.target : '';
        const path=b.item.kind==='html' ? b.item.target : '';
        try{
          const result=await call('place_browser',key,b.taskId,url,path,[x,y,width,height],!this.browserBlocked);
          if (this.browser===b && b.key===key && !result?.ok) this.failBrowser(b,result?.error || '无法打开网页');
        }catch(error){
          if (this.browser===b && b.key===key) this.failBrowser(b,error.message || '无法打开网页');
        }
      });
      this._browserResize=new ResizeObserver(schedule);
      this._browserResize.observe(stage);
      schedule();
    },
    stopBrowserView(b){
      this._browserResize?.disconnect();
      this._browserResize=null;
      clearTimeout(b.timer);
      const key=b.key;
      if (key) this.browserAction(()=>call('close_browser',key));
    },
    closeBrowser(restoreFocus=true){
      const b=this.browser;
      if (!b) return;
      this.stopBrowserView(b);
      this.browser=null;
      if (restoreFocus) this.$nextTick(()=>b.trigger?.isConnected && b.trigger.focus());
    },
    syncBrowserVisibility(){
      const b=this.browser;
      if (!b || !isNative()) return Promise.resolve();
      const key=b.key;
      return this.browserAction(()=>{
        if (this.browser===b && b.key===key) return call('show_browser',key,!this.browserBlocked && !b.error);
      });
    },
    browserEvent(event){
      const b=this.browser;
      if (!b || event.key!==b.key || b.error) return;
      if (event.type==='loading'){
        b.loading=true;
        clearTimeout(b.timer);
        b.timer=setTimeout(()=>{
          if (this.browser===b && b.key===event.key && b.loading) this.failBrowser(b,'网页加载超时');
        },14000);
        return;
      }
      b.back=event.back;
      b.forward=event.forward;
      if (event.type==='error'){
        this.failBrowser(b,event.error);
        return;
      }
      if (event.type==='ready' || event.type==='location'){
        clearTimeout(b.timer);
        b.loading=false;
        b.ready=true;
        b.page=event.url || b.page;
        b.title=event.title || b.item.label;
      }
    },
    failBrowser(b,error){
      if (b.error) return;
      clearTimeout(b.timer);
      const next=!b.ready && b.alternatives.shift();
      if (next){ this.setBrowserItem(b,next,b.fallback || error); return; }
      b.loading=false;
      b.error=error;
      this.syncBrowserVisibility().catch(()=>{});
    },
    navigateBrowser(action){
      const b=this.browser;
      if (!b) return;
      if (b.error && action==='reload'){ this.setBrowserItem(b,b.item,b.fallback); return; }
      const key=b.key;
      b.error='';
      this.syncBrowserVisibility().catch(()=>{});
      this.browserAction(()=>{
        if (this.browser===b && b.key===key) return call('navigate_browser',key,action);
      }).catch(error=>{ if (this.browser===b && b.key===key) this.failBrowser(b,error.message); });
    },
  },
};
