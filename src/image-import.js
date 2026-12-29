// Reuses the original editor's validated decode → bounded PNG → page placement flow.
export const isInsertImage=file=>/\.(png|jpe?g|webp|gif|bmp)$/i.test(file.name||'')||/^image\/(png|jpeg|webp|gif|bmp)$/i.test(file.type||'');
export function droppedFiles(input){
  const files=Array.from(input||[]),pdf=files.filter(f=>/\.pdf$/i.test(f.name||'')||f.type==='application/pdf'),images=files.filter(isInsertImage);
  if(pdf.length&&images.length)throw new Error('PDF 与图片请分别拖入，当前文档已保留。');
  if(files.length!==pdf.length+images.length)throw new Error('支持 PDF 或 PNG、JPG、WebP、GIF、BMP 图片；SVG 请使用插入 SVG。');
  return {pdf,images};
}
export function imagePlacement(image,page,point,offset=0){
  const k=Math.min(1,page.width*.6/image.width,page.height*.6/image.height),w=image.width*k,h=image.height*k;
  return {w,h,x:Math.max(0,Math.min(page.width-w,(point?.x??page.width/2)-w/2+offset)),y:Math.max(0,Math.min(page.height-h,(point?.y??page.height/2)-h/2+offset))};
}
export async function readInsertImage(file){
  if(!isInsertImage(file))throw new Error('请选择 PNG、JPG、WebP、GIF 或 BMP 图片。');
  if(file.size>20*1024*1024)throw new Error('图片超过20 MB，请缩小后再插入。');
  let bitmap;try{bitmap=await createImageBitmap(file);}catch{throw new Error('图片无法解码，请确认文件有效或转换为 PNG/JPG。');}
  try{
    if(bitmap.width*bitmap.height>40_000_000)throw new Error('图片超过4000万像素，请缩小后再插入。');
    const ratio=Math.min(1,2048/Math.max(bitmap.width,bitmap.height)),canvas=document.createElement('canvas');
    canvas.width=Math.max(1,Math.round(bitmap.width*ratio));canvas.height=Math.max(1,Math.round(bitmap.height*ratio));
    const context=canvas.getContext('2d');if(!context)throw new Error('无法读取图片，请重试。');
    context.drawImage(bitmap,0,0,canvas.width,canvas.height);
    const src=canvas.toDataURL('image/png');if(src.length>16_000_000)throw new Error('图片内容过大，请压缩后再插入。');
    return {src,width:canvas.width,height:canvas.height};
  }finally{bitmap.close();}
}
