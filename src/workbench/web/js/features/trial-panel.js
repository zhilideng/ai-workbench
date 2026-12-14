// 独立试用窗口仅挂载意见面板，不启动第二份工作台轮询，也不复制原始截图。
import {call} from '../core/native.js';
import icon from '../components/icon.js';
import review from './review.js';

export function mountTrialPanel(){
  const root=document.querySelector('#app');
  root.replaceChildren(root.querySelector('.result-dialog'));
  const vm=Vue.createApp({
    mixins:[review],
    components:{ic:icon},
    data(){ return {native:true}; },
    methods:{
      trialChanges(){
        const r=this.review;
        return {note:r.note,noteSource:r.noteSource,marks:r.marks.map(({number,note})=>({number,note}))};
      },
      requestReviewCapture(key){
        return call('capture_review_screen',key,this.trialChanges());
      },
      async finish(action,extra={}){
        const r=this.review;
        if (!r || r.opening || r.busy) return;
        r.opening=true;
        try{
          await call('finish_trial',{action,...this.trialChanges(),...extra});
        }catch{
          r.opening=false;
          r.error='无法返回预览，请重试';
        }
      },
      returnToReview(){ return this.finish('preview'); },
      receiveReviewScreenshot(result){ return this.finish('capture',{result}); },
      showReviewFrame(frame,number){ return this.finish('frame',{number}); },
      reselectReviewMark(mark){ return this.finish('reselect',{number:mark.number}); },
      sendReview(){ if (this.canSendReview) return this.finish('send'); },
    },
  }).mount(root);
  window.wb={
    openPanel(state){
      const frames=new Map();
      for (const mark of state.marks){
        if (!mark.frame) continue;
        const {index,source}=mark.frame;
        if (!frames.has(index)) frames.set(index,{source});
        mark.frame=frames.get(index);
      }
      vm.review={...state,feedback:true,mode:'whole',more:false,busy:false,error:''};
      vm.$nextTick(()=>vm.$refs.reviewDialog.showModal());
      return true;
    },
    closePanel(){ if (!vm.reviewLocked) vm.finish('close'); },
    reviewEvent:event=>vm.reviewEvent(event),
  };
  call('panel_ready');
}
