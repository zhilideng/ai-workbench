import assert from 'node:assert/strict';
import {test} from 'node:test';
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
