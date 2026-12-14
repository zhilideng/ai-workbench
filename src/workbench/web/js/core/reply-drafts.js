// 会话草稿保存在当前工作台的本地 WebView 中，附件原始内容也可随草稿恢复。
export const DRAFT_MAX_AGE = 3 * 24 * 60 * 60 * 1000;
let database;

function openDatabase(){
  if (!database){
    database=new Promise((resolve,reject)=>{
      const request=indexedDB.open('workbench-reply-drafts', 1);
      request.onupgradeneeded=()=>{
        const drafts=request.result.createObjectStore('drafts',{keyPath:'id'});
        drafts.createIndex('updatedAt','updatedAt');
      };
      request.onsuccess=()=>resolve(request.result);
      request.onerror=()=>reject(request.error);
    }).catch(error=>{ database=undefined; throw error; });
  }
  return database;
}

async function transact(mode, operation){
  const db=await openDatabase();
  return new Promise((resolve,reject)=>{
    const tx=db.transaction('drafts',mode);
    const request=operation(tx.objectStore('drafts'));
    tx.oncomplete=()=>resolve(request.result);
    tx.onabort=()=>reject(tx.error);
  });
}

export function loadDraft(id){
  return transact('readonly', store=>store.get(id));
}

export function writeDraft(draft){
  return transact('readwrite', store=>draft.resumeTrial || draft.text || draft.images.length ? store.put(draft) : store.delete(draft.id));
}

// 在同一事务中取出并删除，避免重启或重新载入后重复打开应用。
export function takeDraft(id){
  return transact('readwrite', store=>{
    const request=store.get(id);
    store.delete(id);
    return request;
  });
}

export function purgeDrafts(cutoff){
  return transact('readwrite', store=>{
    const request=store.index('updatedAt').getAllKeys(IDBKeyRange.upperBound(cutoff));
    request.onsuccess=()=>{ for (const id of request.result) store.delete(id); };
    return request;
  });
}
