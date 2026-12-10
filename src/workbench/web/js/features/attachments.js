// 附件：选择、粘贴、拖入、上传
import {upload} from '../core/api.js';
import {call, isNative} from '../core/native.js';
import {isPdfAttachment, readAttachmentText} from '../core/attachment-view.js';

const MAX_ATTACHMENT_SIZE=20*1024*1024;
const PASTE_CHAR_LIMIT=1000;
const PASTE_LINE_LIMIT=12;

export default {
  data(){ return {
      fileOver:'',
  }; },
  computed:{
    canDropReplyFiles(){ return !!this.replyDraft && !this.sel.agent_id && !this.taskOpening && !this.isActive(this.sel); },
  },
  watch:{
    canDropReplyFiles(allowed){ if (!allowed && this.fileOver==='reply') this.fileOver=''; },
  },
  methods:{
    async downloadAttachment(event, attachment){
      if (!isNative()) return;
      event.preventDefault();
      const name=decodeURIComponent(attachment.url.split('/').pop());
      const result=await call('save_attachment',name);
      if (result && !result.ok) alert(result.error);
    },
    attachmentPreview(file){
      return /^image\/(png|jpeg|gif|webp)$/.test(file.type) || /\.(png|jpe?g|gif|webp)$/i.test(file.name)
        ? URL.createObjectURL(file) : '';
    },
    async loadAttachmentSnippet(attachment){
      if (!attachment.file || attachment.preview || isPdfAttachment(attachment)) return;
      try{
        const result=await readAttachmentText(attachment.file,4096);
        attachment.textSnippet=result?.text.trimStart().slice(0,400) || '';
      }catch(_){ /* 读取失败时保留通用文件卡片 */ }
    },
    async addFiles(list, files, pasted=false){
      const draft=list===this.replyDraft?.images ? this.replyDraft : null;
      const queued=[];
      for (const f of [...(files||[])]){
        if (f.size > MAX_ATTACHMENT_SIZE){ alert(`${f.name} 超过 20MB`); continue; }
        list.push({key:Math.random().toString(36).slice(2), name:f.name||'附件', file:f, preview:this.attachmentPreview(f),
          pasted, textSnippet:'', path:'', uploadedAt:0, error:'', uploading:false});
        const attachment=list[list.length-1];
        queued.push(attachment);
        this.loadAttachmentSnippet(attachment);
      }
      if (draft && queued.length) this.saveReplyDraft(draft,true);
      for (const attachment of queued){
        if (list.includes(attachment)) await this.uploadAtt(attachment,draft);
      }
    },
    async uploadAtt(attachment, draft=null){
      if (attachment.uploading) return false;
      const started=Date.now();
      attachment.uploading=true;
      attachment.error='';
      try{
        attachment.path=(await upload(attachment.file,!!draft)).path;
        attachment.uploadedAt=started;
        return true;
      }catch(err){
        attachment.path='';
        attachment.error=err.message || '附件上传失败';
        return false;
      }finally{
        attachment.uploading=false;
        if (draft?.images.includes(attachment)) this.saveReplyDraft(draft);
      }
    },
    removeReplyAtt(i){
      const draft=this.replyDraft;
      this.removeAtt(draft.images,i);
      this.saveReplyDraft(draft,true);
    },
    removeAtt(list, i){
      const attachment=list[i];
      if (this.attachmentPanel?.attachment===attachment) this.closeAttachmentPreview();
      if (attachment.preview){
        if (this.pv?.src===attachment.preview) this.pv=null;
        URL.revokeObjectURL(attachment.preview);
      }
      list.splice(i,1);
    },
    clearAtts(list){ list.forEach(a=>{ if (a.preview) URL.revokeObjectURL(a.preview); }); list.splice(0); },
    onPaste(e, list){
      const data=e.clipboardData;
      const files=[...(data?.files||[])];
      if (!files.length){
        for (const item of data?.items||[]){
          const file=item.kind==='file' && item.getAsFile();
          if (file) files.push(file);
        }
      }
      if (files.length){ e.preventDefault(); return this.addFiles(list, files); }
      const text=data?.getData?.('text/plain') || '';
      if (!text.trim() || (text.length<PASTE_CHAR_LIMIT && text.split(/\r\n?|\n/,PASTE_LINE_LIMIT).length<PASTE_LINE_LIMIT)) return;
      const file=new File([text],'粘贴的文本.txt',{type:'text/plain'});
      if (file.size>MAX_ATTACHMENT_SIZE) return;
      e.preventDefault();
      return this.addFiles(list,[file],true);
    },
    onFileOver(e, which){
      if (![...(e.dataTransfer?.types||[])].includes('Files')) return;
      e.preventDefault(); e.dataTransfer.dropEffect='copy'; this.fileOver=which;
    },
    onFileLeave(e, which){
      if (this.fileOver===which && !e.currentTarget.contains(e.relatedTarget)) this.fileOver='';
    },
    onFileDrop(e, list){
      this.fileOver='';
      if (!e.dataTransfer?.files?.length) return;
      e.preventDefault();
      return this.addFiles(list, e.dataTransfer.files);
    },
  },
};
