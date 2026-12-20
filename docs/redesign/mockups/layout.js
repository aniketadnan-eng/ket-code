function sidebar(){
 const rows=[["Fix bash.exe spawn error in shell tool","now",1],["Compare Ket Code with open-source agents","16h"],["Guarded Electron and auto mode","3d"],["Clean up SSD maintenance script","5d"],["hi use coder","5d"]];
 const ws=(i,t,on)=>`<div class="item ${on?'active':''}">${I[i]}${t}</div>`;
 return `<aside class="side">
  <div class="brand">${catHead(30)}Ket Code</div>
  <div class="nav"><div class="item active">${I.plus}New chat<span class="k">Ctrl N</span></div></div>
  <div class="label">Recents</div>
  <div class="nav grow">${rows.map(r=>`<div class="chat-row ${r[2]?'active':''}">${r[2]?'<span class="pulse run-ind"></span>':''}<span class="t">${r[0]}</span><span class="time">${r[1]}</span></div>`).join('')}</div>
  <div class="ws">${ws('code','Ket Code',1)}${ws('study','Ket Study')}${ws('talk','Ket Talk')}${ws('routine','Ket Routine')}</div>
  <div class="set-foot"><span class="avatar">a</span><span class="n">aniket</span><span class="icon-btn" title="Settings">${I.gear}</span></div>
 </aside>`;
}
function topbar(title){
 return `<div class="top"><span class="title">${title}</span><span class="icon-btn">${I.dots}</span><span class="sp"></span><span class="chip">${I.folder}ketcode</span><span class="icon-btn">${I.term}</span><span class="icon-btn">${I.panel}</span></div>`;
}
function composer(state){
 const send = state==='run' ? '<div class="send stop"><i></i></div>' : '<div class="send off">'+I.up+'</div>';
 return `<div class="composer-wrap"><div class="composer">
  <div class="ph">${state==='run'?'Keep typing to queue a follow-up':'Ask Ket Code to build, fix or explain…'}</div>
  <div class="bar">
   <span class="icon-btn">${I.plus}</span>
   <span class="pill perm">${I.shield}Full access${I.chev}</span>
   <span class="sp"></span>
   <span class="pill">qwen · local${I.chev}</span>
   <span class="icon-btn">${I.mic}</span>
   ${send}
  </div></div></div>`;
}
