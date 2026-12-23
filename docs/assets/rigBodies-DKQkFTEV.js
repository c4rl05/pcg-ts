import{An as e,Z as t,ft as n,kn as r,tn as i}from"./wordmark-smI-1C8D.js";import{n as a}from"./three.module-BTO-zG2b.js";var o=`bodyIndex`,s=`
  in int ${o};
  uniform highp sampler2D uBodies;
  mat4 bodyMatrix() {
    return mat4(
      texelFetch(uBodies, ivec2(0, ${o}), 0),
      texelFetch(uBodies, ivec2(1, ${o}), 0),
      texelFetch(uBodies, ivec2(2, ${o}), 0),
      texelFetch(uBodies, ivec2(3, ${o}), 0));
  }`,c={value:null},l=(r,i)=>new t(r,4,i,e,n);function u(e){return e.onBeforeCompile=e=>{e.uniforms.uBodies=c,e.vertexShader=`${s}\n`+e.vertexShader.replace(`void main() {`,`void main() {
  mat4 moved = bodyMatrix() * instanceMatrix;`).replace(/#include <(defaultnormal_vertex|project_vertex|worldpos_vertex)>/g,(e,t)=>a[t].replaceAll(`instanceMatrix`,`moved`))},e.customProgramCacheKey=()=>`rides-a-body`,e}var d=u(new i({depthPacking:r}));export{d as a,u as i,c as n,l as r,s as t};