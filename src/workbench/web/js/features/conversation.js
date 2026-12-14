// 任务对话：继续对话、编辑已发送的消息
import {api} from '../core/api.js';
import {DRAFT_MAX_AGE, loadDraft, purgeDrafts, writeDraft} from '../core/reply-drafts.js';

export default {
  data(){ return {
      replyDrafts:new Map(), editing:null, showInfo:false,
  }; },
  computed:{
    replyDraft(){ return this.replyDrafts.get(this.sel?.id); },
    replyText:{
      get(){ return this.replyDraft.text; },
      set(text){
        const draft=this.replyDraft;
        draft.text=text;
        this.saveReplyDraft(draft, true);
      },
    },
  },
  watch:{
    replyDraft(){ this.$nextTick(()=>this.grow(this.$refs.replyInput)); },
  },
  mounted(){
    this._draftCleanup=this.cleanReplyDrafts();
  },
  methods:{
    async prepareReplyDraft(id){
      if (this.replyDrafts.has(id)) return;
      await this._draftCleanup;
      const draft={id, text:'', images:[], updatedAt:0, sending:false, storageError:false};
      const saved=await loadDraft(id).catch(()=>{ draft.storageError=true; });
      if (this.replyDrafts.has(id)) return;
      if (saved){
        draft.text=saved.text;
        draft.updatedAt=saved.updatedAt;
        draft.images=saved.images.map(a=>({
          ...a, path:this.freshDraftUpload(a) ? a.path : '', preview:this.attachmentPreview(a.file), textSnippet:'', uploading:false,
        }));
      }
      this.replyDrafts.set(id,draft);
      const restored=this.replyDrafts.get(id);
      for (const a of restored.images){
        this.loadAttachmentSnippet(a);
        if (!a.path && !a.error) this.uploadAtt(a,restored);
      }
    },
    freshDraftUpload(a){
      // 在服务端可能清理旧副本之前，用草稿内的原图重新上传。
      return !!a.path && a.uploadedAt>Date.now()-DRAFT_MAX_AGE+60*1000;
    },
    saveReplyDraft(draft, edited=false){
      if (edited) draft.updatedAt=Date.now();
      const {id,text,updatedAt}=draft;
      const images=draft.images.map(({key,name,file,pasted,path,uploadedAt,error})=>({key,name,file,pasted,path,uploadedAt,error}));
      return writeDraft({id,text,updatedAt,images}).then(
        ()=>{ draft.storageError=false; },
        ()=>{ draft.storageError=true; },
      );
    },
    async forgetReplyDraft(id){
      const draft=this.replyDrafts.get(id);
      if (draft) this.clearAtts(draft.images);
      this.replyDrafts.delete(id);
      await writeDraft({id:'review:'+id,text:'',images:[]}).catch(()=>{});
      return writeDraft({id,text:'',images:[]}).catch(error=>console.warn('移除会话草稿失败',error));
    },
    cleanReplyDrafts(){
      return purgeDrafts(Date.now()-DRAFT_MAX_AGE).catch(error=>console.warn('清理过期草稿失败',error));
    },
    async run(){
      if (this.taskOpening || !this.sel || this.isActive(this.sel) || this.sel.agent_id) return;
      const draft=this.replyDraft;
      if (draft.sending) return;
      if (draft.images.some(a=>a.error)) return alert('请重试或移除上传失败的附件');
      if (draft.images.some(a=>!a.path || a.uploading)) return alert('附件还在上传，请稍候');
      const request=this.taskRequest;
      const taskId=this.sel.id;
      const text=draft.text;
      const attachments=[...draft.images];
      const message=text.trim() || (attachments.length ? '请查看附件。' : null);
      const options=this.runOpts();
      draft.sending=true;
      try{
        const stale=attachments.filter(a=>!this.freshDraftUpload(a));
        if (stale.length && !(await Promise.all(stale.map(a=>this.uploadAtt(a,draft)))).every(Boolean)) return;
        const images=attachments.map(a=>a.path);
        await api(`/api/tasks/${taskId}/run`,{method:'POST', body:{message, images, ...options}});
        // 请求返回时可能已离开该会话，或者在原草稿中添加了新内容。
        if (draft.text===text) draft.text='';
        for (let i=draft.images.length-1;i>=0;i--){
          if (attachments.includes(draft.images[i])) this.removeAtt(draft.images, i);
        }
        await this.saveReplyDraft(draft);
        if (this.replyDraft===draft) this.$nextTick(()=>this.grow(this.$refs.replyInput));
        this.refreshTasks();
        if (request===this.taskRequest) await this.openTask(taskId);
      }finally{
        draft.sending=false;
      }
    },
    startEdit(run, text){
      if (run && this.isActive(this.sel)) return;
      this.editing={run, text, busy:false};
      this.$nextTick(()=>{ let el=this.$refs.editInput; el=Array.isArray(el)?el[0]:el; if(el){ this.grow(el); el.focus(); el.setSelectionRange(el.value.length, el.value.length); } });
    },
    async saveEdit(){
      const ed=this.editing; if (this.taskOpening || !ed || !ed.text.trim() || ed.busy) return;
      const request=this.taskRequest;
      if (ed.run===0){
        await this.patch({description:ed.text, title:ed.text.split('\n').find(l=>l.trim())?.trim().slice(0,60)||this.sel.title});
        if (request===this.taskRequest) this.editing=null;
        return;
      }
      ed.busy=true;
      try{
        await api(`/api/tasks/${this.sel.id}/run`,{method:'POST', body:{message:ed.text, edit_run_id:ed.run, ...this.runOpts()}});
        this.refreshTasks();
        if (request!==this.taskRequest) return;
        this.editing=null;
        await this.openTask(this.sel.id);
      }catch(e){ ed.busy=false; }
    },
    runOpts(){ const s=this.sel; return {engine:s.engine, model:s.model||'', effort:s.effort||'', permission_mode:s.permission_mode}; },
  },
};
