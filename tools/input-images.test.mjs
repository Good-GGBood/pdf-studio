import test from 'node:test';import assert from 'node:assert/strict';
import {droppedFiles,imagePlacement,isInsertImage} from '../src/image-import.js';
import {Annotator} from '../src/annotate.js';
test('区分PDF和图片，混合或无效类型不改文档',()=>{
 const pdf={name:'合同.PDF',type:''},png={name:'图片.png',type:''};assert.equal(droppedFiles([pdf]).pdf.length,1);assert.equal(droppedFiles([png]).images.length,1);assert.throws(()=>droppedFiles([pdf,png]),/分别/);assert.throws(()=>droppedFiles([{name:'说明.txt'}]),/支持/);assert.equal(isInsertImage({type:'image/jpeg'}),true);assert.equal(isInsertImage({name:'x.svg'}),false);
});
test('竖图横图与点击边缘时保持比例并完整留在纸内',()=>{
 for(const image of [{width:4000,height:100},{width:100,height:4000},{width:800,height:600}])for(const page of [{width:595,height:842},{width:842,height:595}])for(const point of [undefined,{x:0,y:0},{x:9999,y:9999}]){
  const p=imagePlacement(image,page,point,24);assert.ok(p.x>=0&&p.y>=0&&p.x+p.w<=page.width+1e-8&&p.y+p.h<=page.height+1e-8);assert.ok(Math.abs(p.w/p.h-image.width/image.height)<1e-8);assert.ok(p.w<=page.width*.6+1e-8&&p.h<=page.height*.6+1e-8);
 }
});
test('新建文字对象的外框始终有有限高度，属性面板格式化不会中断输入',()=>{
 const object={__kind:'text',width:180,height:36,fontSize:14,scaleX:1,scaleY:1,strokeWidth:0,fill:'#111111',text:'中文\n第二行',calcTransformMatrix:()=>[1,0,0,1,110,130]};
 const host={scale:1,_fromFabric:Annotator.prototype._fromFabric};const model=host._fromFabric(object,1);assert.equal(model.h,36);const box=Annotator.prototype.getBox.call(host,object);for(const key of ['x','y','w','h'])assert.doesNotThrow(()=>box[key].toFixed(1));
});
