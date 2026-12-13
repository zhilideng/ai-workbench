// 侧边栏：项目列表与跨项目会话搜索
const INITIAL_PROJECTS = 3;
const COMPACT_TASKS = 5;
const RECENT_CONVERSATIONS = 8;
const PROJECTS_KEY = 'wb.sidebarProjects';
const STATUS_ORDER = ['todo','running','review','failed','unreported','cancelled','done'];

function readStringList(key){
  try{
    const names=JSON.parse(localStorage.getItem(key));
    if (Array.isArray(names)) return [...new Set(names.filter(name=>typeof name==='string' && name))];
  }catch(e){}
  return null;
}

export default {
  data(){ return {
    sideOpen:false, pswOpen:false, sideShowAll:new Set(), sideExpanded:new Map(),
    sideChildrenOpen:{}, savedSideProjects:readStringList(PROJECTS_KEY),
    conversationSearchOpen:false, conversationQuery:'',
  }; },
  computed:{
    sideProjectNames(){
      const known=new Set(this.projects.map(p=>p.name));
      if (this.savedSideProjects!==null) return this.savedSideProjects.filter(name=>known.has(name));
      const recentTasks=[...this.tasks].sort((a,b)=>b.updated_at-a.updated_at);
      const recent=readStringList('wb.recentProjects') || [];
      const ordered=new Set([this.cur, ...recent, ...recentTasks.map(t=>t.project)]);
      return [...ordered].filter(name=>known.has(name)).slice(0, INITIAL_PROJECTS);
    },
    conversationSearchResults(){
      const query=this.conversationQuery.trim().toLowerCase();
      const matches=query ? this.tasks.filter(t=>
        [t.title,t.description,t.project,String(t.id)].some(value=>value?.toLowerCase().includes(query))) : [...this.tasks];
      matches.sort((a,b)=>b.updated_at-a.updated_at || b.id-a.id);
      return query ? matches : matches.slice(0,RECENT_CONVERSATIONS);
    },
    sideProjects(){
      const projects=new Map(this.sideProjectNames.map(name=>[name,[]]));
      for (const t of this.tasks){
        const tasks=projects.get(t.project);
        if (!tasks) continue;
        if (t.parent_task_id && this.tasksById.has(t.parent_task_id)) continue;
        const children=this.agentChildren.get(t.id) || [];
        const active=this.isActive(t) || (t.status!=='done' && children.some(this.isActive));
        const sideStatus=active ? 'running' : t.status;
        const completed=children.filter(child=>['review','done'].includes(this.displayTaskStatus(child))).length;
        const childrenOpen=this.sideChildrenOpen[t.id] ?? children.some(child=>child.id===this.sel?.id);
        tasks.push({...t, sideStatus, children, completed, total:children.length, childrenOpen});
      }
      const current=this.sideProjectNames.includes(this.cur) ? this.cur : this.sideProjectNames[0];
      return [...projects].map(([name, tasks])=>{
        // 先按完整列表的显示顺序排列，收起时只截掉末尾。
        tasks.sort((a,b)=>STATUS_ORDER.indexOf(a.sideStatus)-STATUS_ORDER.indexOf(b.sideStatus)
          || b.updated_at-a.updated_at || b.id-a.id);
        const overflow=tasks.length>COMPACT_TASKS;
        const showAll=overflow && this.sideShowAll.has(name);
        if (overflow && !showAll) tasks.length=COMPACT_TASKS;
        const groups=[];
        for (const key of STATUS_ORDER){
          const items=tasks.filter(t=>t.sideStatus===key);
          if (items.length) groups.push({key,items});
        }
        return {name, groups, overflow, showAll, open:this.sideExpanded.get(name) ?? name===current};
      });
    },
  },
  watch:{
    projects(){
      if (this.savedSideProjects===null && this.sideProjectNames.length) this.saveSideProjects(this.sideProjectNames);
    },
    cur(name){
      if (!name) return;
      this.sideExpanded.set(name, true);
      if (this.savedSideProjects===null && this.sideProjectNames.length) this.saveSideProjects(this.sideProjectNames);
    },
  },
  methods:{
    async openConversationSearch(){
      if (this.sourceEditor || this.review) return;
      if (!this.conversationSearchOpen){
        this.pswOpen=false;
        this.sourcesOpen=false;
        this.conversationSearchOpen=true;
        await this.$nextTick();
        const dialog=this.$refs.conversationSearchDialog;
        if (dialog && !dialog.open) dialog.showModal();
      }
      this.$refs.conversationSearchInput?.focus();
    },
    closeConversationSearch(){
      this.$refs.conversationSearchDialog?.close();
      this.conversationSearchOpen=false;
      this.conversationQuery='';
    },
    focusConversationResult(index){
      if (index<0) this.$refs.conversationSearchInput?.focus();
      else this.$refs.conversationResults?.children[index]?.focus();
    },
    openConversationSearchResult(task){
      if (!task) return;
      this.closeConversationSearch();
      return this.openTask(task.id,{selectProject:true});
    },
    saveSideProjects(names){
      this.savedSideProjects=names;
      try{ localStorage.setItem(PROJECTS_KEY,JSON.stringify(names)); }catch(e){}
    },
    setSideProject(name, show){
      const names=new Set(this.sideProjectNames);
      if (show) names.add(name);
      else names.delete(name);
      this.saveSideProjects([...names]);
    },
    toggleSideProject(project){
      this.sideExpanded.set(project.name, !project.open);
    },
    toggleSideTasks(project){
      if (project.showAll) this.sideShowAll.delete(project.name);
      else this.sideShowAll.add(project.name);
    },
    openSideProject(project){
      if (project.name===this.cur && project.open) return this.toggleSideProject(project);
      // 启动时当前项目默认展开，切换前记住该状态，避免原项目跟着收起。
      if (this.cur && !this.sideExpanded.has(this.cur)) this.sideExpanded.set(this.cur,true);
      this.sideExpanded.set(project.name,true);
      this.pick(project.name);
    },
  },
};
