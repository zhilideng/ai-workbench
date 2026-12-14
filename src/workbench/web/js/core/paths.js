// 路径显示：项目目录下的路径显示为相对路径。projects_root 由 /api/config 设置。
const state = {root: ''};

export function setProjectsRoot(root) { state.root = (root || '').replace(/\/+$/, ''); }

export function relPath(p) {
  p = p || '';
  return state.root && p.startsWith(state.root + '/') ? p.slice(state.root.length + 1) : p;
}

export function artifactFileUrl(taskId, item) {
  if (item.image_id) return `/api/tasks/${taskId}/review/images/${item.run_id}/${item.image_id}`;
  return `/api/tasks/${taskId}/file?path=${encodeURIComponent(item.target)}`;
}

// 只转换任务目录的位图。下载、外部打开以及 SVG 和生成图片仍使用原始地址。
export function artifactImageUrl(src, fallback=false, size=4096) {
  if (!/^\/api\/tasks\/\d+\/file\?path=/.test(src)) return src;
  const path=new URLSearchParams(src.split('?')[1]).get('path');
  if (!/\.(heic|heif|tiff?|jp2|jxl|icns)$/i.test(path)
      && !(fallback && /\.(png|jpe?g|gif|webp|avif|bmp|ico)$/i.test(path))) return src;
  return src.replace('/file?', '/review/image?')+'&size='+size;
}

export function localFilePath(href) {
  if (!href || /^(https?:|mailto:|data:|blob:|#|\/api\/|\/\/)/i.test(href)) return '';
  const path=href.split(/[?#]/,1)[0].replace(/^(file:\/\/|sandbox:)/i,'');
  try{ return decodeURIComponent(path); }
  catch(_){ return path; }
}

export function findArtifactLink(task, artifacts, href) {
  if (!href) return undefined;
  if (/^https?:/i.test(href)){
    try{
      const url=new URL(href).href;
      return artifacts.find(item=>item.kind==='web' && new URL(item.target).href===url);
    }catch(_){ return undefined; }
  }
  const path=localFilePath(href).replace(/^\.\//,'');
  if (!path) return undefined;
  const files=artifacts.filter(item=>item.kind!=='web');
  const paths=new Set([path]);
  if (!path.startsWith('/') && !path.startsWith('~/')){
    for (const root of [task.workdir,task.source_path]){
      if (root) paths.add(root.replace(/\/$/,'')+'/'+path);
    }
  }
  const exact=files.find(item=>paths.has(item.target) ||
    (path.startsWith('~/') && item.target.replace(/^\/(?:Users|home)\/[^/]+\//,'~/')===path));
  if (exact || (path.includes('/') && !path.startsWith('/mnt/data/'))) return exact;
  const name=path.split('/').pop();
  const named=files.filter(item=>item.target.split('/').pop()===name);
  return named.length===1 ? named[0] : undefined;
}
