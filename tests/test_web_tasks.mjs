import assert from 'node:assert/strict';
import {test} from 'node:test';
import attachmentStrip from '../src/workbench/web/js/components/attachment-strip.js';
import attachments from '../src/workbench/web/js/features/attachments.js';
import board from '../src/workbench/web/js/features/board.js';
import conversation from '../src/workbench/web/js/features/conversation.js';
import {readAttachmentText} from '../src/workbench/web/js/core/attachment-view.js';
import {DRAFT_MAX_AGE} from '../src/workbench/web/js/core/reply-drafts.js';
import preview from '../src/workbench/web/js/features/preview.js';
import projects from '../src/workbench/web/js/features/projects.js';
import sidebar from '../src/workbench/web/js/features/sidebar.js';
import taskFeature from '../src/workbench/web/js/features/tasks.js';

function setup(t){
  const pending=new Map();
  const history={pushState:t.mock.fn()};
  t.mock.method(globalThis, 'fetch', url=>new Promise(resolve=>{
    pending.set(url, (body,ok=true)=>resolve({ok, json:async()=>body}));
  }));
  globalThis.history=history;
  t.after(()=>{ delete globalThis.history; });
  const vm={
    ...taskFeature.data(), ...taskFeature.methods,
    ...conversation.data(), ...conversation.methods, ...attachments.methods,
    get replyDraft(){ return conversation.computed.replyDraft.call(this); },
    $refs:{}, prewarmSel(){}, async pullLogs(){}, $nextTick(){},
  };
  async function open(id){
    const opening=vm.openTask(id);
    pending.get('/api/tasks/'+id)({id});
    await opening;
  }
  return {vm, pending, history, open};
}

test('会话请求倒序返回时保留最后一次点击', async t=>{
  const {vm, pending, history}=setup(t);
  const first=vm.openTask(1), last=vm.openTask(2);
  pending.get('/api/tasks/2')({id:2});
  await last;
  pending.get('/api/tasks/1')({id:1});
  await first;
  assert.equal(vm.sel.id, 2);
  assert.equal(history.pushState.mock.callCount(), 1);
});

test('退出会话后忽略还未返回的请求', async t=>{
  const {vm, pending, history}=setup(t);
  const opening=vm.openTask(1);
  vm.closeTask();
  pending.get('/api/tasks/1')({id:1});
  await opening;
  assert.equal(vm.sel, null);
  assert.equal(vm.taskOpening, false);
  assert.equal(history.pushState.mock.callCount(), 0);
});

test('从侧栏打开其他项目的会话时同步项目，过时的请求不改变项目', async t=>{
  const {vm, pending}=setup(t);
  Object.assign(vm,{cur:'甲',projects:[{name:'甲'},{name:'乙'},{name:'丙'}]});
  const first=vm.openTask(1,{selectProject:true});
  const last=vm.openTask(2,{selectProject:true});
  pending.get('/api/tasks/2')({id:2,project:'乙'});
  await last;
  pending.get('/api/tasks/1')({id:1,project:'丙'});
  await first;
  assert.equal(vm.cur,'乙');
  assert.equal(vm.sel.id,2);
});

test('从全部项目新建会话会打开项目选择，选中后聚焦输入框', t=>{
  const focusSearch=t.mock.fn();
  const focusComposer=t.mock.fn();
  const vm={
    ...projects.methods, newTask:taskFeature.methods.newTask,
    cur:'', sel:null, projects:[{name:'示例'}],
    $refs:{projSearch:{focus:focusSearch},promptInput:{focus:focusComposer}},
    $nextTick(callback){ callback(); }, closeTask(){},
  };
  vm.newTask();
  assert.equal(vm.chooseForNewTask,true);
  assert.equal(vm.pswOpen,true);
  assert.equal(focusSearch.mock.callCount(),1);
  vm.pick('示例');
  assert.equal(vm.cur,'示例');
  assert.equal(vm.pswOpen,false);
  assert.equal(focusComposer.mock.callCount(),1);
});

test('在来自全部项目的会话中开启新会话时沿用当前会话的项目', t=>{
  const pick=t.mock.fn();
  const switchProject=t.mock.fn();
  taskFeature.methods.newTask.call({sel:{project:'示例'},projects:[{name:'示例'}],pick,switchProject});
  assert.deepEqual(pick.mock.calls[0].arguments,['示例',{focusComposer:true}]);
  assert.equal(switchProject.mock.callCount(),0);
});

test('项目行的新建会话使用该项目', t=>{
  const pick=t.mock.fn();
  taskFeature.methods.newTask.call({sel:{project:'甲'},curProject:{name:'乙'},projects:[{name:'甲'},{name:'乙'},{name:'丙'}],pick},'丙');
  assert.deepEqual(pick.mock.calls[0].arguments,['丙',{focusComposer:true}]);
});

test('切换会话和返回看板后，各自保留回复文字与图片', async t=>{
  const {vm, open}=setup(t);
  await open(1);
  vm.replyDraft.text='第一行\n第二行';
  const attachment={key:'a', path:'/uploads/a.png', preview:'blob:preview-a'};
  vm.replyDraft.images.push(attachment);

  await open(2);
  assert.equal(vm.replyDraft.text, '');
  assert.deepEqual(vm.replyDraft.images, []);
  vm.replyDraft.text='另一条草稿';
  vm.closeTask();
  await open(1);
  assert.equal(vm.replyDraft.text, '第一行\n第二行');
  assert.deepEqual(vm.replyDraft.images, [attachment]);
  await open(2);
  assert.equal(vm.replyDraft.text, '另一条草稿');
});

test('切换会话期间完成上传的图片仍属于原草稿', async t=>{
  const {vm, pending, open}=setup(t);
  await open(1);
  const list=vm.replyDraft.images;
  t.after(()=>vm.clearAtts(list));
  const uploading=vm.addFiles(list, [new File(['image'], 'draft.png', {type:'image/png'})]);
  assert.equal(list[0].path, '');

  await open(2);
  pending.get('/api/uploads?name=draft.png&draft=true')({path:'/uploads/draft.png'});
  await uploading;
  assert.deepEqual(vm.replyDraft.images, []);
  await open(1);
  assert.equal(vm.replyDraft.images[0].path, '/uploads/draft.png');
});

test('输入框接受粘贴及拖入的普通文件，保留常规文字粘贴', async t=>{
  const {vm, pending, open}=setup(t);
  await open(1);
  const list=vm.replyDraft.images;
  const prevented=t.mock.fn();
  const pdf=new File(['%PDF-1.4'], 'network.pdf', {type:'application/pdf'});
  const paste=vm.onPaste({clipboardData:{files:[pdf]},preventDefault:prevented},list);
  pending.get('/api/uploads?name=network.pdf&draft=true')({path:'/uploads/network.pdf'});
  await paste;
  assert.equal(list[0].name, 'network.pdf');
  assert.equal(list[0].preview, '');

  const text=new File(['notes'], 'notes.txt');
  const drop=vm.onFileDrop({dataTransfer:{files:[text]},preventDefault:prevented},list);
  pending.get('/api/uploads?name=notes.txt&draft=true')({path:'/uploads/notes.txt'});
  await drop;
  vm.onPaste({clipboardData:{files:[],items:[{kind:'string',type:'text/plain'}]},preventDefault:prevented},list);
  assert.equal(prevented.mock.callCount(), 2);
  assert.deepEqual(list.map(a=>a.path), ['/uploads/network.pdf','/uploads/notes.txt']);
});

test('长文本粘贴保留原文作为附件，短文本继续使用系统粘贴', async t=>{
  const {vm, pending, open}=setup(t);
  await open(1);
  vm.replyDraft.text='查看下面的资料';
  const list=vm.replyDraft.images;
  const preventDefault=t.mock.fn();
  const paste=text=>vm.onPaste({clipboardData:{getData:()=>text},preventDefault},list);
  const request='/api/uploads?'+new URLSearchParams({name:'粘贴的文本.txt', draft:'true'});
  const multiline=Array.from({length:12},(_,i)=>'  第 '+i+' 行').join('\r\n');

  assert.equal(paste('简短说明'),undefined);
  assert.equal(paste('短'.repeat(999)),undefined);
  for (const raw of [multiline,'长'.repeat(1000)]){
    const uploading=paste(raw);
    const added=list.at(-1);
    pending.get(request)({path:'/uploads/pasted-'+list.length+'.txt'});
    await uploading;
    assert.equal(added.pasted,true);
    assert.equal(await added.file.text(),raw);
  }
  assert.equal(preventDefault.mock.callCount(),2);
  assert.equal(vm.replyDraft.text,'查看下面的资料');
});

test('常见编码的文本文件可读取，二进制内容保留通用文件卡片', async ()=>{
  const utf16=new Uint8Array([255,254,65,0,13,0,10,0,66,0]);
  assert.deepEqual(await readAttachmentText(new Blob([utf16]),4096),{text:'A\r\nB',truncated:false});
  assert.deepEqual(await readAttachmentText(new Blob(['README 文档']),4096),{text:'README 文档',truncated:false});
  assert.equal(await readAttachmentText(new Blob([new Uint8Array([65,0,66])]),4096),null);
});

test('文件在会话区内移动时保留拖放提示，移出后清除', t=>{
  const vm={...attachments.data(),...attachments.methods};
  const preventDefault=t.mock.fn();
  vm.onFileOver({dataTransfer:{types:['text/plain']},preventDefault},'reply');
  assert.equal(vm.fileOver,'');
  assert.equal(preventDefault.mock.callCount(),0);

  const dataTransfer={types:['Files']};
  vm.onFileOver({dataTransfer,preventDefault},'reply');
  assert.equal(vm.fileOver,'reply');
  assert.equal(dataTransfer.dropEffect,'copy');
  assert.equal(preventDefault.mock.callCount(),1);

  const input={};
  const currentTarget={contains:node=>node===input};
  vm.onFileLeave({currentTarget,relatedTarget:input},'reply');
  assert.equal(vm.fileOver,'reply');
  vm.onFileLeave({currentTarget,relatedTarget:null},'reply');
  assert.equal(vm.fileOver,'');
});

test('侧边栏预览草稿文本，并按顺序展示不同尺寸的 PDF 页面', async t=>{
  const vm={...preview.data(),...preview.methods};
  const raw='<script>这行是文本</script>';
  await vm.openAttachmentPreview({name:'notes.txt',file:new File([raw],'notes.txt')});
  assert.equal(vm.attachmentPanel.kind, 'text');
  assert.equal(vm.attachmentPanel.text, raw);
  vm.closeAttachmentPreview();
  assert.equal(vm.attachmentPanel,null);

  const origin='/api/uploads/draft.pdf';
  const request=t.mock.method(globalThis,'fetch',async()=>({ok:true,json:async()=>({pages:2,page_sizes:[[400,600],[800,600]]})}));
  await vm.openAttachmentPreview({name:'draft.pdf',url:origin});
  assert.equal(request.mock.calls[0].arguments[0], origin+'/preview');
  assert.deepEqual(vm.attachmentPanel.pages,[
    {ratio:'400 / 600',src:origin+'/preview/1'},
    {ratio:'800 / 600',src:origin+'/preview/2'},
  ]);
});

test('点击图片缩略图直接打开大图', async ()=>{
  const vm={...preview.data(),...preview.methods,$nextTick(){}};
  await vm.openAttachmentPreview({name:'截图.png',preview:'blob:photo'});
  assert.equal(vm.attachmentPanel,null);
  assert.equal(vm.pv.src,'blob:photo');
  assert.equal(vm.pv.name,'截图.png');
  assert.equal(vm.pv.kind,'image');
});

test('放大 PDF 页面时保留文件预览标识与页码', ()=>{
  const vm={...preview.data(),...preview.methods,$nextTick(){}};
  vm.previewImage('/api/uploads/doc.pdf/preview/2','文档.pdf · 第 2 页',{kind:'pdf'});
  assert.equal(vm.pv.kind,'pdf');
  assert.equal(vm.pv.name,'文档.pdf · 第 2 页');
});

test('输入框直接显示已上传 PDF 首页和图片的缩略图', ()=>{
  const pdf={name:'测试 文档.pdf',path:''};
  const image={name:'照片.png',preview:'blob:photo'};
  const other={name:'notes.txt',path:'/uploads/notes.txt'};
  const vm={...attachmentStrip.data(),attachments:[pdf,image,other]};
  const cards=()=>attachmentStrip.computed.cards.call(vm);

  assert.deepEqual(cards().map(c=>[c.media,c.thumbnail]), [[true,''],[true,'blob:photo'],[false,'']]);
  pdf.path='/uploads/测试 文档.pdf';
  const url='/api/uploads/'+encodeURIComponent('测试 文档.pdf')+'/preview/1?size=360';
  assert.equal(cards()[0].thumbnail,url);
  vm.unavailableThumbnails.add(url);
  assert.equal(cards()[0].thumbnail,'');
});

test('鼠标滚轮横向浏览附件，保留触控板横滑与滚动边界', t=>{
  const strip={scrollLeft:0,scrollWidth:650,clientWidth:240};
  const preventDefault=t.mock.fn();
  const scroll=(deltaX,deltaY,deltaMode=0)=>attachmentStrip.methods.scrollAttachments({
    cancelable:true,deltaX,deltaY,deltaMode,currentTarget:strip,preventDefault,
  });

  scroll(12,20);
  scroll(0,-12);
  assert.equal(strip.scrollLeft,0);
  assert.equal(preventDefault.mock.callCount(),0);

  scroll(0,3,1);
  assert.equal(strip.scrollLeft,48);
  scroll(0,500);
  scroll(0,20);
  assert.equal(strip.scrollLeft,410);
  assert.equal(preventDefault.mock.callCount(),2);

  scroll(0,-24);
  assert.equal(strip.scrollLeft,386);
});

test('发送请求成功后只清空原会话已发送的草稿', async t=>{
  const {vm, pending, open}=setup(t);
  await open(1);
  vm.replyDraft.text='已经提交';
  vm.replyDraft.images.push({path:'/uploads/a.png', preview:'blob:preview-a', uploadedAt:Date.now()});
  const sending=vm.run();
  await open(2);
  vm.replyDraft.text='还在编辑';

  pending.get('/api/tasks/1/run')({run_id:1});
  await sending;
  assert.equal(vm.sel.id, 2);
  assert.equal(vm.replyDraft.text, '还在编辑');
  await open(1);
  assert.equal(vm.replyDraft.text, '');
  assert.deepEqual(vm.replyDraft.images, []);
});

test('发送失败后保留草稿供重试', async t=>{
  const {vm, pending, open}=setup(t);
  globalThis.alert=t.mock.fn();
  t.after(()=>{ delete globalThis.alert; });
  await open(1);
  vm.replyDraft.text='待重试';
  const sending=vm.run();
  pending.get('/api/tasks/1/run')({detail:'发送失败'}, false);
  await assert.rejects(sending, /发送失败/);
  assert.equal(vm.replyDraft.text, '待重试');
  assert.equal(vm.replyDraft.sending, false);
});

test('草稿保留三天，启动时检查一次', async t=>{
  const vm={cleanReplyDrafts:t.mock.fn(async()=>{})};
  const timer=t.mock.method(globalThis,'setInterval',()=>1);

  conversation.mounted.call(vm);
  await vm._draftCleanup;
  assert.equal(DRAFT_MAX_AGE, 3*24*60*60*1000);
  assert.equal(vm.cleanReplyDrafts.mock.callCount(), 1);
  assert.equal(timer.mock.callCount(), 0);
});

test('多张图片里单张上传失败后，只重试失败的一张', async t=>{
  const {vm, pending, open}=setup(t);
  await open(1);
  const draft=vm.replyDraft;
  const images=draft.images;
  t.after(()=>vm.clearAtts(images));
  const first=new File(['image'], 'first.png', {type:'image/png'});
  const second=new File(['image'], 'second.png', {type:'image/png'});
  const adding=vm.addFiles(images, [first,second]);
  const firstURL='/api/uploads?name=first.png&draft=true';
  pending.get(firstURL)({detail:'上传失败'}, false);
  await new Promise(resolve=>setImmediate(resolve));
  pending.get('/api/uploads?name=second.png&draft=true')({path:'/uploads/second.png'});
  await adding;
  assert.equal(images[0].error, '上传失败');
  assert.equal(images[0].file, first);
  assert.equal(images[1].path, '/uploads/second.png');

  const retrying=vm.uploadAtt(images[0], draft);
  pending.get(firstURL)({path:'/uploads/first.png'});
  assert.equal(await retrying, true);
  assert.equal(images[0].error, '');
  assert.equal(images[0].path, '/uploads/first.png');
  assert.equal(images[1].path, '/uploads/second.png');
});

function taskLayout(t, rows){
  const storage=Object.getOwnPropertyDescriptor(globalThis,'localStorage');
  const values=new Map();
  Object.defineProperty(globalThis,'localStorage',{configurable:true,value:{
    getItem:key=>values.get(key) ?? null, setItem:(key,value)=>values.set(key,value),
  }});
  t.after(()=>{
    if (storage) Object.defineProperty(globalThis,'localStorage',storage);
    else delete globalThis.localStorage;
  });
  const tasks=rows.map(row=>({project:'示例',description:'',...row}));
  const projects=[...new Set(tasks.map(t=>t.project))].map(name=>({name}));
  const vm={cur:'',projects, ...taskFeature.data(), ...sidebar.data(), ...board.data(), tasks};
  for (const feature of [taskFeature,sidebar,board]){
    for (const [name,method] of Object.entries(feature.methods)) vm[name]=method.bind(vm);
    for (const [name,compute] of Object.entries(feature.computed)) Object.defineProperty(vm,name,{get:compute.bind(vm)});
  }
  return vm;
}

test('已完成列按更新时间保留三张卡片，会话搜索不改变看板', t=>{
  const vm=taskLayout(t,[
    {id:5,status:'todo',updated_at:50,title:'待办'},
    {id:4,status:'done',updated_at:40,title:'最近完成'},
    {id:3,status:'failed',updated_at:30,title:'子会话',agent_id:'child',parent_task_id:2},
    {id:2,status:'done',updated_at:20,title:'主会话'},
    {id:1,status:'done',updated_at:45,title:'更早创建，刚刚完成'},
  ]);
  const done=vm.columns.find(c=>c.key==='done');
  assert.deepEqual(vm.colVisible(done).map(task=>task.id),[1,4,3]);
  assert.deepEqual(vm.doneHistory.map(task=>task.id),[2]);
  assert.equal(vm.dropTarget(vm.doneHistory[0],vm.columns[0]),'todo');
  vm.conversationQuery='主会话';
  assert.deepEqual(vm.conversationSearchResults.map(task=>task.id),[2]);
  assert.deepEqual(vm.colVisible(done).map(task=>task.id),[1,4,3]);
  assert.deepEqual(vm.doneHistory.map(task=>task.id),[2]);
});

test('搜索子会话后可直接打开，主会话保留子会话和进度', t=>{
  const vm=taskLayout(t,[
    {id:3,status:'failed',updated_at:30,title:'兼容性检查',parent_task_id:1},
    {id:2,status:'review',updated_at:20,title:'核对说明',parent_task_id:1},
    {id:1,status:'review',updated_at:10,title:'主会话'},
  ]);
  const parent=()=>vm.sideProjects[0].groups[0].items[0];
  assert.equal(parent().childrenOpen,false);
  vm.toggleSideProject(vm.sideProjects[0]);
  assert.equal(vm.sideProjects[0].open,false);
  vm.conversationQuery='兼容性';
  assert.deepEqual(vm.conversationSearchResults.map(task=>task.id),[3]);
  vm.openTask=t.mock.fn();
  vm.$refs={};
  vm.openConversationSearchResult(vm.conversationSearchResults[0]);
  assert.deepEqual(vm.openTask.mock.calls[0].arguments,[3,{selectProject:true}]);
  assert.equal(vm.conversationQuery,'');
  assert.equal(vm.sideProjects[0].open,false);
  vm.sel={id:3};
  assert.equal(parent().childrenOpen,true);
  assert.deepEqual(parent().children.map(task=>task.id),[2,3]);
  assert.deepEqual([parent().completed,parent().total],[1,2]);
});

test('侧栏沿用近期项目作为初始选择，展开和打开项目不会替换选择', t=>{
  const vm=taskLayout(t,[
    {id:4,project:'甲',title:'修复订单',status:'running',updated_at:40},
    {id:3,project:'乙',title:'优化搜索',status:'review',updated_at:30},
    {id:2,project:'丙',title:'草稿',status:'todo',updated_at:20},
    {id:1,project:'丁',title:'刷新首页',status:'done',updated_at:10},
  ]);
  vm.cur='甲';
  sidebar.watch.projects.call(vm);
  assert.deepEqual(vm.sideProjects.map(p=>p.name),['甲','乙','丙']);
  vm.toggleSideProject(vm.sideProjects.find(p=>p.name==='乙'));
  assert.deepEqual(vm.sideProjects.filter(p=>p.open).map(p=>p.name),['甲','乙']);
  vm.conversationQuery='首页';
  assert.deepEqual(vm.conversationSearchResults.map(task=>task.project),['丁']);
  assert.deepEqual(vm.sideProjects.map(p=>p.name),['甲','乙','丙']);
  assert.deepEqual(vm.filteredTasks.map(task=>task.project),['甲']);
  vm.cur='丁';
  sidebar.watch.cur.call(vm,'丁');
  assert.deepEqual(vm.sideProjects.map(p=>p.name),['甲','乙','丙']);
  vm.setSideProject('丁',true);
  assert.deepEqual(vm.sideProjects.map(p=>p.name),['甲','乙','丙','丁']);
  for (const name of ['甲','乙','丙']) vm.setSideProject(name,false);
  assert.deepEqual(sidebar.data().savedSideProjects,['丁']);
  vm.setSideProject('丁',false);
  assert.deepEqual(sidebar.data().savedSideProjects,[]);
  assert.deepEqual(vm.sideProjects,[]);
});

test('单击已展开的其他项目名直接切换看板，保留各项目的展开状态', t=>{
  const vm=taskLayout(t,[
    {id:1,project:'API 服务',status:'todo'},
    {id:2,project:'产品官网',status:'review'},
  ]);
  vm.cur='API 服务';
  vm.savedSideProjects=['API 服务','产品官网'];
  vm.pick=projects.methods.pick.bind(vm);
  const site=()=>vm.sideProjects[1];
  vm.toggleSideProject(site());
  assert.equal(vm.cur,'API 服务');
  assert.equal(site().open,true);
  vm.openSideProject(site());
  assert.equal(vm.cur,'产品官网');
  assert.deepEqual(vm.filteredTasks.map(t=>t.id),[2]);
  assert.deepEqual(vm.sideProjects.map(p=>p.open),[true,true]);
  vm.openSideProject(site());
  assert.equal(site().open,false);
  assert.equal(vm.cur,'产品官网');
  vm.openSideProject(vm.sideProjects[0]);
  assert.equal(vm.cur,'API 服务');
  assert.equal(site().open,false);
  vm.openSideProject(site());
  assert.equal(vm.cur,'产品官网');
  assert.equal(site().open,true);
});

test('左栏项目名和文件夹共用展开状态，收起时保留正在查看的会话', t=>{
  const vm=taskLayout(t,[{id:1,project:'甲'},{id:2,project:'乙'}]);
  vm.cur='甲';
  vm.sel=vm.tasks[0];
  vm.pick=t.mock.fn();
  const group=()=>vm.sideProjects.find(p=>p.name==='甲');
  assert.equal(group().open,true);
  vm.openSideProject(group());
  assert.equal(group().open,false);
  assert.equal(vm.pick.mock.callCount(),0);
  vm.openSideProject(group());
  assert.equal(group().open,true);
  assert.deepEqual(vm.pick.mock.calls[0].arguments,['甲']);
  vm.openSideProject(group());
  assert.equal(group().open,false);
  vm.toggleSideProject(group());
  assert.equal(group().open,true);
  assert.equal(vm.pick.mock.callCount(),1);
});

test('悬停项目按行定位右侧会话，切换预览不切换看板或修改勾选', ()=>{
  const vm={cur:'甲',savedSideProjects:['甲'],pq:'',tasks:[
    ...[1,2,3,4].map(id=>({id,project:'乙',title:'任务 '+id,updated_at:id})),
    {id:5,project:'甲',title:'检查文档',updated_at:5},
    {id:6,project:'乙',title:'子会话',parent_task_id:1,updated_at:6},
  ],$refs:{projectPopup:{getBoundingClientRect:()=>({top:40})}}};
  const preview=(name,top)=>projects.methods.previewProject.call(vm,name,{getBoundingClientRect:()=>({top})});
  const sessions=()=>projects.computed.projectDetailTasks.call(vm).map(t=>t.id);
  preview('乙',180);
  assert.equal(vm.projectOffset,140);
  assert.deepEqual(sessions(),[4,3,2,1]);
  preview('丙',230);
  assert.equal(vm.projectOffset,190);
  assert.deepEqual(sessions(),[]);
  assert.equal(vm.cur,'甲');
  assert.deepEqual(vm.savedSideProjects,['甲']);
  projects.watch.pq.call(vm);
  assert.equal(vm.projectDetail,'');
  vm.chooseForNewTask=true;
  preview('甲',130);
  assert.equal(vm.projectDetail,'');
});

test('选择项目可以按源目录、SSH 主机和会话标题查找', ()=>{
  const projectsList=[
    {name:'前端',path:'/work/site',sources:[{path:'/work/site',ssh_id:0}]},
    {name:'后端',path:'/srv/api',sources:[{path:'/srv/api',ssh_id:4,connection:'联调服'}]},
  ];
  const vm={projects:projectsList,sshConnections:[{id:4,host:'staging.internal'}],tasks:[
    {id:12,project:'后端',title:'检查错误日志',updated_at:20},
    {id:11,project:'后端',title:'修好支付回调',updated_at:10},
  ]};
  for (const [pq, name] of [['/work/site','前端'],['联调服','后端'],['staging.internal','后端'],['支付回调','后端']]){
    vm.pq=pq;
    assert.deepEqual(projects.computed.visibleProjects.call(vm).map(p=>p.name),[name]);
  }
  vm.projectDetail='后端';
  assert.deepEqual(projects.computed.projectDetailTasks.call(vm).map(t=>t.id),[11,12]);
});

test('侧栏按可见会话分组，状态变化后移除空组', t=>{
  const vm=taskLayout(t,[
    {id:1,status:'failed'},{id:2,status:'todo'},{id:3,status:'queued'},
    {id:4,status:'running'},{id:5,status:'review'},{id:6,status:'done'},
  ]);
  vm.toggleSideTasks(vm.sideProjects[0]);
  const groups=()=>vm.sideProjects[0].groups;
  assert.deepEqual(groups().map(g=>[g.key,g.items.length]),[
    ['todo',1],['running',2],['review',1],['failed',1],['done',1],
  ]);
  vm.tasks[0].status='review';
  assert.deepEqual(groups().map(g=>g.key),['todo','running','review','done']);
  assert.deepEqual(groups()[2].items.map(t=>t.id),[5,1]);
  vm.savedSideProjects=['示例'];
  vm.tasks=[];
  assert.deepEqual(groups(),[]);
  assert.equal(vm.sideProjects[0].overflow,false);
});

test('收束时按完整列表取前五条，较新的失败会话不会挤掉第四条待验收', t=>{
  const vm=taskLayout(t,[
    {id:11,status:'failed'}, {id:10,status:'failed'},
    {id:9,status:'todo'}, {id:8,status:'todo'},
    {id:7,status:'review'}, {id:6,status:'review'},
    {id:5,status:'failed'}, {id:4,status:'done'},
  ].map(row=>({...row,updated_at:row.id})));
  const ids=()=>vm.sideProjects[0].groups.flatMap(g=>g.items.map(t=>t.id));
  const compact=ids();
  vm.toggleSideTasks(vm.sideProjects[0]);
  assert.deepEqual(ids(),[9,8,7,6,11,10,5,4]);
  assert.deepEqual(compact,ids().slice(0,5));
  vm.toggleSideTasks(vm.sideProjects[0]);
  assert.deepEqual(ids(),compact);
});

test('每个项目默认只显示五条主会话，展开和收起互不影响', t=>{
  const vm=taskLayout(t,['甲','乙'].flatMap((project,i)=>
    ['failed','done','todo','review','todo','done'].map((status,j)=>({
      id:10*i+j+1,project,status,updated_at:j,
    }))));
  vm.savedSideProjects=['甲','乙'];
  const first=()=>vm.sideProjects[0];
  const ids=()=>first().groups.flatMap(g=>g.items.map(t=>t.id));
  assert.equal(first().overflow,true);
  assert.deepEqual(ids(),[5,3,4,1,6]);
  assert.deepEqual(first().groups.map(g=>g.key),['todo','review','failed','done']);
  vm.toggleSideTasks(first());
  assert.equal(first().showAll,true);
  assert.deepEqual(ids(),[5,3,4,1,6,2]);
  assert.equal(vm.sideProjects[1].showAll,false);
  assert.equal(vm.sideProjects[1].groups.flatMap(g=>g.items).length,5);
  vm.toggleSideTasks(first());
  assert.equal(first().showAll,false);
  assert.deepEqual(ids(),[5,3,4,1,6]);
  vm.tasks.shift();
  assert.equal(first().overflow,false);
});

test('执行中的子会话跟随主会话分组，主会话完成后不再单列', t=>{
  const vm=taskLayout(t,[
    {id:1,status:'review'},{id:2,status:'running',parent_task_id:1},
  ]);
  const groups=()=>vm.sideProjects[0].groups;
  assert.deepEqual(groups().map(g=>g.key),['running']);
  assert.equal(groups()[0].items[0].children[0].id,2);
  vm.tasks[0].status='done';
  assert.deepEqual(groups().map(g=>g.key),['done']);
  assert.equal(groups()[0].items[0].completed,1);
});

test('选择靠后的主会话或子会话不改变前五条，展开后可以找到选中的子会话', t=>{
  const vm=taskLayout(t,Array.from({length:8},(_,i)=>({
    id:i+1,title:'任务 '+(i+1),status:i===0?'running':'done',updated_at:i+1,
  })));
  const ids=()=>vm.sideProjects[0].groups.flatMap(g=>g.items.map(t=>t.id));
  assert.deepEqual(ids(),[1,8,7,6,5]);
  vm.sel={id:2};
  assert.deepEqual(ids(),[1,8,7,6,5]);
  vm.tasks.push({id:9,project:'示例',status:'done',parent_task_id:3,updated_at:9});
  vm.sel=vm.tasks.at(-1);
  assert.deepEqual(ids(),[1,8,7,6,5]);
  vm.toggleSideTasks(vm.sideProjects[0]);
  assert.deepEqual(ids(),[1,8,7,6,5,4,3,2]);
  assert.equal(vm.sideProjects[0].groups[1].items.find(t=>t.id===3).childrenOpen,true);
  vm.toggleSideTasks(vm.sideProjects[0]);
  assert.deepEqual(ids(),[1,8,7,6,5]);
});
