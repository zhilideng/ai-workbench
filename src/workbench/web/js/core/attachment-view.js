export function isPdfAttachment({name,file}){
  return /\.pdf$/i.test(name) || file?.type==='application/pdf';
}

export function attachmentUrl({url,path}){
  return url || (path ? '/api/uploads/'+encodeURIComponent(path.split('/').pop()) : '');
}

export async function readAttachmentText(blob, limit){
  const truncated=blob.size>limit;
  const bytes=new Uint8Array(await blob.slice(0,limit).arrayBuffer());
  const encoding=bytes[0]===255 && bytes[1]===254 ? 'utf-16le'
    : bytes[0]===254 && bytes[1]===255 ? 'utf-16be' : 'utf-8';
  let text;
  try{ text=new TextDecoder(encoding,{fatal:true}).decode(bytes,{stream:truncated}); }
  catch(_){ return null; }
  if (/[\x00-\x08\x0b\x0e-\x1f]/.test(text)) return null;
  return {text,truncated};
}
