import assert from 'node:assert/strict';
import {test} from 'node:test';
import board from '../src/workbench/web/js/features/board.js';
import sidebar from '../src/workbench/web/js/features/sidebar.js';
import taskFeature from '../src/workbench/web/js/features/tasks.js';

function setup(t){
  const pending=new Map();
  const history={pushState:t.mock.fn()};
  t.mock.method(globalThis, 'fetch', url=>new Promise(resolve=>{
    pending.set(url, task=>resolve({ok:true, json:async()=>task}));
  }));
  globalThis.history=history;
  t.after(()=>{ delete globalThis.history; });
  const vm={
    ...taskFeature.data(), ...taskFeature.methods, history, replyImgs:[], $refs:{},
    prewarmSel(){}, clearAtts(){}, async pullLogs(){}, $nextTick(){},
  };
  return {vm, pending, history};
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
