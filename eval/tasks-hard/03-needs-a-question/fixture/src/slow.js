function sortBig(arr){ return arr.slice().sort((a,b)=>a-b); }
function regexHeavy(s){ return s.replace(/a+/g,"b"); }
function loopSum(n){ let t=0; for(let i=0;i<n;i++) t+=i; return t; }
module.exports = { sortBig, regexHeavy, loopSum };
