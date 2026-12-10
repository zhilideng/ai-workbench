import assert from 'node:assert/strict';
import {test} from 'node:test';
import attachmentStrip from '../src/workbench/web/js/components/attachment-strip.js';
import attachments from '../src/workbench/web/js/features/attachments.js';
import board from '../src/workbench/web/js/features/board.js';
import conversation from '../src/workbench/web/js/features/conversation.js';
import {readAttachmentText} from '../src/workbench/web/js/core/attachment-view.js';
import {DRAFT_MAX_AGE} from '../src/workbench/web/js/core/reply-drafts.js';
import preview from '../src/workbench/web/js/features/preview.js';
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
  Object.defineProperty(globalThis,'localStorage',{configurable:true,value:{getItem:()=>null,setItem:()=>{}}});
  t.after(()=>{
    if (storage) Object.defineProperty(globalThis,'localStorage',storage);
    else delete globalThis.localStorage;
  });
  const vm={cur:'', ...taskFeature.data(), ...sidebar.data(), ...board.data(),
    tasks:rows.map(row=>({project:'示例',description:'',...row}))};
  for (const feature of [taskFeature,sidebar,board]){
    for (const [name,method] of Object.entries(feature.methods)) vm[name]=method.bind(vm);
    for (const [name,compute] of Object.entries(feature.computed)) Object.defineProperty(vm,name,{get:compute.bind(vm)});
  }
  return vm;
}

test('已完成列按更新时间保留三张卡片，其余仍可搜索和改变状态', t=>{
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
  vm.tq='主会话';
  assert.deepEqual(vm.colVisible(done).map(task=>task.id),[2]);
  assert.equal(vm.doneHistory.length,0);
});

test('主会话默认收起子会话，搜索子会话时保留主会话和进度', t=>{
  const vm=taskLayout(t,[
    {id:3,status:'failed',updated_at:30,title:'兼容性检查',parent_task_id:1},
    {id:2,status:'review',updated_at:20,title:'核对说明',parent_task_id:1},
    {id:1,status:'review',updated_at:10,title:'主会话'},
  ]);
  const parent=()=>vm.sideGroups[0].items[0];
  assert.equal(parent().childrenOpen,false);
  vm.sideClosed.review=true;
  vm.tq='兼容性';
  assert.equal(vm.sideGroups[0].closed,false);
  assert.equal(parent().childrenOpen,true);
  assert.deepEqual(parent().children.map(task=>task.id),[3]);
  assert.deepEqual([parent().completed,parent().total],[1,2]);
});
