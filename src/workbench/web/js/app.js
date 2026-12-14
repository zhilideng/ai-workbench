// 应用入口：把各功能模块（features/*，Vue mixin）组合成一个应用，注册组件，启动轮询。
// 新增功能：在 features/ 下加一个 mixin 并放进 FEATURES；新增组件：在 components/ 下加一个并放进 COMPONENTS。
import {api, apiq} from './core/api.js';
import {call, isNative, nativeReady} from './core/native.js';
import {setProjectsRoot} from './core/paths.js';

import attachments from './features/attachments.js';
import board from './features/board.js';
import browser from './features/browser.js';
import composer from './features/composer.js';
import conversation from './features/conversation.js';
import format from './features/format.js';
import logs from './features/logs.js';
import models from './features/models.js';
import preview from './features/preview.js';
import projects from './features/projects.js';
import quota from './features/quota.js';
import review from './features/review.js';
import {mountTrialPanel} from './features/trial-panel.js';
import sidebar from './features/sidebar.js';
import ssh from './features/ssh.js';
import tasks from './features/tasks.js';

import agentSessions from './components/agent-sessions.js';
import attachmentStrip from './components/attachment-strip.js';
import cliIcon from './components/cli-icon.js';
import icon from './components/icon.js';
import modelPicker from './components/model-picker.js';
import runActivity from './components/run-activity.js';
import statusGlyph from './components/status-glyph.js';

const FEATURES = [format, models, projects, tasks, sidebar, board, composer, conversation, logs, attachments, preview, ssh, quota, review, browser];
const COMPONENTS = {ic: icon, sg: statusGlyph, 'cli-icon': cliIcon, 'agent-sessions': agentSessions, 'attachment-strip': attachmentStrip, 'model-picker': modelPicker, 'run-activity': runActivity};

const app = Vue.createApp({
  mixins: FEATURES,
  data(){ return {timer:null, native:false}; },
  watch:{
    'cfg.projects_root'(v){ setProjectsRoot(v); },
  },
  methods:{
    async loadAll(){
      [this.cfg, this.projects] = await Promise.all([api('/api/config'), api('/api/projects'), this.refreshTasks()]);
    },
    // 选择项目根目录（其下每个子目录是一个项目）：原生文件夹对话框；浏览器调试时退化为输入框
    async chooseProjectsRoot(){
      if (this.sourceEditor || this.review) return;
      if (this.cfg.projects_root_locked) return alert('项目目录由环境变量 WB_PROJECTS_ROOT 指定，不能在应用内修改。');
      const path = isNative() ? await call('choose_directory', '选择项目目录')
                              : prompt('项目目录（其下每个子目录是一个项目）', this.cfg.projects_root || '');
      if (!path) return;
      this.cfg = await api('/api/settings', {method:'PUT', body:{projects_root:path}});
      this.cur = '';
      this.projects = await api('/api/projects');
    },
    // 成果链接与对话末尾的成果卡片走同一个打开入口。
    async openChatLink(e){
      const a = e.target.closest?.('.ai-text a[href]');
      if (!a || !this.sel || e.defaultPrevented || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const runId=a.closest('[data-output-run]')?.dataset.outputRun;
      const item=this.runArtifacts[runId]?.artifacts.find(item=>item.target===a.getAttribute('data-wb-artifact'));
      if (item){
        e.preventDefault();
        await this.openRunArtifact(runId,item,a);
        return;
      }
      if (!isNative()) return;
      const path=a.getAttribute('data-wb-file') || '';
      const url=a.getAttribute('href') || '';
      if (/\.html?$/i.test(path) || /^https?:\/\//i.test(url)){
        e.preventDefault();
        const item=path ? {kind:'html',target:path,label:path.split('/').pop()}
          : {kind:'web',target:url,label:a.textContent.trim() || url};
        this.openBrowser(this.sel,item,a);
        return;
      }
      if (!path) return;
      e.preventDefault();
      const r = await call('open_task_file', this.sel.id, path);
      if (r && !r.ok) alert(r.error);
    },
    async tick(){
      try{
        await this.refreshTasks();
        // Codex 任务跑完后刷新一次额度
        const nowActive=new Set(this.tasks.filter(t=>t.engine==='codex'&&this.isActive(t)).map(t=>t.id));
        if ([...this.activeCodex].some(id=>!nowActive.has(id))) this.loadQuota(true);
        this.activeCodex=nowActive;
        // 远程 Claude 任务跑完后刷新服务器额度
        const nowRemote=new Set(this.tasks.filter(t=>t.ssh_id && t.engine!=='codex' && this.isActive(t)).map(t=>t.id));
        if ([...this.activeRemoteClaude].some(id=>!nowRemote.has(id))) this.fetchClaudeRemote(true);
        this.activeRemoteClaude=nowRemote;
        if (this.sel && !this.taskOpening){
          const t=this.tasks.find(x=>x.id===this.sel.id);
          if (!t){ this.closeTask(); return; }
          const changed = t.status!==this.sel.status || t.session_id!==this.sel.session_id;
          if (changed || this.isActive(t)){
            const request=this.taskRequest;
            const fresh = await apiq('/api/tasks/'+t.id);
            if (request===this.taskRequest){ this.sel=fresh; await this.pullLogs(false); }
          }
        }
      }catch(e){}
    },
  },
  async mounted(){
    await this.loadAll();
    if (this.cur && !this.curProject) this.cur='';
    this.loadSshConnections();
    this.$refs.promptInput && this.$refs.promptInput.focus();
    this.timer = setInterval(this.tick, 1500);
    setInterval(this.pollLive, 250);
    this.loadQuota(false);
    setInterval(()=>this.loadQuota(false), 5*60*1000);
    setInterval(async()=>{ try{ this.projects = await apiq('/api/projects'); }catch(e){} }, 30000);
    setInterval(()=>{ if (!document.hidden) this.loadSshConnections(); }, 15000);
    nativeReady().then(v=>{
      this.native=v;
      if (v) this.resumeTrialAfterPermission().catch(()=>{});
    });
    // 窗口重新获得焦点：补一次预热（常驻进程 / 预建会话空闲 15 分钟会关闭；已准备好时后端什么也不做）
    window.addEventListener('focus', ()=>this.prewarmDraft());
    document.addEventListener('visibilitychange', ()=>{ if (!document.hidden) this.prewarmDraft(); });
    document.addEventListener('click', this.openChatLink);
    // 阻止接收区之外的文件拖放触发页面跳转
    ['dragover','drop'].forEach(t=>window.addEventListener(t, e=>{
      if (e.defaultPrevented || ![...(e.dataTransfer?.types||[])].includes('Files')) return;
      e.preventDefault();
      e.dataTransfer.dropEffect='none';
      this.fileOver='';
    }));
    document.addEventListener('mousedown', e=>{
      if (this.pswOpen && this.$refs.psw && !this.$refs.psw.contains(e.target)) this.pswOpen=false;
      if (this.sourcesOpen && !this.$refs.sourceMenu?.contains(e.target)) this.sourcesOpen=false;
    });
    window.addEventListener('popstate', this.clearTaskSelection);
    document.addEventListener('keydown', e=>{
      const mod = e.metaKey || e.ctrlKey;
      if (this.sourceEditor || this.review) return;
      if (mod && e.key.toLowerCase()==='f'){ e.preventDefault(); this.openConversationSearch(); return; }
      if (this.conversationSearchOpen) return;
      if (mod && e.key.toLowerCase()==='n'){ e.preventDefault(); this.newTask(); }
      else if (mod && e.key.toLowerCase()==='k'){ e.preventDefault(); this.switchProject(); }
      else if (e.key==='Escape' && this.pswOpen) this.pswOpen=false;
      else if (e.key==='Escape' && this.sourcesOpen) this.sourcesOpen=false;
      else if (e.key==='Escape' && this.sideOpen) this.sideOpen=false;
      else if (e.key==='Escape' && this.pv) this.pv=null;
      else if (e.key==='Escape' && this.attachmentPanel) this.closeAttachmentPreview();
      else if (e.key==='Escape' && this.ssh.open){ if (this.ssh.confirmDel||this.ssh.confirmDisc){ this.ssh.confirmDel=this.ssh.confirmDisc=null; } else if (this.ssh.form && this.ssh.list.length) this.cancelSshForm(); else this.closeSsh(); }
      else if (this.pv && (e.key==='+'||e.key==='=')) this.pvZoom(1.25);
      else if (this.pv && e.key==='-') this.pvZoom(1/1.25);
      else if (this.pv && e.key==='0') this.pvReset();
      else if (this.pv && e.key==='1') this.pvActual();
      else if (e.key==='Escape' && this.editing) this.editing=null;
      else if (e.key==='Escape' && this.browser) this.closeBrowser();
      else if (e.key==='Escape' && (this.sel || this.taskOpening)) this.closeTask();
    });
  },
});
for (const [name, c] of Object.entries(COMPONENTS)) app.component(name, c);
if (location.search==='?trial-panel') mountTrialPanel();
else mountWorkbench();

function mountWorkbench(){
  const vm = app.mount('#app');

  // 给原生菜单和通知调用（desktop/main.py）
  window.wb = {
    openTask: id => vm.openTask(id),
    newTask: () => vm.newTask(),
    switchProject: () => vm.switchProject(),
    chooseProjectsRoot: () => vm.chooseProjectsRoot(),
    reviewEvent: event => vm.reviewEvent(event),
    browserEvent: event => vm.browserEvent(event),
  };
}
