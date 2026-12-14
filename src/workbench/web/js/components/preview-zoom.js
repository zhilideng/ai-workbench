import {call} from '../core/native.js';

export default {
  props:{value:Number, nativeKey:String, browser:Boolean, disabled:Boolean},
  emits:['change'],
  data(){ return {pending:false,error:''}; },
  methods:{
    async change(value){
      if (this.pending || this.disabled) return;
      const key=this.nativeKey;
      this.error='';
      if (key){
        this.pending=true;
        try{
          const result=await call('zoom_preview',key,value/100,this.browser);
          if (this.nativeKey!==key) return;
          if (!result?.ok){ this.error=result?.error || '缩放失败'; return; }
        }catch{ this.error='缩放失败'; return; }
        finally{ this.pending=false; }
      }
      this.$emit('change',value);
    },
  },
  template:`<div class="preview-zoom" role="group" aria-label="预览缩放">
    <button type="button" aria-label="缩小" title="缩小" :disabled="disabled || pending || value<=50" @click="change(Math.max(50,value-25))"><ic n="minus" :s="14"></ic></button>
    <button type="button" aria-label="还原缩放" title="还原缩放" :disabled="disabled || pending" @click="change(100)">{{value}}%</button>
    <button type="button" aria-label="放大" title="放大" :disabled="disabled || pending || value>=400" @click="change(Math.min(400,value+25))"><ic n="plus" :s="14"></ic></button>
    <span v-if="error" role="alert">{{error}}</span>
  </div>`,
};
