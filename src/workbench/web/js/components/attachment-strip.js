import {attachmentUrl, isPdfAttachment} from '../core/attachment-view.js';

export default {
  props:{attachments:Array},
  emits:['preview','remove','retry'],
  data(){ return {unavailableThumbnails:new Set()}; },
  computed:{
    cards(){
      return this.attachments.map(attachment=>{
        const pdf=!attachment.preview && isPdfAttachment(attachment);
        const url=pdf ? attachmentUrl(attachment) : '';
        const thumbnail=attachment.preview || (url && `${url}/preview/1?size=360`);
        const text=attachment.textSnippet || '';
        const summary=attachment.pasted ? text.replace(/\s+/g,' ') : text;
        return {attachment, pdf, text:summary, media:!attachment.pasted && (pdf || !!attachment.preview || !!text),
          thumbnail:this.unavailableThumbnails.has(thumbnail) ? '' : thumbnail};
      });
    },
  },
  methods:{
    scrollAttachments(event){
      if (!event.cancelable || event.ctrlKey || event.deltaX || !event.deltaY) return;
      const strip=event.currentTarget;
      const unit=event.deltaMode===1 ? 16 : event.deltaMode===2 ? strip.clientWidth : 1;
      const next=Math.max(0,Math.min(strip.scrollWidth-strip.clientWidth,strip.scrollLeft+event.deltaY*unit));
      if (next===strip.scrollLeft) return;
      event.preventDefault();
      strip.scrollLeft=next;
    },
  },
  template:`
    <div class="atts" v-if="cards.length" role="group" aria-label="附件" @wheel="scrollAttachments">
      <div class="att" v-for="({attachment:a,pdf,text,media,thumbnail},i) in cards" :key="a.key"
        :class="{busy:!a.path && !a.error, failed:!!a.error, 'att-media':media, 'att-paste':a.pasted}">
        <button type="button" class="att-open" @click="$emit('preview',a)"
          :aria-label="a.pasted ? '预览粘贴的文本' : (a.preview ? '预览图片 ' : '预览附件 ')+a.name" :title="a.name">
          <template v-if="a.pasted">
            <span class="att-paste-icon"><ic n="list" :s="17"></ic></span>
            <span class="att-paste-body">
              <span class="att-paste-summary ell">{{ text }}</span>
              <span class="att-paste-label">粘贴的文本</span>
            </span>
          </template>
          <template v-else>
            <span v-if="media" class="att-thumb" :class="{'att-pdf':pdf}">
              <img v-if="thumbnail" :key="thumbnail" :src="thumbnail" alt="" decoding="async" @error="unavailableThumbnails.add(thumbnail)">
              <span v-else-if="text" class="att-text-sheet" aria-hidden="true">{{ text }}</span>
              <ic v-else n="file" :s="25"></ic>
            </span>
            <span class="att-name"><ic v-if="!a.preview" n="file" :s="14"></ic><span class="ell">{{ a.name }}</span></span>
          </template>
        </button>
        <button type="button" class="att-x" @click="$emit('remove',i)" :aria-label="'移除附件 '+a.name"><ic n="x" :s="10" :w="2.6"></ic></button>
        <button v-if="a.error" type="button" class="att-retry" @click="$emit('retry',a)"
          :aria-label="'重试上传 '+a.name" :title="'上传失败 · '+a.error"><ic n="retry" :s="10"></ic>重试</button>
      </div>
    </div>`,
};
