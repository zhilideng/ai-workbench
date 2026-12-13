const logos = {
  claude: {file:'claude.svg', label:'Claude Code'},
  codex: {file:'openai.svg', label:'Codex'},
};

export default {
  props:{engine:String, size:{type:Number,default:15}},
  computed:{
    logo(){ return logos[this.engine]; },
  },
  template:`<img v-if="logo" class="cli-icon" :data-engine="engine"
    :src="'vendor/cli-icons/'+logo.file" :alt="logo.label"
    :width="size" :height="size" draggable="false">`,
};
